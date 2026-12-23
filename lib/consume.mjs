/**
 * `replay consume <pr-url>`: did a reviewer or agent consume the record?
 * Reads the fork pull request body, reviews, review comments and issue
 * comments, and reports head-bound consumption evidence. Fail closed: a
 * citation counts as `consumed` only when it cites the head and the reviewer
 * output comes after the head's Garnet record readiness check.
 *
 * Every weaker signal is still kept as a receipt so the raw consumption data
 * is never discarded behind the binary verdict. Receipt tiers, strongest first:
 *   utterance  – the contract sentence `Runtime evidence (Garnet, head <sha7>):`
 *                or `**Runtime grounding** (head <sha7>)`, bound to the head
 *   citation   – names the head commit next to runtime wording, or links the
 *                record's Execution Profile / run id
 *   observation – repeats a destination or execution-chain token that appears
 *                in the record itself (a reviewer using an observed fact)
 *   mention    – runtime-evidence wording with nothing bound to the record
 * `consumed` is true only for head-bound `utterance` or `citation` receipts.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { run, listPrs, viewPr, prComments, issueCommentEdits, prReviews, prReviewComments, checkRuns, RR_MARKER } from "./gh.mjs"
import { parsePrUrl, parseReceipt } from "./receipt.mjs"
import { CLAIM_CLASSES } from "./evidence.mjs"
import { assertVocabClean } from "./guards.mjs"
import { outPath } from "./ledger.mjs"
import { REVIEWER_APPS, reviewerApp } from "./reviewer-apps.mjs"

export const MIRROR_BEGIN = "<!-- garnet:evidence:begin -->"
export const MIRROR_END = "<!-- garnet:evidence:end -->"
const GROUNDING_RE = /\*\*Runtime grounding\*\*\s*\(head\s+`?([0-9a-f]{7,40})`?\)/i
const EVIDENCE_START = /\bGarnet evidence: head /i
const EVIDENCE_RECEIPT = /\bGarnet evidence: head ([0-9a-f]{40}) · outcome ([a-z][\w-]*) · workload changed (\d+|\?)\/added (\d+|\?)\/removed (\d+|\?)(?: · scope ([\w-]+))?(?: · (?:(?<mirror>unverified PR-body mirror|mirrored PR-body copy(?: \(unverified by this reviewer; verify against the garnet-runtime-review\[bot\] comment\))?)|(?<mcp>verified via Garnet MCP)))?(?![\w/?-]|\.\.\.|[ \t]*(?:[·…]|\.\.\.|\((?:unverified|verified)\b))/gi
const UTTERANCE_RE = /Runtime evidence \(Garnet,\s*head\s+`?([0-9a-f]{7,40})`?\)/i
const SHA7_RE = /\b([0-9a-f]{7,40})\b/g
const RUNTIME_WORDS_RE = /garnet|runtime|record|execution chain|outbound/i
const MENTION_RE = /garnet(?:'s)? (?:record|runtime|evidence|comment|check|profile|action|run)|runtime evidence|runtime review|runtime grounding|execution profile|execution chain|recorded (?:run|job|install|execution)/i
const EVIDENCE_NOUN = "(?:runtime evidence|runtime record|garnet record|garnet evidence|record|evidence|profile|permalink)"
const EVIDENCE_STATE = "(?:absent|missing|pending|stale|unavailable|unreadable|awaited|undeterminable|not (?:yet )?(?:available|present|bound|recorded|finalized|found|published|readable))"
const NEGATIVE_RE = new RegExp(
  `\\b(?:no|without|absent|missing|awaiting)\\s+(?:[\\w-]+\\s+){0,2}?${EVIDENCE_NOUN}\\b` +
  `|\\b${EVIDENCE_NOUN}\\b(?:\\s+(?:is|was|are|were|remains|still|yet|for|this|that|the|at|head|commit|[0-9a-f-]{7,40})){0,5}\\s+${EVIDENCE_STATE}\\b` +
  "|\\bundeterminable\\b",
  "i"
)
const URL_RE = /https?:\/\/[^\s)>"']+/g
const TAG_RE = /<[^>]+>/g
const SHA7_LINE_RE = /\b[0-9a-f]{7,40}\b/
const DESTINATION_RE = /(?:→|->|connect|reached)\s+`?([a-z0-9-]+(?:(?:\[\.\]|\.)[a-z0-9-]+)+)/gi
const EXCLUDED_LOGINS = Object.freeze(["github-actions[bot]", "dependabot[bot]"])

export const RECEIPT_TIERS = Object.freeze({ UTTERANCE: "utterance", CITATION: "citation", OBSERVATION: "observation", MENTION: "mention" })

/** Manual UAT fields; only `replay uat` writes them, never the classifier. */
export const UAT_FIELDS = Object.freeze(["coldRead", "decisionImpact", "attribution", "valueHypothesis"])
export const UAT_RESULTS = Object.freeze(["supported", "not-supported", "unknown"])
export const REREVIEW_MARKER_RE = /<!--\s*garnet:rereview\s+([0-9a-f]{40})\s*-->/
const REREVIEW_RECEIPT_RE = /^<!-- garnet:rereview-sent ([0-9a-f]{40}) ([a-z]+(?:,[a-z]+)*) -->$/m

function bound(commit, headSha) {
  if (typeof commit !== "string" || typeof headSha !== "string") return false
  const left = commit.toLowerCase()
  const right = headSha.toLowerCase()
  return left.length <= right.length ? right.startsWith(left) : left.startsWith(right)
}

function trustedRecord(comments) {
  return comments.findLast((row) => row.user?.login === "garnet-runtime-review[bot]" && row.user?.type === "Bot"
    && row.performed_via_github_app?.id === 1249875 && typeof row.body === "string" && row.body.includes(RR_MARKER)) ?? null
}

