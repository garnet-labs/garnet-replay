import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { fork as forkCommand } from "../lib/commands.mjs"
import { GARNET_ACTION_PIN, GARNET_ACTION_PIN_LABEL, executePlan, instrumentWorkflow, planRefresh, planReplay, recordingWorkflowFiles, renderPlan, renderRefreshPlan, trimWorkflowToJob } from "../lib/replay-pr.mjs"

const fixture = (name) => readFile(join("test/fixtures/workflows", name), "utf8")

test("instrumentWorkflow records reusable test jobs without changing their commands or failure policy", () => {
  for (const [file, job, commands] of [
    ["_test-unit-base.yml", "run", ["poetry install", "poetry run pytest ${TEST_PATH:?}"]],
    ["charts_tests.yml", "publish", ["poetry install", "poetry build", "poetry run pytest --verbose -x"]],
  ]) {
    const body = [
      "on:", "  workflow_call:", "permissions:", "  contents: read", "jobs:", `  ${job}:`,
      "    runs-on: ubuntu-latest", "    steps:", "      - uses: actions/checkout@v4",
      ...commands.map((command) => `      - run: ${command}`), "",
    ].join("\n")
    const result = instrumentWorkflow(body, { job })
    assert.match(result.content, /    permissions:\n      contents: read\n      id-token: write/)
    assert.ok(result.content.indexOf("actions/checkout@v4") < result.content.indexOf(`garnet-org/action@${GARNET_ACTION_PIN}`))
    assert.ok(result.content.indexOf(`garnet-org/action@${GARNET_ACTION_PIN}`) < result.content.indexOf("run: poetry install"))
    for (const command of commands) assert.ok(result.content.includes(`      - run: ${command}`))
    assert.doesNotMatch(result.content, /api_token|continue-on-error|pull_request:/)
    assert.deepEqual(recordingWorkflowFiles({
      "caller.yml": `on:\n  pull_request:\njobs:\n  tests:\n    uses: ./.github/workflows/${file}\n`,
      [file]: result.content,
    }), ["caller.yml"])
    assert.throws(() => instrumentWorkflow(result.content, { job }), /already runs garnet-org\/action/)
    assert.throws(() => instrumentWorkflow(body, { job: "absent" }), /workflow has no job absent/)
  }
})

test("reusable instrumentation rejects empty and dispatch-only workflows", () => {
  assert.throws(() => instrumentWorkflow("", { job: "test" }), /does not run on pull_request/)
  assert.throws(() => instrumentWorkflow("on:\n  workflow_dispatch:\njobs:\n  test:\n    steps:\n      - run: pytest\n", { job: "test" }), /does not run on pull_request/)
  assert.throws(() => instrumentWorkflow("on:\n  workflow_call:\njobs:\n  test:\n    uses: ./.github/workflows/other.yml\n", { job: "test" }), /reusable workflow caller/)
})

test("demo targets select the fork recorder and reusable chart-data-extractor job", async () => {
  const litellm = JSON.parse(await readFile("targets/litellm.json", "utf8"))
  const interpreter = JSON.parse(await readFile("targets/code-interpreter.json", "utf8"))
  assert.deepEqual(litellm.record, { mode: "fork-workflow" })
  assert.deepEqual(interpreter.record, { mode: "instrument", job: "charts_tests.yml/publish" })
  assert.equal(interpreter.upstream, "e2b-dev/code-interpreter")
  assert.equal(interpreter.fork, "garnet-labs/code-interpreter")
  assert.ok(litellm.workload.paths.includes("tests/test_litellm/litellm_core_utils/**"))
  assert.ok(interpreter.workload.paths.includes("chart_data_extractor/**"))
})

