import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { kitFetchResponse, kitResponse } from "./fixtures/grounding.mjs"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { buildModel, classify, extractChains, recordedEvidence, renderCard } from "../lib/card.mjs"
import { livePr, verify } from "../lib/commands.mjs"
import { publicProfile } from "../lib/gh.mjs"
import { detectEcosystem, GARNET_ACTION_PIN, planReplay } from "../lib/replay-pr.mjs"
import { evaluateExhibit, findResidue, publicProfileIdentity, sensorCoverage, verifyExhibit } from "../lib/verify.mjs"

const HEAD = "a".repeat(40)
const PREVIOUS = "b".repeat(40)
const PROFILE = "00000000-0000-4000-8000-000000000000"
const LINK = `https://app.garnet.ai/public/runs/123?profile=${PROFILE}`
const RUN = { repository: "garnet-labs/example", run_id: "123", profile_id: PROFILE, commit_sha: HEAD, ref: "refs/heads/change" }

test("triage-status fixtures require the integration author and exact template", () => {
  for (const name of ["triage-status-nodejs-goof.md", "triage-status-e2b.md"]) {
    const body = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    const comment = { user: "devin-ai-integration[bot]", body }
    assert.equal(findResidue("Routine change", [comment]), null)
    assert.notEqual(findResidue("Routine change", [{ ...comment, user: "someone-else" }]), null)
    assert.notEqual(findResidue("Routine change", [{ ...comment, body: `${body}\nDevin` }]), null)
    assert.notEqual(findResidue("Routine change", [{ ...comment, body: body.replace("app.devin.ai", "example.com") }]), null)
    const fixing = body.replace(/Devin Review found nothing to fix · \[View findings\]\(([^)]+)\)/, "Devin is fixing 2 [findings]($1)")
    assert.equal(findResidue("Routine change", [{ ...comment, body: fixing }]), null)
    assert.equal(findResidue("Routine change", [{ ...comment, body: fixing.replace("2 [findings]", "1 [finding]") }]), null)
  }
})

test("loop mode exempts identity only and labels the residue leg", () => {
  const quote = readFileSync(new URL("./fixtures/e2b-record-quote.md", import.meta.url), "utf8")
  const body = readFileSync(new URL("./fixtures/ghaw-22-body.md", import.meta.url), "utf8")
  for (const [text, comments] of [["Routine change", [quote]], [body, []]]) {
    assert.notEqual(findResidue(text, comments), null)
    assert.equal(findResidue(text, comments, { devinLoop: true }), null)
  }
  for (const term of ["harness", "Cognition", "replay scaffold", "DEPENDENCY_REPLAY.md", "<!-- garnet-replay-scaffold -->"]) {
    assert.notEqual(findResidue(`Devin ${term}`, [], { devinLoop: true }), null)
    assert.notEqual(findResidue("Routine", [`Devin ${term}`], { devinLoop: true }), null)
  }
  assert.equal(findResidue("Written by Devin https://git-manager.devin.ai", [], { devinLoop: true }), null)
  const result = evaluateExhibit({ pr: { head_sha: HEAD, base_sha: PREVIOUS, state: "open", body: "Devin" }, comments: [], checks: [], permalinkStatus: 200, devinLoop: true })
  const residue = result.legs.find((entry) => entry.name === "no session residue")
  assert.equal(residue.ok, true)
  assert.match(residue.detail, /devin-loop mode applied/)
})

function record(capture = "complete", link = LINK) {
  return `<!-- garnet-runtime-review -->
<!-- garnet:commit ${HEAD} -->
<!-- garnet:summary ${JSON.stringify({ status: "finalized", commit: HEAD, previous: PREVIOUS, capture_quality: capture, changed: 0, added: 0, removed: 0 })} -->
> *1 job unchanged*
<details open><summary>Dependency installation</summary>

\`\`\`text
Runner.Worker
└─ node (step: "Install dependencies")
${Array.from({ length: 9 }, (_, i) => `   ├─ ○ registry${i}.example`).join("\n")}
\`\`\`

[View this job's Execution Profile in Garnet →](${link})
</details>

<details><summary>How to read this</summary>

\`\`\`text
example
└─ ○ teaching.example
\`\`\`
</details>`
}