function readyAt(checks, headSha) {
  return checks.filter((row) => row.name === "Garnet record ready" && row.status === "completed"
    && row.conclusion === "success" && row.head_sha === headSha && row.app?.id === 1249875
    && Number.isFinite(Date.parse(row.completed_at)))
    .map((row) => row.completed_at).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
}

/** Read one normalized Devin Review API export, with one entry per review run. */
export function readDevinReviewFindings(path) {
  const rows = JSON.parse(readFileSync(path, "utf8"))
  if (!Array.isArray(rows) || !rows.every((row) => typeof row?.headSha === "string"
    && /^[0-9a-f]{40}$/i.test(row.headSha) && typeof row.findingsText === "string"
    && typeof (row.acceptedAt ?? row.startedAt) === "string"
    && Number.isFinite(Date.parse(row.acceptedAt ?? row.startedAt)))) {
    throw new Error("Devin Review findings must be an array of {headSha, acceptedAt or startedAt, findingsText}")
  }
  return rows
}

function citesHead(text, headSha) {
  if (typeof text !== "string" || typeof headSha !== "string") return false
  for (const match of text.matchAll(SHA7_RE)) if (bound(match[1], headSha)) return true
  return false
}

/**
 * A head citation in reviewer prose: the head commit named on a line that also
 * carries runtime wording, ignoring commits that only appear inside GitHub
 * commit/diff links (review tools stamp "updated until commit <head>" on
 * every pull request, which is not a reading of the record).
 */
function citesHeadInProse(text, headSha, { exact = false } = {}) {
  if (typeof text !== "string" || typeof headSha !== "string") return false
  for (const line of text.split("\n")) {
    const prose = stripLinks(line)
    if (!RUNTIME_WORDS_RE.test(prose)) continue
    if (/^\s*>?\s*(review updated|code review|reviewed) /i.test(prose)) continue
    if (exact ? [...prose.matchAll(SHA7_RE)].some((match) => match[1] === headSha) : citesHead(prose, headSha)) return true
  }
  return false
}

function evidenceReceipts(text) {
  return [...text.replace(/<!--[\s\S]*?-->/g, "").matchAll(EVIDENCE_RECEIPT)]
}

function stripLinks(text) {
  return text.replace(URL_RE, " ").replace(TAG_RE, " ")
}

/**
 * Whether the line that names the head says the evidence is absent, pending or
 * stale. Such a line proves the reviewer looked for a record, not that one was
 * read, so it must not advance the pilot.
 */