test("instrument mode preserves recording when a reusable callee changes", () => {
  const body = "on:\n  workflow_call:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: poetry run pytest\n"
  const baseline = instrumentWorkflow(body, { job: "test" })
  const head = instrumentWorkflow(body.replace("poetry run pytest", "poetry run pytest --verbose -x"), { job: "test" })
  const input = {
    slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
    baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: ".github/workflows/tests.yml", previous: null }],
    work: "/tmp/demo", record: "instrument", ecosystem: "pip", dependabotConfigured: true,
    instrument: {
      path: ".github/workflows/tests.yml", job: "test", content: baseline.content, headContent: head.content, changes: baseline.changes,
      workflowBodies: { ".github/workflows/caller.yml": "on:\n  pull_request:\npermissions:\n  id-token: write\njobs:\n  tests:\n    uses: ./.github/workflows/tests.yml\n" },
    },
  }
  const plan = planReplay(input)
  assert.equal(plan.steps.find((step) => step.id === "first-instrument").writeFileContent.content, baseline.content)
  assert.equal(plan.steps.find((step) => step.id === "change-instrument").writeFileContent.content, head.content)
  assert.equal(plan.steps.find((step) => step.id === "first-caller-0").writeFileContent.content, input.instrument.workflowBodies[".github/workflows/caller.yml"])
  assert.ok(plan.contextPaths.includes(".github/workflows/caller.yml"))
  assert.throws(() => planReplay({ ...input, instrument: { ...input.instrument, headContent: head.content.replace("workflow_call:", "workflow_dispatch:") } }), /must run on pull_request synchronize/)
  const caller = input.instrument.workflowBodies[".github/workflows/caller.yml"]
  function withCaller(body, extra = {}) {
    return { ...input, instrument: { ...input.instrument, workflowBodies: { ".github/workflows/caller.yml": body, ...extra } } }
  }
  for (const character of ["\u0085", "\u2028", "\r"]) {
    assert.throws(() => planReplay(withCaller(`name: x${character}hidden\n${caller}`)), /unsupported workflow character/)
  }
  assert.doesNotThrow(() => planReplay(withCaller(caller.replace(/\n/g, "\r\n"))))
  for (const trigger of ["pull_request:\n    types: [opened]", "pull_request:\n    types: []", "workflow_dispatch:"]) {
    assert.throws(() => planReplay(withCaller(caller.replace("pull_request:", trigger))), /carried caller on pull_request synchronize with id-token: write/)
  }
  for (const permissions of ["", "permissions: read-all\n", "permissions:\n  id-token: read\n", "permissions: {}\n", "permissions:\n  # id-token: write\n  contents: read # id-token: write\n"]) {
    assert.throws(() => planReplay(withCaller(caller.replace("permissions:\n  id-token: write\n", permissions))), /carried caller on pull_request synchronize with id-token: write/)
  }
  assert.throws(() => planReplay({ ...input, instrument: { ...input.instrument, workflowBodies: {} } }), /carried caller on pull_request synchronize with id-token: write/)
  assert.throws(() => planReplay({ ...input, instrument: {
    ...input.instrument,
    headContent: `${head.content}  remote:\n    uses: owner/repo/.github/workflows/extra.yml@main\n`,
  } }), /reusable uses must be local and unpinned/)
  for (const trigger of ["pull_request:", "pull_request:\n    types: [opened, synchronize]", "pull_request:\n    types:\n      - synchronize", "pull_request: { types: [synchronize] }"]) {
    assert.doesNotThrow(() => planReplay(withCaller(caller.replace("pull_request:", trigger))))
  }
  const jobPermissions = caller.replace("permissions:\n  id-token: write\n", "").replace("    uses:", "    permissions: { contents: read, id-token: write }\n    uses:")
  assert.doesNotThrow(() => planReplay(withCaller(jobPermissions)))
  assert.throws(() => planReplay(withCaller(caller.replace("    uses:", "    permissions: { contents: read }\n    uses:"))), /carried caller on pull_request synchronize with id-token: write/)
  assert.throws(() => planReplay(withCaller(caller.replace("pull_request:", "pull_request:\n    branches: [release]"))), /carried caller on pull_request synchronize with id-token: write/)
  assert.doesNotThrow(() => planReplay(withCaller(caller.replace("pull_request:", "pull_request:\n    branches: [main]"))))
  assert.throws(() => planReplay(withCaller(caller.replace("pull_request:", "pull_request:\n    paths: [unrelated/**]"))), /carried caller on pull_request synchronize with id-token: write/)
  assert.throws(() => planReplay({ ...input, changes: [...input.changes, { path: ".github/workflows/caller.yml", previous: null }] }), /change edits a carried reusable caller/)

  const nested = "on:\n  workflow_call:\njobs:\n  tests:\n    uses: ./.github/workflows/tests.yml\n"
  const nestedCaller = caller.replace("workflows/tests.yml", "workflows/nested.yml")
  const nestedInput = withCaller(nestedCaller, { ".github/workflows/nested.yml": nested })
  const nestedPlan = planReplay(nestedInput)
  assert.equal(nestedPlan.steps.find((step) => step.id === "first-caller-1").writeFileContent.content, nested)
  assert.throws(() => planReplay(withCaller(nestedCaller, {
    ".github/workflows/nested.yml": nested.replace("  workflow_call:", "  workflow_call:\npermissions:\n  contents: read"),
  })), /carried caller on pull_request synchronize with id-token: write/)
})

