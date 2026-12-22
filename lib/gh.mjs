/**
 * `gh` and `git` plumbing. execFile only, never shell interpolation. Every
 * function takes an injectable `exec` so command modules run offline in tests.
 */
import { execFile, execFileSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/**
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @returns {string}
 */
export function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...options })
}

/** Run a GitHub CLI request without blocking other in-flight reads. */
export async function ghAsync(args, { exec = execFileAsync, ...options } = {}) {
  const { stdout } = await exec("gh", args, options)
  return stdout
}

export function ghJson(args, { exec = run } = {}) {
  return JSON.parse(exec("gh", args))
}

/** Read paginated Actions jobs (including steps), retrying transient gateway errors. */
export async function actionsRunJobs(repo, runId, { attempt = "", exec = run, sleep = delay } = {}) {
  const args = ["api", "--paginate", "--slurp", `repos/${repo}/actions/runs/${runId}${attempt}/jobs?per_page=100`]
  for (const backoff of [1000, 2000, 4000, null]) {
    try {
      return ghJson(args, { exec })
    } catch (error) {
      if (backoff === null || !/\bHTTP (?:502|503|504)\b/.test(String(error.stderr ?? error.message))) throw error
      await sleep(backoff)
    }
  }
}

/** Read raw job logs, opting into escape sequences only when gh requires it. */
export function jobLog(repo, jobId, { exec = run, ...options } = {}) {
  const args = ["api", `repos/${repo}/actions/jobs/${jobId}/logs`]
  try {
    return exec("gh", args, options)
  } catch (error) {
    const detail = String(error.stderr ?? error.message)
    if (!detail.includes("the response contains terminal escape sequences") || !detail.includes("--allow-escape-sequences")) throw error
    return exec("gh", [...args, "--allow-escape-sequences"], options)
  }
}

/** Adapt GitHub GETs to authenticated gh plumbing; public profile reads still use fetch. */
export function githubReadFetch({ exec = run, fetchImpl = fetch } = {}) {
  return async function read(url, options = {}) {
    const parsed = new URL(url)
    if (parsed.origin !== "https://api.github.com") return fetchImpl(url, options)
    if (options.method !== undefined && options.method !== "GET") throw new Error("GitHub adapter permits GET only")
    try {
      const log = /^\/repos\/([^/]+\/[^/]+)\/actions\/jobs\/(\d+)\/logs$/.exec(parsed.pathname)
      const body = log !== null && parsed.search === ""
        ? jobLog(log[1], log[2], { exec, timeout: 60000 })
        : exec("gh", ["api", `${parsed.pathname}${parsed.search}`], { timeout: 60000 })
      return new Response(body, { status: 200 })
    } catch (error) {
      const status = /HTTP (\d{3})/.exec(String(error.stderr ?? error.message))
      if (status === null) throw error
      return new Response(String(error.stderr ?? error.message), { status: Number(status[1]) })
    }
  }
}

/** Read the recorded commit's parent SHAs, failing closed on malformed data. */
export async function commitParents(repo, sha, { exec = run, read = (path) => ghJson(["api", path.slice(1)], { exec }) } = {}) {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error("invalid recorded commit SHA")
  const commit = await read(`/repos/${repo}/commits/${sha}`)
  if (!Array.isArray(commit?.parents) || !commit.parents.every((parent) => typeof parent?.sha === "string" && /^[0-9a-f]{40}$/i.test(parent.sha))) {
    throw new Error("commit parents could not be read")
  }
  return commit.parents.map((parent) => parent.sha)
}