function negativeLine(text, pattern, { raw = false } = {}) {
  for (const line of text.split("\n")) {
    if (!pattern.test(raw ? line : stripLinks(line))) continue
    return NEGATIVE_RE.test(stripLinks(line))
  }
  return false
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function defang(host) {
  return host.toLowerCase().replace(/\[\.\]/g, ".")
}

/**
 * Destinations named by the record (defanged or plain), excluding GitHub and
 * Garnet's own hosts, which every comment on the pull request tends to name.
 * @param {string|null} recordBody
 * @returns {string[]}
 */
export function recordDestinations(recordBody) {
  if (typeof recordBody !== "string") return []
  const hosts = new Set()
  for (const match of recordBody.matchAll(DESTINATION_RE)) {
    const host = defang(match[1])
    if (/(^|\.)(github\.com|githubusercontent\.com|garnet\.ai|localhost)$/.test(host)) continue
    if (/^\d+(\.\d+){3}$/.test(host)) continue
    hosts.add(host)
  }
  return [...hosts]
}

function firstMatchingLine(text, patterns) {
  for (const line of text.split("\n")) {
    const plain = line.trim()
    if (plain === "" || plain.startsWith("<!--")) continue
    if (patterns.some((pattern) => pattern.test(plain))) return plain.length > 240 ? `${plain.slice(0, 237)}...` : plain
  }
  return null
}

/**
 * Classify one reviewer or agent utterance against the head-bound record.
 * Returns null when the text does not touch runtime evidence at all.
 * @param {string} text
 * @param {{headSha: string|null, receipt?: {permalink?: string|null, runId?: string|null, profileId?: string|null}|null, destinations?: string[]}} context
 * @returns {{tier: string, headBound: boolean, matched: string[], excerpt: string|null}|null}
 */
export function classifyUtterance(text, { headSha, receipt = null, destinations = [] }) {
  if (typeof text !== "string" || text === "") return null
  const matched = []
  const prose = stripLinks(text)
  const lower = prose.toLowerCase().replace(/\[\.\]/g, ".")
  const observed = destinations.filter((host) => lower.includes(host))
  const repeated = observed.map((host) => `destination ${host}`)
  if (EVIDENCE_START.test(text)) {
    const evidence = evidenceReceipts(text)
    const match = evidence.length === 1 ? evidence[0] : null
    const headBound = match !== null && match[1] === headSha && match[2] === receipt?.summary?.outcome
      && ["changed", "added", "removed"].every((key, index) => String(receipt.summary[key] ?? "?") === match[index + 3])
    return { tier: RECEIPT_TIERS.UTTERANCE, headBound, matched: headBound ? [`head ${headSha.slice(0, 7)}`, ...repeated] : ["no matching finalized evidence receipt"],
      excerpt: evidence[0]?.[0] ?? firstMatchingLine(text, [EVIDENCE_START]),
      ...(match?.groups.mirror !== undefined ? { unverifiedMirror: true } : {}),
      ...(match?.groups.mcp !== undefined ? { verifiedMcp: true } : {}) }
  }
  const utteranceRe = UTTERANCE_RE.test(text) ? UTTERANCE_RE : GROUNDING_RE
  const utterance = utteranceRe.exec(text)
  if (utterance !== null && bound(utterance[1], headSha)) {
    matched.push(`head ${utterance[1].slice(0, 7)}`)
    const negative = negativeLine(text, utteranceRe)
    if (negative) matched.push("reports no evidence")
    matched.push(...repeated)
    return { tier: RECEIPT_TIERS.UTTERANCE, headBound: !negative, matched, excerpt: firstMatchingLine(text, [UTTERANCE_RE, GROUNDING_RE]) }
  }
  const headCited = citesHeadInProse(text, headSha)
  if (headCited) matched.push(`head ${headSha.slice(0, 7)}`)
  const links = []
  const linkPatterns = []
  if (typeof receipt?.permalink === "string" && receipt.permalink !== "" && text.includes(receipt.permalink)) {
    links.push(receipt.permalink)
    linkPatterns.push(new RegExp(escapeRe(receipt.permalink)))
  }
  if (typeof receipt?.runId === "string" && receipt.runId !== "" && new RegExp(`/runs/${receipt.runId}\\b`).test(text)) {
    links.push(`run ${receipt.runId}`)
    linkPatterns.push(new RegExp(`/runs/${receipt.runId}\\b`))
  }
  if (typeof receipt?.profileId === "string" && receipt.profileId !== "" && text.includes(receipt.profileId)) {
    links.push(`profile ${receipt.profileId}`)
    linkPatterns.push(new RegExp(escapeRe(receipt.profileId)))
  }
  matched.push(...new Set(links))
  if (headCited || links.length > 0) {
    const negative = (headCited && negativeLine(text, new RegExp(`\\b${headSha.slice(0, 7)}`, "i")))
      || linkPatterns.some((pattern) => negativeLine(text, pattern, { raw: true }))
    if (negative) matched.push("reports no evidence")
    matched.push(...repeated)
    return { tier: RECEIPT_TIERS.CITATION, headBound: !negative, matched, excerpt: firstMatchingLine(text, [SHA7_LINE_RE, /app\.garnet\.ai/i, MENTION_RE]) }
  }
  if (observed.length > 0 && MENTION_RE.test(prose)) {
    return { tier: RECEIPT_TIERS.OBSERVATION, headBound: false, matched: observed, excerpt: firstMatchingLine(text, observed.map((host) => new RegExp(host.replace(/\./g, "(?:\\.|\\[\\.\\])"), "i"))) }
  }
  if (utterance !== null) {
    matched.push(`head ${utterance[1].slice(0, 7)} (not the current head)`)
    return { tier: RECEIPT_TIERS.MENTION, headBound: false, matched, excerpt: firstMatchingLine(text, [UTTERANCE_RE, GROUNDING_RE]) }
  }
  if (MENTION_RE.test(prose)) return { tier: RECEIPT_TIERS.MENTION, headBound: false, matched, excerpt: firstMatchingLine(text, [MENTION_RE]) }
  return null
}

/**
 * A strong receipt written before the record comment existed cannot have read
 * it; keep the row, drop its head binding.
 */
function beforeRecord(at, recordAt) {
  if (typeof recordAt !== "string") return false
  if (typeof at !== "string") return false
  const left = Date.parse(at)
  const right = Date.parse(recordAt)
  return Number.isFinite(left) && Number.isFinite(right) && left < right
}

/**
 * Find the first body edit that explicitly finalized the selected head.
 * GitHub's issue comment metadata can change without any change to its body.
 * @param {Array<{editedAt: string, diff: string}>|null} edits
 * @param {string|null} headSha
 */
function recordFinalizedAt(edits, headSha) {
  if (!Array.isArray(edits) || !edits.every((edit) => typeof edit?.diff === "string"
    && typeof edit.editedAt === "string" && Number.isFinite(Date.parse(edit.editedAt)))) return null
  const ordered = [...edits].sort((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt))
  for (const edit of ordered) {
    const receipt = parseReceipt(edit.diff)
    if (receipt.markerCommit === headSha && receipt.final && receipt.summary?.status === "finalized"
      && (receipt.summary.commit === undefined || receipt.summary.commit === headSha)) return edit.editedAt
  }
  return null
}

function bindToRecord(at, classified, recordAt) {
  if (classified === null || !classified.headBound || !beforeRecord(at, recordAt)) return classified
  return { ...classified, headBound: false, matched: [...classified.matched, "written before the record"] }
}

function reviewedCommit(source, kind) {
  const commit = kind === "review-comment" ? source.original_commit_id : source.commit_id
  return typeof commit === "string" ? commit : null
}

function receiptFrom(source, kind, classified, { at, headSha, extra = {} }) {
  const commit = reviewedCommit(source, kind)
  return {
    kind,
    login: source.user?.login ?? null,
    id: source.id ?? null,
    url: source.html_url ?? null,
    at,
    commit: commit === null ? null : commit.slice(0, 7),
    onHead: commit === null ? null : bound(commit, headSha),
    tier: classified.tier,
    headBound: classified.headBound,
    matched: classified.matched,
    excerpt: classified.excerpt,
    ...(classified.unverifiedMirror === true ? { unverifiedMirror: true } : {}),
    ...(classified.verifiedMcp === true ? { verifiedMcp: true } : {}),
    ...extra,
  }
}

/**
 * Count receipts per tier, always listing every tier.
 * @param {Array<{tier: string}>} receipts
 * @returns {Record<string, number>}
 */
export function tallyReceipts(receipts) {
  const tally = {}
  for (const tier of Object.values(RECEIPT_TIERS)) tally[tier] = 0
  for (const receipt of receipts) if (typeof tally[receipt.tier] === "number") tally[receipt.tier] += 1
  return tally
}

/**
 * One-line summary of receipt counts, omitting empty tiers.
 * @param {Record<string, number>|undefined} signals
 * @returns {string}
 */
export function describeSignals(signals) {
  const parts = Object.entries(signals ?? {}).filter(([, count]) => count > 0).map(([tier, count]) => `${count} ${tier}`)
  return parts.length === 0 ? "no receipts" : `${parts.reduce((sum, part) => sum + Number(part.split(" ")[0]), 0)} receipt(s): ${parts.join(", ")}`
}

/**
 * When was a re-review requested for this head, if ever?
 * @param {Array<{body?: string, created_at?: string}>} comments
 * @param {string|null} headSha
 * @param {string|null} [login] compare reviewer-specific requests when a login is known
 * @returns {string|null} ISO time of the request comment
 */
export function rereviewRequestedAt(comments, headSha, login = null) {
  if (typeof headSha !== "string") return null
  for (const comment of comments) {
    if (typeof comment?.body !== "string") continue
    const receipt = REREVIEW_RECEIPT_RE.exec(comment.body)
    if (receipt !== null && receipt[1] === headSha) {
      if (login !== null && !receipt[2].split(",").some((reviewer) => login.toLowerCase().startsWith(reviewer))) continue
    } else if (REREVIEW_MARKER_RE.exec(comment.body)?.[1] !== headSha) {
      continue
    }
    return typeof comment.created_at === "string" ? comment.created_at : "unknown"
  }
  return null
}

function after(at, since) {
  if (typeof at !== "string" || typeof since !== "string") return false
  const left = Date.parse(at)
  const right = Date.parse(since)
  return Number.isFinite(left) && Number.isFinite(right) && left >= right
}

const COHORT_REVIEWERS = Object.freeze({
  "Devin Review": "devin",
  CodeRabbit: "coderabbit",
  Greptile: "greptile",
  "PR-Agent": "qodo",
})
const MANUAL_TRIGGER = {
  coderabbit: /(?:^|\s)@coderabbitai\b/i,
  greptile: /(?:^|\s)@greptile(?:ai)?\b/i,
  qodo: /(?:^|\n)\s*\/(?:agentic_review|review)\b/i,
}
const AUTOMATIC_COMMAND = { coderabbit: "@coderabbitai review", greptile: "@greptileai", qodo: "/agentic_review" }
const COHORT_STATES = ["grounded", "verified-mcp", "unverified-mirror", "ungrounded", "no-run", "skipped", "record-unavailable", "hand-prompted"]

function strictlyAfter(at, since) {
  return after(at, since) && Date.parse(at) > Date.parse(since)
}

function editedReviewerComment(row) {
  return reviewerApp(row.user?.login) !== null && strictlyAfter(row.updated_at, row.created_at)
}

function citationText(text) {
  return text.replaceAll("[.]", ".").replaceAll("&amp;", "&").replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'")
}

function exactGrounding(text, headSha, record) {
  const summary = record.summary
  if (!["complete", "best-effort"].includes(summary.capture_quality ?? summary.capture)
    || (summary.incomplete ?? 0) !== 0 || summary.trimmed === true) return "ungrounded"
  const evidence = evidenceReceipts(text)
  const citation = evidence.length === 1 ? evidence[0] : null
  const lines = text.replace(/<!--[\s\S]*?-->/g, "").replace(EVIDENCE_RECEIPT, "").split("\n").map((line) => line.trim())
  const scope = lines.filter((line) => /^Garnet scope: /.test(line))
  const scopeClaims = [...(citation?.[6] === undefined ? [] : [citation[6]]), ...scope.map((line) => line.slice("Garnet scope: ".length))]
  const mcpVerified = citation?.groups.mcp !== undefined
  if (citation === null || citation[1] !== headSha || citation[2] !== summary.outcome
    || (!mcpVerified && scopeClaims.length === 0)
    || scopeClaims.some((claim) => claim !== (Object.hasOwn(summary, "scope") && summary.scope === null ? "none" : summary.scope))
    || !["changed", "added", "removed"].every((key, index) => citation[index + 3] === String(summary[key] ?? "?"))) return "ungrounded"

  const prose = citationText(lines.filter((line) => !scope.includes(line)).join("\n"))
  const source = citationText(record.body.replace(/<!--[\s\S]*?-->/g, ""))
  const quotes = [...prose.matchAll(/`([^`\n]+)`|<code>([^<\n]+)<\/code>|"([^"\n]+)"|“([^”\n]+)”|‘([^’\n]+)’/g)]
    .map((match) => match.slice(1).find((value) => value !== undefined).trim())
  const addresses = [...stripLinks(prose).matchAll(/\b(?:[\da-z-]+\.)+(?:[a-z]{2,}|\d+)(?::\d+)?\b/gi)].map((match) => match[0])
  const namesMatch = [...quotes, ...addresses].every((value) => value === headSha || (value !== "" &&
    new RegExp(`(?<![\\w.\\-/])${escapeRe(value)}(?![\\w\\-/]|\\.[\\w])`).test(source)))
  if (!namesMatch) return "ungrounded"
  if (mcpVerified) return "verified-mcp"
  return citation.groups.mirror === undefined ? "grounded" : "unverified-mirror"
}

/** Score one PR head for each hosted reviewer, independently of diagnostic receipt tiers. */
export function scoreReviewerGrounding({ headSha, checkAt, recordAt = null, record, comments, outputs }) {
  return Object.fromEntries(Object.entries(COHORT_REVIEWERS).map(([name, key]) => {
    const observed = outputs.filter((row) => row.reviewer === name)
    const dispatch = comments.find((comment) => {
      if (comment.user?.login !== "github-actions[bot]" || !strictlyAfter(comment.created_at, checkAt)
        || typeof comment.body !== "string" || !Object.hasOwn(AUTOMATIC_COMMAND, key)) return false
      const marker = REREVIEW_RECEIPT_RE.exec(comment.body)
      const command = comment.body.replace(REREVIEW_RECEIPT_RE, "").replace(REREVIEW_MARKER_RE, "").trim()
      return marker?.[1] === headSha && marker[2] === key
        && (command === AUTOMATIC_COMMAND[key] || (key === "coderabbit" && command === "CodeRabbit: ready for review"))
    })
    const states = observed.map((row) => {
      if (row.source === "manual" || (key !== "devin" && comments.some((comment) =>
        comment.user?.type === "User" && after(row.at, comment.created_at)
        && MANUAL_TRIGGER[key].test(comment.body ?? "")))) return "hand-prompted"
      if (!row.onHead || !strictlyAfter(row.at, checkAt) || (recordAt !== null && !after(row.at, recordAt))
        || (key === "devin" ? row.source !== "check-gated" : !strictlyAfter(row.at, dispatch?.created_at))) return "no-run"
      if (/\b(?:review skipped|skipped (?:the |this )?review|review (?:was )?skipped)\b/i.test(row.text) || row.state === "skipped") return "skipped"
      if (record === null || /^Garnet evidence: head [0-9a-f]{40} · record (?:unavailable|missing|stale|pending)$/im.test(row.text)
        || negativeLine(row.text, NEGATIVE_RE)) return "record-unavailable"
      return exactGrounding(row.text, headSha, record)
    })
    const status = COHORT_STATES.find((state) => state !== "no-run" && states.includes(state)) ?? "no-run"
    return [name, status]
  }))
}

/**
 * Does the mirrored copy still say what the live Runtime Review comment says?
 * The App adds jobs to one comment as they finish, so a copy taken after the
 * first job can carry the right head and an earlier register. Compares the
 * `garnet:summary` registers (recorded time, job count); null when current or
 * when either register is missing or unparseable.
 * @param {string} mirrorBlock the body between the mirror delimiters
 * @param {string|null} recordBody the live Runtime Review comment
 * @returns {string|null} why the copy is stale, or null
 */
export function mirrorStaleness(mirrorBlock, recordBody) {
  if (typeof recordBody !== "string") return null
  const copied = parseReceipt(mirrorBlock).summary
  const live = parseReceipt(recordBody).summary
  if (copied === null || live === null) return null
  const reasons = []
  if (typeof live.recorded === "string" && copied.recorded !== live.recorded) reasons.push(`copied the record of ${String(copied.recorded ?? "unknown")}, the comment now says ${live.recorded}`)
  if (typeof live.jobs === "number" && copied.jobs !== live.jobs) reasons.push(`${String(copied.jobs ?? "unknown")} job(s) copied, the comment now has ${live.jobs}`)
  return reasons.length === 0 ? null : reasons.join("; ")
}

/**
 * The consumption funnel one row deep: each stage is observed or not, and
 * `consumedHow` says by which path each strong receipt arrived. Manual UAT
 * fields start empty; the classifier never fills them.
 * @param {object} input
 * @param {boolean} input.recordBound
 * @param {boolean} input.mirror
 * @param {string|null} input.rereviewAt
 * @param {string|null} input.recordAt
 * @param {Array<{login: string|null, kind: string, tier: string, headBound: boolean, qualifies: boolean, at: string|null, matched: string[]}>} input.receipts
 *   `qualifies` means the reviewer cited the current head after the readiness check.
 * @param {Array<string|null>} [input.responseAts] when any reviewer or agent wrote anything on the pull request, receipt or not
 * @param {Array<{body?: string, created_at?: string}>} [input.comments] issue comments carrying dispatch receipts
 * @param {string|null} [input.headSha]
 */
export function buildFunnel({ recordBound, mirror, rereviewAt, recordAt, receipts, responseAts = [], comments = [], headSha = null }) {
  const attention = [...receipts.map((row) => row.at), ...responseAts].filter((at) => after(at, recordAt))
  const strong = receipts.filter((row) => row.qualifies === true)
  const observed = receipts.filter((row) => after(row.at, recordAt) && (row.tier === RECEIPT_TIERS.OBSERVATION || (row.headBound && row.matched.some((m) => /^destination /.test(m)))))
  const path = (row) => !after(row.at, recordAt) ? "unknown"
    : after(row.at, headSha === null ? rereviewAt : rereviewRequestedAt(comments, headSha, row.login)) ? "after-rereview" : "after-record"
  return {
    delivered: recordBound,
    visible: mirror,
    rereviewRequested: rereviewAt !== null,
    attention: attention.length > 0,
    grounded: strong.length > 0,
    observation: observed.length > 0,
    consumedHow: strong.map((row) => ({ who: row.login, where: row.kind, tier: row.tier, path: path(row), at: row.at })),
    coldRead: null,
    decisionImpact: "unknown",
    attribution: "unknown",
    valueHypothesis: "unknown",
  }
}

/**
 * @param {object} input
 * @param {{headRefOid?: string, body?: string, author?: {login?: string}}} input.pr
 * @param {Array<{body?: string, user?: {login?: string}}>} input.comments  issue comments
 * @param {Array<{body?: string, user?: {login?: string}, state?: string, commit_id?: string}>} input.reviews
 * @param {Array<{body?: string, user?: {login?: string}, original_commit_id?: string, commit_id?: string}>} input.reviewComments
 * @param {Array<{name?: string, status?: string, conclusion?: string|null}>} input.checks
 * @param {Array<{editedAt: string, diff: string}>|null} [input.recordEdits] selected App comment's complete body history
 * @param {Array<{headSha: string, acceptedAt?: string, startedAt?: string, findingsText: string}>} [input.devinReviewFindings]
 */
export function evaluateConsumption({ pr, comments = [], reviews = [], reviewComments = [], checks = [], recordEdits = null, devinReviewFindings = [] }) {
  const headSha = typeof pr?.headRefOid === "string" ? pr.headRefOid : null
  const findings = []
  const add = (kind, ok, detail, claimClass) => findings.push({ kind, ok, detail, claimClass })

  const record = trustedRecord(comments)
  const receipt = record === null ? null : parseReceipt(record.body)
  const headBound = typeof headSha === "string" && receipt?.markerCommit === headSha
  const recordBound = headBound && receipt.final && receipt.summary.status === "finalized"
    && (receipt.summary.commit === undefined || receipt.summary.commit === headSha)
  add("record", recordBound,
    record === null ? "no Runtime Review comment on the pull request"
      : recordBound ? `record bound to head ${headSha.slice(0, 7)}`
        : headBound ? `record for head ${headSha.slice(0, 7)} is still being written`
          : `record bound to ${String(receipt.markerCommit ?? "unknown").slice(0, 7)}, head is ${String(headSha ?? "unknown").slice(0, 7)}`,
    CLAIM_CLASSES.COMPARISON)

  const body = typeof pr?.body === "string" ? pr.body : ""
  const mirrorPresent = body.includes(MIRROR_BEGIN) && body.includes(MIRROR_END)
  const mirrorBlock = mirrorPresent ? body.slice(body.indexOf(MIRROR_BEGIN), body.indexOf(MIRROR_END)) : ""
  const mirrorHead = mirrorPresent && citesHead(mirrorBlock, headSha)
  const staleness = mirrorHead ? mirrorStaleness(mirrorBlock, record?.body ?? null) : null
  const mirrorBound = mirrorHead && staleness === null
  add("mirror", mirrorBound,
    !mirrorPresent ? "no evidence mirror in the pull request body"
      : !mirrorHead ? "evidence mirror in the body does not name the head commit"
        : mirrorBound ? "evidence mirror in the body names the head commit" : `evidence mirror in the body is stale: ${staleness}`,
    CLAIM_CLASSES.CONSUMPTION)

  const consumers = new Map()
  const reviewerStates = new Map()
  const outputs = []
  const receipts = []
  const destinations = recordDestinations(record?.body ?? null)
  const recordAt = recordBound ? recordFinalizedAt(recordEdits, headSha) : null
  const checkAt = readyAt(checks, headSha)
  add("Garnet record ready", checkAt !== null, checkAt === null ? "no completed readiness check for this head" : `completed at ${checkAt}`, CLAIM_CLASSES.CHECK)
  if (recordBound) add("record timing", recordAt !== null, recordAt === null ? "record finalization time unknown" : `first finalized for this head at ${recordAt}`, CLAIM_CLASSES.CONSUMPTION)
  const context = { headSha, receipt, destinations }
  const humanOrAgent = (login) => typeof login === "string" && !/^garnet/i.test(login) && !EXCLUDED_LOGINS.includes(login) && login !== pr?.author?.login
  const responseAts = [
    ...[...reviews, ...reviewComments].filter((entry) => humanOrAgent(entry.user?.login)).map((entry) => entry.submitted_at ?? entry.created_at ?? null),
    ...comments.filter((entry) => entry !== record && humanOrAgent(entry.user?.login)).map((entry) => editedReviewerComment(entry) ? entry.updated_at : entry.created_at ?? null),
  ]
  const receive = (row, kind) => {
    const login = row.user?.login
    if (kind !== "devin-review-api" && !humanOrAgent(login)) return
    const reviewer = reviewerApp(login) ?? login
    const text = typeof row.body === "string" ? row.body : ""
    const edited = kind === "comment" && editedReviewerComment(row)
    const at = edited ? row.updated_at : row.submitted_at ?? row.created_at ?? null
    const commit = reviewedCommit(row, kind)
    const onHead = kind === "comment"
      ? !edited || citesHeadInProse(text, headSha, { exact: true })
      : typeof headSha === "string" && commit === headSha
    const afterCheck = after(at, checkAt) && Date.parse(at) > Date.parse(checkAt)
    const classified = bindToRecord(at, classifyUtterance(text, context), recordAt)
    const citesRecordHead = classified?.headBound === true
      && (classified.tier === RECEIPT_TIERS.UTTERANCE || citesHeadInProse(text, headSha))
    const qualifies = recordBound && onHead && afterCheck && citesRecordHead && classified?.unverifiedMirror !== true && classified?.verifiedMcp !== true
    const state = String(row.state ?? "").toLowerCase() || "comment"
    outputs.push({ reviewer, text, at: kind === "devin-review-api" ? row.startedAt : at, onHead, state, source: row.source })
    const detail = qualifies ? [6, "cited the head-bound record after the check"]
      : !onHead ? [1, "output is not bound to this head"]
        : beforeRecord(at, recordAt) ? [3, "ran before record"]
          : checkAt === null || !Number.isFinite(Date.parse(at)) ? [2, "review timing not established"]
            : !afterCheck ? [3, "ran before record"]
              : classified?.headBound === true && classified.verifiedMcp === true ? [5, "reported evidence verified via Garnet MCP"]
                : classified?.headBound === true && classified.unverifiedMirror === true ? [5, "reported an unverified PR-body mirror"]
                  : [4, "ran after record; no matching evidence line or head citation"]
    if (detail[0] > (reviewerStates.get(reviewer)?.[0] ?? 0)) reviewerStates.set(reviewer, detail)
    if (classified !== null) receipts.push(receiptFrom(row, kind, classified, { at, headSha, extra: {
      ...(kind === "review" ? { state } : {}), qualifies, timing: detail[1],
    } }))
    if (qualifies && !consumers.has(reviewer)) consumers.set(reviewer, `${login} (${kind === "review" ? `review ${state}` : kind === "devin-review-api" ? "API findings" : "comment"})`)
  }
  for (const row of reviews) if (row.state !== "PENDING") receive(row, "review")
  for (const row of reviewComments) receive(row, "review-comment")
  for (const row of comments) if (row !== record) receive(row, "comment")
  for (const row of devinReviewFindings) receive({
    user: { login: "Devin Review" }, commit_id: row.headSha, submitted_at: row.acceptedAt ?? row.startedAt, body: row.findingsText,
    startedAt: row.startedAt, source: row.source,
  }, "devin-review-api")
  for (const reviewer of Object.keys(REVIEWER_APPS)) {
    if (!reviewerStates.has(reviewer)) reviewerStates.set(reviewer, [0, "not installed (no PR output observed)"])
  }
  for (const [reviewer, [rank, detail]] of reviewerStates) add(reviewer, rank === 6, detail, CLAIM_CLASSES.CONSUMPTION)
  const unique = [...consumers.values()]
  const signals = tallyReceipts(receipts)
  add("consumers", unique.length > 0,
    unique.length > 0 ? `head-bound citation by ${unique.join(", ")}` : "no reviewer or agent cited the head-bound record",
    CLAIM_CLASSES.CONSUMPTION)
  add("receipts", receipts.length > 0,
    receipts.length > 0
      ? `${describeSignals(signals)} · ${[...new Set(receipts.map((row) => row.login))].join(", ")}`
      : "no reviewer or agent utterance touches runtime evidence",
    CLAIM_CLASSES.CONSUMPTION)

  const garnetChecks = checks.filter((check) => /garnet/i.test(String(check.name ?? "")))
  const settled = garnetChecks.filter((check) => check.status === "completed")
  add("check", garnetChecks.length > 0 && settled.length === garnetChecks.length,
    garnetChecks.length === 0 ? "no Garnet check on the head commit"
      : settled.length === garnetChecks.length
        ? garnetChecks.map((check) => `${check.name}: ${check.conclusion ?? "completed"}`).join(" · ")
        : `${garnetChecks.length - settled.length} of ${garnetChecks.length} Garnet check(s) still running`,
    CLAIM_CLASSES.CHECK)

  const consumed = recordBound && unique.length > 0
  const funnel = buildFunnel({ recordBound, mirror: mirrorBound, rereviewAt: rereviewRequestedAt(comments, headSha), recordAt: recordAt ?? checkAt, receipts, responseAts, comments, headSha })
  const strictGrounding = scoreReviewerGrounding({ headSha, checkAt, recordAt,
    record: recordBound && receipt.summary.commit === headSha ? receipt : null, comments, outputs })
  return { headSha, consumed, consumers: unique, mirror: mirrorBound, recordBound, recordAt, checkAt, receipts, signals, destinations, funnel, findings, strictGrounding }
}

/**
 * One line: which funnel stages were observed, how each strong receipt arrived,
 * and the manual UAT fields as they stand.
 * @param {ReturnType<typeof buildFunnel>} funnel
 * @returns {string}
 */
export function describeFunnel(funnel) {
  const stages = ["delivered", "visible", "rereviewRequested", "attention", "grounded", "observation"]
    .map((stage) => `${stage} ${funnel[stage] === true ? "yes" : "no"}`)
  const how = funnel.consumedHow.length === 0 ? "consumed-how: none" : `consumed-how: ${funnel.consumedHow.map((row) => `${row.who ?? "unknown"} (${row.tier}, ${row.where}, ${row.path})`).join("; ")}`
  const uat = `cold-read ${funnel.coldRead === null ? "not yet rated" : `${funnel.coldRead} of 5`} · decision-impact ${funnel.decisionImpact} · attribution ${funnel.attribution} · value-hypothesis ${funnel.valueHypothesis}`
  return `${stages.join(" · ")} · ${how} · ${uat}`
}

export function renderConsumeReport(result, { prUrl }) {
  const lines = []
  lines.push(`<!-- garnet:consume pr=${prUrl} head=${result.headSha ?? "unknown"} consumed=${result.consumed} -->`)
  lines.push(`### Consumption · ${prUrl}`)
  lines.push("")
  lines.push(`head: ${result.headSha !== null ? `\`${result.headSha.slice(0, 7)}\` · \`${result.headSha}\`` : "undeterminable"}`)
  lines.push("")
  lines.push(result.consumed
    ? `**consumed** · ${result.consumers.length} reviewer(s) or agent(s) cited the head-bound record · ${CLAIM_CLASSES.CONSUMPTION}`
    : `**not consumed** · no qualifying citation after Garnet record ready · ${CLAIM_CLASSES.CONSUMPTION}`)
  lines.push("")
  lines.push("| check | state | detail | claim class |")
  lines.push("|---|---|---|---|")
  for (const finding of result.findings) lines.push(`| ${finding.kind} | ${finding.ok ? "yes" : "no"} | ${finding.detail} | ${finding.claimClass} |`)
  lines.push("")
  if (result.funnel !== undefined) {
    lines.push(`funnel: ${describeFunnel(result.funnel)}`)
    lines.push("")
  }
  if (result.strictGrounding !== undefined) {
    lines.push("#### Strict cohort grounding", "", "| reviewer | result |", "|---|---|")
    for (const [reviewer, status] of Object.entries(result.strictGrounding)) lines.push(`| ${reviewer} | ${status} |`)
    lines.push("")
  }
  const receipts = Array.isArray(result.receipts) ? result.receipts : []
  if (receipts.length > 0) {
    lines.push(`#### Receipts · ${describeSignals(result.signals)}`)
    lines.push("")
    lines.push("Receipts count only when they cite the current head after Garnet record ready.")
    lines.push("")
    lines.push("| tier | who | where | commit | matched | excerpt |")
    lines.push("|---|---|---|---|---|---|")
    for (const row of receipts) {
      const where = row.url !== null ? `[${row.kind}](${row.url})` : row.kind
      const commit = row.commit === null ? "—" : `\`${row.commit}\`${row.onHead === true ? " (head)" : ""}`
      const excerpt = row.excerpt === null ? "—" : row.excerpt.replace(/\|/g, "\\|")
      lines.push(`| ${row.tier}${row.headBound ? " (head-bound)" : ""} | ${row.login ?? "unknown"} | ${where} | ${commit} | ${row.matched.join(", ") || "—"} | ${excerpt} |`)
    }
    lines.push("")
  }
  assertVocabClean(lines.filter((line) => !line.startsWith("|")).join("\n"))
  return `${lines.join("\n")}\n`
}

