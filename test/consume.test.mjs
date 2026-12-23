import assert from "node:assert/strict"
import test from "node:test"
import { evaluateConsumption } from "../lib/consume.mjs"
import { reviewerKit } from "../lib/ground.mjs"

const HEAD = "cf28fa8f28c09ae6b57c8f96ac6b60e7ab6ff908"
const CREATED_AT = "2026-12-23T01:20:31Z"
const RECORD_AT = "2026-12-23T01:21:23Z"
const CHECK_AT = "2026-12-23T01:21:25Z"
const UPDATED_AT = "2026-12-23T01:31:55Z"
const RECEIPT = `Garnet evidence: head ${HEAD} · outcome first · workload changed 0/added 0/removed 0`
const PREVIEW = `Garnet evidence: head ${HEAD} · outcome first · workload changed…`
const MIRROR = " · unverified PR-body mirror"
const MCP = " · verified via Garnet MCP"
const RECORD = `<!-- garnet-runtime-review -->
<!-- garnet:commit ${HEAD} -->
<!-- garnet:summary {"commit":"${HEAD}","status":"finalized","capture_quality":"best-effort","outcome":"first","scope":null,"changed":0,"added":0,"removed":0} -->`

function walkthrough(receipt) {
  return `<!-- This is an auto-generated comment: summarize by coderabbit.ai -->

| Check | Explanation |
| --- | --- |
| ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg)&nbsp;Garnet Runtime Evidence Receipt | Garnet evidence receipt for PR \`#218\` (garnet-labs/pnpm, head ${HEAD}). ${PREVIEW} |

<details>
<summary><strong>Full details: Garnet Runtime Evidence Receipt</strong></summary>
<dl>
<dd>
<br>

**Explanation**

Garnet evidence receipt for PR \`#218\` (garnet-labs/pnpm, head ${HEAD}). ${receipt} Basis: - The Garnet Runtime Review tool reports a record bound to the current head (marker commit ${HEAD}), pending false, first snapshot, compared_with null, 1 job recorded, capture best-effort.

</dd>
</dl>
</details>`
}

function evaluate(body, { updatedAt = UPDATED_AT, dispatch = false, head = HEAD, record = RECORD } = {}) {
  const comments = [{
    user: { login: "garnet-runtime-review[bot]", type: "Bot" },
    performed_via_github_app: { id: 1249875 },
    body: record,
  }]
  if (dispatch) comments.push({
    user: { login: "github-actions[bot]" },
    created_at: "2026-12-23T01:27:49Z",
    body: `<!-- garnet:rereview-sent ${head} coderabbit -->\nCodeRabbit: ready for review`,
  })
  comments.push({
    id: 7974752390,
    user: { login: "coderabbitai[bot]", type: "Bot" },
    created_at: CREATED_AT,
    updated_at: updatedAt,
    body,
  })
  return evaluateConsumption({
    pr: { headRefOid: head },
    comments,
    reviews: [{ user: { login: "coderabbitai[bot]" }, commit_id: head, submitted_at: UPDATED_AT, body: "Review complete." }],
    checks: [{ name: "Garnet record ready", head_sha: head, app: { id: 1249875 },
      status: "completed", conclusion: "success", completed_at: CHECK_AT }],
    recordEdits: [{ editedAt: RECORD_AT, diff: record }],
  })
}

test("extracts the complete inline receipt from the edited CodeRabbit walkthrough", () => {
  for (const suffix of ["", MIRROR, MCP]) {
    const result = evaluate(walkthrough(RECEIPT + suffix))
    const [receipt] = result.receipts
    assert.equal(receipt.at, UPDATED_AT)
    assert.equal(receipt.tier, "utterance")
    assert.equal(receipt.headBound, true)
    assert.equal(receipt.excerpt, RECEIPT + suffix)
    assert.equal(receipt.unverifiedMirror === true, suffix === MIRROR)
    assert.equal(receipt.verifiedMcp === true, suffix === MCP)
    assert.equal(receipt.qualifies, suffix === "")
    assert.equal(result.consumed, suffix === "")
    assert.equal(result.findings.find((row) => row.kind === "CodeRabbit").detail, suffix === MCP
      ? "reported evidence verified via Garnet MCP" : suffix === MIRROR
        ? "reported an unverified PR-body mirror" : "cited the head-bound record after the check")
    assert.equal(result.strictGrounding.CodeRabbit, "no-run")
  }
})

