import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { canonicalParagraph, ground, groundingAt, groundingInventory, instrumentedRepos, KIT_SOURCE, mergeReviewer, planGrounding, PREVIOUS_CANONICAL_PARAGRAPH, PREVIOUS_CANONICAL_PARAGRAPHS, PREVIOUS_FORK_TEST_FALLBACK, PREVIOUS_FORK_TEST_PARAGRAPH, PREVIOUS_MIRROR_FALLBACK_PARAGRAPH, PREVIOUS_MIRROR_KIT_PARAGRAPH, PREVIOUS_OPT_IN_PARAGRAPH, PREVIOUS_VENDOR_PARAGRAPH, requireGrounding, REVIEWER_SKILL_PATH, reviewerGrounded, reviewerKit } from "../lib/ground.mjs"
import { carryReviewerGuidance, executePlan, GARNET_ACTION_PIN, planPureReplay, planReplay, planSetup } from "../lib/replay-pr.mjs"
import { planPrepared } from "../lib/replay-prepared.mjs"
import { livePr } from "../lib/commands.mjs"
import { evaluateExhibit } from "../lib/verify.mjs"
import { kitResponse } from "./fixtures/grounding.mjs"

test("vendored reviewer files preserve pinned source bytes", () => {
  assert.equal(KIT_SOURCE.repository, "garnet-labs/garnet-runtime-review-mcp")
  assert.equal(KIT_SOURCE.sha, "7566642c4d6dac5aa9b4d7db9d707d56ce2ae7c2")
  for (const [file, metadata] of Object.entries(KIT_SOURCE.files)) {
    const body = readFileSync(new URL(`../live/templates/reviewers/${file}`, import.meta.url))
    assert.equal(createHash("sha256").update(body).digest("hex"), metadata.sha256, file)
    if (file !== "SKILL.md") {
      assert.equal(metadata.source, `examples/reviewers/fork-test/${file}`)
      assert.match(body.toString(), / · unverified PR-body mirror/)
    }
  }
})

const CODE_RABBIT_CHECK = reviewerKit()[".coderabbit.yaml"].slice(reviewerKit()[".coderabbit.yaml"].indexOf("  pre_merge_checks:"))
const C770501_CODE_RABBIT_CHECK = readFileSync(new URL("./fixtures/c770501-coderabbit-pre-merge-checks.yaml", import.meta.url), "utf8")
const F18CEB1_CODE_RABBIT_CHECK = readFileSync(new URL("./fixtures/f18ceb1-coderabbit-pre-merge-checks.yaml", import.meta.url), "utf8")
const CODE_RABBIT_RECEIPT = reviewerKit()[".coderabbit.yaml"].split("\n").find((line) => line.startsWith("        Use the PR-level "))
const CODE_RABBIT_PARAGRAPH = reviewerKit()[".coderabbit.yaml"].split("\n").find((line) => line.startsWith("        The Runtime Review comment")).trimStart()
const CODE_RABBIT_FALLBACK = reviewerKit()[".coderabbit.yaml"].split("\n").find((line) => line.startsWith("        Fork-test PR-body mirror fallback")).trimStart()
const WEAK_GUARD = 'Say "No new workload destination; new connection not tied to a workflow step" only when no job is first time recorded and that section has a `+` row.'
const FULL_GUARD = 'Say "No new workload destination; new connection not tied to a workflow step" only when the recorded workload `added` count is `0`, no recorded job has a new workload destination, no job is first time recorded, and that section has a `+` row.'
const FC17F12_CODE_RABBIT_CHECK = F18CEB1_CODE_RABBIT_CHECK.replace(
  "          For a usable record, surface new connections in `Not tied to a workflow step` in the Explanation alongside the receipt: quote each `+` row verbatim. Say \"No new workload destination; new connection not tied to a workflow step\" only when the recorded workload `added` count is `0`, no recorded job has a new workload destination, no job is first time recorded, and that section has a `+` row. Never call not-tied rows runner noise or background.",
  "          With only an MCP response, note separately from the receipt that per-job and not-tied rows are not included in the MCP summary. Do not say \"No new workload destination; new connection not tied to a workflow step\" or claim whether the `Not tied to a workflow step` section has any `+` rows. State per-job first-time or destination facts only if the actual response supplies them verbatim; never infer them from summary counts or missing items.\n          Only when you inspect the verified App comment body or the explicitly unverified eligible fork-test mirror, surface new connections in `Not tied to a workflow step` in the Explanation alongside the receipt: quote each `+` row verbatim. Say \"No new workload destination; new connection not tied to a workflow step\" only when the inspected content establishes all of the following: the recorded workload `added` count is `0`, no recorded job has a new workload destination, no job is first time recorded, and that section has a `+` row. Never call not-tied rows runner noise or background.",
)

function outgoingCodeRabbit(check = CODE_RABBIT_CHECK) {
  return reviewerKit()[".coderabbit.yaml"].replace(FULL_GUARD, () => WEAK_GUARD).replace(CODE_RABBIT_CHECK, () => check)
}

function setWorkloadGuard(path, body, from, to) {
  const literal = (guard) => path === "greptile.json" ? JSON.stringify(guard).slice(1, -1) : guard
  return body.replace(literal(from), () => literal(to))
}

function expectedCodeRabbitUpgrade(body, paragraph) {
  return body.replace(`        ${paragraph}`, () => `${CODE_RABBIT_RECEIPT}\n\n        ${CODE_RABBIT_PARAGRAPH}`) + CODE_RABBIT_CHECK
}

function previousMirrorKit(previousParagraph = PREVIOUS_MIRROR_KIT_PARAGRAPH, previousFallbackText = PREVIOUS_MIRROR_FALLBACK_PARAGRAPH) {
  const kit = reviewerKit()
  const fallback = kit["REVIEW.md"].split("\n").find((line) => line.startsWith("Fork-test PR-body mirror fallback (opt-in config only):"))
  return Object.fromEntries(Object.entries(kit).map(([path, body]) => {
    const [canonical, currentFallback, previousCanonical, previousFallback] = path === "greptile.json"
      ? [canonicalParagraph(), fallback, previousParagraph, previousFallbackText].map((text) => JSON.stringify(text).slice(1, -1))
      : path === ".coderabbit.yaml" ? [CODE_RABBIT_PARAGRAPH, CODE_RABBIT_FALLBACK, previousParagraph, previousFallbackText]
        : [canonicalParagraph(), fallback, previousParagraph, previousFallbackText]
    const previous = body.replace(canonical, () => previousCanonical).replace(currentFallback, () => previousFallback)
    return [path, path === ".coderabbit.yaml" ? previous.replace(CODE_RABBIT_CHECK, "").replace(`${CODE_RABBIT_RECEIPT}\n\n`, "") : previous]
  }))
}

test("grounding migrates exact, raw, and customized adapters from the outgoing pins", () => {
  const kit = reviewerKit()
  const { [REVIEWER_SKILL_PATH]: skill, ...adapters } = kit
  const paths = Object.keys(adapters)
  const recordedAdapterHashes = [
    "d5017593a49678340109d52618661aaed26eddb82961195e305b941069e7560f",
    "8e9e7bff01e126f8576c71adc5e8406363030448988fd2ba88a7a6a107539db0",
    "c9d4e5d98105b9a597eff66e203855286f585d06350cc2c7666c69168288fc18",
  ]
  const customize = {
    ".coderabbit.yaml": (body) => body.replace("  path_instructions:\n", '  path_instructions:\n    - path: "packages/**"\n      instructions: |\n        Retain workspace policy.\n')
      .replace("    usage: enabled\n", "    usage: enabled # local policy\n"),
    ".pr_agent.toml": (body) => `${body}\n[config]\nverbosity_level = 2\n`,
    "greptile.json": (body) => `${JSON.stringify({ ...JSON.parse(body), localPolicy: "keep" }, null, 2)}\n`,
    "REVIEW.md": (body) => `# Local policy\n\nKeep this rule.\n\n${body}`,
  }
  const customized = (files) => Object.fromEntries(paths.map((path) => [path, customize[path](files[path])]))

  for (const [pin, check, installedHash, rawHash] of [
    ["c770501", C770501_CODE_RABBIT_CHECK, "9f9733532cb14e99a21f9895ce95e6026b0c4257490f184a3ceac8ca0c70eb8f", "e56eb487a8a23c837c03781a04d8d3d281ec4ae58a3a3be5e17c56194b8471ed"],
    ["f18ceb1", F18CEB1_CODE_RABBIT_CHECK, "6dd20bd904509c4ba6f193b63ce16edc49d2c9edf397bca928188aeae41bdefb", "39639e7a32f90e3268f6a000fe275c7ed3977232d8e77be2605b0f9753314fd5"],
    ["fc17f12", FC17F12_CODE_RABBIT_CHECK, "8ab3f5f68a64fcb059c62e6d6e1127abb0aeeba7b7497d3a99d19d7ad14f56f1", "2b4153e1f1544ee4483639aaf636b2f5f26e8fead21e486fc5e4933f6944ebc3"],
  ]) {
    const exact = Object.fromEntries(paths.map((path) => [path, setWorkloadGuard(path, kit[path], FULL_GUARD, WEAK_GUARD)]))
    exact[".coderabbit.yaml"] = outgoingCodeRabbit(check)
    const raw = { ...exact, ".coderabbit.yaml": exact[".coderabbit.yaml"].replace(/^knowledge_base:\n  mcp:\n    usage: enabled\n\n/, "") }
    for (const [files, hash] of [[exact, installedHash], [raw, rawHash]]) {
      assert.deepEqual(paths.map((path) => createHash("sha256").update(files[path]).digest("hex")), [hash, ...recordedAdapterHashes], pin)
    }

    for (const [before, expected] of [[exact, adapters], [raw, adapters], [customized(exact), customized(adapters)]]) {
      const plan = planGrounding({ ...before, [REVIEWER_SKILL_PATH]: skill })
      assert.equal(plan.conflict, false, pin)
      assert.deepEqual(plan.rows.filter(({ path }) => paths.includes(path)).map(({ status }) => status), paths.map(() => "merge"), pin)
      assert.deepEqual(plan.files, expected, pin)
      assert.equal(planGrounding({ ...before, ...plan.files, [REVIEWER_SKILL_PATH]: skill }).grounded, true, pin)
      for (const [path, body] of Object.entries(plan.files)) {
        const guidance = path === "greptile.json" ? JSON.parse(body).customContext.other[0].content : body
        const pathGuidance = path === ".coderabbit.yaml" ? guidance.split("  pre_merge_checks:")[0] : guidance
        assert.equal(guidance.includes(WEAK_GUARD), false, path)
        assert.equal(pathGuidance.split(FULL_GUARD).length - 1, 1, path)
      }
    }
  }
})