function profileCheck(run = RUN, mergeParents = null) {
  return publicProfileIdentity({ profile: { run }, permalink: LINK, repository: RUN.repository, headSha: HEAD, mergeParents })
}

test("card scope follows the recorded pair when the ledger identifies commit 1", () => {
  const input = { slug: "example", forkPr: 1, headSha: HEAD, comment: { body: record() } }
  assert.equal(buildModel({ ...input, replay: { firstSha: PREVIOUS, scope: "pr-base-to-head" } }).scope, "immediate-parent-to-head")
  assert.equal(buildModel({ ...input, replay: { firstSha: "c".repeat(40), scope: "immediate-parent-to-head" } }).scope, "previous-recorded-head-to-head")
})

test("public report identity requires repository, run, profile and the exact head", () => {
  assert.equal(profileCheck().ok, true)
  for (const patch of [
    { commit_sha: PREVIOUS, ref: "refs/pull/1/merge" },
    { repository: "garnet-labs/elsewhere" },
    { run_id: "124" },
    { profile_id: "11111111-1111-4111-8111-111111111111" },
    { commit_sha: HEAD.slice(0, 7) },
  ]) {
    assert.equal(profileCheck({ ...RUN, ...patch }).ok, false)
  }
  assert.equal(publicProfileIdentity({ profile: null, permalink: LINK, repository: RUN.repository, headSha: HEAD }).ok, false)
  assert.match(profileCheck({ ...RUN, commit_sha: PREVIOUS, ref: "refs/pull/1/merge" }).detail, /refs\/pull\/1\/merge/)
})

test("recorded PR head binds merge-ref profiles without relabeling the merge SHA", () => {
  const merge = { ...RUN, commit_sha: PREVIOUS, ref: "refs/pull/1/merge" }
  const bound = profileCheck({ ...merge, head_sha: HEAD }, [PREVIOUS, HEAD])
  assert.equal(bound.ok, true)
  assert.match(bound.detail, new RegExp(`recorded head_sha ${HEAD}`))
  assert.equal(profileCheck({ ...merge, head_sha: HEAD }).ok, false)
  assert.equal(profileCheck({ ...merge, head_sha: HEAD }, [PREVIOUS]).ok, false)
  assert.equal(profileCheck({ ...merge, head_sha: HEAD }, []).ok, false)
  assert.equal(profileCheck({ ...merge, head_sha: HEAD }, [HEAD]).ok, false)
  assert.equal(profileCheck({ ...merge, head_sha: HEAD }, [HEAD, PREVIOUS]).ok, false)
  assert.equal(profileCheck(merge).ok, false)
  assert.equal(profileCheck({ ...merge, commit_sha: HEAD }).ok, false)
  for (const head_sha of [PREVIOUS, "", null, HEAD.slice(0, 7)]) {
    assert.equal(profileCheck({ ...RUN, head_sha }).ok, false)
  }
  assert.equal(profileCheck().ok, true)
  assert.equal(profileCheck({ ...merge, head_sha: HEAD, repository: "other/repo" }).ok, false)
})

test("branch-ref identity requires both the recorded commit and any recorded head to match", () => {
  assert.equal(profileCheck({ ...RUN, head_sha: HEAD }).ok, true)
  assert.equal(profileCheck({ ...RUN, commit_sha: PREVIOUS, head_sha: HEAD }).ok, false)
  assert.equal(profileCheck({ ...RUN, head_sha: PREVIOUS }).ok, false)
})