test("does not count sticky reviewer receipts with stale heads, missing fields, or no newer edit", () => {
  for (const receipt of [
    RECEIPT.replace(HEAD, "a".repeat(40)),
    RECEIPT.replace(HEAD, HEAD.slice(0, 7)),
    PREVIEW,
    RECEIPT + "…",
    RECEIPT + " · verified PR-body mirror",
    RECEIPT + MCP + MIRROR,
    `${RECEIPT} Basis: ${RECEIPT}`,
  ]) {
    const result = evaluate(walkthrough(receipt))
    assert.equal(result.receipts[0].headBound, false)
    assert.equal(result.consumed, false)
  }
  for (const updatedAt of [null, CREATED_AT, "2026-12-23T01:20:30Z", "not-a-date"]) {
    const result = evaluate(walkthrough(RECEIPT), { updatedAt })
    assert.equal(result.receipts[0].at, CREATED_AT)
    assert.equal(result.receipts[0].headBound, false)
    assert.equal(result.consumed, false)
  }
})

test("strict grounding distinguishes App, MCP, and mirror receipts after a qualifying dispatch", () => {
  for (const [suffix, expected] of [["", "grounded"], [MCP, "verified-mcp"], [MIRROR, "unverified-mirror"]]) {
    const body = `| Garnet Runtime Evidence Receipt | ${PREVIEW} |\n\n**Explanation**\n\nReceipt for head ${HEAD}. ${RECEIPT} · scope none${suffix} Basis: first record.`
    const result = evaluate(body, { dispatch: true })
    assert.equal(result.strictGrounding.CodeRabbit, expected)
    assert.equal(result.consumed, suffix === "")
  }
})

test("ignores truncated scoped previews beside the complete CodeRabbit Explanation receipt", () => {
  const head = "32d412c9542d0a57b16bac2d218be3c0b5f1eeb9"
  for (const scope of ["previous-push", "pr-base", "base-ancestor"]) {
    const receipt = `Garnet evidence: head ${head} · outcome unchanged · workload changed 0/added 0/removed 0 · scope ${scope}`
    const opening = "Garnet evidence receipt for PR `#226` (garnet-labs/pnpm)."
    const record = RECORD.replaceAll(HEAD, head).replace('"outcome":"first"', '"outcome":"unchanged"')
      .replace('"scope":null', `"scope":"${scope}"`) + "\nRuntime record for PR #226."
    for (const ellipsis of ["…", "..."]) {
      const body = `<!-- This is an auto-generated comment: summarize by coderabbit.ai -->

| Check | Explanation |
| --- | --- |
| ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg)&nbsp;Garnet Runtime Evidence Receipt | ${opening} ${receipt} ${ellipsis} |

<details>
<summary><strong>Full details: Garnet Runtime Evidence Receipt</strong></summary>
<dl>
<dd>
<br>

**Explanation**

${opening} ${receipt} Verified App comment: https://github.com/garnet-labs/pnpm/pull/226#issuecomment-7978809750

</dd>
</dl>
</details>`
      const result = evaluate(body, { dispatch: true, head, record })
      assert.equal(result.consumed, true, `${scope} ${ellipsis}`)
      assert.equal(result.strictGrounding.CodeRabbit, "grounded", `${scope} ${ellipsis}`)
      assert.equal(result.receipts[0].excerpt, receipt)
    }
  }
})

test("vendored MCP receipts with or without scope are not scored as App-comment consumption", () => {
  const template = reviewerKit()[".coderabbit.yaml"].split("\n").map((line) => line.trim())
    .find((line) => line.startsWith("Garnet evidence: head ") && line.endsWith(MCP))
    .replace("<full PR head SHA>", HEAD).replace("<MCP outcome>", "first").replaceAll("<n>", "0")
  assert.equal(template, RECEIPT + " · scope <scope>" + MCP)
  const withoutScope = template.replace(" · scope <scope>", "")
  assert.equal(withoutScope, RECEIPT + MCP)
  for (const receipt of [withoutScope, template.replace("<scope>", "none")]) {
    const result = evaluate(`Explanation: ${receipt} Basis: first record.`, { dispatch: true })
    assert.equal(result.strictGrounding.CodeRabbit, "verified-mcp")
    assert.equal(result.consumed, false)
  }
  assert.equal(evaluate(`Explanation: ${RECEIPT} Basis: first record.`, { dispatch: true }).strictGrounding.CodeRabbit, "ungrounded")
  assert.equal(evaluate(`Explanation: ${RECEIPT} · scope previous-push${MCP}`, { dispatch: true }).strictGrounding.CodeRabbit, "ungrounded")
})
