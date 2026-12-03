/**
 * Wait for the Garnet record of one commit on a fork pull request.
 *
 * A replay pushes commit 1 alone, waits here, then pushes commit 2, so the
 * App has a recorded previous commit to compare the change against. Pushing
 * both at once records only the head and the comparison never exists.
 */
import { checkRuns, ghJson, jobLog, latestRuntimeReviewComment, prComments, publicProfile, run } from "./gh.mjs"
import { parseReceipt } from "./receipt.mjs"
import { baseProfileMatches, baseRecordState } from "./base-baseline.mjs"
import { readJobLog } from "./upstream.mjs"

const GARNET_CHECK_RE = /garnet/i
const TERMINAL_FAILURE = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure"])

async function uploadedBaseProfile({ runId, job, fork, branch, sha, jobLogs, used, exec, fetchImpl }) {
  let log
  try {
    if (!jobLogs.has(job.id)) jobLogs.set(job.id, jobLog(fork, job.id, { exec }))
    log = jobLogs.get(job.id)
  } catch (error) {
    return { link: null, error: `baseline profile logs unreadable: ${error.message}` }
  }
  const read = readJobLog(log)
  if (read.authSkipped) return { link: null }
  let error
  for (const link of read.links.filter((entry) => entry.runId === String(runId) && !used.has(entry.profileId))) {
    try {
      const profile = await publicProfile(link.url, { fetchImpl })
      if (baseProfileMatches({ profile, repository: fork, runId, profileId: link.profileId, branch, sha })) return { link }
    } catch (failure) {
      error = `baseline profile unreadable: ${failure.message}`
    }
  }
  return { link: null, error }
}

/** Await exact-tip push runs; API errors stop pending rather than publishing without evidence. */
export async function waitForBaseRecord({ fork, branch, sha, workflows, jobSuffix = null, timeoutMs = 45 * 60 * 1000, pollMs = 30 * 1000,
  exec = run, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => Date.now(), log = () => {},
}) {
  const started = now()
  let polls = 0
  let firstRunAt = null
  const jobLogs = new Map()
  for (;;) {
    polls += 1
    let current
    try {
      const pages = ghJson(["api", "--paginate", "--slurp", `repos/${fork}/actions/runs?event=push&branch=${encodeURIComponent(branch)}&head_sha=${sha}&per_page=100`], { exec })
      if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page.workflow_runs))) throw new Error("invalid Actions runs response")
      const runs = pages.flatMap((page) => page.workflow_runs)
      const selected = runs.filter((row) => row.event === "push" && row.head_branch === branch && row.head_sha === sha && workflows.includes(row.path))
      for (const row of selected) {
        const created = Date.parse(row.created_at)
        const appeared = Number.isFinite(created) ? Math.min(created, now()) : now()
        firstRunAt = firstRunAt === null ? appeared : Math.min(firstRunAt, appeared)
      }
      for (const workflow of workflows) {
        const latest = runs.filter((row) => row.event === "push" && row.head_branch === branch && row.head_sha === sha && row.path === workflow)
          .sort((left, right) => right.id - left.id)[0]
        if (latest === undefined || (jobSuffix === null
          ? latest.status !== "completed" || latest.conclusion !== "success"
          : latest.status === "completed" && !["success", "failure"].includes(latest.conclusion))) continue
        const attempt = jobSuffix === null ? "" : "/attempts/1"
        const jobPages = ghJson(["api", "--paginate", "--slurp", `repos/${fork}/actions/runs/${latest.id}${attempt}/jobs?per_page=100`], { exec })
        if (!Array.isArray(jobPages) || jobPages.some((page) => !Array.isArray(page.jobs))) throw new Error("invalid Actions jobs response")
        latest.jobs = jobPages.flatMap((page) => page.jobs)
        if (jobSuffix !== null && (jobPages.length === 0 || jobPages.some((page) => page.total_count !== latest.jobs.length)
          || latest.jobs.some((job) => !Number.isSafeInteger(job.id) || typeof job.name !== "string")
          || new Set(latest.jobs.map((job) => job.id)).size !== latest.jobs.length)) throw new Error("incomplete Actions jobs response")
      }
      current = baseRecordState({ runs, workflows, branch, sha, jobSuffix, nowMs: now(), firstRunAt })
      if (current.state === "recorded") {
        const scoped = current.recordings !== undefined
        const recordings = current.recordings ?? workflows.flatMap((workflow) => {
          const latest = selected.filter((row) => row.path === workflow).sort((left, right) => right.id - left.id)[0]
          if (latest?.status !== "completed" || latest.conclusion !== "success") return []
          return (latest.jobs ?? []).filter((job) => job.conclusion === "success"
            && (job.steps ?? []).some((step) => GARNET_CHECK_RE.test(step.name ?? "") && step.conclusion === "success"))
            .map((job) => ({ runId: latest.id, job }))
        })
        const uploaded = []
        const used = new Set()
        let proofError = null
        for (const { runId, job } of recordings) {
          const proof = await uploadedBaseProfile({ runId, job, fork, branch, sha, jobLogs, used, exec, fetchImpl })
          if (proof.link !== null) {
            uploaded.push(proof.link)
            used.add(proof.link.profileId)
            if (!scoped) break
          } else {
            proofError = proof.error ?? proofError
            if (scoped) {
              proofError = `${job.name}: ${proofError ?? "missing or unbound profile"}`
              break
            }
          }
        }
        current = (scoped ? uploaded.length !== recordings.length : uploaded.length === 0)
          ? { state: "pending", detail: `${current.detail}; no uploaded public profile bound to the baseline tip${proofError === null ? "" : `; ${proofError}`}` }
          : { state: "recorded", detail: `${current.detail}; ${uploaded.map((link) => `uploaded profile ${link.profileId} in run ${link.runId}`).join("; ")}` }
      }
    } catch (error) {
      return { state: "pending", detail: `baseline runs unreadable: ${error.message}`, polls }
    }
    log(`wait baseline ${branch}@${sha.slice(0, 7)}: ${current.detail}`)
    if (current.state !== "pending") return { ...current, polls }
    if (now() - started >= timeoutMs) return { state: "pending", detail: `${current.detail}; gave up after ${Math.round(timeoutMs / 60000)} min`, polls }
    await sleep(pollMs)
  }
}

