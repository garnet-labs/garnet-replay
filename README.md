# Garnet Replay

Static reviewers read the diff. Garnet Replay shows what the change ran.

One command line takes a real repository from "is there a review gap here?" to a
fork pull request whose Garnet comment shows the new behavior, an evidence card a
reviewer reads in thirty seconds, and the rates over a cohort. Every artifact is
bound to an exact head commit, names its comparison pair, and fails closed when the
record is missing, partial, or stale.

Requirements: Node 20+, `gh` logged in (`gh auth status`), Linux for live runs.
No dependencies to install.

## Reviewer grounding (required)

Every Garnet-instrumented repository in `garnet-labs` carries the standard
reviewer kit on its default branch: manually recorded forks, harness replays,
and newly created repositories alike. Add the shared review instructions and
skill at creation, before the first recorded pull request. `ground` only adds
or updates Greptile, CodeRabbit and PR-Agent adapters when one of the five most
recently updated fork PRs contains output from the app. Existing configs for
unobserved apps are left alone and are not required for admission. This
configures instructions; it does not install reviewers or prove consumption.

```sh
node bin/replay.mjs ground --all --dry-run
node bin/replay.mjs ground <slug> --dry-run
node bin/replay.mjs ground <slug>    # one onboarding PR; merge it first
```

`--all` discovers non-archived organization repositories with a default-branch
`pull_request` workflow that uses `garnet-org/action`, directly or through a local
reusable workflow. It includes private and newly created non-fork repositories,
including ones without target ledgers. The inventory lists private repositories
and excludes action users without a PR recorder. This is static PR capability,
not proof a job ran: path filters, labels and job conditions still apply.
Each row counts `add`, `identical`, `grounded` (custom policy already carrying the
canonical paragraph), `merge`, and `conflict-manual`.

Custom policy is retained. Exact previous kit bytes are replaced with the
current kit. In customized files, one exact prior reviewer paragraph is replaced
in Markdown, CodeRabbit YAML, PR Agent TOML, or Greptile JSON; Markdown and JSON
without the paragraph use the existing safe append behavior. Ambiguous changes
and other YAML/TOML edits remain `conflict-manual`.
A `.greptile/` directory is grounded through `.greptile/rules.md`: the file is
added, the prior paragraph is replaced in place, or the canonical paragraph is
appended when no prior paragraph exists. A `.greptile` path that is not a
directory is `conflict-manual`. A manual conflict blocks the
entire repository's PR; no partial kit is written. An already-grounded kit
produces no PR. Non-dry runs record state through `saveTarget` when a target
exists; a proposed PR is pending until merged onto the default branch.

`setup` includes missing files and safe merges in its one onboarding commit. All
`live` entrypoints (slug, URL and local checkout) display and
requires default-branch grounding (emergency opt-out: `--allow-ungrounded`);
`verify` fails if the shared instructions or skill are missing, conflicting, or unreadable. The override
does not bypass verification. Each file may be the pinned bytes or contain the
canonical paragraph verbatim; a customized skill can retain the pinned skill's
workload guidance verbatim. CodeRabbit also needs
`knowledge_base.mcp.usage: enabled` (ordinary block YAML or JSON syntax).
Unsupported/ambiguous MCP syntax needs manual resolution; account-level MCP
installation is separate.

CodeRabbit reads configuration from the PR head. Ordinary onboarded replays
branch from the fork default branch and preserve its files while applying only
the selected change paths, so they inherit the kit unless that change edits it.
Upstream-based plans carry the approved fork guidance onto their base or first
commit; prepared and URL/local-checkout baselines include it on both states.
Repository-owned paragraph-grounded guidance is copied as-is, not replaced by
the kit. Replay changes touching these files are refused: merge reviewer policy
separately. `--allow-ungrounded` is an exceptional bypass of admission and this
automatic carry, not proof of head grounding.
Configure the hosted MCP connection in each reviewer's service where required;
fork onboarding enables CodeRabbit MCP usage without provisioning the account connection.
Private repositories use comment markers and inline guidance, not hosted MCP.

