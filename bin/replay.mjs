#!/usr/bin/env node

import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildExecutionDiff, executionDiffFromProfiles, renderExecutionDiffText } from "../lib/execution-diff.mjs"
import { declaredStepName } from "../lib/profile-diff.mjs"
import { getExecProfile } from "../lib/exec-profile.mjs"
import { assessLiveReplaySupport, detectPackageManager } from "../lib/gate.mjs"
import { knownEvidence } from "../lib/known-evidence.mjs"
import { listTargets } from "../lib/ledger.mjs"
import { createReplayBranch, pickDependencyFromHistory, planReplay } from "../live/replay-branch.mjs"
import { validate } from "../lib/validate.mjs"
import { profileAttributionForComment, verifyExitCode } from "../lib/verify.mjs"
import { decideExitCode } from "../lib/decide.mjs"
import { latestRuntimeReviewComment, prComments, prHeadSha, run } from "../lib/gh.mjs"
import { parsePrUrl } from "../lib/receipt.mjs"
import { compareProfileTrees, renderProfileTrees } from "../lib/profile-reader.mjs"
import { serveWorkspace } from "../lib/workspace-server.mjs"
import * as ladder from "../lib/commands.mjs"
import { ground, requireGrounding } from "../lib/ground.mjs"
import { fleet, fleetExitCode } from "../lib/fleet.mjs"
import { renderTriage, triageSnapshot } from "../lib/triage.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function option(args, name, fallback) {
  const index = args.indexOf(name)
  return index === -1 || args[index + 1] === undefined ? fallback : args[index + 1]
}

function multiOption(args, name) {
  const values = []
  args.forEach((arg, index) => {
    if (arg === name && args[index + 1] !== undefined) values.push(args[index + 1])
  })
  return values
}

function csvList(value) {
  return typeof value === "string" && value !== "" ? value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "") : null
}

function replayPath(out, pr) {
  return join(out, "github", pr.owner, pr.repo, `${pr.number}.json`)
}

