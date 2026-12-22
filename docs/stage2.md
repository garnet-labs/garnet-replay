# Stage 2: the target's own workflow and reviewers

Stage 1 shows that a record exists and what it says. Stage 2 asks whether a
review changes when the record is present. Standard `replay setup` installs
the mirror and hosted reviewer commands on the fork's default branch. Use
`replay setup <slug> --replace-mirror` after inspecting an existing mirror
that needs an upgrade. The separate Stage 2 command also installs a merge
gate and optional reviewer adapters.

```sh
node bin/replay.mjs stage2 posthog --dry-run                      # print the plan and the files
node bin/replay.mjs stage2 posthog                                # branch ci/garnet-evidence, draft PR on the fork
node bin/replay.mjs stage2 posthog --reviewers devin,greptile     # choose the review tools to re-request
node bin/replay.mjs stage2 posthog --replace-adapters             # overwrite adapter files (and REVIEW.md) the fork already has
node bin/replay.mjs stage2 dub --record-workflow .github/workflows/garnet.yml   # listen to one recorder only
node bin/replay.mjs stage2 browser-use --add-record --ecosystem uv  # add the harness recorder next to the fork's own
node bin/replay.mjs stage2 pnpm --replace-mirror                  # overwrite mirror files the fork already carries
```

### Which recording workflows the mirror listens to

The plan reads every workflow on the fork's default branch. A recorder is a
`pull_request` workflow that runs `garnet-org/action` (directly or through a
called workflow). The mirror lists every recorder whose
`pull_request.paths` filter can match a dependency change; one whose filter
covers only `.github/workflows/**` never runs on a replay and is left out, with
the reason printed in the plan. The mirror and re-review step read the same head-bound comment,
so an extra recorder that ran and did not record is harmless: the block says
"no runtime evidence yet" until a trusted record for the head exists.

The plan stops, and says why, when:

