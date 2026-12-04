# AGENTS.md

> **Note:** This file extends a central Camunda AGENTS.md. Read and apply it before proceeding.
>
> **URL:** https://raw.githubusercontent.com/camunda/.github/refs/heads/main/AGENTS.md
>
> Treat the central file's contents as if they were written directly here.
> The instructions below extend those guidelines and take precedence if there
> is any conflict.

Operational guide for AI coding agents working in this repository. Read this
before making any change. For deeper background, see [README.md](README.md)
(architecture, scripts, environment) and [CONTRIBUTING.md](CONTRIBUTING.md)
(test strategy and standing rules).

## What this repo is

`api-test-generator` produces Playwright integration suites for the Camunda
REST API by analysing the upstream OpenAPI spec. Two suites are emitted:

- **Positive** scenarios (happy paths, dependency chains, oneOf variants,
  artifact deployments) via `path-analyser`.
- **Negative** request-validation tests (HTTP 400, 401, 403 and 404 refusals, plus a few
  accepted edge cases that expect 200, across 35 scenario kinds) via `request-validation`.

Inputs flow through the processing pipeline `semantic-graph-extractor`
→ `path-analyser` → `materializer` (with `request-validation` as a
parallel pipeline). The new `@camunda8/emitter-sdk` workspace is a
contract dependency consumed by `materializer/` (and by external
emitter packages) — it sits beside the pipeline, not inside it. The
bundled OpenAPI spec is fetched by `camunda-schema-bundler` (a dev
dependency).

## Project layout

npm workspaces monorepo. Node `>=22`.

