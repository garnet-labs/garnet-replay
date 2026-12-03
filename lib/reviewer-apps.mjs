import { ghJson, prComments, prReviewComments, prReviews, run } from "./gh.mjs"

export const REVIEWER_APPS = Object.freeze({
  Greptile: ["greptile-apps[bot]", "greptile[bot]", "greptileai[bot]", "greptileai"],
  CodeRabbit: ["coderabbitai[bot]"],
  "PR-Agent": ["qodo-merge[bot]", "qodo-ai[bot]", "qodo[bot]", "qodo-code-review[bot]", "pr-agent[bot]", "pr-agent-pro[bot]", "codium-ai[bot]"],
  Bugbot: ["cursor[bot]", "cursor-bugbot[bot]", "bugbot[bot]"],
})

/** Match known reviewer accounts using the GitHub author login. */
export function reviewerApp(login) {
  return Object.entries(REVIEWER_APPS).find(([, accounts]) => accounts.includes(login?.toLowerCase()))?.[0] ?? null
}

/** Require recent PR output on the fork rather than guessing from config files. */
export function observedReviewerApps(repo, { exec = run } = {}) {
  const prs = ghJson(["api", `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=5`], { exec })
  if (!Array.isArray(prs)) throw new Error(`could not read recent pull requests for ${repo}`)
  const observed = new Set()
  for (const { number } of prs) {
    for (const row of [...prComments(repo, number, { exec }), ...prReviews(repo, number, { exec }), ...prReviewComments(repo, number, { exec })]) {
      const reviewer = reviewerApp(row.user?.login)
      if (reviewer !== null && row.state !== "PENDING") observed.add(reviewer)
    }
  }
  return observed
}