export function consumePr(prUrl, { exec = run, write = null, comments: known = null, devinReviewFindings = [] } = {}) {
  const { owner, repo: name, number } = parsePrUrl(prUrl)
  const repo = `${owner}/${name}`
  const pr = viewPr(repo, number, { exec })
  const comments = Array.isArray(known) ? known : prComments(repo, number, { exec })
  const reviews = prReviews(repo, number, { exec })
  const reviewComments = prReviewComments(repo, number, { exec })
  const checks = typeof pr.headRefOid === "string" ? checkRuns(repo, pr.headRefOid, { exec }) : []
  const record = trustedRecord(comments)
  const recordEdits = issueCommentEdits(record?.node_id, { exec })
  const result = evaluateConsumption({ pr, comments, reviews, reviewComments, checks, recordEdits, devinReviewFindings })
  const report = renderConsumeReport(result, { prUrl })
  let path = null
  let rawPath = null
  if (typeof write === "string") {
    path = outPath(write, `pr-${number}-consume.md`)
    writeFileSync(path, report)
    rawPath = outPath(write, `pr-${number}-consume.json`)
    writeFileSync(rawPath, `${JSON.stringify({
      pr: prUrl, repo, number, headSha: result.headSha, checkedAt: new Date().toISOString(),
      consumed: result.consumed, consumers: result.consumers, mirror: result.mirror, recordBound: result.recordBound, recordAt: result.recordAt, checkAt: result.checkAt,
      signals: result.signals, destinations: result.destinations, receipts: result.receipts, funnel: result.funnel, findings: result.findings, strictGrounding: result.strictGrounding,
      sources: {
        comments: comments.map((row) => ({ id: row.id ?? null, login: row.user?.login ?? null, at: row.created_at ?? null, url: row.html_url ?? null, body: row.body ?? "" })),
        reviews: reviews.map((row) => ({ id: row.id ?? null, login: row.user?.login ?? null, at: row.submitted_at ?? null, state: row.state ?? null, commit: row.commit_id ?? null, url: row.html_url ?? null, body: row.body ?? "" })),
        reviewComments: reviewComments.map((row) => ({ id: row.id ?? null, login: row.user?.login ?? null, at: row.created_at ?? null, commit: reviewedCommit(row, "review-comment"), url: row.html_url ?? null, body: row.body ?? "" })),
        checks: checks.map((row) => ({ name: row.name ?? null, status: row.status ?? null, conclusion: row.conclusion ?? null, appId: row.app?.id ?? null, headSha: row.head_sha ?? null, completedAt: row.completed_at ?? null })),
        devinReviewFindings,
      },
    }, null, 2)}\n`)
  }
  return { repo, number, result, report, path, rawPath, rawRef: typeof write === "string" ? `out/${write}/pr-${number}-consume.json` : null }
}