test("instrumentWorkflow adds the sensor after checkout with matrix gating and permissions", async () => {
  const body = await fixture("continuedev_continue-cli-pr-checks.yml")
  const result = instrumentWorkflow(body, { job: "test" })
  const start = result.content.indexOf("  test:")
  const end = result.content.indexOf("\n  lint:", start + 4)
  const job = result.content.slice(start, end < 0 ? undefined : end)
  assert.ok(job.includes(`- uses: garnet-org/action@${GARNET_ACTION_PIN} # ${GARNET_ACTION_PIN_LABEL}`))
  assert.match(job, /if: runner\.os == 'Linux'/)
  assert.match(job, /job_index: \$\{\{ strategy\.job-index \}\}/)
  assert.match(job, /runs-on: \$\{\{ matrix\.os \}\}\n    permissions:\n      contents: read\n      id-token: write/)
  assert.equal(result.content.slice(0, start), body.slice(0, start))
})

test("instrumentWorkflow inserts permissions after the multiline Sentry runner value", () => {
  const runsOnValue = [
    "    runs-on:",
    "      namespace-profile-sentry-javascript;overrides.cache-tag=sentry-javascript${{ github.event_name == 'pull_request'",
    "      && '-pr' || '' }}",
  ].join("\n")
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    ...runsOnValue.split("\n"),
    "    timeout-minutes: 15",
    "    steps:",
    "      - run: echo test",
    "",
  ].join("\n")
  const result = instrumentWorkflow(body, { job: "test" })
  const expected = [
    runsOnValue,
    "    permissions:",
    "      contents: read",
    "      id-token: write",
    "    timeout-minutes: 15",
  ].join("\n")

  assert.ok(result.content.includes(runsOnValue))
  assert.ok(result.content.includes(expected))
})

test("instrumentWorkflow inserts permissions after a block-sequence runner value", () => {
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on:",
    "      - ubuntu-latest",
    "      - self-hosted",
    "    timeout-minutes: 15",
    "    steps:",
    "      - run: echo test",
    "",
  ].join("\n")
  const result = instrumentWorkflow(body, { job: "test" })
  const expected = [
    "    runs-on:",
    "      - ubuntu-latest",
    "      - self-hosted",
    "    permissions:",
    "      contents: read",
    "      id-token: write",
    "    timeout-minutes: 15",
  ].join("\n")

  assert.ok(result.content.includes(expected))
})

test("instrumentWorkflow keeps permissions immediately after a single-line runner", () => {
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "",
    "    steps:",
    "      - run: echo test",
    "",
  ].join("\n")
  const result = instrumentWorkflow(body, { job: "test" })
  const expected = [
    "    runs-on: ubuntu-latest",
    "    permissions:",
    "      contents: read",
    "      id-token: write",
    "",
    "    steps:",
  ].join("\n")

  assert.ok(result.content.includes(expected))
})

