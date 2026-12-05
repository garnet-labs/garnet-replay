import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { existsSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parentPort, workerData } from "node:worker_threads"
import { livePr } from "./commands.mjs"
import { run } from "./gh.mjs"
import { waitForRecord } from "./wait.mjs"
import { verifyExhibit } from "./verify.mjs"
import { readReplayRequest, replayGithubToken } from "./replay-request.mjs"
import { assertPreparedPlan, planDetails, planSignature } from "./replay-runner.mjs"
import { validate } from "./validate.mjs"
import { assertHostedRecorder, assertReplayChanges, checkReplayBudget } from "./replay-preflight.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

const NETWORK_GIT = new Set(["clone", "fetch", "push", "checkout"])

/** Give git transfers and checkouts of large forks 30 minutes; every other command keeps two. */
export function execTimeout(command, args) {
  const subcommand = command === "git" ? (args[0] === "-C" ? args[2] : args[0]) : null
  return NETWORK_GIT.has(subcommand) ? 1800000 : 120000
}

function exec(command, args, options = {}) {
  return run(command, args, { cwd: ROOT, timeout: execTimeout(command, args), ...options })
}

/** Retry only idempotent git transfers/checkouts on timeout, never a whole replay or commit. */
export function retryingReplayExec(execute, log, { sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  return function retry(command, args, options = {}) {
    const subcommand = command === "git" ? (args[0] === "-C" ? args[2] : args[0]) : null
    const clone = subcommand === "clone" ? resolve(options.cwd ?? ROOT, args.at(-1)) : null
    const ownedClone = clone !== null && !existsSync(clone)
    for (let attempt = 0; ; attempt += 1) {
      try { return execute(command, args, options) } catch (error) {
        if (!NETWORK_GIT.has(subcommand) || error.code !== "ETIMEDOUT" || attempt === 2) throw error
        if (clone !== null) {
          if (!ownedClone) throw error
          rmSync(clone, { recursive: true, force: true })
        }
        const delay = 1000 * 2 ** attempt
        log(`retry: git ${subcommand} timed out; attempt ${attempt + 2}/3 after ${delay}ms`)
        sleep(delay)
      }
    }
  }
}

function emit(value) {
  parentPort.postMessage({ type: "progress", value })
}

async function saveEvidence(root, fork, number, diff) {
  const schema = JSON.parse(await readFile(join(ROOT, "schema", "execution-diff.schema.json"), "utf8"))
  if (validate(schema, diff).length > 0) throw new Error("The receipt does not meet the execution-diff contract.")
  const directory = join(root, "replays", "github", fork)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${number}.next`), `${JSON.stringify(diff, null, 2)}\n`)
  await rename(join(directory, `${number}.next`), join(directory, `${number}.json`))
}

/** Drive preparation, recording and verification through canonical command seams. */
export async function executeReplayJob(data, {
  live = livePr, wait = waitForRecord, verify = verifyExhibit, read = readReplayRequest,
  save = saveEvidence, execute = exec, progress = () => {},
} = {}) {
  const { action, slug, number, signature, root, baseBranch = "", branch = "", two_commit = false, draft = true, recordJob = "", recordWorkflow = "", stopAfter = "head" } = data
  if (!["head", "base"].includes(stopAfter)) throw new Error("stop_after must be head or base.")
  const stopAfterBase = stopAfter === "base"
  if (stopAfterBase && (action !== "start" || baseBranch === "")) throw new Error("stop_after=base requires start with an alternate base branch.")
  if (typeof two_commit !== "boolean") throw new Error("two_commit must be a boolean.")
  if (typeof draft !== "boolean") throw new Error("draft must be a boolean.")
  if (action === "start" && data.preparedTwoCommit !== undefined && data.preparedTwoCommit !== two_commit) throw new Error("two_commit differs from the prepared plan. Prepare it again.")
  if (typeof baseBranch !== "string" || (baseBranch !== "" && !/^[A-Za-z0-9._/-]+$/.test(baseBranch))) throw new Error("The base branch name is not a plain branch name.")
  if (typeof branch !== "string" || (branch !== "" && !/^[A-Za-z0-9._/-]+$/.test(branch))) throw new Error("The branch name is not a plain branch name.")
  if (typeof recordJob !== "string" || (recordJob !== "" && !/^[A-Za-z0-9._-]+\.ya?ml\/[A-Za-z0-9_-]+$/.test(recordJob))) throw new Error("The record job must be <workflow-file>/<job>.")
  if (typeof recordWorkflow !== "string" || (recordWorkflow !== "" && recordWorkflow.split(",").some((path) => !/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/.test(path.trim())))) throw new Error("The record workflow must be a comma-separated list of .github/workflows paths.")
  const args = [slug, "--pr", String(number),
    ...(baseBranch !== "" ? ["--base-branch", baseBranch] : []),
    ...(branch !== "" ? ["--branch", branch] : []),
    ...(two_commit ? ["--two-commit"] : []),
    ...(draft ? [] : ["--no-draft"]),
    ...(recordJob !== "" ? ["--record", "instrument", "--job", recordJob] : []),
    ...(recordWorkflow !== "" ? ["--record-workflow", recordWorkflow] : []),
  ]
  const log = (line) => progress({ line })
  const retryExec = retryingReplayExec(execute, log)
  await checkReplayBudget({ exec: retryExec, log })
  const preflight = (plan, health, prs) => {
    assertHostedRecorder(health)
    assertReplayChanges(plan, { exec: retryExec, prs })
    log("preflight: fork admission, recorder and non-empty change passed; no fork writes performed")
  }
  if (action === "prepare") {
    const result = await live([...args, "--dry-run"], { exec: retryExec, log, preflight })
    return { state: "prepared", plan: planDetails(result.plan), signature: planSignature(result.plan), baseBranch, branch, two_commit, draft, recordJob, recordWorkflow }
  }
  const result = await live(args, { exec: retryExec, log, preflight, beforeExecute: (plan) => assertPreparedPlan(plan, signature), stopAfterBase })
  if (stopAfterBase) {
    const { baseBranchSha, baseRecord } = result.captured
    return { state: "base-recorded", baseBranch, baseBranchSha, baseRecord, message: "The alternate base is recorded. No replay head was published." }
  }
  const { forkPr, forkHeadSha } = result.row
  if (!Number.isSafeInteger(forkPr) || typeof forkHeadSha !== "string") throw new Error("The harness did not report a fork PR and head. Inspect its output before retrying.")
  const forkUrl = `https://github.com/${result.plan.fork}/pull/${forkPr}`
  progress({ forkUrl, message: "The head is on the fork. Waiting for its final Runtime Review record." })
  const recorded = await wait({ fork: result.plan.fork, forkPr, sha: forkHeadSha, exec: execute, log, settleChecks: true })
  if (recorded.state === "pending") throw Object.assign(new Error(`The replay is published but recording or checks are still pending: ${recorded.detail}. Inspect ${forkUrl} before retrying.`), { reason: "RECORD_PENDING" })
  if (recorded.state !== "recorded") throw new Error(recorded.detail)
  progress({ state: "verifying", message: "Checking the exact pair, recording, label, and public receipt." })
  const verification = await verify(forkUrl, { token: replayGithubToken(execute) })
  if (verification.status !== "PASS" || verification.head !== forkHeadSha) throw new Error(`The replay is not shareable: ${verification.reasons.join("; ") || "head changed during verification"}`)
  const evidence = await read(forkUrl, { exec: execute })
  if (evidence.state !== "record" || evidence.record === null || evidence.record.head !== verification.head) throw new Error("The verified head has no matching execution diff.")
  await save(root, result.plan.fork, forkPr, evidence.record.artifact)
  return { state: "complete", forkUrl, verification, message: "The canonical share gate passed for this head." }
}

if (parentPort !== null) {
  executeReplayJob(workerData, { progress: emit }).then(
    (value) => parentPort.postMessage({ type: "result", value }),
    (error) => parentPort.postMessage({ type: "failure", message: error.message, reason: error.reason }),
  )
}