test("residue scans Devin bot comments even with review markers", () => {
  function residue(body, user, text) {
    return evaluateExhibit({
      pr: { head_sha: HEAD, base_sha: PREVIOUS, state: "open", body },
      comments: [
        { user: "garnet-runtime-review[bot]", body: record() },
        { user, body: text },
      ],
      checks: [],
      permalinkStatus: 200,
    }).legs.find((entry) => entry.name === "no session residue")
  }
  assert.equal(residue("Routine change", "devin-ai-integration[bot]", "Written by Devin").ok, false)
  assert.equal(residue("Routine change", "devin-ai-integration[bot]", "Devin Review: app.devin.ai/review").ok, false)
  for (const marker of ["<!-- devin-pr-monitoring-controls -->", "<!-- devin-review-session-triaged -->"]) {
    const review = `${marker}\nDevin Review: app.devin.ai/review`
    assert.equal(residue("Routine change", "devin-ai-integration[bot]", review).ok, false)
    assert.equal(residue("Routine change", "someone-else", review).ok, false)
    assert.equal(residue("Routine change", null, review).ok, false)
    assert.equal(residue(`Written by Devin\n${marker}`, "devin-ai-integration[bot]", review).ok, false)
  }
  assert.equal(residue("Routine change", "someone-else", "Devin Review: app.devin.ai/review").ok, false)
  assert.equal(residue("Routine change", null, "Reviewed by Devin").ok, false)
  assert.equal(residue("Written by Devin", "devin-ai-integration[bot]", "Review complete").ok, false)
  assert.equal(residue("Routine change", "someone-else", "Review complete").ok, true)
})

test("residue ignores only complete marked review badges in the PR body", () => {
  const badge = "<!-- devin-review-badge-begin -->\nDevin Review: https://app.devin.ai/review\n<!-- devin-review-badge-end -->"
  assert.equal(findResidue(`Routine change\n${badge}`, []), null)
  assert.equal(findResidue(`${badge}\nLink to Devin session`, []), "Devin")
  assert.equal(findResidue(`Open in Devin Desktop\n${badge}`, []), "Devin")
  assert.equal(findResidue("<!-- devin-review-badge-begin -->\nDevin Review", []), "devin")
  assert.equal(findResidue("Routine change", [badge]), "devin")
})

test("residue ignores only complete exact integration banners in the PR body", () => {
  const banner = "<!-- devin-bot-banner-begin -->\nDevin: https://app.devin.ai/\n<!-- devin-bot-banner-end -->"
  assert.equal(findResidue(`Routine change\n${banner}`, []), null)
  assert.equal(findResidue(`${banner}\nWritten by Devin`, []), "Written by Devin")
  assert.equal(findResidue("<!-- devin-bot-banner-begin -->\nDevin", []), "devin")
  assert.equal(findResidue("<!-- devin-bot-banner-begin -->\nDevin\n<!-- devin-review-badge-end -->", []), "devin")
  assert.equal(findResidue(banner.replace("banner-end", "banner-END"), []), "devin")
  assert.equal(findResidue("Routine change", [banner]), "devin")
})

test("monitoring controls require the exact integration author and full template", () => {
  const marker = "<!-- devin-pr-monitoring-controls -->"
  const explanation = "I'll fix CI failures and address comments from users with write access that start with 'Devin'."
  const checkbox = "- [ ] Disable automatic comment, CI, and merge conflict monitoring"
  const comment = { user: "devin-ai-integration[bot]", body: `${marker}\n${explanation}\n\n${checkbox}` }
  assert.equal(findResidue("Routine change", [comment]), null)
  assert.equal(findResidue("Routine change", [{ ...comment, user: "someone-else" }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, user: null }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: "Devin controls" }]), "Devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: ` \n${comment.body}\n ` }]), null)
  assert.equal(findResidue("Routine change", [{ ...comment, body: comment.body.replace("[ ]", "[x]") }]), null)
  assert.equal(findResidue("Routine change", [{ ...comment, body: `${marker}\r\n \t${explanation}\r\n\t${checkbox}` }]), null)
  assert.equal(findResidue("Routine change", [{ ...comment, body: `${comment.body}\nExtra Devin text` }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: comment.body.replace("CI failures", "CI errors") }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: `${marker}\n${explanation}` }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: comment.body.replace("[ ]", "[X]") }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: `prefix ${comment.body}` }]), "devin")
  assert.equal(findResidue("Written by Devin", [comment]), "Written by Devin")
})