test("instrumentWorkflow finds steps after adding permissions to a job with services", () => {
  const actionLine = `      - uses: garnet-org/action@${GARNET_ACTION_PIN} # ${GARNET_ACTION_PIN_LABEL}`
  for (const hasPermissions of [false, true]) {
    const bodyLines = [
      "on:",
      "  pull_request:",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      ...(hasPermissions ? ["    permissions:", "      contents: read"] : []),
      "    services:",
      "      postgres:",
      "        image: postgres:14",
      "        ports:",
      "          - 5432:5432",
      "    steps:",
      `      - uses: actions/checkout@${"a".repeat(40)} # v3`,
      "        with:",
      "          persist-credentials: false",
      "      # set up Python for the test job",
      `      - uses: actions/setup-python@${"b".repeat(40)}`,
      "        with:",
      "          python-version: '3.11'",
      "      - run: pytest",
      "",
    ]
    const expectedLines = [
      "on:",
      "  pull_request:",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    permissions:",
      "      contents: read",
      "      id-token: write",
      "    services:",
      "      postgres:",
      "        image: postgres:14",
      "        ports:",
      "          - 5432:5432",
      "    steps:",
      `      - uses: actions/checkout@${"a".repeat(40)} # v3`,
      "        with:",
      "          persist-credentials: false",
      actionLine,
      "      # set up Python for the test job",
      `      - uses: actions/setup-python@${"b".repeat(40)}`,
      "        with:",
      "          python-version: '3.11'",
      "      - run: pytest",
      "",
    ]

    const body = bodyLines.join("\n")
    const result = instrumentWorkflow(body, { job: "test" })
    assert.equal(result.content, expectedLines.join("\n"))
    assert.equal(result.content.split("\n").filter((line) => line === actionLine).length, 1)
    assert.ok(result.content.indexOf(actionLine) > result.content.indexOf("          persist-credentials: false"))
    assert.ok(result.content.indexOf(actionLine) < result.content.indexOf("      # set up Python"))
    assert.ok(result.content.indexOf(actionLine) < result.content.indexOf("actions/setup-python"))
    assert.match(result.content, /runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      id-token: write/)
  }
})

test("instrumentWorkflow fails closed when no valid steps list is found", () => {
  for (const lines of [
    ["    steps:", "    - run: echo test"],
    ["    steps:", "    timeout-minutes: 15", "      - run: echo test"],
  ]) {
    const body = [
      "on:",
      "  pull_request:",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      ...lines,
      "",
    ].join("\n")
    assert.throws(() => instrumentWorkflow(body, { job: "test" }), /job test: cannot locate steps list/)
  }
})

test("instrumentWorkflow keeps insertion inside the steps block", () => {
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "    timeout-minutes: 15",
    "",
  ].join("\n")
  const result = instrumentWorkflow(body, { job: "test" })
  const actionLine = `      - uses: garnet-org/action@${GARNET_ACTION_PIN} # ${GARNET_ACTION_PIN_LABEL}`
  assert.ok(result.content.indexOf(actionLine) < result.content.indexOf("    timeout-minutes: 15"))
})

test("instrumentWorkflow replaces a literal runner without matrix gating", async () => {
  const body = await fixture("anomalyco_opencode-typecheck.yml")
  const result = instrumentWorkflow(body, { job: "typecheck", runsOn: "ubuntu-24.04" })
  assert.match(result.content, /runs-on: ubuntu-24\.04/)
  assert.doesNotMatch(result.content, /job_index:/)
  assert.doesNotMatch(result.content, /garnet-org\/action@[^\n]+\n\s+if: runner\.os/)
  assert.match(result.content, /permissions:\n\s+contents: read\n\s+id-token: write/)
})

test("instrumentWorkflow drops jobs and dangling needs", async () => {
  const body = await fixture("OpenHands_OpenHands-ci.yml")
  const result = instrumentWorkflow(body, { job: "test-and-build", dropJobs: ["live-e2e"] })
  assert.doesNotMatch(result.content, /^\s+live-e2e:/m)
  assert.match(result.content, /job_index: \$\{\{ strategy\.job-index \}\}/)
  assert.doesNotMatch(result.content, /needs:\s*\[[^\]]*live-e2e/)
  assert.match(result.content, /test-and-build:[\s\S]*garnet-org\/action@[\s\S]*if: runner\.os == 'Linux'/)
})

