import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  EventualWaitSpec,
  ObserveStep,
  RequestStep,
  TemplateScenarioFile,
} from 'path-analyser/types';
import { computeUniqueBindings, emitCtxSeeding } from './ctxSeeding.js';
import {
  authHeadersCall,
  buildUrlExpression,
  escapeQuotes,
  reindent,
  renderEventualWait,
  renderInlineStepLines,
  resolveScenarioServerOverride,
  stepNeedsAwaitForOp,
  toOptionalAccessor,
} from './stepRenderer.js';

/**
 * Per-suite globals used by the universal-seed prologue (Lift 22 / #270).
 * Mirrors the subset of {@link GlobalContextSeed} the existing per-endpoint
 * emitter consumes — kept narrow so the template emitter does not depend on
 * any planner-side type that may grow new fields.
 */
export interface TemplateGlobalContextSeed {
  binding: string;
  seedRule: string;
  /**
   * Mirrors `GlobalContextSeed.omitWhenUnbound` (#342). When `true`,
   * `emitCtxSeeding` in `ctxSeeding.ts` skips this entry in BOTH the
   * universal-seed prologue AND the per-scenario `seedBindings` loop
   * for consumer-only scenarios; only scenarios that must mint a
   * fresh value to send (signalled by membership in the emitter's
   * `uniqueBindings` set — see #320) still seed the binding. Without
   * this field threaded through to `emitCtxSeeding`, template suites
   * would auto-seed consumer-only bindings like `tenantIdVar` and
   * send a fabricated value on the wire that the broker rejects as
   * unknown.
   */
  omitWhenUnbound?: boolean;
}

export interface EmitTemplateSuitesOptions {
  /**
   * Absolute path to a template's scenarios directory, i.e.
   * `generated/<config>/scenarios/templates/<TemplateName>/`
   * (e.g. `EdgeLifecycle`, `EntityLifecycle`, `RestoreLifecycle`). Each
   * `.json` underneath is read and rendered to one
   * `<Subject>.lifecycle.spec.ts`.
   */
  scenariosDir: string;
  /**
   * Absolute path to the destination directory, i.e.
   * `generated/<config>/playwright/templates/<TemplateName>/`. Wiped
   * and recreated by the caller (the materializer's `run()`).
   */
  outDir: string;
  /**
   * Forwarded verbatim from the materializer's per-endpoint emit path —
   * keeps the universal-seed prologue identical across both code paths so
   * a future schema change cannot leave the template suites silently
   * referencing an obsolete binding name.
   */
  globalContextSeeds: readonly TemplateGlobalContextSeed[];
  /**
   * Per-config binding → runtime env-var overrides (config.json →
   * `clientMintedFixtures`). Forwarded to `emitCtxSeeding` as
   * `fixtureEnvByBinding` so lifecycle suites honour the same fixtures as the
   * per-endpoint emitter (e.g. `contentVar` → a valid BPMN document for
   * createFile). Undefined for configs that ship none.
   */
  clientMintedFixtures?: Readonly<Record<string, string>>;
  /**
   * Routes whose success response has a schema in `responses.json`, as `METHOD /path/{param} 200`
   * (see {@link responseRouteKey}). A lifecycle step that calls one of them also runs
   * `validateResponse`, like the per-endpoint feature specs. Omitted: no body validation.
   */
  validatedRoutes?: ReadonlySet<string>;
  /**
   * Called for a template file that fails to parse or emit (#854 review); the
   * file is skipped either way. The materializer passes its EmissionFailures
   * so these are reported with the feature and variant failures. Without it,
   * the plain warning is logged.
   */
  onError?: (file: string, error: unknown) => void;
  /**
   * Applied to each rendered suite before it is written, with the suite's
   * file name. The playwright-c8ctl target uses it to point the suite's
   * `test` import at its transport; the Playwright target omits it.
   */
  transformSource?: (source: string, fileName: string) => string;
}

/** The key {@link EmitTemplateSuitesOptions.validatedRoutes} uses for a route and expected status. */
export function responseRouteKey(method: string, pathTemplate: string, status: number): string {
  return `${method.toUpperCase()} ${pathTemplate} ${status}`;
}

/**
 * The routes (`METHOD /path 200`) that have a 200 response schema in the suite's `responses.json`,
 * for the lifecycle emitter to validate. `materializeResponseSchemas` has just written the file, so
 * a missing or malformed one is an error rather than a reason to silently skip validation.
 */
export async function loadValidatedRoutes(outDir: string): Promise<Set<string>> {
  const file = path.join(outDir, 'json-body-assertions', 'responses.json');
  const raw: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
  const entries =
    typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'responses') : undefined;
  if (!Array.isArray(entries)) {
    throw new Error(`${file}: expected a "responses" array.`);
  }
  const routes = new Set<string>();
  for (const e of entries) {
    if (typeof e !== 'object' || e === null) continue;
    const method: unknown = Reflect.get(e, 'method');
    const route: unknown = Reflect.get(e, 'path');
    const status: unknown = Reflect.get(e, 'status');
    if (typeof method === 'string' && typeof route === 'string' && status === '200') {
      routes.add(responseRouteKey(method, route, 200));
    }
  }
  return routes;
}

/**
 * Validate the response body against its schema after a lifecycle step, when the route has
 * one. Needs `url` and `headers` locals in scope, which every step renderer declares.
 */
function appendResponseValidation(
  lines: string[],
  step: RequestStep,
  respVar: string,
  idx: number,
  status: number,
  indent: string,
  validatedRoutes: ReadonlySet<string> | undefined,
): void {
  if (!validatedRoutes?.has(responseRouteKey(step.method, step.pathTemplate, status))) return;
  const method = JSON.stringify(step.method.toUpperCase());
  const hasBody =
    (step.bodyKind === 'json' && step.bodyTemplate) ||
    (step.bodyKind === 'multipart' && step.multipartTemplate);
  const evidence = `{ operationId: ${JSON.stringify(step.operationId)}, method: ${method}, url, headers, body: ${hasBody ? `body${idx + 1}` : 'undefined'}, expectedStatus: ${status} }`;
  lines.push(`${indent}try {`);
  lines.push(
    `${indent}  await validateResponse({ path: ${JSON.stringify(step.pathTemplate)}, method: ${method}, status: ${JSON.stringify(String(status))} }, ${respVar}, { responsesFilePath: __responsesFile });`,
  );
  lines.push(`${indent}} catch (e) {`);
  lines.push(
    `${indent}  await attachEvidenceOnFailure(testInfo, ${respVar}, ${evidence}, String(e));`,
  );
  lines.push(`${indent}  throw e;`);
  lines.push(`${indent}}`);
}

/** Adds the validateResponse import and schema-file constant to a rendered suite that uses them. */
function withResponseValidationHeader(source: string): string {
  if (!source.includes('validateResponse(')) return source;
  const lines = source.split('\n');
  const firstImport = lines.findIndex((l) => l.startsWith('import '));
  lines.splice(firstImport + 1, 0, "import { validateResponse } from 'assert-json-body';");
  const seedAt = lines.findIndex((l) => l.startsWith('initSpecSalt('));
  lines.splice(
    seedAt + 1,
    0,
    '',
    `const __responsesFile = \`\${import.meta.dirname}/../../json-body-assertions/responses.json\`;`,
  );
  return lines.join('\n');
}