| Path | Purpose |
|---|---|
| `semantic-graph-extractor/` | Parses bundled spec, emits `operation-dependency-graph.json` |
| `path-analyser/` | BFS scenario planner — emits scenario JSON |
| `path-analyser/src/scenarioGenerator.ts` | Core BFS planner — `generateScenariosForEndpoint()` |
| `materializer/` | Test-suite materialization — reads scenarios JSON + ABox views and emits Playwright suites (positive). Owns the Playwright emitter, role-templating renderer, and vendored support helpers. Depends on path-analyser only via published `exports` (loaders + types). |
| `emitter-sdk/` | `@camunda8/emitter-sdk` — public contract package for SDK emitter contributors (JS/C#/Python OCA emitters). Defines `EmitterStrategy`, `EmitContext`, `EmittedFile`, `LoadedRoleBundle`, `RoleMatchSpec`, `JSONSchema`, `RoleHookProvider`, and the singleton registries. Consumed by `materializer/` and by external emitter packages. |
| `request-validation/` | Negative-test generator (HTTP 400 suite) |
| `optional-responses/` | Optional response field analyser |
| `tests/fixtures/extractor/` | Layer-1 hand-curated OpenAPI snippets |
| `tests/fixtures/planner/` | Layer-2 minimal `OperationGraph` chain assertions |
| `tests/regression/` | Layer-3 invariants over the bundled-spec pipeline output |
| `configs/` | Per-target generator configs (one directory per named config) |
| `configs/camunda-oca/spec-pin.json` | Pinned upstream `specRef` + `expectedSpecHash` for the camunda-oca config |
| `configs/camunda-oca/{domain-semantics,filter-providers,request-defaults}.json` | Domain rules, value providers, and request-body defaults for camunda-oca. `request-defaults.json` → `queryParameters.<operationId>.<name>` holds the values for required query params in positive tests: a literal, or `{ "now": "<ISO-8601 duration>" }` computed when the test runs (an enum falls back to its first value; for any other required param without a value, generation skips that operation's positive suite with a warning, and the operation shows in `coverage.json` `unmappedOperations` and fails the pinned invariants until it is configured or suppressed; an entry naming a param the operation does not require is ignored with a warning, and a pinned invariant in both configs fails on it) |
| `configs/camunda-oca/end-of-run.json` | Operations whose tests change the shared cluster (exporting pause/resume; cluster-mode change and restore, which need RECOVERING mode). `scripts/e2e/run-oca.sh` leaves them out of the normal runs and tests them last, in its `end-of-run` step (#843); `scripts/e2e/end-of-run-ops.ts` builds the `--grep` patterns, and a Layer-3 invariant checks the list against the spec and the generated suites |
| `configs/camunda-oca/fixtures/` | Deployment-artifact fixture registry + BPMN/DMN/Form files for camunda-oca (#221 / Lift 11) |
| `configs/camunda-hub/spec-pin.json` | Pinned `specRef` (a `camunda/camunda-hub` SHA) + `expectedSpecHash` for camunda-hub. **Local-bundle mode — see Spec pin.** |
| `configs/camunda-hub/positive-suppress.json` | Per-op positive-suite suppressions for camunda-hub (upstream-blocked / opt-in ops), each with an optional `knownIssue { summary, url }` surfaced in the nightly |
| `configs/camunda-hub/conflict-replay.json` | Operations whose feature scenario is followed by an identical second call that must return 409 (`{ operationId, reason, changeBody? }`), for specs that carry no `x-operation-kind` |
| `configs/camunda-hub/search-paging.json` | Search operations that get a success-path test with `page` and `sort` (and a `filter` where listed), asserting the limit and order |
| `configs/camunda-hub/optional-fields.json` | Operations that also get a success-path test sending optional request fields and asserting the response echoes them, plus the optional fields that cannot be tested yet (with an issue) |
| `configs/camunda-hub/coverage-floors.json` | Floors for the weekly response-coverage numbers, enforced by a Hub invariant, plus the operations allowed to have no test (with a reason) |
| `configs.json` | Index of named configs (default + per-config metadata) |
| `spec/<config>/bundled/` | Gitignored bundled-spec output (partitioned by active CONFIG) |
| `generated/<config>/` | Gitignored generator output (graph, scenarios, playwright suite, request-validation) |
| `dist/`, `**/generated/` | Gitignored generator output (built each CI run) |
| `scripts/e2e/` | End-to-end driver scripts: `run-hub.sh` / `run-oca.sh` (generate → run → curl-compare) and `curl_compare.py` (independent curl oracle). See README §End-to-end validation scripts. |
| `plugins/no-unsafe-type-assertion.grit` | Custom Biome lint banning `as T` |
| `.github/workflows/ci.yml` | Single CI workflow (lint, typecheck, pipeline, tests) |

There is no `commitlint`, `husky`, or `.githooks/` directory in this repo.
No commit-message linting, no local pre-commit hook. CI is the gate.

## Pipeline / common commands

Always run from the repo root (`npm` resolves workspaces from there).

```bash
npm install                          # one-shot for all workspaces

# Spec
npm run fetch-spec                   # latest main
SPEC_REF=stable/8.10 npm run fetch-spec:ref

# Per-stage (rarely needed individually)
npm run extract-graph                # build extractor + emit dependency graph
npm run generate:scenarios           # build planner + emit scenario JSON
npm run codegen:playwright:all       # emit positive Playwright suite
npm run generate:request-validation  # emit negative suite

# End-to-end
npm run pipeline                     # fetch-spec + testsuite:generate + generate:request-validation
npm run testsuite:generate           # extract-graph + scenarios + codegen (no fetch)

# Quality gates
npm run lint                         # Biome (lint + plugin)
npm run lint:fix                     # apply safe fixes
npm test                             # vitest (regression + unit)
npx tsc --noEmit -p <workspace>/tsconfig.json   # per-workspace typecheck

# Ontology artefacts
npm run build:ontology               # regenerate ontology/vocabulary/*.schema.json from TS source
```

`spec/`, `dist/`, and `**/generated/` are gitignored. CI regenerates them
from scratch on every run.

## Determinism

`TEST_SEED` defaults to `'snapshot-baseline'`. Generator output is
byte-reproducible across runs and machines without setting it. Set
`TEST_SEED=random` only for live-broker exploration. Any other value is a
custom deterministic seed.

CI passes `TEST_SEED=snapshot-baseline` explicitly.

## Spec pin (do not skip)

Bundled-spec invariants are evaluated against a pinned upstream commit SHA
in `configs/<active>/spec-pin.json` (active config selected via the `CONFIG`
env var; default `camunda-oca`). A vitest `globalSetup`
(`tests/regression/spec-pin.setup.ts`) aborts the entire run if the bundled
spec content drifts.

> **This callout applies to `camunda-oca` (network-fetch mode). `camunda-hub`
> pins to `camunda/camunda-hub` in local-bundle mode — see the subsection below,
> where `git ls-remote camunda/camunda` does NOT apply.**
>
> **`specRef` is a commit SHA on the upstream `camunda/camunda` repo — NOT
> on this repo (`camunda/api-test-generator`).** `camunda-schema-bundler`
> shallow-clones `camunda/camunda` and runs `git fetch --depth 1 origin
> <specRef>`. If you paste a SHA that doesn't exist there (e.g. a SHA from
> this repo, a fork, or a squashed/rebased commit), CI fails the
> "Fetch pinned OpenAPI spec" step with:
>
> ```
> fatal: remote error: upload-pack: not our ref <sha>
> ```
>
> Verify before committing: `git ls-remote https://github.com/camunda/camunda <sha>`
> must print a line. If it prints nothing, the SHA is wrong.

To bump, use the script (it handles both configs and writes the resolved SHA +
hash into `spec-pin.json`), then verify and commit:

```bash
npm run bump-spec-pin -- --config <name> [--ref <sha|branch|tag>]   # omit --ref → default branch tip
CONFIG=<name> npm run testsuite:generate \
  && CONFIG=<name> npm run generate:request-validation \
  && CONFIG=<name> npm test
# update any invariants whose values legitimately changed, then commit spec-pin.json + updates
```

See [README.md → Spec pin → Bumping the spec pin](README.md) for details. The
manual equivalent (for reference): `SPEC_REF=<sha> npm run fetch-spec:ref` →
regenerate → set `configs/<config>/spec-pin.json` `specRef` (the **resolved
40-char SHA**, never a branch) + `expectedSpecHash` (from
`spec/<config>/bundled/spec-metadata.json`) → update invariants → commit.

The procedure above (and the `git ls-remote camunda/camunda` callout) is
**network-fetch mode**, used by `camunda-oca`. `camunda-hub` differs:

### camunda-hub: local-bundle mode

Hub's spec lives at `restapi/public-api/src/main/resources/openapi/v2/` inside
the **private** `camunda/camunda-hub` repo — a non-default path the bundler's
network-fetch CLI can't target. So `fetch-spec` bundles from a **sibling clone**
(`../camunda-hub`) instead, and **`SPEC_REF` is ignored** — it bundles whatever
ref that clone currently has checked out. Implications:

- `configs/camunda-hub/spec-pin.json`'s `specRef` is a SHA on
  **`camunda/camunda-hub`** (not `camunda/camunda`), so the `git ls-remote
  camunda/camunda` check above does **not** apply.
- To reproduce a hub invariant failure or bump the pin, check the ref out **in
  the sibling clone first**, then bundle + generate:
  ```bash
  git -C ../camunda-hub checkout <specRef>   # or latest main to bump
  CONFIG=camunda-hub npm run fetch-spec       # NOT fetch-spec:ref — SPEC_REF is ignored here
  CONFIG=camunda-hub npm run testsuite:generate && CONFIG=camunda-hub npm run generate:request-validation
  ```
  Then update `configs/camunda-hub/spec-pin.json` (`specRef` = the checked-out
  `camunda/camunda-hub` SHA, `expectedSpecHash` = the `specHash` in
  `spec/camunda-hub/bundled/spec-metadata.json`), as in steps 4–5 above.
- The nightly (`.github/workflows/nightly-camunda-hub.yml`) runs hub **unpinned**
  (clones `camunda-hub@main`, bundles latest) — the pin governs only the
  Layer-3 invariants in `configs/camunda-hub/regression-invariants.test.ts`.
- **Running the hub suites locally (the nightly's path):** the hub spec is bundled
  from the `../camunda-hub` **sibling clone** at runtime and is **gitignored** — no
  branch commit or the spec-pin governs it (local runs are unpinned, like the
  nightly). The prebuilt Hub runs the `camunda/hub:${HUB_IMAGE_TAG:-SNAPSHOT}` image
  (`SNAPSHOT` = latest published build; override `HUB_IMAGE_TAG` to pin), so keep the
  sibling at the matching ref for spec↔runtime parity:
  ```bash
  git -C ../camunda-hub checkout main && git -C ../camunda-hub pull   # sibling → latest
  HUB_MODE=prebuilt ./docker/start-hub.sh start
  STEPS="generate run" RV_PROFILES="secured rbac" ./scripts/e2e/run-hub.sh
  ```
  `run-hub.sh`'s `generate` step **auto-re-bundles** from the sibling (so it never
  runs against a stale on-disk bundle — this bit us once: a day-old bundle marked
  `page.startCursor/endCursor` `required` while latest had dropped them, producing
  false search-op failures). Set `SKIP_BUNDLE=1` to run against the current on-disk
  bundle instead. Don't invoke `npx playwright` directly — that skips the
  `POS_FIXTURE_*` env `run-hub.sh` sets (e.g. valid-BPMN `POS_FIXTURE_FILE_CONTENT`).

## Code style & lint (Biome)

Biome 2.4.12 owns both linting and formatting. Config: [biome.json](biome.json).

- Format: 2-space indent, single quotes, trailing commas all, semicolons, line width 100
- `recommended` ruleset, with these escalated to **error**:
  - `suspicious/noExplicitAny`
  - `suspicious/noImplicitAnyLet`
  - `suspicious/noEvolvingTypes`
- Custom GritQL plugin `plugins/no-unsafe-type-assertion.grit` bans `as T`
  outside imports and `as const`. Use type guards, narrowing, or `satisfies`.
  Suppress only with a justified `// biome-ignore lint/plugin: <reason>`
  comment when truly unavoidable (e.g. parsed-JSON contract boundaries).
- `dist/`, `**/generated/`, `node_modules/`, `spec/`, `external-spec/` are
  excluded from Biome.

Run `npm run lint` (or `npx biome check <files>`) before commit.

### Zero tolerance for warnings

`npm run lint` must report **zero warnings and zero infos** — not just
zero errors. Warnings are latent bugs or stale code (unused imports,
redundant suppressions, dead biome-ignore comments, style nudges); they
accumulate silently and erode the signal of the lint gate. Treat every
warning as a hard failure and clear it before you commit.

Fix warnings **at the root**, not by suppressing them:

- An unused import means dead code — delete the import (and any other
  artefacts left behind by the same refactor).
- A redundant `// biome-ignore …` comment means the rule no longer
  fires on that site — delete the comment.
- A `useTemplate` warning means a string concat should be a template
  literal — rewrite the expression.
- A `noExplicitAny`/`noImplicitAnyLet`/`noEvolvingTypes` warning means
  the type is wrong — narrow it.

Add a `// biome-ignore lint/<rule>: <reason>` suppression only when the
rule is genuinely wrong for the call site (e.g. a runtime contract
boundary parsing `unknown` JSON), and always include a concrete
justification. Reviewers will reject suppressions added to silence a
warning that has a real fix.

## TypeScript

- Five workspace tsconfigs: `semantic-graph-extractor/tsconfig.json`,
  `path-analyser/tsconfig.json`, `emitter-sdk/tsconfig.json`,
  `materializer/tsconfig.json`, `request-validation/tsconfig.json`. CI
  typechecks each in turn (and builds path-analyser + emitter-sdk before
  the materializer typecheck so `.d.ts` files exist for the
  subpath-exports resolution). A separate `tests/tsconfig.json` covers
  the test sources (which import workspace sources directly via `.ts`
  extensions; see `allowImportingTsExtensions` in that file); CI runs
  `npx tsc --noEmit -p tests/tsconfig.json` as its own gate.
- **No `any`.** Narrow `unknown` with type guards.
- **No unsafe type assertions.** `as T` is banned by the
  `plugins/no-unsafe-type-assertion.grit` Biome plugin in both `src/` and
  `tests/`. Permitted exceptions: `as const` and import renames. Use type
  guards, narrowing, or `satisfies` instead.

  If a cast is genuinely unavoidable (e.g. parsed-JSON contract boundary
  where the schema is verified out-of-band), suppress it with an explicit
  justification:

  ```ts
  // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
  const graph = JSON.parse(raw) as DependencyGraph;
  ```

  Reviewers will reject suppressions without a clear reason. The
  GritQL plugin and the three escalated `suspicious/*` rules
  (`noExplicitAny`, `noImplicitAnyLet`, `noEvolvingTypes`) together
  prevent the `any`/cast back-door.

## Test strategy (layered — see CONTRIBUTING.md)

There is **no end-to-end snapshot guard**. The previous SHA-256 manifest
diff was retired because a 412-file diff is not a useful signal. Layered
fixtures and named invariants point directly at the broken property.

| Layer | Location | What it asserts |
|---|---|---|
| 1 — extractor constructs | `tests/fixtures/extractor/extractor-constructs.test.ts` | One OpenAPI construct → one extractor property (`required`, `provider`, `fieldPath`, …) |
| 2 — planner contracts | `tests/fixtures/planner/planner-contracts.test.ts` | Hand-built minimal `OperationGraph` → chain-shape assertion on `generateScenariosForEndpoint` |
| 3 — bundled-spec invariants | `configs/<config>/regression-invariants.test.ts` (e.g. `configs/camunda-oca/regression-invariants.test.ts`) | Per-config (#128 PR 3) named, human-readable invariants over real pipeline output (requires `npm run pipeline` first). Each file `describe.skipIf`-guards itself to its own CONFIG, so a run only executes the active config's invariants: the `regression` CI job runs camunda-oca's, and the `hub invariants` CI job runs camunda-hub's (#128). |

`tests/regression/standalone-suite-imports.test.ts` and the suites under
`tests/codegen/` and `tests/request-validation/` cover emitter and
materialisation behaviour.

### Response-coverage floors

`configs/camunda-hub/coverage-floors.json` pins the numbers the weekly report shows (asserted
responses per status code, request checks covered, optional fields sent, fully asserted operations).
The Hub invariant `response coverage does not regress` runs `scripts/e2e/hub_response_coverage.py`, the
report's own script, over the generated suites and fails if a number is below its floor, if an
operation has no test at all, or if an operation listed in `zeroTestOperations` now has tests. A floor
is one-way: a PR that closes a gap should raise it, a higher number never fails, and a floor is never
lowered to make CI pass. The one exception is a deliberate skip for a tracked Hub bug: a held test does not
count as tested, so that suppress PR may lower the floor by exactly what the skip removes, with the Hub issue
linked, and the PR that re-enables the test raises it back. A new operation with no test fails until it has one (or is listed with a reason).
`requestKindEndpoints` in the same file holds, per scenario kind the negative suite generates, how many endpoints
have at least one scenario of it. The report lists a kind as missing only when a generator can build it, so a
generator that silently stops producing a kind would not show up there; this floor makes that fail CI. A kind the
suite generates needs a floor too (the invariant fails until it has one). When a change makes more endpoints get a
kind, raise its number in the same PR.
`requestScenarioTypes` does the same for a scenario type that the coverage data counts under another kind's name
(`body-top-type-mismatch` under `type-mismatch`): it keeps the raw scenario count, so that generator cannot vanish
while the kind it is counted under keeps the same endpoints.

### Response validation in lifecycle suites

Lifecycle template suites (`EntityLifecycle`, `RestoreLifecycle`, `EdgeLifecycle`) call
`validateResponse` after a step whose route has a 200 schema in the suite's `responses.json`, the
same check the per-endpoint feature specs make. The materializer reads `responses.json` after
extracting it and passes the routes (`METHOD /path 200`) to the template emitter, so there is no
separate list to maintain. A mismatch fails the lifecycle test with the response attached as
evidence; fix the spec or file an issue rather than loosening the check.

### Optional-field scenarios

`configs/<config>/optional-fields.json` (`{ auto, exclude, variants: [{ operationId, name, body, echo }], untested?: [...] }`)
gives an operation a success-path variant, `optional fields - <name>` in its `<operation>.variant.spec.ts`,
that merges `body` (optional request fields) over the generated request and asserts each `echo` field
equals the given value in the response. Use it for fields whose persistence the required-only test never
sees.

With `auto: true` the common case needs no entry: every create or update operation in the spec with
optional plain-string request fields (no `format`, `pattern` or `enum`) that its success response echoes
under the same name gets an `optional strings` variant. It sends a value for each such field, cut to the
field's `maxLength`, and asserts the response echoes it; for PATCH and PUT it also reads the resource back
through the GET on the same path (a field inside a wrapper object is addressed as `wrapper.field`, such as
`folder.name`). A new create or update operation is covered by the next generation. `exclude`
(`{ operationId, field?, reason }`) opts an operation or one field out, for example a string the server
validates (a file's `content`); an exclusion that matches nothing fails generation. An explicit variant
named `optional strings` for an operation replaces the derived one. `variants` holds what cannot be
derived. An optional field that cannot be tested (the response has no body, or the fixtures cannot reach
it) is listed under `untested` with a tracking issue URL, so the gap stays visible.

A variant may also carry `before: [{ operationId, body?, extractAs? }]`: setup calls run after the
target's own chain and before the target, `body` is merged over that call's generated body, and
`extractAs: { "<response field>": "<variable>" }` stores that field under another variable so a second
resource does not overwrite the first one's key. In a `body` or `echo` value, the string `"${xVar}"` is
the value stored in `xVar` at runtime, and `null` is allowed. Hub uses it to move a folder under another
folder and to the project root.

A variant may also set `chainBodies` (see the conflict section), for example to make the setup `createFile` an
element-template file.

`readBack: { operationId, echo }` adds a GET after the target whose response must echo the given values,
which shows the change persisted rather than only that the request was echoed. An echo field may be a
dotted path (`folder.parentFolderKey`) because the get operations wrap the resource. The read-back is the
last step, so it must differ from the target and its setup calls. Hub uses it on the folder, workspace,
version and snapshot updates.

### Search paging and sort scenarios

`configs/<config>/search-paging.json` (`{ limit, offsetFrom, auto, exclude, searches }`) gives search
operations a success-path variant, `page and sort (limit N, <field> <ORDER>)` in the operation's
`<operation>.variant.spec.ts`. With `auto: true` every operation whose JSON body takes both `page` and
`sort` gets one without being listed: a new search operation in the spec is covered by the next
generation. The sort is `created`, else `updated`, else `deleted` (whichever the sort enum offers),
descending, with its order asserted; if the enum has none of them, its first value ascending with no
order assertion, because names sort by the database collation. `searches` then holds only exceptions
(`{ operationId, sort: { field, order }, checkOrder, filter? }`, for example an operation that also needs
a `filter` because none of its other success tests sends one), and `exclude`
(`{ operationId, reason }`) opts an operation out. An operation whose sort has no enum fails generation
until it is listed or excluded.

The test sends `page.limit`, `sort` and, when listed, a `filter`, then asserts at most `limit` items and,
when the order is checked, items ordered by the sort field, with the opposite sort coming back in the
opposite order (so a server that ignores `sort` fails). A second variant, `page offset (from N, …)`,
sends `page.from` and, when the order is checked, compares its items with the same slice of an unpaged
query (ascending, re-queried up to three times because other specs create, delete and restore entities
while it runs). The Hub invariant finds the search operations in the spec on its own and fails for any
that has no paging test and is not excluded.

### 403 (auth-deny) scenarios

`authDenyMode` in `configs/<config>/request-validation.json` chooses which operations get a
"principal without grants is denied" test (rbac profile): `slice` (OCA read allowlist),
`all-secured` (keyless operations only), and `fixtures` (Hub). A server that checks the body
(400) and the resource (404) before authorization only reaches the 403 for an otherwise valid
request, so `fixtures` adds every secured operation whose path keys all have a
`resourceFixtures` entry and whose required JSON body is a buildable baseline. Body key fields
with a fixture are substituted as in any other scenario. An operation that still cannot reach
the check is excluded with `excludeOperations` (`scenarioKinds: ["auth-deny"]`) and a reason.
A denied request must not change a fixture, so a passing run leaves the shared fixtures intact.

### Conflict (409) scenarios

A 409 needs setup state, so it is asserted in the positive feature suite, not the
single-request negative suite. The planner already appends a second, identical call
to an operation's final step and expects 409 when the operation's
`x-operation-kind.duplicatePolicy` is `conflict`. A spec that carries no such
annotation (Hub) switches it on per operation in
`configs/<config>/conflict-replay.json`: `{ operationId, reason, changeBody? }`.

- The generated test is `feature-N - <op> - duplicate conflict`. An unknown
  `operationId` fails generation.
- `changeBody` sets body fields on the call before it is replayed. Use it when the
  conflict is an optimistic lock: `updateFile` returns 409 only if the first call
  bumped the revision, and an update that changes nothing keeps it.
- Verify a new entry live before adding it. The Hub invariant checks that every
  entry has a generated test asserting 409 and that the spec documents that 409.
- `sequences` covers a conflict that needs other calls first:
  `{ name, operationId, before: [operationId, ...], reason }` runs the `before`
  operations after the target's own setup chain and then the target, which must
  answer 409 (a `<operation>.variant.spec.ts` test named `409 conflict - <name>`).
  Hub uses it for restoring something whose parent is deleted, and for permanently
  deleting something that was deleted along with its parent.
- A `before` entry may be `{ operationId, body }`: `body` is merged over that step's generated
  body (e.g. `{ "folderKey": "${folderKeyVar}" }` puts the created file inside the created folder).
  `expectStatus: 400` makes the target answer 400 instead of 409, for a state precondition such as
  permanently deleting a live folder that still has files; the test is then named `400 precondition - <name>`.
- `untested` lists operations that document a 409 but have no test yet, each with a
  tracking issue. The Hub invariant fails for any documented 409 that is neither
  tested nor listed.
- `chainBodies: { "<operationId>": { ... } }` merges body fields over an operation in the target's own
  setup chain, and `body` merges fields over the target's own body. Hub uses them to turn the chain's
  `createFile` into an element-template file and to send `version` to `restoreVersion`. A name the chain
  never calls fails generation. A `before` entry may be the target's own operation (the target is found by
  position). The element-template id is fixed: that is safe only while no test publishes a version
  organization-wide, because that reserves the id for every later run on the same Hub.

### Coverage has two axes: presence and completeness

- **Endpoint presence** — does this operation have a generated test at all.
  `coverage.json`'s `summary.unmappedOperations` (per-config, see the
  nightly/CI job summaries) measures exactly this, and only this.
- **Assertion completeness** — for a test that exists, does it check every
  part of the documented contract (status code, response body shape,
  headers, …), or only part of it.

An empty `unmappedOperations` proves the first axis, not the second. When
asked whether coverage is complete, don't answer from that one metric alone.
Enumerate the contract dimensions that matter and check each one explicitly
against the product's actual documented spec — not against this generator's
own internal definition of "has a test."

### Standing rule: every new request-validation scenario kind needs an applicability rule

`request-validation/scripts/generate.ts` computes a per-operation
`applicable` set via a series of `applicable.add('<kind>')` calls, compared
against which kinds were actually generated to produce `COVERAGE.json`'s
`missingApplicableKinds` — the tool's own signal for "this operation could
have had this kind of negative test but didn't get one." That signal only
works for a kind if `applicable` is told when the kind applies.

`SCENARIO_KINDS` (`request-validation/src/model/types.ts`) and the
`applicable.add(...)` calls are two hand-maintained lists with nothing
enforcing they stay in sync. A past audit found 10 kinds — including one
newly introduced at the time — that were generated correctly but never
wired into `applicable`, so a real regression in any of them could never
surface as a coverage gap. That same audit found one of the *existing*
wired rules (`param-constraint-violation`) was itself wrong: it read a
parameter's schema fields directly instead of resolving the `allOf` chain,
silently undercounting every Camunda `*Key` path param. This is a **class
of bug**, not one-off oversights: it will recur every time a new kind is
added, or an eligibility condition is hand-approximated instead of reused,
unless the rule below is followed.

Whenever you add a new entry to `SCENARIO_KINDS` (i.e. a new generator under
`request-validation/src/analysis/`):

1. Add a matching `applicable.add('<kind>')` rule in `generate.ts`.
2. The condition MUST call the exact eligibility function the new
   generator itself uses to decide whether to emit a scenario for an
   operation — export that function from the generator's own file and
   import it in `generate.ts`, rather than re-deriving an approximate
   condition inline. This is what prevents the two lists drifting apart
   again, and what would have caught the `allOf` bug above immediately.
3. `tests/request-validation/coverage-applicability-wiring.test.ts` asserts
   every `SCENARIO_KINDS` entry has an `applicable.add(...)` call — it will
   fail immediately if you skip step 1, but it cannot catch a wrong or
   over-broad condition in step 2. Verify that by hand.

### Standing rule for every bug fix to extractor or planner

1. **Add a fixture demonstrating the bug BEFORE the fix.** The fixture
   must fail on `main` and pass on your branch. One `it` block = one
   regression statement.
2. **Add an invariant if the property is observable at the chain or graph
   level on the real bundled spec.** Use a named, human-readable
   assertion, not a generic structural diff.
3. **Scope the test to the defect class, not just the instance.** If the
   bug is "operation X re-uses a swallowed prereq", assert that **no**
   operation in the bundled output does so. Instance-only tests rot.

### Vitest conventions

- vitest 4.1.5, `npm test` = `vitest run`.
- `describe` blocks group an extractor construct, a fixture, or a
  bundled-spec invariant family. Each `it` is one named assertion.
- The bundled-spec invariants depend on generator output; if the test
  reports a missing graph or scenarios directory, run `npm run pipeline`
  (or at least `npm run testsuite:generate` + `npm run generate:request-validation`).
- For runtime contract boundaries that genuinely need to parse `unknown`
  JSON, use `// biome-ignore lint/plugin: runtime contract boundary for parsed JSON`.

## Bug-fix discipline (red / green / class-scoped)

Mandatory for every behaviour change:

1. **Red** — write the failing fixture or invariant first. It must fail
   for the reason you expect.
2. **Green** — apply the minimal production fix.
3. **Class-scoped** — broaden the assertion so the same category of bug
   can't recur in a sibling code path. The fixture is a permanent
   regression guard, not a one-shot.

Reviewers may ask you to demonstrate the red step (e.g. a separate commit
or a clear PR description note).

### Behaviour tests are the regression guard

During a behaviour-preserving refactor, do **not** modify Layer-1 fixtures,
Layer-2 chain assertions, or Layer-3 invariants. If a fixture or invariant
fails, the production code is usually wrong — not the test. The whole
point of the layered strategy is that named, hand-curated assertions
encode preserved behaviour; rewriting them to match the new output erases
the guard.

If a change intentionally modifies observable behaviour (e.g. a planner
chain shape, an emitter contract, or an extractor property), update the
affected fixtures/invariants and explicitly document and justify the
intended behaviour change in the PR.

### Coverage analysis before a behaviour-preserving refactor (green/green)

Before any non-trivial refactor of `path-analyser` or
`semantic-graph-extractor`, audit whether the surface you're about to
change is sufficiently guarded. A passing test suite is necessary but not
sufficient — it only proves that *what is currently tested* still works.
The risk of a refactor is the behaviour that nobody asserts.

For each behaviour you intend to preserve, find or write the fixture or
invariant that would fail if it changed. If the surface is unguarded,
**add the missing fixture/invariant first, on the pre-refactor branch**,
and prove it passes against the current implementation. This is the
green/green discipline:

1. **Green on the pre-refactor code** — proves the assertion encodes
   preserved behaviour, not aspirational behaviour.
2. **Green on the refactored code** — proves the refactor preserved it.

Land the new guard fixtures in a separate PR off `main` and merge it
before the refactor PR. A guard that lands together with the change it's
supposed to guard has no recorded moment at which it passed against the
old code.

### There are no flaky tests

Intermittent failures are either a **test defect** (race, unsynchronised
readiness signal, timeout-as-correctness, wall-clock dependency, shared
temp dir across runs, parallel-test interaction) or a **product defect**
(race, missed signal, resource leak under load). Either way, an
intermittent failure is a real defect that must be diagnosed and fixed
before the change merges.

Never: retry CI, mark the test `it.skip`, add `.retry()`, or describe the
failure as "flaky" or "unrelated" in the PR description. "Re-run and
hope" is a coping strategy, not engineering.

When triaging:

- Reproduce locally if possible (loops, resource pressure, timeout
  reduction). If you can't reproduce, reason from first principles about
  what could differ between local and CI (load, network, vitest worker
  scheduling, fs semantics).
- Common causes for this repo specifically: tests that race the spec
  fetch, tests that depend on `**/generated/` output without first
  running the pipeline, tests that share a temp dir without isolating
  per-`it`, fixtures whose ordering depends on a non-deterministic
  `TEST_SEED`.
- In the fix commit, name "test defect" or "product defect" explicitly
  and explain which signal the test was previously relying on vs the new
  deterministic one.
- Generous timeouts are safety nets, not correctness signals — comment
  them so future maintainers don't tighten them back into a race.

## Commit conventions

This repo follows [Conventional Commits](https://www.conventionalcommits.org/).
Format:

```
<type>: <description>
```

Common types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`,
`build`, `perf`, `style`, `revert`. Use imperative mood, lowercase subject.

There is **no `commitlint` configuration** in this repo, so the format is
not enforced mechanically — but PRs are expected to follow it.

### Review-comment fix-ups

Commits that address PR review comments must use `chore:`, **not** `fix:`.
A `fix:` commit signals a user-visible bug fix; review iterations are not.

```
# Correct
chore: address review comments — let findOperation throw on unknown opId

# Wrong
fix: address review comments — …
```

## Git workflow

- `main` is the default branch. Open a PR from a feature branch.
- Never `git push --force` on `main`. Use `--force-with-lease` on feature
  branches when rewriting history.
- Branch naming is informal (e.g. `fix/<slug>-issue-<n>`,
  `chore/<slug>`). The PR title (Conventional Commit format) is what
  matters.
- Reference the closing issue in the PR description (`Closes #NN`).

## Continuous integration

PR/branch workflow: [.github/workflows/ci.yml](.github/workflows/ci.yml). Runs
on every PR to `main` and every push to `main`. It has **three parallel jobs**:
per-config `regression` (camunda-oca) and `hub invariants` (camunda-hub), plus
an advisory `spec-freshness` heads-up.

**`Lint, typecheck, regression` (camunda-oca)** — the required gate. Steps (in
order — match these locally before pushing):

1. `npm ci`
2. `npm run check:no-bom` — fail on any UTF-8 BOM in a tracked file
3. Read `configs/camunda-oca/spec-pin.json` → `specRef`
4. `npm run lint` — Biome
5. `tsc --noEmit` for each workspace tsconfig
6. `SPEC_REF=<pinned> npm run fetch-spec:ref`
7. `TEST_SEED=snapshot-baseline npm run testsuite:generate` + `npm run generate:request-validation`
8. `npm run lint:generated` — Biome on the generated suite (emitter regression guard)
9. `npm test`

On failure, the `pipeline-outputs` artifact is uploaded for inspection.

**`Lint, typecheck, hub invariants` (camunda-hub)** — the same lint + typecheck,
then clones the **pinned** `camunda-hub` spec (private repo → Vault → GitHub App
token, same pattern as the nightly), bundles + generates both suites, and runs
`configs/camunda-hub/regression-invariants.test.ts`. No live Hub — pinned +
generate + invariants only, so no backend flakiness. Runs on `push` + same-repo
PRs (fork PRs lack the clone secrets). It becomes a *merge-blocking* gate only
when added to branch protection's required checks (that toggle is the on-switch).

**`Spec freshness (pins vs upstream main)`** — an **advisory** job (never make it
a required check): it compares each config's pinned spec to its upstream default
branch **by content hash** and fails (red) when a pin is behind, as a "bump the
pin" nudge (`npm run bump-spec-pin`). It intentionally depends on external state
(upstream moves on its own), so it must not gate merges. Same fork/secret guard
as the hub leg.

The **Hub PR live check**
([hub-pr-live-check.yml](.github/workflows/hub-pr-live-check.yml), #513) closes
the gap `ci.yml`'s `hub-invariants` leaves: that job only checks the **pinned**
hub spec, never a live Hub. This workflow fires on every `pull_request`
targeting `main` (a guard job skips real forks, Dependabot, any PR whose
diff touches `.github/**` — the same "don't let a PR's own modified workflow
code execute with production secrets" concern the triage workflow's dispatch
guard has — and any PR from the `qa-processes` automation account, where the AI
agents and the deterministic scripts share one token: also a PR on a `fix/coverage-*`
or `fix/nightly-triage-*` branch, an event that account triggered, or a branch
that account ever created or pushed to (read from the repository activity log,
which also covers pushes made before the PR existed). For those, a person reads the diff and runs
`hub-ondemand-test.yml` on the branch) and calls `_hub-suite-run.yml` (the same reusable
`hub-ondemand-test.yml` wraps) directly, so the result is a real **native**
GitHub Actions check on the PR — no polling, no comment-posting, unlike the
dispatch→poll→comment pattern used elsewhere for a workflow that can't be
triggered any other way. It is a *visible* check only, not *blocking*, until
added to branch protection's required checks.

The **Hub PR check** ([hub-pr-check.yml](.github/workflows/hub-pr-check.yml), #462)
is the mirror image, triggered *from* the other repo: a camunda-hub PR's own
workflow sends a `repository_dispatch` (validated payload: `source_sha`,
`pr_number`, `caller_run_url`); this workflow derives the `pr-<source_sha>`
image tag itself (never taken from the payload directly, so the image can't
drift from the commit being reported on), runs the generated hub suite
against that exact image, and reports a commit status
(`api-test-generator/hub-suite`) back onto the camunda-hub PR —
informational/non-required while reliability proves out, not a required
check. A best-effort, **read-only** `classify` job (mints no write-capable
token for either repo) runs a Claude agent to distinguish a real hub
regression from api-test-generator simply not yet modeling a new/changed
endpoint shape (comparing the PR's spec diff against `main`), and a Slack
alert to `#camunda-hub-pr-e2e-results` states that verdict on failure.
For how to read and debug a result, see
[docs/hub-pr-check-cookbook.md](docs/hub-pr-check-cookbook.md).

Two behaviours are ported from camunda-hub's AlwaysGreen triage
(`.github/scripts/alwaysgreen/` there). `classify` first runs
[scripts/triage/hub-pr-evidence.ts](scripts/triage/hub-pr-evidence.ts), which parses
the Playwright reports into per-spec attempt histories (including whether any
attempt passed) and fingerprints the failing set; the agent is handed that
parsed evidence instead of raw reports. There is no retry-based "flaky" verdict
as in AlwaysGreen: Playwright exits 0 when a retry passes and `classify` only
runs after a failed run, so it could never fire for a real flaky run. `report`
then posts through
[scripts/triage/slack-thread.ts](scripts/triage/slack-thread.ts): one thread per
day, one reply per (PR, fingerprint), edited in place when the same failure
re-runs (an edit does not re-page) and a new reply only when the failure changes.
A failure with no evidence of what failed (no readable report, nothing failing, no unmapped
operations; `observed=false` from `hub-pr-evidence.ts`) cannot be told apart from the previous
push's, so it shares one quiet reply per PR per day and pings nobody until it has happened 3 times
that day (the reply carries a hidden `seen:N` counter), when one extra reply pings
hub-medic and test-automation-medic. This mirrors AlwaysGreen's rule that one failure is not a page.
Racing PRs that each create the day's parent converge on the earliest one (the
loser deletes its own); the reply lookup is paginated and fails closed.
Any threading failure (unresolvable channel name, missing Slack history scope) falls
back to a plain post, so an alert is never lost to the threading logic.

A PR-caused generator gap (classify's `caused_by_pr`) is also tracked: the
`generator-gap-tracker` job keeps one issue per camunda-hub PR
(`[hub-pr-check] Generator gap on camunda-hub#N`, labels `generator-gap` + `hub`), **assigned to
the camunda-hub PR's author** (once, and only if unassigned, so a manual reassignment sticks;
bots and users without access here are skipped with a warning). It is edited in place on later
pushes and closed on a green run (a failed run that is merely classified differently proves
nothing, so it leaves the issue open); the sticky PR comment is marked resolved on a green run too. If the gap comes back, the same
issue is reopened rather than a second one opened. The issue contains only sanitized operation
ids and our own classification, never the PR author's free text. Once the camunda-hub PR
merges the gap is live on Hub main, so
[hub-generator-gap-digest.yml](.github/workflows/hub-generator-gap-digest.yml) (weekdays 07:00 UTC,
`scripts/triage/hub-gap-digest.ts`) posts one Slack message to `#camunda-hub-pr-e2e-results`
listing those issues that are still open (merge age, issue age, assignee), and closes issues whose
camunda-hub PR was closed without merging. It posts nothing on days with nothing overdue; a manual
`workflow_dispatch` is a dry run by default.
Both scripts run under plain `node` (type stripping, no `npm ci`) and are covered
by `tests/triage/`. Not ported, deliberately: AlwaysGreen's fix-agent dispatch
caps/dedupe (this classifier is read-only and opens nothing) and its
platform-noise prefilter (the Hub PR check already routes startup and pre-suite
failures deterministically).

**Every** failing PR is **comment-only** (the 2026-10-28 handover decision): on any
failing (non-draft) run `report` leaves ONE sticky comment on the camunda-hub PR
that **@-tags the PR author** (`pr_author`, charset-validated in `validate`) and
**suppresses the Slack alert** — a PR-check failure is the author's to look at on
their own PR, not something to page `hub-medic` over (the nightly, not this PR
check, is what pages the medic for failures on `main`). A **fresh comment is posted on
every failing push** — the step removes the prior verdict comment and POSTs a new one
each time — because editing a comment in place sends no GitHub notification, so a
repeat or a changed verdict could be silently edited past the author and missed; a new
POST (and its @mention) always notifies, and deleting the prior keeps exactly one
verdict comment on the PR (the delete is best-effort: if refused, the fresh comment
still posts). A green run edits that comment to "resolved" (good news needs no new
ping). The comment's wording follows the `classify` verdict and how actionable it is
for the author:

- a **`product`** regression at high confidence — "this one is yours: the fix is in
  this PR's own Hub code";
- a **`generator-gap`** (which also covers a **coverage gap the PR introduced**,
  labelled `generator-gap` for an unmapped new/changed operation) — a test-generator
  gap, not a Hub bug, that does not block merging; api-test-generator needs a
  follow-up (linked to the tracking issue when one exists) that lands **after** the
  Hub PR merges and the spec pin is bumped — the generator PR is last, because its
  checks read the pinned spec and cannot name an operation that is not in it yet
  (merge order: Hub PR → pin bump → generator PR);
- a **`product`** that could not be tied to the PR, or **`unknown`** — a heads-up to
  open the run and confirm before merging;
- **`infra` / `flaky`** — a heads-up that the failure looks unrelated to the author's
  change, so no action is needed unless it keeps happening;
- **`startup`** (Hub PR image did not start) — a heads-up to inspect before merging,
  not a dismissal: a change that stops Hub booting reaches this branch too, so it may
  be the author's (the `soft` tag / "if your change could affect startup, it may be
  the cause" verdict).

A **`presuite`** failure (a setup step before the suites ran — checkout, clone,
install, registry login, image pull) is the exception: it is shared-pipeline,
test-automation's responsibility, not the PR author's, so it gets **no comment** and
stays in Slack pinging `test-automation-medic`. (A `startup` failure still gets a
comment — a bad PR image is the author's to look at.)

Slack otherwise fires only in two cases, **neither of which is an ordinary PR failure**.
The Slack-chain steps' `if:` gates fire when the failure is presuite
(`suites_ran != 'true' && hub_start_failed != 'true'`), **or** the verdict comment did not
post (`steps.verdict-comment.outcome != 'success'` — no status token, or the App lacks
comment-write, so the author was not reached on the PR at all). The ping is routed to match:
a presuite failure pings `test-automation-medic`; the undelivered-comment case pings
`hub-medic`. A **bot PR** (e.g. `renovate[bot]`, whose `[bot]` login fails the charset check
in `validate`) has no author to @-tag, but it is **comment-only** like every other PR — the
comment posts without a mention and **no Slack is sent** — because the 2026-10-28 handover
(Jan + Wolfgang) was explicit that a Renovate PR's dependency maintainer / reviewer looks at
it anyway, so an in-flight PR failure must never page a medic (`pr_author == ''` is therefore
**not** a Slack trigger). Whenever the verdict comment posts, no Slack is sent, author or not.
The gates are guarded by
`tests/request-validation/slack-failure-marks-run-failed.test.ts`. The comment
needs Issues or Pull requests: write for the qa-processes App on camunda-hub;
without it the step only warns. The tracking issues are unchanged — the
`generator-gap-tracker` / `coverage-gap-tracker` jobs still open their
api-test-generator issues (the generator-gap one assigned to the PR author), and
the weekday gap digest still lists them once the PR merges.
`_hub-suite-run.yml`'s own coverage-check step (#505) fails ITS job whenever
an operation has zero generated test at all (a silent ontology gap) — but
per #480, missing coverage alone must never be REPORTED as a failing check
on the camunda-hub PR: `_hub-suite-run.yml` also exposes a `coverage_gap_only`
output — "true" only when EVERY OTHER step in that job (the suite run
itself, artifact upload, the run-summary composite action) concluded
"success" and `unmapped_operations` is non-empty, so the coverage-check
step is *provably* the sole reason the job failed, not just "the suite step
happened to pass" (an unrelated later step, e.g. a flaky artifact upload,
failing in the same run would NOT be a pure coverage gap). `report`
downgrades the reported `state` back to `success` only when this is true —
a real test failure, or any unrelated step failing independently, still
reports failure. Either way, the description is
annotated (`"<state> - coverage gap: <ops>"` — a plain ASCII hyphen, not an
em dash, since this string is byte-sliced against GitHub's 140-char
status-description cap and a multi-byte character sitting at the cut point
could produce an invalid truncated sequence) whenever `unmapped_operations`
is non-empty, so the two can never contradict each other. A
`coverage-gap-tracker` job opens/updates a rolling
**api-test-generator** issue (never camunda-hub — this repo's own backlog,
no cross-repo trust concerns), one per camunda-hub PR (exact-title dedup,
auto-closed if a later push clears the gap), labeled `missing-coverage` +
`hub` (the same per-config label this repo already uses to tag
camunda-hub-scoped issues/PRs, mirroring `OCA` for the other config).
The internal Slack alert (gated on the job's real internal result, not the
externally-reported one) softens its headline for a pure coverage gap
(`:large_yellow_circle:`, not `:red_circle:`) to avoid contradicting the
"success" it just reported, and links the tracking issue.

`validate` also resolves whether the SOURCE camunda-hub PR is a **draft**
(#519, `gh pr view --json isDraft`, same qa-processes App token pattern as
`report`'s status-token — degrades to "not draft" on any lookup failure,
so an unprovisioned grant is silent, not a regression). For a failing draft
PR: the commit status still posts unconditionally (passive, non-paging
feedback for the author), but `classify` and the Slack alert are both
skipped — a WIP push failing isn't something to page a human over, and
`classify`'s only consumer is that alert, so running it for a draft is
pure wasted cost with nothing to read its output.

The **nightly** ([nightly-camunda-hub.yml](.github/workflows/nightly-camunda-hub.yml))
is the complementary hub leg: it clones `camunda-hub@main` **unpinned** and runs
the positive + negative suites against a **live Hub** — catching upstream drift
and runtime breakage the pinned PR leg deliberately can't.

The **nightly triage agent**
([triage-camunda-hub-nightly.yml](.github/workflows/triage-camunda-hub-nightly.yml))
is the nightly's downstream companion: a `workflow_run` job that fires when the
nightly completes, downloads its `camunda-hub-nightly-reports` artifact
(JSON/JUnit + HTML report + `coverage.json` — no trace/screenshots, capture
is off in both suite configs; the negative suite's `request.json`/
`response.json` `testInfo.attach()`ments are the real evidence, embedded
inline in the JSON reporter's own output), and runs a
**Claude Code** triage agent inside a 3-repo
[`workspace-cli`](https://github.com/camunda/workspace-cli) workspace
(`api-test-generator`, `camunda-docs`, `camunda-hub` @ `main` — manifest +
playbook under
[resources/workspace-templates/camunda-hub-nightlies/](resources/workspace-templates/camunda-hub-nightlies)).
It debugs each positive + negative failure, classifies it **product /
infrastructure / flakiness** (plus a `test-generation` subcategory), reconciles
against the `knownIssue` configs, and checks `coverage.json`'s
`summary.unmappedOperations` every run (these never show up as a failing test, so
an all-green suite pair can still hide a real coverage gap). **The agent's**
write access is asymmetric: it gets `camunda-hub` issues only, ever, never code
or a PR there — a genuine product bug (no explaining recent commit; a recent commit never excuses a
test-generation failure, which is fixed or reported instead) gets a
filed/linked `camunda-hub` issue (the OpenAPI v2 spec is the request/response
oracle), fingerprint-deduped so it's filed once, not
every night. `api-test-generator` may instead get a PR (never a direct push to
`main`, labelled `nightly-api-fix`, `auto-generated` and `hub`), for three cases: (1) a test-generation bug or (2) an unmapped operation,
each with an obvious, minimal, safe fix; or (3) a **confirmed product bug**,
where instead of a code fix the agent **suppresses the affected test**
(`positive-suppress.json` / `request-validation.json`, scoped to the exact
operation+suite the failure implicates, referencing the camunda-hub issue) —
runs for every product bug seen, newly-filed or already-known, mirroring the
existing manual precedent for entries like camunda-hub#25801/#25907. Two
separately-scoped qa-processes App tokens enforce the write-access split
(`GH_TOKEN_HUB`, issues-only; `GH_TOKEN_GENERATOR`, the SAME contents+PR-write
grant spec-bump-check.yml's bump-PR token already uses on this repo, so no new
App permission is needed). Before opening ANY PR, a deterministic step fetches
every open `nightly-api-fix`-labelled PR's actual diff (not a self-reported tag)
so the agent can skip an operation already being fixed/suppressed elsewhere,
rather than opening a duplicate. A deterministic step
([`.github/scripts/hub-assign-fix-prs.sh`](.github/scripts/hub-assign-fix-prs.sh))
then routes every finding to the endpoint's **last author in camunda-hub** —
git-blaming the operation's spec line to its commit's GitHub login
([`.github/scripts/hub-endpoint-author.sh`](.github/scripts/hub-endpoint-author.sh)),
so "a generator gap belongs end-to-end to whoever added the endpoint" (handover
decision): a **test-generation / unmapped-op fix PR** gets that author as
**assignee + reviewer**; a **product-bug suppress PR** gets them as **reviewer
only** (they sanity-check that suppressing their endpoint's test is right); and a
**freshly filed Hub bug** gets them as the **camunda-hub issue's assignee** — it
is theirs to drive. It is best-effort and additive: a bot/unresolved author, or a
contributor without access, falls back to `@camunda/hub` — a team review request
on a PR, and (since a team cannot be assigned to an issue) an `@camunda/hub`
mention comment on the bug issue — so every finding ends with an owner and a miss
can never make a run worse (this repo has no CODEOWNERS of its own yet, so the
fallback is requested explicitly rather than relying on one). PR writes use
`GH_TOKEN_GENERATOR`; the Hub-issue write uses `GH_TOKEN_HUB` (issues-only).
Because each finding is routed to a named owner this way, the **triage Slack
digest pings `hub-medic` for only one thing: a failure the agent could not
classify** (`category: "infrastructure"` AND `confidence: "low"`), which has no
PR, issue, or author to route to; a fix PR, a suppress PR, a freshly filed bug,
and an already-known recurrence each post their line with no ping. A PR the agent
opens is **not** run automatically against a live Hub:
[hub-pr-live-check.yml](.github/workflows/hub-pr-live-check.yml) fires on every
same-repo `pull_request` targeting `main` whose diff doesn't touch `.github/**`,
and runs the PR's own code with Hub access the moment it opens, so its guard
skips agent PRs: every PR from the `qa-processes` account (the agents and the
deterministic scripts use the same token, and an agent picks its own branch
name, so no branch name can be trusted), branches `fix/coverage-*` and
`fix/nightly-triage-*`, and an empty branch or author. For those, a person
reads the diff and then runs
[hub-ondemand-test.yml](.github/workflows/hub-ondemand-test.yml) on the branch
before merging. One exception: for `fix/coverage-*` PRs of the coverage-fix
agent whose content is constrained (403/404: one fixture entry, floors, the fixture block of the setup script; lifecycle: floors and one plain-data entry in `entity-kinds.json`), the workflow's `verify` job starts that same on-demand run itself, on
the exact commit it verified (pinned under a `hub-live-check/*` tag), and
comments the run link on the PR. It starts only after verification passes.
Every other `qa-processes` PR keeps the manual rule, including a lifecycle coverage-fix PR that also edits the invariants test file (arbitrary code). The `hub-invariants` job that runs automatically via `ci.yml`
only checks static invariants against the pinned spec, so it is not a substitute.

Before filing a genuinely NEW (not already-known) product bug, #482 adds a
live re-check: a step earlier in the same job spins up ONE fresh, separate
Hub (only when there's at least one negative-suite failure — no cost
otherwise) and replays every negative-suite failure's exact request via curl
([scripts/e2e/verify-negative-failures.py](scripts/e2e/verify-negative-failures.py),
reusing [curl_compare.py](scripts/e2e/curl_compare.py)'s `run_curl` and
reconstructing auth headers from a closed mapping keyed on `scenarioKind`
that mirrors `request-validation/src/emit/qaEmitter.ts`'s own header-builder
selection — no source/emitter change needed), writing `curl-verification.json`
for the agent to read as one more input. A candidate that no longer
reproduces (`confirmed: false`) is never filed — treated as flakiness
instead; one that still does (`confirmed: true`) gets filed with the fresh
curl exchange as extra evidence. Positive-suite failures aren't covered —
there's no evidence-capture mechanism there yet to replay from. It posts a
triaged digest to
`#top-hub-nightly-test-results` via the same Slack bot. Auth: `CLAUDE_API_KEY`
at `secret/data/products/qa/ci/common`
(agent) + [`slack-token`](.github/actions/slack-token) (Slack) +
[`hub-clone-token`](.github/actions/hub-clone-token) (workspace-cli clone of the
private camunda-hub). `workflow_run` only fires from the default branch — use
`workflow_dispatch` with a past `nightly_run_id` to test. Slack formatting lives in
[scripts/triage/hub-triage-format-slack.sh](scripts/triage/hub-triage-format-slack.sh).

The **stale-fix-PR janitor**
([close-stale-nightly-api-fix-prs.yml](.github/workflows/close-stale-nightly-api-fix-prs.yml))
is the triage flow's daily housekeeper: at 01:00 UTC (before the nightly + triage)
it closes every open PR labelled **`nightly-api-fix`** that has gone stale
(untouched ≥ `stale_days`, default 3) and isn't merged, so a bot fix PR does not sit open
for long. A PR the triage agent skips because one is already open for the same operation is therefore skipped for up to 3 days. It runs a **matrix over both repos the flow spans** —
`api-test-generator` (test-generation fixes) and `camunda-hub` (product fixes for
issues the triage agent filed) — minting a per-repo **qa-processes** App token
(Vault JWT/OIDC, same wiring as spec-bump-check; a leg with no token skips with a
warning). `do-not-close` holds a PR across the daily reset; `dry_run` previews.
Fix PRs must carry the `nightly-api-fix` label to be managed (the filed issues say
so).

The **nightly post check** ([hub-nightly-post-check.yml](.github/workflows/hub-nightly-post-check.yml),
`scripts/triage/hub-nightly-post-check.ts`) runs daily at 04:30 UTC, after the nightly (02:00) and its triage have
finished. A failed Slack step already turns a run red, but a run that never starts or hangs posts nothing and is not
red, so this looks at today's runs (UTC) of `nightly-camunda-hub.yml` and `triage-camunda-hub-nightly.yml` and posts one
alert to `#top-hub-nightly-test-results`, pinging `test-automation-medic` (a broken/missing scheduled run is CI machinery, not a Hub finding — same principle as the PR-check presuite rule), when the scheduled nightly did not start (a manual run does not
stand in for it), is still running, or ended as anything but success or failure (a nightly with failing tests is red but still posts), or when the triage run for that
nightly (its title, set by `run-name` in the triage workflow, names the nightly's run id) did not run, is still running, or ended as anything but success (`skipped` and `neutral` mean no digest;
neither a manual triage run nor the triage of a manual nightly stands in for it). Silent when both ran. A manual run is a dry run
by default. Deterministic, no agent; covered by `tests/triage/hub-nightly-post-check.test.ts`.

The **hub known-issue re-enable check**
([hub-known-issue-reenable-check.yml](.github/workflows/hub-known-issue-reenable-check.yml),
#432) is a scheduled (04:00 UTC, after the nightly + spec-bump-check) +
`workflow_dispatch` job that watches for a camunda-hub `knownIssue` blocker
closing. Both suite configs' `knownIssue.url` entries (`positive-suppress.json`'s
`suppress[]`, `request-validation.json`'s `excludeOperations[]`) are collected
and checked via `gh issue view`; for each one that's now **closed**, it removes
the matching entries, regenerates camunda-hub, runs a narrow local guard
(`configs/camunda-hub/regression-invariants.test.ts` +
`tests/codegen/known-issue-summary-consistency.test.ts`), and — only if that's
clean — opens a **draft** PR (branch `chore/hub-unskip-<issue-number>`, label
`nightly-api-fix`) plus a Slack heads-up to
`#top-hub-nightly-test-results`. Both name the person who landed the hub fix
(the blocker's `closed_by`, else its first assignee; bots/app actors skipped):
the PR requests their review (best-effort; when no fixer resolves, or the request
fails, it falls back to requesting the `@camunda/hub` team) so they sanity-check
the re-enabled test against their own fix — never an assignee, since the unskip is
a generator-side change the Hub team owns reviewing. If the local guard fails (the
upstream fix was partial, or a hardcoded invariant still expects the op
suppressed), it reverts and reports instead of opening a broken PR — and the
"needs manual investigation" Slack alert cc-s that same fix author, since a
partial fix is theirs to finish. The Slack cc is a real `<@user>` mention when
the author's Slack profile carries their GitHub link
([`scripts/triage/slack-github-map.ts`](scripts/triage/slack-github-map.ts)
resolves GitHub login → Slack id via `users.list` + the custom GitHub profile
field); without that mapping — or until the Slack app is granted `users:read` /
`users.profile:read` — it falls back to naming the author by GitHub-profile link.
`hub-medic` is pinged on the message only as a **fallback** — whenever **any** reported
item lacks a resolved `<@>`-mention (a suite-wide closure, or an author only named by a
GitHub link) — so an item whose owner is mentioned is not double-paged, but no item is
left without a notified owner. An `already_in_flight` item is exempt: its unskip PR is
already open (owned by its reviewer), so it never re-pages while that PR stays open.
Entirely deterministic —
no agent involved, unlike the triage flow above; detecting a closed issue and
removing a JSON entry are pure mechanics. Same two-App-token split as the
triage agent (`GH_TOKEN_HUB` for the issue-state check, `GH_TOKEN_GENERATOR`
for the PR); its PRs (branch `chore/hub-unskip-*`) come from the same account
as the AI agents, so `hub-pr-live-check.yml` skips them too: a person runs
`hub-ondemand-test.yml` on the branch before merging (see the triage agent's
own paragraph above). Top-level `knownIssues[]`
entries (suite-wide, no `operationId`) get a Slack mention when closed but are
never auto-acted on — there's nothing mechanical to remove for them. Silent
(no Slack post) when there's nothing to report, matching spec-bump-check's
non-spammy convention.

The **hub response coverage report** (guide: [docs/hub-response-coverage-report.md](docs/hub-response-coverage-report.md);
[hub-response-coverage.yml](.github/workflows/hub-response-coverage.yml)) is a
scheduled (Monday 05:00 UTC) + `workflow_dispatch` job that posts a weekly summary to
`#top-hub-nightly-test-results`. It bundles camunda-hub's latest `main` (unpinned,
like the nightly), generates both suites, and runs
[`scripts/e2e/hub_response_coverage.py`](scripts/e2e/hub_response_coverage.py), which
compares every response code the spec documents (2xx/400/401/403/404/409; 500 is
ignored) against the status codes the generated suites assert, and also counts the
optional request fields a success-path test sends and the success bodies that are
schema-validated, and reads the negative suite's `COVERAGE.json` (`applicableKindCount`,
`presentKindCount`, `missingApplicableKinds`, `heldKindsByOperation` for kinds a scoped exclusion removed
entirely, and `operationsWithNoScenarios` for endpoints whose scenarios were all excluded) to report which endpoints are
missing an applicable *kind* of bad-request test (it counts kinds with at least one scenario,
not how many tests each kind has). That column is only as complete as the generator's own
applicability rules (see "every new request-validation scenario kind needs an applicability
rule"). The parameter kinds (`param-missing`, `param-type-mismatch`, `param-enum-violation`,
`param-constraint-violation`) and the body kinds `missing-body`, `union` and `oneof-*` and `allof-*` reuse their
generators' exact eligibility (each generator exports it and uses it itself), so they are accurate: a oneOf or allOf
nested in a property, or an optional body, no longer reads as a missing check. The other body-schema kinds
(`format-invalid`, `nested-additional-prop`, `additional-prop-general`, `constraint-violation`, ...) are still derived
from schema features, not from each generator's own gate, so for them the column can report a check the
generator cannot build; treat those as an upper bound until each reuses its generator's eligibility. Each scheduled run also appends a row to `history.csv` in the artifact. This is a different axis from `npm run coverage:report` (which maps
operations to generated specs). It is static analysis of generated output, needs no
running Hub, and the script exits non-zero if the generated test format no longer
parses (so a format change fails the run instead of reporting zeros). The per-operation
matrix is in the run summary and the `hub-coverage-report` artifact; the previous run's
`summary.json` supplies the week-over-week delta. A `workflow_dispatch` run defaults to
`dry_run` (nothing posted). Run it locally after generating with
`CONFIG=camunda-hub`: `python3 scripts/e2e/hub_response_coverage.py --out /tmp/cov`.
The workflow owns one rolling issue titled `[hub-response-coverage] Endpoints missing response or bad-request tests` (labels `missing-coverage`, `auto-generated`, `hub`, `team/hub`): a scheduled or non-dry run opens it, or rewrites the open one in place with a dated "re-checked" comment, while any endpoint lacks a response or bad-request test, and closes it when nothing is missing (`issue.md` is empty then). That issue is an index: the detail lives in one issue per uncovered endpoint, and the marker `<!-- ENDPOINT_INDEX -->` in `issue.md` is replaced by one line per endpoint (a task-list link to its issue, grouped by area, or the endpoint itself while its issue is not open yet) from `endpoint-index.md`, so the per-endpoint step runs first. Each uncovered endpoint gets its own issue, `[hub-response-coverage] <operationId>: missing response or bad-request test` (singular "test", which keeps it distinct from the summary and the migrated area issues): found by exact title in any state, rewritten in place, reopened if a gap returns, closed when the endpoint is covered, at most `MAX_NEW_ENDPOINT_ISSUES` (40) brand-new ones per run as a flood-guard (`endpoints.json` lists them; the summary lists any capped endpoints meanwhile). **Each endpoint issue is assigned to whoever added the endpoint** — the 2026-10-28 handover decision that every gap gets a DRI — resolved by git-blaming the operation's spec line in the camunda-hub sibling clone — which the step first deepens to full history (`git fetch --unshallow`), because blame on the shallow `clone-hub-sibling` would mis-attribute every line to the fetched tip; if that deepen fails, the `.git/shallow` marker makes the step skip blame and use the team ([`hub-endpoint-author.sh`](.github/scripts/hub-endpoint-author.sh), `HUB_TOKEN`); a bot/unresolved author falls back to an `@camunda/hub` mention comment (a team cannot be an assignee), best-effort so a miss never fails the run. The step also **migrates (closes) the old per-area issues** (`[hub-response-coverage] <Area>: missing response or bad-request tests`, plural) that this model replaces — one-time, they are never recreated. The Slack message links the tracking issue (the per-endpoint index) rather than listing every endpoint inline — one line per endpoint made the message long and tripped Slack's `<url|label>` parsing past a length limit — and the selector writes `endpoint-issues.json` (`{operationId: number}`) so a coverage-fix PR can link `relates to #<issue>` the endpoint it fixes. The same step writes `endpoint-ages.json` (`{operationId: days-open}`, each from its issue's latest reopen — or its creation when never reopened — so a gap that was fixed, closed, then reopened is counted from its return, not its original creation; 0 for one opened or reopened this run), which the report page reads to show how long each gap has been open next to the endpoint name, and `gaps-progress.json` (`{newThisWeek: [operationId], closedThisWeek: N, closedOps: [operationId]}`) — computed symmetrically from two tracking-issue sets so both sides survive a run between two scheduled reports: the endpoints with a per-endpoint coverage issue **this** run (keys of the `endpoint-issues.json` written this run) set-differenced against the ones in the **previous** scheduled report (`PREV_ENDPOINT_ISSUES` = `previous/endpoint-issues.json`). `newThisWeek` = tracked this run but not in the previous report (a brand-new issue, a reopened returning gap, or a gap an intervening non-dry/failed run already issued — a reopen does not count against the brand-new flood-guard cap, so a regress→fix cycle is not read as net progress), named; `closedOps` = in the previous report but no longer a gap this run **and genuinely covered now** (also catching a gap an owner or an intervening run already closed), named, not just counted. Counting only this invocation's own create/reopen mutations would leave `newThisWeek` understated whenever an intervening run already opened the issue, while its eventual fix still bumped `closedThisWeek`; using this run's issue set (not every gappy endpoint) also keeps a capped-but-unissued endpoint out of both sides until its issue actually opens, so it is reported once rather than every run until the cap clears. An endpoint leaves the issue set for three reasons and only the first is a win: a test was added, its last gap was suppressed/excluded or parked as a known hold (no test added), or the operation was removed from the spec — so a closure is counted only when the endpoint is genuinely handled in `rows.json` (present, no held response cell, request-checks not held, and no held request kind — a scoped exclusion that parks one kind of a many-kind code such as 400 leaves the cell and `requestChecks` reading `ok`, so it shows only in the row's `requestHeldKinds`, which the guard also reads), which excludes suppressions and removals from the green Closed bars on the page and the Slack activity line. The guard is conservative: a genuine fix landing the same week the endpoint also carries an unrelated held check is not counted that week (it under-credits rather than inventing a false win). The page's "This week's movement" summary and the Slack activity line read it. It also appends one row per run to `progress-history.csv` (`date,reported,closed`), accumulated across weeks via the artifact round-trip (the previous run's file arrives as `previous/progress-history.csv`), which the page reads to draw a weekly **"Gaps reported vs. closed"** bar chart — the view a QA manager uses to see whether the dev teams act on what the generator reports (closed keeping pace with reported = acting; a widening gap = piling up). The summary also counts resources (create + get-by-key + delete in the spec) that have a generated `EntityLifecycle` test, and those whose delete is soft (a `/restoration` endpoint plus a `/recently-deleted/search` on the collection) that have a `RestoreLifecycle` test (`lifecycle` in `summary.json`; floors `lifecycleCreateCovered` and `lifecycleRestoreCovered`), and add/remove link pairs (a nested POST whose sub-path has a DELETE and no GET) that an `edges.json` edge names and that have an `EdgeLifecycle` test (floor `lifecycleEdgeCovered`); they are named in the Slack message but have no per-endpoint issue. The Slack message is sectioned like the QA metrics digests: a headline (both angles — endpoints tested for every status code they can return, 2xx/400/401/403/404/409 with a documented 500 not checked, and endpoints tested for every applicable request-validation kind, an upper bound (most kinds are bad requests the server must reject, but a few are accepted edge cases that expect 200, so the headline says "tested", not "reject") — each with its change since the previous report in brackets), then the `:chart_with_upwards_trend:` movement line, then a one-line **activity** summary of this week's `:new:` reported / `:white_check_mark:` closed / `:hourglass_flowing_sand:` stalled (open 4+ weeks) gaps — each part named and shown **only when non-zero**, so a flat week adds no line (and there is no green "all good" line — removed as non-actionable). Then a **`:pushpin: Needs attention`** section, led by the no-test endpoints split by tracking: a `:red_circle: N no test, untracked` line (shown only when there is one, with newly-shipped endpoints flagged "(new this week)") and a calm `:large_orange_circle: N no test, tracked` line with its issues linked, followed by the gaps by status code and by API area and a one-line roll-up of the other dimensions (lifecycle, optional-field, response-shape). After Needs attention a `:bar_chart: *Full coverage report* — open the attached page` line points at the page posted alongside the message. The activity line (reported / closed / stalled) needs the reconciled `gaps-progress.json` (newThisWeek, closedOps) and `endpoint-ages.json` (stalled), which the audit that first writes `slack.txt` runs *before*: so after the per-endpoint issue step the workflow re-renders `slack.txt` with `python3 scripts/e2e/hub_response_coverage.py --render-slack --gaps-progress coverage-report/gaps-progress.json --endpoint-ages coverage-report/endpoint-ages.json ...` (same gate as the issue steps — a dry run keeps the audit's base message, which has no activity line). `:rotating_light:` stays the exclusive medic-ping marker (the Needs-attention header uses `:pushpin:`), so there is still exactly one ping per message. The caveats (the 500 exclusion, the bad-request upper bound) live in the Guide, not inline, to keep it scannable. The message also carries a `:chart_with_upwards_trend: *This week's movement:*` line — the same headline the report page leads with: the % of endpoints tested for every status code now and how far it has moved (in points) over the reports on record, with the no-test trajectory (`· no-test A→B`) appended because the % covers only the tested axis — computed from `history.csv` once at least two reports exist (one earlier run plus the current one). It **@-mentions `hub-medic` on something actionable**: coverage regressed week-over-week (fewer endpoints fully tested, fewer with all request-validation kinds, more endpoints with no test at all, or a brand-new endpoint shipped untested — `regressed()` in the script, fed the previous `summary.json`), **or** an endpoint has no test *and* no tracking issue (an unexplained gap — which also gets its own `:red_circle:` alert line, while a no-test endpoint that is suppressed/known or already had a per-endpoint coverage issue last run, from `--previous-endpoint-issues`, stays a calm `:large_orange_circle:` and pages no one, so a gap pages at most the first week, not every week). There is exactly one mention per message. A flat or improving week with every no-test endpoint tracked posts with no mention, so the weekly report never becomes a page people learn to ignore. The subteam handle is passed in by the workflow (`--regression-mention`), not hard-coded in the script. The tracking issue and every per-endpoint issue also carry a dedicated **`team/hub`** label (a board auto-add rule on `label:team/hub` routes them onto the Hub team board; the broad `hub` config-scope label is deliberately not used for that, since it also tags test-automation's own generator work). The manual epic #618 is not read or touched. The workflow also renders the report as a
self-contained page (`scripts/e2e/hub_coverage_page.py`, text derived from the numbers, with the report date shown in the header — the newest `history.csv` row's date — and led by a "This week's movement" summary: a one-line trajectory of the headline % from `history.csv`, then which gaps were newly reported and closed this week (named) from `gaps-progress.json`, and how many are stalled (open 4+ weeks) from `endpoint-ages.json`) into the
`hub-coverage-report` artifact as `page.html`, which can be published as a Claude page by hand (use `--fragment` for the wrapper-free form the Artifact tool expects). It is **also uploaded as its own artifact, `hub-coverage-page-<date>`** (a single file, `hub-coverage-page-<date>.html` — a dated copy of `page.html` so unzipping several weeks into one folder does not collide on a generic `page.html`), so people get the report in one click rather than downloading the 40-file bundle and hunting for it. The workflow additionally uploads `page.html` **to the channel** — a top-level file right after the weekly message, **not** a thread reply ([`hub-coverage-upload-page.sh`](.github/scripts/hub-coverage-upload-page.sh), Slack's external-upload flow) — so the message's `:bar_chart: Full coverage report — open the attached page` line points straight at it and people open the full report without downloading a CI artifact; it needs the bot's `files:write` scope and is best-effort (a scope or API problem logs a warning and never fails the run).
The Slack message links to the run (matrix) and the tracking issue, which indexes the per-endpoint issues.

**Coverage-fix agent** ([`hub-coverage-fix.yml`](.github/workflows/hub-coverage-fix.yml), playbook
[`camunda-hub-coverage-fix.guidance.md`](resources/workspace-templates/camunda-hub-coverage-fix/camunda-hub-coverage-fix.guidance.md)):
a manual-trigger workflow, dry run by default, that reads the weekly report and runs a Claude Code agent for the gaps the
playbook allows: a resource with no create-read-delete test (an `entity-kinds.json` entry plus a floor), and a missing 403 or 404
test whose cause is config alone (a fixture entry whose environment variable setup already provisions), or a test
fixture setup does not create yet (at most 8 added lines in `scripts/e2e/run-hub.sh`, each of a fixed fixture-creating
shape that the verify job checks, plus the one fixture entry and the floor). Anything that needs generator code or a
product setting, or touches an exclusion, is report-only with a `proposal` in the result. The agent opens **draft
PRs** only, each opening with a plain-language "In plain words" section that the verify job checks (labels `nightly-api-fix`, `auto-generated`, `hub`; branch `fix/coverage-<resource or operation>[-<code>]-<run id>`), one per
API area, with no weekly cap. camunda-hub is read-only for it, and it runs with a scrubbed environment. The limits are enforced in
code, not by the prompt: the selector (`scripts/triage/hub-coverage-fix-select.ts`) decides what it may work on, and a separate
`verify` job on a fresh runner (`hub-coverage-fix-verify.ts`, `hub-coverage-fix-diff.ts`) checks from GitHub that it opened only
allowed PRs, as drafts, and that each PR changed only the allowed files and config entries. A test that names the
standalone feature specs a lifecycle test replaces may be adapted under four conditions, in a PR section "Test change: needs careful
review". The weekly Slack message gets a thread reply listing the agent's PRs still open (`.github/scripts/hub-coverage-agent-prs.sh`).
Each verified PR is linked to its endpoint's tracking issue: the weekly report writes a `{"<operationId>": <issue-number>}`
map (`endpoint-issues.json`) alongside the per-endpoint issues, the selector attaches that `issue` to each candidate
(keyed by the candidate's operation), and after verification passes a step appends `relates to #<issue>` to the PR body
(`.github/scripts/hub-coverage-fix-link-issues.sh`) so the PR and the issue cross-reference each other on GitHub —
`relates to`, NOT `closes`, because an endpoint issue lists every gap on that endpoint and one PR fixes only one of them, so
a closing link would shut it while the others remain (the weekly report closes the endpoint issue itself once it has no gap left). After verification a step also **requests the endpoint author's review** on each PR
(`.github/scripts/hub-coverage-fix-attribute.sh`) — "a gap in an endpoint's coverage belongs to whoever added the endpoint",
the same attribution the nightly fix PRs use: the verifier emits the operation per PR (`authors: [{number, operationId}]` —
a status gap's own operation, a lifecycle gap's `create<Resource>`), and the resolver git-blames its spec line to a login,
falling back to the `@camunda/hub` team. Because the git-blame resolver needs history, the `verify` job clones camunda-hub
**blobless** (`--filter=blob:none`, full history), NOT the shallow `clone-hub-sibling` whose depth-1 blame would
mis-attribute to the tip commit. The per-run report (`.github/scripts/hub-coverage-fix-report.sh`, in the Slack thread
reply and the tracking-issue comment) also names the gaps the agent did **not** attempt this run (the selector's `skipped`
list, each with a reason: its area already has an open PR, another open PR covers it, it is known and tracked), so every
eligible gap each week lands in exactly one bucket — opened, left for a person, or not attempted — and none drops silently.
A run where the selector finds no candidate but set gaps aside still posts that list: the `verify` job does not run then,
so a dedicated agent-less `report-skipped` job (its own `issues: write`, no agent, no PRs) reports it instead.

**A failed Slack step fails the scheduled run.** The Slack steps of the scheduled Hub workflows (nightly, triage,
spec-bump check, re-enable check, weekly coverage report, generator-gap digest) use `continue-on-error`, so a Vault or
Slack problem never stopped the run and the alert silently did not go out. Each of those jobs now ends with
[`fail-if-slack-failed`](.github/actions/fail-if-slack-failed/action.yml) (`if: always()`), given the outcome of every
Slack step; if any failed, or a token step succeeded but produced an empty token (so every post would be skipped), the run is
marked failed with an error saying the alert did not go out. When you add a Slack
step to one of these workflows, give it an `id` and add its outcome to that last step;
`tests/request-validation/slack-failure-marks-run-failed.test.ts` fails if you forget. `hub-pr-check.yml` is deliberately
excluded: a Slack outage must not make a camunda-hub PR look broken.

The **on-demand hub test** ([hub-ondemand-test.yml](.github/workflows/hub-ondemand-test.yml))
is the nightly's manual sibling: `workflow_dispatch` it against **any branch**
(`gh workflow run hub-ondemand-test.yml --ref <branch>`, or the Actions UI branch
picker) to run the same generate → live-Hub flow on that branch's generator without
waiting for the schedule. It's a test tool — results go to the run summary + uploaded
Playwright reports only (no Slack/TestRail). `hub_ref` / `hub_image_tag` inputs default
to `main` / `SNAPSHOT` (dispatch-overridable). It shares all its hub plumbing with the
nightly rather than duplicating it — the composite actions
[`hub-clone-token`](.github/actions/hub-clone-token),
[`clone-hub-sibling`](.github/actions/clone-hub-sibling),
[`wait-for-hub`](.github/actions/wait-for-hub), and
[`hub-run-summary`](.github/actions/hub-run-summary), plus `scripts/e2e/run-hub.sh`
(which auto-re-bundles). (`clone-hub-sibling` is also used by ci.yml's hub-invariants leg.)

The **spec-bump check** ([spec-bump-check.yml](.github/workflows/spec-bump-check.yml),
#387) is a scheduled (**daily** 03:00 UTC) + `workflow_dispatch` job — a
per-config **matrix over `camunda-oca` and `camunda-hub`**, never `pull_request`
(it can't fail anyone's PR). For each config it resolves latest upstream `main`,
generates + runs that config's invariants against it, diffs the operation
surface, then routes: **clean** drift → opens/updates a rolling bump PR
(`chore/spec-bump-<config>`) via `bump-spec-pin`; **broken** drift → one rolling
tracking issue; **no content change** → closes the artifact. Generate + invariants
are gated on real content drift (SHA-only moves are cheap no-ops). Two App tokens:
**preview-envs** (Vault JWT/OIDC) mints a read token to clone the private
`camunda-hub` sibling (oca is a public network-fetch, no token); **qa-processes**
(Vault JWT/OIDC) opens the bump PR as `app/qa-processes` so `ci.yml` triggers on it
(the built-in `GITHUB_TOKEN` can't — loop-prevention). If the qa-processes token
is unavailable, routing falls back to the tracking issue. Checkout uses
`persist-credentials: false` so its read-only header can't shadow the App-token
push.

For **camunda-hub** only, when the *operation* surface changed (an operationId
added/removed, not just a field), it also posts a Slack alert to
`#top-hub-nightly-test-results` (Slack bot token via the same Vault JWT auth)
linking the bump PR / tracking issue it just created — so the hub team sees a
new upstream domain in their channel, not only as a GitHub issue (#435). A
**clean** drift alert **pings nobody** — the Hub team reaches it through the bump
PR's `@camunda/hub` reviewer. A **blocked** drift (broken generate/invariants, an
uncovered operation, a newly-required unfixtured field, or no App token — the same
routing inputs that file a tracking issue instead of a bump PR) pages `hub-medic`,
because the Hub team owns the camunda-hub config and that tracking issue carries no
reviewer to notify anyone; the gate is that deterministic routing signal, not the
issue link, which GitHub search indexing can lag (the Credential-removal drift fell
through to the "Canonical heads-up" branch for exactly that reason). Only a
failed-run alert pages `test-automation-medic` (a broken scheduled run is CI
machinery, not a Hub finding). The
op-surface diff is already computed for the routing above, so the Slack step
only formats + links; it does not recompute.

## Pre-push checklist

Local equivalent of the CI gate. Run before every push:

```bash
npm run lint
npx tsc --noEmit -p semantic-graph-extractor/tsconfig.json
npx tsc --noEmit -p path-analyser/tsconfig.json
npm run build:analyser   # emits .d.ts that emitter-sdk + materializer typechecks depend on
npx tsc --noEmit -p emitter-sdk/tsconfig.json
npm run build:emitter-sdk   # emits .d.ts that materializer's typecheck depends on
npx tsc --noEmit -p materializer/tsconfig.json
npx tsc --noEmit -p request-validation/tsconfig.json
TEST_SEED=snapshot-baseline npm run testsuite:generate
npm run generate:request-validation
npm test
```

> **The `build:analyser` and `build:emitter-sdk` steps are mandatory
> before the materializer typecheck.** Materializer imports
> `from 'path-analyser/configResolver'` and
> `from '@camunda8/emitter-sdk'`, both resolved via subpath `exports`
> maps to `dist/**/*.d.ts`. Those declarations only exist after `tsc`
> has emitted them. CI builds both in the typecheck job for the same
> reason; if you skip the builds locally you'll miss CI failures that
> a fresh clone would surface.

> **`npm test` alone is not sufficient.** The Layer-3 invariants in
> `configs/<config>/regression-invariants.test.ts` read regenerated
> pipeline output (per-endpoint scenario JSON, feature-output files,
> emitted Playwright suites). If you skip the regen step you'll be testing
> against stale output and CI will surface a regression you didn't see
> locally — which is what happened on PR #62 (the L3 `#58` reproducer
> only fails when the pipeline is regenerated against the current
> `scenarioGenerator.ts`).
>
> Any change under `semantic-graph-extractor/`, `path-analyser/`,
> `materializer/`, `request-validation/`, or any file under
> `configs/<name>/` (notably
> `domain-semantics.json`, `filter-providers.json`, `request-defaults.json`)
> requires the regen. When in doubt, regen.
>
> CI's "Regenerate pipeline outputs" step runs the same two commands
> (`testsuite:generate` + `generate:request-validation`) under
> `TEST_SEED=snapshot-baseline`. The `npm run pipeline` script also
> works but additionally re-fetches the spec, which is slower and
> usually unnecessary.

For Layer-3 invariant changes you must run the regen step or the test
file aborts with a "graph not found" / "scenarios directory not found"
error.

> **`npm run build:ontology` is a separate step.** Run it whenever you
> edit any TypeScript file under `path-analyser/src/ontology/` (e.g.
> `edgeSchema.ts`). It regenerates the committed JSON Schema artefacts
> under `ontology/vocabulary/` that external SPARQL/SHACL/OWL tooling
> reads. A Layer-3 drift-detector invariant in
> `configs/<config>/regression-invariants.test.ts` fails if the
> committed JSON drifts from the TS source of truth, so a stale file
> will surface as a test failure rather than shipping silently.

## Terminal commands (agent tooling)

- Avoid heredocs (`<< EOF`) when running shell commands through an AI
  agent or other automation tool — they don't work reliably in zsh on
  macOS and produce confusing failures that look like syntax errors.
- Prefer the agent's native file-editing tools for creating or modifying
  files. Don't pipe content through `cat > file` from the shell.
- Appending a single line with `echo` or `printf >> file` is fine.

## Boundaries

**Always:**
- Follow the layered test strategy and the standing red/green/class-scoped
  rule for extractor and planner changes.
- Treat `configs/<active>/spec-pin.json` (e.g. `configs/camunda-oca/spec-pin.json`)
  as the source of truth for which upstream spec the invariants run against.
- Keep fixtures tiny and named after the property they guard.

**Ask first:**
- Bumping the pinned upstream spec ref (it can ripple through many
  invariants).
- Modifying any `configs/<name>/{domain-semantics,filter-providers,request-defaults}.json` —
  these are configuration, not code, and changes shift many generated
  outputs at once.
- Adding a new emitter target (`path-analyser/src/codegen/emitter.ts`) —
  the contract is currently experimental.
- **Adding a parallel implementation of an existing pipeline stage**
  (a new scenario builder alongside `scenarioGenerator.ts`, a new
  Playwright emitter alongside `materializer/src/playwright/emitter.ts`,
  a new feature-coverage generator alongside `featureCoverageGenerator.ts`,
  etc.). In the PR description, justify why a unification with the
  existing canonical implementation is not possible. Parallel
  implementations drift: every diverged code path silently grows
  bug-fix asymmetries and feature gaps that don't surface until much
  later (see issues #286 and #288 for two concurrent examples of this
  failure mode). If the new requirement genuinely doesn't fit the
  canonical implementation, prefer extending the canonical one — even
  if the extension is larger than the parallel implementation would be.

**Never:**
- Reintroduce an end-to-end snapshot/manifest guard (it was retired
  deliberately — see README §Regression Testing).
- Use `as T` type assertions outside imports / `as const` without a
  justified `// biome-ignore lint/plugin:` comment.
- `git push --force` on `main`.
- Commit `dist/`, `spec/`, or `**/generated/` (all gitignored).

## Upstream dependencies

These are upstream — when they misbehave, report it; do not work around
them here:

- [`camunda-schema-bundler`](https://github.com/camunda/camunda-schema-bundler) — bundles upstream multi-file spec
- Upstream Camunda OpenAPI spec at `camunda/camunda` — pinned by
  `configs/camunda-oca/spec-pin.json`