test("trimWorkflowToJob preserves the selected workload and only its transitive prerequisites", () => {
  const header = "name: CI\non: [push, pull_request]\njobs:\n"
  const setup = "  setup:\n    uses: ./.github/workflows/setup.yml\n"
  const build = "  build:\n    needs: 'setup' # required\n    steps:\n      - run: pnpm build\n"
  const cache = "  cache:\n    needs: [setup]\n    steps:\n      - run: pnpm cache\n"
  const node = "  node:\n    needs: # required\n      - build\n      # cache is shared across shards\n      - \"cache\"\n    if: needs.build.outputs.enabled == 'true'\n    strategy:\n      matrix:\n        node: [22, 24]\n    steps:\n      - run: pnpm test\n"
  const unrelated = "  e2e:\n    needs: [build, node]\n    steps:\n      - run: pnpm e2e\n"
  const expected = header + setup + build + cache + node
  assert.equal(trimWorkflowToJob(header + setup + unrelated + build + cache + node + unrelated.replace("e2e:", "rollup:"), "node"), expected)
  assert.throws(() => trimWorkflowToJob(expected.replace("needs: [setup]", "needs: [missing]"), "node"), /workflow has no job missing/)
  assert.throws(() => trimWorkflowToJob(expected.replace("needs: [setup]", "needs: *shared"), "node"), /unsupported needs entry/)
})

test("instrumentWorkflow handles the remaining workflow fixtures", async () => {
  for (const [name, job] of [
    ["modelcontextprotocol_servers-python.yml", "test"],
    ["langchain-ai_open-swe-ci.yml", "unit-tests"],
  ]) {
    const result = instrumentWorkflow(await fixture(name), { job })
    assert.match(result.content, new RegExp(`${job}:[\\s\\S]*garnet-org/action@`))
    assert.match(result.content, /contents: read/)
    assert.match(result.content, /id-token: write/)
    assert.ok(result.content.indexOf("actions/checkout") < result.content.indexOf("garnet-org/action@"))
  }
})

test("instrumentWorkflow rejects invalid requests", async () => {
  const body = await fixture("continuedev_continue-cli-pr-checks.yml")
  assert.throws(() => instrumentWorkflow(body, { job: "missing" }), /workflow has no job missing/)
  const once = instrumentWorkflow(body, { job: "test" })
  assert.throws(() => instrumentWorkflow(once.content, { job: "test" }), /already runs garnet-org\/action/)
  assert.throws(() => instrumentWorkflow(body.replace(/pull_request:/g, "workflow_dispatch:"), { job: "test" }), /does not run on pull_request/)
  assert.throws(() => instrumentWorkflow(body, { job: "test", dropJobs: ["missing"] }), /workflow has no job missing/)
})

test("planReplay instrument mode writes the selected workflow and uses its path filter", () => {
  const workflow = "on:\n  pull_request:\n    paths:\n      - src/**\njobs:\n  test:\n    runs-on: ubuntu-latest\n"
  const instrument = { path: ".github/workflows/ci.yml", content: workflow, changes: ["test: permissions contents: read, id-token: write"], job: "test" }
  const plan = planReplay({
    slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
    baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: "src/index.js", previous: null }],
    work: "/tmp/demo", record: "instrument", ecosystem: null, instrument, dependabotConfigured: true,
  })
  assert.deepEqual(plan.contextPaths, [instrument.path])
  assert.ok(plan.steps.some((step) => step.writeFileContent?.file.endsWith(instrument.path)))
  assert.deepEqual(plan.recordFilters, { [instrument.path]: ["src/**"] })
  assert.match(renderPlan(plan), /record: \.github\/workflows\/ci\.yml job test runs under the Garnet sensor from commit 1/)
  assert.throws(
    () => planReplay({
      slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
      baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: "docs/x.md", previous: null }],
      work: "/tmp/demo", record: "instrument", ecosystem: null, instrument, dependabotConfigured: true,
    }),
    /the fork's recording workflows run only when src\/\*\* change; commit 2 touches none of them/,
  )
  const selfReferencing = planReplay({
    slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
    baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: "docs/x.md", previous: null }],
    work: "/tmp/demo", record: "instrument", ecosystem: null,
    instrument: { ...instrument, content: workflow.replace("src/**", ".github/workflows/ci.yml"), workflowInventory: [{ path: ".github/workflows/ci.yml", jobs: ["test"], paths: [".github/workflows/ci.yml"] }] },
    dependabotConfigured: true,
  })
  assert.deepEqual(selfReferencing.recordFilters, { [instrument.path]: [".github/workflows/ci.yml"] })
  assert.throws(
    () => planReplay({
      slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
      baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: ".github/workflows/ci.yml", previous: null }],
      work: "/tmp/demo", record: "instrument", ecosystem: null,
      instrument: { ...instrument, workflowInventory: [{ path: ".github/workflows/ci.yml", jobs: ["test"], paths: ["src/**"] }] },
      dependabotConfigured: true,
    }),
    /the change edits \.github\/workflows\/ci\.yml; pick another workflow\/job or another change[\s\S]*pull_request workflow choices:[\s\S]*test: edits-workflow=yes, path-reachable=no/,
  )
})