The source is `garnet-labs/garnet-runtime-review-mcp` at
`12ac3cc26c1adfc3e5f4b8d76a59e0d5fbdc4da0`. The four opt-in fork-testing files under
`examples/reviewers/fork-test/` plus `skills/garnet-runtime-review/SKILL.md` are vendored
byte-for-byte in `live/templates/reviewers/`; `source.json` records source paths
and SHA-256 hashes checked by the offline suite. Re-vendor intentionally:

```sh
node bin/vendor-reviewers.mjs /path/to/garnet-runtime-review-mcp <full-source-SHA>
npm test
```

The shared reviewer paragraph matches the source repository's `examples/reviewers/README.md`.
Fork onboarding preserves the vendored instructions and enables CodeRabbit MCP usage in the installed configuration.
Stage 2 reuses the kit for overlapping reviewer adapters and REVIEW.md.

```sh
git clone https://github.com/garnet-labs/garnet-replay && cd garnet-replay
npm test                      # offline regression suite
node bin/replay.mjs --help
```

## Public execution-profile lookup (`get_exec_profile`)

The hosted viewer also serves a public MCP endpoint, `https://garnet-replay.vercel.app/mcp`
(Streamable HTTP, no sign-in), with one read-only tool, `get_exec_profile`. Give it exactly one of:

- `pr`: a GitHub pull request; returns profiles bound to its current head and the App result bound to that head.
- `pkg`: an npm `name[@version]`; returns dependency replays that install it and its source CI at the release commit.
- `repo`: `owner/repo` (optional `runID`); returns the newest recorded run.

The result (`garnet.exec-profile/v1`) lists every execution chain from `lib/profile-reader.mjs`,
the rows needing review, `status` (`recorded`, `partial`, `no-profile`) and every `limits` gap.
It is a record, not a verdict. Install the agent skill:

```sh
npx skills add https://github.com/garnet-labs/garnet-replay/tree/main/skills/garnet-exec-profile
claude mcp add --transport http garnet-exec-profile https://garnet-replay.vercel.app/mcp
node bin/replay.mjs exec-profile --pr https://github.com/garnet-labs/claude-code-action/pull/2   # same lookup, CLI
```

## Start here: what the upstream already records

If the upstream's own CI already runs `garnet-org/action`, read its records
before replaying anything:

```sh
GH_TOKEN=$(gh auth token) node bin/replay.mjs upstream pnpm/pnpm --pr 16522
```

It lists every job of the pull request's pushes that ran a Garnet step (run,
attempt, action SHA, profile link, or "skipped: no authentication"), reads each
public profile, and tables workload destinations with the process lineage that
reached them, split into "every profile" and "some profiles". Read-only: no
fork, no ledger write, no comment; output in `out/<slug>/upstream-pr-<N>.{md,json}`.
These are observations: the profile names the ref it is bound to (pnpm's are
`refs/pull/N/merge`) and capture is undeclared, so `verify` never accepts them and they
never support "introduced by this change". Replay on the fork (below) only when
the question needs an exact-head before/after pair. The pnpm result:
[docs/pnpm-proof.md](docs/pnpm-proof.md).

## Current status

Latest state and the exact operator commands: [docs/state-2026-11-20.md](docs/state-2026-11-20.md).
Use the hosted `replay` workflow (GitHub-hosted runner) for third-party forks; the local `--work` paths are for Garnet-authored repositories only.
Hosted replays open new fork pull requests as drafts by default. With the
[Stage 2 mirror](docs/stage2.md) installed, the draft becomes ready when the
current change head passes `Garnet record ready` and its full record is mirrored.
To open ready immediately, set `draft=false` on both `prepare` and `start`.
This setting does not change the draft state of an existing pull request.

- Harness: all seven ladder commands, the `verify` share gate, identity and
  duplicate-admission guards, and the offline suite (`npm test`) are in place.