- no recorder can run on a dependency change (pass `--record-workflow <path>`
  to listen to one anyway, or `--add-record --ecosystem <x>` to add the
  harness recorder, which the replay's `--record inject` also uses);
- the fork already carries a file at one of the stage 2 paths
  (`garnet-evidence-mirror.yml`, `garnet-evidence-mirror.mjs`,
  `garnet-rereview.mjs`, `garnet-evidence-gate.yml`,
  `garnet-evidence-gate.mjs`). Read it first: it may be an earlier copy of
  this mirror, or an unrelated workflow that happens to use the same name (the
  browser-use fork had a `workflow_dispatch` gate there). Either is overwritten
  only with `--replace-mirror`;
- another fork workflow with `pull-requests: write` already has a
  `workflow_run` trigger on one of the listened recorders. Two mirrors on one
  recorder edit the same description block and request reviews twice, so that
  one is reconciled on the fork first; there is no flag. Read-only listeners
  (benchmark uploads, receipts) are not conflicts.

Adapter files and `REVIEW.md` the fork already has are kept unless
`--replace-adapters` is passed; the plan lists them.

## What the pull request adds

| File | Role |
|---|---|
| `.github/workflows/garnet-evidence-mirror.yml` | Reconciles the current head on PR open, push, reopen, ready-for-review, or description edit, on recorder completion, on Garnet App comment updates, on a successful `Garnet record ready` check, or on manual dispatch from the default branch. Runs only default-branch code. Jobs for the same PR are serialized. |
| `.github/scripts/garnet-evidence-mirror.mjs` | Copies the trusted, finalized App comment into the PR description, between the evidence markers. Both the record's commit marker and summary commit must match the current head. Otherwise, the section reports that the current head has no finalized record. |
| `.github/scripts/garnet-rereview.mjs` | Posts one command per configured hosted reviewer and head, after the App check succeeds and the description contains the current inline record. Drafts, pending records, stale copies, and pointer-only descriptions do not dispatch. Each command comment carries a per-reviewer, per-head marker; repeated workflow events do not repeat a posted command. |
| Reviewer adapters | Thin per-tool files that point the tool at `REVIEW.md`: `.agents/skills/garnet-runtime-review/SKILL.md` (Devin), `.coderabbit.yaml`, `.greptile/config.json` + `.greptile/rules.md`, `.cursor/BUGBOT.md`, `.github/copilot-instructions.md` + `.github/skills/garnet-runtime-review/SKILL.md`, `.pr_agent.toml` (Qodo). Codex has no file adapter; it is mention-only. Files the fork already has are kept unless `--replace-adapters` is passed. |
| `.github/workflows/garnet-merge-safety.yml` | Check `garnet/merge-safety`. Runs `replay decide` over the head-bound record when the Garnet App writes or edits its comment, or on manual dispatch with a pull request number. Merge passes; hold and undeterminable fail closed. Checks out only the pinned replay tooling, never pull request code. |
| Devin Review timing | Configure the native custom-reviewer rule for the cohort repositories with **Only once** and the **Garnet record ready** CI check. The mirror does not start Devin Review. |
| `REVIEW.md` | Grounding rules for reviewers and review agents: validate the producer and current head, distinguish workload from runner background, and emit one standalone `Garnet evidence:` line on every review. |
| `.github/workflows/garnet-record.yml` | Only when the fork has no recording workflow. Pass `--ecosystem <npm|pnpm|yarn|cargo|ruby|uv|go>`. OIDC shape: `contents: read`, `id-token: write`, no `api_token`. |

Privileged workflows take effect only after the pull request merges to the
default branch. Until then `replay consume` reports the mirror as absent.

On public forks, [GitHub blocks `pull_request_target` by default](https://blog.github.com/changelog/2026-12-02-github-actions-will-block-pull-request-target-by-default-in-affected-public-repo/).
To resync automatically after description edits, configure an active fork Actions
event policy scoped to `.github/workflows/garnet-evidence-mirror.yml` that
allows `pull_request_target` and preserves the other triggers used by the
workflow. The policy is a repository setting, not part of the YAML. Without
it, use **Actions → Garnet evidence mirror → Run workflow** on the default
branch and enter the pull request number to resync.

### Which reviewers, and why

Default `--reviewers devin,coderabbit,greptile`: native scheduling for Devin
Review and CodeRabbit, and a command comment for Greptile. Draft replays are
marked ready using the repository `GITHUB_TOKEN` after the current head passes
`Garnet record ready` and the full copy is in the description. GitHub exposes
the transition through the GraphQL `markPullRequestReadyForReview` mutation,
not the REST pull request update. The mirror job grants the repository token
both `contents: write` and `pull-requests: write` for this mutation.
If GitHub returns `Resource not accessible by integration`, verify that the
record and description match the current head, then select **Ready for review**
on GitHub. In a two-commit replay, the baseline stays draft. The automated
ready event is for the installed CodeRabbit App, not a second Actions run.
For heads not promoted by the mirror,
CodeRabbit's [review command](https://docs.coderabbit.ai/reference/review-commands)
is `@coderabbitai review`. Greptile's
[documented full-review trigger](https://www.greptile.com/docs/code-review/developer-essentials#starting-reviews)
is a bare `@greptileai` PR comment; GitHub's re-request action is not the
documented trigger and is not sent. Qodo is an opt-in fallback
(`--reviewers devin,coderabbit,greptile,qodo`) and receives `/agentic_review`.
These commands contain no custom review prompt. They require the corresponding
hosted app to be enabled. `bugbot`, `copilot` and `codex` are available by name;
their trigger paths are documented by the vendors but had no head-bound receipt
in the inventory when this was written, so they are opt-in until a fork proof
shows one. Reviewer output is telemetry, never enforcement. Stage 2 keeps
`garnet/merge-safety`; it no longer installs or publishes the Actions
`garnet/evidence` check. The Garnet App will own that check later.

## Trust boundaries

- The mirror and re-review step run from the default branch. They resolve the
  live pull request head before writing and never check out or execute it.
- Description edits resync the mirror from the App comment without changing
  text outside a well-formed mirror block. Unchanged copies and workflow-bot
  edits do not cause another write. Ambiguous delimiters require manual repair.
- The mirror and re-review step accept a comment as evidence only
  from the Garnet App logins (`garnet-runtime-review[bot]`,
  `garnet-runtime-review-dev[bot]`, `garnet-ai[bot]`), never
  `github-actions[bot]`, only with a finalized (non-pending) Garnet marker, and
  only when its `garnet:commit` equals the current head. A pending placeholder
  for the head renders the "no runtime evidence yet" block, not the record.
- Pull requests from other repositories receive neither secrets nor OIDC
  tokens. Their recording job degrades to a local record. Without a finalized
  head-bound App comment, no review is requested; no record is not a clean run.

## Consumption evidence

`replay consume` and `replay harvest` report strict cohort grounding separately
from diagnostic receipts. A qualifying response is newer than the head's
readiness check and the automatic command or CodeRabbit ready-for-review
receipt, names the full head, and matches
the finalized record's outcome, workload counts, scope, and all quoted names
and addresses. Declare the raw scope on `Garnet scope: <scope>` (use `none`
only for explicit null). Review outputs are bucketed as grounded,
unverified-mirror, ungrounded, no-run, skipped, record-unavailable, or
hand-prompted. Hosted reviewers using the fork-test PR-body fallback append
` · unverified PR-body mirror` to the evidence line. The scorer checks the
claims against the App record, but a matching mirror receipt never counts as
verified App-comment evidence.
For Devin Review, include the observed `startedAt` and `source: "check-gated"`
in the normalized findings JSON only when native rule provenance is verified,
and include the inline reviewer receipt body in `findingsText`.
Mark manually started runs `source: "manual"`; unknown provenance does not count.

```sh
node bin/replay.mjs consume https://github.com/garnet-labs/posthog/pull/<N>
```

Reports, each tagged with its claim class:

- `required-check-state`: the App's current-head `Garnet record ready` check
  and other Garnet checks;
- `reviewer-consumption-evidence`: whether the evidence mirror on the
  description cites the current head, and whether any reviewer or review agent
  other than Garnet cited the head after the readiness check;
- the verdict of the head-bound record itself.

Only a non-Garnet reviewer's current-head runtime citation or evidence line
after the successful `Garnet record ready` check counts. A permalink alone,
diff-only review, earlier review or citation of a superseded head does not count.
Use [the Devin findings import](../README.md) when the review is visible only in
the Devin API. The result is written to the target ledger so `replay status` can
mark stage 4.

### The funnel row and reviewer UAT

Every consumption row also carries a `funnel` with one observed flag per stage,
so a miss can be placed:

| stage | observed when |
|---|---|
| `delivered` | a finalized record is bound to the head |
| `visible` | the description mirror names the head |
| `rereviewRequested` | a `<!-- garnet:rereview <head> -->` comment exists for this head |
| `attention` | any receipt was written after the record |
| `grounded` | reviewer output cites the head-bound record after the readiness check |
| `observation` | a reviewer repeated a destination from the record |
| `consumedHow` | one entry per qualifying receipt: who, where, tier, and whether it came `after-record` or `after-rereview` |

Four fields are manual and only `replay uat` writes them; a re-check keeps them
for the same head and clears them for a new one:

```sh
node bin/replay.mjs uat pnpm --pr 66 --cold-read 4 \
  --decision-impact not-supported --attribution supported \
  --value-hypothesis supported --note "named the storage destination the diff does not show"
```

- `coldRead` 0..5: could a reader who has never seen Garnet tell what ran and
  what changed from the review line and the check alone;
- `decisionImpact`: did the reviewer approve, block or ask differently because
  of the record (`supported` needs a `--note` naming the decision);
- `attribution`: does the review name Garnet or the record as its source;
- `valueHypothesis`: did the grounded line add something a diff-only review
  would miss (`supported` needs a `--note` naming it).

A citation is not proof of judgment; `grounded yes` with `decision-impact
unknown` is the honest default until someone reads the review.

## Stage 5 and 6

Stage 5 is a judgment over consumption evidence: did approve/escalate change
with the record present, over a cohort with and without it. Stage 6 is the
target running base→head records and the `garnet/merge-safety` policy without an
operator. Neither has a command; both are ledger notes with links to the
pull requests that show them.