test("instrumentWorkflow handles scalar and flow permissions", () => {
  const scalar = instrumentWorkflow(
    "on:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    permissions: read-all\n    steps:\n      - run: echo test\n",
    { job: "test" },
  )
  assert.match(scalar.content, /permissions:\n      contents: read\n      id-token: write/)
  assert.doesNotMatch(scalar.content, /permissions: read-all/)

  const flow = instrumentWorkflow(
    "on:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    permissions: { contents: read, packages: write }\n    steps:\n      - run: echo test\n",
    { job: "test" },
  )
  assert.match(flow.content, /permissions:\n      contents: read\n      packages: write\n      id-token: write/)
})

test("instrument mode keeps the same recording step across a workflow version bump", () => {
  const before = "on:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: oven-sh/setup-bun@v2\n        with:\n          bun-version: 1.2.12\n      - run: bun install && bun test\n"
  const after = before.replace("bun-version: 1.2.12", "bun-version: 1.4.4")
  const options = { job: "test", apiUrl: "https://dev-api.garnet.ai" }
  const baseline = instrumentWorkflow(before, options)
  const changed = instrumentWorkflow(after, options)
  assert.equal(changed.content, baseline.content.replace("bun-version: 1.2.12", "bun-version: 1.4.4"))
  const input = {
    slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
    baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: ".github/workflows/ci.yml", previous: null }],
    work: "/tmp/demo", record: "instrument", ecosystem: "bun", dependabotConfigured: true,
    instrument: { path: ".github/workflows/ci.yml", job: "test", content: baseline.content, headContent: changed.content, changes: baseline.changes },
  }
  const plan = planReplay(input)
  const first = plan.steps.find((step) => step.id === "first-instrument")
  const head = plan.steps.find((step) => step.id === "change-instrument")
  assert.equal(first.writeFileContent.content, baseline.content)
  assert.equal(head.writeFileContent.content, changed.content)
  assert.ok(plan.steps.indexOf(head) > plan.steps.findIndex((step) => step.id === "change-head"))
  assert.ok(plan.steps.indexOf(head) < plan.steps.findIndex((step) => step.id === "change-add"))
  assert.match(head.writeFileContent.content, /api_url: "https:\/\/dev-api.garnet.ai"/)
  assert.throws(() => instrumentWorkflow(after.replace("  test:", "  renamed:"), options), /has no job test/)
  assert.throws(() => instrumentWorkflow(after.replace("pull_request:", "workflow_dispatch:"), options), /does not run on pull_request/)
  assert.throws(() => planReplay({ ...input, instrument: { ...input.instrument, headContent: changed.content.replace("  pull_request:", "  pull_request:\n    paths: [unrelated/**]") } }), /excludes the replay paths/)
  for (const filter of ["paths-ignore: ['**']", "paths-ignore:\n      - '**'", "paths-ignore: [.github/**]"]) {
    assert.throws(() => planReplay({ ...input, instrument: { ...input.instrument, headContent: changed.content.replace("  pull_request:", `  pull_request:\n    ${filter}`) } }), /excludes the replay paths/)
  }
  assert.doesNotThrow(() => planReplay({ ...input, instrument: { ...input.instrument, headContent: changed.content.replace("  pull_request:", "  pull_request:\n    paths-ignore: [docs/**]") } }))
  assert.throws(() => planReplay({ ...input, firstPaths: [input.instrument.path] }), /--first cannot include the selected recording workflow/)
  assert.doesNotThrow(() => planReplay({ ...input, changes: [...input.changes, { path: "package.json", previous: null }], firstPaths: ["package.json"] }))
  for (const trigger of ["  pull_request:\n    types: [opened]", "  pull_request:\n    types:\n      - opened", "  pull_request: { types: [opened] }", "  pull_request:\n    types: []"]) {
    assert.throws(() => planReplay({ ...input, instrument: { ...input.instrument, headContent: changed.content.replace("  pull_request:", trigger) } }), /must run on pull_request synchronize/)
  }
  for (const trigger of ["  pull_request: # default events", "  pull_request:\n    types: [opened, synchronize]", "  pull_request:\n    types:\n      - opened\n      - synchronize", "  pull_request: { types: [synchronize] }", "  pull_request:\n    types: ['synchronize'] # updates"]) {
    assert.doesNotThrow(() => planReplay({ ...input, instrument: { ...input.instrument, headContent: changed.content.replace("  pull_request:", trigger) } }))
  }
})