test("current monitoring controls exempt only the integration's full template", () => {
  const body = "<!-- devin-pr-monitoring-controls -->\n"
    + "I'll fix CI failures and address comments from users with write access that start with 'Devin'.\n\n"
    + "- [ ] Stop Devin from responding to comments, CI failures, and merge conflicts\n"
  const comment = { user: "devin-ai-integration[bot]", body }
  assert.equal(findResidue("Routine change", [comment]), null)
  assert.equal(findResidue("Routine change", [{ ...comment, body: body.replace("[ ]", "[x]") }]), null)
  assert.equal(findResidue("Routine change", [{ ...comment, user: "someone-else" }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: body.replace("responding", "replying") }]), "devin")
  assert.equal(findResidue("Routine change", [{ ...comment, body: `${body}Extra Devin text` }]), "devin")
})

test("public JSON is fetched anonymously from only the supported selector", async () => {
  const calls = []
  const selected = await publicProfile(`${LINK}&utm_source=github`, { fetchImpl: async (url, options) => {
    calls.push({ url, options })
    return { ok: true, json: async () => ({ profile: { run: RUN } }) }
  } })
  assert.deepEqual(selected, { run: RUN })
  assert.equal(calls[0].url, `https://app.garnet.ai/api/public/runs/123?profile=${PROFILE}`)
  assert.equal(calls[0].options.headers, undefined)
  assert.equal(calls[0].options.redirect, "error")
  for (const link of ["not a URL", "https://other.example/public/runs/123", "https://app.garnet.ai/public/runs/123", `${LINK.split("?")[0]}?profile=bad`, `${LINK}&profile=${PROFILE}`]) {
    await assert.rejects(publicProfile(link, { fetchImpl: () => assert.fail("must not fetch malformed selector") }))
  }
  await assert.rejects(publicProfile(LINK, { fetchImpl: async () => ({ ok: false, status: 404 }) }), /HTTP 404/)
  await assert.rejects(publicProfile(LINK, { fetchImpl: async () => ({ ok: true, json: async () => { throw new SyntaxError("invalid JSON") } }) }), /invalid JSON/)
})

const ACTION_STEP = { name: `Run garnet-org/action@${GARNET_ACTION_PIN}`, conclusion: "success" }
const START_FAILURE = "##[warning]Jibril did not start: setup did not complete: Failed to create agent: Control plane request failed: POST /api/v1/agents (HTTP 500: internal server error). The workflow continues without runtime monitoring for this job."

function fetchExhibit(run, body = record(), logs = ["Garnet Run Profile report: ok"]) {
  return async (url, options) => {
    if (url.startsWith("https://app.garnet.ai/api/")) {
      assert.equal(options.headers, undefined)
      return { ok: true, status: 200, json: async () => ({ profile: { run } }) }
    }
    if (url.startsWith("https://app.garnet.ai/public/")) return { status: 200 }
    const kit = kitFetchResponse(url)
    if (kit !== null) return kit
    if (url.includes("/pulls/1")) return { ok: true, json: async () => ({ head: { sha: HEAD }, base: { sha: PREVIOUS }, state: "open", body: "", labels: [] }) }
    if (url.includes("/comments?")) return { ok: true, json: async () => [{ user: { login: "garnet-runtime-review[bot]" }, body }] }
    if (url.includes("/check-runs?")) return { ok: true, json: async () => ({ check_runs: [{ name: "Garnet", status: "completed", conclusion: "success" }] }) }
    if (url.includes("/actions/runs/123/jobs?")) {
      return { ok: true, json: async () => ({ total_count: logs.length + 1, jobs: [
        ...logs.map((_, id) => ({ id, name: `E2E ${id}`, steps: [ACTION_STEP] })),
        { id: 99, name: "Lint", steps: [{ name: "Run lint", conclusion: "success" }] },
      ] }) }
    }
    const logMatch = /\/actions\/jobs\/(\d+)\/logs$/.exec(url)
    if (logMatch !== null && Number(logMatch[1]) < logs.length) return { ok: true, text: async () => logs[Number(logMatch[1])] }
    assert.fail(`unexpected fetch ${url}`)
  }
}