async function writeDiff(out, pr, diff) {
  const path = replayPath(out, pr)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(diff, null, 2)}\n`)
  return path
}

async function known(args) {
  const url = args[0]
  if (typeof url !== "string") throw new Error("known requires a pull request URL")
  const token = option(args, "--token", process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN)
  const out = resolve(option(args, "--out", join(ROOT, "public", "replays")))
  const result = await knownEvidence(url, { token })
  if (result.status !== "ok") {
    throw new Error(`${result.status}: ${result.reason}`)
  }
  const parsed = new URL(url)
  const path = await writeDiff(out, {
    owner: parsed.pathname.split("/")[1],
    repo: parsed.pathname.split("/")[2],
    number: Number(parsed.pathname.split("/")[4]),
  }, result.diff)
  console.log(`wrote ${path}`)
  console.log(renderExecutionDiffText(result.diff))
}

async function seed(args) {
  const corpusPath = args[0]
  if (typeof corpusPath !== "string") throw new Error("seed-from-corpus requires a corpus path")
  const out = resolve(option(args, "--out", join(ROOT, "public", "replays")))
  const corpus = JSON.parse(await readFile(resolve(corpusPath), "utf8"))
  let count = 0
  for (const pr of corpus.prs ?? []) {
    const diff = buildExecutionDiff(pr)
    if (diff === null) continue
    const owner = new URL(pr.url).pathname.split("/")[1]
    const repo = new URL(pr.url).pathname.split("/")[2]
    await writeDiff(out, { owner, repo, number: pr.pr_number }, diff)
    count += 1
  }
  console.log(`wrote ${count} replay files to ${out}`)
}

async function seedConstructed(args) {
  const seedsPath = args[0]
  if (typeof seedsPath !== "string") throw new Error("seed-constructed requires a seeds path")
  const out = resolve(option(args, "--out", join(ROOT, "public", "replays")))
  const seeds = JSON.parse(await readFile(resolve(seedsPath), "utf8"))
  const schema = JSON.parse(await readFile(join(ROOT, "schema", "execution-diff.schema.json"), "utf8"))
  let count = 0
  for (const seed of seeds.filter((entry) => entry.label === "constructed")) {
    if (typeof seed.profile_fixture !== "string" || typeof seed.profile_id !== "string"
      || typeof seed.run_id === "undefined" || typeof seed.title !== "string" || typeof seed.note !== "string") {
      throw new Error(`constructed seed ${seed.id} is missing profile metadata`)
    }
    const profile = JSON.parse(await readFile(resolve(ROOT, seed.profile_fixture), "utf8"))
    const parsedUrl = new URL(seed.pr_url)
    const baseline = seed.base_fixture === null || seed.base_fixture === undefined
      ? null
      : JSON.parse(await readFile(resolve(ROOT, seed.base_fixture), "utf8"))
    const raw = profile.profiles?.[0]
    if (!raw?.run) throw new Error(`constructed profile ${seed.profile_fixture} is missing run metadata`)
    if (raw.run.profile_id !== seed.profile_id || String(raw.run.run_id) !== String(seed.run_id)) {
      throw new Error(`constructed seed ${seed.id} does not match its profile fixture`)
    }
    const baseRaw = baseline?.profiles?.[0]?.run
    if (baseline !== null && (!baseRaw
      || baseRaw.profile_id !== seed.base_profile_id
      || String(baseRaw.run_id) !== String(seed.base_run_id))) {
      throw new Error(`constructed seed ${seed.id} does not match its base fixture`)
    }
    const comparisonScope = baseline === null ? "unavailable" : "constructed-pair"
    const diff = executionDiffFromProfiles({
      baseline,
      update: profile,
      meta: {
        label: "constructed",
        repository: seed.source,
        repoUrl: `https://github.com/${seed.source}`,
        prNumber: Number(parsedUrl.pathname.split("/").at(-1)),
        prUrl: seed.pr_url,
        title: seed.title,
        note: seed.note,
        headSha: raw.run.commit_sha,
        runId: raw.run.run_id,
        headReceiptUrl: seed.head_receipt_url ?? seed.receipt_url ?? null,
        comparisonScope,
        ...(baseline === null ? {} : {
          baselineSha: baseline.profiles?.[0]?.run?.commit_sha ?? null,
          baseReceiptUrl: seed.base_receipt_url ?? null,
        }),
      },
    })
    const errors = validate(schema, diff)
    if (errors.length > 0) throw new Error(`constructed seed ${seed.id} is invalid: ${errors.join(", ")}`)
    await writeDiff(out, {
      owner: parsedUrl.pathname.split("/")[1],
      repo: parsedUrl.pathname.split("/")[2],
      number: Number(parsedUrl.pathname.split("/").at(-1)),
    }, diff)
    count += 1
  }
  console.log(`wrote ${count} constructed replay files to ${out}`)
}

function profileIdFromReceipt(value) {
  if (typeof value !== "string" || value === "") return null
  try {
    return new URL(value).searchParams.get("profile")
  } catch {
    return null
  }
}

