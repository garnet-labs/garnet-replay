/**
 * Stage 1 planner: replay a real upstream pull request onto the fork as two
 * commits. Commit 1 puts the touched paths in the state the change was made
 * against; commit 2 applies the change. The fork's own recording workflow
 * records both commits; when the fork has none, a recording workflow is added
 * in commit 1.
 *
 * The planner is pure: facts in, an ordered step list out. `--dry-run` prints
 * the same steps that `executePlan` runs, so what is shown is what happens.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { ghJson, run, branchHeadSha, upstreamPr as fetchUpstreamPr, forkDefaultBranch as ghForkDefaultBranch, latestRuntimeReviewComment, parseReplayMarker } from "./gh.mjs"
import { assertForkTarget, assertOneCommit, assertOutbound, assertOutboundPath, assertTwoCommits, repoFromUrl, stripUpstreamLeak } from "./guards.mjs"
import { parseVersionTransition, transitionPhrase } from "./observe.mjs"
import { OUT_DIR } from "./ledger.mjs"
import { waitForBaseRecord, waitForRecord } from "./wait.mjs"
import { addPushBranch, baselinePushExpected, canUpgradeBase } from "./base-baseline.mjs"
import { verifyPreparedPaths, verifyPreparedResume } from "./replay-prepared.mjs"
import { GREPTILE_RULES, KIT_PATHS, REVIEWER_SKILL_ALIAS, REVIEWER_SKILL_ALIAS_TARGET, REVIEWER_SKILL_PATH, REVIEWER_SKILL_PHYSICAL_PATH } from "./ground.mjs"

/** Preserve approved fork guidance on upstream-based replay states, not just default branches. */
export function carryReviewerGuidance(plan, grounding) {
  const skillPath = grounding.skillPath ?? REVIEWER_SKILL_PATH
  const paths = [...KIT_PATHS.filter((path) => path !== REVIEWER_SKILL_PATH), skillPath, GREPTILE_RULES].filter((path) => typeof grounding.current[path] === "string")
  const removed = plan.steps.filter((step) => step.id === "change-remove").flatMap((step) => step.args)
  const protectedPaths = skillPath === REVIEWER_SKILL_PHYSICAL_PATH ? [...paths, REVIEWER_SKILL_ALIAS] : paths
  if ([...plan.paths, ...removed].some((path) => protectedPaths.includes(path))) throw new Error("replay changes must preserve reviewer guidance; merge reviewer policy separately")
  const source = grounding.sha
  const steps = [...plan.steps]
  const guardAt = steps.findIndex((step) => step.id === "verify-clean")
  if (guardAt >= 0) steps.splice(guardAt + 1, 0, { id: "reviewer-snapshot", kind: "read", note: "guard: approved reviewer policy has not moved", cmd: "git", args: ["-C", plan.work, "diff", "--exit-code", source, `origin/${plan.defaultBranch}`, "--", ...protectedPaths, ".greptile"] })
  const ensureBase = steps.find((step) => step.kind === "ensure-base")
  if (ensureBase !== undefined) {
    const index = steps.indexOf(ensureBase)
    steps[index] = { ...ensureBase, reviewerFrom: source, reviewerPaths: paths }
  } else if (plan.singleCommit !== true || plan.syncFork === true) {
    const at = steps.findIndex((step) => step.id === (plan.singleCommit === true ? "change-head" : "first-check"))
    if (at < 0) throw new Error("replay plan has no reviewer carry point")
    steps.splice(at, 0,
      { id: "reviewer-paths", kind: "prepared-paths", work: plan.work, paths, ref: source, destinationRef: "HEAD",
        ...(skillPath === REVIEWER_SKILL_PHYSICAL_PATH ? { reviewerSkillAlias: true } : {}) },
      { id: "carry-reviewers", kind: "write-local", note: "preserve fork reviewer guidance", cmd: "git", args: ["-C", plan.work, "checkout", source, "--", ...paths] },
      { id: "carry-reviewers-add", kind: "write-local", cmd: "git", args: ["-C", plan.work, "add", "-f", "--", ...paths] })
  }
  if (plan.singleCommit !== true) {
    const at = steps.findIndex((step) => step.id === "change-check")
    if (at < 0) throw new Error("replay plan has no head reviewer carry point")
    if (ensureBase !== undefined) {
      steps.splice(at, 0, { id: "head-reviewers", kind: "carry-base-reviewers", reviewerFrom: source, reviewerPaths: paths })
    } else {
      steps.splice(at, 0,
        { id: "head-reviewer-paths", kind: "prepared-paths", work: plan.work, paths, ref: source, destinationRef: "HEAD",
          ...(skillPath === REVIEWER_SKILL_PHYSICAL_PATH ? { reviewerSkillAlias: true } : {}) },
        { id: "head-reviewers", kind: "write-local", note: "preserve reviewer guidance on the head", cmd: "git", args: ["-C", plan.work, "checkout", source, "--", ...paths] },
        { id: "head-reviewers-add", kind: "write-local", cmd: "git", args: ["-C", plan.work, "add", "-f", "--", ...paths] })
    }
  }
  return { ...plan, steps, contextPaths: [...new Set([...(plan.contextPaths ?? []), ...paths])], reviewerPaths: paths }
}

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const RECORD_TEMPLATE = join(ROOT, "live", "templates", "garnet-record.yml")
export const RECORD_WORKFLOW_PATH = ".github/workflows/garnet-record.yml"
export const DEPENDABOT_CONFIG_PATH = ".github/dependabot.yml"
export const GARNET_ACTION_PIN = "800806fc092862eab406a1e7fab048a3608cfbef"
/** The release tag that covers GARNET_ACTION_PIN; written next to the pin as a comment. */
export const GARNET_ACTION_PIN_LABEL = "v2.6.1"
/** Recording workflows that must remain coupled to their own action version. */
export const REPIN_EXCLUDED_WORKFLOW_PATHS = Object.freeze([
  ".github/workflows/garnet-dependabot-record.yml",
  ".github/workflows/garnet-oidc-canary.yml",
  ".github/workflows/garnet-jibril-release-gate*.yml",
])
const REPLAY_IDENTITY_RE = /<!--\s*change-id:([0-9a-f]{64})\s+attempt:([0-9a-f]{64})\s*-->/i

/** Dependabot `package-ecosystem` per harness ecosystem. */
export const DEPENDABOT_ECOSYSTEMS = Object.freeze({
  npm: "npm",
  pnpm: "npm",
  yarn: "npm",
  cargo: "cargo",
  ruby: "bundler",
  uv: "uv",
  go: "gomod",
  bun: "bun",
})

/** Install commands recorded per ecosystem when a recording workflow is added. */
export const INSTALL_COMMANDS = Object.freeze({
  bun: "bun install --frozen-lockfile",
  npm: "npm ci --ignore-scripts=false",
  pnpm: "corepack enable && pnpm install --no-frozen-lockfile",
  yarn: "corepack enable && yarn install",
  cargo: "cargo fetch --locked && cargo build --locked",
  ruby: "bundle install",
  uv: "uv sync --frozen",
  go: "go mod download && go build ./...",
})

export const ECOSYSTEM_BY_LOCKFILE = Object.freeze({
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "Cargo.lock": "cargo",
  "Gemfile.lock": "ruby",
  "uv.lock": "uv",
  "go.sum": "go",
  "go.mod": "go",
  "bun.lock": "bun",
  "bun.lockb": "bun",
})

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function sortedStrings(value) {
  return Array.isArray(value) ? [...value].filter((entry) => typeof entry === "string").sort() : []
}

function transitionIdentity(transition) {
  if (transition === null || typeof transition !== "object" || Array.isArray(transition)) return null
  return {
    name: typeof transition.name === "string" ? transition.name : null,
    from: typeof transition.from === "string" ? transition.from : null,
    to: typeof transition.to === "string" ? transition.to : null,
  }
}

function writeContentIdentity(steps) {
  const prepared = (Array.isArray(steps) ? steps : []).find((step) => step.id === "prepared-states")
  if (prepared !== undefined) {
    return [
      ...Object.entries(prepared.baseline ?? {}).map(([path, content]) => ({ id: `first-file:${path}`, content })),
      ...Object.entries(prepared.change ?? {}).map(([path, content]) => ({ id: `change-file:${path}`, content })),
    ].sort((left, right) => left.id.localeCompare(right.id))
  }
  return (Array.isArray(steps) ? steps : [])
    .filter((step) => step.id !== "pr-body" && typeof step.writeFileContent?.content === "string")
    .map((step) => ({ id: step.id, content: step.writeFileContent.content }))
    .sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * Stable logical-change and exact-attempt identities. The branch is excluded:
 * changing `--branch` must not create a second open pull request for the same
 * work.
 * @param {Record<string, unknown>} plan
 * @returns {{logicalId: string, attemptId: string}}
 */
export function replayIdentity(plan) {
  const upstreamPr = Number(plan.upstreamPr)
  const logical = Number.isInteger(upstreamPr) && upstreamPr > 0
    ? { kind: "upstream-pr", upstream: plan.upstream, upstreamPr }
    : {
        kind: plan.mode ?? "replay",
        shape: plan.shape ?? null,
        transition: transitionIdentity(plan.transition),
        packageDir: plan.packageDir ?? null,
        paths: sortedStrings(plan.paths),
      }
  const logicalId = digest(logical)
  const attemptId = digest({
    logicalId,
    baseSha: plan.baseSha ?? null,
    headSha: plan.headSha ?? null,
    ...(typeof plan.firstCommitSha === "string" ? { firstCommitSha: plan.firstCommitSha } : {}),
    baseRef: plan.baseRef ?? plan.defaultBranch ?? null,
    scope: plan.scope ?? null,
    record: plan.record ?? null,
    ecosystem: plan.ecosystem ?? null,
    firstPaths: sortedStrings(plan.firstPaths),
    recordWorkflows: sortedStrings(plan.recordWorkflows),
    recordFilters: plan.recordFilters ?? null,
    messages: plan.messages ?? null,
    writes: writeContentIdentity(plan.steps),
  })
  return { logicalId, attemptId }
}

export function replayIdentityMarker({ logicalId, attemptId }) {
  return `<!-- change-id:${logicalId} attempt:${attemptId} -->`
}

export function replayIdentityFromBody(body) {
  const match = REPLAY_IDENTITY_RE.exec(String(body ?? ""))
  return match === null ? null : { logicalId: match[1].toLowerCase(), attemptId: match[2].toLowerCase() }
}

function withoutReplayIdentity(body) {
  return String(body ?? "").replace(REPLAY_IDENTITY_RE, "").trim()
}

/**
 * Add the remote claim marker to a plan and to its pull-request body step.
 * @param {Record<string, any>} plan
 * @returns {Record<string, any>}
 */
export function withReplayIdentity(plan) {
  const identity = replayIdentity(plan)
  const marker = replayIdentityMarker(identity)
  const body = `${withoutReplayIdentity(plan.body)}\n\n${marker}\n`
  const steps = plan.steps.map((step) => step.id === "pr-body"
    ? { ...step, writeFileContent: { ...step.writeFileContent, content: body } }
    : step)
  return { ...plan, ...identity, body, steps }
}

function sameTransition(left, right) {
  const a = transitionIdentity(left)
  const b = transitionIdentity(right)
  return a !== null && b !== null && a.name === b.name && a.from === b.from && a.to === b.to
}

function legacyReplayMatch(row, plan) {
  const upstreamPr = Number(plan.upstreamPr)
  if (Number.isInteger(upstreamPr) && upstreamPr > 0) return Number(row.upstreamPr) === upstreamPr
  return (row.mode ?? "replay") === (plan.mode ?? "replay") &&
    sameTransition(row.transition, plan.transition) &&
    (row.packageDir ?? null) === (plan.packageDir ?? null)
}

/**
 * Return the conflicting open pull request, or null. Marker matches are the
 * canonical shared claim; exact legacy title/body and ledger rows cover work
 * opened before markers existed.
 * @param {Record<string, any>} target
 * @param {Record<string, any>} plan
 * @param {Record<string, any>[]} openPrs
 * @returns {Record<string, any>|null}
 */
export function replayAdmissionConflict(target, plan, openPrs) {
  const claimedNumbers = new Set(
    (target.replays ?? [])
      .filter((row) => row.logicalId === plan.logicalId || legacyReplayMatch(row, plan))
      .map((row) => Number(row.forkPr))
      .filter((number) => Number.isInteger(number) && number > 0),
  )
  const expectedBody = withoutReplayIdentity(plan.body)
  for (const pr of openPrs) {
    if (pr.headRefName === plan.branch) continue
    const identity = replayIdentityFromBody(pr.body)
    const markerMatch = identity?.logicalId === plan.logicalId
    const legacyBodyMatch = identity === null && pr.title === plan.title && withoutReplayIdentity(pr.body) === expectedBody
    if (markerMatch || legacyBodyMatch || claimedNumbers.has(Number(pr.number))) return pr
  }
  return null
}

/**
 * Read the fork's open pull requests and refuse a second branch claiming the
 * same logical change.
 * @param {Record<string, any>} target
 * @param {Record<string, any>} plan
 * @param {{exec?: Function, openPrs?: Record<string, any>[]}} [options]
 */
export function assertReplayAdmission(target, plan, { exec = run, openPrs = null } = {}) {
  const listed = openPrs === null
    ? ghJson([
        "pr", "list", "--repo", plan.fork, "--state", "open", "--limit", "100",
        "--json", "number,headRefName,title,body,url",
      ], { exec })
    : openPrs
  const conflict = replayAdmissionConflict(target, plan, Array.isArray(listed) ? listed : [])
  if (conflict !== null) {
    throw Object.assign(new Error(`open pull request ${conflict.url} already claims this logical change on ${conflict.headRefName}; reuse it or close/supersede it before using branch ${plan.branch}`), { reason: "DUPLICATE_REPLAY" })
  }
}

/** Pick the ecosystem from touched paths, or null when none is recognised. */
export function detectEcosystem(paths) {
  const rootLocks = paths.filter((path) => path in ECOSYSTEM_BY_LOCKFILE)
  const candidates = rootLocks.length > 0 ? rootLocks : paths
  const ecosystems = new Set()
  for (const path of candidates) {
    const name = path.split("/").pop()
    if (name in ECOSYSTEM_BY_LOCKFILE) ecosystems.add(ECOSYSTEM_BY_LOCKFILE[name])
  }
  if (ecosystems.size > 1) return null
  if (ecosystems.size === 1) return [...ecosystems][0]
  if (paths.some((path) => path.split("/").pop() === "package.json")) return "npm"
  if (paths.some((path) => path.split("/").pop() === "pyproject.toml")) return "uv"
  if (paths.some((path) => path.split("/").pop() === "Cargo.toml")) return "cargo"
  if (paths.some((path) => path.split("/").pop() === "Gemfile")) return "ruby"
  return null
}

export function slugPart(value) {
  return String(value).toLowerCase().replace(/^@/, "").replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "")
}

/**
 * Routine branch name: `deps/<package>-<version>` when the title carries a
 * transition, `chore/manifests-<n>` when every touched path is a manifest,
 * `chore/update-<n>` otherwise.
 */
export function branchName({ transition = null, upstreamPr, paths = [] }) {
  if (transition !== null && typeof transition.name === "string" && typeof transition.to === "string") {
    return `deps/${slugPart(transition.name)}-${slugPart(transition.to)}`
  }
  const number = Number(upstreamPr)
  if (!Number.isInteger(number) || number <= 0) throw new Error(`invalid --pr '${upstreamPr}'`)
  return `chore/${allManifests(paths) ? "manifests" : "update"}-${number.toString(36)}`
}

function listPaths(paths, limit = 6) {
  const shown = paths.slice(0, limit)
  const more = paths.length - shown.length
  return shown.map((path) => `- ${path}`).join("\n") + (more > 0 ? `\n- and ${more} more` : "")
}

const MANIFEST_FILE_RE =
  /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|Cargo\.toml|Cargo\.lock|pyproject\.toml|uv\.lock|requirements[^/]*\.txt|go\.mod|go\.sum|Gemfile|Gemfile\.lock|\.nvmrc|\.tool-versions)$/

/**
 * Whether every path is a dependency manifest or lockfile, so "dependency
 * manifests" is an honest name for the set.
 * @param {string[]} paths
 * @returns {boolean}
 */
export function allManifests(paths) {
  return paths.length > 0 && paths.every((path) => MANIFEST_FILE_RE.test(path))
}

export function contextCommitMessage(paths, { firstPaths = [], transition = null, instrument = false } = {}) {
  if (firstPaths.length > 0 && transition !== null) {
    return `chore(deps): bump ${transition.name} ${transitionPhrase(transition)}\n\n${listPaths(firstPaths)}`
  }
  if (paths.length > 0 && paths.every((path) => path.startsWith(".github/"))) {
    return [instrument ? "ci: update workflow configuration" : "ci: record dependency installs on pull requests", "", listPaths(paths)].join("\n")
  }
  const subject = allManifests(paths) ? "chore(deps): sync dependency manifests before update" : "chore: sync touched files before update"
  return [subject, "", listPaths(paths)].join("\n")
}

/**
 * The `.github/` paths a plan writes into commit 1 (recording workflow,
 * Dependabot configuration, a carried recorder). When the touched paths already
 * match the change's base, these are all commit 1 stages and its message
 * follows them.
 * @param {{steps?: Array<{id: string, writeFileContent?: {file: string}, args?: string[]}>, work?: string}} plan
 * @returns {string[]}
 */
export function workflowOnlyFirstPaths(plan) {
  const steps = Array.isArray(plan.steps) ? plan.steps : []
  const out = []
  for (const step of steps) {
    if (step.id === "first-record" || step.id === "first-dependabot") {
      const file = step.writeFileContent?.file
      if (typeof file === "string" && typeof plan.work === "string") out.push(relative(plan.work, file))
    }
    if (step.id === "first-fork-record" && Array.isArray(step.args)) {
      const at = step.args.indexOf("--")
      if (at >= 0) out.push(...step.args.slice(at + 1))
    }
  }
  return out
}

/**
 * Paths commit 1 staged that a `context` plan did not expect: anything but the
 * paths the plan itself adds (`contextPaths`) and its `--first` paths. Empty for
 * every other plan.
 * @param {{firstStages?: string, firstPaths?: string[], contextPaths?: string[]}} plan
 * @param {string[]} staged
 * @returns {string[]}
 */
export function firstStagesMismatch(plan, staged) {
  if (plan.firstStages !== "context") return []
  const allowed = new Set([...(Array.isArray(plan.firstPaths) ? plan.firstPaths : []), ...(Array.isArray(plan.contextPaths) ? plan.contextPaths : [])])
  return staged.filter((path) => !allowed.has(path))
}

/**
 * The directories Dependabot should watch, from the dependency manifests a
 * change touches: `/` for a root manifest, `/frontend` for `frontend/package.json`.
 * `/` alone when the change touches no manifest.
 * @param {string[]} paths
 * @returns {string[]}
 */
export function manifestDirectories(paths) {
  const dirs = paths.filter((path) => MANIFEST_FILE_RE.test(path)).map((path) => {
    const dir = dirname(path)
    return dir === "." ? "/" : `/${dir}`
  })
  const unique = [...new Set(dirs)].sort()
  return unique.length > 0 ? unique : ["/"]
}

/**
 * Commit 1's message once the staged paths are known: the planned message names the
 * touched paths, but when the fork already sits at the base only the recording
 * workflow is staged and the message has to say so.
 * @param {string[]} staged paths `git diff --cached --name-only` reported
 * @param {string} planned the message the plan carried
 * @returns {string}
 */
export function resolvedFirstMessage(staged, planned) {
  if (staged.length > 0 && staged.every((path) => path.startsWith(".github/"))) return contextCommitMessage(staged)
  return planned
}

function assertMessageWithCarriedPaths(message, carried, upstream) {
  for (const path of carried) assertOutboundPath(path, upstream)
  const pathLines = new Set(carried.map((path) => `- ${path}`))
  assertOutbound(message.split("\n").filter((line) => !pathLines.has(line)).join("\n"), upstream)
}

function baselinePlanSteps({ fork, baseBranch, baseSha, carryFrom, carry, copyPaths = carry, workflowBodies, recordRoots, message, instrument = null }) {
  if (recordRoots.length === 0) throw new Error("cannot prepare baseline: no recording entry workflow")
  const jobSuffix = instrument === null || !recordRoots.includes(instrument.path) ? null : ` (record-job-${instrument.job})`
  const baseWorkflows = {}
  for (const path of carry) {
    let body = workflowBodies?.[path]
    if (typeof body !== "string") throw new Error(`cannot prepare baseline: workflow ${path} is unreadable`)
    if (jobSuffix !== null && body.includes(jobSuffix)) throw new Error("cannot prepare baseline: recording job name marker already exists")
    if (jobSuffix !== null && instrument.path === path) body = markBaselineJob(body, instrument.job, jobSuffix)
    baseWorkflows[path] = recordRoots.includes(path) ? addPushBranch(body, baseBranch) : body
  }
  const changedPaths = carry.filter((path) => baseWorkflows[path] !== workflowBodies[path])
  const expected = recordRoots.filter((path) => baselinePushExpected(baseWorkflows[path], baseBranch, changedPaths))
  if (expected.length === 0) throw new Error("cannot prepare baseline: no carried entry workflow is expected to run on this branch and carry commit")
  return [{ id: "ensure-base", kind: "ensure-base", target: fork, baseBranch, baseSha, carryFrom, carry, copyPaths, baseWorkflows, message,
    note: `set ${baseBranch} on the fork to the change's base carrying the fork's recording workflow (skipped when it already does)` },
  { id: "wait-base-record", kind: "wait-base-record", target: fork, baseBranch, workflows: expected,
    ...(jobSuffix === null ? {} : { jobSuffix }),
    note: jobSuffix === null ? "require successful recording push runs at the exact base tip before publishing the change (45 min / 30 sec)"
      : `require every ${instrument.job} job and sensor to succeed at the exact base tip (45 min / 30 sec)` }]
}

export function changeCommitMessage(upstreamTitle, upstream, { paths = [], firstPaths = [], transition = null } = {}) {
  let subject = stripUpstreamLeak(upstreamTitle, upstream).split("\n")[0]
    .replace(/^\s*\[[^\]]*\]\s*/, "").replace(/\s*\(\s*\)\s*$/, "").replace(/[\s:·-]+$/, "").trim()
  if (firstPaths.length > 0 && transition !== null) {
    subject = `chore(deps): allow ${transition.name} install scripts`
  }
  if (subject === "") subject = "chore(deps): update dependency manifests"
  if (subject.length > 72) subject = `${subject.slice(0, 69).replace(/\s+\S*$/, "")}…`
  const changed = firstPaths.length > 0 ? paths.filter((path) => !firstPaths.includes(path)) : paths
  return `${subject}\n\n${listPaths(changed)}`
}