test("grounding replaces the exact outgoing skill and removes the two-condition guard", () => {
  const kit = reviewerKit()
  const path = REVIEWER_SKILL_PATH
  const previous = kit[path].replace(FULL_GUARD, () => WEAK_GUARD)
  assert.equal(createHash("sha256").update(previous).digest("hex"), "17a5273385f20f8d5856d78d5959f19e64d15f7df45a21d384b0b876252dde01")
  const plan = planGrounding({ ...kit, [path]: previous })
  assert.deepEqual(plan.rows.find((row) => row.path === path), { path, status: "merge", content: kit[path] })
  assert.equal(plan.files[path].includes(WEAK_GUARD), false)
})

test("grounding replaces the customized outgoing skill guard in place and preserves policy", () => {
  const kit = reviewerKit()
  const path = REVIEWER_SKILL_PATH
  const local = (body) => body.replace("## ", "## Local policy\n\nKeep the workspace review rules.\n\n## ")
  const previous = local(kit[path]).replace(FULL_GUARD, () => WEAK_GUARD)
  const plan = planGrounding({ ...kit, [path]: previous })
  assert.deepEqual(plan.rows.find((row) => row.path === path), { path, status: "merge", content: local(kit[path]) })
  assert.equal(plan.files[path].includes(WEAK_GUARD), false)
  assert.equal(plan.files[path].includes(canonicalParagraph()), false)
  assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
})

test("grounding migrates raw, installed, and customized 12ac3cc CodeRabbit adapters", () => {
  const kit = reviewerKit()
  const path = ".coderabbit.yaml"
  const raw = readFileSync(new URL("./fixtures/12ac3cc-coderabbit.yaml", import.meta.url), "utf8")
  const previous = "knowledge_base:\n  mcp:\n    usage: enabled\n\n" + raw
  const local = (body) => body.replace("    usage: enabled\n", "    usage: enabled # repository policy\n")
    .replace("  path_instructions:\n", '  path_instructions:\n    - path: "packages/**"\n      instructions: |\n        Retain workspace policy.\n')
  assert.equal(createHash("sha256").update(raw).digest("hex"), "7898223187c49b26a193d6386a56bf29d2094f4e50a2776a4f91f57a31a9bc59")
  for (const [body, expected] of [[previous, kit[path]], [local(previous), local(kit[path])], [raw, kit[path]]]) {
    const plan = planGrounding({ ...kit, [path]: body })
    assert.equal(plan.conflict, false)
    assert.deepEqual(plan.rows.find((row) => row.path === path), { path, status: "merge", content: expected })
    assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
  }
})

test("grounding migrates ba0afaf CodeRabbit checks and retains local policy", () => {
  const kit = reviewerKit()
  const path = ".coderabbit.yaml"
  const previous = kit[path].replace(CODE_RABBIT_CHECK, () => FC17F12_CODE_RABBIT_CHECK)
  const raw = previous.replace(/^knowledge_base:\n  mcp:\n    usage: enabled\n\n/, "")
  const local = (body) => body.replace("    usage: enabled\n", "    usage: enabled # repository policy\n")
    .replace("  path_instructions:\n", '  path_instructions:\n    - path: "packages/**"\n      instructions: |\n        Retain workspace policy.\n')
  assert.equal(createHash("sha256").update(previous).digest("hex"), "6018bce52afc78cc35d79b3fd9b1d838fd5982eaaea93c4459998d9ca5cda9d9")
  assert.equal(createHash("sha256").update(raw).digest("hex"), "0e05aa43fcb0979c2ced8ebdeeeb1a9e6e4235123136ea931063551bac59b29b")
  for (const [body, expected] of [[previous, kit[path]], [raw, kit[path]], [local(previous), local(kit[path])]]) {
    const plan = planGrounding({ ...kit, [path]: body })
    assert.equal(plan.conflict, false)
    assert.deepEqual(plan.rows.find((row) => row.path === path), { path, status: "merge", content: expected })
    assert.doesNotMatch(plan.files[path], /get_runtime_review/)
    assert.match(plan.files[path], / · scope <scope> · verified via Garnet MCP/)
  }
})

test("grounding migrates the f18ceb1 CodeRabbit check to source-scoped row guidance", () => {
  const kit = reviewerKit()
  const path = ".coderabbit.yaml"
  const current = kit[path]
  const previous = outgoingCodeRabbit(F18CEB1_CODE_RABBIT_CHECK)
  assert.equal(createHash("sha256").update(previous).digest("hex"), "6dd20bd904509c4ba6f193b63ce16edc49d2c9edf397bca928188aeae41bdefb")
  assert.match(CODE_RABBIT_CHECK, /With only an MCP response, note separately from the receipt that per-job and not-tied rows are not included/)
  assert.match(CODE_RABBIT_CHECK, /Only when you inspect the verified App comment body or the explicitly unverified eligible fork-test mirror/)

  const local = (body) => body.replace("  path_instructions:\n", '  path_instructions:\n    - path: "packages/**"\n      instructions: |\n        Retain repository workspace policy.\n')
    .replace("    usage: enabled\n", "    usage: enabled # local policy\n")
  const raw = previous.slice(previous.indexOf("reviews:"))
  for (const [body, expected] of [[previous, current], [raw, current], [local(previous), local(current)]]) {
    assert.equal(reviewerGrounded(path, body), false)
    const plan = planGrounding({ ...kit, [path]: body })
    assert.equal(plan.conflict, false)
    assert.equal(plan.rows.find((row) => row.path === path).status, "merge")
    assert.deepEqual(plan.files, { [path]: expected })
    assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
  }
})

test("grounding migrates the c770501 CodeRabbit receipt to verified MCP guidance", () => {
  const kit = reviewerKit()
  const current = kit[".coderabbit.yaml"]
  const previous = outgoingCodeRabbit(C770501_CODE_RABBIT_CHECK)
  assert.equal(createHash("sha256").update(previous).digest("hex"), "9f9733532cb14e99a21f9895ce95e6026b0c4257490f184a3ceac8ca0c70eb8f")
  assert.match(CODE_RABBIT_CHECK, / · verified via Garnet MCP/)

  const local = (body) => body.replace("  path_instructions:\n", '  path_instructions:\n    - path: "packages/**"\n      instructions: |\n        Retain repository workspace policy.\n')
    .replace("    usage: enabled\n", "    usage: enabled # local policy\n")
  const raw = previous.slice(previous.indexOf("reviews:"))
  for (const [body, expected] of [[previous, current], [raw, current], [local(previous), local(current)]]) {
    assert.equal(reviewerGrounded(".coderabbit.yaml", body), false)
    const plan = planGrounding({ ...kit, ".coderabbit.yaml": body })
    assert.equal(plan.conflict, false)
    assert.equal(plan.rows.find((row) => row.path === ".coderabbit.yaml").status, "merge")
    assert.deepEqual(plan.files, { ".coderabbit.yaml": expected })
    assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
  }
})

test("grounding replaces the 0322c63 CodeRabbit check without changing local path instructions", () => {
  const kit = reviewerKit()
  const current = kit[".coderabbit.yaml"]
  const guard = 'Say "No new workload destination; new connection not tied to a workflow step" only when the recorded workload `added` count is `0`, no recorded job has a new workload destination, no job is first time recorded, and that section has a `+` row.'
  assert.ok(F18CEB1_CODE_RABBIT_CHECK.includes(guard))
  const previous = outgoingCodeRabbit(C770501_CODE_RABBIT_CHECK)
    .replace(guard, 'When no job is first time recorded and that section has a `+` row, say "No new workload destination; new connection not tied to a workflow step".')
  assert.equal(createHash("sha256").update(previous).digest("hex"), "371571d091362eb202ea87b0245a7030feb3f9bee0362fa98532dac3eb130521")

  const localPaths = '    - path: "packages/**"\n      instructions: |\n        Keep workspace policy.\n    - path: "sandbox/**"\n      instructions: |\n        Keep sandbox policy.\n'
  const local = (body) => body.replace("  path_instructions:\n", "  path_instructions:\n" + localPaths)
  const raw = previous.slice(previous.indexOf("reviews:"))
  for (const [body, expected] of [[previous, current], [raw, current], [local(previous), local(current)]]) {
    assert.equal(reviewerGrounded(".coderabbit.yaml", body), false)
    const plan = planGrounding({ ...kit, ".coderabbit.yaml": body })
    assert.equal(plan.conflict, false)
    assert.equal(plan.rows.find((row) => row.path === ".coderabbit.yaml").status, "merge")
    assert.deepEqual(plan.files, { ".coderabbit.yaml": expected })
    assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
  }
})