test("instrumentWorkflow dev API input is tokenless and rejects unsafe URL values", async () => {
  const body = await fixture("continuedev_continue-cli-pr-checks.yml")
  const result = instrumentWorkflow(body, { job: "test", apiUrl: "https://dev-api.garnet.ai" })
  assert.match(result.content, /job_index: \$\{\{ strategy.job-index \}\}/)
  assert.match(result.content, /api_url: "https:\/\/dev-api.garnet.ai"/)
  assert.doesNotMatch(result.content, /api_token:/)
  for (const apiUrl of ["http://dev-api.garnet.ai", "https://user:pass@dev-api.garnet.ai", "https://dev-api.garnet.ai?key=value", "https://dev-api.garnet.ai#fragment", "bad\ninput"]) {
    assert.throws(() => instrumentWorkflow(body, { job: "test", apiUrl }))
  }
})

test("instrumentWorkflow rejects reusable workflow callers", () => {
  const body = "on:\n  pull_request:\njobs:\n  test:\n    uses: ./.github/workflows/reusable.yml\n"
  assert.throws(
    () => instrumentWorkflow(body, { job: "test" }),
    /job test has no steps \(reusable workflow caller\); instrument the called workflow instead/,
  )
})

test("instrumentWorkflow rewrites quoted and commented needs", () => {
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  drop:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo drop",
    "  keep:",
    "    needs: [\"drop\", test] # gate",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo keep",
    "  scalar:",
    "    needs: 'drop' # scalar gate",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo scalar",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo test",
    "",
  ].join("\n")
  const result = instrumentWorkflow(body, { job: "test", dropJobs: ["drop"] })
  assert.match(result.content, /needs: \[test\]/)
  assert.doesNotMatch(result.content, /needs:.*drop/)
})

test("instrumentWorkflow fails closed on an unrecognised dropped-job needs line", () => {
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  drop:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo drop",
    "  keep:",
    "    needs: [drop",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo keep",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo test",
    "",
  ].join("\n")
  assert.throws(() => instrumentWorkflow(body, { job: "test", dropJobs: ["drop"] }), /cannot rewrite needs referencing dropped job drop/)
})

test("instrumentWorkflow inserts after the last checkout step", () => {
  const body = [
    "on:",
    "  pull_request:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo before",
    "      - name: Checkout",
    "        uses: actions/checkout@v4",
    "      - run: echo after",
    "",
  ].join("\n")
  const result = instrumentWorkflow(body, { job: "test" })
  assert.ok(result.content.indexOf("actions/checkout@v4") < result.content.indexOf("garnet-org/action@"))
  assert.ok(result.content.indexOf("garnet-org/action@") < result.content.indexOf("echo after"))
})