/**
 * Fork pull requests that carry a Runtime Review comment: the set worth
 * checking for consumption. Returns numbers, newest first.
 * @param {string} fork owner/repo
 * @param {{limit?: number, state?: string, exec?: typeof run}} options
 * @returns {Array<{number: number, recorded: boolean, comments: object[]}>}
 */
export function harvestCandidates(fork, { limit = 50, state = "all", exec = run } = {}) {
  const prs = listPrs(fork, { limit, state, exec })
  return prs.map((row) => {
    const comments = prComments(fork, row.number, { exec })
    return { number: Number(row.number), recorded: trustedRecord(comments) !== null, comments }
  })
}

/**
 * `replay harvest`: one row per fork pull request, for the board and the notes.
 * @param {Array<{number: number, result: ReturnType<typeof evaluateConsumption>|null, skipped?: string}>} rows
 * @param {{fork: string}} context
 */
export function renderHarvestReport(rows, { fork }) {
  const lines = []
  const checked = rows.filter((row) => row.result !== null)
  const consumed = checked.filter((row) => row.result.consumed)
  const withReceipts = checked.filter((row) => row.result.receipts.length > 0)
  lines.push(`### Consumption harvest · ${fork}`)
  lines.push("")
  lines.push(`${checked.length} pull request(s) with a record checked · ${consumed.length} consumed (head-bound) · ${withReceipts.length} with at least one receipt · ${rows.length - checked.length} skipped (no record)`)
  lines.push("")
  lines.push("| pull request | head | record | mirror | consumed | receipts |")
  lines.push("|---|---|---|---|---|---|")
  for (const row of rows) {
    if (row.result === null) {
      lines.push(`| ${row.number} | — | no | — | — | skipped: ${row.skipped ?? "no record"} |`)
      continue
    }
    const r = row.result
    lines.push(`| ${row.number} | ${r.headSha === null ? "—" : `\`${r.headSha.slice(0, 7)}\``} | ${r.recordBound ? "head-bound" : "not head-bound"} | ${r.mirror ? "yes" : "no"} | ${r.consumed ? `yes · ${r.consumers.join(", ")}` : "no"} | ${describeSignals(r.signals)} |`)
  }
  lines.push("")
  lines.push("A receipt is not consumption. Only head citations after Garnet record ready advance the ladder.")
  const scored = checked.filter((row) => row.result.strictGrounding !== undefined)
  if (scored.length > 0) {
    lines.push("", "#### Strict cohort grounding", "", `| reviewer | ${COHORT_STATES.join(" | ")} |`,
      `|---|${COHORT_STATES.map(() => "---|").join("")}`)
    for (const reviewer of Object.keys(COHORT_REVIEWERS)) {
      lines.push(`| ${reviewer} | ${COHORT_STATES.map((state) => scored.filter((row) => row.result.strictGrounding[reviewer] === state).length).join(" | ")} |`)
    }
  }
  assertVocabClean(lines.filter((line) => !line.startsWith("|")).join("\n"))
  return `${lines.join("\n")}\n`
}