test("grounding replaces the a2d4d50 CodeRabbit check and removes duplicate receipt guidance from file instructions", () => {
  const kit = reviewerKit()
  const current = kit[".coderabbit.yaml"]
  const previous = current
    .replace(CODE_RABBIT_CHECK, () => C770501_CODE_RABBIT_CHECK)
    .replace(CODE_RABBIT_PARAGRAPH, () => canonicalParagraph().replace(FULL_GUARD, () => WEAK_GUARD))
    .replace(CODE_RABBIT_FALLBACK, () => kit["REVIEW.md"].split("\n").find((line) => line.startsWith("Fork-test PR-body mirror fallback (opt-in config only):")))
    .replace(/^ {10}For a usable record, surface new connections in .*\n/m, "")
  assert.equal(createHash("sha256").update(previous).digest("hex"), "c910eccda3e1b0e656764efde701c79f55d5631326d6ba7f212315301cb61b1f")
  const local = (body) => body.replace('    - path: "**"\n', '    - path: "packages/**"\n      instructions: |\n        Keep local workspace instructions.\n    - path: "**"\n')
  const olderPaths = previous.replace(previous.slice(previous.indexOf("  pre_merge_checks:")), CODE_RABBIT_CHECK)
  for (const body of [previous, local(previous), local(olderPaths)]) {
    assert.equal(reviewerGrounded(".coderabbit.yaml", body), false)
    const plan = planGrounding({ ...kit, ".coderabbit.yaml": body })
    assert.equal(plan.conflict, false)
    assert.equal(plan.grounded, false)
    assert.equal(plan.files[".coderabbit.yaml"], body === previous ? current : local(current))
    assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
  }
  assert.doesNotMatch(current.split("  pre_merge_checks:")[0], /Emit exactly one standalone receipt|use this receipt line instead/)
  assert.match(CODE_RABBIT_CHECK, /surface new connections in `Not tied to a workflow step`/)
})

test("grounding adds a missing CodeRabbit check even when current file instructions are present", () => {
  const kit = reviewerKit()
  const instructions = kit[".coderabbit.yaml"].replace(CODE_RABBIT_CHECK, "")
  for (const suffix of ["", "  pre_merge_checks: {}\n", "  pre_merge_checks:\n    custom_checks: []\n"]) {
    const body = instructions + suffix
    assert.equal(reviewerGrounded(".coderabbit.yaml", body), false)
    const plan = planGrounding({ ...kit, ".coderabbit.yaml": body })
    assert.equal(plan.grounded, false)
    assert.equal(plan.conflict, false)
    assert.equal(plan.files[".coderabbit.yaml"], kit[".coderabbit.yaml"])
  }
})

test("grounding upgrades exact and customized fde2598 adapters without replacing repository policy", () => {
  const kit = reviewerKit()
  const fallback = kit["REVIEW.md"].split("\n").find((line) => line.startsWith("Fork-test PR-body mirror fallback (opt-in config only):"))
  const previous = previousMirrorKit(PREVIOUS_OPT_IN_PARAGRAPH, fallback)
  const paths = [".coderabbit.yaml", ".pr_agent.toml", "greptile.json", "REVIEW.md"]
  assert.deepEqual(paths.map((path) => createHash("sha256").update(previous[path]).digest("hex")), [
    "3e3cf882db3ab0f995695ad7950d5545809592394eb0b588ccd5821fc867c97a",
    "0caa6bc5762efdee45d144754da1563dbb54ca9ba89b45169bd30effcdb26fb8",
    "7b6cf4a548df5857e2878833dda7efeed814759b780573d36a105698ae00d749",
    "54bf569941e7ac9548048290b92946bff90d47f3c5933e7bb4cab7a2268c6b4c",
  ])
  const updated = Object.fromEntries(paths.map((path) => [path, kit[path]]))
  const plan = planGrounding(previous)
  assert.equal(reviewerGrounded(".coderabbit.yaml", previous[".coderabbit.yaml"]), false)
  assert.equal(plan.conflict, false)
  assert.deepEqual(plan.files, updated)
  const sourceYaml = previous[".coderabbit.yaml"].replace(/^knowledge_base:\n  mcp:\n    usage: enabled\n\n/, "")
  assert.deepEqual(planGrounding({ ...previous, ".coderabbit.yaml": sourceYaml }).files, updated)

  const localPaths = '    - path: "packages/**"\n      instructions: |\n        Keep pnpm workspace policy.\n    - path: "sandbox/**"\n      instructions: |\n        Keep E2B sandbox policy.\n'
  const customize = {
    ".coderabbit.yaml": (body) => body.replace('    - path: "**"\n', localPaths + '    - path: "**"\n')
      .replace(/^ {8}Fork-test PR-body mirror fallback.*\n/m, "$&        # Tail of local policy\n") + "chat:\n  auto_reply: false\n",
    ".pr_agent.toml": (body) => `${body}\n[config]\nverbosity_level = 2\n`,
    "greptile.json": (body) => `${JSON.stringify({ ...JSON.parse(body), localPolicy: "keep" }, null, 2)}\n`,
    "REVIEW.md": (body) => `# Local policy\n\nKeep this rule.\n\n${body}`,
  }
  const local = Object.fromEntries(paths.map((path) => [path, customize[path](previous[path])]))
  const migrated = planGrounding({ ...previous, ...local })
  assert.equal(migrated.conflict, false)
  assert.deepEqual(migrated.files, Object.fromEntries(paths.map((path) => [path, customize[path](kit[path])])))
  assert.equal(planGrounding({ ...previous, ...migrated.files }).grounded, true)
  assert.match(migrated.files["REVIEW.md"], /When citing a verified App comment, cite the authenticated comment URL\./)
})

test("grounding adds the CodeRabbit receipt alongside local pre-merge checks", () => {
  const kit = reviewerKit()
  for (const indent of ["      ", "    "]) {
    const localChecks = `  pre_merge_checks:\n    title:\n      mode: warning\n    custom_checks:\n${indent}- name: Local policy\n${indent}  mode: error\n`
    const codeRabbit = previousMirrorKit()[".coderabbit.yaml"].replace("reviews:\n", `reviews:\n${localChecks}`)
    const plan = planGrounding({ ...kit, ".coderabbit.yaml": codeRabbit })
    assert.equal(plan.conflict, false)
    const receipt = CODE_RABBIT_CHECK.split("\n").slice(2).join("\n").replace(/^ {6}/gm, indent)
    assert.equal(plan.files[".coderabbit.yaml"], kit[".coderabbit.yaml"]
      .replace(CODE_RABBIT_CHECK, "")
      .replace("reviews:\n", `reviews:\n${localChecks}${receipt}`))
    assert.equal(planGrounding({ ...kit, ...plan.files }).grounded, true)
  }
})

test("grounding replaces the 0c78730 kit and preserves local additions in each adapter", () => {
  const kit = reviewerKit()
  const previous = previousMirrorKit(PREVIOUS_FORK_TEST_PARAGRAPH, PREVIOUS_FORK_TEST_FALLBACK)
  const updated = Object.fromEntries(Object.entries(kit).filter(([path, body]) => previous[path] !== body))
  assert.equal(reviewerGrounded(".coderabbit.yaml", previous[".coderabbit.yaml"]), false)
  assert.equal(Object.keys(updated).length, 4)
  assert.deepEqual(planGrounding(previous).files, updated)
  const rawCodeRabbit = previous[".coderabbit.yaml"].replace(/^knowledge_base:\n  mcp:\n    usage: enabled\n\n/, "")
  assert.deepEqual(planGrounding({ ...kit, ".coderabbit.yaml": rawCodeRabbit }).files, { ".coderabbit.yaml": kit[".coderabbit.yaml"] })
  for (const path of Object.keys(updated)) {
    const customize = (body) => path === "greptile.json"
      ? `${JSON.stringify({ ...JSON.parse(body), localPolicy: "keep" }, null, 2)}\n`
      : `${body}\n# Local policy\n`
    assert.equal(mergeReviewer(path, customize(previous[path])), customize(kit[path]), path)
  }
})