export function prBodyText({ transition = null, firstPaths = [], paths = [], complete = false, firstCommitSha = null } = {}) {
  if (transition !== null && firstPaths.length > 0) {
    return `Bumps \`${transition.name}\` ${transitionPhrase(transition)}. It runs an install script, so the second commit adds it to the build-script allowlist.\n`
  }
  if (transition !== null) {
    return `Bumps \`${transition.name}\` ${transitionPhrase(transition)}.\n`
  }
  const what = allManifests(paths) ? "dependency manifest" : "file"
  const count = paths.length === 1 ? `One ${what}` : `${paths.length} ${what}s`
  const opening = typeof firstCommitSha === "string"
    ? "Two commits: the first is an earlier push of this change, the second is its final state."
    : "Two commits: the first prepares the branch, the second is the change itself."
  return `${opening}\n\n${count}:\n\n${listPaths(paths, complete ? Infinity : 6)}\n`
}

/**
 * Publishing steps shared by both planners. Commit 1 is pushed alone and the
 * pull request opened on it; commit 2 is pushed only after commit 1 has a
 * record, so the App compares the change against a recorded previous commit.
 * With both commits in one push only the head is recorded and no comparison
 * exists. Records for the pushed commit are waited on by `executePlan`.
 *
 * A rerun rebuilds the two commits locally with new ids, so the fork branch is
 * matched by tree, and when the default branch has moved since the first run,
 * by patch id against the fork commit's parent: commit 1 published → wait for
 * its record, then push commit 2 on top of the published commit 1; both
 * published → nothing to push; any other head on the branch → refuse.
 * @param {{fork: string, branch: string, defaultBranch: string, bodyFile: string, body: string, title: string, draft: boolean, work: string, label?: string|null}} input
 * @returns {Record<string, unknown>[]}
 */
export function publishSteps({ fork, branch, defaultBranch, bodyFile, body, title, draft, work, label = null, labelStartsRecording = false }) {
  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  return [
    { id: "find-pr", kind: "read", capture: "existingPr", note: "reuse an existing fork pull request on this branch", cmd: "gh", args: ["pr", "list", "--repo", fork, "--head", branch, "--state", "all", "--json", "number,state,isDraft,url,baseRefName"] },
    { id: "reconcile", kind: "reconcile", branch, baseRef: defaultBranch, work, note: "match the fork branch against commit 1 and commit 2 by tree, then by patch; a closed pull request's branch is not reused" },
    { id: "push-first", kind: "write-remote", target: fork, skipIf: "existingPr", note: `push commit 1 alone to ${branch} on the fork`, ...g("push", "--set-upstream", "origin", `HEAD~1:refs/heads/${branch}`) },
    { id: "pr-body", kind: "write-local", writeFileContent: { file: bodyFile, content: body }, autoReady: draft ? "after-first" : null, note: "write the pull request body" },
    {
      id: "pr-create", kind: "write-remote", target: fork, skipIf: "existingPr", capture: "createdPrUrl",
      note: `open a ${draft ? "draft " : ""}pull request on the fork (base ${defaultBranch})`,
      cmd: "gh", args: ["pr", "create", "--repo", fork, ...(draft ? ["--draft"] : []), "--base", defaultBranch, "--head", branch, "--title", title, "--body-file", bodyFile],
    },
    ...(labelStartsRecording ? labelAfterRecordSteps({ fork, branch, label, startsRecording: true }) : []),
    { id: "wait-first-record", kind: "wait-record", target: fork, skipIf: "changePublished", sha: "firstSha", note: "wait until commit 1 is recorded; the comparison on commit 2 needs it" },
    { id: "push-change", kind: "write-remote", target: fork, skipIf: "changePublished", note: `push commit 2 to ${branch} on the fork`, ...g("push", "origin", `HEAD:refs/heads/${branch}`) },
    ...(labelStartsRecording ? [] : labelAfterRecordSteps({ fork, branch, label })),
  ]
}

/**
 * A reviewer label goes on only after the head's record is finalized: the App
 * finalizes in the action's post step, and a reviewer labelled earlier reads
 * no record and is not re-triggered. No label, no wait. A label that gates the
 * fork's own recording workflow goes on at once instead, or nothing records.
 * @param {{fork: string, branch: string, label: string|null, startsRecording?: boolean}} input
 * @returns {object[]}
 */
export function labelAfterRecordSteps({ fork, branch, label, startsRecording = false }) {
  if (typeof label !== "string") return []
  const apply = { id: "pr-label", kind: "write-remote", target: fork, note: `label the fork pull request ${label} (the fork's own label; it never reaches the upstream)`, cmd: "gh", args: ["pr", "edit", branch, "--repo", fork, "--add-label", label] }
  if (startsRecording) return [{ ...apply, note: `${apply.note}; the label starts the fork's recording workflow, so it goes on when the pull request opens` }]
  return [
    { id: "wait-head-record", kind: "wait-record", head: true, target: fork, sha: "forkHeadSha", note: "wait until the head's record is finalized and bound to the head; the label goes on only then" },
    { id: "pr-label", kind: "write-remote", target: fork, skipIf: "headUnrecorded", note: `label the fork pull request ${label} (the fork's own label; it never reaches the upstream)`, cmd: "gh", args: ["pr", "edit", branch, "--repo", fork, "--add-label", label] },
  ]
}

/**
 * Which of the two local commits the fork branch already carries, by tree.
 * @param {{remoteTree: string|null, firstTree: string, headTree: string}} input
 * @returns {"none"|"first"|"both"|"mismatch"}
 */
export function publicationState({ remoteTree, firstTree, headTree }) {
  if (typeof remoteTree !== "string" || remoteTree === "") return "none"
  if (remoteTree === headTree) return "both"
  if (remoteTree === firstTree) return "first"
  return "mismatch"
}

export function workDirFor(slug) {
  return join(OUT_DIR, slug, "work")
}

/**
 * @param {object} input
 * @param {string} input.slug
 * @param {string} input.upstream            owner/repo, read-only
 * @param {string} input.fork                owner/repo, the only write target
 * @param {string} input.defaultBranch
 * @param {string|null} [input.forkDefaultSha] immutable fork default-branch snapshot; required when carrying its recorder
 * @param {number|string} input.upstreamPr
 * @param {string} [input.upstreamTitle]
 * @param {string} input.baseSha
 * @param {string} input.headSha
 * @param {{path:string,status:string,previous:string|null}[]} input.changes
 * @param {string[]} [input.firstPaths]      touched paths whose head state lands in commit 1
 * @param {boolean} [input.workExists]
 * @param {string|null} [input.work]           existing fork checkout to reuse (default: out/<slug>/work)
 * @param {"fork-workflow"|"inject"|"instrument"} [input.record]
 * @param {string|null} [input.ecosystem]
 * @param {string|null} [input.branch]
 * @param {{first?:string,change?:string,title?:string,body?:string}} [input.messages]
 * @param {boolean} [input.draft]
 * @param {boolean} [input.syncFork] fast-forward the fork's default branch to the change's base first
 * @param {string|null} [input.baseBranch] open the pull request against a fork branch set to the change's base instead of the default branch
 * @param {string[]} [input.recordWorkflows] the fork's recording workflow paths; exactly one is carried into commit 1 when the base branch lacks it
 * @param {Record<string,string>|null} [input.workflowBodies] pinned fork workflow bodies for transitive support-file carry
 * @param {string[]} [input.baseRecords] recording workflows the change's base already runs; with --base-branch nothing is carried then
 * @param {Record<string,string>|null} [input.baseWorkflowBodies] source-base recorder bodies for alternate-base push recording
 * @param {string|null} [input.firstCommitSha] earlier upstream pull-request commit used as the first recorded state
 * @param {string|null} [input.firstCommitMessage] subject line of the earlier upstream commit
 * @param {boolean} [input.allowBehind] go ahead when the fork branch is behind the change's base (a warning instead of a stop)
 * @param {string|null} [input.label] a label of the fork to put on the pull request after it opens
 * @param {boolean} [input.dependabotConfigured] whether the fork already has .github/dependabot.yml; when false and recording is injected, commit 1 adds one
 * @param {boolean} [input.twoCommit] require two distinct commits on the replay branch
 * @param {{path:string, content:string, headContent?:string, changes:string[], job:string, workflowBodies?:Record<string,string>}|null} [input.instrument] base and optional changed workflow prepared by instrumentWorkflow, with fork caller contents
 * @param {string[]|null} [input.recordPaths] the recording workflow's `on.pull_request.paths` filter; null when it runs on every pull request
 */
export function planReplay(input) {
  const {
    slug, upstream, fork, defaultBranch, forkDefaultSha = null, upstreamPr, upstreamTitle = "", baseSha, headSha, firstCommitSha = null, firstCommitMessage = null,
    changes = [], firstPaths = [], workExists = false, work: requestedWork = null, record = "fork-workflow", ecosystem = null,
    branch: requestedBranch = null, messages: overrides = {}, draft = true, syncFork = false, baseBranch = null, recordWorkflows = [],
    recordFilters = null, workflowBodies = null, baseRecords = [], baseWorkflowBodies = null, allowBehind = false, label = null, labelStartsRecording = false, dependabotConfigured = true, forkHoldsBase = null, instrument = null, twoCommit = false,
  } = input
  if (baseBranch !== null && (typeof baseBranch !== "string" || baseBranch === "" || baseBranch === defaultBranch)) {
    throw new Error(`--base-branch must name a fork branch other than ${defaultBranch}`)
  }
  if (baseBranch !== null && syncFork) throw new Error("--base-branch and --sync-fork are alternatives; pass one")
  const baseRecordsItself = baseBranch !== null && record === "fork-workflow" && baseRecords.length > 0
  const roots = baseRecordsItself ? [] : recordWorkflows
  const carried = baseBranch !== null && record === "fork-workflow" && workflowBodies !== null
    ? workflowCarryPaths(roots, workflowBodies) : roots
  if (baseBranch !== null && record === "fork-workflow" && carried.length === 0 && !baseRecordsItself) {
    throw new Error(`--base-branch starts from the change's base, which has no recording workflow of the fork; none was found on ${defaultBranch}, so pass --record inject`)
  }
  if (baseBranch !== null && record === "fork-workflow" && roots.length > 1) {
    throw new Error(`${defaultBranch} carries ${recordWorkflows.length} recording workflows; commit 1 carries one, so pass --record-workflow <path> with one of: ${recordWorkflows.join(", ")}`)
  }
  if ((forkDefaultSha !== null || (baseBranch !== null && record === "fork-workflow" && carried.length > 0))
    && (typeof forkDefaultSha !== "string" || !/^[0-9a-f]{40}$/i.test(forkDefaultSha))) {
    throw new Error("fork default-branch SHA unresolved; refusing to plan")
  }
  for (const path of carried) assertOutboundPath(path, upstream)
  if (label !== null && (typeof label !== "string" || label.trim() === "")) throw new Error("--label needs a label name")
  const baseRef = baseBranch ?? defaultBranch
  if (typeof fork !== "string" || fork === "") throw new Error(`target '${slug}' has no fork configured`)
  if (fork.toLowerCase() === String(upstream).toLowerCase()) throw new Error("fork must not be the upstream repository")
  if (typeof baseSha !== "string" || typeof headSha !== "string" || baseSha === "" || headSha === "") {
    throw new Error("upstream base/head sha unresolved; refusing to plan")
  }
  if (firstCommitSha !== null) {
    if (typeof firstCommitSha !== "string" || !/^[0-9a-f]{40}$/i.test(firstCommitSha)) {
      throw new Error("--first-commit must resolve to a full commit SHA")
    }
    if (firstCommitSha.toLowerCase() === headSha.toLowerCase()) throw new Error("--first-commit must not equal the pull request head")
    if (firstPaths.length > 0) throw new Error("--first-commit cannot be combined with --first")
    if (record === "instrument") throw new Error("--first-commit cannot be combined with --record instrument")
  }
  if (changes.length === 0) throw new Error("upstream pull request touched no files; nothing to replay")
  for (const path of firstPaths) {
    if (!changes.some((change) => change.path === path)) throw new Error(`--first path ${path} is not touched by the upstream change`)
  }
  if (record === "inject" && (typeof ecosystem !== "string" || !(ecosystem in INSTALL_COMMANDS))) {
    throw new Error(`no recording workflow on the fork and no install command for ecosystem ${String(ecosystem)}; pass --record fork-workflow after adding one`)
  }
  if (record === "instrument" && (instrument === null || typeof instrument.path !== "string" || typeof instrument.content !== "string" || !Array.isArray(instrument.changes) || typeof instrument.job !== "string")) {
    throw new Error("instrument mode needs workflow content and job")
  }

  const paths = changes.map((change) => change.path)
  const changePaths = paths.filter((path) => !firstPaths.includes(path))
  const instrumentPaths = record === "instrument" && instrument !== null ? [instrument.path] : []
  const reachablePaths = [...new Set([...changePaths, ...instrumentPaths])]
  const changesInstrument = record === "instrument" && instrument !== null && paths.includes(instrument.path)
  if (changesInstrument && firstPaths.includes(instrument.path)) {
    throw new Error("--first cannot include the selected recording workflow; omit it or choose another recording workflow")
  }
  if (changesInstrument && typeof instrument.headContent !== "string") {
    const choices = instrument.workflowInventory ?? []
    const detail = choices.length === 0
      ? "No pull_request workflow inventory was available."
      : choices.map((workflow) => {
          const editsWorkflow = paths.includes(workflow.path)
          const reachable = workflow.paths === null
            ? true
            : recordsAnyPath({ [workflow.path]: workflow.paths }, reachablePaths)
          const jobs = workflow.jobs.length === 0 ? "(no parsed jobs)" : workflow.jobs.map((job) => `${job}: edits-workflow=${editsWorkflow ? "yes" : "no"}, path-reachable=${reachable ? "yes" : "no"}`).join("; ")
          return `- ${workflow.path}: ${jobs}`
        }).join("\n")
    throw new Error(`the change edits ${instrument.path}; pick another workflow/job or another change\npull_request workflow choices:\n${detail}`)
  }
  const needsCaller = record === "instrument" && instrument !== null && [instrument.content, instrument.headContent]
    .some((body) => typeof body === "string" && hasWorkflowCallTrigger(body) && !hasPullRequestActivity(body, "synchronize"))
  const callerBodies = needsCaller ? { ...instrument.workflowBodies, [instrument.path]: instrument.content } : {}
  const callerPaths = needsCaller ? [...new Set([
    ...instrumentCallerPaths(instrument.path, callerBodies, baseRef, reachablePaths),
    ...(typeof instrument.headContent === "string" && hasWorkflowCallTrigger(instrument.headContent)
      ? instrumentCallerPaths(instrument.path, { ...callerBodies, [instrument.path]: instrument.headContent }, baseRef, reachablePaths)
      : []),
  ])] : []
  const callerSupport = callerPaths.filter((path) => path !== instrument.path)
  if (callerSupport.some((path) => changes.some((change) => change.path === path || change.previous === path))) {
    throw new Error("the change edits a carried reusable caller; pick another recording workflow")
  }
  if (changesInstrument) {
    if (!hasPullRequestActivity(instrument.headContent, "synchronize") && !(hasWorkflowCallTrigger(instrument.headContent) && callerPaths.length > 0)) {
      throw new Error("the changed recording workflow must run on pull_request synchronize; commit 2 would record nothing")
    }
    const headFilter = pullRequestPathFilter(instrument.headContent)
    if (headFilter !== null && !recordsAnyPath({ [instrument.path]: headFilter }, reachablePaths)) {
      throw new Error("the changed recording workflow excludes the replay paths; commit 2 would record nothing")
    }
  }
  const effectiveRecordFilters = record === "fork-workflow" || record === "instrument"
    ? recordFilters ?? (record === "instrument" && instrument !== null
      ? (() => {
          const filter = pullRequestPathFilter(instrument.content)
          return filter === null ? null : { [instrument.path]: filter }
        })()
      : null)
    : null
  if (effectiveRecordFilters !== null && firstCommitSha === null && !recordsAnyPath(effectiveRecordFilters, reachablePaths)) {
    const filters = [...new Set(Object.values(effectiveRecordFilters).flat())]
    throw new Error(`the fork's recording workflows run only when ${filters.join(", ")} change; commit 2 touches none of them, so it would record nothing. Pick a change that touches them or pass --record inject`)
  }
  const transition = firstCommitSha === null ? parseVersionTransition(upstreamTitle) : null
  const branch = requestedBranch ?? branchName({ transition, upstreamPr, paths })
  const work = requestedWork ?? workDirFor(slug)
  const bodyFile = join(OUT_DIR, slug, `replay-${upstreamPr}-body.md`)
  const forkUrl = `https://github.com/${fork}.git`
  const upstreamUrl = `https://github.com/${upstream}.git`

  const contextPaths = [
    ...(record === "inject" ? [RECORD_WORKFLOW_PATH] : []),
    ...(record === "instrument" && instrument !== null ? [instrument.path] : []),
    ...callerSupport,
    ...((record === "inject" || record === "instrument") && dependabotConfigured === false && typeof ecosystem === "string" && ecosystem in DEPENDABOT_ECOSYSTEMS ? [DEPENDABOT_CONFIG_PATH] : []),
    ...(carried.length > 0 && baseBranch !== null && record === "fork-workflow" ? carried : []),
  ]
  const instrumentBodies = instrument === null ? {} : { ...instrument.workflowBodies, [instrument.path]: instrument.content }
  const instrumentRoots = instrument === null ? [] : needsCaller
    ? callerPaths.filter((path) => hasPullRequestActivity(instrumentBodies[path], "synchronize"))
    : [instrument.path]
  if (baseBranch !== null && record === "instrument" && instrument !== null && !twoCommit && firstPaths.length === 0 &&
    (dependabotConfigured || !(typeof ecosystem === "string" && ecosystem in DEPENDABOT_ECOSYSTEMS))) {
    const recordRoots = instrumentRoots.filter((path) => hasPullRequestActivity(instrumentBodies[path], "opened") && callerAllowsBase(instrumentBodies[path], baseRef))
    if (recordRoots.length === 0) throw new Error("no instrumented recording workflow runs when a pull request opens against the alternate base")
    return planPureReplay({
      ...input,
      recordWorkflows: workflowCarryPaths(recordRoots, instrumentBodies),
      recordRoots,
      recordFilters: effectiveRecordFilters,
      workflowBodies: instrumentBodies,
      instrument: { path: instrument.path, job: instrument.job },
    })
  }
  if (baseBranch !== null && firstCommitSha === null && firstPaths.length === 0 &&
    !((record === "inject" || record === "instrument") && dependabotConfigured === false && typeof ecosystem === "string" && ecosystem in DEPENDABOT_ECOSYSTEMS)) {
    throw new Error("alternate-base recorder setup is already on the base; commit 1 would be empty. Specify meaningful first-state changes with --first <path> or --first-commit <sha>; this mode has no automatic one-commit fallback")
  }
  const holdsBase = syncFork || baseBranch !== null ? true : forkHoldsBase
  if (holdsBase === true && firstPaths.length === 0 && contextPaths.length === 0 && firstCommitSha === null) {
    throw new Error(
      `${fork}@${baseRef} already holds the touched paths as the change found them and commit 1 has nothing else to stage; pass --first <path> to carry one of the change's paths into commit 1`,
    )
  }
  const firstStages = firstCommitSha !== null ? "first-commit" : holdsBase === true ? "context" : holdsBase === false ? "touched" : "unknown"
  const messages = {
    first: overrides.first ?? (firstCommitSha !== null
      ? contextCommitMessage(paths, { firstPaths, transition })
      : firstStages === "context" && firstPaths.length === 0
        ? contextCommitMessage(contextPaths, { instrument: record === "instrument" })
        : contextCommitMessage(paths, { firstPaths, transition })),
    change: overrides.change ?? changeCommitMessage(upstreamTitle, upstream, { paths, firstPaths, transition }),
  }
  if (firstCommitSha !== null && (overrides.first === undefined || overrides.first === null) && typeof firstCommitMessage === "string" && firstCommitMessage.trim() !== "") {
    try {
      messages.first = assertOutbound(firstCommitMessage, upstream)
    } catch {}
  }
  const title = overrides.title ?? messages.change.split("\n")[0]
  const setupPaths = contextPaths.filter((path) => !paths.includes(path))
  const setupBody = setupPaths.length === 0 ? "" : `\nCommit 1 also prepares ${setupPaths.length} additional ${setupPaths.length === 1 ? "file" : "files"}:\n\n${setupPaths.map((path) => `- ${path}`).join("\n")}\n`
  const body = overrides.body ?? prBodyText({ transition, firstPaths, paths, complete: true, firstCommitSha }) + setupBody
  assertMessageWithCarriedPaths(messages.first, carried, upstream)
  assertMessageWithCarriedPaths(body, carried, upstream)
  for (const text of [branch, messages.change, title]) assertOutbound(text, upstream)
  assertForkTarget(forkUrl, fork)

  const atBase = changes.filter((change) => change.status !== "added").map((change) => change.previous ?? change.path)
  const atHead = changes.filter((change) => change.status !== "removed").map((change) => change.path)
  const firstAtHead = atHead.filter((path) => firstPaths.includes(path))
  const firstAtBase = atBase.filter((path) => !firstPaths.includes(path))
  const removedAtHead = changes.filter((change) => change.status === "removed" || change.previous !== null).map((change) => change.previous ?? change.path)
  const firstPresent = [...firstAtBase, ...firstAtHead]

  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  const firstStageSteps = firstCommitSha !== null
    ? [{
        id: "first-commit-paths",
        kind: "stage-revision",
        baseSha,
        revisionSha: firstCommitSha,
        capturePaths: "firstCommitPaths",
        checkRecordFilters: true,
        note: `commit 1: paths changed since the base as ${firstCommitSha.slice(0, 7)} had them`,
      }]
    : [
        { id: "first-remove", kind: "write-local", note: "commit 1: drop paths the change removes or renames", ...g("rm", "-q", "--ignore-unmatch", "--", ...paths) },
        ...(firstAtBase.length > 0 ? [{ id: "first-base", kind: "write-local", note: "commit 1: touched paths as the change found them", ...g("checkout", baseSha, "--", ...firstAtBase) }] : []),
        ...(firstAtHead.length > 0 ? [{ id: "first-head", kind: "write-local", note: "commit 1: paths carried ahead of the change", ...g("checkout", headSha, "--", ...firstAtHead) }] : []),
        ...(firstPresent.length > 0 ? [{ id: "first-add", kind: "write-local", note: "commit 1: stage the paths present after the reset", ...g("add", "-A", "--", ...firstPresent) }] : []),
      ]
  const changeStageSteps = firstCommitSha !== null
    ? [{
        id: "change-head",
        kind: "stage-revision",
        baseSha,
        revisionSha: headSha,
        includeCapture: "firstCommitPaths",
        note: "commit 2: apply the upstream head to the base-to-head and commit-1 paths",
      }]
    : [
        ...(removedAtHead.length > 0 ? [{ id: "change-remove", kind: "write-local", ...g("rm", "-q", "--ignore-unmatch", "--", ...removedAtHead) }] : []),
        { id: "change-head", kind: "write-local", note: "commit 2: the change itself", ...g("checkout", headSha, "--", ...atHead) },
        ...(changesInstrument ? [{ id: "change-instrument", kind: "write-local", writeFileContent: { file: join(work, instrument.path), content: instrument.headContent }, note: "commit 2: preserve recording in the changed workflow" }] : []),
        ...(atHead.length > 0 ? [{ id: "change-add", kind: "write-local", note: "commit 2: stage the paths present at the head", ...g("add", "-A", "--", ...atHead) }] : []),
      ]
  let baseSteps = []
  if (baseBranch !== null) {
    const baselineBodies = record === "fork-workflow" ? (baseRecordsItself ? baseWorkflowBodies : workflowBodies)
      : record === "inject" ? { [RECORD_WORKFLOW_PATH]: recordWorkflow(ecosystem, defaultBranch) }
        : instrumentBodies
    const baselineRoots = record === "fork-workflow" ? (baseRecordsItself ? baseRecords : roots)
      : record === "inject" ? [RECORD_WORKFLOW_PATH]
        : instrumentRoots
    if (baselineBodies === null) throw new Error("cannot prepare baseline: recording workflow contents are unreadable")
    const baselineCarry = workflowCarryPaths(baselineRoots, baselineBodies)
    const message = ["ci: carry the fork's recording workflow onto the replay base", "", "- Include the base branch in push recording for each entry workflow.", "", ...baselineCarry.map((path) => `- ${path}`)].join("\n")
    baseSteps = baselinePlanSteps({ fork, baseBranch, baseSha, carryFrom: forkDefaultSha ?? baseSha, carry: baselineCarry,
      copyPaths: [], workflowBodies: baselineBodies, recordRoots: baselineRoots, message })
  }
  const steps = [
    workExists
      ? { id: "fetch-fork", kind: "write-local", note: "reuse the fork checkout", ...g("fetch", "--prune", "origin") }
      : { id: "clone-fork", kind: "write-local", note: "clone the fork (never the upstream)", cmd: "git", args: ["clone", forkUrl, work] },
    { id: "remote-upstream", kind: "write-local", allowFail: true, note: "add a read-only upstream remote", ...g("remote", "add", "upstream", upstreamUrl) },
    { id: "remote-upstream-nopush", kind: "write-local", note: "disable pushing to upstream", ...g("remote", "set-url", "--push", "upstream", "DISABLED-no-push") },
    { id: "fetch-upstream", kind: "read", note: "fetch the upstream base commit and the pull request head ref", ...g("fetch", "--no-tags", "upstream", baseSha, `refs/pull/${upstreamPr}/head`) },
    { id: "verify-head", kind: "read", note: "guard: the recorded head sha must be the fetched pull request head", ...g("cat-file", "-e", `${headSha}^{commit}`) },
    ...(firstCommitSha !== null ? [{ id: "verify-first-commit", kind: "read", note: "guard: the selected earlier pull-request commit must be fetched", ...g("cat-file", "-e", `${firstCommitSha}^{commit}`) }] : []),
    { id: "verify-origin", kind: "read", capture: "originUrl", note: "guard: origin must be the fork", ...g("remote", "get-url", "origin") },
    { id: "verify-clean", kind: "read", capture: "worktreeStatus", note: "guard: the checkout must have no uncommitted changes", ...g("status", "--porcelain", "--untracked-files=no") },
    ...(forkDefaultSha !== null ? [{ id: "verify-fork-default", kind: "verify-fork-default", note: `guard: ${defaultBranch} still points to planned fork snapshot ${forkDefaultSha}` }] : []),
    ...(baseBranch !== null && firstCommitSha !== null ? [{ id: "verify-first-commit-workflows", kind: "check-revision-paths",
      baseSha, revisionSha: firstCommitSha, refusePaths: baseSteps.find((step) => step.id === "ensure-base").carry,
      note: "guard: the first commit must not edit carried baseline recording workflows" }] : []),
    ...(syncFork
      ? [
          { id: "sync-fork", kind: "write-remote", target: fork, note: `fast-forward ${defaultBranch} on the fork to the change's base (git refuses anything but a fast-forward)`, ...g("push", "origin", `${baseSha}:refs/heads/${defaultBranch}`) },
          { id: "sync-fork-fetch", kind: "read", ...g("fetch", "--prune", "origin") },
        ]
      : []),
    ...baseSteps,
    { id: "base-distance", kind: "read", capture: "baseBehind", allowBehind, note: `guard: how far ${baseRef} on the fork is behind the change's base`, ...g("rev-list", "--count", baseSha, `^origin/${baseRef}`) },
    { id: "branch", kind: "write-local", note: `create ${branch} from ${baseRef}`, ...g("checkout", "-B", branch, `origin/${baseRef}`) },
    ...firstStageSteps.map((step) => baseBranch !== null && step.capturePaths === "firstCommitPaths"
      ? { ...step, refusePaths: baseSteps.find((entry) => entry.id === "ensure-base").carry }
      : step),
    ...(record === "inject" ? [{ id: "first-record", kind: "write-local", writeFileContent: { file: join(work, RECORD_WORKFLOW_PATH), content: recordWorkflow(ecosystem, defaultBranch) }, note: "commit 1: add the recording workflow; Dependabot pull requests on the fork run it too" }, { id: "first-record-add", kind: "write-local", ...g("add", "--", RECORD_WORKFLOW_PATH) }] : []),
    ...(record === "instrument" && instrument !== null ? [{ id: "first-instrument", kind: "write-local", writeFileContent: { file: join(work, instrument.path), content: instrument.content }, note: `commit 1: update ${instrument.path}` }, { id: "first-instrument-add", kind: "write-local", ...g("add", "--", instrument.path) }] : []),
    ...callerSupport.flatMap((path, index) => [
      { id: `first-caller-${index}`, kind: "write-local", writeFileContent: { file: join(work, path), content: callerBodies[path] }, note: `commit 1: carry ${path}` },
      { id: `first-caller-add-${index}`, kind: "write-local", ...g("add", "--", path) },
    ]),
    ...((record === "inject" || record === "instrument") && dependabotConfigured === false && typeof ecosystem === "string" && ecosystem in DEPENDABOT_ECOSYSTEMS
      ? [
          { id: "first-dependabot", kind: "write-local", writeFileContent: { file: join(work, DEPENDABOT_CONFIG_PATH), content: dependabotConfig(ecosystem, manifestDirectories(paths)) }, note: `commit 1: add ${DEPENDABOT_CONFIG_PATH} so the fork gets its own dependency pull requests, each recorded` },
          { id: "first-dependabot-add", kind: "write-local", ...g("add", "--", DEPENDABOT_CONFIG_PATH) },
        ]
      : []),
    ...(carried.length > 0 && baseBranch !== null && record === "fork-workflow"
      ? [
          { id: "first-fork-record", kind: "write-local", note: `commit 1: the fork's recording workflow at ${forkDefaultSha}`, ...g("checkout", forkDefaultSha, "--", ...carried) },
          { id: "first-fork-record-add", kind: "write-local", ...g("add", "--", ...carried) },
        ]
      : []),
    ...(baseBranch !== null ? [{ id: "first-base-record", kind: "write-local", note: "commit 1: preserve the base's rewritten recording workflows",
      ...g("checkout", `origin/${baseRef}`, "--", ...baseSteps.find((step) => step.id === "ensure-base").carry) }] : []),
    { id: "first-check", kind: "read", capture: "firstDiff", note: "guard: commit 1 must change something", ...g("diff", "--cached", "--name-only") },
    { id: "first-commit", kind: "write-local", note: "commit 1", ...(firstCommitSha === null ? { messageFrom: "firstDiff" } : {}), ...g("commit", "-q", "-m", messages.first) },
    ...changeStageSteps,
    { id: "change-check", kind: "read", capture: "changeDiff", note: "guard: commit 2 must change something", ...g("diff", "--cached", "--name-only") },
    { id: "change-commit", kind: "write-local", note: "commit 2", ...g("commit", "-q", "-m", messages.change) },
    { id: "verify-commits", kind: "read", capture: "commitCount", note: "guard: exactly two new commits", ...g("rev-list", "--count", `origin/${baseRef}..HEAD`) },
    { id: "first-sha", kind: "read", capture: "firstSha", ...g("rev-parse", "HEAD~1") },
    { id: "head-sha", kind: "read", capture: "forkHeadSha", ...g("rev-parse", "HEAD") },
    ...publishSteps({ fork, branch, defaultBranch: baseRef, bodyFile, body, title, draft, work, label, labelStartsRecording }),
  ]

  return {
    slug, upstream, fork, upstreamPr: Number(upstreamPr), branch, defaultBranch, forkDefaultSha, baseRef, baseBranch, recordWorkflows: carried, baseRecords: baseRecordsItself ? baseRecords : [],
    recordFilters: effectiveRecordFilters,
    baseSha, headSha, firstCommitSha, transition, scope: firstCommitSha === null ? "pr-base-to-head" : "previous-recorded-head-to-head",
    paths, firstPaths, contextPaths, record, ecosystem, work, bodyFile, messages, title, body, draft, syncFork, allowBehind, label,
    dependabotAdded: (record === "inject" || record === "instrument") && dependabotConfigured === false && typeof ecosystem === "string" && ecosystem in DEPENDABOT_ECOSYSTEMS,
    dependabotDirectories: (record === "inject" || record === "instrument") && dependabotConfigured === false && typeof ecosystem === "string" && ecosystem in DEPENDABOT_ECOSYSTEMS ? manifestDirectories(paths) : [],
    instrument, firstStages, steps,
  }
}