/**
 * Read every lifecycle template scenario JSON from `scenariosDir` and
 * write one Playwright suite per subject to `outDir`. `renderLifecycleSuite`
 * dispatches by template:
 *   - **EdgeLifecycle** (membership-search observe) and **EntityLifecycle**
 *     (#280 — get-by-id status observe) share the fixed 5-step shape below,
 *     routed by `TemplateScenarioFile.subjectKind` ('Edge' vs 'Entity').
 *   - **RestoreLifecycle** (#426) has its own 7-step shape and a dedicated
 *     render path (`renderRestoreLifecycleSuite`), routed by `templateName`;
 *     see that function for its step sequence.
 *
 * The 5-step Edge/Entity shape (both share steps 1–4, differ on 5/7):
 *   1. universal-seed prologue (one `ctx.<binding> ??= seedBinding(...)`
 *      per configured GlobalContextSeed),
 *   2. one `seedBinding('<name>')` per `PrereqChainStep.seedBindings`
 *      entry not already covered by (1),
 *   3. inline render of each `PrereqChainStep.requestPlan` step,
 *   4. inline render of the `InvokeStep.requestPlan` (the establisher),
 *   5. inline render of the present-`ObserveStep` (membership assertion
 *      for Edge / get-by-id status 200 assertion for Entity),
 *   6. inline render of the revoke `InvokeStep.requestPlan`,
 *   7. inline render of the absent-`ObserveStep` (membership assertion
 *      for Edge / get-by-id status 404 assertion with expect404-mode
 *      awaitEventually for Entity).
 *
 * Returns the absolute paths of files written, in emit order.
 */
export async function emitTemplateSuites(opts: EmitTemplateSuitesOptions): Promise<string[]> {
  // Validate the two seed fields this emitter interpolates directly into
  // single-quoted TS string literals (binding + seedRule) so a malformed
  // or hostile seed value cannot produce invalid (or unsafe) generated
  // code. The per-endpoint emitter's `assertSafeGlobalContextSeeds`
  // helper expects the full GlobalContextSeed schema (fieldName,
  // omitWhenUnbound, …) which this entry point does not see — callers
  // project to the narrow {binding, seedRule} shape on the way in. The
  // local check below covers the same risk surface (string-literal
  // injection) for that narrower payload. (#274 review.)
  assertSafeTemplateSeeds(opts.globalContextSeeds);
  let entries: string[];
  try {
    entries = await fs.readdir(opts.scenariosDir);
  } catch (e) {
    if (typeof e === 'object' && e !== null && 'code' in e && Reflect.get(e, 'code') === 'ENOENT') {
      return [];
    }
    throw e;
  }
  const jsonFiles = entries.filter((f) => f.endsWith('.json')).sort();
  await fs.mkdir(opts.outDir, { recursive: true });
  const written: string[] = [];
  for (const f of jsonFiles) {
    // Isolate one bad template file from the rest, mirroring the per-file
    // try/catch around feature/variant emission in materializer/src/index.ts
    // (`Skipping file (parse/emission failed): ...`). Before this guard, a
    // throw here (e.g. resolveScenarioServerOverride rejecting a scenario
    // that mixes overridden and non-overridden operations) propagated all
    // the way out of `emitTemplateSuites`, past its uncaught call site in
    // index.ts, aborting the entire materializer run — including every
    // already-planned feature/variant/template suite (#564 review).
    try {
      const raw = await fs.readFile(path.join(opts.scenariosDir, f), 'utf8');
      const parsed = parseTemplateScenarioFile(raw, f);
      const rendered = withResponseValidationHeader(
        renderLifecycleSuite(
          parsed,
          opts.globalContextSeeds,
          opts.clientMintedFixtures,
          opts.validatedRoutes,
        ),
      );
      const fileName = `${parsed.subjectName}.lifecycle.spec.ts`;
      const source = opts.transformSource ? opts.transformSource(rendered, fileName) : rendered;
      const outPath = path.join(opts.outDir, fileName);
      await fs.writeFile(outPath, source, 'utf8');
      written.push(outPath);
    } catch (e) {
      if (opts.onError) {
        opts.onError(f, e);
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn('Skipping template file (parse/emission failed):', f, msg);
      }
    }
  }
  return written;
}

// ---------------------------------------------------------------------------
// Parsing (runtime contract boundary)
// ---------------------------------------------------------------------------