async function pair(args) {
  const basePath = option(args, "--base", null)
  const headPath = option(args, "--head", null)
  const repository = option(args, "--repo", null)
  const prNumber = Number(option(args, "--pr", ""))
  const baseSha = option(args, "--base-sha", null)
  const headSha = option(args, "--head-sha", null)
  const baseReceiptUrl = option(args, "--base-receipt", null)
  const headReceiptUrl = option(args, "--head-receipt", null)
  const baseRunId = option(args, "--base-run", null)
  const headRunId = option(args, "--head-run", null)
  const dependency = option(args, "--dependency", null)
  const from = option(args, "--from", null)
  const to = option(args, "--to", null)
  const comparisonScope = option(args, "--scope", "immediate-parent-to-head")
  const note = option(args, "--note", null)
  const stepNames = csvList(option(args, "--steps", null))
  const steps = stepNames === null ? null
    : [...new Set(stepNames.map((name) => declaredStepName(name)).filter((name) => name !== null))]
  const claims = multiOption(args, "--claim")
  const intentPath = option(args, "--intent", null)
  if (intentPath !== null) {
    const parsed = JSON.parse(await readFile(resolve(intentPath), "utf8"))
    const list = Array.isArray(parsed) ? parsed : parsed?.claims
    if (!Array.isArray(list)) throw new Error("--intent file must be a claim array or an object with a claims array")
    claims.push(...list)
  }
  const baseExecutedSha = option(args, "--base-executed-sha", null)
  const headExecutedSha = option(args, "--head-executed-sha", null)
  if ([basePath, headPath, repository, baseSha, headSha, baseReceiptUrl, headReceiptUrl, baseRunId, headRunId, dependency, from, to, note]
    .some((value) => value === null)) {
    throw new Error("pair requires base/head profiles, repository, commit/run/receipt metadata, dependency transition, and --note")
  }
  if (!Number.isInteger(prNumber) || prNumber < 1) throw new Error("pair requires a positive --pr number")
  const parts = repository.split("/")
  if (parts.length !== 2 || parts.some((part) => part === "")) throw new Error("pair requires --repo owner/name")
  const base = JSON.parse(await readFile(resolve(basePath), "utf8"))
  const head = JSON.parse(await readFile(resolve(headPath), "utf8"))
  const diff = executionDiffFromProfiles({
    baseline: base,
    update: head,
    meta: {
      label: "real",
      repository,
      repoUrl: `https://github.com/${repository}`,
      prNumber,
      prUrl: `https://github.com/${repository}/pull/${prNumber}`,
      title: `Dependency replay: ${dependency}`,
      note,
      dependency,
      from,
      to,
      baselineSha: baseSha,
      headSha,
      baseRunId,
      headRunId,
      baseProfileId: profileIdFromReceipt(baseReceiptUrl),
      headProfileId: profileIdFromReceipt(headReceiptUrl),
      baseReceiptUrl,
      headReceiptUrl,
      prCommentUrl: `https://github.com/${repository}/pull/${prNumber}`,
      comparisonScope,
      ...(steps === null ? {} : { steps }),
      ...(claims.length === 0 ? {} : { claims }),
      attestedShas: {
        ...(baseExecutedSha === null ? {} : { baseline: baseExecutedSha }),
        ...(headExecutedSha === null ? {} : { update: headExecutedSha }),
      },
    },
  })
  const schema = JSON.parse(await readFile(join(ROOT, "schema", "execution-diff.schema.json"), "utf8"))
  const errors = validate(schema, diff)
  if (errors.length > 0) throw new Error(`pair output is invalid: ${errors.join(", ")}`)
  const out = resolve(option(args, "--out", join(ROOT, "public", "replays")))
  const path = await writeDiff(out, { owner: parts[0], repo: parts[1], number: prNumber }, diff)
  console.log(`wrote ${path}`)
  console.log(renderExecutionDiffText(diff))
}

function repoParts(value) {
  try {
    const url = new URL(value.replace(/^git@github\.com:/, "https://github.com/"))
    const parts = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean)
    if (url.hostname !== "github.com" || parts.length !== 2) return null
    return { owner: parts[0], repo: parts[1], url: `https://github.com/${parts[0]}/${parts[1]}.git` }
  } catch {
    return null
  }
}