/**
 * Require an exact Bun version for the recorder's package.json toolchain setup.
 * @param {unknown} packageManager
 * @returns {void}
 */
export function assertBunPackageManager(packageManager) {
  if (typeof packageManager !== "string" || !/^bun@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(packageManager)) {
    throw new Error('Bun recording requires root package.json to declare a valid packageManager: "bun@<version>" (for example, "bun@1.4.4")')
  }
}

export function recordWorkflow(ecosystem, defaultBranch) {
  const command = INSTALL_COMMANDS[ecosystem]
  if (typeof command !== "string") throw new Error(`no install command for ecosystem ${String(ecosystem)}`)
  if (typeof defaultBranch !== "string" || !/^[A-Za-z0-9._/-]+$/.test(defaultBranch)) throw new Error(`invalid default branch ${JSON.stringify(defaultBranch)}`)
  return readFileSync(RECORD_TEMPLATE, "utf8")
    .replace("{{TOOLCHAIN_SETUP}}\n", ecosystem === "bun" ? [
      "      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2",
      "        with:",
      "          bun-version-file: package.json",
      "",
      "",
    ].join("\n") : "")
    .replace("{{INSTALL_COMMAND}}", command)
    .replace("{{DEFAULT_BRANCH}}", defaultBranch)
    .replace(/(\s*)- uses: garnet-org\/action@[^\n]+/, `$1- uses: garnet-org/action@${GARNET_ACTION_PIN} # ${GARNET_ACTION_PIN_LABEL}`)
}

/**
 * Publishing steps for a pure replay: the single change commit is pushed
 * alone, then the pull request opens on it. There is no wait step: nothing is
 * pushed afterwards, so the head record is consumed later by `card`/`verify`,
 * not mid-plan.
 * @param {{fork: string, branch: string, baseRef: string, bodyFile: string, body: string, title: string, draft: boolean, work: string, label?: string|null}} input
 * @returns {Record<string, unknown>[]}
 */