function parseTemplateScenarioFile(raw: string, fileName: string): TemplateScenarioFile {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new Error(
      `Template scenario file ${fileName} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // The on-disk shape is owned by the planner-side TemplateScenarioFile type.
  // The scenario instantiator wrote it, the L3 invariants assert its shape,
  // and the runtime call paths below access only fields the invariants
  // already guard. Suppression is the documented escape hatch for parsed
  // JSON at a contract boundary.
  // biome-ignore lint/plugin: runtime contract boundary for parsed JSON
  return json as TemplateScenarioFile;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderLifecycleSuite(
  file: TemplateScenarioFile,
  globalContextSeeds: readonly TemplateGlobalContextSeed[],
  clientMintedFixtures?: Readonly<Record<string, string>>,
  validatedRoutes?: ReadonlySet<string>,
): string {
  const scenario = file.scenario;
  const steps = scenario.steps;
  // #426 — RestoreLifecycle is a 7-step Entity-subject template
  // (create → present → soft-delete → absent → restore → present). It
  // shares the statusOnly observe assertion and the per-step helpers with
  // EntityLifecycle but has its own step sequence, so it renders through a
  // dedicated path rather than the fixed 5-step lifecycle below.
  if (file.templateName === 'RestoreLifecycle') {
    return renderRestoreLifecycleSuite(
      file,
      globalContextSeeds,
      clientMintedFixtures,
      validatedRoutes,
    );
  }
  // Validate template shape before emit. The L3 invariants already
  // guarantee this on `npm test`, but the emitter is its own entry point
  // (materializer CLI, future per-suite invocations) and must not produce
  // a syntactically valid spec that secretly elides a step.
  const subjectKind = file.subjectKind;
  if (subjectKind === 'RuntimeEntity') {
    // RuntimeEntity templates share the 3-step shape but differ on the
    // observe step's assertion kind: `fieldEquals` (#305 Phase 4,
    // UpdatedFieldVisibleOnReadBack) vs `stateEquals` (#305 Phase 5d /
    // #189, StateTransitionVisibleAfterAction). Dispatch on the third
    // step's assertion kind so each render path is self-contained.
    if (steps.length !== 3) {
      throw new Error(
        `RuntimeEntity template ${file.subjectName} must have exactly 3 steps; got ${steps.length}.`,
      );
    }
    const observe = steps[2];
    if (observe.kind !== 'observe') {
      throw new Error(
        `RuntimeEntity template ${file.subjectName} step 2 must be an observe step (got '${observe.kind}').`,
      );
    }
    if (observe.assertion.kind === 'fieldEquals') {
      return renderReadBackSuite(file, globalContextSeeds, clientMintedFixtures);
    }
    if (observe.assertion.kind === 'stateEquals') {
      return renderStateTransitionSuite(file, globalContextSeeds, clientMintedFixtures);
    }
    throw new Error(
      `RuntimeEntity template ${file.subjectName} observe.assertion.kind must be 'fieldEquals' or 'stateEquals' (got '${observe.assertion.kind}').`,
    );
  }
  if (subjectKind !== 'Edge' && subjectKind !== 'Entity') {
    throw new Error(
      `Unknown subjectKind '${String(subjectKind)}' on template scenario for ${file.subjectName}.`,
    );
  }
  const templateLabel = subjectKind === 'Edge' ? 'EdgeLifecycle' : 'EntityLifecycle';
  if (steps.length !== 5) {
    throw new Error(
      `${templateLabel} template ${file.subjectName} must have exactly 5 steps; got ${steps.length}.`,
    );
  }
  const [prereq, establish, observePresent, revoke, observeAbsent] = steps;
  if (prereq.kind !== 'prereqChain') {
    throw new Error(`Step 0 of ${file.subjectName} must be a prereqChain step.`);
  }
  if (establish.kind !== 'invoke') {
    throw new Error(`Step 1 of ${file.subjectName} must be an invoke step.`);
  }
  if (
    observePresent.kind !== 'observe' ||
    observePresent.assertion.kind === 'fieldEquals' ||
    observePresent.assertion.kind === 'stateEquals' ||
    observePresent.assertion.expect !== 'present'
  ) {
    throw new Error(`Step 2 of ${file.subjectName} must be a present-observe step.`);
  }
  if (revoke.kind !== 'invoke') {
    throw new Error(`Step 3 of ${file.subjectName} must be an invoke step.`);
  }
  if (
    observeAbsent.kind !== 'observe' ||
    observeAbsent.assertion.kind === 'fieldEquals' ||
    observeAbsent.assertion.kind === 'stateEquals' ||
    observeAbsent.assertion.expect !== 'absent'
  ) {
    throw new Error(`Step 4 of ${file.subjectName} must be an absent-observe step.`);
  }
  // Per-subject assertion-kind consistency check. The instantiator
  // pairs Edge templates with `membership` assertions and Entity
  // templates with `statusOnly`; a divergence here means a bad
  // scenario file slipped past validation.
  const expectedAssertionKind = subjectKind === 'Edge' ? 'membership' : 'statusOnly';
  if (
    observePresent.assertion.kind !== expectedAssertionKind ||
    observeAbsent.assertion.kind !== expectedAssertionKind
  ) {
    throw new Error(
      `${templateLabel} ${file.subjectName}: expected observe assertion kind '${expectedAssertionKind}', got present='${observePresent.assertion.kind}' / absent='${observeAbsent.assertion.kind}'.`,
    );
  }

  // Collect every RequestStep the suite will render so the per-suite
  // import list reflects the actual code paths emitted below. The
  // emitter has three optional helpers (extractInto, awaitEventually)
  // whose imports must be omitted when unused — otherwise the
  // strict-mode generated-suites typecheck flags
  // `noUnusedImports` and CI fails.
  const allRequestSteps: RequestStep[] = [
    ...prereq.requestPlan,
    establish.requestPlan,
    observePresent.requestPlan,
    revoke.requestPlan,
    observeAbsent.requestPlan,
  ];
  const ecOps = new Set<string>(scenario.eventuallyConsistentOps ?? []);
  // `needsAwaitEventually` covers BOTH eventual-state waits (PR B style
  // annotated waits) AND read-shape steps whose operationId is in the
  // ABox EC set. The latter mirrors the per-endpoint emitter's wrap
  // decision (`stepNeedsAwaitForOp`) so the two emitters cannot drift
  // on which steps get awaitEventually() wrapping.
  //
  // For EntityLifecycle (#280), the absent-observe step's requestPlan
  // expects 200 (the per-endpoint scenario's planned shape), so the
  // standard `stepNeedsAwaitForOp` predicate evaluates against the
  // wrong target status. We separately consult `ecOps.has(observeOpId)`
  // for any Entity observe-by-id step so the import is included.
  const needsExtractInto = allRequestSteps.some((rp) => (rp.extract?.length ?? 0) > 0);
  const needsAwaitEventually =
    allRequestSteps.some((rp) => (rp.eventualWaitsAfter?.length ?? 0) > 0) ||
    allRequestSteps.some((rp) => stepNeedsAwaitForOp(rp, ecOps)) ||
    (subjectKind === 'Entity' &&
      (ecOps.has(observePresent.operationId) || ecOps.has(observeAbsent.operationId)));
  // Multipart steps (e.g. createDocument) inline a `resolveFixture(...)`
  // call on the @@FILE: branch. Without this import the generated suite
  // fails the strict-mode typecheck. Roles aren't in scope for template
  // suites today (no role bundles wired into emitTemplateSuites), so
  // every multipart step falls through to the inline path.
  const needsResolveFixture = allRequestSteps.some(
    (rp) => rp.bodyKind === 'multipart' && !!rp.multipartTemplate,
  );

  const lines: string[] = [];
  lines.push("import { expect, test } from '@playwright/test';");
  lines.push("import { authHeaders, buildBaseUrl } from '../../support/env';");
  lines.push("import { attachEvidenceOnFailure } from '../../support/evidence';");
  const seedingImports = ['initSpecSalt', 'seedBinding'];
  if (needsExtractInto) seedingImports.push('extractInto');
  lines.push(`import { ${seedingImports.join(', ')} } from '../../support/seeding';`);
  if (needsAwaitEventually) {
    lines.push("import { awaitEventually } from '../../support/await-eventually';");
  }
  if (needsResolveFixture) {
    lines.push("import { resolveFixture } from '../../support/fixtures';");
  }
  lines.push('');
  lines.push(`initSpecSalt('${file.subjectName}.lifecycle');`);
  lines.push('');
  lines.push(`test.describe('${file.subjectName} lifecycle', () => {`);
  lines.push(
    `  test('establish ${file.subjectName}, observe present, revoke, observe absent', async ({ request }, testInfo) => {`,
  );
  const serverOverride = resolveScenarioServerOverride(allRequestSteps);
  lines.push(`    const baseUrl = buildBaseUrl(${serverOverride !== undefined});`);
  lines.push('    const ctx: Record<string, unknown> = {};');

  // Canonical seeding: literals → planner seedBindings → universal
  // prologue. Shared with `emitter.ts` via `emitCtxSeeding` (#286) so
  // the two emitters can no longer drift on form or ordering.
  lines.push(
    ...emitCtxSeeding({
      indent: '    ',
      bindings: prereq.bindings,
      seedBindings: prereq.seedBindings,
      globalContextSeeds,
      uniqueBindings: computeUniqueBindings(allRequestSteps),
      fixtureEnvByBinding: clientMintedFixtures,
    }),
  );

  // (3) prereqChain inline
  let stepIdx = 0;
  for (const rp of prereq.requestPlan) {
    lines.push('');
    appendInlineRequestStep(
      lines,
      rp,
      stepIdx,
      `prereq: ${rp.operationId}`,
      ecOps,
      validatedRoutes,
    );
    stepIdx++;
  }

  // (4) establish invoke
  lines.push('');
  appendInlineRequestStep(
    lines,
    establish.requestPlan,
    stepIdx,
    `invoke (establish): ${establish.operationId}`,
    ecOps,
    validatedRoutes,
  );
  stepIdx++;

  // (5) observe present
  lines.push('');
  appendObserveStep(
    lines,
    observePresent,
    scenario.bindings,
    stepIdx,
    'observe (present)',
    ecOps,
    validatedRoutes,
  );
  stepIdx++;

  // (6) revoke invoke
  lines.push('');
  appendInlineRequestStep(
    lines,
    revoke.requestPlan,
    stepIdx,
    `invoke (revoke): ${revoke.operationId}`,
    ecOps,
    validatedRoutes,
  );
  stepIdx++;

  // (7) observe absent
  lines.push('');
  appendObserveStep(
    lines,
    observeAbsent,
    scenario.bindings,
    stepIdx,
    'observe (absent)',
    ecOps,
    validatedRoutes,
  );

  lines.push('  });');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

/**
 * #426 — RestoreLifecycle suite emitter.
 *
 * Renders the 7-step soft-delete-restore lifecycle:
 *   prereqChain → invoke(create) → observe(present, 200)
 *     → invoke(soft-delete) → observe(absent, 404)
 *     → invoke(restore) → observe(present, 200)
 *
 * Reuses the same per-step helpers and import-detection logic as
 * `renderLifecycleSuite`; only the step sequence and the test title differ.
 */
function renderRestoreLifecycleSuite(
  file: TemplateScenarioFile,
  globalContextSeeds: readonly TemplateGlobalContextSeed[],
  clientMintedFixtures?: Readonly<Record<string, string>>,
  validatedRoutes?: ReadonlySet<string>,
): string {
  const scenario = file.scenario;
  const steps = scenario.steps;
  if (steps.length !== 7) {
    throw new Error(
      `RestoreLifecycle template ${file.subjectName} must have exactly 7 steps; got ${steps.length}.`,
    );
  }
  const [prereq, establish, observePresent1, revoke, observeAbsent, restore, observePresent2] =
    steps;
  if (prereq.kind !== 'prereqChain') {
    throw new Error(`Step 0 of ${file.subjectName} must be a prereqChain step.`);
  }
  if (establish.kind !== 'invoke') {
    throw new Error(`Step 1 of ${file.subjectName} must be an invoke step (create).`);
  }
  if (revoke.kind !== 'invoke') {
    throw new Error(`Step 3 of ${file.subjectName} must be an invoke step (soft-delete).`);
  }
  if (restore.kind !== 'invoke') {
    throw new Error(`Step 5 of ${file.subjectName} must be an invoke step (restore).`);
  }
  for (const [i, s] of [
    [2, observePresent1],
    [6, observePresent2],
  ] as const) {
    if (
      s.kind !== 'observe' ||
      s.assertion.kind !== 'statusOnly' ||
      s.assertion.expect !== 'present'
    ) {
      throw new Error(`Step ${i} of ${file.subjectName} must be a present-observe step.`);
    }
  }
  if (
    observeAbsent.kind !== 'observe' ||
    observeAbsent.assertion.kind !== 'statusOnly' ||
    observeAbsent.assertion.expect !== 'absent'
  ) {
    throw new Error(`Step 4 of ${file.subjectName} must be an absent-observe step.`);
  }
  // Narrow the present-observe steps for the render calls below.
  if (observePresent1.kind !== 'observe' || observePresent2.kind !== 'observe') {
    throw new Error(`RestoreLifecycle ${file.subjectName}: present steps must be observe steps.`);
  }

  const allRequestSteps: RequestStep[] = [
    ...prereq.requestPlan,
    establish.requestPlan,
    observePresent1.requestPlan,
    revoke.requestPlan,
    observeAbsent.requestPlan,
    restore.requestPlan,
    observePresent2.requestPlan,
  ];
  const ecOps = new Set<string>(scenario.eventuallyConsistentOps ?? []);
  const observeOpIds = [
    observePresent1.operationId,
    observeAbsent.operationId,
    observePresent2.operationId,
  ];
  const needsExtractInto = allRequestSteps.some((rp) => (rp.extract?.length ?? 0) > 0);
  const needsAwaitEventually =
    allRequestSteps.some((rp) => (rp.eventualWaitsAfter?.length ?? 0) > 0) ||
    allRequestSteps.some((rp) => stepNeedsAwaitForOp(rp, ecOps)) ||
    observeOpIds.some((opId) => ecOps.has(opId));
  const needsResolveFixture = allRequestSteps.some(
    (rp) => rp.bodyKind === 'multipart' && !!rp.multipartTemplate,
  );

  const lines: string[] = [];
  lines.push("import { expect, test } from '@playwright/test';");
  lines.push("import { authHeaders, buildBaseUrl } from '../../support/env';");
  lines.push("import { attachEvidenceOnFailure } from '../../support/evidence';");
  const seedingImports = ['initSpecSalt', 'seedBinding'];
  if (needsExtractInto) seedingImports.push('extractInto');
  lines.push(`import { ${seedingImports.join(', ')} } from '../../support/seeding';`);
  if (needsAwaitEventually) {
    lines.push("import { awaitEventually } from '../../support/await-eventually';");
  }
  if (needsResolveFixture) {
    lines.push("import { resolveFixture } from '../../support/fixtures';");
  }
  lines.push('');
  lines.push(`initSpecSalt('${file.subjectName}.restore-lifecycle');`);
  lines.push('');
  lines.push(`test.describe('${file.subjectName} restore lifecycle', () => {`);
  lines.push(
    `  test('establish ${file.subjectName}, soft-delete, restore, observe present', async ({ request }, testInfo) => {`,
  );
  const serverOverride = resolveScenarioServerOverride(allRequestSteps);
  lines.push(`    const baseUrl = buildBaseUrl(${serverOverride !== undefined});`);
  lines.push('    const ctx: Record<string, unknown> = {};');
  lines.push(
    ...emitCtxSeeding({
      indent: '    ',
      bindings: prereq.bindings,
      seedBindings: prereq.seedBindings,
      globalContextSeeds,
      uniqueBindings: computeUniqueBindings(allRequestSteps),
      fixtureEnvByBinding: clientMintedFixtures,
    }),
  );

  let stepIdx = 0;
  for (const rp of prereq.requestPlan) {
    lines.push('');
    appendInlineRequestStep(
      lines,
      rp,
      stepIdx,
      `prereq: ${rp.operationId}`,
      ecOps,
      validatedRoutes,
    );
    stepIdx++;
  }
  lines.push('');
  appendInlineRequestStep(
    lines,
    establish.requestPlan,
    stepIdx,
    `invoke (establish): ${establish.operationId}`,
    ecOps,
    validatedRoutes,
  );
  stepIdx++;
  lines.push('');
  appendObserveStep(
    lines,
    observePresent1,
    scenario.bindings,
    stepIdx,
    'observe (present)',
    ecOps,
    validatedRoutes,
  );
  stepIdx++;
  lines.push('');
  appendInlineRequestStep(
    lines,
    revoke.requestPlan,
    stepIdx,
    `invoke (soft-delete): ${revoke.operationId}`,
    ecOps,
    validatedRoutes,
  );
  stepIdx++;
  lines.push('');
  appendObserveStep(
    lines,
    observeAbsent,
    scenario.bindings,
    stepIdx,
    'observe (absent)',
    ecOps,
    validatedRoutes,
  );
  stepIdx++;
  lines.push('');
  appendInlineRequestStep(
    lines,
    restore.requestPlan,
    stepIdx,
    `invoke (restore): ${restore.operationId}`,
    ecOps,
    validatedRoutes,
  );
  stepIdx++;
  lines.push('');
  appendObserveStep(
    lines,
    observePresent2,
    scenario.bindings,
    stepIdx,
    'observe (present, restored)',
    ecOps,
    validatedRoutes,
  );

  lines.push('  });');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Per-step rendering — delegates to the shared `stepRenderer` module so
// the template and per-endpoint emitters cannot drift on placeholder
// substitution, eventual-consistency wrapping, body emission, status
// assertion, or extract shape (#270 review: avoid the divergence class).
// ---------------------------------------------------------------------------

const EXTRA_INDENT = '  '; // +2 spaces vs the shared renderer's 4-space baseline
// Shared `renderEventualWait` emits at 2-space outer indent. Template
// suite's `await test.step(...)` calls live at 4-space depth (inside
// `describe → test`), so waits become true siblings of the step at
// +2 spaces re-indent — NOT +4 (which would over-indent them past the
// step body). (#274 review.)
const WAIT_INDENT = '  ';

function appendInlineRequestStep(
  lines: string[],
  step: RequestStep,
  idx: number,
  label: string,
  ecOps: ReadonlySet<string>,
  validatedRoutes?: ReadonlySet<string>,
): void {
  const respVar = `resp${idx + 1}`;
  const urlExpr = buildUrlExpression(step.pathTemplate, step);
  const method = step.method.toLowerCase();
  lines.push(`    await test.step('${escapeQuotes(label)}', async () => {`);
  // The shared `renderInlineStepLines` returns lines at 4-space indent
  // (the per-endpoint emitter's baseline). Re-indent by +2 to fit the
  // template suite's deeper nesting (`describe → test → test.step`).
  const inline = renderInlineStepLines({
    step,
    idx,
    varName: respVar,
    urlExpr,
    method,
    shouldAwaitEventually: stepNeedsAwaitForOp(step, ecOps),
  });
  for (const line of reindent(inline, EXTRA_INDENT)) lines.push(line);
  appendResponseValidation(
    lines,
    step,
    respVar,
    idx,
    step.expect.status,
    '      ',
    validatedRoutes,
  );
  appendExtracts(lines, step, respVar, idx, '      ');
  lines.push('    });');
  for (const wait of step.eventualWaitsAfter ?? []) {
    appendEventualWait(lines, wait, idx);
  }
}

function appendObserveStep(
  lines: string[],
  step: ObserveStep,
  scenarioBindings: Record<string, string>,
  idx: number,
  label: string,
  ecOps: ReadonlySet<string>,
  validatedRoutes?: ReadonlySet<string>,
): void {
  if (step.assertion.kind === 'statusOnly') {
    appendObserveByIdStatusStep(lines, step, idx, label, ecOps, validatedRoutes);
    return;
  }
  appendObserveMembershipStep(lines, step, scenarioBindings, idx, label, ecOps, validatedRoutes);
}

/**
 * #280 — EntityLifecycle observe rendering: GET-by-id with a
 * status-only assertion (no body inspection, no membership search).
 *
 * For eventually-consistent observation ops, the absent case
 * (`expectedStatus === 404`) wraps the fetch in
 * `awaitEventually({ expect404: true })` so 404 becomes the success
 * terminator and 200 keeps polling. The present case wraps in default
 * awaitEventually (404 = retry, 200 = success). For non-EC ops both
 * cases emit a plain `request.get(...)` call.
 */
function appendObserveByIdStatusStep(
  lines: string[],
  step: ObserveStep,
  idx: number,
  label: string,
  ecOps: ReadonlySet<string>,
  validatedRoutes?: ReadonlySet<string>,
): void {
  if (step.assertion.kind !== 'statusOnly') {
    throw new Error(
      `appendObserveByIdStatusStep called with assertion.kind='${step.assertion.kind}'`,
    );
  }
  const respVar = `resp${idx + 1}`;
  const urlExpr = buildUrlExpression(step.requestPlan.pathTemplate, step.requestPlan);
  const method = step.requestPlan.method.toLowerCase();
  const expectedStatus = step.assertion.expectedStatus;
  const isEC = ecOps.has(step.operationId);
  // Only retry on a status mismatch when the op is EC. For the
  // present case we use default awaitEventually behaviour (404 →
  // retry, 200 → success). For the absent case we flip polarity with
  // `expect404: true` (200 → keep polling, 404 → success).
  const wrap = isEC;
  const useExpect404 = isEC && expectedStatus === 404;

  lines.push(`    await test.step('${escapeQuotes(label)}', async () => {`);
  lines.push(`      const url = baseUrl + ${urlExpr};`);
  lines.push(`      const headers = await ${authHeadersCall(step.requestPlan.serverOverride)};`);
  if (wrap) {
    lines.push(`      const ${respVar} = await awaitEventually(`);
    lines.push(`        async () => request.${method}(url, { headers }),`);
    lines.push(`        {`);
    lines.push(`          method: '${step.requestPlan.method.toUpperCase()}',`);
    lines.push(`          operationId: '${step.operationId}',`);
    if (useExpect404) lines.push(`          expect404: true,`);
    lines.push(`        },`);
    lines.push(`      );`);
  } else {
    lines.push(`      const ${respVar} = await request.${method}(url, { headers });`);
  }
  lines.push(`      if (${respVar}.status() !== ${expectedStatus}) {`);
  lines.push(`        try { console.error('Response body:', await ${respVar}.text()); } catch {}`);
  lines.push('      }');
  lines.push(
    `      await attachEvidenceOnFailure(testInfo, ${respVar}, { operationId: ${JSON.stringify(step.operationId)}, method: ${JSON.stringify(step.requestPlan.method.toUpperCase())}, url, headers, expectedStatus: ${expectedStatus} });`,
  );
  lines.push(`      expect(${respVar}.status()).toBe(${expectedStatus});`);
  appendResponseValidation(
    lines,
    step.requestPlan,
    respVar,
    idx,
    expectedStatus,
    '      ',
    validatedRoutes,
  );
  lines.push('    });');
}

function appendObserveMembershipStep(
  lines: string[],
  step: ObserveStep,
  scenarioBindings: Record<string, string>,
  idx: number,
  label: string,
  ecOps: ReadonlySet<string>,
  validatedRoutes?: ReadonlySet<string>,
): void {
  if (step.assertion.kind !== 'membership') {
    throw new Error(
      `appendObserveMembershipStep called with assertion.kind='${step.assertion.kind}'`,
    );
  }
  const respVar = `resp${idx + 1}`;
  const urlExpr = buildUrlExpression(step.requestPlan.pathTemplate, step.requestPlan);
  const method = step.requestPlan.method.toLowerCase();
  // Resolve binding name + access chains early so we can build the
  // awaitEventually predicate (passed into `renderInlineStepLines`)
  // and the post-call membership assertion from the same data. Both
  // must agree on polarity and target binding \u2014 see #342 follow-up:
  // without the predicate, the default `items.length > 0` heuristic
  // drives polling and the absent case times out on a legitimately
  // empty page (e.g. searchUsersForTenant after the only membership
  // was unassigned).
  const bindingName = resolveBindingNameForSemantic(
    step.assertion.membershipSemanticType,
    scenarioBindings,
  );
  const elementSegments = step.assertion.elementField.split('.').filter((s) => s.length > 0);
  if (elementSegments.length === 0) {
    throw new Error(`Empty elementField on observe assertion for operationId=${step.operationId}.`);
  }
  const shouldWrap = stepNeedsAwaitForOp(step.requestPlan, ecOps);
  const predicateExpr = shouldWrap
    ? buildMembershipPredicateExpr({
        arrayPath: step.assertion.arrayPath,
        elementSegments,
        bindingName,
        expect: step.assertion.expect,
      })
    : undefined;
  lines.push(`    await test.step('${escapeQuotes(label)}', async () => {`);
  const inline = renderInlineStepLines({
    step: step.requestPlan,
    idx,
    varName: respVar,
    urlExpr,
    method,
    shouldAwaitEventually: shouldWrap,
    awaitEventuallyPredicate: predicateExpr,
  });
  for (const line of reindent(inline, EXTRA_INDENT)) lines.push(line);
  appendResponseValidation(
    lines,
    step.requestPlan,
    respVar,
    idx,
    step.requestPlan.expect.status,
    '      ',
    validatedRoutes,
  );
  // Membership assertion (template-unique). Walks the planner-declared
  // arrayPath into the parsed body, projects each element via the
  // `elementField` chain (dotted paths supported), and asserts
  // presence/absence of the scenario-bound value.
  lines.push(`      const __body = await ${respVar}.json();`);
  const accessChain = buildOptionalAccessChain('__body', step.assertion.arrayPath);
  lines.push(`      const __raw = ${accessChain};`);
  // Fail loudly when the planner-declared arrayPath does not resolve to
  // an array \u2014 the previous silent `Array.isArray(__raw) ? __raw : []`
  // fallback would let an absent-observe assertion pass against a
  // malformed response (e.g. server returned 200 with an unexpected
  // shape), masking real defects. (#274 review.)
  lines.push('      if (!Array.isArray(__raw)) {');
  lines.push(
    `        throw new Error('Observe assertion at arrayPath ${JSON.stringify(step.assertion.arrayPath).replace(/'/g, "\\'")} expected an array but got: ' + JSON.stringify(__raw));`,
  );
  lines.push('      }');
  lines.push('      const __arr: unknown[] = __raw;');
  const elementAccess = buildOptionalAccessChain('r', elementSegments);
  lines.push(`      const __values = __arr.map((r) => ${elementAccess});`);
  const verb = step.assertion.expect === 'present' ? 'toContain' : 'not.toContain';
  lines.push(`      expect(__values).${verb}(ctx['${bindingName}']);`);
  // Note: the shared `renderInlineStepLines` does not emit extracts —
  // those live here at the appender layer so the membership assertion
  // sits between the inline call and any planner-declared extracts.
  // The observe step parses the body once for the membership read above;
  // any extracts re-use `__body` rather than re-parsing.
  for (const ex of step.requestPlan.extract ?? []) {
    if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(ex.bind)) {
      throw new Error(
        `Refusing to emit extract for non-identifier bind name '${ex.bind}' (observe operationId=${step.operationId}).`,
      );
    }
    lines.push(`      extractInto(ctx, '${ex.bind}', __body${toOptionalAccessor(ex.fieldPath)});`);
  }
  lines.push('    });');
  for (const wait of step.requestPlan.eventualWaitsAfter ?? []) {
    appendEventualWait(lines, wait, idx);
  }
}

function appendExtracts(
  lines: string[],
  step: RequestStep,
  respVar: string,
  idx: number,
  indent: string,
): void {
  const extracts = step.extract ?? [];
  if (extracts.length === 0) return;
  // Single-parse pattern: `await respVar.json()` once, then reuse.
  // Matches the per-endpoint emitter (emitter.ts) so a multi-extract
  // step cannot redeclare `jsonN` and break the strict-mode generated-
  // suites typecheck.
  const jsonVar = `json${idx + 1}`;
  lines.push(`${indent}const ${jsonVar} = await ${respVar}.json();`);
  for (const ex of extracts) {
    if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(ex.bind)) {
      throw new Error(
        `Refusing to emit extract for non-identifier bind name '${ex.bind}' (operationId=${step.operationId}).`,
      );
    }
    lines.push(
      `${indent}extractInto(ctx, '${ex.bind}', ${jsonVar}${toOptionalAccessor(ex.fieldPath)});`,
    );
  }
}

function appendEventualWait(lines: string[], wait: EventualWaitSpec, stepIdx: number): void {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(wait.witness.predicate.path)) {
    throw new Error(
      `Refusing to emit witness predicate with non-identifier path '${wait.witness.predicate.path}'.`,
    );
  }
  // Shared `renderEventualWait` emits at 2-space indent (sibling to the
  // per-endpoint emitter's `test.step` at top-level). Template needs
  // +4 spaces to sit as a sibling to its inner `await test.step(...)`.
  for (const line of reindent(renderEventualWait(wait, stepIdx), WAIT_INDENT)) {
    lines.push(line);
  }
}

// ---------------------------------------------------------------------------
// Template-local helpers (not part of the shared step-renderer contract)
// ---------------------------------------------------------------------------

function buildOptionalAccessChain(rootExpr: string, segments: readonly string[]): string {
  // Optional chain over a `unknown` root: cast each level to an indexable
  // record. Used by the observe-step membership assertion's array-path
  // walk and per-element field projection. Kept local because the
  // per-endpoint emitter's extract path uses `toOptionalAccessor`
  // (string-based dotted paths) instead; the membership assertion
  // operates on an already-segmented path so a different shape is
  // appropriate.
  let acc = rootExpr;
  for (const seg of segments) {
    acc = `(${acc} as Record<string, unknown> | null | undefined)?.['${seg}']`;
  }
  return acc;
}

/**
 * Build a self-contained JS expression for the `predicate:` option of
 * the `awaitEventually(...)` call wrapping an observe-membership step
 * (#342 follow-up). The predicate mirrors the post-call membership
 * assertion so eventual-consistency polling converges to the SAME
 * observable state the assertion checks for \u2014 not the runtime default
 * (`items.length > 0`), which is wrong for both polarities:
 *
 *   - `expect: 'present'` \u2014 default returns `true` as soon as any item
 *     surfaces, even if the specific binding value the test cares
 *     about hasn't propagated yet.
 *   - `expect: 'absent'`  \u2014 default keeps polling on an empty page,
 *     so a tenant whose only membership was just revoked times out
 *     even though the absent assertion would pass immediately.
 *
 * The returned expression is an arrow function literal `(body) => { ... }`
 * that closes over the surrounding scope's `ctx` record (always in
 * scope inside the emitted `test.step` callback). It narrows
 * `body: unknown` defensively and returns `false` for any malformed
 * shape (non-object body, missing array path, non-array value), which
 * mirrors the assertion's own \u201cthrow on shape mismatch\u201d behaviour
 * \u2014 the predicate will keep polling until either the shape becomes
 * correct (and polarity matches) or the budget runs out.
 */
function buildMembershipPredicateExpr(opts: {
  arrayPath: readonly string[];
  elementSegments: readonly string[];
  bindingName: string;
  expect: 'present' | 'absent';
}): string {
  const { arrayPath, elementSegments, bindingName, expect } = opts;
  // Identifier-safety: `bindingName` comes from `resolveBindingNameForSemantic`,
  // which already enforces an identifier-shape, but we double-check
  // here because the value is interpolated into a single-quoted JS
  // string literal in the emitted source.
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(bindingName)) {
    throw new Error(
      `buildMembershipPredicateExpr: bindingName '${bindingName}' is not a valid JS identifier.`,
    );
  }
  const arrayAccess = buildOptionalAccessChain('body', arrayPath);
  const elementAccess = buildOptionalAccessChain('r', elementSegments);
  const negation = expect === 'absent' ? '!' : '';
  return [
    '(body) => {',
    "        if (body === null || typeof body !== 'object') return false;",
    `        const __raw = ${arrayAccess};`,
    '        if (!Array.isArray(__raw)) return false;',
    `        const __values = __raw.map((r) => ${elementAccess});`,
    `        return ${negation}__values.includes(ctx['${bindingName}']);`,
    '      }',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// #305 Phase 4 — UpdatedFieldVisibleOnReadBack render path
// ---------------------------------------------------------------------------

/**
 * Render a 3-step `UpdatedFieldVisibleOnReadBack` template scenario:
 *   1. prereqChain inline (establish the runtime entity + bind its id)
 *   2. invoke (mutator)
 *   3. observe (fetcher; assert each `fieldEquals` tuple)
 *
 * Parallel to {@link renderLifecycleSuite}'s 5-step shape but no
 * revoke / absent-observe pair (runtime-emitted entities don't have a
 * client-facing teardown).
 */
function renderReadBackSuite(
  file: TemplateScenarioFile,
  globalContextSeeds: readonly TemplateGlobalContextSeed[],
  clientMintedFixtures?: Readonly<Record<string, string>>,
): string {
  const scenario = file.scenario;
  const steps = scenario.steps;
  if (steps.length !== 3) {
    throw new Error(
      `UpdatedFieldVisibleOnReadBack template ${file.subjectName} must have exactly 3 steps; got ${steps.length}.`,
    );
  }
  const [prereq, mutate, observe] = steps;
  if (prereq.kind !== 'prereqChain') {
    throw new Error(`Step 0 of ${file.subjectName} must be a prereqChain step.`);
  }
  if (mutate.kind !== 'invoke') {
    throw new Error(`Step 1 of ${file.subjectName} must be an invoke step.`);
  }
  if (observe.kind !== 'observe' || observe.assertion.kind !== 'fieldEquals') {
    throw new Error(
      `Step 2 of ${file.subjectName} must be an observe step with assertion.kind='fieldEquals'.`,
    );
  }
  const allRequestSteps: RequestStep[] = [
    ...prereq.requestPlan,
    mutate.requestPlan,
    observe.requestPlan,
  ];
  const ecOps = new Set<string>(scenario.eventuallyConsistentOps ?? []);
  const needsExtractInto = allRequestSteps.some((rp) => (rp.extract?.length ?? 0) > 0);
  const needsAwaitEventually =
    allRequestSteps.some((rp) => (rp.eventualWaitsAfter?.length ?? 0) > 0) ||
    allRequestSteps.some((rp) => stepNeedsAwaitForOp(rp, ecOps)) ||
    ecOps.has(observe.operationId);
  const needsResolveFixture = allRequestSteps.some(
    (rp) => rp.bodyKind === 'multipart' && !!rp.multipartTemplate,
  );

  const lines: string[] = [];
  lines.push("import { expect, test } from '@playwright/test';");
  lines.push("import { authHeaders, buildBaseUrl } from '../../support/env';");
  lines.push("import { attachEvidenceOnFailure } from '../../support/evidence';");
  const seedingImports = ['initSpecSalt', 'seedBinding'];
  if (needsExtractInto) seedingImports.push('extractInto');
  lines.push(`import { ${seedingImports.join(', ')} } from '../../support/seeding';`);
  if (needsAwaitEventually) {
    lines.push("import { awaitEventually } from '../../support/await-eventually';");
  }
  if (needsResolveFixture) {
    lines.push("import { resolveFixture } from '../../support/fixtures';");
  }
  lines.push('');
  lines.push(`initSpecSalt('${file.subjectName}.lifecycle');`);
  lines.push('');
  lines.push(`test.describe('${file.subjectName} read-back', () => {`);
  lines.push(
    `  test('mutate ${file.subjectName}, observe field on read-back', async ({ request }, testInfo) => {`,
  );
  const serverOverride = resolveScenarioServerOverride(allRequestSteps);
  lines.push(`    const baseUrl = buildBaseUrl(${serverOverride !== undefined});`);
  lines.push('    const ctx: Record<string, unknown> = {};');

  lines.push(
    ...emitCtxSeeding({
      indent: '    ',
      bindings: prereq.bindings,
      seedBindings: prereq.seedBindings,
      globalContextSeeds,
      uniqueBindings: computeUniqueBindings(allRequestSteps),
      fixtureEnvByBinding: clientMintedFixtures,
    }),
  );

  let stepIdx = 0;
  for (const rp of prereq.requestPlan) {
    lines.push('');
    appendInlineRequestStep(lines, rp, stepIdx, `prereq: ${rp.operationId}`, ecOps);
    stepIdx++;
  }

  lines.push('');
  appendInlineRequestStep(
    lines,
    mutate.requestPlan,
    stepIdx,
    `invoke (mutate): ${mutate.operationId}`,
    ecOps,
  );
  stepIdx++;

  lines.push('');
  appendObserveFieldEqualsStep(
    lines,
    observe,
    mutate.requestPlan,
    stepIdx,
    `observe (read-back): ${observe.operationId}`,
    ecOps,
  );

  lines.push('  });');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

/**
 * Render an observe step whose assertion is `fieldEquals`. The
 * expected value for each tuple is sourced directly from the mutator
 * request body literal at `requestBodyPath` (because the planner emits
 * concrete values at body materialisation time, not symbolic
 * placeholders). The actual value is read from the fetcher 2xx
 * response body at `responseBodyPath`.
 */
function appendObserveFieldEqualsStep(
  lines: string[],
  step: ObserveStep,
  mutatorStep: RequestStep,
  idx: number,
  label: string,
  ecOps: ReadonlySet<string>,
): void {
  if (step.assertion.kind !== 'fieldEquals') {
    throw new Error(
      `appendObserveFieldEqualsStep called with assertion.kind='${step.assertion.kind}'`,
    );
  }
  const respVar = `resp${idx + 1}`;
  const urlExpr = buildUrlExpression(step.requestPlan.pathTemplate, step.requestPlan);
  const method = step.requestPlan.method.toLowerCase();
  const isEC = ecOps.has(step.operationId);
  lines.push(`    await test.step('${escapeQuotes(label)}', async () => {`);
  if (isEC) {
    lines.push(`      const url = baseUrl + ${urlExpr};`);
    lines.push(`      const headers = await ${authHeadersCall(step.requestPlan.serverOverride)};`);
    lines.push(`      const ${respVar} = await awaitEventually(`);
    lines.push(`        async () => request.${method}(url, { headers }),`);
    lines.push(`        {`);
    lines.push(`          method: '${step.requestPlan.method.toUpperCase()}',`);
    lines.push(`          operationId: '${step.operationId}',`);
    lines.push(`        },`);
    lines.push(`      );`);
  } else {
    const inline = renderInlineStepLines({
      step: step.requestPlan,
      idx,
      varName: respVar,
      urlExpr,
      method,
      shouldAwaitEventually: false,
    });
    for (const line of reindent(inline, EXTRA_INDENT)) lines.push(line);
  }
  lines.push(`      if (${respVar}.status() !== 200) {`);
  lines.push(`        try { console.error('Response body:', await ${respVar}.text()); } catch {}`);
  lines.push('      }');
  lines.push(
    `      await attachEvidenceOnFailure(testInfo, ${respVar}, { operationId: ${JSON.stringify(step.operationId)}, method: ${JSON.stringify(step.requestPlan.method.toUpperCase())}, url, headers, expectedStatus: 200 });`,
  );
  lines.push(`      expect(${respVar}.status()).toBe(200);`);
  lines.push(`      const __body = await ${respVar}.json();`);
  for (const f of step.assertion.fields) {
    const expectedValue = pluckByPath(mutatorStep.bodyTemplate, f.requestBodyPath);
    if (expectedValue === undefined) {
      throw new Error(
        `fieldEquals: mutator body has no value at path ${JSON.stringify(f.requestBodyPath)} for observe operationId=${step.operationId}.`,
      );
    }
    const accessExpr = buildOptionalAccessChain('__body', stripArrayMarkers(f.responseBodyPath));
    const literal = JSON.stringify(expectedValue);
    lines.push(`      expect(${accessExpr}).toEqual(${literal});`);
  }
  lines.push('    });');
  for (const wait of step.requestPlan.eventualWaitsAfter ?? []) {
    appendEventualWait(lines, wait, idx);
  }
}

// ---------------------------------------------------------------------------
// #305 Phase 5d / #189 — StateTransitionVisibleAfterAction render path
// ---------------------------------------------------------------------------

/**
 * Render a 3-step `StateTransitionVisibleAfterAction` template
 * scenario (per Incident.resolveIncident, etc.):
 *   1. prereqChain inline (establish the runtime entity + bind its id,
 *      typically deploy → createProcessInstance → searchIncidents)
 *   2. invoke (transition op, e.g. resolveIncident)
 *   3. observe (fetcher; assert body.<stateField> === expectedState)
 *
 * Parallel to {@link renderReadBackSuite}; differs only in the
 * observe step's assertion shape — `stateEquals` reads the expected
 * value from the assertion itself rather than the mutator body.
 */
function renderStateTransitionSuite(
  file: TemplateScenarioFile,
  globalContextSeeds: readonly TemplateGlobalContextSeed[],
  clientMintedFixtures?: Readonly<Record<string, string>>,
): string {
  const scenario = file.scenario;
  const steps = scenario.steps;
  if (steps.length !== 3) {
    throw new Error(
      `StateTransitionVisibleAfterAction template ${file.subjectName} must have exactly 3 steps; got ${steps.length}.`,
    );
  }
  const [prereq, transition, observe] = steps;
  if (prereq.kind !== 'prereqChain') {
    throw new Error(`Step 0 of ${file.subjectName} must be a prereqChain step.`);
  }
  if (transition.kind !== 'invoke') {
    throw new Error(`Step 1 of ${file.subjectName} must be an invoke step.`);
  }
  if (observe.kind !== 'observe' || observe.assertion.kind !== 'stateEquals') {
    throw new Error(
      `Step 2 of ${file.subjectName} must be an observe step with assertion.kind='stateEquals'.`,
    );
  }
  const allRequestSteps: RequestStep[] = [
    ...prereq.requestPlan,
    transition.requestPlan,
    observe.requestPlan,
  ];
  const ecOps = new Set<string>(scenario.eventuallyConsistentOps ?? []);
  const needsExtractInto = allRequestSteps.some((rp) => (rp.extract?.length ?? 0) > 0);
  const needsAwaitEventually =
    allRequestSteps.some((rp) => (rp.eventualWaitsAfter?.length ?? 0) > 0) ||
    allRequestSteps.some((rp) => stepNeedsAwaitForOp(rp, ecOps)) ||
    ecOps.has(observe.operationId);
  const needsResolveFixture = allRequestSteps.some(
    (rp) => rp.bodyKind === 'multipart' && !!rp.multipartTemplate,
  );

  const lines: string[] = [];
  lines.push("import { expect, test } from '@playwright/test';");
  lines.push("import { authHeaders, buildBaseUrl } from '../../support/env';");
  lines.push("import { attachEvidenceOnFailure } from '../../support/evidence';");
  const seedingImports = ['initSpecSalt', 'seedBinding'];
  if (needsExtractInto) seedingImports.push('extractInto');
  lines.push(`import { ${seedingImports.join(', ')} } from '../../support/seeding';`);
  if (needsAwaitEventually) {
    lines.push("import { awaitEventually } from '../../support/await-eventually';");
  }
  if (needsResolveFixture) {
    lines.push("import { resolveFixture } from '../../support/fixtures';");
  }
  lines.push('');
  lines.push(`initSpecSalt('${file.subjectName}.state-transition');`);
  lines.push('');
  const fromTo = `${observe.assertion.fromState} → ${observe.assertion.expectedState}`;
  lines.push(`test.describe('${file.subjectName} state transition (${fromTo})', () => {`);
  lines.push(
    `  test('invoke ${transition.operationId}, observe state=${observe.assertion.expectedState} on read-back', async ({ request }, testInfo) => {`,
  );
  const serverOverride = resolveScenarioServerOverride(allRequestSteps);
  lines.push(`    const baseUrl = buildBaseUrl(${serverOverride !== undefined});`);
  lines.push('    const ctx: Record<string, unknown> = {};');

  lines.push(
    ...emitCtxSeeding({
      indent: '    ',
      bindings: prereq.bindings,
      seedBindings: prereq.seedBindings,
      globalContextSeeds,
      uniqueBindings: computeUniqueBindings(allRequestSteps),
      fixtureEnvByBinding: clientMintedFixtures,
    }),
  );

  let stepIdx = 0;
  for (const rp of prereq.requestPlan) {
    lines.push('');
    appendInlineRequestStep(lines, rp, stepIdx, `prereq: ${rp.operationId}`, ecOps);
    stepIdx++;
  }

  lines.push('');
  appendInlineRequestStep(
    lines,
    transition.requestPlan,
    stepIdx,
    `invoke (transition): ${transition.operationId}`,
    ecOps,
  );
  stepIdx++;

  lines.push('');
  appendObserveStateEqualsStep(
    lines,
    observe,
    stepIdx,
    `observe (read-back): ${observe.operationId}`,
    ecOps,
  );

  lines.push('  });');
  lines.push('});');
  lines.push('');
  return lines.join('\n');
}

/**
 * Render an observe step whose assertion is `stateEquals`. Reads the
 * fetcher's 200 response and asserts a single equality on the named
 * state field against the literal `expectedState` from the assertion.
 */
function appendObserveStateEqualsStep(
  lines: string[],
  step: ObserveStep,
  idx: number,
  label: string,
  ecOps: ReadonlySet<string>,
): void {
  if (step.assertion.kind !== 'stateEquals') {
    throw new Error(
      `appendObserveStateEqualsStep called with assertion.kind='${step.assertion.kind}'`,
    );
  }
  const respVar = `resp${idx + 1}`;
  const urlExpr = buildUrlExpression(step.requestPlan.pathTemplate, step.requestPlan);
  const method = step.requestPlan.method.toLowerCase();
  const isEC = ecOps.has(step.operationId);
  lines.push(`    await test.step('${escapeQuotes(label)}', async () => {`);
  if (isEC) {
    lines.push(`      const url = baseUrl + ${urlExpr};`);
    lines.push(`      const headers = await ${authHeadersCall(step.requestPlan.serverOverride)};`);
    lines.push(`      const ${respVar} = await awaitEventually(`);
    lines.push(`        async () => request.${method}(url, { headers }),`);
    lines.push(`        {`);
    lines.push(`          method: '${step.requestPlan.method.toUpperCase()}',`);
    lines.push(`          operationId: '${step.operationId}',`);
    lines.push(`        },`);
    lines.push(`      );`);
  } else {
    const inline = renderInlineStepLines({
      step: step.requestPlan,
      idx,
      varName: respVar,
      urlExpr,
      method,
      shouldAwaitEventually: false,
    });
    for (const line of reindent(inline, EXTRA_INDENT)) lines.push(line);
  }
  lines.push(`      if (${respVar}.status() !== 200) {`);
  lines.push(`        try { console.error('Response body:', await ${respVar}.text()); } catch {}`);
  lines.push('      }');
  lines.push(
    `      await attachEvidenceOnFailure(testInfo, ${respVar}, { operationId: ${JSON.stringify(step.operationId)}, method: ${JSON.stringify(step.requestPlan.method.toUpperCase())}, url, headers, expectedStatus: 200 });`,
  );
  lines.push(`      expect(${respVar}.status()).toBe(200);`);
  lines.push(`      const __body = await ${respVar}.json();`);
  const accessExpr = buildOptionalAccessChain(
    '__body',
    stripArrayMarkers(step.assertion.responseBodyPath),
  );
  const literal = JSON.stringify(step.assertion.expectedState);
  lines.push(`      expect(${accessExpr}).toEqual(${literal});`);
  lines.push('    });');
  for (const wait of step.requestPlan.eventualWaitsAfter ?? []) {
    appendEventualWait(lines, wait, idx);
  }
}
/**
 * Walk `body` along `path` (object property names) and return the
 * primitive/array value at that leaf, or `undefined` if any segment
 * misses. Used to extract the literal value the planner emitted for a
 * given request-body leaf so the read-back assertion can match exactly.
 */
function pluckByPath(body: unknown, path: readonly string[]): unknown {
  let node: unknown = body;
  for (const seg of path) {
    if (node === null || typeof node !== 'object') return undefined;
    // biome-ignore lint/plugin: runtime contract boundary for parsed JSON body template
    node = (node as Record<string, unknown>)[seg];
  }
  return node;
}

/**
 * Strip array `[]` markers from response-leaf path segments — the
 * planner records `candidateGroups[]` to indicate an array property,
 * but the runtime read accesses the array via the bare property name.
 */
function stripArrayMarkers(path: readonly string[]): string[] {
  return path.map((s) => s.replace(/\[\]$/, ''));
}

function resolveBindingNameForSemantic(
  semanticType: string,
  bindings: Record<string, string>,
): string {
  // `TemplateScenario.bindings` is semantic-type-keyed: each value is the
  // binding name the planner minted for that semantic (e.g.
  // `{ 'Username': 'usernameVar' }`). Read the map directly rather than
  // re-deriving the binding name from the semantic-type identifier — the
  // map is the authoritative source, and recomputing here would emit the
  // wrong ctx key if the planner's naming convention ever diverged from
  // the `<camelSemantic>Var` rule (e.g. for a semantic whose canonical
  // binding name had a suffix the convention doesn't cover).
  const bindingName = bindings[semanticType];
  if (bindingName === undefined) {
    throw new Error(
      `Membership assertion for semantic type '${semanticType}' is not present ` +
        `in the scenario binding table. Known semantic types: ` +
        `${Object.keys(bindings).join(', ')}.`,
    );
  }
  return bindingName;
}

// ---------------------------------------------------------------------------
// Seed validation (string-literal-injection defence)
// ---------------------------------------------------------------------------

// Identifier-like: lowercase/uppercase letters, digits, underscore, dash,
// dollar; must start with a letter, underscore, or dollar. Covers every
// binding name and seedRule the planner emits today (Lift-22 universal
// seeds, per-edge generated seeds) without permitting characters that
// could break out of a single-quoted TS string literal (quote, backslash,
// newline, template-literal markers).
const SAFE_SEED_TOKEN = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

function assertSafeTemplateSeeds(seeds: readonly TemplateGlobalContextSeed[] | undefined): void {
  if (seeds === undefined) return;
  if (!Array.isArray(seeds)) {
    throw new Error(
      `globalContextSeeds must be an array when provided (received ${
        seeds === null ? 'null' : typeof seeds
      }).`,
    );
  }
  for (let i = 0; i < seeds.length; i++) {
    const s = seeds[i];
    if (s === null || typeof s !== 'object') {
      throw new Error(`globalContextSeeds[${i}] must be an object.`);
    }
    if (typeof s.binding !== 'string' || !SAFE_SEED_TOKEN.test(s.binding)) {
      throw new Error(
        `globalContextSeeds[${i}].binding must match ${SAFE_SEED_TOKEN.source} (got ${JSON.stringify(s.binding)}).`,
      );
    }
    if (typeof s.seedRule !== 'string' || !SAFE_SEED_TOKEN.test(s.seedRule)) {
      throw new Error(
        `globalContextSeeds[${i}].seedRule must match ${SAFE_SEED_TOKEN.source} (got ${JSON.stringify(s.seedRule)}).`,
      );
    }
  }
}