async function githubJson(path, token) {
  if (typeof token !== "string" || token === "") throw new Error("GITHUB_TOKEN is required for a GitHub repository URL")
  const response = await fetch(`https://api.github.com${path}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}` },
  })
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${path}`)
  return response.json()
}

async function repositoryContext(repoUrl, token, repoDir, packageDir = ".") {
  if (repoUrl !== null) {
    const meta = await githubJson(`/repos/${repoUrl.owner}/${repoUrl.repo}`, token)
    const contents = await githubJson(`/repos/${repoUrl.owner}/${repoUrl.repo}/contents`, token)
    const files = Array.isArray(contents) ? contents.map((entry) => ({ filename: entry.name })) : []
    if (packageDir !== ".") {
      const path = packageDir.split("/").map(encodeURIComponent).join("/")
      try {
        await githubJson(`/repos/${repoUrl.owner}/${repoUrl.repo}/contents/${path}/package.json`, token)
        files.push({ filename: `${packageDir}/package.json` })
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("GitHub API 404")) throw error
      }
    }
    return { meta, files, cloneUrl: repoUrl.url, repository: `${repoUrl.owner}/${repoUrl.repo}` }
  }
  const remote = (() => {
    try {
      return gitOutput(repoDir, ["remote", "get-url", "origin"])
    } catch {
      return null
    }
  })()
  const parsed = remote === null ? null : repoParts(remote.replace(/\.git$/, ""))
  const files = await localRootFiles(repoDir, packageDir)
  return {
    meta: parsed === null ? {} : { private: false },
    files,
    cloneUrl: null,
    repository: parsed === null ? "" : `${parsed.owner}/${parsed.repo}`,
  }
}

function gitOutput(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }).trim()
}

async function localRootFiles(repoDir, packageDir = ".") {
  const entries = await readdir(repoDir, { withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile()).map((entry) => ({ filename: entry.name }))
  if (packageDir !== ".") {
    try {
      const packagePath = join(repoDir, packageDir, "package.json")
      const packageStat = await stat(packagePath)
      if (packageStat.isFile()) files.push({ filename: `${packageDir}/package.json` })
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
  }
  return files
}

async function cloneForReplay(source, cacheRoot) {
  await mkdir(cacheRoot, { recursive: true })
  const target = join(cacheRoot, `checkout-${Date.now().toString(36)}`)
  const cloneSource = source.cloneUrl ?? source.repoDir
  execFileSync("git", ["clone", cloneSource, target], { stdio: "pipe" })
  return target
}

async function live(args) {
  const target = args[0]
  if (typeof target !== "string") throw new Error("live requires <slug> --pr N, or a repository URL/path with --dependency/--from/--to")
  if (args.includes("--pr") || args.includes("--prepared") || (listTargets().includes(target) && !existsSync(target))) return ladder.livePr(args)
  const token = option(args, "--token", process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN)
  const packageDir = option(args, "--dir", ".")
  const repoUrl = repoParts(target)
  const localPath = repoUrl === null ? resolve(target) : null
  const context = await repositoryContext(repoUrl, token, localPath, packageDir)
  const grounding = requireGrounding(context.repository, { allowUngrounded: args.includes("--allow-ungrounded") })
  const reviewerFiles = grounding.grounded ? grounding.current : {}
  let repoDir = localPath
  if (repoUrl !== null || localPath !== null) {
    repoDir = await cloneForReplay(repoUrl === null ? { repoDir: localPath } : { cloneUrl: repoUrl.url }, join(process.env.HOME ?? ROOT, ".cache", "garnet-replay"))
  }
  const preliminaryGate = assessLiveReplaySupport({
    repoMeta: context.meta,
    prMeta: { user: { login: "dependabot[bot]" } },
    files: context.files,
  })
  if (!preliminaryGate.supported) {
    console.log(`Live replay is not supported: ${preliminaryGate.reasons.filter((reason) => reason !== "Linux is required").join("; ")}`)
    return
  }
  const explicitDependency = option(args, "--dependency", null)
  const explicitFrom = option(args, "--from", null)
  const explicitTo = option(args, "--to", null)
  let dependency = explicitDependency
  let from = explicitFrom
  let to = explicitTo
  if (args.includes("--pick-from-history")) {
    const picked = pickDependencyFromHistory(repoDir, packageDir)
    if (picked === null) {
      console.log("Live replay is not supported: no dependency version transition found in package.json history")
      return
    }
    dependency = picked.dependency
    from = picked.from
    to = picked.to
  }
  if (dependency === null || from === null || to === null) {
    throw new Error("live requires --dependency name --from x --to y or --pick-from-history")
  }
  const gate = assessLiveReplaySupport({
    repoMeta: context.meta,
    prMeta: { title: `Update ${dependency} from ${from} to ${to}`, user: { login: "dependabot[bot]" } },
    files: context.files,
  })
  if (!gate.supported) {
    console.log(`Live replay is not supported: ${gate.reasons.filter((reason) => reason !== "Linux is required").join("; ")}`)
    return
  }
  const packageManager = detectPackageManager(context.files)
  const plan = planReplay({ repoDir, packageDir, dependency, from, to, packageManager, reviewerFiles })
  if (args.includes("--dry-run")) {
    console.log(`Live replay plan: ${dependency} ${from} to ${to} using ${packageManager}`)
    console.log(`package dir: ${plan.packageDir}`)
    console.log(`branch: ${plan.branch}`)
    console.log(`checkout: ${repoDir}`)
    return
  }
  const result = createReplayBranch({ repoDir, packageDir, dependency, from, to, packageManager, reviewerFiles })
  console.log(`created replay branch ${result.branch}`)
  console.log(result.ghCommand)
}

const USAGE = `usage: replay <command> [options]

start here (read-only; no fork, no ledger)
  upstream <owner/repo> --pr <N> [--slug s] [--limit 20]            read-only: profiles the upstream's own CI already recorded for one pull request