export function publishSingleSteps({ fork, branch, baseRef, bodyFile, body, title, draft, work, label = null, labelStartsRecording = false }) {
  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  return [
    { id: "find-pr", kind: "read", capture: "existingPr", note: "reuse an existing fork pull request on this branch", cmd: "gh", args: ["pr", "list", "--repo", fork, "--head", branch, "--state", "all", "--json", "number,state,isDraft,url,baseRefName"] },
    { id: "reconcile", kind: "reconcile", singleCommit: true, branch, baseRef, work, note: "match the fork branch against the change commit by tree, then by patch; a closed pull request's branch is not reused" },
    { id: "push-change", kind: "write-remote", target: fork, skipIf: "existingPr", note: `push the change commit to ${branch} on the fork`, ...g("push", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`) },
    { id: "pr-body", kind: "write-local", writeFileContent: { file: bodyFile, content: body }, autoReady: draft ? "current" : null, note: "write the pull request body" },
    {
      id: "pr-create", kind: "write-remote", target: fork, skipIf: "existingPr", capture: "createdPrUrl",
      note: `open a ${draft ? "draft " : ""}pull request on the fork (base ${baseRef})`,
      cmd: "gh", args: ["pr", "create", "--repo", fork, ...(draft ? ["--draft"] : []), "--base", baseRef, "--head", branch, "--title", title, "--body-file", bodyFile],
    },
    ...labelAfterRecordSteps({ fork, branch, label, startsRecording: labelStartsRecording }),
  ]
}

/**
 * Plan a pure replay on an onboarded fork: the fork's default branch already
 * runs a recording workflow on pull requests, so the replay is exactly one
 * commit — the change itself — with no scaffolding. The pull request shows one
 * commit; recording comes from the base it opens against.
 *
 * With --base-branch, the fork branch is set to the change's base plus one
 * commit carrying the fork's recording workflow as the default branch has it
 * (an idempotent `ensure-base` step the executor runs). Without it, the replay
 * branch starts from the default branch, which must already hold the touched
 * paths as the change found them (`--sync-fork` fast-forwards it first).
 *
 * The planner is pure: facts in, an ordered step list out.
 * @param {object} input
 * @param {string} input.slug
 * @param {string} input.upstream            owner/repo, read-only
 * @param {string} input.fork                owner/repo, the only write target
 * @param {string} input.defaultBranch
 * @param {number|string} input.upstreamPr
 * @param {string} [input.upstreamTitle]
 * @param {string} input.baseSha
 * @param {string} input.headSha
 * @param {{path:string,status:string,previous:string|null}[]} input.changes
 * @param {string|null} [input.work]           existing fork checkout to reuse (default: out/<slug>/work)
 * @param {boolean} [input.workExists]
 * @param {string|null} [input.branch]
 * @param {string|null} [input.baseBranch] open the pull request against a fork branch set to the change's base (carrying the fork's recording workflow) instead of the default branch
 * @param {boolean} [input.syncFork] fast-forward the fork's default branch to the change's base first
 * @param {string} input.forkDefaultSha immutable fork default-branch workflow snapshot
 * @param {string[]} input.recordWorkflows the fork's eligible recording workflows and local callees; carried onto the base branch when one is used
 * @param {{path:string, job:string}|null} [input.instrument] selected job already instrumented in source-base workflow bodies
 * @param {Record<string,string[]>|null} [input.recordFilters] the recording workflows' `on.pull_request.paths` filters; the change must reach one
 * @param {{change?:string,title?:string,body?:string}} [input.messages]
 * @param {Record<string,string>|null} [input.dependencyManifests] projected npm manifests, or null for an unfiltered replay
 * @param {boolean} [input.draft]
 * @param {boolean} [input.allowBehind] go ahead when the fork base is behind the change's base (a warning instead of a stop)
 * @param {string|null} [input.label] a label of the fork to put on the pull request after it opens
 * @returns {Record<string, unknown>}
 */
export function planPureReplay(input) {
  const {
    slug, upstream, fork, defaultBranch, forkDefaultSha, upstreamPr, upstreamTitle = "", baseSha, headSha,
    changes = [], workExists = false, work: requestedWork = null,
    branch: requestedBranch = null, baseBranch = null, syncFork = false,
    recordWorkflows = [], recordFilters = null, workflowBodies = null, recordRoots = recordWorkflows, instrument = null,
    draft = true, label = null, labelStartsRecording = false, messages: overrides = {}, allowBehind = false,
    dependencyManifests = null,
  } = input
  if (typeof forkDefaultSha !== "string" || !/^[0-9a-f]{40}$/i.test(forkDefaultSha)) {
    throw new Error("fork default-branch SHA unresolved; refusing to plan")
  }
  if (baseBranch !== null && (typeof baseBranch !== "string" || baseBranch === "" || baseBranch === defaultBranch)) {
    throw new Error(`--base-branch must name a fork branch other than ${defaultBranch}`)
  }
  if (baseBranch !== null && syncFork) throw new Error("--base-branch and --sync-fork are alternatives; pass one")
  if (typeof fork !== "string" || fork === "") throw new Error(`target '${slug}' has no fork configured`)
  if (fork.toLowerCase() === String(upstream).toLowerCase()) throw new Error("fork must not be the upstream repository")
  if (typeof baseSha !== "string" || typeof headSha !== "string" || baseSha === "" || headSha === "") {
    throw new Error("upstream base/head sha unresolved; refusing to plan")
  }
  if (changes.length === 0) throw new Error("upstream pull request touched no files; nothing to replay")
  if (!Array.isArray(recordWorkflows) || recordWorkflows.length === 0) {
    throw new Error(`pure replay needs the fork's recording workflow on ${defaultBranch}; onboard the fork first`)
  }
  for (const path of recordWorkflows) assertOutboundPath(path, upstream)
  if (label !== null && (typeof label !== "string" || label.trim() === "")) throw new Error("--label needs a label name")
  const paths = changes.map((change) => change.path)
  const carried = baseBranch !== null ? recordWorkflows : []
  const clobbered = carried.filter((path) => changes.some((change) => change.path === path || change.previous === path))
  if (clobbered.length > 0) {
    if (instrument !== null) throw new Error(`the change edits an alternate-base recording workflow (${clobbered.join(", ")}); pick a different job or change`)
    throw new Error(`the change edits the fork's recording workflow (${clobbered.join(", ")}); carrying it onto the base would drop the sensor from the replay. Pass --record instrument to bundle an instrumented copy into this replay instead`)
  }
  if (recordFilters !== null && !recordsAnyPath(recordFilters, paths)) {
    const filters = [...new Set(Object.values(recordFilters).flat())]
    throw new Error(`the fork's recording workflows run only when ${filters.join(", ")} change; the change touches none of them, so it would record nothing. Pick a change that touches them`)
  }
  const dependencyOnly = dependencyManifests !== null
  const transition = dependencyOnly ? null : parseVersionTransition(upstreamTitle)
  const branch = requestedBranch ?? branchName({ transition, upstreamPr, paths })
  const work = requestedWork ?? workDirFor(slug)
  const bodyFile = join(OUT_DIR, slug, `replay-${upstreamPr}-body.md`)
  const forkUrl = `https://github.com/${fork}.git`
  const upstreamUrl = `https://github.com/${upstream}.git`
  const baseRef = baseBranch ?? defaultBranch
  const changeMessage = dependencyOnly
    ? changeCommitMessage("", upstream, { paths })
    : overrides.change ?? changeCommitMessage(upstreamTitle, upstream, { paths, firstPaths: [], transition })
  const checkoutBase = baseBranch !== null ? `origin/${baseBranch}` : syncFork ? baseSha : forkDefaultSha
  const title = overrides.title ?? changeMessage.split("\n")[0]
  const what = allManifests(paths) ? "dependency manifest" : "file"
  const count = paths.length === 1 ? `One ${what}` : `${paths.length} ${what}s`
  const body = overrides.body ?? `${count}:\n\n${listPaths(paths, Infinity)}\n`
  for (const text of [branch, changeMessage, title, body]) assertOutbound(text, upstream)
  assertForkTarget(forkUrl, fork)
  const carrySubject = overrides.carry ?? (instrument === null ? "ci: carry the fork's recording workflow onto the replay base" : "ci: configure branch recording")
  const carryMessage = baseBranch !== null
    ? [carrySubject, "", "- Include the base branch in push recording for each entry workflow.", "", ...carried.map((path) => `- ${path}`)].join("\n")
    : null
  if (carryMessage !== null) assertOutbound(carrySubject, upstream)

  const atHead = changes.filter((change) => change.status !== "removed").map((change) => change.path)
  const removedAtHead = changes.filter((change) => change.status === "removed" || change.previous !== null).map((change) => change.previous ?? change.path)
  const copiedAtHead = atHead.filter((path) => !Object.hasOwn(dependencyManifests ?? {}, path))

  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  const steps = [
    workExists
      ? { id: "fetch-fork", kind: "write-local", note: "reuse the fork checkout", ...g("fetch", "--prune", "origin") }
      : { id: "clone-fork", kind: "write-local", note: "clone the fork (never the upstream)", cmd: "git", args: ["clone", forkUrl, work] },
    { id: "remote-upstream", kind: "write-local", allowFail: true, note: "add a read-only upstream remote", ...g("remote", "add", "upstream", upstreamUrl) },
    { id: "remote-upstream-nopush", kind: "write-local", note: "disable pushing to upstream", ...g("remote", "set-url", "--push", "upstream", "DISABLED-no-push") },
    { id: "fetch-upstream", kind: "read", note: "fetch the upstream base commit and the pull request head ref", ...g("fetch", "--no-tags", "upstream", baseSha, `refs/pull/${upstreamPr}/head`) },
    { id: "verify-head", kind: "read", note: "guard: the recorded head sha must be the fetched pull request head", ...g("cat-file", "-e", `${headSha}^{commit}`) },
    { id: "verify-origin", kind: "read", capture: "originUrl", note: "guard: origin must be the fork", ...g("remote", "get-url", "origin") },
    { id: "verify-clean", kind: "read", capture: "worktreeStatus", note: "guard: the checkout must have no uncommitted changes", ...g("status", "--porcelain", "--untracked-files=no") },
    { id: "verify-fork-default", kind: "verify-fork-default", note: `guard: ${defaultBranch} still points to planned fork snapshot ${forkDefaultSha}` },
    ...(syncFork
      ? [
          { id: "sync-fork", kind: "write-remote", target: fork, note: `fast-forward ${defaultBranch} on the fork to the change's base (git refuses anything but a fast-forward)`, ...g("push", "origin", `${baseSha}:refs/heads/${defaultBranch}`) },
          { id: "sync-fork-fetch", kind: "read", ...g("fetch", "--prune", "origin") },
        ]
      : []),
    ...(baseBranch !== null
      ? baselinePlanSteps({ fork, baseBranch, baseSha, carryFrom: instrument === null ? forkDefaultSha : baseSha, carry: carried,
        copyPaths: instrument === null ? carried : [], workflowBodies, recordRoots, message: carryMessage, instrument })
      : []),
    { id: "base-distance", kind: "read", capture: "baseBehind", allowBehind, note: `guard: how far ${baseRef} on the fork is behind the change's base`, ...g("rev-list", "--count", baseSha, `^origin/${baseRef}`) },
    { id: "branch", kind: "write-local", note: `create ${branch} from ${baseRef}`, ...g("checkout", "-B", branch, checkoutBase) },
    ...(dependencyOnly ? [
      { id: "dependency-base-paths", kind: "prepared-paths", work, paths, ref: checkoutBase },
      ...(atHead.length > 0 ? [{ id: "dependency-head-paths", kind: "prepared-paths", work, paths: atHead, ref: headSha, checkWorktree: false }] : []),
    ] : []),
    ...(removedAtHead.length > 0 ? [{ id: "change-remove", kind: "write-local", note: "drop paths the change removes or renames", ...g("rm", "-q", "--ignore-unmatch", "--", ...removedAtHead) }] : []),
    ...(!dependencyOnly || copiedAtHead.length > 0 ? [{ id: "change-head", kind: "write-local", note: "the change itself", ...g("checkout", headSha, "--", ...copiedAtHead) }] : []),
    ...Object.entries(dependencyManifests ?? {}).map(([path, content]) => ({
      id: `change-manifest:${path}`, kind: "write-local", writeFileContent: { file: join(work, path), content },
    })),
    ...(atHead.length > 0 ? [{ id: "change-add", kind: "write-local", note: "stage the paths present at the head", ...g("add", "-A", "--", ...atHead) }] : []),
    { id: "change-check", kind: "read", capture: "changeDiff", note: "guard: the change commit must change something", ...g("diff", "--cached", "--name-only") },
    { id: "change-commit", kind: "write-local", note: "the change commit", ...g("commit", "-q", "-m", changeMessage) },
    { id: "verify-commits", kind: "read", capture: "commitCount", note: "guard: exactly one new commit", ...g("rev-list", "--count", `origin/${baseRef}..HEAD`) },
    { id: "head-sha", kind: "read", capture: "forkHeadSha", ...g("rev-parse", "HEAD") },
    ...publishSingleSteps({ fork, branch, baseRef, bodyFile, body, title, draft, work, label, labelStartsRecording }),
  ]

  return {
    mode: "pure-replay", singleCommit: true,
    slug, upstream, fork, upstreamPr: Number(upstreamPr), branch, defaultBranch, forkDefaultSha, baseRef, baseBranch,
    recordWorkflows, recordFilters,
    baseSha, headSha, transition, scope: "pr-base-to-head", paths,
    record: instrument === null ? "fork-workflow" : "instrument", ...(instrument === null ? {} : { instrument }), ecosystem: null, work, bodyFile,
    firstPaths: [], firstStages: null,
    messages: { change: changeMessage }, title, body, draft, syncFork, allowBehind, label,
    carryMessage, steps,
  }
}

/**
 * Rewrite every `uses: garnet-org/action@<ref>` step in a workflow body to the
 * harness pin, keeping indentation and replacing any trailing comment with the
 * pin's release label. Returns the body unchanged when every step already
 * carries the pin.
 * @param {string} body workflow file contents
 * @returns {{body: string, before: string[]}} the rewritten body and the refs it replaced
 */
export function repinActionRef(body) {
  const before = []
  const rewritten = String(body ?? "").replace(/^(\s*-?\s*uses:\s*["']?)garnet-org\/action@([^\s"'#]+)(["']?)([ \t]*#[^\n]*)?$/gm, (line, head, ref, quote) => {
    if (ref === GARNET_ACTION_PIN) return line
    before.push(ref)
    return `${head}garnet-org/action@${GARNET_ACTION_PIN}${quote} # ${GARNET_ACTION_PIN_LABEL}`
  })
  return { body: rewritten, before }
}

/**
 * Whether a recording workflow is intentionally left on its coupled action pin.
 * @param {string} path
 * @returns {boolean}
 */
export function isExcludedRepinPath(path) {
  return REPIN_EXCLUDED_WORKFLOW_PATHS.some((excluded) => {
    if (!excluded.includes("*")) return path === excluded
    const [prefix, suffix] = excluded.split("*")
    return path.startsWith(prefix) && path.endsWith(suffix)
  })
}

/**
 * Plan a routine commit on the fork's default branch that moves its recording
 * workflows to the harness action pin. Nothing else changes; a fork already on
 * the pin plans no write.
 * @param {{fork:string, defaultBranch:string, workflows:Record<string,string>, work:string, workExists?:boolean}} input workflows: path → contents at the default branch
 * @returns {Record<string, unknown>}
 */
export function planRepin({ fork, defaultBranch, workflows, work, workExists = false }) {
  if (typeof fork !== "string" || fork === "") throw new Error("repin needs the fork")
  if (typeof defaultBranch !== "string" || defaultBranch === "") throw new Error("repin needs the fork default branch")
  if (typeof work !== "string" || work === "") throw new Error("repin needs a work directory")
  if (workflows === null || typeof workflows !== "object") throw new Error("repin needs the fork's recording workflow contents")
  assertForkTarget(`https://github.com/${fork}.git`, fork)
  const entries = Object.entries(workflows)
  const excludedPaths = entries.map(([path]) => path).filter(isExcludedRepinPath)
  const changes = entries
    .filter(([path]) => !isExcludedRepinPath(path))
    .map(([path, body]) => ({ path, ...repinActionRef(body) }))
    .filter((change) => change.before.length > 0)
  const message = `ci: update garnet-org/action to ${GARNET_ACTION_PIN_LABEL} [skip ci]`
  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  const steps = changes.length === 0 ? [] : [
    workExists
      ? { id: "fetch-fork", kind: "write-local", note: "reuse the fork checkout", ...g("fetch", "--prune", "origin") }
      : { id: "clone-fork", kind: "write-local", note: "clone the fork (never the upstream)", cmd: "git", args: ["clone", `https://github.com/${fork}.git`, work] },
    { id: "verify-origin", kind: "read", capture: "originUrl", note: "guard: origin must be the fork", ...g("remote", "get-url", "origin") },
    ...(workExists ? [{ id: "verify-worktree", kind: "read", capture: "worktreeStatus", note: "guard: reused checkout must be clean", ...g("status", "--porcelain") }] : []),
    { id: "repin-branch", kind: "write-local", note: `checkout ${defaultBranch} from origin`, ...g("checkout", "-B", defaultBranch, `origin/${defaultBranch}`) },
    ...changes.flatMap((change) => [
      { id: `repin-${change.path}`, kind: "write-local", note: `${change.path}: garnet-org/action@${change.before.map((ref) => ref.slice(0, 12)).join(", ")} → ${GARNET_ACTION_PIN.slice(0, 12)} (${GARNET_ACTION_PIN_LABEL})`, editFile: { file: join(work, change.path), transform: (body) => repinActionRef(body).body } },
      { id: `repin-check-${change.path}`, kind: "read", assertFileIncludes: { file: join(work, change.path), text: `garnet-org/action@${GARNET_ACTION_PIN}` } },
      { id: `repin-add-${change.path}`, kind: "write-local", ...g("add", "--", change.path) },
    ]),
    { id: "repin-diff", kind: "read", capture: "repinDiff", note: "guard: the commit must change only the recording workflows", ...g("diff", "--cached", "--name-only") },
    { id: "repin-commit", kind: "write-local", note: "one routine commit", ...g("commit", "-q", "-m", message) },
    { id: "repin-push", kind: "write-remote", target: fork, note: `push ${defaultBranch} to the fork (fast-forward only)`, ...g("push", "origin", `${defaultBranch}:refs/heads/${defaultBranch}`) },
    { id: "repin-head", kind: "read", capture: "repinSha", ...g("rev-parse", "HEAD") },
  ]
  return { mode: "repin", fork, defaultBranch, work, workExists, changes: changes.map(({ path, before }) => ({ path, before })), excludedPaths, pin: GARNET_ACTION_PIN, label: GARNET_ACTION_PIN_LABEL, message, steps }
}

/**
 * @param {ReturnType<typeof planRepin>} plan
 * @returns {string}
 */
export function renderRepinPlan(plan) {
  const lines = [
    `repin plan · ${plan.fork}`,
    `fork (only write target): ${plan.fork}`,
    `branch: ${plan.defaultBranch}`,
    `pin: garnet-org/action@${plan.pin} (${plan.label})`,
  ]
  if (plan.excludedPaths.length > 0) lines.push(`left on their own pin: ${plan.excludedPaths.join(", ")}`)
  if (plan.changes.length === 0) {
    lines.push("every included recording workflow already carries the pin; nothing to write.")
    return `${lines.join("\n")}\n`
  }
  for (const change of plan.changes) lines.push(`  ${change.path}: ${change.before.join(", ")} → ${plan.pin}`)
  lines.push("", "commands")
  for (const step of plan.steps) {
    if (step.cmd) lines.push(`  ${step.cmd} ${step.args.join(" ")}${step.note ? `   # ${step.note}` : ""}`)
    else if (step.editFile) lines.push(`  edit ${step.editFile.file}   # ${step.note}`)
  }
  lines.push("dry run: nothing was executed.")
  return `${lines.join("\n")}\n`
}

/** The fork branch an onboarding run proposes its recording commit on. */
export const SETUP_BRANCH = "onboarding/garnet-recording"

/**
 * The onboarding pull request body: what was added and what happens after the
 * merge. No upstream reference, no banned vocabulary, no scaffold residue: a
 * maintainer reads a routine CI change.
 * @param {{mode: "inject"|"instrument", files: string[], job?: string|null, changes?: string[], ecosystem?: string|null}} input
 * @returns {string}
 */
export function setupPrBodyText({ mode, files, job = null, changes = [], ecosystem = null }) {
  const lines = ["One-time onboarding: this pull request adds Garnet execution recording to the project's pull request CI.", ""]
  if (mode === "instrument") {
    lines.push(`Job \`${job}\` runs under the Garnet sensor (garnet-org/action@${GARNET_ACTION_PIN_LABEL}), authenticated over OIDC; no token to configure.`, "")
    for (const change of changes) lines.push(`- ${change}`)
  } else {
    lines.push(`The recording workflow installs dependencies (${ecosystem}) and runs the Garnet sensor on pull requests and on pushes to the default branch (garnet-org/action@${GARNET_ACTION_PIN_LABEL}), authenticated over OIDC; no token to configure.`, "")
  }
  lines.push("", "Added:", "")
  for (const file of files) lines.push(`- ${file}`)
  lines.push("", "After this merges, every pull request run records its kernel-level execution chains and outbound connections, exposed as a per-job Execution Profile. Later change replays go out as their own pull requests, carrying only the change.")
  return `${lines.join("\n")}\n`
}

/**
 * Plan the one-time onboarding of a fork: a single commit on SETUP_BRANCH from
 * the fork's default branch that adds recording (an instrumented project
 * workflow, or the injected recording workflow plus Dependabot), opened as a
 * ready pull request against the default branch. After it merges, the fork is
 * onboarded and `planPureReplay` replays carry only the change.
 *
 * The planner is pure: facts in, an ordered step list out.
 * @param {{slug:string, upstream:string, fork:string, defaultBranch:string, work:string, workExists?:boolean, mode:"inject"|"instrument", files:Record<string,string>, message:string, body:string, branch?:string, draft?:boolean, label?:string|null}} input files: path → content, every path under .github/
 * @returns {Record<string, unknown>}
 */
export function planSetup({ slug, upstream, fork, defaultBranch, work, workExists = false, mode, files, message, body, branch = SETUP_BRANCH, draft = false, label = null, reviewerSnapshot = null, reviewerSkillPath = REVIEWER_SKILL_PATH }) {
  if (typeof slug !== "string" || slug === "") throw new Error("setup needs a target slug")
  if (typeof upstream !== "string" || upstream === "") throw new Error("setup needs the upstream (outbound guards check against it)")
  if (typeof fork !== "string" || fork === "") throw new Error("setup needs the fork")
  if (fork.toLowerCase() === upstream.toLowerCase()) throw new Error("fork must not be the upstream repository")
  if (typeof defaultBranch !== "string" || defaultBranch === "") throw new Error("setup needs the fork default branch")
  if (typeof work !== "string" || work === "") throw new Error("setup needs a work directory")
  if (mode !== "inject" && mode !== "instrument") throw new Error(`unknown setup mode '${String(mode)}'`)
  const paths = Object.keys(files ?? {})
  const aliasedSkill = reviewerSkillPath === REVIEWER_SKILL_PHYSICAL_PATH
  const reviewerPaths = [...KIT_PATHS, GREPTILE_RULES, ...(aliasedSkill ? [REVIEWER_SKILL_PHYSICAL_PATH] : [])]
  if (paths.length === 0) throw new Error("setup needs at least one file to add")
  for (const path of paths) {
    if (!path.startsWith(".github/") && !reviewerPaths.includes(path)) throw new Error(`setup writes only under .github/ or reviewer kit paths, refusing ${path}`)
    if (typeof files[path] !== "string" || files[path] === "") throw new Error(`setup needs content for ${path}`)
  }
  if (typeof message !== "string" || message.trim() === "") throw new Error("setup needs a commit message")
  if (typeof body !== "string" || body.trim() === "") throw new Error("setup needs a pull request body")
  for (const text of [branch, message, body]) assertOutbound(text, upstream)
  assertForkTarget(`https://github.com/${fork}.git`, fork)
  const title = message.split("\n")[0]
  assertOutbound(title, upstream)
  const bodyFile = join(OUT_DIR, "setup", `${slug}-body.md`)
  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  const steps = [
    workExists
      ? { id: "fetch-fork", kind: "write-local", note: "reuse the fork checkout", ...g("fetch", "--prune", "origin") }
      : { id: "clone-fork", kind: "write-local", note: "clone the fork (never the upstream)", cmd: "git", args: ["clone", `https://github.com/${fork}.git`, work] },
    { id: "verify-origin", kind: "read", capture: "originUrl", note: "guard: origin must be the fork", ...g("remote", "get-url", "origin") },
    ...(workExists ? [{ id: "verify-worktree", kind: "read", capture: "worktreeStatus", note: "guard: reused checkout must be clean", ...g("status", "--porcelain") }] : []),
    { id: "setup-branch", kind: "write-local", note: `create ${branch} from ${defaultBranch}`, ...g("checkout", "-B", branch, `origin/${defaultBranch}`) },
    { id: "setup-pr-exists", kind: "read", capture: "setupPr", note: "guard: no open onboarding pull request on this branch already", cmd: "gh", args: ["pr", "list", "--repo", fork, "--head", branch, "--state", "open", "--json", "number,url"] },
    ...(reviewerSnapshot === null ? [] : [{ id: "ground-snapshot", kind: "read", note: "guard: reviewer files have not changed since planning", ...g("diff", "--exit-code", reviewerSnapshot, `origin/${defaultBranch}`, "--", ...KIT_PATHS, ".greptile", ...(aliasedSkill ? [REVIEWER_SKILL_ALIAS, REVIEWER_SKILL_PHYSICAL_PATH] : [])) }]),
    ...(paths.includes(REVIEWER_SKILL_PHYSICAL_PATH) ? [{
      id: "ground-skill-path", kind: "prepared-paths", work, paths: [REVIEWER_SKILL_PHYSICAL_PATH],
      ref: `origin/${defaultBranch}`, reviewerSkillAlias: true,
    }] : []),
    ...paths.flatMap((path) => [
      { id: `setup-write-${path}`, kind: "write-local", writeFileContent: { file: join(work, path), content: files[path] }, note: `onboarding: add ${path}` },
      { id: `setup-add-${path}`, kind: "write-local", ...g("add", ...(reviewerPaths.includes(path) ? ["-f"] : []), "--", path) },
    ]),
    { id: "setup-diff", kind: "read", capture: "setupDiff", note: "guard: the commit must change something", ...g("diff", "--cached", "--name-only") },
    { id: "setup-commit", kind: "write-local", note: "the onboarding commit", ...g("commit", "-q", "-m", message) },
    { id: "setup-push", kind: "write-remote", target: fork, note: `push ${branch} to the fork`, ...g("push", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`) },
    { id: "setup-body", kind: "write-local", writeFileContent: { file: bodyFile, content: body }, note: "write the pull request body" },
    {
      id: "setup-pr", kind: "write-remote", target: fork, capture: "createdPrUrl",
      note: `open a ${draft ? "draft " : ""}pull request on the fork (base ${defaultBranch})`,
      cmd: "gh", args: ["pr", "create", "--repo", fork, ...(draft ? ["--draft"] : []), "--base", defaultBranch, "--head", branch, "--title", title, "--body-file", bodyFile],
    },
    ...(typeof label === "string"
      ? [{ id: "setup-label", kind: "write-remote", target: fork, note: `label the fork pull request ${label} (the fork's own label; it never reaches the upstream)`, cmd: "gh", args: ["pr", "edit", branch, "--repo", fork, "--add-label", label] }]
      : []),
    { id: "setup-head", kind: "read", capture: "setupSha", ...g("rev-parse", "HEAD") },
  ]
  return { mode: "setup", setupMode: mode, slug, upstream, fork, defaultBranch, branch, work, workExists, files: paths, message, title, body, bodyFile, draft, label, steps }
}

/**
 * @param {ReturnType<typeof planSetup>} plan
 * @returns {string}
 */
export function renderSetupPlan(plan) {
  const lines = [
    `setup plan · ${plan.fork}`,
    `fork (only write target): ${plan.fork}`,
    `branch: ${plan.branch} · base: ${plan.defaultBranch} (ready pull request, merge it to onboard the fork)`,
    `mode: ${plan.setupMode}`,
    `files: ${plan.files.join(", ")}`,
    "",
    "commit",
    ...plan.message.split("\n").map((line) => `  ${line}`.trimEnd()),
    "",
    "commands",
  ]
  for (const step of plan.steps) {
    if (step.cmd) lines.push(`  ${step.cmd} ${step.args.join(" ")}${step.note ? `   # ${step.note}` : ""}`)
    else if (step.writeFileContent) lines.push(`  write ${step.writeFileContent.file}${step.note ? `   # ${step.note}` : ""}`)
  }
  lines.push("", "pull request body")
  lines.push(...plan.body.split("\n").map((line) => `  ${line}`.trimEnd()))
  lines.push("dry run: nothing was executed.")
  return `${lines.join("\n")}\n`
}

/**
 * Plan a fast-forward-or-merge refresh of a fork's default branch.
 * @param {{upstream:string, fork:string, defaultBranch:string, work:string, workExists?:boolean}} input
 * @returns {Record<string, unknown>}
 */
export function planRefresh({ upstream, fork, defaultBranch, work, workExists = false }) {  if (typeof upstream !== "string" || upstream === "" || typeof fork !== "string" || fork === "") throw new Error("refresh needs upstream and fork")
  if (fork.toLowerCase() === upstream.toLowerCase()) throw new Error("fork must not be the upstream repository")
  if (typeof defaultBranch !== "string" || defaultBranch === "") throw new Error("refresh needs the fork default branch")
  if (typeof work !== "string" || work === "") throw new Error("refresh needs a work directory")
  assertForkTarget(`https://github.com/${fork}.git`, fork)
  const g = (...args) => ({ cmd: "git", args: ["-C", work, ...args] })
  const upstreamUrl = `https://github.com/${upstream}.git`
  const steps = [
    workExists
      ? { id: "fetch-fork", kind: "write-local", note: "reuse the fork checkout", ...g("fetch", "--prune", "origin") }
      : { id: "clone-fork", kind: "write-local", note: "clone the fork (never the upstream)", cmd: "git", args: ["clone", `https://github.com/${fork}.git`, work] },
    { id: "verify-origin", kind: "read", capture: "originUrl", note: "guard: origin must be the fork", ...g("remote", "get-url", "origin") },
    { id: "remote-upstream", kind: "write-local", allowFail: true, note: "add a read-only upstream remote", ...g("remote", "add", "upstream", upstreamUrl) },
    { id: "remote-upstream-url", kind: "write-local", note: "set the read-only upstream URL", ...g("remote", "set-url", "upstream", upstreamUrl) },
    { id: "verify-upstream-url", kind: "read", capture: "upstreamUrl", note: "guard: upstream must be the configured repository", ...g("remote", "get-url", "upstream") },
    { id: "remote-upstream-nopush", kind: "write-local", note: "disable pushing to upstream", ...g("remote", "set-url", "--push", "upstream", "DISABLED-no-push") },
    { id: "fetch-upstream", kind: "read", note: "fetch the upstream default branch", ...g("fetch", "--no-tags", "upstream", `refs/heads/${defaultBranch}`) },
    { id: "refresh-before", kind: "read", capture: "refreshBefore", note: "count upstream commits missing from the fork and fork-only commits", ...g("rev-list", "--left-right", "--count", `upstream/${defaultBranch}...origin/${defaultBranch}`) },
    ...(workExists ? [{ id: "verify-worktree", kind: "read", capture: "worktreeStatus", note: "guard: reused checkout must be clean", ...g("status", "--porcelain") }] : []),
    { id: "refresh-branch", kind: "write-local", note: `checkout ${defaultBranch} from origin`, ...g("checkout", "-B", defaultBranch, `origin/${defaultBranch}`) },
    { id: "refresh-merge", kind: "write-local", onError: "refresh-merge", note: `merge upstream/${defaultBranch}`, ...g("merge", "--no-edit", "-m", `Merge upstream ${defaultBranch}`, `upstream/${defaultBranch}`) },
    { id: "refresh-push", kind: "write-remote", target: fork, note: `push refreshed ${defaultBranch} to the fork`, ...g("push", "origin", defaultBranch) },
    { id: "refresh-after", kind: "read", capture: "refreshAfter", note: "confirm the refreshed branch distance", ...g("rev-list", "--left-right", "--count", `upstream/${defaultBranch}...origin/${defaultBranch}`) },
  ]
  return { mode: "refresh", upstream, upstreamUrl, fork, defaultBranch, work, workExists, steps }
}

/**
 * @param {{mode:string, upstream:string, fork:string, defaultBranch:string, work:string, steps:Array<Record<string, unknown>>}} plan
 * @returns {string}
 */
export function renderRefreshPlan(plan) {
  const lines = [
    `refresh plan · ${plan.fork} · upstream ${plan.upstream}`,
    `fork (only write target): ${plan.fork}`,
    `branch: ${plan.defaultBranch}`,
    "",
    "commands",
  ]
  for (const step of plan.steps) {
    if (step.cmd) lines.push(`  ${step.cmd} ${step.args.join(" ")}${step.note ? `   # ${step.note}` : ""}`)
  }
  lines.push("dry run: nothing was executed.")
  return `${lines.join("\n")}\n`
}

const JOBS_HEADER = /^jobs:(?:\s+#.*)?\s*$/
const JOB_HEADER = /^\s+(["']?)([A-Za-z0-9_-]+)\1:(?:\s+#.*)?\s*$/

function workflowJobRanges(body) {
  const lines = String(body ?? "").split("\n")
  const jobsAt = lines.findIndex((line) => JOBS_HEADER.test(line))
  if (jobsAt < 0) return { lines, jobsAt, jobIndent: -1, ranges: new Map() }
  let jobIndent = -1
  const starts = []
  for (let i = jobsAt + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const indent = line.search(/\S/)
    if (indent === 0) break
    if (jobIndent < 0) jobIndent = indent
    const match = JOB_HEADER.exec(line)
    if (indent === jobIndent && match !== null) starts.push({ name: match[2], start: i })
  }
  const ranges = new Map()
  for (let i = 0; i < starts.length; i += 1) {
    ranges.set(starts[i].name, { start: starts[i].start, end: i + 1 < starts.length ? starts[i + 1].start : (() => {
      for (let j = starts[i].start + 1; j < lines.length; j += 1) {
        const line = lines[j]
        if (line.trim() === "" || line.trim().startsWith("#")) continue
        if (line.search(/\S/) <= jobIndent) return j
      }
      return lines.length
    })() })
  }
  return { lines, jobsAt, jobIndent, ranges }
}

function jobPropertyIndent(lines, range) {
  for (let i = range.start + 1; i < range.end; i += 1) {
    if (lines[i].trim() === "" || lines[i].trim().startsWith("#")) continue
    return lines[i].search(/\S/)
  }
  return range.start >= 0 ? lines[range.start].search(/\S/) + 2 : 2
}

function jobNeeds(lines, range, job) {
  const indent = jobPropertyIndent(lines, range)
  const prefix = " ".repeat(indent)
  const at = lines.findIndex((line, index) => index > range.start && index < range.end && line.startsWith(`${prefix}needs:`))
  if (at < 0) return []
  const value = lines[at].slice(indent + "needs:".length).split(/\s*#/)[0].trim()
  let items
  if (value.startsWith("[") && value.endsWith("]")) {
    const list = value.slice(1, -1).trim()
    items = list === "" ? [] : list.split(",")
  } else if (value !== "") {
    items = [value]
  } else {
    items = []
    for (let index = at + 1; index < range.end; index += 1) {
      const line = lines[index]
      if (line.trim() === "" || line.trimStart().startsWith("#")) continue
      const item = /^\s*-\s+(.+)$/.exec(line)
      const lineIndent = line.search(/\S/)
      if (lineIndent < indent || (lineIndent === indent && item === null)) break
      if (item === null) throw new Error(`job ${job}: unsupported needs list`)
      items.push(item[1].split(/\s*#/)[0])
    }
    if (items.length === 0) throw new Error(`job ${job}: unsupported needs list`)
  }
  return items.map((item) => {
    const match = /^(["']?)([\w-]+)\1$/.exec(item.trim())
    if (match === null) throw new Error(`job ${job}: unsupported needs entry`)
    return match[2]
  })
}

/** Keep a workflow job and its transitive prerequisites without rewriting their definitions. */
export function trimWorkflowToJob(body, job) {
  const { lines, ranges } = workflowJobRanges(body)
  const keep = new Set()
  const pending = [job]
  while (pending.length > 0) {
    const name = pending.pop()
    if (keep.has(name)) continue
    const range = ranges.get(name)
    if (range === undefined) throw new Error(`workflow has no job ${name}`)
    keep.add(name)
    pending.push(...jobNeeds(lines, range, name))
  }
  for (const [name, range] of [...ranges.entries()].reverse()) {
    if (!keep.has(name)) lines.splice(range.start, range.end - range.start)
  }
  return lines.join("\n").trimEnd() + "\n"
}

function markBaselineJob(body, job, suffix) {
  const { lines, ranges } = workflowJobRanges(body)
  const range = ranges.get(job)
  if (range === undefined) throw new Error(`cannot prepare baseline: workflow has no job ${job}`)
  const indent = jobPropertyIndent(lines, range)
  const prefix = " ".repeat(indent)
  const marked = `(\${{ strategy.job-index || 0 }}/\${{ strategy.job-total || 1 }})${suffix}`
  const index = lines.findIndex((line, i) => i > range.start && i < range.end && line.startsWith(`${prefix}name:`))
  if (index < 0) {
    lines.splice(range.start + 1, 0, `${prefix}name: ${marked}`)
  } else {
    const raw = lines[index].slice(indent + "name:".length).trim()
    const following = lines.slice(index + 1, range.end).find((line) => line.trim() !== "" && !line.trim().startsWith("#"))
    const quoted = /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")(\s+#.*)?$/.exec(raw)
    const plain = /^([^&*!{}\[\]>,|%@`"'#\s][^\r\n]*?)(\s+#.*)?$/.exec(raw)
    if ((following !== undefined && following.search(/\S/) > indent) || (quoted === null && plain === null)) {
      throw new Error(`cannot prepare baseline: job ${job} needs a one-line name`)
    }
    const comment = (quoted ?? plain)[2] ?? ""
    lines[index] = `${prefix}name: ${marked}${comment}`
  }
  return lines.join("\n")
}

function hasPullRequestTrigger(body) {
  return /^\s+pull_request\s*:/m.test(body) || /^\s*on:\s*\[[^\]]*\bpull_request\b/m.test(body)
    || /^\s*on:\s*pull_request\s*$/m.test(body) || /^\s+-\s*pull_request\s*$/m.test(body)
}

function hasWorkflowCallTrigger(body) {
  return /^\s+workflow_call\s*:/m.test(body) || /^\s*on:\s*\[[^\]]*\bworkflow_call\b/m.test(body)
    || /^\s*on:\s*workflow_call\s*$/m.test(body) || /^\s+-\s*workflow_call\s*$/m.test(body)
}

function hasPullRequestActivity(body, activity) {
  if (!hasPullRequestTrigger(body)) return false
  const lines = body.split("\n")
  const trigger = lines.findIndex((line) => /^\s+pull_request\s*:/.test(line))
  if (trigger < 0) return true
  const indent = lines[trigger].search(/\S/)
  const inline = lines[trigger].replace(/^\s+pull_request\s*:\s*/, "").replace(/#.*$/, "").trim()
  const flowItems = (value) => /^\[[^\]]*\]$/.test(value)
    ? value.slice(1, -1).split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""))
    : []
  if (inline.startsWith("{")) {
    const types = /\btypes\s*:\s*(\[[^\]]*\])/.exec(inline)
    return types !== null ? flowItems(types[1]).includes(activity) : !/\btypes\s*:/.test(inline)
  }
  if (!["", "null", "~"].includes(inline)) return false
  for (let i = trigger + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "" || lines[i].trim().startsWith("#")) continue
    if (lines[i].search(/\S/) <= indent) break
    const types = /^(\s+)types:\s*(.*?)\s*(?:#.*)?$/.exec(lines[i])
    if (types === null) continue
    if (types[2] !== "") return flowItems(types[2]).includes(activity)
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === "" || lines[j].trim().startsWith("#")) continue
      const item = /^\s+-\s*["']?([a-z_]+)["']?\s*(?:#.*)?$/.exec(lines[j])
      if (item === null || lines[j].search(/\S/) < types[1].length) break
      if (item[1] === activity) return true
    }
    return false
  }
  return true
}

function checkAddedWorkflowLine(line) {
  assertOutbound(line, "upstream/repository")
  return line
}

function removeDroppedNeeds(lines, ranges, dropped) {
  const consumers = new Map([...dropped].map((name) => [name, []]))
  for (const [job, range] of [...ranges.entries()].sort((left, right) => right[1].start - left[1].start)) {
    const out = []
    for (let i = range.start; i < range.end; i += 1) {
      const line = lines[i]
      const inline = /^(\s+)needs:\s*\[(.*?)\]\s*(?:#.*)?$/.exec(line)
      if (inline !== null) {
        const names = inline[2].split(",").map((name) => name.trim().replace(/^["']|["']$/g, "")).filter((name) => name !== "")
        const kept = names.filter((name) => !dropped.has(name))
        for (const name of names) if (dropped.has(name)) consumers.get(name).push(job)
        if (kept.length === 0) continue
        out.push(`${inline[1]}needs: [${kept.join(", ")}]`)
        continue
      }
      const scalar = /^(\s+)needs:\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:#.*)?$/.exec(line)
      if (scalar !== null) {
        const name = scalar[2] ?? scalar[3] ?? scalar[4]
        if (dropped.has(name)) {
          consumers.get(name).push(job)
          continue
        }
        out.push(line)
        continue
      }
      const block = /^(\s+)needs:\s*$/.exec(line)
      if (block !== null) {
        const items = []
        let j = i + 1
        for (; j < range.end && lines[j].search(/\S/) > block[1].length; j += 1) {
          const item = /^(\s+)-\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:#.*)?$/.exec(lines[j])
          if (item === null) {
            items.push(lines[j])
            continue
          }
          const name = item[2] ?? item[3] ?? item[4]
          if (dropped.has(name)) consumers.get(name).push(job)
          else items.push(lines[j])
        }
        if (items.some((lineItem) => /^\s+-\s*(?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*(?:#.*)?$/.test(lineItem))) {
          out.push(line, ...items)
        }
        i = j - 1
        continue
      }
      out.push(line)
    }
    lines.splice(range.start, range.end - range.start, ...out)
  }
  return consumers
}

/**
 * Rewrite a PR workflow or reusable callee so `job` runs under the Garnet sensor.
 * The replay planner requires and carries a synchronize/OIDC caller for reusable callees.
 * @param {string} body workflow file contents
 * @param {{job: string, runsOn?: string|null, dropJobs?: string[], apiUrl?: string|null}} options
 * @returns {{content: string, changes: string[]}} the rewritten file and one line per edit made
 */
export function instrumentWorkflow(body, { job, runsOn = null, dropJobs = [], apiUrl = null }) {
  if (apiUrl !== null) {
    const url = new URL(apiUrl)
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      throw new Error("--api-url must be an HTTPS URL without credentials, query, or fragment")
    }
  }
  const source = String(body ?? "")
  if (!hasPullRequestTrigger(source) && !hasWorkflowCallTrigger(source)) throw new Error("workflow does not run on pull_request")
  const requestedDrops = [...new Set(dropJobs)]
  const initial = workflowJobRanges(source)
  if (!initial.ranges.has(job)) throw new Error(`workflow has no job ${job}`)
  for (const name of requestedDrops) if (!initial.ranges.has(name)) throw new Error(`workflow has no job ${name}`)
  const dropped = new Set(requestedDrops)
  const lines = [...initial.lines]
  const changes = []
  const ranges = workflowJobRanges(lines.join("\n")).ranges
  if (dropped.size > 0) {
    const removeRanges = [...ranges.entries()].filter(([name]) => dropped.has(name)).sort((a, b) => b[1].start - a[1].start)
    for (const [, range] of removeRanges) lines.splice(range.start, range.end - range.start)
    const keptRanges = workflowJobRanges(lines.join("\n")).ranges
    const consumers = removeDroppedNeeds(lines, keptRanges, dropped)
    const changedConsumers = [...new Set(requestedDrops.flatMap((name) => consumers.get(name) ?? []))]
    for (const name of requestedDrops) {
      const suffix = changedConsumers.length > 0 ? ` (removed from needs of: ${changedConsumers.join(", ")})` : ""
      changes.push(`dropped job ${name}${suffix}`)
    }
  }
  const current = workflowJobRanges(lines.join("\n"))
  if (!current.ranges.has(job)) throw new Error(`workflow has no job ${job}`)
  const range = current.ranges.get(job)
  const keyIndent = jobPropertyIndent(lines, range)
  const bodyLines = lines.slice(range.start + 1, range.end)
  if (bodyLines.some((line) => /garnet-org\/action/.test(line))) throw new Error(`job ${job} already runs garnet-org/action`)
  const stepsPattern = new RegExp(`^\\s{${keyIndent}}steps:\\s*$`)
  const initialStepsProperty = bodyLines.findIndex((line) => stepsPattern.test(line))
  if (initialStepsProperty < 0) throw new Error(`job ${job} has no steps (reusable workflow caller); instrument the called workflow instead`)
  const runIndex = bodyLines.findIndex((line) => new RegExp(`^\\s{${keyIndent}}runs-on:\\s*`).test(line))
  let runnerExpression = false
  if (runIndex >= 0) runnerExpression = bodyLines[runIndex].includes("${{")
  if (runsOn !== null) {
    if (typeof runsOn !== "string" || runsOn.trim() === "") throw new Error("--runs-on needs a label")
    if (runIndex < 0) throw new Error(`job ${job} has no runs-on`)
    const match = /^(\s*runs-on:\s*)(.*)$/.exec(bodyLines[runIndex])
    const previous = match?.[2] ?? ""
    bodyLines[runIndex] = `${match[1]}${runsOn}`
    changes.push(`${job}: runs-on ${previous} → ${runsOn}`)
    runnerExpression = false
  }
  const permissionsIndex = bodyLines.findIndex((line) => new RegExp(`^\\s{${keyIndent}}permissions:`).test(line))
  const permissionLines = [`${" ".repeat(keyIndent + 2)}contents: read`, `${" ".repeat(keyIndent + 2)}id-token: write`].map(checkAddedWorkflowLine)
  if (permissionsIndex < 0) {
    let insertion = runIndex >= 0 ? runIndex + 1 : 0
    if (runIndex >= 0) {
      const runIndent = bodyLines[runIndex].search(/\S/)
      const runValue = bodyLines[runIndex].slice(bodyLines[runIndex].indexOf(":") + 1).trim()
      let hasContinuation = runValue === "" || runValue.startsWith("#")
      if (!hasContinuation) {
        for (let index = runIndex + 1; index < bodyLines.length; index += 1) {
          if (bodyLines[index].trim() === "") continue
          hasContinuation = bodyLines[index].search(/\S/) > runIndent
          break
        }
      }
      if (hasContinuation) {
        insertion = bodyLines.length
        for (let index = runIndex + 1; index < bodyLines.length; index += 1) {
          if (bodyLines[index].trim() === "") continue
          if (bodyLines[index].search(/\S/) <= runIndent) {
            insertion = index
            break
          }
        }
      }
    }
    bodyLines.splice(insertion, 0, `${" ".repeat(keyIndent)}permissions:`, ...permissionLines)
  } else {
    const permissionsIndent = bodyLines[permissionsIndex].search(/\S/)
    const value = bodyLines[permissionsIndex].slice(bodyLines[permissionsIndex].indexOf(":") + 1).trim()
    if (value === "{}") {
      bodyLines.splice(permissionsIndex, 1, `${" ".repeat(permissionsIndent)}permissions:`, ...permissionLines)
    } else if (value.startsWith("{") && value.endsWith("}")) {
      const entries = value.slice(1, -1).split(",").map((entry) => {
        const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(entry)
        return match === null ? null : [match[1], match[2]]
      }).filter((entry) => entry !== null)
      const permissions = new Map(entries)
      permissions.set("contents", permissions.get("contents") ?? "read")
      permissions.set("id-token", "write")
      bodyLines.splice(
        permissionsIndex,
        1,
        `${" ".repeat(permissionsIndent)}permissions:`,
        ...[...permissions].map(([name, permission]) => `${" ".repeat(permissionsIndent + 2)}${name}: ${permission}`).map(checkAddedWorkflowLine),
      )
    } else if (value !== "") {
      bodyLines.splice(permissionsIndex, 1, `${" ".repeat(permissionsIndent)}permissions:`, ...permissionLines)
    } else {
      let end = permissionsIndex + 1
      while (end < bodyLines.length && (bodyLines[end].trim() === "" || bodyLines[end].search(/\S/) > permissionsIndent)) end += 1
      const existing = new Map()
      for (let i = permissionsIndex + 1; i < end; i += 1) {
        const permission = /^(\s+)([A-Za-z0-9_-]+):\s*(\S+)?/.exec(bodyLines[i])
        if (permission !== null) existing.set(permission[2], { index: i, value: permission[3] ?? "" })
      }
      const additions = []
      if (!existing.has("contents")) additions.push(permissionLines[0])
      if (!existing.has("id-token")) additions.push(permissionLines[1])
      if (existing.get("id-token")?.value !== undefined && existing.get("id-token")?.value !== "write") {
        const index = existing.get("id-token").index
        bodyLines[index] = `${bodyLines[index].split("id-token:")[0]}id-token: write`
      }
      if (additions.length > 0) bodyLines.splice(end, 0, ...additions)
    }
  }
  changes.push(`${job}: permissions contents: read, id-token: write`)
  const stepsProperty = bodyLines.findIndex((line) => stepsPattern.test(line))
  let stepStart = -1
  let stepBlockEnd = bodyLines.length
  if (stepsProperty >= 0) {
    for (let index = stepsProperty + 1; index < bodyLines.length; index += 1) {
      const line = bodyLines[index]
      if (line.trim() === "") continue
      const indent = line.search(/\S/)
      if (indent <= keyIndent) {
        stepBlockEnd = index
        break
      }
      if (stepStart < 0 && /^\s+-\s+/.test(line)) {
        stepStart = index
      }
    }
  }
  if (stepStart < 0 || bodyLines[stepStart].search(/\S/) <= keyIndent || !/^\s+-\s+/.test(bodyLines[stepStart])) {
    throw new Error(`job ${job}: cannot locate steps list`)
  }
  const stepIndent = bodyLines[stepStart].search(/\S/)
  let checkoutEnd = -1
  const stepStarts = []
  for (let i = stepStart; i < stepBlockEnd; i += 1) {
    if (i === stepStart || (bodyLines[i].search(/\S/) === stepIndent && /^\s+-\s+/.test(bodyLines[i]))) stepStarts.push(i)
  }
  for (let i = 0; i < stepStarts.length; i += 1) {
    const start = stepStarts[i]
    let end = stepStarts[i + 1] ?? stepBlockEnd
    while (end > start + 1 && (bodyLines[end - 1].trim() === "" || /^\s*#/.test(bodyLines[end - 1]))) end -= 1
    if (bodyLines.slice(start, end).some((line) => /^\s+(?:-\s+)?uses:\s*actions\/checkout(?:@|\s|$)/.test(line))) {
      checkoutEnd = end
    }
  }
  const strategyIndex = bodyLines.findIndex((line) => new RegExp(`^\\s{${keyIndent}}strategy:\\s*$`).test(line))
  let hasMatrix = false
  if (strategyIndex >= 0) {
    const strategyIndent = bodyLines[strategyIndex].search(/\S/)
    for (let index = strategyIndex + 1; index < bodyLines.length; index += 1) {
      const line = bodyLines[index]
      if (line.trim() === "" || line.trim().startsWith("#")) continue
      const indent = line.search(/\S/)
      if (indent <= strategyIndent) break
      if (/^matrix:(?:\s|$)/.test(line.trim())) {
        hasMatrix = true
        break
      }
    }
  }
  const actionLines = [
    `${" ".repeat(stepIndent)}- uses: garnet-org/action@${GARNET_ACTION_PIN} # ${GARNET_ACTION_PIN_LABEL}`,
    ...(runnerExpression ? [`${" ".repeat(stepIndent + 2)}if: runner.os == 'Linux'`] : []),
    ...(hasMatrix || apiUrl !== null ? [
      `${" ".repeat(stepIndent + 2)}with:`,
      ...(hasMatrix ? [`${" ".repeat(stepIndent + 4)}job_index: \${{ strategy.job-index }}`] : []),
      ...(apiUrl !== null ? [`${" ".repeat(stepIndent + 4)}api_url: ${JSON.stringify(apiUrl)}`] : []),
    ] : []),
  ].map(checkAddedWorkflowLine)
  const insertion = checkoutEnd >= 0 ? checkoutEnd : stepStart
  bodyLines.splice(insertion, 0, ...actionLines)
  changes.push(`${job}: garnet-org/action step after checkout`)
  lines.splice(range.start + 1, range.end - range.start - 1, ...bodyLines)
  for (const name of dropped) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (lines.some((line) => new RegExp(`needs:.*\\b${escaped}\\b`).test(line))) {
      throw new Error(`cannot rewrite needs referencing dropped job ${name}`)
    }
  }
  return { content: lines.join("\n"), changes }
}

/**
 * A weekly Dependabot configuration for the ecosystem, plus GitHub Actions
 * pins. Each Dependabot pull request on the fork then runs the recording
 * workflow like any other pull request.
 * @param {string} ecosystem one of INSTALL_COMMANDS' keys
 * @param {string[]} [directories] manifest directories to watch, `/` by default
 * @returns {string}
 */
export function dependabotConfig(ecosystem, directories = ["/"]) {
  const packageEcosystem = DEPENDABOT_ECOSYSTEMS[ecosystem]
  if (typeof packageEcosystem !== "string") throw new Error(`no Dependabot ecosystem for ${String(ecosystem)}`)
  if (!Array.isArray(directories) || directories.length === 0 || directories.some((dir) => typeof dir !== "string" || !dir.startsWith("/"))) {
    throw new Error("Dependabot directories must be absolute repository paths")
  }
  return [
    "version: 2",
    "updates:",
    ...directories.flatMap((directory) => [
      `  - package-ecosystem: ${packageEcosystem}`,
      `    directory: ${directory}`,
      "    schedule:",
      "      interval: weekly",
      "    open-pull-requests-limit: 5",
    ]),
    "  - package-ecosystem: github-actions",
    "    directory: /",
    "    schedule:",
    "      interval: weekly",
    "",
  ].join("\n")
}

export function renderPlan(plan) {
  const quote = (arg) => (arg.includes("\n") ? "<message below>" : /[\s"']/.test(arg) ? JSON.stringify(arg) : arg)
  const lines = []
  if (plan.mode === "transition") {
    lines.push(`transition plan · ${plan.slug} · ${plan.transition.name} ${plan.transition.from} → ${plan.transition.to} (authored on the fork, no upstream change)`)
  } else {
    lines.push(`replay plan · ${plan.slug} · upstream change ${plan.upstreamPr} (number stays local)`)
  }
  lines.push(`fork (only write target): ${plan.fork}`)
  if (typeof plan.forkDefaultSha === "string") lines.push(`fork default snapshot: ${plan.defaultBranch}@${plan.forkDefaultSha}`)
  lines.push(`branch: ${plan.branch} · base: ${plan.baseRef ?? plan.defaultBranch}${typeof plan.baseBranch === "string" ? " (set to the change's base)" : ""} · scope: ${plan.scope}`)
  if (typeof plan.firstCommitSha === "string") lines.push(`first upstream commit: ${plan.firstCommitSha}`)
  if (typeof plan.firstCommitSha === "string" && typeof plan.headSha === "string") lines.push(`compares: ${plan.firstCommitSha.slice(0, 7)} → ${plan.headSha.slice(0, 7)}`)
  else if (typeof plan.baseSha === "string" && typeof plan.headSha === "string") lines.push(`compares: ${plan.baseSha.slice(0, 7)} → ${plan.headSha.slice(0, 7)}`)
  else lines.push("compares: commit 1 → commit 2 (shas known after the commits exist)")
  if (plan.singleCommit === true && plan.record === "instrument") {
    lines.push(`record: ${plan.instrument.path} job ${plan.instrument.job} runs under the Garnet sensor on the base and pull request; the pull request carries only the change`)
  } else {
    lines.push(`record: ${plan.singleCommit === true ? `the fork's own recording workflow records the pull request (${plan.recordWorkflows.join(", ")}); the pull request carries only the change` : plan.record === "prepared-workflow" ? "prepared recording workflow in commit 1, identical on commit 2" : plan.record === "inject" ? `recording workflow added in commit 1 (${plan.ecosystem}); Dependabot pull requests on the fork run it too` : plan.record === "instrument" && plan.instrument !== null ? `${plan.instrument.path} job ${plan.instrument.job} runs under the Garnet sensor from commit 1 (${plan.instrument.changes.join("; ")})` : Array.isArray(plan.baseRecords) && plan.baseRecords.length > 0 ? `the change's base already runs its own recording workflow (${plan.baseRecords.join(", ")})` : Array.isArray(plan.recordWorkflows) && plan.recordWorkflows.length > 0 && typeof plan.baseBranch === "string" ? `fork's recording workflow carried into commit 1 (${plan.recordWorkflows.join(", ")})` : describeRecorders(plan.recordFilters)}`)
  }
  if (plan.dependabotAdded === true) lines.push(`dependabot: ${DEPENDABOT_CONFIG_PATH} added in commit 1 (${DEPENDABOT_ECOSYSTEMS[plan.ecosystem]}, weekly, ${plan.dependabotDirectories.join(", ")})`)
  if (typeof plan.label === "string") lines.push(`label: ${plan.label}`)
  lines.push(`paths (${plan.paths.length}): ${plan.paths.slice(0, 10).join(", ")}${plan.paths.length > 10 ? ", …" : ""}`)
  if (plan.firstPaths.length > 0) lines.push(`carried into commit 1: ${plan.firstPaths.join(", ")}`)
  if (plan.firstStages === "context") lines.push(`commit 1 stages: only what the plan adds (the touched paths on ${plan.baseRef ?? plan.defaultBranch} match the change's base)`)
  else if (plan.firstStages === "touched") lines.push(`commit 1 stages: the touched paths as the change found them (${plan.baseRef ?? plan.defaultBranch} on the fork differs on at least one)`)
  else if (plan.firstStages === "unknown") lines.push("commit 1 stages: decided at the checkout (the touched paths on the fork could not be compared ahead of time)")
  else if (plan.firstStages === "first-commit") lines.push(`commit 1 stages: upstream PR tree at ${plan.firstCommitSha.slice(0, 7)}`)
  lines.push("")
  lines.push("commands")
  for (const step of plan.steps) {
    const cwd = typeof step.cwd === "string" ? `(cd ${step.cwd}) ` : ""
    if (step.kind === "prepared-paths" || step.kind === "prepared-resume") lines.push(`  check ${step.id}`)
    if (step.kind === "wait-record") lines.push(`  wait for the ${step.head === true ? "finalized head-bound record" : "record of commit 1"} on ${step.target}${step.note ? `   # ${step.note}` : ""}`)
    else if (step.kind === "wait-base-record") lines.push(`  wait for successful push recordings on ${step.target}@${step.baseBranch} at the base tip (${step.workflows.join(", ")}); skip when already recorded   # ${step.note}`)
    else if (step.kind === "reconcile") lines.push(step.singleCommit === true ? `  if a pull request exists: compare origin/${step.branch} with the change commit by tree, then by patch${step.note ? `   # ${step.note}` : ""}` : `  if a pull request exists: compare origin/${step.branch} with HEAD~1 and HEAD by tree, then by patch${step.note ? `   # ${step.note}` : ""}`)
    else if (step.kind === "ensure-base") lines.push(`  set ${step.baseBranch} on the fork to the change's base carrying the recording workflow, unless it already does${step.note ? `   # ${step.note}` : ""}`)
    else if (step.kind === "carry-base-reviewers") lines.push("  carry approved reviewer guidance to the head's guarded paths")
    else if (step.kind === "verify-fork-default") lines.push(`  check ${plan.fork}@${plan.defaultBranch} still points to ${plan.forkDefaultSha}; refuse a moved default branch`)
    else if (step.kind === "stage-revision" || step.kind === "check-revision-paths") {
      lines.push(`  git diff --no-renames --name-only ${step.baseSha} ${step.revisionSha}${step.note ? `   # ${step.note}` : ""}`)
      if (step.kind === "stage-revision") lines.push(`  for each path: restore from ${step.revisionSha.slice(0, 7)} when present; otherwise remove it`)
    }
    else if (step.cmd) lines.push(`  ${cwd}${step.cmd} ${step.args.map(quote).join(" ")}${step.note ? `   # ${step.note}` : ""}`)
    else if (step.writeFileContent) lines.push(`  write ${step.writeFileContent.file}${step.note ? `   # ${step.note}` : ""}`)
    else if (step.editFile) lines.push(`  edit ${step.editFile.file}${step.note ? `   # ${step.note}` : ""}`)
    else if (step.assertFileIncludes) lines.push(`  check ${step.assertFileIncludes.file} includes ${JSON.stringify(step.assertFileIncludes.text)}${step.note ? `   # ${step.note}` : ""}`)
  }
  lines.push("")
  if (plan.singleCommit === true) {
    lines.push("the change (the only commit)")
    lines.push(...plan.messages.change.split("\n").map((line) => `  ${line}`.trimEnd()))
  } else {
    lines.push("commit 1")
    lines.push(...plan.messages.first.split("\n").map((line) => `  ${line}`.trimEnd()))
    const workflowPaths = workflowOnlyFirstPaths(plan)
    if (plan.firstStages === "unknown" && workflowPaths.length > 0 && !plan.messages.first.startsWith("ci: ")) {
      lines.push("  or, if the fork already holds the touched paths as the change found them and commit 1 stages only these:")
      lines.push(...contextCommitMessage(workflowPaths).split("\n").map((line) => `  ${line}`.trimEnd()))
    }
    lines.push("")
    lines.push("commit 2")
    lines.push(...plan.messages.change.split("\n").map((line) => `  ${line}`.trimEnd()))
  }
  lines.push("")
  lines.push(`pull request${plan.draft ? " (draft)" : ""}`)
  lines.push(`  title: ${plan.title}`)
  lines.push(...plan.body.split("\n").map((line) => `  ${line}`.trimEnd()))
  lines.push("dry run: nothing was executed.")
  return `${lines.join("\n")}\n`
}

/** Fail closed: no head-bound record comment → pending; mismatch → undeterminable. */
export function reconcileState(comments, forkHeadSha) {
  if (!Array.isArray(comments) || comments.length === 0) return "pending"
  const comment = latestRuntimeReviewComment(comments)
  if (comment === null) return "pending"
  const body = String(comment.body ?? "")
  const marker = parseReplayMarker(body)
  const bound = /<!--\s*garnet:commit\s+([0-9a-f]{7,40})\s*-->/.exec(body)
  const commit = marker?.head ?? bound?.[1] ?? null
  if (commit === null || typeof forkHeadSha !== "string" || forkHeadSha === "") return "undeterminable"
  const left = commit.toLowerCase()
  const right = forkHeadSha.toLowerCase()
  return left.startsWith(right) || right.startsWith(left) ? "recorded" : "undeterminable"
}

export function parseForkPrNumber(url, fork) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)\s*$/.exec(String(url ?? "").trim())
  if (match === null) throw new Error(`unrecognized pull request url ${JSON.stringify(String(url))}`)
  assertForkTarget(match[1], fork)
  return Number(match[2])
}

/**
 * The `paths:` list under `on.pull_request`, with `paths-ignore` converted to
 * exclusions from `**`, or null when unfiltered. Both YAML forms are read: the block list
 * (`paths:` followed by `- item` lines) and the flow list (`paths: [a, b]`).
 * @param {string} body
 * @returns {string[]|null}
 */
export function pullRequestPathFilter(body) {
  const lines = String(body ?? "").split("\n")
  if (lines.some((line) => /^\s+pull_request:\s*\{.*\bpaths(?:-ignore)?\s*:/.test(line))) {
    throw new Error("expand inline pull_request path filters to a block mapping before replaying")
  }
  const trigger = lines.findIndex((line) => /^\s+pull_request:\s*(?:#.*)?$/.test(line))
  if (trigger < 0) return null
  const triggerIndent = lines[trigger].search(/\S/)
  for (let i = trigger + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const indent = line.search(/\S/)
    if (indent <= triggerIndent) return null
    const filterKey = /^\s+(paths(?:-ignore)?):\s*/.exec(line)
    if (filterKey === null) continue
    const normalize = (filters) => filterKey[1] === "paths-ignore" ? ["**", ...filters.map((pattern) => `!${pattern}`)] : filters
    const flow = /^\s+paths(?:-ignore)?:\s*\[(.*)\]\s*(?:#.*)?$/.exec(line)
    if (flow !== null) {
      const filters = flow[1].split(",").map((item) => item.trim().replace(/^["']|["']$/g, "").trim()).filter((item) => item !== "")
      return normalize(filters)
    }
    if (!/^\s+paths(?:-ignore)?:\s*(?:#.*)?$/.test(line)) throw new Error("cannot read pull_request path filters; use a literal list before replaying")
    const filters = []
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === "" || lines[j].trim().startsWith("#")) continue
      const item = /^(\s+)-\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/.exec(lines[j])
      if (item === null || item[1].length < indent) break
      filters.push(item[2].trim())
    }
    if (filters.length === 0) throw new Error("cannot read pull_request path filters; use a literal list before replaying")
    return normalize(filters)
  }
  return null
}

/**
 * The path filters commit 2 has to reach, one per selected recording workflow,
 * or null when one of them runs on every pull request or has no readable
 * filter. Each workflow's filter is kept whole because negations (`!docs/**`)
 * only mean something inside their own list.
 * @param {Record<string, string[]|null>} paths filter per workflow path, as `recordingWorkflowsAt` reports it
 * @param {string[]} workflows the selected workflow paths
 * @returns {Record<string, string[]>|null}
 */
export function selectedPathFilters(paths, workflows) {
  const known = workflows.filter((workflow) => workflow in paths)
  if (known.length === 0 || known.some((workflow) => paths[workflow] === null)) return null
  return Object.fromEntries(known.map((workflow) => [workflow, paths[workflow]]))
}

/**
 * Does at least one recording workflow run when these paths change?
 * @param {Record<string, string[]>} filters as `selectedPathFilters` returns them
 * @param {string[]} changePaths
 * @returns {boolean}
 */
export function recordsAnyPath(filters, changePaths) {
  return Object.values(filters).some((filter) => changePaths.some((path) => matchesPathFilter(path, filter)))
}

/**
 * One line naming the fork recorders a plan relies on, with each one's filter.
 * @param {Record<string, string[]>|null|undefined} filters absent on transition plans, which rely on the fork's recorder unfiltered
 * @returns {string}
 */
export function describeRecorders(filters) {
  if (filters === null || filters === undefined || Object.keys(filters).length === 0) return "fork's own recording workflow (every pull request)"
  return `fork's own recording workflow: ${Object.entries(filters).map(([workflow, filter]) => `${workflow} (paths: ${filter.join(", ")})`).join("; ")}`
}

/**
 * GitHub Actions path-filter match: `*` stays within one segment, `**` spans
 * segments, a leading `!` negates. Later filters win, as in Actions.
 * @param {string} path
 * @param {string[]} filters
 */
export function matchesPathFilter(path, filters) {
  let matched = false
  for (const raw of filters) {
    const negated = raw.startsWith("!")
    const pattern = negated ? raw.slice(1) : raw
    const source = pattern
      .split(/(\*\*\/?|\*)/)
      .map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
      .join("")
    if (new RegExp(`^${source}$`).test(path)) matched = !negated
  }
  return matched
}

/**
 * Which workflow files, by name, run garnet-org/action on pull requests: the
 * ones that name the action, and the ones whose jobs call a local reusable
 * workflow (`uses: ./.github/workflows/x.yml` or `$/.github/workflows/x.yml`)
 * that names it. A reusable workflow is not a recorder by itself; the caller
 * with the `pull_request` trigger is.
 * @param {Record<string, string>} bodies workflow file name → contents
 * @returns {string[]} file names, in the order given
 */
export function recordingWorkflowFiles(bodies) {
  const runsAction = (file) => hasRecordingStep(bodies[file])
  const calledWorkflows = (body) => [...body.matchAll(/^\s*uses:\s*["']?(?:\.|\$)\/\.github\/workflows\/([^\s"'@]+)/gm)].map((match) => match[1])
  return Object.keys(bodies).filter((file) => {
    const body = bodies[file]
    if (!hasPullRequestTrigger(body)) return false
    return runsAction(file) || calledWorkflows(body).some(runsAction)
  })
}

const RECORDING_USES = /^uses:\s*["']?garnet-org\/action@[^\s"'#]+["']?(?:\s*#.*)?$/

function hasRecordingStep(body) {
  const { lines, ranges } = workflowJobRanges(body)
  for (const range of ranges.values()) {
    const propertyIndent = jobPropertyIndent(lines, range)
    const steps = lines.findIndex((line, index) => index > range.start && index < range.end
      && line.search(/\S/) === propertyIndent && /^(?:steps|"steps"|'steps'):(?:\s+&[^\s,[\]{}]+)?\s*(?:#.*)?$/.test(line.trim()))
    if (steps < 0) continue
    let stepIndent = null
    let keyIndent = null
    for (let index = steps + 1; index < range.end; index += 1) {
      const line = lines[index].trim()
      if (line === "" || line.startsWith("#")) continue
      const indent = lines[index].search(/\S/)
      const item = /^-(\s+|$)(.*)$/.exec(line)
      if (indent < propertyIndent || (indent === propertyIndent && item === null)) break
      if (stepIndent === null) {
        if (item === null) break
        stepIndent = indent
      }
      if (indent < stepIndent) break
      if (indent === stepIndent) {
        if (item === null) break
        if (RECORDING_USES.test(item[2])) return true
        keyIndent = item[2] === "" ? null : indent + 1 + item[1].length
      } else {
        keyIndent ??= indent
        if (indent === keyIndent && RECORDING_USES.test(line)) return true
      }
    }
  }
  return false
}

/**
 * Expand recorder paths to their transitive local reusable workflows.
 * @param {string[]} workflows
 * @param {Record<string, string>} bodies workflow path → fork default-branch contents
 * @returns {string[]}
 */
export function workflowCarryPaths(workflows, bodies) {
  const seen = new Set()
  const active = new Set()
  const carried = []
  function visit(path) {
    if (active.has(path)) throw new Error(`cannot carry cyclic reusable workflows: ${[...active, path].join(" → ")}`)
    if (seen.has(path)) return
    const body = bodies[path]
    if (typeof body !== "string") throw new Error(`cannot carry workflow ${path}: missing from the fork's default branch`)
    active.add(path)
    seen.add(path)
    carried.push(path)
    for (const call of workflowCalls(body)) {
      const callee = localWorkflowPath(call.uses)
      if (callee === null) throw new Error(`cannot carry workflow ${path} job ${call.job}: reusable uses must be local and unpinned (${call.uses})`)
      visit(callee)
    }
    active.delete(path)
  }
  for (const path of workflows) visit(path)
  return carried
}

function mappingProperty(lines, start, end, indent, name) {
  const pattern = new RegExp(`^\\s{${indent}}${name}:\\s*(.*?)\\s*(?:#.*)?$`)
  for (let index = start; index < end; index += 1) {
    const match = pattern.exec(lines[index])
    if (match === null) continue
    let stop = index + 1
    while (stop < end && (lines[stop].trim() === "" || lines[stop].trim().startsWith("#") || lines[stop].search(/\S/) > indent)) stop += 1
    return { value: match[1], block: lines.slice(index + 1, stop) }
  }
  return null
}

function carryMapping(lines, start, end, indent, allowedKeys = null) {
  const entries = new Map()
  let previous = null
  for (let index = start; index < end; index += 1) {
    const line = lines[index]
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const depth = line.search(/\S/)
    if (line.slice(0, depth).includes("\t") || depth < indent) throw new Error(`inconsistent workflow mapping indentation at line ${index + 1}`)
    if (depth > indent) {
      const anchoredBlock = ["steps", "env", "services"].includes(previous?.key) && /^&[A-Za-z0-9_-]+$/.test(previous.value)
      if (previous === null || (previous.value !== "" && !/^[|>[{]/.test(previous.value) && !anchoredBlock)) {
        throw new Error(`unsupported nested workflow content at line ${index + 1}`)
      }
      continue
    }
    const match = /^([A-Za-z0-9_-]+):(?:[ \t]+(.*))?$/.exec(line.slice(indent))
    if (match === null) {
      throw new Error(`unsupported workflow mapping key at line ${index + 1}; use bare identifier keys before carrying reusable workflows`)
    }
    const [, key, raw = ""] = match
    if (entries.has(key)) throw new Error(`duplicate workflow mapping key ${key} at line ${index + 1}`)
    if (allowedKeys !== null && !allowedKeys.has(key)) throw new Error(`unsupported job property ${key} at line ${index + 1}`)
    if (previous !== null) previous.end = index
    previous = { key, start: index, end, value: raw.replace(/\s+#.*$/, "").replace(/^#.*$/, "").trim() }
    entries.set(key, previous)
  }
  for (const entry of entries.values()) entry.block = lines.slice(entry.start + 1, entry.end)
  return entries
}

function workflowCalls(body) {
  const source = String(body ?? "")
  const unsupported = /(?!(?:[ \t\n]|\r\n))[\p{C}\p{Z}]/u.exec(source)
  if (unsupported !== null) {
    const codepoint = unsupported[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")
    throw new Error(`unsupported workflow character U+${codepoint}; use printable characters, ASCII spaces, tabs, LF or CRLF`)
  }
  const lines = source.split("\n").map((line) => line.replace(/\r$/, ""))
  function firstContent(start, end) {
    for (let index = start; index < end; index += 1) {
      if (lines[index].trim() !== "" && !lines[index].trim().startsWith("#")) return index
    }
    return null
  }
  const first = firstContent(0, lines.length)
  if (first === null || lines[first].search(/\S/) !== 0) throw new Error("carried workflow must start at column 0")
  const top = carryMapping(lines, 0, lines.length, 0)
  const jobs = top.get("jobs")
  if (jobs === undefined) {
    if (lines.some((line) => /^\s*jobs\s*:/.test(line))) throw new Error("carried workflow jobs must start at column 0")
    return []
  }
  if (jobs.value !== "") throw new Error("expand inline or unsupported job mappings before carrying reusable workflows")
  const firstJob = firstContent(jobs.start + 1, jobs.end)
  if (firstJob === null) return []
  const jobIndent = lines[firstJob].search(/\S/)
  const jobMaps = carryMapping(lines, jobs.start + 1, jobs.end, jobIndent)
  const allowedProperties = new Set([
    "name", "permissions", "needs", "if", "runs-on", "environment", "concurrency", "outputs", "env", "defaults", "steps",
    "timeout-minutes", "strategy", "continue-on-error", "container", "services", "uses", "with", "secrets", "snapshot",
  ])
  let propertyIndent = null
  const calls = []
  for (const [job, range] of jobMaps) {
    if (range.value !== "") throw new Error("expand inline or unsupported job mappings before carrying reusable workflows")
    const firstProperty = firstContent(range.start + 1, range.end)
    if (firstProperty === null) continue
    const indent = lines[firstProperty].search(/\S/)
    if (indent <= jobIndent || (propertyIndent !== null && indent !== propertyIndent)) throw new Error("inconsistent job property indentation")
    propertyIndent = indent
    const properties = carryMapping(lines, range.start + 1, range.end, indent, allowedProperties)
    const uses = properties.get("uses")
    if (uses === undefined) continue
    const permissions = properties.get("permissions") ?? top.get("permissions") ?? null
    calls.push({ job, uses: uses.value.replace(/^["']|["']$/g, ""), permissions })
  }
  return calls
}

function localWorkflowPath(uses) {
  return /^\.\/\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(uses) ? uses.slice(2) : null
}

function grantsOidc(permissions) {
  if (permissions === null) return false
  if (permissions.value === "write-all") return true
  const entries = /^\{.*\}$/.test(permissions.value) ? permissions.value.slice(1, -1).split(",") : permissions.block
  return entries.some((entry) => /^\s*["']?id-token["']?\s*:\s*["']?write["']?\s*(?:#.*)?$/.test(entry))
}

function callerAllowsBase(body, baseRef) {
  const lines = body.split("\n")
  const trigger = lines.findIndex((line) => /^\s+pull_request\s*:/.test(line))
  if (trigger < 0) return true
  if (/pull_request\s*:\s*\{.*\bbranches/.test(lines[trigger])) throw new Error("expand inline pull_request branch filters before replaying")
  const indent = lines[trigger].search(/\S/)
  let end = trigger + 1
  while (end < lines.length && (lines[end].trim() === "" || lines[end].trim().startsWith("#") || lines[end].search(/\S/) > indent)) end += 1
  const first = lines.slice(trigger + 1, end).find((line) => line.trim() !== "" && !line.trim().startsWith("#"))
  if (first === undefined) return true
  const childIndent = first.search(/\S/)
  for (const name of ["branches", "branches-ignore"]) {
    const property = mappingProperty(lines, trigger + 1, end, childIndent, name)
    if (property === null) continue
    let patterns
    if (/^\[.*\]$/.test(property.value)) patterns = property.value.slice(1, -1).split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""))
    else if (property.value === "") patterns = property.block.filter((line) => line.trim() !== "" && !line.trim().startsWith("#")).map((line) => {
      const match = /^\s+-\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/.exec(line)
      if (match === null) throw new Error("cannot read pull_request branch filters; use a literal list before replaying")
      return match[1]
    })
    else throw new Error("cannot read pull_request branch filters; use a literal list before replaying")
    return recordsAnyPath({ caller: name === "branches-ignore" ? ["**", ...patterns.map((pattern) => `!${pattern}`)] : patterns }, [baseRef])
  }
  return true
}

function instrumentCallerPaths(target, bodies, baseRef, paths) {
  function reaches(path, active, inherited) {
    if (active.has(path)) throw new Error(`cyclic reusable workflows reach ${path}`)
    if (typeof bodies[path] !== "string") return false
    const next = new Set([...active, path])
    return workflowCalls(bodies[path]).some((call) => {
      const callee = localWorkflowPath(call.uses)
      const oidc = call.permissions === null ? inherited : inherited && grantsOidc(call.permissions)
      if (callee === null || !oidc) return false
      return callee === target || reaches(callee, next, oidc)
    })
  }
  const callers = Object.keys(bodies).filter((path) => path !== target
    && hasPullRequestActivity(bodies[path], "synchronize")
    && callerAllowsBase(bodies[path], baseRef)
    && recordsAnyPath({ caller: pullRequestPathFilter(bodies[path]) ?? ["**"] }, paths)
    && workflowCalls(bodies[path]).some((call) => {
      const callee = localWorkflowPath(call.uses)
      return callee !== null && grantsOidc(call.permissions) && (callee === target || reaches(callee, new Set([path]), true))
    }))
  if (callers.length === 0) throw new Error("reusable recording workflow must have a carried caller on pull_request synchronize with id-token: write; commit 2 would record nothing")
  return workflowCarryPaths(callers, bodies)
}

/**
 * Pull-request workflows and their jobs at a repository ref, including workflows
 * that do not record Garnet evidence.
 * @param {string} repo
 * @param {string} ref
 * @param {{exec?: typeof run}} [options]
 * @returns {{path: string, jobs: string[], paths: string[]|null}[]}
 */
export function pullRequestWorkflowsAt(repo, ref, { exec = run } = {}) {
  let tree
  try {
    tree = ghJson(["api", `repos/${repo}/git/trees/${ref}:.github/workflows`], { exec })
  } catch {
    return []
  }
  const files = Array.isArray(tree?.tree) ? tree.tree.filter((entry) => entry.type === "blob" && /\.ya?ml$/.test(entry.path)) : []
  const workflows = []
  for (const file of files) {
    let body
    try {
      body = exec("gh", ["api", `repos/${repo}/contents/.github/workflows/${file.path}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"])
    } catch {
      continue
    }
    if (!hasPullRequestTrigger(body)) continue
    workflows.push({
      path: `.github/workflows/${file.path}`,
      jobs: Object.keys(workflowJobs(body)),
      paths: pullRequestPathFilter(body),
    })
  }
  return workflows
}

/**
 * The jobs of a workflow, each with the pull request label its own `if:` names
 * through `contains(github.event.pull_request.labels.*.name, 'x')` and the
 * jobs it `needs:`.
 * @param {string} body workflow file contents
 * @returns {Record<string, {label: string|null, needs: string[]}>}
 */
export function workflowJobs(body) {
  const lines = String(body ?? "").split("\n")
  const jobsAt = lines.findIndex((line) => JOBS_HEADER.test(line))
  const jobs = {}
  if (jobsAt < 0) return jobs
  let jobIndent = -1
  let keyIndent = -1
  let current = null
  let needsList = false
  for (let i = jobsAt + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const indent = line.search(/\S/)
    if (indent === 0) break
    if (jobIndent < 0) jobIndent = indent
    const jobKey = JOB_HEADER.exec(line)
    if (indent === jobIndent && jobKey !== null) {
      current = { label: null, needs: [] }
      jobs[jobKey[2]] = current
      keyIndent = -1
      needsList = false
      continue
    }
    if (current === null) continue
    if (keyIndent < 0) keyIndent = indent
    if (needsList && indent > keyIndent) {
      const item = /^\s+-\s*([A-Za-z0-9_-]+)\s*$/.exec(line)
      if (item !== null) current.needs.push(item[1])
      continue
    }
    needsList = false
    if (indent !== keyIndent) continue
    const condition = /^\s+if:\s*(.*)$/.exec(line)
    if (condition !== null) {
      const label = /contains\(\s*github\.event\.pull_request\.labels\.\*\.name\s*,\s*['"]([^'"]+)['"]\s*\)/.exec(condition[1])
      current.label = label !== null ? label[1] : null
    }
    const needs = /^\s+needs:\s*(.*)$/.exec(line)
    if (needs !== null) {
      const value = needs[1].trim()
      if (value === "") needsList = true
      else if (value.startsWith("[")) current.needs.push(...value.replace(/^\[|\]$/g, "").split(",").map((name) => name.trim().replace(/^["']|["']$/g, "")).filter((name) => name !== ""))
      else current.needs.push(value.replace(/^["']|["']$/g, ""))
    }
  }
  return jobs
}

/**
 * The pull request label a workflow requires before any of its jobs run: a job
 * is gated when its own `if:` names the label, or when everything it `needs:`
 * is gated. Null when at least one job runs on an unlabelled pull request, when
 * gated jobs name different labels, or when no jobs were found.
 * @param {string} body workflow file contents
 * @returns {string|null}
 */
export function requiredLabel(body) {
  const jobs = workflowJobs(body)
  const names = Object.keys(jobs)
  if (names.length === 0) return null
  const gate = {}
  for (const name of names) gate[name] = jobs[name].label
  let changed = true
  while (changed) {
    changed = false
    for (const name of names) {
      if (gate[name] !== null || jobs[name].needs.length === 0) continue
      const upstream = jobs[name].needs.map((dep) => (dep in gate ? gate[dep] : null))
      if (upstream.every((label) => label !== null)) {
        gate[name] = upstream[0]
        changed = true
      }
    }
  }
  const labels = [...new Set(names.map((name) => gate[name]))]
  return labels.length === 1 && labels[0] !== null ? labels[0] : null
}

/**
 * Every YAML workflow body at `ref` of `repo`.
 * @param {string} repo owner/name
 * @param {string} ref branch or commit
 * @param {{exec?: typeof run}} [options]
 * @returns {{present: boolean, bodies: Record<string, string>}}
 */
export function workflowBodiesAt(repo, ref, { exec = run } = {}) {
  let tree
  try {
    tree = ghJson(["api", `repos/${repo}/git/trees/${ref}:.github/workflows`], { exec })
  } catch {
    return { present: false, bodies: {} }
  }
  const files = Array.isArray(tree?.tree) ? tree.tree.filter((entry) => entry.type === "blob" && /\.ya?ml$/.test(entry.path)) : []
  const bodies = {}
  for (const file of files) {
    const path = `.github/workflows/${file.path}`
    try {
      bodies[path] = String(exec("gh", ["api", `repos/${repo}/contents/${path}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"]))
    } catch {
      continue
    }
  }
  return { present: true, bodies }
}

/**
 * Keep workflow bodies with a direct `uses:` step for the Garnet action.
 * @param {Record<string, string>} bodies workflow path → contents
 * @returns {Record<string, string>}
 */
export function actionWorkflowBodies(bodies) {
  return Object.fromEntries(Object.entries(bodies).filter(([, body]) => {
    if (typeof body !== "string") return false
    return body.split("\n").some((line) => /^\s*(?:-\s*)?uses:\s*["']?garnet-org\/action@[^\s"'#]+["']?(?:\s*#.*)?$/.test(line))
  }))
}

/**
 * Recording workflows at `ref` of `repo`: pull_request workflows that run
 * garnet-org/action, directly or through a local reusable workflow, with each
 * one's `on.pull_request.paths` filter (null when it runs on every path) and
 * the label its jobs require (null when they run on any pull request).
 * @returns {{present: boolean, workflows: string[], name: string|null, paths: Record<string, string[]|null>, labels: Record<string, string|null>, bodies: Record<string, string>, workflowBodies: Record<string, string>}}
 */
export function recordingWorkflowsAt(repo, ref, { exec = run } = {}) {
  const workflowFiles = workflowBodiesAt(repo, ref, { exec })
  if (workflowFiles.present !== true) return { present: false, workflows: [], name: null, paths: {}, labels: {}, bodies: {}, workflowBodies: {} }
  const bodies = Object.fromEntries(Object.entries(workflowFiles.bodies).map(([path, body]) => [path.slice(".github/workflows/".length), body]))
  const workflows = []
  const paths = {}
  const labels = {}
  const names = {}
  const recordingBodies = {}
  let name = null
  for (const file of recordingWorkflowFiles(bodies)) {
    const workflowPath = `.github/workflows/${file}`
    workflows.push(workflowPath)
    recordingBodies[workflowPath] = String(bodies[file])
    paths[workflowPath] = pullRequestPathFilter(bodies[file])
    labels[workflowPath] = requiredLabel(bodies[file])
    names[workflowPath] = workflowName(bodies[file])
    if (name === null && names[workflowPath] !== null) name = names[workflowPath]
  }
  const listeners = {}
  const listenerWrites = {}
  for (const file of Object.keys(bodies)) {
    const listened = workflowRunWorkflows(bodies[file])
    if (listened.length === 0) continue
    listeners[`.github/workflows/${file}`] = listened
    listenerWrites[`.github/workflows/${file}`] = writesPullRequests(bodies[file])
  }
  return { present: workflows.length > 0, workflows, name, names, paths, labels, listeners, listenerWrites, bodies: recordingBodies, workflowBodies: workflowFiles.bodies }
}

/**
 * The workflow's top-level `name:`, or null when it has none.
 * @param {string} body
 * @returns {string|null}
 */
export function workflowName(body) {
  const match = /^name:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(String(body ?? ""))
  return match === null ? null : match[1].trim()
}

/**
 * Can a workflow edit pull requests (description, comments, review requests)?
 * `pull-requests: write` anywhere in the file; a listener without it can only
 * read, so it cannot collide with the mirror.
 * @param {string} body workflow YAML
 * @returns {boolean}
 */
export function writesPullRequests(body) {
  return /^\s*pull-requests:\s*["']?write["']?\s*(?:#.*)?$/m.test(String(body ?? ""))
}

/**
 * The workflow names a `workflow_run` trigger listens to (`on.workflow_run.workflows`).
 * Empty when the workflow has no such trigger.
 * @param {string} body
 * @returns {string[]}
 */
export function workflowRunWorkflows(body) {
  const lines = String(body ?? "").split("\n")
  const trigger = lines.findIndex((line) => /^\s+workflow_run:\s*$/.test(line))
  if (trigger < 0) return []
  const triggerIndent = lines[trigger].search(/\S/)
  for (let i = trigger + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const indent = line.search(/\S/)
    if (indent <= triggerIndent) return []
    const flow = /^\s+workflows:\s*\[(.*)\]\s*(?:#.*)?$/.exec(line)
    if (flow !== null) {
      return flow[1].split(",").map((item) => item.trim().replace(/^["']|["']$/g, "").trim()).filter((item) => item !== "")
    }
    if (!/^\s+workflows:\s*$/.test(line)) continue
    const names = []
    for (let j = i + 1; j < lines.length; j += 1) {
      const item = /^(\s+)-\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/.exec(lines[j])
      if (item === null || item[1].length <= indent) break
      names.push(item[2].trim())
    }
    return names
  }
  return []
}

/**
 * Does the recorder's `pull_request.paths` filter cover only workflow files under
 * `.github/workflows/`? Such a recorder never runs on a dependency change, so a
 * `workflow_run` mirror or gate listening to it never fires.
 * @param {string[]|null} filter as `pullRequestPathFilter` reports it
 * @returns {boolean}
 */
export function workflowOnlyPathFilter(filter) {
  return Array.isArray(filter) && filter.length > 0 && filter.every((path) => path.startsWith(".github/workflows/"))
}

/**
 * The recording workflows that will run on the replay's pull request: every
 * unlabelled one, plus the label-gated ones whose label the run applies.
 * @param {{workflows: string[], labels: Record<string, string|null>}} recording as `recordingWorkflowsAt` reports it
 * @param {string|null} label the `--label` the run applies, if any
 * @returns {{eligible: string[], gated: Record<string, string>}} gated: workflow → label it needs
 */
export function eligibleRecorders(recording, label) {
  const eligible = []
  const gated = {}
  for (const workflow of recording.workflows) {
    const needed = recording.labels[workflow] ?? null
    if (needed === null || needed === label) eligible.push(workflow)
    else gated[workflow] = needed
  }
  return { eligible, gated }
}

function blobShaAt(repo, ref, path, exec) {
  try {
    const file = ghJson(["api", `repos/${repo}/contents/${path}?ref=${ref}`], { exec })
    return file !== null && typeof file === "object" && typeof file.sha === "string" ? file.sha : null
  } catch (error) {
    if (/\b404\b|Not Found/.test(String(error?.message ?? error))) return null
    throw error
  }
}

const HOLDS_BASE_PATH_LIMIT = 40

/**
 * Does the fork's `ref` already hold every path the change touches exactly as
 * the change's base holds them (same blob, or absent in both)? Then commit 1
 * stages only what the plan adds (`.github/` files, `--first` paths). Returns
 * null when the answer is unknown: too many paths to compare, or an API error
 * other than 404.
 * @param {{upstream: string, baseSha: string, fork: string, ref: string, changes: Array<{path: string, previous: string|null}>}} input
 * @returns {boolean|null}
 */
export function forkHoldsBase({ upstream, baseSha, fork, ref, changes }, { exec = run } = {}) {
  const paths = [...new Set(changes.flatMap((change) => (change.previous === null ? [change.path] : [change.path, change.previous])))]
  if (paths.length === 0 || paths.length > HOLDS_BASE_PATH_LIMIT) return null
  try {
    for (const path of paths) {
      if (blobShaAt(upstream, baseSha, path, exec) !== blobShaAt(fork, ref, path, exec)) return false
    }
    return true
  } catch {
    return null
  }
}

/** Does the fork default branch already carry a pull_request workflow that runs garnet-org/action? */
export function forkHasRecordingWorkflow(fork, defaultBranch, { exec = run } = {}) {
  return recordingWorkflowsAt(fork, defaultBranch, { exec })
}

/**
 * Does `repo` carry `.github/dependabot.yml` at `ref`?
 * @param {string} repo owner/name
 * @param {string} ref branch or commit
 * @returns {boolean}
 */
export function hasDependabotConfig(repo, ref, { exec = run } = {}) {
  try {
    const file = ghJson(["api", `repos/${repo}/contents/${DEPENDABOT_CONFIG_PATH}?ref=${ref}`], { exec })
    return file !== null && typeof file === "object" && file.type === "file"
  } catch (error) {
    if (/\b404\b|Not Found/.test(String(error?.message ?? error))) return false
    throw new Error(`could not read ${DEPENDABOT_CONFIG_PATH} on ${repo}@${ref}: ${String(error?.message ?? error).split("\n")[0]}`)
  }
}

/**
 * Which of `paths` exist as files on `repo` at `ref`? Used to keep a fork's own
 * reviewer adapters instead of overwriting them.
 * @param {string} repo owner/name
 * @param {string} ref branch or commit
 * @param {string[]} paths
 * @returns {string[]} the subset of `paths` present, in input order
 */
export function existingPaths(repo, ref, paths, { exec = run } = {}) {
  const present = []
  for (const path of paths) {
    try {
      const file = ghJson(["api", `repos/${repo}/contents/${path}?ref=${ref}`], { exec })
      if (file !== null && typeof file === "object" && file.type === "file") present.push(path)
    } catch (error) {
      if (/\b404\b|Not Found/.test(String(error?.message ?? error))) continue
      throw new Error(`could not read ${path} on ${repo}@${ref}: ${String(error?.message ?? error).split("\n")[0]}`)
    }
  }
  return present
}

export { fetchUpstreamPr }
export function forkDefaultBranch(fork, { exec = run } = {}) {
  return ghForkDefaultBranch(fork, { exec })
}

function hasReviewerSkillAlias(work, ref, exec) {
  const entry = String(exec("git", ["-C", work, "ls-tree", "-z", ref, "--", REVIEWER_SKILL_ALIAS]))
  const match = /^120000 blob ([0-9a-f]+)\t/.exec(entry)
  return match !== null && entry === `120000 blob ${match[1]}\t${REVIEWER_SKILL_ALIAS}\0`
    && String(exec("git", ["-C", work, "cat-file", "blob", match[1]])) === REVIEWER_SKILL_ALIAS_TARGET
}

function copyReviewerGuidance(plan, step, destinationRef, exec, io) {
  const { work } = plan
  const { reviewerPaths = [], reviewerFrom } = step
  if (reviewerPaths.length === 0) return []
  const git = (...args) => exec("git", ["-C", work, ...args])
  const skillSource = reviewerPaths.find((path) => path === REVIEWER_SKILL_PATH || path === REVIEWER_SKILL_PHYSICAL_PATH)
  const aliasedSkill = skillSource !== undefined && hasReviewerSkillAlias(work, destinationRef, exec)
  const skillDestination = aliasedSkill ? REVIEWER_SKILL_PHYSICAL_PATH : REVIEWER_SKILL_PATH
  if (aliasedSkill && [...(plan.paths ?? []), ...(plan.firstPaths ?? [])].some((path) => [REVIEWER_SKILL_ALIAS, skillDestination].some((protectedPath) =>
    protectedPath === path || protectedPath.startsWith(`${path}/`) || path.startsWith(`${protectedPath}/`)))) {
    throw new Error("replay changes must preserve reviewer guidance; merge reviewer policy separately")
  }
  const destinations = reviewerPaths.map((path) => path === skillSource ? skillDestination : path)
  verifyPreparedPaths({ work, paths: reviewerPaths, ref: reviewerFrom, destinationRef, checkWorktree: false }, exec)
  verifyPreparedPaths({ work, paths: destinations, ref: destinationRef }, exec)
  const samePaths = reviewerPaths.filter((path) => path !== skillSource || path === skillDestination)
  if (samePaths.length > 0) git("checkout", reviewerFrom, "--", ...samePaths)
  if (skillSource !== undefined && skillSource !== skillDestination) {
    const content = exec("git", ["-C", work, "show", `${reviewerFrom}:${skillSource}`], { encoding: "buffer" })
    io.writeFile(join(work, skillDestination), content)
  }
  git("add", "-f", "--", ...destinations)
  return destinations
}

const defaultIo = {
  exists: (path) => existsSync(path),
  readFile: (path) => readFileSync(path, "utf8"),
  writeFile: (path, content) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  },
  mkdirp: (path) => mkdirSync(path, { recursive: true }),
}

/**
 * @param {Record<string, unknown>} plan
 * @param {{exec?: typeof run, io?: typeof defaultIo, log?: (line: string) => void,
 *   wait?: {enabled?: boolean, timeoutMs?: number, pollMs?: number, failedGraceMs?: number, sleep?: (ms: number) => Promise<void>, now?: () => number}}} [options]
 */
export async function executePlan(plan, { exec = run, io = defaultIo, log = console.log, wait = {} } = {}) {
  const captured = {}
  let existingPr = null
  let published = "none"
  io.mkdirp(dirname(plan.work))
  for (const step of plan.steps) {
    if (step.kind === "verify-fork-default") {
      const current = branchHeadSha(plan.fork, plan.defaultBranch, { exec })
      if (current !== plan.forkDefaultSha) {
        throw new Error(`fork default branch ${plan.fork}@${plan.defaultBranch} moved: planned ${plan.forkDefaultSha}, current ${current}; prepare a new replay plan`)
      }
      continue
    }
    if (step.kind === "prepared-paths") {
      const destinationRef = step.destinationRef ?? step.ref
      if (step.reviewerSkillAlias === true && !hasReviewerSkillAlias(step.work, destinationRef, exec)) {
        throw new Error(`reviewer skill requires the tracked ${REVIEWER_SKILL_ALIAS} alias at destination ${destinationRef}`)
      }
      if (step.destinationRef !== undefined) verifyPreparedPaths({ ...step, ref: destinationRef }, exec)
      verifyPreparedPaths(step, exec)
      continue
    }
    if (step.kind === "prepared-resume") {
      verifyPreparedResume(step, exec)
      continue
    }
    if (step.kind === "carry-base-reviewers") {
      copyReviewerGuidance(plan, step, "HEAD", exec, io)
      continue
    }
    if (step.skipIf === "existingPr" && existingPr !== null) {
      log(`skip ${step.id}: fork pull request ${existingPr.number} already exists on ${plan.branch}`)
      continue
    }
    if (step.skipIf === "headUnrecorded" && captured.headRecord?.state !== "recorded") {
      log(`skip ${step.id}: the head has no finalized record (${captured.headRecord?.detail ?? "not waited"}); label it once the record is final`)
      continue
    }
    if (step.skipIf === "changePublished" && published === "both") {
      log(`skip ${step.id}: commit 2 is already on ${plan.branch} on the fork`)
      continue
    }
    if (step.kind === "stage-revision" || step.kind === "check-revision-paths") {
      const git = (...args) => exec("git", ["-C", plan.work, ...args], { encoding: "utf8" })
      const pathsAt = (from, to) => String(git("diff", "--no-renames", "--name-only", "-z", from, to) ?? "")
        .split("\0")
        .filter((path) => path !== "")
      const sourcePaths = pathsAt(step.baseSha, step.revisionSha)
      const conflicts = sourcePaths.filter((path) => (step.refusePaths ?? []).includes(path))
      if (conflicts.length > 0) throw new Error(`--first-commit edits alternate-base recording workflows (${conflicts.join(", ")}); refusing to replace those edits with the baseline copy. Choose a first commit that does not edit carried recording workflows`)
      if (step.kind === "check-revision-paths") continue
      if (typeof step.capturePaths === "string") captured[step.capturePaths] = sourcePaths
      if (step.checkRecordFilters === true && plan.recordFilters !== null && plan.recordFilters !== undefined) {
        const headPaths = pathsAt(step.baseSha, plan.headSha)
        const reachablePaths = [...new Set([...sourcePaths, ...headPaths])]
        if (!recordsAnyPath(plan.recordFilters, reachablePaths)) {
          const filters = [...new Set(Object.values(plan.recordFilters).flat())]
          throw new Error(`${step.id} failed: the fork's recording workflows run only when ${filters.join(", ")} change; commit 2 touches none of them, so it would record nothing`)
        }
      }
      const paths = [...new Set([
        ...sourcePaths,
        ...(typeof step.includeCapture === "string" && Array.isArray(captured[step.includeCapture]) ? captured[step.includeCapture] : []),
      ])]
      for (const path of paths) {
        let existsAtRevision = true
        try {
          git("cat-file", "-e", `${step.revisionSha}:${path}`)
        } catch {
          existsAtRevision = false
        }
        try {
          if (existsAtRevision) git("checkout", step.revisionSha, "--", path)
          else git("rm", "-q", "--ignore-unmatch", "--", path)
        } catch (error) {
          throw new Error(`${step.id} failed to stage ${path}: ${String(error?.message ?? error).split("\n")[0]}`)
        }
      }
      log(`${step.id}: staged ${paths.length} path(s) from ${step.revisionSha.slice(0, 7)}`)
      continue
    }
    if (step.kind === "ensure-base") {
      assertForkTarget(step.target, plan.fork)
      assertMessageWithCarriedPaths(step.message, step.carry, plan.upstream)
      const work = plan.work
      const git = (...args) => String(exec("git", ["-C", work, ...args], { encoding: "utf8" }) ?? "").trim()
      try {
        exec("git", ["-C", work, "fetch", "--prune", "origin", step.baseBranch], { encoding: "utf8" })
      } catch {
        // the branch may not exist yet; the rev-parse below then reports nothing
      }
      let remoteTree = null
      let remoteHead = null
      try {
        remoteTree = git("rev-parse", "--verify", "-q", `refs/remotes/origin/${step.baseBranch}^{tree}`)
        remoteHead = git("rev-parse", "--verify", "-q", `refs/remotes/origin/${step.baseBranch}^{commit}`)
      } catch {
        remoteTree = null
      }
      if (remoteTree === "") remoteTree = null
      verifyPreparedPaths({ work, paths: step.carry, ref: step.baseSha }, exec)
      git("checkout", "-q", "-B", step.baseBranch, step.baseSha)
      verifyPreparedPaths({ work, paths: step.carry, ref: step.baseSha }, exec)
      if (step.carry.length > 0) {
        const copyPaths = step.copyPaths ?? step.carry
        if (copyPaths.some((path) => !step.carry.includes(path))) throw new Error(`${step.id}: source checkout is not confined to carry paths`)
        if (copyPaths.length > 0) git("checkout", step.carryFrom, "--", ...copyPaths)
        verifyPreparedPaths({ work, paths: step.carry, ref: step.carryFrom, destinationRef: step.baseSha }, exec)
        for (const [path, content] of Object.entries(step.baseWorkflows ?? {})) {
          if (!step.carry.includes(path)) throw new Error(`${step.id}: rewritten workflow is not a carry path: ${path}`)
          io.mkdirp(dirname(join(work, path)))
          io.writeFile(join(work, path), content)
        }
        git("add", "--", ...step.carry)
      }
      const reviewerDestinations = copyReviewerGuidance(plan, step, step.baseSha, exec, io)
      const tree = git("write-tree")
      let containsBase = false
      if (remoteTree !== null) {
        try {
          git("merge-base", "--is-ancestor", step.baseSha, remoteHead)
          containsBase = true
        } catch {
          containsBase = false
        }
      }
      if (remoteTree === tree) {
        if (!containsBase) throw new Error(`${step.id}: existing base does not contain the source base; refusing to overwrite`)
        log(`skip ${step.id}: origin/${step.baseBranch} already holds the change's base with the recording workflow`)
        captured.baseBranchTree = tree
        captured.baseBranchSha = remoteHead
        continue
      }
      if (remoteTree !== null) {
        let replayHead = null
        try { replayHead = git("rev-parse", "--verify", "-q", `refs/remotes/origin/${plan.branch}^{commit}`) } catch {}
        if (typeof replayHead === "string" && replayHead !== "") {
          let usesCurrentBase = false
          try { git("merge-base", "--is-ancestor", remoteHead, replayHead); usesCurrentBase = true } catch {}
          if (usesCurrentBase) throw new Error(`${step.id}: origin/${plan.branch} already uses the current base tip; refusing to upgrade ${step.baseBranch} underneath an existing replay. Finish or close/supersede that replay and use a fresh branch`)
        }
        const pathsAt = (from, to) => git("diff", "--no-renames", "--name-only", "-z", from, to).split("\0").filter((path) => path !== "")
        const allowedPaths = [...step.carry, ...reviewerDestinations]
        if (!canUpgradeBase({ containsBase, remotePaths: pathsAt(step.baseSha, remoteHead), newPaths: pathsAt(remoteHead, tree), allowedPaths })) {
          throw new Error(`${step.id} failed: origin/${step.baseBranch} carries an unexpected tree; refusing to overwrite it. Only a descendant with carry/reviewer-only differences can be fast-forwarded`)
        }
        assertMessageWithCarriedPaths(step.message, step.carry, plan.upstream)
        const commit = git("commit-tree", tree, "-p", remoteHead, "-m", step.message)
        git("checkout", "-q", "-B", step.baseBranch, commit)
        git("push", "--set-upstream", "origin", `HEAD:refs/heads/${step.baseBranch}`)
        captured.baseBranchTree = tree
        captured.baseBranchSha = commit
        log(`${step.id}: fast-forwarded origin/${step.baseBranch} with the baseline push trigger`)
        continue
      }
      const staged = String(exec("git", ["-C", work, "diff", "--cached", "--name-only"], { encoding: "utf8" }) ?? "").trim()
      if (staged !== "") {
        assertMessageWithCarriedPaths(step.message, step.carry, plan.upstream)
        git("commit", "-q", "-m", step.message)
      }
      git("push", "--set-upstream", "origin", `HEAD:refs/heads/${step.baseBranch}`)
      captured.baseBranchTree = tree
      captured.baseBranchSha = git("rev-parse", "HEAD")
      log(`${step.id}: origin/${step.baseBranch} set to the change's base${staged !== "" ? " carrying the fork's recording workflow" : " (it already holds the recording workflow)"}`)
      continue
    }
    if (step.kind === "wait-base-record") {
      assertForkTarget(step.target, plan.fork)
      if (typeof captured.baseBranchSha !== "string" || captured.baseBranchSha === "") throw new Error(`${step.id}: no base tip captured`)
      const result = await waitForBaseRecord({ ...wait, fork: plan.fork, branch: step.baseBranch, sha: captured.baseBranchSha, workflows: step.workflows, jobSuffix: step.jobSuffix, exec, log })
      captured.baseRecord = result
      if (result.state === "pending") throw Object.assign(new Error(`${step.id}: ${result.detail}. Base ${step.baseBranch}@${captured.baseBranchSha} is not ready; the replay has not been published.`), { reason: "RECORD_PENDING" })
      if (result.state !== "recorded") throw new Error(`${step.id}: ${result.detail}; the replay has not been published`)
      continue
    }
    if (step.kind === "reconcile") {
      const git = (...args) => String(exec("git", ["-C", step.work, ...args], { encoding: "utf8" }) ?? "").trim()
      let remoteHead = null
      try {
        remoteHead = git("rev-parse", "--verify", "-q", `refs/remotes/origin/${step.branch}^{commit}`)
      } catch {
        remoteHead = null
      }
      if (remoteHead === "") remoteHead = null
      const patchId = (from, to) => {
        const diff = String(exec("git", ["-C", step.work, "diff", from, to], { encoding: "utf8" }) ?? "")
        const out = String(exec("git", ["-C", step.work, "patch-id", "--stable"], { encoding: "utf8", input: diff, stdio: ["pipe", "pipe", "pipe"] }) ?? "")
        return out.trim().split(/\s+/)[0] ?? ""
      }
      const samePatch = (left, right) => left !== "" && left === right
      if (step.singleCommit === true) {
        if (existingPr === null) {
          if (remoteHead !== null && Array.isArray(captured.closedPrs) && captured.closedPrs.length > 0) {
            throw new Error(`${step.id} failed: origin/${step.branch} is still at ${remoteHead.slice(0, 7)} from closed fork pull request ${captured.closedPrs.map((pr) => pr.number).join(", ")}; a fresh pull request needs its own branch. Pass --branch <name>, or delete the fork branch by hand first`)
          }
          continue
        }
        if (remoteHead === null) {
          throw new Error(`${step.id} failed: fork pull request ${existingPr.number} exists but origin/${step.branch} is gone; close or reopen the pull request by hand before rerunning`)
        }
        const remoteCount = Number(git("rev-list", "--count", `origin/${step.baseRef}..${remoteHead}`))
        const remoteTree = git("rev-parse", `${remoteHead}^{tree}`)
        const headTree = git("rev-parse", "HEAD^{tree}")
        const matched = remoteTree === headTree || samePatch(patchId(`origin/${step.baseRef}`, "HEAD"), patchId(`${remoteHead}~1`, remoteHead))
        if (remoteCount === 1 && matched) {
          published = "both"
          captured.forkHeadSha = remoteHead
          log(`${step.id}: the change commit is already on origin/${step.branch} as ${remoteHead.slice(0, 7)}${remoteTree === headTree ? " (matched by tree)" : " (matched by patch)"}`)
          continue
        }
        throw new Error(`${step.id} failed: origin/${step.branch} is at ${remoteHead.slice(0, 7)}, which matches the change commit by neither tree nor patch; not overwriting it`)
      }
      if (existingPr === null) {
        if (remoteHead !== null && Array.isArray(captured.closedPrs) && captured.closedPrs.length > 0) {
          throw new Error(`${step.id} failed: origin/${step.branch} is still at ${remoteHead.slice(0, 7)} from closed fork pull request ${captured.closedPrs.map((pr) => pr.number).join(", ")}; a fresh pull request needs its own branch. Pass --branch <name>, or delete the fork branch by hand first`)
        }
        continue
      }
      if (remoteHead === null) {
        throw new Error(`${step.id} failed: fork pull request ${existingPr.number} exists but origin/${step.branch} is gone; close or reopen the pull request by hand before rerunning`)
      }
      const remoteTree = git("rev-parse", `${remoteHead}^{tree}`)
      const firstTree = git("rev-parse", "HEAD~1^{tree}")
      const headTree = git("rev-parse", "HEAD^{tree}")
      let matchedBy = "tree"
      published = publicationState({ remoteTree, firstTree, headTree })
      if (published === "mismatch") {
        const localFirst = patchId("HEAD~2", "HEAD~1")
        const localChange = patchId("HEAD~1", "HEAD")
        const remoteLast = patchId(`${remoteHead}~1`, remoteHead)
        matchedBy = "patch"
        if (samePatch(remoteLast, localFirst)) {
          published = "first"
        } else if (samePatch(remoteLast, localChange)) {
          let remoteFirst = ""
          try {
            remoteFirst = patchId(`${remoteHead}~2`, `${remoteHead}~1`)
          } catch {
            remoteFirst = ""
          }
          if (samePatch(remoteFirst, localFirst)) published = "both"
        }
      }
      if (published === "mismatch") {
        throw new Error(`${step.id} failed: origin/${step.branch} is at ${remoteHead.slice(0, 7)}, which matches neither commit 1 nor commit 2 of this plan by tree or by patch; not overwriting it`)
      }
      const remoteCount = Number(git("rev-list", "--count", `origin/${step.baseRef}..${remoteHead}`))
      const expected = published === "both" ? 2 : 1
      if (remoteCount !== expected) {
        throw new Error(`${step.id} failed: origin/${step.branch} carries ${Number.isFinite(remoteCount) ? remoteCount : "an unknown number of"} commit(s) past ${step.baseRef} where commit ${expected === 2 ? "1 and 2" : "1"} alone would be ${expected}; the two-commit shape is gone, so nothing is pushed onto it. Pass --branch <name> for a fresh branch`)
      }
      if (published === "both") {
        captured.forkHeadSha = remoteHead
        captured.firstSha = git("rev-parse", `${remoteHead}~1`)
        log(`${step.id}: commits 1 and 2 are already on origin/${step.branch} (${captured.firstSha.slice(0, 7)}, ${remoteHead.slice(0, 7)}), matched by ${matchedBy}`)
        continue
      }
      const remoteRoot = git("rev-parse", `${remoteHead}~1`)
      const localRoot = git("rev-parse", "HEAD~2")
      if (remoteRoot !== localRoot) {
        throw new Error(`${step.id} failed: origin/${step.branch} starts from ${remoteRoot.slice(0, 7)} but ${step.baseRef} on the fork is now at ${localRoot.slice(0, 7)}; commit 2 on top of it would carry that drift into the comparison, so nothing is pushed onto it. Pass --branch <name> for a fresh branch from the current base`)
      }
      let rebuilt
      if (matchedBy === "tree") {
        rebuilt = git("commit-tree", headTree, "-p", remoteHead, "-m", plan.messages.change)
        git("update-ref", `refs/heads/${step.branch}`, rebuilt)
      } else {
        const localHead = git("rev-parse", "HEAD")
        git("checkout", "-q", "-B", step.branch, remoteHead)
        try {
          git("cherry-pick", localHead)
        } catch (error) {
          try { git("cherry-pick", "--abort") } catch { /* nothing to abort */ }
          throw new Error(`${step.id} failed: commit 2 does not apply on top of the fork's commit 1 (${remoteHead.slice(0, 7)}): ${error instanceof Error ? error.message : String(error)}`)
        }
        rebuilt = git("rev-parse", "HEAD")
      }
      captured.firstSha = remoteHead
      captured.forkHeadSha = rebuilt
      log(`${step.id}: commit 1 is on origin/${step.branch} as ${remoteHead.slice(0, 7)} (matched by ${matchedBy}); commit 2 rebuilt on it as ${rebuilt.slice(0, 7)}`)
      continue
    }
    if (step.kind === "wait-record") {
      assertForkTarget(step.target, plan.fork)
      const sha = captured[step.sha]
      if (typeof sha !== "string" || sha === "") throw new Error(`${step.id} failed: no ${step.sha} captured`)
      if (captured.forkPr === undefined) throw new Error(`${step.id} failed: no fork pull request to wait on`)
      if (step.head === true) {
        captured.headRecord = wait.enabled === false
          ? { state: "not-waited", detail: "--no-wait" }
          : await waitForRecord({ fork: plan.fork, forkPr: captured.forkPr, sha, exec, log, ...wait })
        log(`${step.id}: head record ${captured.headRecord.state}${captured.headRecord.detail ? ` (${captured.headRecord.detail})` : ""}`)
        continue
      }
      if (wait.enabled === false) {
        log(`skip ${step.id}: --no-wait; commit 2 is pushed now and the App has no recorded previous commit to compare against`)
        captured.firstRecord = { state: "not-waited", detail: "--no-wait" }
        continue
      }
      const result = await waitForRecord({ fork: plan.fork, forkPr: captured.forkPr, sha, exec, log, ...wait })
      captured.firstRecord = result
      if (result.state !== "recorded") {
        throw new Error(`${step.id} failed: ${result.detail}. Commit 1 is on the fork as pull request ${captured.forkPr}; rerun the same command once it is recorded, or pass --no-wait to push commit 2 without a comparison`)
      }
      continue
    }
    if (step.writeFileContent) {
      let content = step.writeFileContent.content
      if (step.autoReady === "current") content += "\n<!-- garnet:ready-after-record -->\n"
      if (step.autoReady === "after-first" && /^[0-9a-f]{40}$/.test(captured.firstSha ?? "")) {
        content += `\n<!-- garnet:ready-after-record ${captured.firstSha} -->\n`
      }
      io.writeFile(step.writeFileContent.file, content)
      continue
    }
    if (step.editFile) {
      io.writeFile(step.editFile.file, step.editFile.transform(io.readFile(step.editFile.file)))
      continue
    }
    if (step.assertFileIncludes) {
      const { file, text: needle } = step.assertFileIncludes
      if (!io.readFile(file).includes(needle)) throw new Error(`${step.id} failed: ${file} does not include ${JSON.stringify(needle)}`)
      continue
    }
    if (step.kind === "write-remote") assertForkTarget(step.target, plan.fork)
    let args = step.args
    if (step.messageFrom === "firstDiff" && Array.isArray(captured.firstDiff)) {
      const at = args.indexOf("-m")
      const unplanned = firstStagesMismatch(plan, captured.firstDiff)
      if (unplanned.length > 0) {
        throw new Error(`${step.id} failed: the plan expected commit 1 to stage only what it adds, but the checkout also staged ${unplanned.join(", ")}; the fork's ${plan.baseRef ?? plan.defaultBranch} moved since the plan was made. Rerun the command to plan against the current fork`)
      }
      const message = resolvedFirstMessage(captured.firstDiff, args[at + 1])
      assertMessageWithCarriedPaths(message, plan.recordWorkflows ?? [], plan.upstream)
      args = [...args.slice(0, at + 1), message, ...args.slice(at + 2)]
    }
    let out
    try {
      const options = { encoding: "utf8" }
      if (typeof step.cwd === "string") options.cwd = step.cwd
      if (step.env !== undefined) options.env = { ...process.env, ...step.env }
      out = exec(step.cmd, args, options)
    } catch (error) {
      if (step.onError === "refresh-merge") {
        let conflicted = ""
        try {
          conflicted = String(exec("git", ["-C", plan.work, "diff", "--name-only", "--diff-filter=U"], { encoding: "utf8" }) ?? "").trim()
        } catch {}
        try { exec("git", ["-C", plan.work, "merge", "--abort"], { encoding: "utf8" }) } catch {}
        const paths = conflicted.split("\n").filter(Boolean)
        throw new Error(`${step.id} failed: merge conflict${paths.length === 0 ? "" : ` in ${paths.join(", ")}`}`)
      }
      if (step.allowFail === true) continue
      throw new Error(`${step.id} failed: ${error.message}`)
    }
    if (typeof step.capture !== "string") continue
    const text = String(out ?? "").trim()
    switch (step.capture) {
      case "originUrl":
        assertForkTarget(text, plan.fork)
        captured.originUrl = text
        break
      case "upstreamUrl": {
        const repo = repoFromUrl(text)
        if (repo === null || repo.toLowerCase() !== String(plan.upstream).toLowerCase()) {
          throw new Error(`${step.id} failed: upstream URL ${JSON.stringify(text)} does not match ${JSON.stringify(plan.upstreamUrl)}`)
        }
        captured.upstreamUrl = text
        break
      }
      case "baseBehind": {
        const behind = Number(text)
        captured.baseBehind = Number.isFinite(behind) ? behind : null
        if (captured.baseBehind !== null && captured.baseBehind > 0) {
          const message = `${plan.baseRef} on the fork is ${captured.baseBehind} commit(s) behind the change's base; paths the change does not touch stay as the fork has them, so commit 1 is not the change's base and an install can fail on it. Pass --sync-fork to fast-forward the fork first, --base-branch <name> to open the pull request against a fork branch set to the base, or --allow-behind to go ahead knowingly.`
          if (step.allowBehind === true) log(`warning: ${message}`)
          else throw new Error(message)
        }
        break
      }
      case "refreshBefore":
      case "refreshAfter": {
        const counts = text.split(/\s+/).map(Number)
        if (counts.length !== 2 || counts.some((count) => !Number.isFinite(count))) throw new Error(`${step.id} failed: invalid ahead/behind count ${JSON.stringify(text)}`)
        const [behind, ahead] = counts
        captured[step.capture] = { behind, ahead }
        log(`refresh ${step.capture === "refreshBefore" ? "before" : "after"}: ${behind} behind, ${ahead} ahead`)
        break
      }
      case "worktreeStatus":
        if (text !== "") {
          throw new Error(`the checkout at ${plan.work} has uncommitted changes; commit or stash them first (the harness never discards work):\n${text}`)
        }
        break
      case "firstDiff":
        if (text === "") throw new Error("commit 1 would be empty: the touched paths already match the fork default branch")
        captured.firstDiff = text.split("\n")
        break
      case "changeDiff":
        if (text === "") throw new Error("the change commit would be empty: the change is already present on the fork")
        captured.changeDiff = text.split("\n")
        break
      case "setupDiff":
        if (text === "") throw new Error("the onboarding commit would be empty: the recording files already match the fork default branch")
        captured.setupDiff = text.split("\n")
        break
      case "setupPr": {
        let list = []
        try {
          list = JSON.parse(text === "" ? "[]" : text)
        } catch {
          list = []
        }
        if (list.length > 0) {
          throw new Error(`an onboarding pull request is already open on ${plan.branch}; merge it before running setup again`)
        }
        captured.setupPr = null
        break
      }
      case "commitCount":
        if (plan.singleCommit === true) {
          assertOneCommit(text)
          captured.commitCount = 1
        } else {
          assertTwoCommits(text)
          captured.commitCount = 2
        }
        break
      case "lockfileDiff":
        if (text !== "") throw new Error(`the lockfile changed (${text}); this transition must leave it as the default branch has it`)
        captured.lockfileDiff = []
        break
      case "existingPr": {
        let list = []
        try {
          list = JSON.parse(text === "" ? "[]" : text)
        } catch {
          list = []
        }
        existingPr = list.find((pr) => pr.state === "OPEN") ?? null
        const plannedBase = plan.baseRef ?? plan.defaultBranch
        if (existingPr !== null && typeof existingPr.baseRefName === "string" && existingPr.baseRefName !== plannedBase) {
          throw new Error(`fork pull request ${existingPr.number} on ${plan.branch} is based on ${existingPr.baseRefName}, not ${plannedBase}; pass --branch <name> for a fresh pull request`)
        }
        const closed = list.filter((pr) => pr.state !== "OPEN")
        captured.closedPrs = closed
        if (existingPr === null && closed.length > 0) {
          log(`${closed.map((pr) => `pull request ${pr.number} (${String(pr.state).toLowerCase()})`).join(", ")} on ${plan.branch} is not reused; a fresh pull request follows`)
        }
        captured.existingPr = existingPr
        if (existingPr !== null && existingPr.number !== undefined) captured.forkPr = Number(existingPr.number)
        break
      }
      case "createdPrUrl":
        captured.createdPrUrl = text.split("\n").filter(Boolean).pop()
        captured.forkPr = parseForkPrNumber(captured.createdPrUrl, plan.fork)
        break
      default:
        captured[step.capture] = text
    }
  }
  captured.reconciled = existingPr !== null
  return captured
}

export function upsertReplay(target, row) {
  const next = { ...target, replays: [...(target.replays ?? [])] }
  const sameRow = (entry) => (row.upstreamPr === null || row.upstreamPr === undefined
    ? entry.branch === row.branch
    : Number(entry.upstreamPr) === Number(row.upstreamPr))
  const index = next.replays.findIndex(sameRow)
  if (index >= 0) next.replays[index] = { ...next.replays[index], ...row }
  else next.replays.push(row)
  return next
}