- Evidence: finalized, explicitly labelled best-effort records with no incomplete
  jobs can clear `replay verify` as scoped results, not complete capture. Merge-ref
  profiles need established executed-source linkage to the replay head. The
  [current-state checks](docs/state-2026-11-20.md#what-works) name the pairs for
  E2B#93 and litellm#153 (shareable), and nodejs-goof#4 (not shareable: session residue).
  Older batches with undeclared capture remain observations, not shareable exhibits.
- Walkthroughs for humans and agents (read evidence, hosted wizard, CLI,
  agent procedure, consumption, contributing): [docs/walkthroughs.md](docs/walkthroughs.md).
- Agents: follow [SKILL.md](SKILL.md); open interface gaps are listed in
  [docs/agent-interface.md](docs/agent-interface.md).
- Viewer: <https://garnet-replay.vercel.app>. With the hosted runner configured
  ([docs/workspace.md](docs/workspace.md#create-replays-from-the-hosted-viewer)),
  its wizard prepares and records a replay on the garnet-labs fork through the
  `replay` workflow; otherwise it is read-only.

Details and open requirements: [docs/ledger.md](docs/ledger.md).

## The ladder

Each stage answers one question and leaves one artifact in the target ledger
(`targets/<slug>.json`). A stage is done only when its own artifact exists.

| # | Stage | Command | Exit question |
|---|---|---|---|
| − | upstream | `replay upstream <owner/repo> --pr N` | Does the upstream already record this change, and what did its processes reach? |
| 0 | find | `replay find <owner/repo>` | Is there a review gap worth recording on a real change? |
| 1 | replay | `replay live <slug> …` | Does the record show new behavior on the fork? |
| 2 | card | `replay card <fork-pr-url>` | Would this have helped the review? |
| 3 | cohort | `replay cohort <slug> …` | What are the rates over 10–50 pull requests? |
| 4 | pilot | `replay consume <fork-pr-url>` · `replay harvest <slug>` | Did a reviewer or agent cite the head-bound record? What else did they say about it? |
| 5 | integration | `replay stage2 <slug>` | Does approve/escalate behavior change with the record present? |
| 6 | production | ledger-tracked | Do base→head records and policy run without an operator? |

`replay verify <pr-url>` is the evidence gate at any stage. It requires declared
complete capture, or a finalized App record labelled `best-effort`, with no
incomplete jobs, and an anonymous public report naming the exact repository,
run, profile, and PR head. A final comment or HTTP 200 alone is insufficient.
After the gate accepts the evidence, an independent cold read establishes whether the result helps a
reviewer. `replay status` shows local artifacts and the next command; it does
not certify either gate.

For proofs whose subject is the Devin loop itself, explicitly use
`replay verify <pr-url> --devin-loop`. This exempts only Devin identity terms
and hosts from residue scanning; all other residue and evidence checks remain.
The residue leg reports that this opt-in mode was applied. Ordinary PRs use
the default mode.

## Runbook

### Sort recorded changes before sharing

```sh
node bin/replay.mjs triage docs/triage-manifest.json --saved public/replays --out out/triage
node bin/replay.mjs card airbyte --pr 35 --assessments docs/triage-manifest.json
```

`triage` writes `rows.json` and `triage.md`, keeping the App result beside the
review classification. Changed hosts start as `needs-review`. An assessment of
`finding`, `noise`, or `constructed` names its reason and baseline/source links,
and binds to the head, compared commit, scope, and SHA-256 of the entire App
receipt. A same-head rerun invalidates that assessment when its receipt changes.
There is no hostname allowlist: a registry alias on one execution path says
nothing about a connection to that host from another process.

Finalized, current-head `nothing new` jobs can be `quiet-control`; best-effort
stays scoped. First records and job-coverage changes remain `recorded`, not
controls. Missing, partial, trimmed, stale, or unbound evidence is
`undeterminable`. Saved snapshots are inventoried in that category until a live
receipt revalidates them; authored teaching records stay `constructed`.

`--no-verify` is for research only and leaves every row unshareable. The default
runs the existing share gate; findings and controls need its acceptance to be shareable.
That acceptance must fingerprint the same receipt as the assessment; an update
between collection and verification leaves the older report unshareable.
Cards keep every quoted job and background row. The harness annotates its own
reports; the App's comment and comparison headline remain untouched.

See [the dated audit](docs/triage-2026-11-17.md) for the reviewed cases and limits.

```sh
export GH_TOKEN=$(gh auth token)
R="node bin/replay.mjs"

# 0. rank real pull requests on the upstream; candidate evidence only
$R find PostHog/posthog --slug posthog --fork garnet-labs/posthog --author 'app/dependabot' --limit 40

# 1a. replay a real upstream pull request onto the fork (default)
$R live posthog --pr 56732 --work ~/repos/posthog --dry-run     # read the plan first
$R live posthog --pr 56732 --work ~/repos/posthog

# 1b. or author a transition on the fork when no real pull request carries it (pnpm)
$R live posthog --dependency puppeteer --to 25.9.0 --package-dir nodejs --work ~/repos/posthog
$R live posthog --allow-build puppeteer --work ~/repos/posthog   # lockfile untouched: skip recorded, then allowed

# wait for the fork's workflow, then:
$R verify https://github.com/garnet-labs/posthog/pull/<N>       # share gate; run before anyone sees it
$R card   https://github.com/garnet-labs/posthog/pull/<N>       # out/posthog/pr-<N>-card.md
$R cohort posthog --from-observations --limit 20                # out/posthog/cohort-<k>.md
$R consume https://github.com/garnet-labs/posthog/pull/<N>      # reviewer/agent citation, receipts, check state
$R harvest posthog --limit 40                                   # consume every recorded fork pull request
$R stage2 posthog --dry-run                                     # evidence mirror + merge-safety gate
$R status posthog
```

To compare stored progress with GitHub, use `replay reconcile --all` (dry-run)
or `replay reconcile <slug> --apply` (local ledgers only). The board shows dated
shareability separately from recording; see [reconciliation](docs/reconcile.md).

Use `--first-commit <sha>` for a two-commit comparison of an earlier commit in
the upstream pull request with its head:

- commit 1 is the earlier upstream commit;
- commit 2 is the pull request head.

The Garnet comment on commit 2 compares it with commit 1, so "what changed" in the
record mirrors the change between those upstream states. To make that comparison
exist, `live` pushes commit 1 alone, opens the pull request, waits until commit 1
is recorded (45 min by default, `--wait-minutes N`), and only then pushes commit 2.
On an already aligned, onboarded default-branch path, an ordinary replay remains
one commit. The harness never posts comments; the fork's own recording workflow
does.

A fork that has no recording workflow gets one in commit 1. It runs on every pull
request of the fork, Dependabot's included, and needs no secret (OIDC). A fork
without `.github/dependabot.yml` gets a weekly one in the same commit, so the
fork's own dependency pull requests are recorded from then on.

## Rules the code enforces

- Writes go to the fork only. The upstream is a read-only remote with push disabled.
- No upstream URL, `owner/repo#N`, or bare `#N` in branch names, commits, titles,
  bodies, or rendered artifacts. No session or tool residue either.
- A pure replay on the aligned, onboarded path is one non-empty commit; pair,
  transition, and setup plans create exactly two non-empty commits.
- The exact upstream head is fetched by `refs/pull/N/head` and checked with
  `git cat-file`; a nearby commit is never substituted.
- One open pull request per logical change. The body carries opaque change and
  attempt identities; `live` reads the fork before any write, reuses the same
  branch, and refuses another branch claiming the same change.
- Every artifact names its pair: head SHA, compared SHA, version transition, and
  scope (`pr-base-to-head`, `immediate-parent-to-head`, `previous-recorded-head-to-head`).
- Missing, partial, stale, unbound, or varying evidence is `undeterminable`. It is
  never rendered as "unchanged".
- Finder output is candidate evidence. Only a recorded run says what ran.

Use `replay live <slug> --pr <N> --first-commit <sha>` to compare an earlier commit in that pull request with its head; commit 1 is the earlier tree and commit 2 the head, under `previous-recorded-head-to-head`. When the replay base has its own recorder, omit `--record-workflow`; passing it is refused rather than replacing the base's workflow with the fork's copy. On pnpm, TS CI chunk 2/3 is the only recorded leg; changes limited to `pnpm/` or `pnpr/` do not run TypeScript tests.

## Landing pull requests here

Open pull requests as drafts. Marking one ready for review is the approval signal; either Devin or a human may do this. The `auto-merge` workflow squash-merges a ready `devin/` pull request when all check runs and commit statuses are green and every review thread is resolved. A `CHANGES_REQUESTED` review blocks merging until that reviewer approves or the review is dismissed. Add the `hold` label to stop it from merging. Resolving a thread does not trigger another run; use `workflow_dispatch` or wait for a later check event. Branch protection on `main` requiring the `test` check is the backstop.

## Evidence contract

Every replay JSON carries `capture` (expected and recorded cells, executed SHA
verification, lineage gaps, final-record flag), `verdict` with reasons
(`new-behavior | unchanged | recorded | undeterminable`), `pair` (base, head, scope,
label, one printable line), `supersession` (head/base movement since the record),
and `claims`, each tagged `observed-runtime-behavior`, `comparison-result`,
`required-check-state`, `reviewer-consumption-evidence`, or `unsupported-claim`.
See [docs/contract.md](docs/contract.md).

## Open a pull request in Replay

Run `node bin/replay.mjs serve` and open `http://localhost:8787`. Paste a GitHub
pull request URL, or replace `github.com` in its URL with `localhost:8787`
(using `http://` locally). The PR opens at `/owner/repo/pull/number`.

Replay resolves saved evidence, reads current GitHub receipts on demand, and
offers a canonical dry-run preparation when a configured upstream PR has no
record. Use `serve --run-replays` to enable the explicit **Start replay on fork**
action after reviewing that plan. The local runner records both commits and runs
the canonical share gate before saving a completed result.

Saved-artifact browsing, target ledgers, and the advanced command composer live
under `/workspace`. The local server is single-user; the hosted viewer gates
writes behind an operator key and runs them on GitHub Actions.
See [docs/workspace.md](docs/workspace.md) for navigation, evidence semantics,
and the HTTP interface.

The public evidence viewer runs at <https://garnet-replay.vercel.app>
(`api/index.mjs` on Vercel, or `node server.mjs` on any Node host). It serves saved evidence and anonymous GitHub receipt lookups. With the hosted
runner configured, its wizard prepares and records replays through the `replay`
workflow ([setup](docs/workspace.md#create-replays-from-the-hosted-viewer));
otherwise it is read-only. See
[hosting](docs/workspace.md#host-the-public-evidence-viewer) for deployment limits.

## Supported ecosystems

Three layers, and only one of them is tied to a package manager:

| Layer | Scope | Where |
|---|---|---|
| Harness (`find`, `live --pr`, `card`, `verify`, `consume`, `status`, guards, evidence contract) | any language; reads commits, comments, and check runs | `lib/` |
| Injected recording workflow | Bun, npm, pnpm, Yarn, Cargo, Ruby (Bundler), uv, Go; one install command each | `INSTALL_COMMANDS` in `lib/replay-pr.mjs`, `live/templates/garnet-record.yml` |
| Constructed transitions (`--dependency … --to …`, `--allow-build …`) | pnpm only | `lib/replay-transition.mjs` |

Bun setup requires a root `package.json` with a pinned `packageManager` such as
`"bun@1.4.4"`; it records `bun install --frozen-lockfile`.

The transitions are pnpm only because they encode pnpm 10's build-script trust
decision (`ignoredBuiltDependencies` → `onlyBuiltDependencies`), which is what
makes the two commits two real states; other package managers have no equivalent
switch. `--allow-build` works on a dependency already in the lockfile and leaves
the lockfile as it is, so it also fits repositories whose trust policy or
release-age rule blocks a bump. When a fork already has its own recording
workflow, `live` uses it and records whatever that workflow runs; that workflow
belongs to the target, not to the harness. Anything outside the table is reported
as unsupported and the run stops before writing. See [docs/stage1.md](docs/stage1.md).

## Stage 2: the target's own workflow

`replay setup <slug>` installs recording, reviewer guidance, and the default-branch
PR-body mirror in one ready pull request. After `Garnet record ready` succeeds
and the full finalized record is in the body, the mirror posts one command per
head for CodeRabbit and Greptile, or Qodo when configured. Devin Review uses
its native check-gated rule instead. The mirror never runs pull request code.

`replay stage2 <slug>` also proposes the optional `garnet/merge-safety` gate
driven by `replay decide` and additional reviewer adapters. The mirror listens
to every recording workflow that can run on a dependency change
(`--record-workflow <path>` narrows to one); existing mirror files stop the plan
without `--replace-mirror`, and a fork workflow that already listens to
the same recorder stops it outright.
`replay consume` then reports whether anyone cited the head-bound record.
See [docs/stage2.md](docs/stage2.md).

`consume` counts one receipt per reviewer only if output for the current head
comes after the App's successful `Garnet record ready` check on that head and
cites it in runtime evidence prose or in the standalone `Garnet evidence:` line.
An unavailable line, profile link alone, earlier review, or configured app
without observed output does not count. Weaker signals still appear in the ledger
and `out/<slug>/pr-<N>-consume.json`. Historical counts without check timing
must be rechecked before advancing the ladder.

The strict cohort table is separate from diagnostic receipts. It counts only
fresh, automated citations with the exact head, outcome, comparison scope,
workload counts, and quoted names and addresses. No-run, skipped,
record-unavailable, and hand-prompted outcomes remain separate.

On Devin-authored PRs, GitHub may have no Devin Review output. Get the per-run
head and acceptance (or start) time from the Devin Review API, and the text from
`get_findings` for the same run. Normalize them into an array of
`{ "headSha": "<full SHA>", "acceptedAt": "<ISO timestamp>", "findingsText": "<reviewer findings text>" }`
objects, or use `startedAt` if acceptance time is unavailable. Then run
`replay consume <fork-pr-url> --devin-review-findings <json>`. The report
identifies those receipts as API findings and applies the same check and citation rules.
`replay harvest <slug>` runs `consume` over every fork pull request that carries a
record and writes `out/<slug>/consumption-harvest.md`. Each row carries a funnel
(delivered, visible, re-review requested, attention, grounded, observation, and how
each strong receipt arrived); `replay uat <slug> --pr N` adds the hand-read fields:
cold-read 0..5, decision impact, attribution, value hypothesis.

## Layout

```
bin/replay.mjs            command line
lib/commands.mjs          ladder commands: find, live, card, cohort, verify, consume, status, stage2
lib/observe.mjs           gap scoring for real pull requests (every point prints its reason)
lib/find.mjs              history-based transition finder
lib/replay-pr.mjs         real-PR replay planner and executor
lib/replay-transition.mjs pnpm transition planner (bump, then allow build scripts)
lib/evidence.mjs          capture, verdict, pair, supersession, claims
lib/upstream.mjs          read-only: profiles the upstream's own CI recorded for one pull request
lib/ledger.mjs            target ledgers: keyed row merge, file lock, atomic rename
lib/guards.mjs            fork-only, no-leak, vocabulary, residue, two-commit guards
lib/card.mjs · cohort.mjs · status.mjs · consume.mjs · verify.mjs · stage2.mjs
live/templates/           recording workflow and Stage 2 workflows
contract/vocab.json       banned vocabulary and residue terms (vendored from the testbed)
schema/                   execution-diff JSON schema
targets/                  one ledger per upstream repository
out/<slug>/               cards, cohort reports, bodies (generated, not committed)
```

Older surfaces stay: `known <pr-url>` turns an App comment into replay JSON,
`pair` builds a diff from two profiles, `serve` hosts the result pages,
`seed-from-corpus` and `seed-constructed` maintain `seeds/`.

## Docs

- [docs/state-2026-11-20.md](docs/state-2026-11-20.md): what works, what is scoped, exact operator commands.

- [docs/stage1.md](docs/stage1.md) — replay guide: choosing a candidate, both `live` modes, guards, waiting for the record
- [docs/stage2.md](docs/stage2.md) — target workflow integration and consumption evidence
- [docs/consumption-roadmap.md](docs/consumption-roadmap.md) — reviewer consumption across review agents: mechanism, roadmap, artifacts to maintain
- [docs/reviewer-readiness.md](docs/reviewer-readiness.md) — reviewer readiness ranking and golden path, updated after each fork proof round
- [docs/contract.md](docs/contract.md) — evidence fields and their semantics
- [docs/examples.md](docs/examples.md) — worked examples with real output
- [docs/pnpm-proof.md](docs/pnpm-proof.md) — pnpm already records; three candidate PRs, limits, and the App ask
- [docs/harness-audit.md](docs/harness-audit.md) — which commands are the core, which are optional, and the learning each guard keeps
- [docs/ledger.md](docs/ledger.md) — ship ledger: what is done, what is not
- [docs/agent-interface.md](docs/agent-interface.md) — what agents driving the CLI can rely on, and the gap list to an agent-grade tool
- [docs/fork-ci-hygiene.md](docs/fork-ci-hygiene.md) — which workflows stay on in replay forks and POCs, the 2026-09-23 cleanup, and how to undo it
- [docs/prospect-batch.md](docs/prospect-batch.md) — five-fork validation, exact evidence, limitations, and remaining work
- [docs/batch-2026-09-18.md](docs/batch-2026-09-18.md) — six ordinary changes, a three-change Dependabot sample, and thirteen harness gaps with code sites
- [.devin/skills/prospect-replays/SKILL.md](.devin/skills/prospect-replays/SKILL.md) — bounded batch orchestration
- [AGENTS.md](AGENTS.md) and [SKILL.md](SKILL.md) — how coding agents run this

## Status

The recording workflow template pins `garnet-org/action` to commit
`800806fc092862eab406a1e7fab048a3608cfbef` (release v2.6.1). `replay repin <slug>`
moves an existing fork's recording workflows to that pin with one routine commit
on the fork default branch (`--dry-run` prints the plan). Pull requests from other repositories receive
neither secrets nor OIDC tokens, so a fork-origin run degrades to a local,
best-effort record; the harness reports that as not recorded, not as unchanged.
Repository visibility and external publishing are decisions outside this code.

Use `replay fork owner/repo` when starting a new target; use `replay refresh slug`
when its fork has fallen behind upstream. Choose `--record instrument --job
workflow.yml/job` when the project already has a pull-request workflow and its
own install steps should be recorded; choose injected recording when a separate
recording workflow is clearer or the project has no suitable job.

For a reusable test workflow, select its callee job (for example
`--job _test-unit-base.yml/run` or `--job charts_tests.yml/publish`), not the
caller's `uses` job. Instrumentation preserves `workflow_call` and the test
commands; the caller must already grant OIDC and include the replay base in its
pull-request branch filters. It does not rewrite or enable the caller.
When a pure replay uses `--base-branch`, it carries the recorder callers and all
their local reusable workflows, transitively, from the fork's default branch.
These copies replace upstream callees or add them when absent upstream; shared
callees are carried only once. Cycles, remote job-level reusable calls, and
local reusable calls pinned with `@ref` are rejected; step-level actions remain
allowed. Reusable-callee instrumentation requires a carried caller that reaches
the callee, runs on pull-request synchronization for the replay base, and grants
OIDC on the calling job or at workflow level. Its local support workflows are
carried into the baseline commit and preserved across the change.