test("live verification rejects HTTP 200 with merge-ref or missing identity", async () => {
  const url = "https://github.com/garnet-labs/example/pull/1"
  const good = await verifyExhibit(url, { fetchImpl: fetchExhibit(RUN) })
  assert.equal(good.status, "PASS")
  for (const run of [{ ...RUN, commit_sha: PREVIOUS, ref: "refs/pull/1/merge" }, undefined]) {
    const result = await verifyExhibit(url, { fetchImpl: fetchExhibit(run) })
    assert.equal(result.status, "FAIL")
    assert.equal(result.legs.find((entry) => entry.name === "public permalink").ok, true)
    assert.equal(result.legs.find((entry) => entry.name === "public profile identity").ok, false)
  }
  const missing = await verifyExhibit(url, { fetchImpl: fetchExhibit(RUN, record("complete", "https://app.garnet.ai")) })
  assert.equal(missing.status, "FAIL")
  assert.ok(missing.reasons.some((reason) => reason.includes("no exact public")))
})

test("live merge-ref identity requires exactly two readable parents with expected head second", async () => {
  const merge = { ...RUN, ref: "refs/pull/1/merge", commit_sha: PREVIOUS, head_sha: HEAD }
  const fetchFixture = fetchExhibit(merge)
  for (const parents of [[PREVIOUS, HEAD], [HEAD], [HEAD, PREVIOUS], [PREVIOUS], [], null, "malformed"]) {
    const result = await verifyExhibit("https://github.com/garnet-labs/example/pull/1", {
      fetchImpl: (url, options) => {
        if (url === `https://api.github.com/repos/${RUN.repository}/commits/${PREVIOUS}`) {
          if (parents === null) return { ok: false, status: 404 }
          return { ok: true, json: async () => ({ parents: Array.isArray(parents) ? parents.map((sha) => ({ sha })) : parents }) }
        }
        return fetchFixture(url, options)
      },
    })
    const identity = result.legs.find((entry) => entry.name === "public profile identity")
    const matches = Array.isArray(parents) && parents.length === 2 && parents[1] === HEAD
    assert.equal(identity.ok, matches)
    if (parents === null || parents === "malformed") assert.match(identity.detail, /merge commit parents unreadable/)
    else if (!matches) assert.match(identity.detail, /must have exactly two parents with expected head second/)
  }
})

test("verify uses only fetch with GH_TOKEN and only gh auth token without it", async (t) => {
  const token = "fixture-token"
  const url = "https://github.com/garnet-labs/example/pull/1"
  const merge = { ...RUN, ref: "refs/pull/1/merge", commit_sha: PREVIOUS, head_sha: HEAD }
  const fetchFixture = fetchExhibit(merge)
  const original = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN }
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  delete process.env.GITHUB_TOKEN
  for (const fromEnv of [true, false]) {
    if (fromEnv) process.env.GH_TOKEN = token
    else delete process.env.GH_TOKEN
    const calls = []
    const result = await verify([url], {
      log: () => {},
      exec: (command, args) => {
        calls.push([command, ...args])
        return `${token}\n`
      },
      fetchImpl: (url, options) => {
        if (url.startsWith("https://api.github.com/")) assert.equal(options.headers.authorization, `Bearer ${token}`)
        else assert.equal(options.headers, undefined)
        if (url.endsWith(`/commits/${PREVIOUS}`)) {
          return { ok: true, json: async () => ({ parents: [{ sha: PREVIOUS }, { sha: HEAD }] }) }
        }
        return fetchFixture(url, options)
      },
    })
    assert.equal(result.status, "PASS", result.reasons.join("; "))
    assert.deepEqual(calls, fromEnv ? [] : [["gh", "auth", "token"]])
  }
})