test("grounding upgrades the 90b5cb9 reviewer kit and preserves customized policy", () => {
  const kit = reviewerKit()
  const previous = previousMirrorKit()
  const plan = planGrounding(previous)
  assert.equal(reviewerGrounded(".coderabbit.yaml", previous[".coderabbit.yaml"]), false)
  assert.equal(plan.conflict, false)
  assert.deepEqual(plan.files, Object.fromEntries(Object.entries(kit).filter(([path, body]) => previous[path] !== body)))
  assert.equal(Object.keys(plan.files).length, 4)
  const rawCodeRabbit = previous[".coderabbit.yaml"].replace(/^knowledge_base:\n  mcp:\n    usage: enabled\n\n/, "")
  assert.deepEqual(planGrounding({ ...kit, ".coderabbit.yaml": rawCodeRabbit }).files, { ".coderabbit.yaml": kit[".coderabbit.yaml"] })

  const customize = (review) => `# Local policy\n\n${review}\nKeep this rule.\n`
  const upgraded = planGrounding({ ...previous, "REVIEW.md": customize(previous["REVIEW.md"]) })
  assert.equal(upgraded.conflict, false)
  assert.equal(upgraded.files["REVIEW.md"], customize(kit["REVIEW.md"]))
  assert.equal(mergeReviewer("REVIEW.md", `${previous["REVIEW.md"]}\n${PREVIOUS_MIRROR_FALLBACK_PARAGRAPH}`), null)
})

test("grounding replaces the 622f7a0 reviewer kit bytes without conflict", () => {
  const kit = reviewerKit()
  const previousMirror = previousMirrorKit()
  const fallback = "Hosted reviewer PR-body mirror fallback"
  const oldMirror = "If the PR body contains a mirrored Garnet record, use it only as supporting context: require its full head SHA, outcome, and comparison scope (including compared SHA when present) to match the validated App comment. Ignore a stale, incomplete, or conflicting mirror. If there is no mirror, use the validated App comment directly. The PR body alone cannot establish a record or supply names absent from the authenticated App comment."
  const oldGreptile = JSON.parse(previousMirror["greptile.json"])
  const entry = oldGreptile.customContext.other[0]
  entry.content = entry.content.slice(0, entry.content.indexOf(fallback)) + oldMirror
  const previous = {
    ".coderabbit.yaml": previousMirror[".coderabbit.yaml"].replace(new RegExp(`\n\n +${fallback}.*`), ""),
    ".pr_agent.toml": previousMirror[".pr_agent.toml"].replace(new RegExp(`\n\n${fallback}.*`), ""),
    "greptile.json": `${JSON.stringify(oldGreptile, null, 2)}\n`,
    "REVIEW.md": previousMirror["REVIEW.md"].replace(new RegExp(`## ${fallback}\n\n${fallback}.*`), () => `## Greptile\n\n${oldMirror}`),
  }
  assert.deepEqual(planGrounding({ ...kit, ...previous }).files, Object.fromEntries(Object.keys(previous).map((path) => [path, kit[path]])))
})

test("grounding upgrades the original 60d290c CodeRabbit and PR-Agent kit bytes", () => {
  const kit = reviewerKit()
  const paths = [".coderabbit.yaml", ".pr_agent.toml"]
  const previous = Object.fromEntries(paths.map((path) => [path, readFileSync(new URL(`./fixtures/60d290c-reviewer${path}`, import.meta.url), "utf8")]))
  const plan = planGrounding({ ...kit, ...previous })
  assert.equal(plan.conflict, false)
  assert.deepEqual(plan.files, Object.fromEntries(paths.map((path) => [path, kit[path]])))
})

test("grounding upgrades the previous CodeRabbit kit without disabling MCP", () => {
  const source = readFileSync(new URL("../live/templates/reviewers/.coderabbit.yaml", import.meta.url), "utf8")
  assert.equal(reviewerGrounded(".coderabbit.yaml", source), false)
  const kit = reviewerKit()
  const previous = kit[".coderabbit.yaml"].replace(CODE_RABBIT_PARAGRAPH, () => PREVIOUS_VENDOR_PARAGRAPH)
  const plan = planGrounding({ ...kit, ".coderabbit.yaml": previous })
  assert.equal(plan.conflict, false)
  assert.equal(plan.files[".coderabbit.yaml"], kit[".coderabbit.yaml"])
  assert.equal(reviewerGrounded(".coderabbit.yaml", plan.files[".coderabbit.yaml"]), true)
})