function boundTo(marker, sha) {
  if (typeof marker !== "string" || typeof sha !== "string") return false
  const left = marker.toLowerCase()
  const right = sha.toLowerCase()
  return left.length <= right.length ? right.startsWith(left) : left.startsWith(right)
}

/**
 * Read the current state of one commit's record from the comments and checks.
 * @param {{comments: unknown[], checks: {name?: string, status?: string, conclusion?: string|null, details_url?: string}[], sha: string, settleChecks?: boolean}} input
 * @returns {{state: "recorded"|"pending"|"failed", detail: string}}
 */
export function recordState({ comments, checks, sha, settleChecks = false }) {
  const garnetChecks = (Array.isArray(checks) ? checks : []).filter((check) => GARNET_CHECK_RE.test(String(check.name ?? "")))
  const failed = garnetChecks.find((check) => check.status === "completed" && TERMINAL_FAILURE.has(String(check.conclusion)))
  const matching = (Array.isArray(comments) ? comments : []).filter((comment) => {
    const receipt = typeof comment?.body === "string" ? parseReceipt(comment.body) : null
    return receipt !== null && boundTo(receipt.markerCommit, sha)
  })
  const comment = latestRuntimeReviewComment(matching)
  if (comment !== null) {
    const receipt = parseReceipt(comment.body)
    if (receipt.final) {
      if (settleChecks) {
        const runPath = receipt.runId === null ? null : `/actions/runs/${receipt.runId}/`
        const recordingChecks = runPath === null ? [] : checks.filter((check) => typeof check.details_url === "string" && check.details_url.includes(runPath))
        const relevant = recordingChecks.length > 0 ? recordingChecks : garnetChecks
        if (relevant.length === 0) return { state: "pending", detail: `record bound to ${sha.slice(0, 7)}; waiting for recording checks on the head` }
        const running = relevant.filter((check) => check.status !== "completed")
        if (running.length > 0) return { state: "pending", detail: `record bound to ${sha.slice(0, 7)}; checks running: ${running.map((check) => check.name).join(", ")}` }
      }
      return { state: "recorded", detail: `record bound to ${sha.slice(0, 7)}` }
    }
    if (receipt.pending || receipt.summary === null) {
      return { state: "pending", detail: `record for ${sha.slice(0, 7)} is still being written` }
    }
    return { state: "pending", detail: `record for ${sha.slice(0, 7)} has status ${JSON.stringify(receipt.summary.status)}` }
  }
  const running = garnetChecks.filter((check) => check.status !== "completed").map((check) => check.name)
  // The App posts nothing while jobs record, so one failed check says nothing final while others still run.
  if (failed !== undefined && running.length === 0) return { state: "failed", detail: `check ${failed.name} concluded ${failed.conclusion} on ${sha.slice(0, 7)} before a record was posted` }
  return { state: "pending", detail: running.length > 0 ? `checks running: ${running.join(", ")}` : `no record for ${sha.slice(0, 7)} yet` }
}

/**
 * Poll until the commit is recorded, the Garnet check fails, or time runs out.
 * A failed check ends the wait only after `failedGraceMs` with no record: the
 * App posts its first comment once the last job has finished, not before.
 * @param {{fork: string, forkPr: number, sha: string, timeoutMs?: number, pollMs?: number, failedGraceMs?: number, settleChecks?: boolean,
 *   exec?: typeof run, sleep?: (ms: number) => Promise<void>, now?: () => number, log?: (line: string) => void}} input
 * @returns {Promise<{state: "recorded"|"pending"|"failed", detail: string, polls: number}>}
 */
export async function waitForRecord({
  fork, forkPr, sha, timeoutMs = 45 * 60 * 1000, pollMs = 30 * 1000, failedGraceMs = 5 * 60 * 1000,
  exec = run, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => Date.now(), log = () => {}, settleChecks = false,
}) {
  const started = now()
  let polls = 0
  let last = null
  let failedSince = null
  for (;;) {
    polls += 1
    const comments = prComments(fork, forkPr, { exec })
    const checks = checkRuns(fork, sha, { exec })
    const current = recordState({ comments, checks, sha, settleChecks })
    if (current.detail !== last) {
      log(`wait ${sha.slice(0, 7)}: ${current.detail}`)
      last = current.detail
    }
    if (current.state === "recorded") return { ...current, polls }
    if (current.state === "failed") {
      failedSince ??= now()
      if (now() - failedSince >= failedGraceMs) return { ...current, polls }
    } else {
      failedSince = null
    }
    if (now() - started >= timeoutMs) return { state: "pending", detail: `${current.detail}; gave up after ${Math.round(timeoutMs / 60000)} min`, polls }
    await sleep(pollMs)
  }
}
