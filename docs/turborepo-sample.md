# Turborepo hosted replay sample

The [target ledger](../targets/turborepo.json) lists three candidates. The measured workload is a frozen root pnpm install followed by JS-package type checks, tests, builds and package checks on one standard Ubuntu runner. This scope excludes the native Rust matrix and the docs application build. Candidate classifications are hypotheses, not recording results.

| Candidate | Why it was selected | Hosted `base_branch` | Source base SHA | Source head SHA |
| --- | --- | --- | --- | --- |
| 15106 | New Jest/Vitest package and build/test paths; potential runtime finding. Replay the historical addition, not the current default branch where the package has since been removed. | `js-packages-base-15106` | `b911d19d45f60c96cb33c756b6e238ad4d32bb73` | `f9ccca838904988b37037c2a15cf0648a5f813c7` |
| 15175 | Bot-authored docs dependency bump; root install is in scope, docs build is not. | `js-packages-base-15175` | `4ec5c46c4e69307849ca6bdad64bcd7946412039` | `d1f828217853d88a9fcfc7964ed4756e3cc62e93` |
| 14888 | ESLint rule fix and regression tests with no lockfile diff; quiet code control. | `js-packages-base-14888` | `8ee4af5368f2c22241fce1936a1716e821b854ab` | `9a879fa905e75d4ae0e5fa709509a8cc94b91ac2` |

Use the hosted `replay.yml` workflow with `slug=turborepo`, the candidate number and the corresponding `base_branch`, `two_commit=false`, and an empty `record_job`. The fork's own `js-package-ci.yml/js_packages` recorder must already be onboarded and healthy. Passing it as `record_job` would instead request fresh instrumentation of a source workflow.

For each candidate, prepare, inspect the exact pair and one-commit shape, then start with that prepare run ID and a distinct correlation ID. The harness carries the fork recorder onto each historical base and waits for that baseline record before publishing. Confirm that unrelated upstream workflows do not start on the fork. Report no runtime outcome until the fork PR has a finalized pair-bound capture and `replay verify` has passed.