test("sensor coverage distinguishes log authentication failures from other read failures", async () => {
  for (const status of [401, 403, 500]) {
    const fetchFixture = fetchExhibit(RUN)
    const result = await verifyExhibit("https://github.com/garnet-labs/example/pull/1", {
      fetchImpl: (url, options) => url.endsWith("/logs")
        ? Promise.resolve({ ok: false, status }) : fetchFixture(url, options),
    })
    const coverage = result.legs.find((entry) => entry.name === "sensor coverage")
    assert.equal(result.status, "FAIL")
    assert.equal(coverage.ok, false)
    assert.equal(coverage.detail, status === 500
      ? "E2E 0: log unreadable; 0 of 1 jobs covered"
      : `E2E 0: job log not readable (HTTP ${status}); set GH_TOKEN or GITHUB_TOKEN`)
  }
})

test("cards preserve every unchanged workload row and owning job, without teaching examples", () => {
  const body = record()
  const model = buildModel({ slug: "example", forkPr: 1, headSha: HEAD, comment: { body }, replay: { scope: "pr-base-to-head", firstSha: PREVIOUS } })
  const card = renderCard(model)
  assert.equal(model.verdict, "unchanged")
  assert.equal(model.scope, "immediate-parent-to-head")
  assert.equal(extractChains(body).length, 9)
  assert.ok(card.includes(recordedEvidence(body)))
  assert.equal((card.match(/○ registry/g) ?? []).length, 9)
  assert.equal((card.match(/View this job's Execution Profile in Garnet/g) ?? []).length, 1)
  assert.doesNotMatch(card, /teaching\.example|How to read this/)
  assert.match(card, /Reviewer outcome: not recorded on this card/)
  assert.equal(buildModel({ slug: "example", forkPr: 1, headSha: HEAD, comment: { body } }).scope, "previous-recorded-head-to-head")
})

test("explicit best-effort capture passes with its label, but incomplete or non-final records do not", async () => {
  const bestEffort = record("best-effort")
  for (const [body, passes] of [
    [bestEffort, true],
    [bestEffort.replace(',"capture_quality":"best-effort"', ""), false],
    [record("unknown"), false],
    [record("partial"), false],
    [bestEffort.replace('"status":"finalized"', '"status":"pending"'), false],
    [bestEffort.replace('"status":"finalized",', ""), false],
    [record().replace('"status":"finalized",', ""), false],
    [bestEffort.replace('"changed":0', '"incomplete":1,"changed":0'), false],
    [record().replace('"changed":0', '"incomplete":1,"changed":0'), false],
  ]) {
    const result = await verifyExhibit("https://github.com/garnet-labs/example/pull/1", {
      fetchImpl: fetchExhibit(RUN, body),
    })
    assert.equal(result.status, passes ? "PASS" : "FAIL", result.reasons.join("; "))
    if (passes) assert.match(result.legs.find((entry) => entry.name === "capture completeness").detail, /best-effort capture/)
  }
})

test("partial and absent captures remain undeterminable while retaining recorded rows", async () => {
  for (const capture of ["partial", "none", "not-declared", null]) {
    const body = record(capture)
    assert.equal(classify({ comment: { body }, headSha: HEAD }).verdict, "undeterminable")
    const card = renderCard(buildModel({ slug: "example", forkPr: 1, headSha: HEAD, comment: { body } }))
    assert.match(card, /Capture is incomplete/)
    assert.equal((card.match(/○ registry/g) ?? []).length, 9)
    assert.match(card, new RegExp(PREVIOUS))
    const verified = await verifyExhibit("https://github.com/garnet-labs/example/pull/1", { fetchImpl: fetchExhibit(RUN, body) })
    assert.equal(verified.status, "FAIL")
    assert.equal(verified.legs.find((entry) => entry.name === "capture completeness").ok, false)
  }
  const legacy = record().replace(/,"capture_quality":"complete"/, "")
  assert.equal(classify({ comment: { body: legacy }, headSha: HEAD }).verdict, "undeterminable")
  const body = `<!-- garnet:replay ${JSON.stringify({ head: HEAD, verdict: "new-behavior", capture: "partial", final: true })} -->`
  assert.equal(classify({ comment: { body }, headSha: HEAD }).verdict, "undeterminable")
})

test("cards exclude open and multiline teaching folds without removing recorded jobs", () => {
  for (const heading of [
    "<details open><summary><sub>💡 How to read this</sub></summary>",
    '<details class="guide" open>\n<summary>\nReading this\n</summary>',
  ]) {
    const body = record().replace("<details><summary>How to read this</summary>", heading)
    const card = renderCard(buildModel({ slug: "example", forkPr: 1, headSha: HEAD, comment: { body } }))
    assert.equal(extractChains(body).length, 9)
    assert.equal((card.match(/○ registry/g) ?? []).length, 9)
    assert.equal((card.match(/View this job's Execution Profile in Garnet/g) ?? []).length, 1)
    assert.doesNotMatch(card, /teaching\.example|How to read this|Reading this/)
  }
})

test("mixed ecosystem paths require an explicit selection and generated bodies include setup files", () => {
  assert.equal(detectEcosystem(["package-lock.json", "uv.lock"]), null)
  assert.equal(detectEcosystem(["package-lock.json", "nested/pnpm-lock.yaml"]), "npm")
  const paths = Array.from({ length: 9 }, (_, i) => `packages/${i}/package.json`)
  const plan = planReplay({
    slug: "example", upstream: "upstream/example", fork: "garnet-labs/example", defaultBranch: "main",
    upstreamPr: 1, upstreamTitle: "Refresh dependencies", baseSha: PREVIOUS, headSha: HEAD,
    changes: paths.map((path) => ({ path, status: "modified", previous: null })),
    work: "/work/example", workExists: true, record: "inject", ecosystem: "npm", dependabotConfigured: false,
  })
  for (const path of paths) assert.ok(plan.body.includes(`- ${path}`))
  assert.doesNotMatch(plan.body, /and \d+ more/)
  assert.match(plan.body, /2 additional files:\n\n- \.github\/workflows\/garnet-record\.yml\n- \.github\/dependabot\.yml/)
})

test("agent CLI rejects the unsupported verify slug form with a nonzero exit", () => {
  const result = spawnSync(process.execPath, ["bin/replay.mjs", "verify", "example", "--pr", "1"], { encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /verify requires a pull request url/)
})

test("injected replay preserves Dependabot policy at its selected base and checks recorder health", async () => {
  for (const mode of [[], ["--base-branch", "review/control"], ["--sync-fork"]]) {
    const reads = []
    const exec = (command, args) => {
      assert.equal(command, "gh")
      reads.push(args)
      const kit = kitResponse(args)
      if (kit !== null) return kit
      if (args[0] === "repo") return JSON.stringify({ defaultBranchRef: { name: "main" } })
      if (args[0] === "pr") return "[]"
      if (args.includes("repos/garnet-labs/posthog/pulls?state=open&per_page=100")) return "[[]]"
      const path = args[1]
      if (path === "repos/garnet-labs/posthog/commits/main") return JSON.stringify({ sha: HEAD })
      if (path.includes("/git/trees/")) return '{"tree":[]}'
      if (path.endsWith("/pulls/1/files")) return '[{"filename":"package.json","status":"modified"}]'
      if (path.endsWith("/pulls/1")) return JSON.stringify({ title: "Refresh dependencies", base: { sha: PREVIOUS }, head: { sha: HEAD } })
      if (path.includes("/contents/.github/dependabot.yml")) {
        const repo = mode.length === 0 ? "garnet-labs/posthog" : "PostHog/posthog"
        const ref = mode.length === 0 ? HEAD : PREVIOUS
        assert.equal(path, `repos/${repo}/contents/.github/dependabot.yml?ref=${ref}`)
        return '{"type":"file"}'
      }
      if (path.includes("/contents/package.json")) return '{"sha":"same-blob"}'
      assert.fail(`unexpected command ${args.join(" ")}`)
    }
    if (mode[0] === "--base-branch") {
      await assert.rejects(livePr(["posthog", "--pr", "1", "--record", "inject", "--ecosystem", "npm", "--dry-run", ...mode], { exec, log: () => {}, save: () => assert.fail("dry run must not save") }), /commit 1 would be empty/)
      continue
    }
    const result = await livePr(["posthog", "--pr", "1", "--record", "inject", "--ecosystem", "npm", "--dry-run", ...mode], { exec, log: () => {}, save: () => assert.fail("dry run must not save") })
    assert.equal(result.executed, false)
    assert.equal(result.health.verdict, "none")
    assert.equal(reads.filter((args) => args[0] === "pr").length, 1)
    assert.ok(reads.some((args) => args.includes("repos/garnet-labs/posthog/pulls?state=open&per_page=100")))
    assert.ok(reads.some((args) => args[1]?.includes("/contents/.github/dependabot.yml")))
    assert.doesNotMatch(result.plan.body, /- \.github\/dependabot\.yml/)
  }
})

test("sensor coverage fails when any instrumented job's sensor did not start", async () => {
  const url = "https://github.com/garnet-labs/example/pull/1"
  const partial = await verifyExhibit(url, { fetchImpl: fetchExhibit(RUN, record(), ["Garnet Run Profile report: ok", START_FAILURE]) })
  assert.equal(partial.status, "FAIL")
  const coverage = partial.legs.find((entry) => entry.name === "sensor coverage")
  assert.equal(coverage.ok, false)
  assert.match(coverage.detail, /E2E 1: sensor did not start \(setup did not complete: Failed to create agent.*HTTP 500.*\); 1 of 2 jobs covered/)
  assert.equal(sensorCoverage({ runId: "123", jobs: [{ name: "E2E", log: null }] }).ok, false)
  assert.equal(sensorCoverage({ runId: "123", jobs: [] }).ok, false)
  assert.equal(sensorCoverage({ runId: "123", jobs: null }).ok, false)
  assert.equal(sensorCoverage({ runId: null, jobs: [] }).ok, false)
  assert.equal(sensorCoverage({ runId: "123", jobs: [{ name: "E2E", log: "ok" }] }).detail, "sensor started in 1 of 1 job")
})

test("check settled accepts path-gated skipped jobs in the recording run but not cancelled ones", () => {
  const pr = { head_sha: HEAD, base_sha: PREVIOUS, state: "open", body: "" }
  const comments = [{ user: "garnet-runtime-review[bot]", body: record() }]
  const job = (name, conclusion) => ({ name, status: "completed", conclusion, details_url: "https://github.com/garnet-labs/example/actions/runs/123/job/1" })
  const settled = (checks) => evaluateExhibit({ pr, comments, checks, permalinkStatus: 200 }).legs.find((entry) => entry.name === "check settled")
  assert.equal(settled([job("E2E", "success"), job("Deno Unit Tests", "skipped")]).ok, true)
  assert.equal(settled([job("E2E", "success"), job("Lint", "cancelled")]).ok, false)
})