/** Read the anonymous JSON for one exact public run/profile selector. */
export async function publicProfile(permalink, { fetchImpl = fetch } = {}) {
  const url = new URL(permalink)
  if (url.origin !== "https://app.garnet.ai" || !/^\/public\/runs\/\d+$/.test(url.pathname)) {
    throw new Error("unsupported public profile URL")
  }
  const profile = url.searchParams.get("profile")
  if (profile === null || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(profile)
    || url.searchParams.getAll("profile").length !== 1) throw new Error("missing exact profile selector")
  const endpoint = new URL(`/api${url.pathname}`, url.origin)
  endpoint.searchParams.set("profile", profile)
  const response = await fetchImpl(endpoint.href, { redirect: "error", signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error(`public profile HTTP ${response.status}`)
  const body = await response.json()
  return body?.profile ?? null
}

export function listPrs(repo, { limit = 30, state = "all", author = null, search = null, exec = run } = {}) {
  const args = ["pr", "list", "--repo", repo, "--state", state, "--limit", String(limit)]
  if (typeof author === "string" && author !== "") args.push("--author", author)
  if (typeof search === "string" && search !== "") args.push("--search", search)
  args.push("--json", "number,title,body,url,author,createdAt,state,labels,files,headRefName,headRefOid,baseRefName,isDraft")
  return ghJson(args, { exec })
}

/** Read every open pull request needed for replay admission. */
export function listOpenPrs(repo, { exec = run } = {}) {
  const pages = ghJson(["api", "--paginate", "--slurp", `repos/${repo}/pulls?state=open&per_page=100`], { exec })
  const rows = Array.isArray(pages) && pages.every((page) => Array.isArray(page)) ? pages.flat() : []
  return rows.map((pr) => ({
    number: pr.number,
    title: pr.title,
    body: pr.body,
    url: pr.html_url,
    state: "OPEN",
    headRefName: pr.head?.ref,
  }))
}

/**
 * @param {string} repo
 * @param {number} number
 * @param {{exec?: typeof run}} [options]
 * @returns {Record<string, unknown>}
 */
export function viewPr(repo, number, { exec = run } = {}) {
  return ghJson(["pr", "view", String(number), "--repo", repo,
    "--json", "number,title,body,author,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,mergeable,labels,files,commits,createdAt,url,reviews,statusCheckRollup"], { exec })
}

export function prComments(repo, number, { exec = run } = {}) {
  return ghJson(["api", `repos/${repo}/issues/${number}/comments`, "--paginate"], { exec })
}

/** Read the available body edits for one issue comment, or null if history is incomplete. */
export function issueCommentEdits(id, { exec = run } = {}) {
  if (typeof id !== "string" || id === "") return null
  const query = `query($id: ID!, $cursor: String) {
    node(id: $id) { ... on IssueComment {
      includesCreatedEdit
      userContentEdits(first: 30, after: $cursor) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { editedAt diff }
      }
    } }
  }`
  const edits = []
  let cursor = null
  try {
    for (let page = 0; page < 10; page += 1) {
      const args = ["api", "graphql", "-f", `query=${query}`, "-f", `id=${id}`]
      if (cursor !== null) args.push("-f", `cursor=${cursor}`)
      const node = ghJson(args, { exec })?.data?.node
      const history = node?.userContentEdits
      if (node?.includesCreatedEdit !== true || !Array.isArray(history?.nodes) || history.pageInfo === undefined) return null
      edits.push(...history.nodes)
      if (history.pageInfo.hasNextPage === false) return edits.length === history.totalCount ? edits : null
      const next = history.pageInfo.endCursor
      if (typeof next !== "string" || next === "" || next === cursor) return null
      cursor = next
    }
  } catch {
    return null
  }
  return null
}

export function prReviews(repo, number, { exec = run } = {}) {
  return ghJson(["api", `repos/${repo}/pulls/${number}/reviews`, "--paginate"], { exec })
}

export function prReviewComments(repo, number, { exec = run } = {}) {
  return ghJson(["api", `repos/${repo}/pulls/${number}/comments`, "--paginate"], { exec })
}

export function prHeadSha(repo, number, { exec = run } = {}) {
  return ghJson(["pr", "view", String(number), "--repo", repo, "--json", "headRefOid"], { exec }).headRefOid
}

export function checkRuns(repo, sha, { exec = run } = {}) {
  const result = ghJson(["api", "--paginate", "--slurp", `repos/${repo}/commits/${sha}/check-runs?per_page=100`], { exec })
  return Array.isArray(result)
    ? result.flatMap((page) => Array.isArray(page?.check_runs) ? page.check_runs : [])
    : Array.isArray(result?.check_runs) ? result.check_runs : []
}

/**
 * Workflow runs GitHub started for one commit.
 * @param {string} repo
 * @param {string} sha
 * @param {{exec?: typeof run}} [options]
 * @returns {{name?: string, path?: string, status?: string, conclusion?: string|null, updated_at?: string}[]}
 */
export function workflowRuns(repo, sha, { exec = run } = {}) {
  const result = ghJson(["api", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`], { exec })
  return Array.isArray(result?.workflow_runs) ? result.workflow_runs : []
}

/**
 * @param {string} repo
 * @param {string} sha
 * @param {{exec?: typeof run}} [options]
 * @returns {unknown[]}
 */
export function commitStatuses(repo, sha, { exec = run } = {}) {
  return ghJson(["api", `repos/${repo}/commits/${sha}/status`], { exec }).statuses
}

/**
 * @param {string} repo
 * @param {number} number
 * @param {{exec?: typeof run}} [options]
 * @returns {number}
 */
export function unresolvedReviewThreadCount(repo, number, { exec = run } = {}) {
  const [owner, name] = repo.split("/")
  if (typeof owner !== "string" || owner === "" || typeof name !== "string" || name === "") {
    throw new Error(`invalid repository name: ${repo}`)
  }
  const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved}}}}}"
  const result = ghJson([
    "api", "graphql",
    "-f", `query=${query}`,
    "-F", `owner=${owner}`,
    "-F", `name=${name}`,
    "-F", `number=${number}`,
  ], { exec })
  if (Array.isArray(result?.errors) && result.errors.length > 0) {
    throw new Error("GitHub GraphQL query returned errors")
  }
  const nodes = result?.data?.repository?.pullRequest?.reviewThreads?.nodes
  if (!Array.isArray(nodes)) throw new Error("could not read pull request review threads")
  return nodes.filter((node) => node?.isResolved !== true).length
}

/**
 * @param {string} repo
 * @param {string} sha
 * @param {{exec?: typeof run}} [options]
 * @returns {unknown[]}
 */
export function pullsForCommit(repo, sha, { exec = run } = {}) {
  const pages = ghJson(["api", "--paginate", "--slurp", `repos/${repo}/commits/${sha}/pulls?per_page=100`], { exec })
  const pulls = Array.isArray(pages) ? pages.flatMap((page) => Array.isArray(page) ? page : []) : []
  return pulls.filter((pull) => pull?.state === "open")
}

/**
 * @param {string} repo
 * @param {number} number
 * @param {string} sha
 * @param {{exec?: typeof run}} [options]
 * @returns {string}
 */
export function mergePr(repo, number, sha, { exec = run } = {}) {
  return exec("gh", ["pr", "merge", String(number), "--repo", repo, "--squash", "--match-head-commit", sha])
}

export function repoView(repo, { exec = run } = {}) {
  return ghJson(["repo", "view", repo, "--json", "defaultBranchRef,isFork,parent,visibility,nameWithOwner"], { exec })
}

export function forkDefaultBranch(fork, { exec = run } = {}) {
  const view = repoView(fork, { exec })
  const name = view?.defaultBranchRef?.name
  if (typeof name !== "string" || name === "") throw new Error(`could not resolve the default branch of ${fork}`)
  return name
}

/**
 * Resolve a branch to one immutable commit, refusing missing or malformed API data.
 * @param {string} repo
 * @param {string} branch
 * @param {{exec?: typeof run}} [options]
 * @returns {string}
 */
export function branchHeadSha(repo, branch, { exec = run } = {}) {
  const commit = ghJson(["api", `repos/${repo}/commits/${encodeURIComponent(branch)}`], { exec })
  const sha = commit?.sha
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`could not resolve the commit SHA of ${repo}@${branch}`)
  return sha
}

export function upstreamPr(upstream, number, { exec = run } = {}) {
  const pr = ghJson(["api", `repos/${upstream}/pulls/${number}`], { exec })
  const files = ghJson(["api", `repos/${upstream}/pulls/${number}/files`, "--paginate"], { exec })
  const changes = (Array.isArray(files) ? files : [])
    .filter((file) => typeof file?.filename === "string" && file.filename !== "")
    .map((file) => ({
      path: file.filename,
      status: typeof file.status === "string" ? file.status : "modified",
      previous: typeof file.previous_filename === "string" ? file.previous_filename : null,
    }))
    .sort((left, right) => left.path.localeCompare(right.path))
  return {
    title: typeof pr?.title === "string" ? pr.title : "",
    baseSha: typeof pr?.base?.sha === "string" ? pr.base.sha : null,
    headSha: typeof pr?.head?.sha === "string" ? pr.head.sha : null,
    author: pr?.user?.login ?? null,
    state: typeof pr?.state === "string" ? pr.state : null,
    merged: pr?.merged === true,
    changes,
    paths: changes.map((change) => change.path),
  }
}

/** Machine markers shared by the App comment and the replay workflow comment. */
export const RR_MARKER = "<!-- garnet-runtime-review -->"
export const REPLAY_MARKER = "<!-- garnet-dependency-replay -->"
const REPLAY_SUMMARY_RE = /<!--\s*garnet:replay\s+({[\s\S]*?})\s*-->/

export function isRuntimeReviewComment(comment) {
  return typeof comment?.body === "string" && (comment.body.includes(RR_MARKER) || comment.body.includes(REPLAY_MARKER))
}

export function latestRuntimeReviewComment(comments) {
  const matching = (Array.isArray(comments) ? comments : []).filter(isRuntimeReviewComment)
  return matching.length > 0 ? matching[matching.length - 1] : null
}

/**
 * The replay workflow's own marker (`garnet:replay`), when present.
 * @param {string} body
 * @returns {Record<string, unknown>|null}
 */
export function parseReplayMarker(body) {
  const match = String(body ?? "").match(REPLAY_SUMMARY_RE)
  if (match === null) return null
  try {
    const parsed = JSON.parse(match[1].replace(/-\\u002d/g, "--"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}