ladder (one target ledger per upstream repository, one fork as the only write target)
  live <slug> --prepared <json> --work <checkout> [--branch b] [--resume] [--label l] [--dry-run]
                                                                    author explicit before/after files; record commit 1 before publishing commit 2
  find <owner/repo> --slug <s> --fork <owner/repo> [--limit 30]   rank real pull requests; candidate evidence only
  find --history <dir> [--limit 200] [--top 15]                     rank dependency transitions in local git history
  find --paths <glob,..> --workload-name <n> --workload-paths <glob,..> [--record-mode <m> --record-job <w/j>]
                                                                    scope candidates to workload paths and persist the
                                                                    target's record mode for later live runs
  live <slug> --pr <N> [--dependency-only] [--work dir] [--two-commit] [--first p,.. | --first-commit sha] [--record inject] [--ecosystem npm|pnpm|yarn|cargo|ruby|uv|go] [--sync-fork | --base-branch b [--record-workflow p] | --allow-behind] [--label l] [--allow-pending-recorder] [--wait-minutes N|--no-wait] [--dry-run]
                                                                    replay of an upstream pull request on the fork: one commit once the fork is
                                                                    onboarded (replay setup); --first-commit <sha> compares two upstream
                                                                    PR commits instead of the PR base and head
  live <slug> --pr <N> --record instrument --job <workflow-file>/<job> [--api-url https://...] [--runs-on label] [--drop-job a,b] [--work dir] [--dry-run]
                                                                    record inside the project's own pull request workflow
  ground <slug>|--all [--dry-run]                                  reviewer kit: add / identical / grounded / merge / conflict-manual
    live requires default-branch grounding; --allow-ungrounded explicitly overrides admission, not verify
  setup <slug> [--job <workflow-file>/<job>] [--runs-on label] [--drop-job a,b] [--ecosystem e] [--work dir] [--reviewers a,b] [--record-workflow p] [--replace-mirror] [--dry-run]
                                                                    one-time onboarding: recording, reviewer guidance and the current-head mirror; merge it,
                                                                    then replays carry only the change
  fork <owner/repo> [--org garnet-labs]                             create the matching garnet-labs fork
  refresh <slug> [--work dir] [--dry-run]                            refresh a stale fork default branch from upstream
  repin <slug> [--work dir] [--dry-run]                              move the fork's recording workflows to the harness action pin (one routine commit on the default branch)
  fleet [--apply] [--json]                                          every target fork: action pin, reviewer kit, gate health; --apply repins and grounds drift
  pin --check [--json] | --update                                    check the latest release or update the harness pin
  live <slug> --dependency x --to v [--package-dir d] [--work dir] [--wait-minutes N|--no-wait] [--dry-run]
                                                                    two-commit transition authored on the fork: bump, then allow build scripts (pnpm)
  live <slug> --allow-build x [--work dir] [--wait-minutes N|--no-wait] [--dry-run]
                                                                    two-commit transition on a dependency already in the lockfile: record its build
                                                                    script as skipped, then allow it; the lockfile stays as it is (pnpm)
  card <slug> --pr <forkPr> | card <fork-pr-url>                    evidence card from the head-bound record
  cohort <slug> --prs 1,2,3 | --from-observations [--limit N]       rates over many fork pull requests
  rows <manifest.json> [--out dir] [--no-verify] [--question q] [--hypothesis h]
  triage <manifest.json> [--saved public/replays] [--out dir] [--no-verify]  classify exact receipts, retaining App results
                                                                    read-only cohort rows, table and research note from fork PR URLs
  verify <pr-url> [--label real|constructed] [--devin-loop] [--json]    share gate: finalized, head-bound, permalink, no residue; exits 1 on FAIL
                                                                    --devin-loop exempts Devin identity terms only for proofs about that loop
  batch <targets.json> [--out dir] [--concurrency 2] [--only slug,..] [--dry-run] [--wait-minutes N]
  decide <fork-pr-url> [--json]                                     merge-safety decision from the head-bound record: merge | hold | undeterminable; exits 0/1/2
  consume <fork-pr-url> [--devin-review-findings <json>]              did a reviewer cite the head after Garnet record ready?
  harvest <slug> [--limit 50] [--state all] [--fork owner/repo]      consume every recorded fork pull request; backfills the consumption ledger
  uat <slug> --pr N [--cold-read 0..5] [--decision-impact r] ...     score one checked pull request by hand: cold read, decision impact,
                                                                    attribution, value hypothesis (supported|not-supported|unknown) + --note
  status [<slug>]                                                   ladder board and the next command
  reconcile <slug>|--all [--dry-run|--apply]                         observe fork default-branch stage 2 files and verify open/merged recorded PRs; local ledger writes only with --apply
  stage2 <slug> [--ecosystem x] [--reviewers a,b] [--dry-run]       opt-in: evidence mirror, merge-safety gate, REVIEW.md, re-review + adapters
                                                                    reviewers: devin, coderabbit, greptile (default), bugbot, copilot, qodo, codex; --replace-adapters overwrites fork files
                                                                    --record-workflow <path> listens to one recorder; --add-record adds the harness recorder; --replace-mirror overwrites mirror files

records and pages
  known <pr-url>                                                    turn an existing Runtime Review comment into a replay JSON
  live <repo-url|path> --dependency x --from a --to b               constructed transition when no real pull request exists
  pair --base ... --head ...                                        build a replay JSON from two profile files
      [--steps "Run E2E test,Install deps"] [--claim "network:mock.shop:present-before-absent-after:Run E2E test"]...
      [--intent file.json]                                                scope workload rows to recorded steps and check declared runtime claims
  profile <file.json|pr-url> [--base compared.json] [--json]          read outbound actions and runner-attribution limits (read-only)
  exec-profile --pr <url|owner/repo#N> | --pkg <name[@version]> | --repo <owner/repo> [--run ID]
                                                                     the public get_exec_profile lookup as JSON (read-only)
  serve [--root public] [--port 8787] [--run-replays] [--origin URL]   URL-to-replay interface and local runner
  seed-from-corpus <corpus.json> · seed-constructed <seeds.json>
`

async function main(args) {
  const command = args[0]
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE)
    return undefined
  }
  if (args[1] === "--help" || args[1] === "-h") {
    console.log(USAGE)
    return undefined
  }
  if (command === "find") return ladder.find(args.slice(1))
  if (command === "profile") {
    const input = args[1]
    if (typeof input !== "string") throw new Error("profile requires a profile file or GitHub PR URL")
    const compared = option(args, "--base", null)
    let report
    if (/^https:\/\/github\.com\//.test(input)) {
      if (compared !== null) throw new Error("--base is for profile files; a PR uses its recorded comparison")
      const { owner, repo, number } = parsePrUrl(input)
      const repository = `${owner}/${repo}`
      const comments = prComments(repository, number)
      report = await profileAttributionForComment({ comment: latestRuntimeReviewComment(comments), comments, headSha: prHeadSha(repository, number), repository })
    } else {
      const head = JSON.parse(await readFile(resolve(input), "utf8"))
      const base = compared === null ? null : JSON.parse(await readFile(resolve(compared), "utf8"))
      report = compareProfileTrees(head, base)
    }
    console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : renderProfileTrees(report))
    if (report.error !== undefined) process.exitCode = 1
    return report
  }
  if (command === "exec-profile") {
    const input = { pr: option(args, "--pr", null), pkg: option(args, "--pkg", null), repo: option(args, "--repo", null), runID: option(args, "--run", null) }
    const result = await getExecProfile(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null)), { token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null })
    console.log(JSON.stringify(result, null, 2))
    return result
  }
  if (command === "fork") return ladder.fork(args.slice(1))
  if (command === "refresh") return ladder.refresh(args.slice(1))
  if (command === "repin") return ladder.repin(args.slice(1))
  if (command === "pin") {
    const result = await ladder.pin(args.slice(1))
    if (args[1] === "--check" && result.status === "behind") process.exitCode = 1
    return result
  }
  if (command === "ground") return ground(args.slice(1))
  if (command === "fleet") {
    const rows = await fleet(args.slice(1))
    process.exitCode = fleetExitCode(rows)
    return rows
  }
  if (command === "setup") return ladder.setup(args.slice(1))
  if (command === "card") return ladder.card(args.slice(1))
  if (command === "cohort") return ladder.cohort(args.slice(1))
  if (command === "rows" || command === "triage") {
    const { collectRow, renderResearchNote, renderRowsTable } = await import("../lib/cohort-rows.mjs")
    const manifest = JSON.parse(await readFile(resolve(args[1] ?? ""), "utf8"))
    if (!Array.isArray(manifest) || manifest.some((e) => typeof e?.fork !== "string")) throw new Error("rows needs a JSON array of {fork, upstream?, authorClass?, chained?, classification?}")
    const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1] ?? null }
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null
    if (new Set(manifest.map((entry) => entry.fork.toLowerCase().replace(/\/$/, ""))).size !== manifest.length) throw new Error("duplicate pull request in manifest")
    const rows = []
    for (const entry of manifest) {
      try {
        rows.push(await collectRow(entry, { token, withVerify: !args.includes("--no-verify") }))
      } catch (error) {
        if (command !== "triage") throw error
        rows.push({ fork_pr: entry.fork, links: {}, verify: null, triage: {
          classification: "undeterminable", reason: "Live record could not be read; rerun triage.",
          capture: "not declared", app_result: null, shareable: false, evidence: [],
        } })
        console.error(`unreadable record: ${entry.fork}`)
      }
    }
    if (command === "triage" && opt("--saved") !== null) {
      const directory = resolve(opt("--saved"))
      const entries = await readdir(directory, { recursive: true })
      for (const path of entries.filter((path) => path.endsWith(".json")).sort()) {
        const diff = JSON.parse(await readFile(join(directory, path), "utf8"))
        if (typeof diff.pull_request?.url !== "string") throw new Error(`saved record has no pull request URL: ${path}`)
        if (rows.some((row) => row.fork_pr === diff.pull_request.url)) continue
        const triage = triageSnapshot(diff)
        rows.push({
          fork_pr: diff.pull_request.url, head_sha: diff.head?.sha ?? null,
          compared_sha: diff.base?.sha ?? null, scope: diff.pair?.scope ?? null,
          archive_path: join(directory, path), links: { app_comment: null }, verify: null,
          transition: triage.transition, triage,
        })
      }
    }
    const out = resolve(opt("--out") ?? join(ROOT, "out", command))
    await mkdir(out, { recursive: true })
    await writeFile(join(out, "rows.json"), `${JSON.stringify(rows, null, 2)}\n`)
    if (command === "triage") {
      await writeFile(join(out, "triage.md"), renderTriage(rows))
      console.log(`wrote ${join(out, "triage.md")} (${rows.length} records)`)
      return rows
    }
    await writeFile(join(out, "table.md"), `${renderRowsTable(rows)}\n`)
    await writeFile(join(out, "note.md"), renderResearchNote(rows, { question: opt("--question") ?? undefined, hypothesis: opt("--hypothesis") ?? undefined }))
    console.log(renderRowsTable(rows))
    console.log(`\nwrote ${join(out, "rows.json")}, table.md, note.md`)
    return rows
  }
  if (command === "verify") {
    const result = await ladder.verify(args.slice(1))
    process.exitCode = verifyExitCode(result)
    return result
  }
  if (command === "decide") {
    const result = await ladder.decide(args.slice(1))
    process.exitCode = decideExitCode(result)
    return result
  }
  if (command === "consume") return ladder.consume(args.slice(1))
  if (command === "harvest") return ladder.harvest(args.slice(1))
  if (command === "uat") return ladder.uat(args.slice(1))
  if (command === "status") return ladder.status(args.slice(1))
  if (command === "upstream") return ladder.upstream(args.slice(1))
  if (command === "stage2") return ladder.stage2(args.slice(1))
  if (command === "reconcile") return ladder.reconcile(args.slice(1))
  if (command === "known") return known(args.slice(1))
  if (command === "seed-from-corpus") return seed(args.slice(1))
  if (command === "seed-constructed") return seedConstructed(args.slice(1))
  if (command === "pair") return pair(args.slice(1))
  if (command === "live") return live(args.slice(1))
  if (command === "batch") return ladder.batch(args.slice(1))
  if (command === "serve") {
    const root = resolve(option(args.slice(1), "--root", join(ROOT, "public")))
    const port = Number(option(args.slice(1), "--port", "8787"))
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be between 1 and 65535")
    let revision = "unknown"
    try {
      revision = run("git", ["rev-parse", "HEAD"], { cwd: ROOT }).trim()
    } catch {}
    return serveWorkspace(root, port, revision, { runReplays: args.includes("--run-replays"), origin: option(args.slice(1), "--origin", null) })
  }
  throw new Error(`unknown command '${command}'\n${USAGE}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