test("planReplay instrument mode skips unsupported Dependabot ecosystems", () => {
  const plan = planReplay({
    slug: "demo", upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", upstreamPr: 1,
    baseSha: "a".repeat(40), headSha: "b".repeat(40), changes: [{ path: "bun.lock", previous: null }],
    work: "/tmp/demo", record: "instrument", ecosystem: "bun",
    instrument: { path: ".github/workflows/ci.yml", content: "on:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n", changes: [], job: "test" },
    dependabotConfigured: false,
  })
  assert.equal(plan.dependabotAdded, true)
  assert.ok(plan.steps.some((step) => step.writeFileContent?.file.endsWith(".github/dependabot.yml")))
})

test("planRefresh creates guarded fetch, merge, push, and distance steps", () => {
  const plan = planRefresh({ upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", work: "/tmp/demo" })
  assert.deepEqual(plan.steps.map((step) => step.id), ["clone-fork", "verify-origin", "remote-upstream", "remote-upstream-url", "verify-upstream-url", "remote-upstream-nopush", "fetch-upstream", "refresh-before", "refresh-branch", "refresh-merge", "refresh-push", "refresh-after"])
  assert.deepEqual(plan.steps.find((step) => step.id === "refresh-merge").args.slice(4, 6), ["-m", "Merge upstream main"])
  assert.equal(plan.steps.find((step) => step.id === "refresh-push").target, "garnet-labs/demo")
  assert.match(renderRefreshPlan(plan), /git clone https:\/\/github\.com\/garnet-labs\/demo\.git/)
})

test("planRefresh guards reused worktrees and upstream URL", async () => {
  const plan = planRefresh({ upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main", work: "/tmp/demo", workExists: true })
  assert.ok(plan.steps.some((step) => step.id === "verify-worktree"))
  await assert.rejects(
    executePlan(plan, {
      exec(command, args) {
        if (args.includes("get-url") && args.includes("upstream")) return "https://github.com/owner/other.git"
        if (args.includes("get-url") && args.includes("origin")) return "https://github.com/garnet-labs/demo.git"
        return ""
      },
    }),
    /upstream URL .* does not match/,
  )
  await assert.rejects(
    executePlan(plan, {
      exec(command, args) {
        if (args.includes("get-url") && args.includes("upstream")) return "https://git-manager.devin.ai/proxy/github.com/owner/demo.git"
        if (args.includes("get-url") && args.includes("origin")) return "https://github.com/garnet-labs/demo.git"
        if (args.includes("rev-list")) return "1 0"
        if (args.includes("status")) return " M README.md"
        return ""
      },
    }),
    /checkout at \/tmp\/demo has uncommitted changes/,
  )
})

test("fork command refuses existing targets and polls the new fork", async () => {
  const calls = []
  let lookup = 0
  const result = await forkCommand(["owner/demo"], {
    exec(command, args) {
      calls.push([command, args])
      if (args[0] === "api") {
        lookup += 1
        if (lookup === 1) throw new Error("gh: Not Found (HTTP 404)")
        return JSON.stringify({ default_branch: "main" })
      }
      return ""
    },
    sleep: async () => {},
    log: () => {},
  })
  assert.deepEqual(result, { upstream: "owner/demo", fork: "garnet-labs/demo", defaultBranch: "main" })
  assert.deepEqual(calls[1], ["gh", ["repo", "fork", "owner/demo", "--org", "garnet-labs", "--clone=false", "--default-branch-only"]])
})

test("refresh merge conflicts abort and report conflicted paths", async () => {
  const calls = []
  const plan = {
    mode: "refresh", fork: "garnet-labs/demo", work: "/tmp/demo",
    steps: [{ id: "refresh-merge", kind: "write-local", onError: "refresh-merge", cmd: "git", args: ["-C", "/tmp/demo", "merge", "--no-edit", "upstream/main"] }],
  }
  await assert.rejects(
    executePlan(plan, {
      exec(command, args) {
        calls.push([command, args])
        if (args.includes("merge")) throw new Error("conflict")
        if (args.includes("--diff-filter=U")) return "package.json\nsrc/index.js\n"
        return ""
      },
    }),
    /merge conflict in package\.json, src\/index\.js/,
  )
  assert.ok(calls.some(([, args]) => args.includes("merge") && args.includes("--abort")))
})