test("grounding plans missing, identical, custom files and legacy Greptile without overwrites", () => {
  const kit = reviewerKit()
  assert.equal(Object.keys(planGrounding({}).files).length, 5)
  assert.equal(planGrounding(kit).grounded, true)
  assert.deepEqual(planGrounding(kit).files, {})
  for (const path of Object.keys(kit)) {
    const state = planGrounding({ ...kit, [path]: "upstream policy" })
    const mergeable = path.endsWith(".md")
    assert.equal(state.conflict, !mergeable)
    assert.equal(state.grounded, false)
    assert.equal(state.rows.find((row) => row.path === path).status, mergeable ? "merge" : "conflict-manual")
    if (!mergeable) assert.equal(state.files[path], undefined)
  }
  const dir = planGrounding({ ...kit, ".greptile": null })
  assert.equal(dir.conflict, false)
  assert.match(dir.files[".greptile/rules.md"], /The Runtime Review comment is the record/)
  const rules = planGrounding({ ...kit, ".greptile": null, ".greptile/rules.md": "# Upstream rules\n" })
  assert.match(rules.files[".greptile/rules.md"], /^# Upstream rules\n[\s\S]*## Runtime Review/)
  assert.equal(planGrounding({ ...kit, ".greptile": null, ".greptile/rules.md": rules.files[".greptile/rules.md"] }).grounded, true)
  assert.equal(planGrounding({ ...kit, ".greptile": "file" }).conflict, true)
  assert.equal(planGrounding({}, {}).grounded, true)
})

test("grounding reads exact blobs, rejects non-forks and incomplete or failed API reads", () => {
  assert.equal(groundingAt("garnet-labs/posthog", null, { exec: (_cmd, args) => kitResponse(args) }).grounded, true)
  assert.throws(() => groundingAt("upstream/project"), /garnet-labs/)
  assert.throws(() => groundingAt("garnet-labs/posthog", null, { exec: (_cmd, args) => args[1].includes("/git/trees/") ? '{"truncated":true,"tree":[]}' : '{"default_branch":"main"}' }), /incomplete repository tree/)
  assert.throws(() => groundingAt("garnet-labs/posthog", null, { exec: () => { throw new Error("HTTP 403") } }), /HTTP 403/)
})

test("paragraph-grounded custom files retain their policy and CodeRabbit requires enabled MCP usage", () => {
  const kit = reviewerKit()
  const merged = Object.fromEntries(Object.keys(kit).map((path) => [path, path === "greptile.json" ? JSON.stringify({ ...JSON.parse(kit[path]), existingPolicy: true }) : `${kit[path]}\n${path.endsWith(".md") ? canonicalParagraph() : "# Existing policy"}\n`]))
  assert.equal(planGrounding(merged).grounded, true)
  assert.deepEqual(planGrounding(merged).files, {})
  const paragraph = canonicalParagraph()
  for (const path of Object.keys(kit).filter((path) => path !== ".coderabbit.yaml")) assert.equal(reviewerGrounded(path, `upstream policy\n${paragraph}`), true)
  assert.equal(reviewerGrounded(".coderabbit.yaml", paragraph), false)
  assert.equal(reviewerGrounded(".coderabbit.yaml", `knowledge_base:\n  mcp:\n    usage: enabled\nreviews:\n  instructions: ${paragraph}`), false)
  for (const block of ["knowledge_base:\n  mcp:\n    usage: disabled", "knowledge_base:\n  mcp:\n    other: true\n  sibling:\n    usage: enabled", "knowledge_base:\n  mcp:\n    usage: enabled\n  mcp:\n    usage: disabled"]) {
    assert.equal(reviewerGrounded(".coderabbit.yaml", `${block}\n# ${paragraph}`), false)
  }
  for (const duplicate of ["knowledge_base: disabled", '"knowledge_base": disabled', "  mcp: disabled", '  "mcp": disabled', '    "usage": disabled']) {
    const config = `knowledge_base:\n  mcp:\n    usage: enabled\n${duplicate}\n# ${paragraph}`
    assert.equal(reviewerGrounded(".coderabbit.yaml", config), false)
  }
})

test("merge plans append Markdown, preserve Greptile keys, and leave unparseable formats manual", () => {
  const kit = reviewerKit()
  for (const path of ["REVIEW.md", ".agents/skills/garnet-runtime-review/SKILL.md"]) {
    const current = "Existing policy  \n\n"
    const state = planGrounding({ ...kit, [path]: current })
    assert.equal(state.conflict, false)
    assert.equal(state.rows.find((row) => row.path === path).status, "merge")
    assert.ok(state.files[path].startsWith(current))
    assert.equal(planGrounding({ ...kit, ...state.files }).grounded, true)
  }
  const config = { instructions: "Keep local policy", customContext: { rules: ["existing"], other: [{ scope: ["src/**"], content: "Keep this" }] }, labels: ["upstream"] }
  const state = planGrounding({ ...kit, "greptile.json": JSON.stringify(config) })
  const result = JSON.parse(state.files["greptile.json"])
  assert.deepEqual(result.labels, config.labels)
  assert.equal(result.instructions, config.instructions)
  assert.deepEqual(result.customContext.rules, config.customContext.rules)
  assert.deepEqual(result.customContext.other[0], config.customContext.other[0])
  assert.equal(result.customContext.other[1].content, canonicalParagraph())
  assert.equal(planGrounding({ ...kit, ...state.files }).grounded, true)
  for (const [path, body] of [[".coderabbit.yaml", "reviews: {}"], [".pr_agent.toml", "[review_agent]"], ["greptile.json", "{"], ["greptile.json", "[]"], ["greptile.json", '{"customContext":{"other":false}}'], [".greptile", "file"]]) {
    assert.equal(mergeReviewer(path, body), null)
    assert.equal(planGrounding({ ...kit, [path]: body }).conflict, true)
  }
})

test("grounding updates only the exact prior reviewer paragraph in config files", () => {
  const kit = reviewerKit()
  const codeRabbit = `knowledge_base:
  mcp:
    usage: enabled
reviews:
  path_instructions:
    - path: "**"
      instructions: |
        ${PREVIOUS_CANONICAL_PARAGRAPH}
`
  const prAgent = `# Local policy
[review_agent]
override_effort = "standard"
issues_user_guidelines = """
${PREVIOUS_CANONICAL_PARAGRAPH}
"""
`
  for (const [path, body] of [[".coderabbit.yaml", codeRabbit], [".pr_agent.toml", prAgent]]) {
    const state = planGrounding({ ...kit, [path]: body })
    assert.equal(state.conflict, false, path)
    assert.equal(state.rows.find((row) => row.path === path).status, "merge", path)
    assert.equal(state.files[path], path === ".coderabbit.yaml"
      ? expectedCodeRabbitUpgrade(body, PREVIOUS_CANONICAL_PARAGRAPH) : body.replace(PREVIOUS_CANONICAL_PARAGRAPH, canonicalParagraph()), path)
    assert.equal(planGrounding({ ...kit, ...state.files }).grounded, true, path)
  }
  assert.equal(mergeReviewer(".coderabbit.yaml", codeRabbit.replace("usage: enabled", "usage: disabled")), null)
  assert.equal(mergeReviewer(".pr_agent.toml", `${prAgent}${PREVIOUS_CANONICAL_PARAGRAPH}`), null)
})

test("grounding replaces prior kit bytes and paragraphs without retaining legacy guidance", () => {
  const kit = reviewerKit()
  const oldReview = readFileSync(new URL("./fixtures/previous-reviewer-REVIEW.md", import.meta.url), "utf8")
  const exact = planGrounding({ ...kit, "REVIEW.md": oldReview })
  assert.equal(exact.rows.find((row) => row.path === "REVIEW.md").status, "merge")
  assert.equal(exact.files["REVIEW.md"], kit["REVIEW.md"])

  const markdown = `# Local policy\n\nKeep this rule.\n\n## Runtime Review\n\n${PREVIOUS_CANONICAL_PARAGRAPH}\n`
  const markdownBody = mergeReviewer("REVIEW.md", markdown)
  assert.match(markdownBody, /Keep this rule\./)
  assert.equal(markdownBody.match(/## Runtime Review/g).length, 1)
  assert.equal(markdownBody.includes(PREVIOUS_CANONICAL_PARAGRAPH), false)
  const mixed = planGrounding({ ...kit, "REVIEW.md": `${markdown}\n${canonicalParagraph()}` })
  assert.equal(mixed.rows.find((row) => row.path === "REVIEW.md").status, "merge")
  assert.equal(mixed.files["REVIEW.md"].includes(PREVIOUS_CANONICAL_PARAGRAPH), false)

  const greptile = {
    instructions: "Keep these instructions.",
    customContext: {
      rules: ["Keep this rule."],
      other: [{ scope: ["src/**"], content: PREVIOUS_CANONICAL_PARAGRAPH }],
    },
    labels: ["upstream"],
  }
  const greptileBody = JSON.parse(mergeReviewer("greptile.json", JSON.stringify(greptile)))
  assert.deepEqual(greptileBody.labels, greptile.labels)
  assert.equal(greptileBody.instructions, greptile.instructions)
  assert.deepEqual(greptileBody.customContext.rules, greptile.customContext.rules)
  assert.equal(greptileBody.customContext.other[0].content, canonicalParagraph())

  const codeRabbit = `knowledge_base:\n  mcp:\n    usage: enabled\nreviews:\n  path_instructions:\n    - path: "**"\n      instructions: |\n        ${PREVIOUS_CANONICAL_PARAGRAPH}\n`
  const prAgent = `[review_agent]\nissues_user_guidelines = """\n${PREVIOUS_CANONICAL_PARAGRAPH}\n"""\n`
  const markdownSkill = `# Local skill policy\n\n${PREVIOUS_CANONICAL_PARAGRAPH}\n`
  const rules = `# Local Greptile policy\n\n${PREVIOUS_CANONICAL_PARAGRAPH}\n`
  const all = planGrounding({
    ...kit,
    ".coderabbit.yaml": codeRabbit,
    ".pr_agent.toml": prAgent,
    "greptile.json": JSON.stringify(greptile),
    "REVIEW.md": markdown,
    ".agents/skills/garnet-runtime-review/SKILL.md": markdownSkill,
    ".greptile": null,
    ".greptile/rules.md": rules,
  })
  assert.equal(all.conflict, false)
  for (const [path, body] of Object.entries(all.files)) {
    const guidance = path === ".coderabbit.yaml" ? body.replace(CODE_RABBIT_CHECK, "") : body
    assert.doesNotMatch(guidance, /get_runtime_review|get_execution_profile|garnet-runtime-review-mcp\.vercel\.app/)
  }
  assert.equal(mergeReviewer("REVIEW.md", `${markdown}${PREVIOUS_CANONICAL_PARAGRAPH}`), null)
  assert.equal(mergeReviewer("greptile.json", JSON.stringify({ first: PREVIOUS_CANONICAL_PARAGRAPH, second: PREVIOUS_CANONICAL_PARAGRAPH })), null)
  const ambiguousRules = planGrounding({
    ...kit,
    ".greptile": null,
    ".greptile/rules.md": `${PREVIOUS_CANONICAL_PARAGRAPH}\n${PREVIOUS_CANONICAL_PARAGRAPH}`,
  })
  assert.equal(ambiguousRules.rows.find((row) => row.path === ".greptile/rules.md").status, "conflict-manual")
})

test("grounding upgrades the 4cb76c2 kit without duplicating local guidance", () => {
  const kit = reviewerKit()
  const paragraph = PREVIOUS_CANONICAL_PARAGRAPHS.at(-1)
  const exact = kit["REVIEW.md"].replace(canonicalParagraph(), () => paragraph)
  const local = `# Local policy\n\n${paragraph}\n`
  const state = planGrounding({ ...kit, "REVIEW.md": exact, ".pr_agent.toml": kit[".pr_agent.toml"].replace(canonicalParagraph(), () => paragraph) })
  assert.deepEqual(state.files, { "REVIEW.md": kit["REVIEW.md"], ".pr_agent.toml": kit[".pr_agent.toml"] })
  assert.equal(mergeReviewer("REVIEW.md", local), `# Local policy\n\n${canonicalParagraph()}\n`)
})

test("grounding upgrades the cbc0ebe kit: exact bytes are replaced and its paragraph is swapped in place", () => {
  const kit = reviewerKit()
  const paragraph = PREVIOUS_CANONICAL_PARAGRAPHS[1]
  assert.notEqual(paragraph, PREVIOUS_CANONICAL_PARAGRAPH)
  assert.notEqual(paragraph, canonicalParagraph())
  assert.match(canonicalParagraph(), /Don't wait for Garnet: if neither the App comment nor an eligible fork-test mirror is usable, review without runtime evidence and say the runtime record isn't available yet\. Never poll or sleep for it\./)
  assert.doesNotMatch(paragraph, /Don't wait for Garnet/)

  const oldReview = readFileSync(new URL("./fixtures/cbc0ebe-reviewer-REVIEW.md", import.meta.url), "utf8")
  assert.equal(oldReview.includes(paragraph), true)
  assert.equal(reviewerGrounded("REVIEW.md", oldReview), false)
  const exact = planGrounding({ ...kit, "REVIEW.md": oldReview })
  assert.equal(exact.rows.find((row) => row.path === "REVIEW.md").status, "merge")
  assert.equal(exact.files["REVIEW.md"], kit["REVIEW.md"])

  const markdown = `# Local policy\n\nKeep this rule.\n\n## Runtime Review\n\n${paragraph}\n`
  const codeRabbit = `knowledge_base:\n  mcp:\n    usage: enabled\nreviews:\n  path_instructions:\n    - path: "**"\n      instructions: |\n        ${paragraph}\n`
  const prAgent = `[review_agent]\nissues_user_guidelines = """\n${paragraph}\n"""\n`
  const greptile = { instructions: "Keep these instructions.", customContext: { other: [{ scope: ["src/**"], content: paragraph }] } }
  const state = planGrounding({
    ...kit,
    ".coderabbit.yaml": codeRabbit,
    ".pr_agent.toml": prAgent,
    "greptile.json": JSON.stringify(greptile),
    "REVIEW.md": markdown,
    ".agents/skills/garnet-runtime-review/SKILL.md": `# Local skill policy\n\n${paragraph}\n`,
    ".greptile": null,
    ".greptile/rules.md": `# Local Greptile policy\n\n${paragraph}\n`,
  })
  assert.equal(state.conflict, false)
  assert.equal(state.files[".coderabbit.yaml"], expectedCodeRabbitUpgrade(codeRabbit, paragraph))
  assert.equal(state.files[".pr_agent.toml"], prAgent.replace(paragraph, canonicalParagraph()))
  assert.equal(state.files["REVIEW.md"], markdown.replace(paragraph, canonicalParagraph()))
  assert.equal(JSON.parse(state.files["greptile.json"]).instructions, greptile.instructions)
  for (const [path, content] of Object.entries(state.files)) {
    const body = path === "greptile.json" ? JSON.parse(content).customContext.other[0].content : content
    assert.equal(body.includes(paragraph), false)
    assert.equal(body.split(path === ".coderabbit.yaml" ? CODE_RABBIT_PARAGRAPH : canonicalParagraph()).length - 1, 1)
  }
  assert.equal(planGrounding({ ...kit, ...state.files, ".greptile": null }).grounded, true)

  assert.equal(mergeReviewer("REVIEW.md", `${markdown}${PREVIOUS_CANONICAL_PARAGRAPH}`), null)
  assert.equal(mergeReviewer("greptile.json", JSON.stringify({ first: paragraph, second: PREVIOUS_CANONICAL_PARAGRAPH })), null)
})

test("shared URL/local admission refuses missing guidance, allows explicit override, and fails closed on API errors", () => {
  const missing = (_cmd, args) => args[1].includes("/git/trees/") ? '{"tree":[]}' : '{"default_branch":"main"}'
  assert.throws(() => requireGrounding("garnet-labs/example", { exec: missing, log: () => {} }), /--allow-ungrounded/)
  assert.equal(requireGrounding("garnet-labs/example", { exec: missing, log: () => {}, allowUngrounded: true }).grounded, false)
  assert.equal(requireGrounding("garnet-labs/example", { exec: (_cmd, args) => kitResponse(args), log: () => {} }).grounded, true)
  assert.throws(() => requireGrounding("garnet-labs/example", { exec: () => { throw new Error("HTTP 403") }, allowUngrounded: true }), /HTTP 403/)
})

test("grounding checks committed adapters without recent reviewer output", async () => {
  const kit = reviewerKit()
  const previous = PREVIOUS_CANONICAL_PARAGRAPHS.at(-1)
  const escaped = (text) => JSON.stringify(text).slice(1, -1)
  const stale = {
    ".coderabbit.yaml": kit[".coderabbit.yaml"].replace(CODE_RABBIT_PARAGRAPH, () => previous),
    ".pr_agent.toml": kit[".pr_agent.toml"].replace(canonicalParagraph(), () => previous),
    "greptile.json": kit["greptile.json"].replace(escaped(canonicalParagraph()), () => escaped(previous)),
  }
  const response = (files) => (_cmd, args) => {
    const endpoint = args[1]
    if (endpoint.includes("/pulls?")) return "[]"
    if (endpoint.includes("/git/trees/")) return JSON.stringify({
      tree: Object.entries(files).map(([path, body]) => ({ path, sha: path, type: body === null ? "tree" : "blob" })),
    })
    if (endpoint.includes("/git/blobs/")) return JSON.stringify({
      encoding: "base64", content: Buffer.from(files[endpoint.split("/git/blobs/")[1]]).toString("base64"),
    })
    return '{"default_branch":"main"}'
  }
  const log = () => {}
  const exec = response({ ...kit, ...stale })
  const [plan] = await ground(["posthog", "--dry-run"], { exec, log })
  assert.equal(plan.grounded, false)
  assert.equal(plan.conflict, false)
  assert.deepEqual(plan.files, Object.fromEntries(Object.keys(stale).map((path) => [path, kit[path]])))
  assert.throws(() => requireGrounding("garnet-labs/posthog", { exec, log }), { reason: "GROUNDING_REQUIRED" })

  const base = Object.fromEntries(Object.entries(kit).filter(([path]) => !Object.hasOwn(stale, path)))
  assert.equal(requireGrounding("garnet-labs/posthog", { exec: response(base), log }).grounded, true)
  const observed = groundingAt("garnet-labs/posthog", null, { exec: response(base), observedApps: new Set(["Greptile"]) })
  assert.deepEqual(observed.files, { "greptile.json": kit["greptile.json"] })
  const rules = groundingAt("garnet-labs/posthog", null, {
    exec: response({ ...base, ".greptile": null, ".greptile/rules.md": `# Local rules\n\n${PREVIOUS_CANONICAL_PARAGRAPHS.at(-1)}\n` }),
  })
  assert.deepEqual(rules.files, { ".greptile/rules.md": `# Local rules\n\n${canonicalParagraph()}\n` })
})

test("upstream-based plans carry approved guidance onto the base and two-commit replay", () => {
  const input = { slug: "example", fork: "garnet-labs/example", upstream: "upstream/example", defaultBranch: "main", upstreamPr: 1, upstreamTitle: "fix: update source", baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: "src/a.js", status: "modified", previous: null }], baseBranch: "review/base", recordWorkflows: [".github/workflows/ci.yml"], work: "/unused" }
  const grounding = { current: reviewerKit(), sha: "c".repeat(40) }
  const pure = carryReviewerGuidance(planPureReplay({ ...input, forkDefaultSha: grounding.sha, workflowBodies: { ".github/workflows/ci.yml": "on:\n  pull_request:\n" } }), grounding)
  const base = pure.steps.find((step) => step.kind === "ensure-base")
  assert.deepEqual(base.reviewerPaths, Object.keys(reviewerKit()))
  assert.equal(base.reviewerFrom, grounding.sha)
  assert.equal(pure.steps.filter((step) => step.cmd === "git" && step.args.includes("commit")).length, 1)
  const two = carryReviewerGuidance(planReplay({ ...input, firstPaths: ["src/a.js"], record: "inject", ecosystem: "npm" }), grounding)
  const twoBase = two.steps.find((step) => step.kind === "ensure-base")
  assert.deepEqual(twoBase.reviewerPaths, Object.keys(reviewerKit()))
  assert.equal(twoBase.reviewerFrom, grounding.sha)
  assert.ok(two.steps.indexOf(twoBase) < two.steps.findIndex((step) => step.id === "branch"))
  assert.ok(two.contextPaths.includes("REVIEW.md"))
  assert.ok(two.steps.findIndex((step) => step.id === "head-reviewers") > two.steps.findIndex((step) => step.id === "change-head"))
  assert.ok(two.steps.findIndex((step) => step.id === "head-reviewers") < two.steps.findIndex((step) => step.id === "change-commit"))
  assert.ok(pure.steps.some((step) => step.id === "reviewer-snapshot"))
  assert.deepEqual(two.steps.find((step) => step.id === "head-reviewers"), { id: "head-reviewers", kind: "carry-base-reviewers", reviewerFrom: grounding.sha, reviewerPaths: Object.keys(reviewerKit()) })
  const empty = carryReviewerGuidance(planReplay({ ...input, firstPaths: ["src/a.js"], record: "inject", ecosystem: "npm" }), { current: {}, sha: grounding.sha })
  assert.deepEqual(empty.reviewerPaths, [])
  assert.throws(() => carryReviewerGuidance({ ...pure, paths: ["REVIEW.md"] }, grounding), /preserve reviewer guidance/)
  assert.throws(() => carryReviewerGuidance({ ...pure, steps: [...pure.steps, { id: "change-remove", args: ["rm", "--", "REVIEW.md"] }] }, grounding), /preserve reviewer guidance/)
})

test("prepared baselines carry repository-approved guidance identically across the pair", () => {
  const workflow = ".github/workflows/ci.yml"
  const input = { slug: "example", upstream: "upstream/example", fork: "garnet-labs/example", defaultBranch: "main", work: "/unused", reviewerFiles: reviewerKit(), spec: { baseline: { [workflow]: `on: [pull_request]\njobs:\n  record:\n    steps:\n      - uses: garnet-org/action@${GARNET_ACTION_PIN}\n`, "package.json": "one" }, change: { "package.json": "two" }, workflow, transition: { name: "example", from: "1", to: "2" } } }
  const plan = planPrepared(input)
  for (const [path, content] of Object.entries(reviewerKit())) {
    assert.equal(plan.steps.find((step) => step.id === `first-file:${path}`).writeFileContent.content, content)
    assert.equal(plan.steps.find((step) => step.id === "prepared-states").baseline[path], content)
    assert.ok(!plan.paths.includes(path))
  }
  assert.throws(() => planPrepared({ ...input, spec: { ...input.spec, change: { "REVIEW.md": "remove policy" } } }), /preserve reviewer guidance/)
})

test("grounding traverses skill subtrees and treats blocked ancestors as conflicts", () => {
  const skill = ".agents/skills/garnet-runtime-review/SKILL.md"
  for (const mode of ["040000", "120000", "100644"]) {
    const exec = (_cmd, args) => {
      const path = args.at(-1)
      if (path.endsWith("/main")) return JSON.stringify({ sha: "root", tree: [{ path: ".agents", type: mode === "040000" ? "tree" : "blob", mode, sha: "agents" }] })
      if (path.endsWith("/agents")) return JSON.stringify({ tree: [{ path: "skills", type: "tree", sha: "skills" }] })
      if (path.endsWith("/skills")) return JSON.stringify({ tree: [{ path: "garnet-runtime-review", type: "tree", sha: "review" }] })
      if (path.endsWith("/review")) return JSON.stringify({ tree: [{ path: "SKILL.md", type: "blob", sha: "skill" }] })
      if (path.endsWith("/skill")) return JSON.stringify({ encoding: "base64", content: Buffer.from(reviewerKit()[skill]).toString("base64") })
      return '{"default_branch":"main"}'
    }
    const state = groundingAt("garnet-labs/posthog", null, { exec })
    assert.equal(state.rows.find((row) => row.path === skill).status, mode === "040000" ? "identical" : "conflict-manual")
  }
})

test("grounding recognizes only the exact tracked skill alias and plans writes to its physical path", () => {
  const logical = ".agents/skills/garnet-runtime-review/SKILL.md"
  const physical = "skills/garnet-runtime-review/SKILL.md"
  const body = reviewerKit()[logical]
  const otherKit = JSON.parse(kitResponse(["api", "repos/garnet-labs/posthog/git/trees/main"])).tree.filter((row) => row.path !== logical)
  const entry = (path, type, sha, mode) => ({ path, type, sha, mode })
  const tree = (path, sha) => entry(path, "tree", sha, "040000")
  for (const [target, layout, status] of [
    ["../skills", "regular", "identical"],
    ["../skills", "missing", "add"],
    ["../skills", "blocked", "conflict-manual"],
    ["../skills\n", "regular", "conflict-manual"],
    ["../other", "regular", "conflict-manual"],
  ]) {
    const blob = (content) => JSON.stringify({ encoding: "base64", content: Buffer.from(content).toString("base64") })
    const exec = (_cmd, args) => {
      const endpoint = args.at(-1)
      if (endpoint.endsWith("/git/blobs/alias")) return blob(target)
      if (endpoint.endsWith("/git/blobs/skill")) return blob(body)
      const trees = {
        main: [...otherKit, tree(".agents", "agents"), layout === "blocked" ? entry("skills", "blob", "blocked", "120000") : tree("skills", "skills")],
        agents: [entry("skills", "blob", "alias", "120000")],
        skills: [tree("garnet-runtime-review", "review")],
        review: layout === "missing" ? [] : [entry("SKILL.md", "blob", "skill", "100644")],
      }
      const name = endpoint.split("/").at(-1)
      return Object.hasOwn(trees, name) ? JSON.stringify({ sha: name, tree: trees[name] }) : kitResponse(args)
    }
    const state = groundingAt("garnet-labs/posthog", null, { exec })
    const path = target === "../skills" ? physical : logical
    assert.equal(state.skillPath, path)
    assert.equal(state.grounded, status === "identical")
    assert.equal(state.rows.find((row) => row.path === path).status, status)
    if (status === "identical") assert.equal(state.current[physical], body)
    if (status === "add") {
      const plan = planSetup({ slug: "posthog", upstream: "PostHog/posthog", fork: "garnet-labs/posthog", defaultBranch: "main",
        work: "/unused", mode: "inject", files: state.files, reviewerSnapshot: state.sha, reviewerSkillPath: state.skillPath, message: "ci: configure reviewer guidance", body: "Reviewer guidance." })
      assert.equal(state.files[physical], body)
      assert.equal(plan.steps.find((step) => step.id === "ground-skill-path").reviewerSkillAlias, true)
      assert.deepEqual(plan.steps.find((step) => step.id === `setup-add-${physical}`).args.slice(-4), ["add", "-f", "--", physical])
    }
  }
})

test("alternate base carries the skill without traversing links and reports the blocked destination prefix", async (t) => {
  const logical = ".agents/skills/garnet-runtime-review/SKILL.md"
  const physical = "skills/garnet-runtime-review/SKILL.md"
  const body = reviewerKit()[logical]
  for (const [target, blocked, rejection] of [
    ["../skills", false, null],
    ["../other", false, /symlinks or submodules: \.agents\/skills at /],
    ["../skills", true, /symlinks or submodules: skills at /],
  ]) {
    await t.test(`${target}${blocked ? " with blocked physical prefix" : ""}`, async () => {
      const work = mkdtempSync(join(tmpdir(), "reviewer-skill-alias-"))
      const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"]
      const git = (...args) => execFileSync("git", [...identity, "-C", work, ...args], { encoding: "utf8" }).trim()
      try {
        git("init", "-q", "-b", "source")
        mkdirSync(dirname(join(work, logical)), { recursive: true })
        writeFileSync(join(work, logical), body)
        git("add", "--", logical)
        git("commit", "-qm", "reviewer skill")
        const source = git("rev-parse", "HEAD")
        git("checkout", "-qb", "base")
        git("rm", "-q", "--", logical)
        mkdirSync(join(work, ".agents"), { recursive: true })
        symlinkSync(target, join(work, ".agents/skills"))
        if (blocked) symlinkSync("other", join(work, "skills"))
        git("add", "--", ".agents/skills", ...(blocked ? ["skills"] : []))
        git("commit", "-qm", "upstream layout")
        const base = git("rev-parse", "HEAD")
        git("checkout", "-q", "source")
        const fork = "garnet-labs/posthog"
        const plan = { work, fork, upstream: "PostHog/posthog", steps: [{
          id: "ensure-base", kind: "ensure-base", target: fork, baseBranch: "runtime-dependencies", baseSha: base,
          carry: [], reviewerPaths: [logical], reviewerFrom: source, message: "ci: configure reviewer guidance",
        }] }
        const pushes = []
        const exec = (cmd, args, options) => {
          if (args[2] === "fetch") return ""
          if (args[2] === "push") { pushes.push(args); return "" }
          return execFileSync(cmd, [...identity, ...args], { encoding: "utf8", ...options })
        }
        if (rejection !== null) {
          await assert.rejects(executePlan(plan, { exec, log: () => {} }), (error) => rejection.test(error.message) && error.message.includes(`destination ${base}`))
          assert.equal(pushes.length, 0)
        } else {
          await executePlan(plan, { exec, log: () => {} })
          assert.equal(readlinkSync(join(work, ".agents/skills")), "../skills")
          assert.equal(readFileSync(join(work, physical), "utf8"), body)
          assert.equal(git("diff", "--name-only", base, "HEAD"), physical)
          assert.equal(pushes.length, 1)
          writeFileSync(join(work, physical), "staged change")
          git("add", "-f", "--", physical)
          await executePlan({ ...plan, steps: [{ id: "head-reviewers", kind: "carry-base-reviewers", reviewerPaths: [logical], reviewerFrom: source }] }, { exec, log: () => {} })
          assert.equal(readFileSync(join(work, physical), "utf8"), body)
          assert.equal(git("diff", "--cached", "--name-only"), "")
        }
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    })
  }
})

test("fleet discovery includes instrumented non-forks, excludes archived repositories and ordinary workflows", () => {
  const exec = (_cmd, args) => {
    const path = args.at(-1)
    if (path.startsWith("orgs/")) return JSON.stringify([[{ full_name: "garnet-labs/new", default_branch: "main", archived: false }, { full_name: "garnet-labs/old", archived: true }, { full_name: "garnet-labs/plain", default_branch: "trunk" }]])
    if (path.includes("/git/trees/")) return JSON.stringify({ tree: [{ path: "ci.yml", type: "blob", sha: path.includes("/new/") ? "yes" : "no" }] })
    return JSON.stringify({ encoding: "base64", content: Buffer.from(path.endsWith("/yes") ? "on: [pull_request]\njobs:\n  record:\n    steps:\n      - uses: garnet-org/action@v2\n" : "on: push\nsteps:\n  - uses: actions/checkout@v4\n").toString("base64") })
  }
  assert.deepEqual(instrumentedRepos({ exec }), ["garnet-labs/new"])
})

test("fleet discovery skips empty repositories, but does not hide permission errors", () => {
  const exec = (_cmd, args) => {
    if (args.at(-1).startsWith("orgs/")) return '[[{"full_name":"garnet-labs/empty","default_branch":"main"}]]'
    throw new Error("gh: Git Repository is empty. (HTTP 409)")
  }
  assert.deepEqual(instrumentedRepos({ exec }), [])
  assert.throws(() => instrumentedRepos({ exec: (cmd, args) => args.at(-1).startsWith("orgs/") ? exec(cmd, args) : (() => { throw new Error("HTTP 403") })() }), /HTTP 403/)
})

test("inventory distinguishes private PR recorders, reusable callers, push-only and comment-only workflows", () => {
  const workflows = {
    direct: { "ci.yml": "on: pull_request\njobs:\n  record:\n    steps:\n      - uses: garnet-org/action@v2\n" },
    reusable: { "ci.yml": "on: [pull_request]\njobs:\n  record:\n    uses: ./.github/workflows/helper.yml\n", "helper.yml": "on: workflow_call\njobs:\n  record:\n    steps:\n      - uses: garnet-org/action@v2\n" },
    push: { "ci.yml": "on: push\njobs:\n  record:\n    steps:\n      - uses: garnet-org/action@v2\n" },
    comment: { "ci.yml": "on: pull_request\n# - uses: garnet-org/action@v2\n" },
  }
  const exec = (_cmd, args) => {
    const path = args.at(-1)
    if (path.startsWith("orgs/")) return JSON.stringify([Object.keys(workflows).map((name) => ({ full_name: `garnet-labs/${name}`, default_branch: "main", private: name === "direct", fork: name !== "direct" }))])
    const name = path.split("/")[2]
    if (path.includes("/git/trees/")) return JSON.stringify({ tree: Object.keys(workflows[name]).map((file) => ({ path: file, type: "blob", sha: file })) })
    return JSON.stringify({ encoding: "base64", content: Buffer.from(workflows[name][path.split("/").at(-1)]).toString("base64") })
  }
  const inventory = groundingInventory({ exec })
  assert.equal(inventory.length, 3)
  assert.equal(inventory.find((row) => row.repo.endsWith("/direct")).private, true)
  assert.deepEqual(inventory.find((row) => row.repo.endsWith("/push")).workflows, [])
  assert.deepEqual(instrumentedRepos({ exec }), ["garnet-labs/direct", "garnet-labs/reusable"])
})

test("ground dry-run is read-only and reports conflicts instead of writing partial kits", async () => {
  const lines = []
  const exec = (cmd, args) => {
    assert.equal(cmd, "gh")
    assert.equal(args[0], "api")
    if (args[1].includes("/pulls?")) return "[]"
    if (args[1].includes("/git/trees/")) return '{"tree":[{"path":".greptile","type":"tree"}],"sha":"tree"}'
    return '{"default_branch":"main"}'
  }
  const rows = await ground(["posthog", "--dry-run"], { exec, log: (line) => lines.push(line), save: () => assert.fail("dry-run wrote ledger") })
  assert.equal(rows[0].conflict, false)
  assert.match(lines.join("\n"), /2 \| 0 \| 0 \| 0 \| 0/)
  assert.match(lines.join("\n"), /Greptile: no recent fork PR output; skipping absent greptile\.json/)
  await assert.rejects(ground([], { log: () => {} }), /requires/)
  await assert.rejects(ground(["posthog", "--dry-run"], { exec: () => { throw new Error("HTTP 500") }, log: () => {} }), /HTTP 500/)
})

test("kit onboarding uses one commit, fork-only writes, and refuses unrelated root paths", () => {
  const input = { slug: "posthog", upstream: "PostHog/posthog", fork: "garnet-labs/posthog", defaultBranch: "main", work: "/unused", mode: "inject", files: reviewerKit(), message: "ci: configure reviewer guidance", body: "Adds repository reviewer instructions.", branch: "reviewer-guidance" }
  const plan = planSetup(input)
  assert.equal(plan.steps.filter((step) => step.cmd === "git" && step.args.includes("commit")).length, 1)
  assert.equal(plan.steps.filter((step) => step.cmd === "gh" && step.args.includes("create")).length, 1)
  for (const step of plan.steps.filter((step) => step.kind === "write-remote")) assert.equal(step.target, input.fork)
  assert.throws(() => planSetup({ ...input, files: { "package.json": "{}" } }), /refusing/)
})

test("setup stages exact ignored reviewer paths without force-adding other onboarding files", () => {
  const work = mkdtempSync(join(tmpdir(), "ground-ignored-"))
  try {
    execFileSync("git", ["init", "-q", work])
    writeFileSync(join(work, ".gitignore"), ".agents/\n.greptile/\n")
    const files = { ...reviewerKit(), ".greptile/rules.md": "Review policy", ".github/workflows/check.yml": "name: check" }
    const plan = planSetup({ slug: "example", upstream: "upstream/example", fork: "garnet-labs/example", defaultBranch: "main", work, mode: "inject", files, message: "ci: configure reviewer guidance", body: "Adds reviewer instructions." })
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true })
      writeFileSync(join(work, path), content)
    }
    writeFileSync(join(work, ".agents/private.txt"), "unrelated ignored file")
    for (const step of plan.steps.filter((step) => step.id.startsWith("setup-add-"))) {
      const path = step.args.at(-1)
      assert.deepEqual(step.args, ["-C", work, "add", ...(path === ".github/workflows/check.yml" ? [] : ["-f"]), "--", path])
      execFileSync(step.cmd, step.args)
    }
    const staged = execFileSync("git", ["-C", work, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim().split("\n")
    assert.deepEqual(staged.sort(), Object.keys(files).sort())
    execFileSync("git", ["-C", work, "rm", "--cached", "-r", "--", "."])
    const two = carryReviewerGuidance(planReplay({ slug: "example", upstream: "upstream/example", fork: "garnet-labs/example", defaultBranch: "main", work, upstreamPr: 1, baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: "src/a.js", status: "modified", previous: null }], record: "inject", ecosystem: "npm" }), { current: reviewerKit(), sha: "c".repeat(40) })
    for (const id of ["carry-reviewers-add", "head-reviewers-add"]) {
      const step = two.steps.find((step) => step.id === id)
      execFileSync(step.cmd, step.args)
      const kitStaged = execFileSync("git", ["-C", work, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim().split("\n")
      assert.deepEqual(kitStaged.sort(), Object.keys(reviewerKit()).sort())
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test("ground proposes one guarded onboarding PR and saves pending, not grounded", async () => {
  const plans = []
  const saved = []
  const exec = (_cmd, args) => args[1].includes("/pulls?") ? "[]" : args[1].includes("/git/trees/")
    ? '{"tree":[],"sha":"snapshot-tree"}'
    : '{"default_branch":"main","parent":{"full_name":"PostHog/posthog"}}'
  await ground(["posthog"], {
    exec, log: () => {}, save: (target) => saved.push(target),
    execute: async (plan) => { plans.push(plan); return { forkPr: 99 } },
  })
  assert.equal(plans.length, 1)
  assert.deepEqual(plans[0].files, ["REVIEW.md", ".agents/skills/garnet-runtime-review/SKILL.md"])
  assert.ok(plans[0].steps.find((step) => step.id === "ground-snapshot").args.includes("snapshot-tree"))
  assert.equal(saved[0].grounding.state, "pending")
  assert.equal(saved[0].grounding.pr, 99)
  await ground(["posthog"], {
    exec: (_cmd, args) => args[1].includes("/pulls?") ? "[]" : kitResponse(args), log: () => {},
    save: (target) => saved.push(target), execute: () => assert.fail("identical kit opened a PR"),
  })
  assert.equal(saved.at(-1).grounding.state, "grounded")
})

test("ground executes safe merges but refuses an entire mixed plan with a manual conflict", async () => {
  const exec = (_cmd, args) => args[1].includes("/pulls?") ? '[{"number":1}]'
    : args[1].endsWith("/pulls/1/reviews") ? '[{"user":{"login":"coderabbitai[bot]"}}]'
    : args[1].endsWith("/1/comments") ? "[]"
    : args.at(-1).endsWith("/git/blobs/3")
    ? JSON.stringify({ encoding: "base64", content: Buffer.from("Existing review policy").toString("base64") })
    : kitResponse(args)
  const plans = []
  await ground(["posthog"], { exec, log: () => {}, save: () => {}, execute: async (plan) => { plans.push(plan); return {} } })
  assert.equal(plans.length, 1)
  assert.deepEqual(plans[0].files, ["REVIEW.md"])
  assert.ok(plans[0].steps.find((step) => step.id === "setup-write-REVIEW.md").writeFileContent.content.startsWith("Existing review policy"))
  const mixed = (_cmd, args) => args.at(-1).endsWith("/git/blobs/0")
    ? JSON.stringify({ encoding: "base64", content: Buffer.from("reviews: {}").toString("base64") })
    : exec(_cmd, args)
  const rows = await ground(["posthog"], { exec: mixed, log: () => {}, save: () => {}, execute: () => assert.fail("manual conflict opened a PR") })
  assert.equal(rows[0].conflict, true)
})

test("ground vendors only adapters with observed fork PR output and does not add Bugbot", async () => {
  const exec = (_cmd, args) => {
    const path = args[1]
    if (path.includes("/pulls?")) return '[{"number":1}]'
    if (path.endsWith("/pulls/1/reviews")) return '[{"user":{"login":"cursor[bot]"}},{"user":{"login":"greptile-apps[bot]"}}]'
    if (path.endsWith("/1/comments")) return "[]"
    if (path.includes("/git/trees/")) return '{"tree":[],"sha":"snapshot-tree"}'
    if (path === "repos/garnet-labs/posthog") return '{"default_branch":"main"}'
    assert.fail(path)
  }
  const [row] = await ground(["posthog", "--dry-run"], { exec, log: () => {} })
  assert.deepEqual(Object.keys(row.files), ["greptile.json", "REVIEW.md", ".agents/skills/garnet-runtime-review/SKILL.md"])
})

test("live refuses ungrounded default branches before any write, with explicit override hint", async () => {
  const lines = []
  const exec = (cmd, args) => {
    assert.equal(cmd, "gh")
    if (args[0] === "repo") return '{"defaultBranchRef":{"name":"main"}}'
    if (args[1] === "repos/garnet-labs/posthog/commits/main") return JSON.stringify({ sha: "c".repeat(40) })
    if (args[1].includes("/git/trees/")) return '{"tree":[]}'
    if (args[1] === "repos/garnet-labs/posthog") return '{"default_branch":"main"}'
    assert.fail(args.join(" "))
  }
  await assert.rejects(livePr(["posthog", "--pr", "501", "--dry-run"], { exec, log: (line) => lines.push(line) }), /replay ground posthog.*--allow-ungrounded/)
  assert.match(lines.join("\n"), /reviewer grounding: missing or conflicting/)
})

test("verification fails when default branch reviewer grounding is missing", () => {
  const result = evaluateExhibit({ pr: { head_sha: "a".repeat(40), base_sha: "b".repeat(40), state: "open", body: "", labels: [] }, comments: [], checks: [], permalinkStatus: null, grounding: { name: "reviewer grounding", ok: false, detail: "kit missing" } })
  assert.equal(result.status, "FAIL")
  assert.ok(result.reasons.includes("reviewer grounding: kit missing"))
})
