import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  EmitContext,
  EmittedFile,
  EmitterStrategy,
  LoadedRoleBundle,
} from '@camunda8/emitter-sdk';
import { assertSafeGlobalContextSeeds } from 'path-analyser/ontology/loader';
import type {
  EndpointScenario,
  EndpointScenarioCollection,
  GlobalContextSeed,
  RequestStep,
} from 'path-analyser/types';
import type { ImportsTemplateScope, PlaywrightRoleScope } from '../roles.js';
import {
  type ClientMintedFixture,
  type ClientMintedFixtures,
  computeUniqueBindings,
  emitCtxSeeding,
  withIntegerFromEnvImport,
} from './ctxSeeding.js';
import {
  loadProjectScaffoldingFiles,
  materializeFixtures,
  materializeSupport,
} from './materialize-support.js';
import { renderRoleCallSite, renderRoleImports, stepMatchesRole } from './roleRenderer.js';
import {
  buildUrlExpression,
  escapeQuotes,
  renderEventualWait,
  renderInlineStepLines,
  resolveScenarioServerOverride,
  stepNeedsAwaitForOp,
  toOptionalAccessor,
} from './stepRenderer.js';

interface EmitOptions {
  outDir: string;
  suiteName?: string;
  mode?: 'feature' | 'integration' | 'variant';
  /**
   * See {@link EmitContext.globalContextSeeds}. Forwarded verbatim from the
   * orchestrator so this entry point and {@link PlaywrightEmitter.emit}
   * produce identical output for the same inputs.
   */
  globalContextSeeds?: readonly GlobalContextSeed[];
  /**
   * See {@link EmitContext.recordResponses}. Default `true` (preserves
   * pre-config behaviour); set to `false` to drop the per-step
   * `recordResponse({...})` block and the `recorder` import from the
   * emitted suite.
   */
  recordResponses?: boolean;
  /**
   * See {@link EmitContext.getRoleForOperation}. Together with
   * {@link roleBundles} drives the role-dispatch hook (Lift 12 / #231).
   * When either is missing, every step takes the inline (no-role-bound)
   * path — equivalent to the pre-Lift-12 behaviour minus the legacy
   * `isDeploymentStep` branch.
   */
  getRoleForOperation?: (opId: string) => string | undefined;
  /** See {@link EmitContext.roleBundles}. */
  roleBundles?: Map<string, LoadedRoleBundle>;
  /** See {@link EmitContext.roleExtras}. */
  roleExtras?: Map<string, Record<string, unknown>>;
  /**
   * Per-config map of binding name → runtime env-var override
   * (`configs/<config>/codegen/playwright/config.json` → `clientMintedFixtures`).
   * Forwarded to {@link emitCtxSeeding} as `fixtureEnvByBinding`. See that
   * option for the emitted form and rationale.
   */
  clientMintedFixtures?: ClientMintedFixtures;
}

/**
 * Read `clientMintedFixtures` out of the raw emitter config
 * (`Record<string, unknown>`): an env-var name (a string fixture) or
 * `{ env, type }` (#843: `type: "integer"` for numeric request fields). A
 * malformed entry throws. Returns `undefined` when absent or empty so the
 * emitter falls through to plain literal seeding.
 */
export function readClientMintedFixtures(
  cfg: Record<string, unknown> | undefined,
): ClientMintedFixtures | undefined {
  const raw = cfg?.clientMintedFixtures;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, ClientMintedFixture> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      out[k] = { env: v, type: 'string' };
      continue;
    }
    const env = typeof v === 'object' && v !== null ? Reflect.get(v, 'env') : undefined;
    const type = typeof v === 'object' && v !== null ? Reflect.get(v, 'type') : undefined;
    if (typeof env === 'string' && (type === 'string' || type === 'integer')) {
      out[k] = { env, type };
      continue;
    }
    throw new Error(
      `codegen/playwright/config.json clientMintedFixtures.${k}: expected an env-var name or { "env": "<NAME>", "type": "string" | "integer" }, got ${JSON.stringify(v)}.`,
    );
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Build the file name a scenario collection lowers to. Exposed for the
 * Emitter wrapper so it can return a relative path without re-deriving it.
 */
export function playwrightSuiteFileName(
  collection: EndpointScenarioCollection,
  mode: 'feature' | 'integration' | 'variant',
): string {
  return `${collection.endpoint.operationId}.${mode}.spec.ts`;
}

/**
 * Pure rendering entry point — returns the suite source as a string.
 * Used by the {@link PlaywrightEmitter} strategy and by callers that want
 * the source without writing it.
 */
export function renderPlaywrightSuite(
  collection: EndpointScenarioCollection,
  opts: {
    suiteName?: string;
    mode?: 'feature' | 'integration' | 'variant';
    globalContextSeeds?: readonly GlobalContextSeed[];
    recordResponses?: boolean;
    getRoleForOperation?: (opId: string) => string | undefined;
    roleBundles?: Map<string, LoadedRoleBundle>;
    roleExtras?: Map<string, Record<string, unknown>>;
    clientMintedFixtures?: ClientMintedFixtures;
  },
): string {
  return buildSuiteSource(collection, {
    outDir: '',
    suiteName: opts.suiteName,
    mode: opts.mode,
    globalContextSeeds: opts.globalContextSeeds,
    recordResponses: opts.recordResponses,
    getRoleForOperation: opts.getRoleForOperation,
    roleBundles: opts.roleBundles,
    roleExtras: opts.roleExtras,
    clientMintedFixtures: opts.clientMintedFixtures,
  });
}

/**
 * Legacy filesystem-writing entry point. Retained for backwards compatibility
 * with the existing `codegen:playwright` script. New callers should use the
 * {@link PlaywrightEmitter} via the registry.
 *
 * Vendors the runtime support helpers into `<outDir>/support/` so the
 * emitted suite is self-contained — direct callers of this function get a
 * runnable suite without needing to call {@link materializeSupport}
 * separately.
 */
export async function emitPlaywrightSuite(
  collection: EndpointScenarioCollection,
  opts: EmitOptions,
) {
  await fs.mkdir(opts.outDir, { recursive: true });
  // Keep the legacy entry point aligned with the new recordResponses contract:
  // when the caller opts out of the recorder, the per-step block and the
  // `recorder` import are already absent from the rendered source, so
  // recorder.ts must also be absent from the vendored support/ directory.
  // Default true (preserves pre-config behaviour, matching renderPlaywrightSuite).
  const recordResponses = opts.recordResponses ?? true;
  const excludeSupportFiles = recordResponses ? undefined : ['recorder.ts'];
  await materializeSupport(opts.outDir, undefined, excludeSupportFiles);
  // Project-root scaffolding (package.json, playwright.config.ts, …) is no
  // longer copied by materializeSupport (#233 Step 7). The legacy entrypoint
  // bypasses the orchestrator's generic scaffold-write path, so inline the
  // equivalent here: load via the same source-of-truth helper and write each
  // file relative to opts.outDir.
  for (const file of await loadProjectScaffoldingFiles()) {
    await fs.writeFile(path.join(opts.outDir, file.relativePath), file.content, 'utf8');
  }
  await materializeFixtures(opts.outDir);
  const file = path.join(opts.outDir, playwrightSuiteFileName(collection, opts.mode || 'feature'));
  const code = renderPlaywrightSuite(collection, opts);
  await fs.writeFile(file, code, 'utf8');
  return file;
}

/**
 * {@link EmitterStrategy} implementation for Playwright/REST tests. Pure: returns
 * an in-memory {@link EmittedFile} list and never touches the filesystem.
 */
export const PlaywrightEmitter: EmitterStrategy = {
  id: 'playwright',
  name: 'Playwright (REST)',
  // Playwright/REST output is config-agnostic; every named config can target it.
  supportedConfigs: ['*'],
  // Per-role compute hooks this emitter consumes. The orchestrator
  // finds a registered provider for each hook name and threads its
  // output into `ctx.roleExtras[<role>]`. See
  // `materializer/src/playwright/hooks/deployment.ts` for the
  // deployment-gateway provider (#233 Step 6).
  roleHooks: ['deployment'],
  // Per-emitter knobs. Validated against this schema by the orchestrator
  // before invocation; absent / partial files default to recordResponses=false.
  configSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      recordResponses: {
        type: 'boolean',
        description:
          'When true, every emitted scenario step appends a recordResponse({...}) call and the suite imports recordResponse/sanitizeBody from ./support/recorder. Defaults to false; recorder.ts is also vendored conditionally.',
      },
      clientMintedFixtures: {
        type: 'object',
        additionalProperties: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              additionalProperties: false,
              required: ['env', 'type'],
              properties: {
                env: { type: 'string' },
                type: { enum: ['string', 'integer'] },
              },
            },
          ],
        },
        description:
          'Maps a binding name (e.g. emailVar) to a runtime env-var name, or to { env, type } where type "integer" reads the env value with integerFromEnv (fails when unset or not an integer) for numeric request fields. For seeded bindings the emitted form is `ctx[binding] = ctx[binding] ?? (process.env[ENV] || seedBinding(binding))`; for literal bindings it is `ctx[binding] = process.env[ENV] || <literal>`. In both cases an unset or empty env var falls back to the deterministic seed/literal. Lets an e2e driver substitute a real, server-known value for a client-minted input with no producer (the positive-suite analogue of request-validation RV_FIXTURE_*). globalContextSeeds are not affected.',
      },
    },
  },
  async scaffold(_ctx: EmitContext): Promise<EmittedFile[]> {
    // Project-root scaffolding for the Playwright/REST suite. Returned as
    // {@link EmittedFile}s so the orchestrator's generic write path
    // (`writeScaffolded`) owns the actual fs writes — keeping this method
    // pure and trivially testable.
    //
    // PROJECT_TEMPLATE_FILES (re-exported alongside this helper) is the
    // source of truth for which files ship in the scaffold; the loader
    // returns them in that order.
    return loadProjectScaffoldingFiles();
  },
  async emit(collection: EndpointScenarioCollection, ctx: EmitContext): Promise<EmittedFile[]> {
    const recordResponses =
      typeof ctx.emitterConfig?.recordResponses === 'boolean'
        ? ctx.emitterConfig.recordResponses
        : false;
    const content = renderPlaywrightSuite(collection, {
      suiteName: ctx.suiteName,
      mode: ctx.mode,
      globalContextSeeds: ctx.globalContextSeeds,
      recordResponses,
      getRoleForOperation: ctx.getRoleForOperation,
      roleBundles: ctx.roleBundles,
      roleExtras: ctx.roleExtras,
      clientMintedFixtures: readClientMintedFixtures(ctx.emitterConfig),
    });
    return [
      {
        relativePath: playwrightSuiteFileName(collection, ctx.mode),
        content,
      },
    ];
  },
};

function buildSuiteSource(collection: EndpointScenarioCollection, opts: EmitOptions): string {
  // Boundary safety re-check (#87 review): every public entry point —
  // renderPlaywrightSuite, emitPlaywrightSuite, PlaywrightEmitter.emit —
  // funnels through here. Re-validating means a programmatic caller that
  // bypasses the loader cannot smuggle malformed seeds through to the
  // string-interpolation sites below. The loader (codegen/index.ts) also
  // validates, so this is intentionally redundant defense-in-depth.
  //
  // Validate whenever the caller supplied *anything* for globalContextSeeds
  // (including `[]`, non-arrays, or otherwise iterable values). The previous
  // `length > 0` short-circuit could be bypassed by a non-array with no
  // `length` property, leaving downstream `for (const seed of …)` to throw
  // a less actionable error. assertSafeGlobalContextSeeds is the single
  // chokepoint that enforces both Array-ness and per-entry safety.
  if (opts.globalContextSeeds !== undefined) {
    assertSafeGlobalContextSeeds(opts.globalContextSeeds);
  }
  const lines: string[] = [];
  const suiteName = opts.suiteName || collection.endpoint.operationId;

  // Lift 12 / #231: per-step role lookup. A step is dispatched to a role
  // when (a) the active config's ABox maps its opId to a role name, AND
  // (b) the role's loaded bundle is present, AND (c) the role's optional
  // `match.json` gating permits the step's shape. Otherwise the step
  // takes the generic per-method (inline) path. A step bound to a role
  // whose bundle is missing raises in findRoleForStep — there is no
  // silent fallback.
  function findRoleForStep(
    step: RequestStep,
  ): { roleName: string; bundle: LoadedRoleBundle } | null {
    if (!opts.getRoleForOperation || !opts.roleBundles) return null;
    const roleName = opts.getRoleForOperation(step.operationId);
    if (!roleName) return null;
    const bundle = opts.roleBundles.get(roleName);
    if (!bundle) {
      throw new Error(
        `Operation '${step.operationId}' is bound to role '${roleName}' in the active ABox, ` +
          `but no template bundle is loaded for that role. Either add ` +
          `configs/<config>/codegen/playwright/roles/${roleName}/call-site.tmpl ` +
          `or remove the role binding from the operation rule.`,
      );
    }
    if (!stepMatchesRole(step, bundle)) return null;
    return { roleName, bundle };
  }

  // Determine upfront whether any scenario will emit a validateResponse() call
  // so we can conditionally include the import and constant.
  const needsValidation = collection.scenarios.some(
    (s) =>
      !(s.expectedResult && s.expectedResult.kind === 'error') &&
      ((Array.isArray(s.responseShapeFields) && s.responseShapeFields.length > 0) ||
        (s.requestPlan ?? []).some((step) => step.validateResponse)),
  );

  // Determine upfront whether any scenario will wrap a step with
  // awaitEventually() so we can conditionally include the import. Two
  // wrap-triggers fire today:
  //   1. stepNeedsAwait() — a read-shape step belonging to an eventually
  //      consistent operation (`s.operations[].eventuallyConsistent`,
  //      from the `x-eventually-consistent` vendor extension).
  //   2. eventualWaitsAfter — a producer step has been annotated with an
  //      eventual-state wait by the planner (#159 PR B). The wait is
  //      rendered as a standalone `awaitEventually(...)` block after the
  //      producer's request/expect block; this trigger ensures the
  //      import is present even when no step is itself an EC read.
  const needsAwaitEventually = collection.scenarios.some((s) => {
    const ecOps = new Set<string>();
    for (const op of s.operations) {
      if (op.eventuallyConsistent) ecOps.add(op.operationId);
    }
    return (
      (s.requestPlan ?? []).some((step) => stepNeedsAwaitForOp(step, ecOps)) ||
      (s.requestPlan ?? []).some((step) => (step.eventualWaitsAfter?.length ?? 0) > 0)
    );
  });

  // Default `recordResponses` to true so callers that omit the option keep
  // the pre-config behaviour. Threaded down into renderScenarioTest so the
  // per-step block tracks the same flag as the import statement.
  const recordResponses = opts.recordResponses ?? true;

  // Import only test & expect; request fixture is provided per-test via parameters
  lines.push("import { test, expect } from '@playwright/test';");
  if (needsValidation) {
    lines.push("import { validateResponse } from 'assert-json-body';");
  }
  // Import vendored helpers from the suite-local ./support/ directory.
  // materializeSupport() copies these files alongside the emitted specs so
  // the generated suite has no dependency on this generator project.
  if (recordResponses) {
    lines.push("import { recordResponse, sanitizeBody } from './support/recorder';");
  }
  // extractInto is used in the per-step extract loop. For role-bound steps
  // only placeholderAlias extracts are emitted (all others are handled
  // internally by the role's helper). Mirror that filter here so the
  // import is not emitted when all extracts for a roled step are non-alias
  // entries — those generate no extractInto() calls in the suite, which
  // would produce a Biome noUnusedImports error.
  const hasAnyExtract = collection.scenarios.some((s) =>
    (s.requestPlan ?? []).some((step) => {
      const role = findRoleForStep(step);
      const relevant = role
        ? (step.extract ?? []).filter((ex) => ex.note === 'placeholderAlias')
        : (step.extract ?? []);
      return relevant.length > 0;
    }),
  );
  if (hasAnyExtract) {
    lines.push("import { extractInto, seedBinding, initSpecSalt } from './support/seeding';");
  } else {
    lines.push("import { seedBinding, initSpecSalt } from './support/seeding';");
  }
  // resolveFixture is emitted for every step that falls through to the
  // inline multipart path — i.e. multipart steps with no role match. Role
  // helpers vendor their own fixture access internally.
  const hasOtherMultipart = collection.scenarios.some((s) =>
    (s.requestPlan ?? []).some(
      (step) => step.bodyKind === 'multipart' && !!step.multipartTemplate && !findRoleForStep(step),
    ),
  );
  // A role's call-site.tmpl MAY interpolate {{{defaultRender}}} (the "wrap
  // pattern" from ROLES.md) to splice in the exact same inline code
  // renderInlineStepLines would have produced for a non-role step — so a
  // role-only suite (every step role-matched) can still reference
  // authHeaders()/attachEvidenceOnFailure() in its final output if any used
  // role's template does this. Detected statically (template source
  // matches the actual Mustache interpolation tag) since imports are
  // decided before any step is rendered, so the actual rendered output
  // isn't available yet. Matches the tag specifically — not a bare
  // substring — so a comment or unrelated prose mentioning "defaultRender"
  // can't false-positive into unused (lint-failing) imports.
  const DEFAULT_RENDER_TAG_RE = /\{\{\{?\s*defaultRender\s*\}?\}\}/;
  const anyRoleUsesDefaultRender = collection.scenarios.some((s) =>
    (s.requestPlan ?? []).some((step) =>
      Boolean(findRoleForStep(step)?.bundle.callSiteTemplate.match(DEFAULT_RENDER_TAG_RE)),
    ),
  );
  // authHeaders is used in inline request steps, awaitEventually witness
  // blocks, and any wrap-pattern role's defaultRender. Role helpers that
  // don't use the wrap pattern call authHeaders internally, so a role-only
  // suite with no wrap-pattern role doesn't need this import.
  const hasInlineRequestStep =
    anyRoleUsesDefaultRender ||
    collection.scenarios.some((s) => (s.requestPlan ?? []).some((step) => !findRoleForStep(step)));
  if (hasInlineRequestStep || needsAwaitEventually) {
    lines.push("import { buildBaseUrl, authHeaders } from './support/env';");
  } else {
    lines.push("import { buildBaseUrl } from './support/env';");
  }
  // Per-role imports (Lift 12 / #231): for every role used by at least one
  // step in the collection, render the role's `imports.tmpl` once with a
  // role-static scope ({ roleName, supportImportPath }). Roles without an
  // `imports.tmpl` contribute nothing. The renderer trims trailing
  // newlines so the emitted block sits cleanly alongside hand-written
  // import lines.
  const usedRoles = new Set<string>();
  for (const s of collection.scenarios) {
    for (const step of s.requestPlan ?? []) {
      const role = findRoleForStep(step);
      if (role) usedRoles.add(role.roleName);
    }
  }
  // Deterministic emission order: alphabetical by role name. Avoids spec
  // file churn when role discovery order changes between runs.
  const sortedRoles = [...usedRoles].sort();
  for (const roleName of sortedRoles) {
    const bundle = opts.roleBundles?.get(roleName);
    if (!bundle) continue;
    const importsScope: ImportsTemplateScope = {
      roleName,
      supportImportPath: `./support/${roleName}`,
    };
    const rendered = renderRoleImports(bundle, importsScope).trim();
    if (rendered) {
      for (const line of rendered.split('\n')) {
        if (line.trim()) lines.push(line);
      }
    }
  }
  if (hasOtherMultipart) {
    lines.push("import { resolveFixture } from './support/fixtures';");
  }
  if (needsAwaitEventually) {
    lines.push("import { awaitEventually } from './support/await-eventually';");
  }
  // attachEvidenceOnFailure is emitted by renderInlineStepLines/renderEventualWait
  // (inline request steps, witness waits) and the validateResponse try/catch
  // wrap below — import whenever any of those code paths are present.
  if (hasInlineRequestStep || needsAwaitEventually || needsValidation) {
    lines.push("import { attachEvidenceOnFailure } from './support/evidence';");
  }
  lines.push('');
  // A variant file gets its own salt: with the bare suite name it would draw the
  // same seed sequence as the feature file of the same operation, so both would
  // create a resource with the same client-minted name (a Hub credential name
  // must be unique in the organization, #757). Feature salts stay the suite name.
  const specSalt = opts.mode === 'variant' ? `${suiteName}.variant` : suiteName;
  lines.push(`initSpecSalt(${JSON.stringify(specSalt)});`);
  if (needsValidation) {
    // Resolve responses.json relative to this spec file so the suite is
    // portable regardless of the working directory the test runner uses.
    lines.push('');
    lines.push(
      "const __responsesFile = import.meta.dirname + '/json-body-assertions/responses.json';",
    );
  }
  lines.push('');
  lines.push(`test.describe('${suiteName}', () => {`);
  const seeds = opts.globalContextSeeds ?? [];
  for (const scenario of collection.scenarios) {
    lines.push(
      renderScenarioTest(
        scenario,
        seeds,
        recordResponses,
        findRoleForStep,
        opts.roleExtras,
        opts.clientMintedFixtures,
      ),
    );
  }
  lines.push('});');
  return withIntegerFromEnvImport(lines.join('\n'));
}

function renderScenarioTest(
  s: EndpointScenario,
  globalContextSeeds: readonly GlobalContextSeed[],
  recordResponses: boolean,
  findRoleForStep: (step: RequestStep) => { roleName: string; bundle: LoadedRoleBundle } | null,
  roleExtras: Map<string, Record<string, unknown>> | undefined,
  clientMintedFixtures: ClientMintedFixtures | undefined,
): string {
  const title = `${s.id} - ${escapeQuotes(s.name || 'scenario')}`;
  const body: string[] = [];
  body.push(`test('${title}', async ({ request }, testInfo) => {`);
  if (s.description) {
    const desc = String(s.description).trim();
    // Wrap long description lines at ~100 chars for readability
    const wrapped: string[] = [];
    const words = desc.split(/\s+/);
    let line = '';
    for (const w of words) {
      if (`${line} ${w}`.trim().length > 100) {
        wrapped.push(line.trim());
        line = w;
      } else {
        line += (line ? ' ' : '') + w;
      }
    }
    if (line) wrapped.push(line.trim());
    for (const l of wrapped) body.push(`  // ${l}`);
  }
  const serverOverride = resolveScenarioServerOverride(s.operations);
  body.push(`  const baseUrl = buildBaseUrl(${serverOverride !== undefined});`);
  // `unknown` (not `any`) keeps the emitted suite biome-clean while still
  // accepting the wide value space we shovel through ctx (string ids,
  // numeric keys, structured response payloads). Reads from ctx flow into
  // request bodies that are themselves untyped, so no narrowing is needed.
  body.push(`  const ctx: Record<string, unknown> = {};`);
  // Runtime seeding has two distinct sources, both of which must complete
  // before step 0 begins:
  //
  //   1. Planner-driven (`scenario.seedBindings`, #136): the planner is
  //      the authority on which bindings need a `seedBinding()` call
  //      because a later step references them but no extract has
  //      produced them yet. Pre-#136 the emitter re-derived this from
  //      `bindings ∪ requestPlan` and skipped any PENDING binding that
  //      appeared as an extract target anywhere in the plan — which broke
  //      the establisher's own base scenario, where the body input is
  //      also extracted from the same step's response (extract runs AFTER
  //      the request body is built, so no seed → undefined → 400). We now
  //      trust the planner's list verbatim.
  //
  //   2. Config-driven (`globalContextSeeds`, sourced from
  //      the global-context-seeds ABox): every emitted scenario must seed
  //      certain universal bindings (e.g. the default-tenant identifier
  //      under single-tenant mode). Handled by the "universal-seed
  //      prologue" appended after planner-driven seeds.
  //
  // Both sources flow through the shared `emitCtxSeeding` helper (#286)
  // so a future schema change cannot drift the two emitters apart
  // again. The helper emits in canonical order — literals → planner
  // seedBindings → prologue — and every seeded line uses the terse
  // `??` form; see materializer/src/playwright/ctxSeeding.ts for why
  // `??` is safe at each step.
  body.push(
    ...emitCtxSeeding({
      indent: '  ',
      bindings: s.bindings,
      seedBindings: s.seedBindings,
      globalContextSeeds,
      uniqueBindings: computeUniqueBindings(s.requestPlan, s.modelDerivedLiteralBindings),
      fixtureEnvByBinding: clientMintedFixtures,
    }),
  );
  if (!s.requestPlan) {
    body.push('  // No request plan available');
    body.push('});');
    return body.join('\n');
  }
  const requestPlan = s.requestPlan;
  // Source of truth for EC: each `s.operations[].eventuallyConsistent` (a flag
  // the extractor stamps from the `x-eventually-consistent` vendor extension).
  // The scenario-level summary fields are not populated for every scenario
  // kind, so the per-op flag is consulted directly.
  const ecOps = new Set<string>();
  for (const op of s.operations) {
    if (op.eventuallyConsistent) ecOps.add(op.operationId);
  }
  requestPlan.forEach((step: RequestStep, idx: number) => {
    const varName = `resp${idx + 1}`;
    const urlExpr = buildUrlExpression(step.pathTemplate, step);
    const method = step.method.toLowerCase();
    const isFinal = idx === requestPlan.length - 1;
    const hasShape = Array.isArray(s.responseShapeFields) && s.responseShapeFields.length > 0;
    // Each request step is wrapped in `await test.step(...)` so it shows
    // up as a labelled, collapsible group in the Playwright HTML report
    // and trace viewer, with per-step timing and failure attribution to
    // the named step. Cross-step state flows through `ctx` declared in
    // the outer test scope; the per-step locals (resp/body/json) stay
    // confined to the callback.
    body.push(`  await test.step(${JSON.stringify(step.operationId)}, async () => {`);

    // Lift 12 / #231: per-step role dispatch. When the step's opId is bound
    // to a role in the active config's ABox AND the role's `match.json`
    // gating permits the step's shape, render the role's `call-site.tmpl`
    // with the per-step scope. Otherwise fall through to the generic
    // per-method (inline) path. The role's helper encapsulates body
    // building, auth, the HTTP request, status assertion, and any
    // role-specific response extraction. See ROLES.md.
    // Pre-compute the generic inline lines so they are available as
    // `defaultRender` in the role scope (wrap-pattern contract from ROLES.md)
    // and as the body source for non-role steps.
    const inlineLines = renderInlineStepLines({
      step,
      idx,
      varName,
      urlExpr,
      method,
      shouldAwaitEventually: stepNeedsAwaitForOp(step, ecOps),
    });
    const roleMatch = findRoleForStep(step);
    if (roleMatch) {
      const tpl = JSON.stringify(
        step.multipartTemplate ?? step.bodyTemplate ?? {},
        null,
        2,
      ).replace(/"\\?\$\{([^}]+)\}"/g, (_, v) => `ctx["${v}"]`);
      // Indent all lines after the first so the body literal aligns under
      // its opening `{` in the helper call.
      const bodyIndented = tpl
        .split('\n')
        .map((line: string, i: number) => (i === 0 ? line : `    ${line}`))
        .join('\n');
      // Per-role data computed by the orchestrator. The deployment-gateway
      // hook's `extracts` payload is consumed by `materializeRoleSupportFiles`
      // when rendering the templated helper (#243), so it is also threaded
      // here for any future role template that wants to interpolate it
      // directly. Roles that consume neither simply ignore the scope.
      const extras = roleExtras?.get(roleMatch.roleName) ?? {};
      const scope: PlaywrightRoleScope & Record<string, unknown> = {
        respVar: varName,
        pathTemplate: step.pathTemplate,
        method: step.method.toUpperCase(),
        operationId: step.operationId,
        roleName: roleMatch.roleName,
        // The eagerly-rendered inline path for this step so role templates
        // can implement a wrap pattern via `{{{defaultRender}}}`.
        defaultRender: inlineLines.join('\n'),
        ctx: 'ctx',
        request: 'request',
        baseUrl: 'baseUrl',
        body: bodyIndented,
        ...extras,
        // Additional context vars used by the deploymentGateway template:
        url: buildUrlExpression(step.pathTemplate, step),
        expectedStatus: String(step.expect.status),
      };
      const rendered = renderRoleCallSite(roleMatch.bundle, scope);
      // Indent each line to match the test-body depth (`    `).
      for (const line of rendered.split('\n')) {
        body.push(line ? `    ${line}` : '');
      }
    } else {
      for (const line of inlineLines) body.push(line);
    }
    // Record observation for this step (best-effort). Only capture response shapes for 200 responses.
    // For role-bound steps the helper throws on non-200, so __status is always 200 when this block runs.
    if (recordResponses) {
      body.push(`    try {`);
      body.push(`      const __status = ${varName}.status();`);
      // `unknown` + assigned-or-stays-undefined; the subsequent
      // `bodyJson !== undefined` guard before sanitizeBody() preserves the
      // contract. Drops both the noExplicitAny error and the
      // noUselessUndefinedInitialization info from the generated suite.
      body.push(`      let bodyJson: unknown;`);
      body.push(
        `      if (__status === 200) { try { bodyJson = await ${varName}.json(); } catch {} }`,
      );
      body.push(`      await recordResponse({`);
      body.push(`        timestamp: new Date().toISOString(),`);
      // Use the step's declared operationId instead of indexing scenario.operations (which may have fewer entries than request steps, e.g. duplicate tests)
      body.push(`        operationId: '${step.operationId}',`);
      body.push(`        scenarioId: '${s.id}',`);
      body.push(`        scenarioName: ${JSON.stringify(s.name || '')},`);
      body.push(`        stepIndex: ${idx},`);
      body.push(`        isFinal: ${isFinal},`);
      body.push(`        method: '${step.method}',`);
      body.push(`        pathTemplate: ${JSON.stringify(step.pathTemplate)},`);
      body.push(`        status: __status,`);
      body.push(`        expectedStatus: ${step.expect.status},`);
      body.push(`        errorScenario: ${s.expectedResult && s.expectedResult.kind === 'error'},`);
      body.push(
        `        bodyShape: (__status === 200 && bodyJson !== undefined) ? sanitizeBody(bodyJson) : undefined`,
      );
      body.push(`      });`);
      body.push(`    } catch {}`);
    }
    // If this is the final step and scenario expects a success body, validate response shape
    const isErrorScenario = s.expectedResult && s.expectedResult.kind === 'error';
    if (((isFinal && hasShape) || step.validateResponse) && !isErrorScenario) {
      // Use JSON.stringify for every value so the emitted route spec is uniformly
      // double-quoted (no mixed single/double quotes) and any special characters
      // in the path template are correctly escaped.
      const routeSpec = `{ path: ${JSON.stringify(step.pathTemplate)}, method: ${JSON.stringify(step.method.toUpperCase())}, status: ${JSON.stringify(String(step.expect.status))} }`;
      // Wrapped so a shape-validation failure still attaches request/response
      // evidence before re-throwing — validateResponse itself only throws a
      // bare Error (no structured payload), so evidence must come from
      // `${varName}` directly. Role-bound steps don't declare a `url`/
      // `headers`/body local (the role helper owns those internally), so
      // fall back to `.url()` and omit headers/body only in that case; for
      // inline steps the locals `renderInlineStepLines` already declared in
      // this same test.step scope are reused for full evidence.
      const bodyVar = `body${idx + 1}`;
      const hasBodyVar =
        (step.bodyKind === 'json' && step.bodyTemplate) ||
        (step.bodyKind === 'multipart' && step.multipartTemplate);
      const evidenceCtxFields = roleMatch
        ? [
            `operationId: ${JSON.stringify(step.operationId)}`,
            `method: ${JSON.stringify(step.method.toUpperCase())}`,
            `url: ${varName}.url()`,
            `expectedStatus: ${step.expect.status}`,
          ]
        : [
            `operationId: ${JSON.stringify(step.operationId)}`,
            `method: ${JSON.stringify(step.method.toUpperCase())}`,
            'url',
            'headers',
            `body: ${hasBodyVar ? bodyVar : 'undefined'}`,
            `expectedStatus: ${step.expect.status}`,
          ];
      body.push(`    try {`);
      body.push(
        `      await validateResponse(${routeSpec}, ${varName}, { responsesFilePath: __responsesFile });`,
      );
      body.push(`    } catch (e) {`);
      body.push(
        `      await attachEvidenceOnFailure(testInfo, ${varName}, { ${evidenceCtxFields.join(', ')} }, String(e));`,
      );
      body.push(`      throw e;`);
      body.push(`    }`);
    }
    if (step.echoChecks && !isErrorScenario) {
      body.push(`    {`);
      body.push(`      const echoed = await ${varName}.json();`);
      for (const [field, value] of Object.entries(step.echoChecks)) {
        // "${xVar}" is the value stored in ctx.xVar by an earlier step.
        const ref = typeof value === 'string' ? /^\$\{(\w+)\}$/.exec(value) : null;
        const expected = ref ? `ctx[${JSON.stringify(ref[1])}]` : JSON.stringify(value);
        // A dotted field ("folder.parentFolderKey") reaches into a wrapped resource.
        const segments = field.split('.');
        const access = segments.map((k) => `[${JSON.stringify(k)}]`).join('');
        // undefined equals undefined, so a missing field or an unstored variable must fail first.
        body.push(`      expect(echoed).toHaveProperty(${JSON.stringify(segments)});`);
        if (ref) {
          body.push(
            `      expect(ctx[${JSON.stringify(ref[1])}], ${JSON.stringify(`${ref[1]} was never stored`)}).toBeDefined();`,
          );
        }
        body.push(`      expect(echoed${access}).toEqual(${expected});`);
      }
      body.push(`    }`);
    }
    if (step.searchChecks && isFinal && !isErrorScenario) {
      const { limit, order, offset } = step.searchChecks;
      const reqBody = `body${idx + 1}`;
      // Timestamps are compared by instant, not lexically: servers trim trailing zeros from the
      // fraction, so "…:00.25908Z" is earlier than "…:00.259081Z" but sorts after it as text.
      const ascending = (dir: 'ASC' | 'DESC', list: string) =>
        `[...${list}].sort(byInstant)${dir === 'DESC' ? '.reverse()' : ''}`;
      body.push(`    {`);
      body.push(`      const page = await ${varName}.json();`);
      body.push(`      expect(Array.isArray(page.items)).toBe(true);`);
      body.push(`      expect(page.items.length).toBeLessThanOrEqual(${limit});`);
      if (order) {
        const field = JSON.stringify(order.field);
        const read = `(r: { items: Record<string, unknown>[] }) => r.items.map((i) => i[${field}])`;
        body.push(`      const read = ${read};`);
        // Timestamps compare by UTC epoch seconds, then by the fraction at a fixed width, so offsets,
        // fraction lengths and dates before 1970 do not change the order. A value that is not a
        // timestamp keeps its text.
        for (const line of [
          `      const parseInstant = (v: unknown): { secs: number; frac: string } | null => {`,
          `        const m = /^(.*T\\d\\d:\\d\\d:\\d\\d)(\\.\\d+)?(Z|[+-]\\d\\d:?\\d\\d)$/.exec(String(v));`,
          `        if (!m) return null;`,
          `        const offset = (m[3] ?? '').replace(/^([+-]\\d\\d)(\\d\\d)$/, '$1:$2');`,
          `        const secs = Date.parse(\`\${m[1] ?? ''}\${offset}\`);`,
          `        return Number.isNaN(secs) ? null : { secs, frac: (m[2] ?? '.').padEnd(10, '0') };`,
          `      };`,
          `      const byInstant = (a: unknown, b: unknown) => {`,
          `        const x = parseInstant(a);`,
          `        const y = parseInstant(b);`,
          `        if (x && y) {`,
          `          if (x.secs !== y.secs) return x.secs < y.secs ? -1 : 1;`,
          `          return x.frac < y.frac ? -1 : x.frac > y.frac ? 1 : 0;`,
          `        }`,
          `        const p = String(a);`,
          `        const q = String(b);`,
          `        return p < q ? -1 : p > q ? 1 : 0;`,
          `      };`,
        ]) {
          body.push(line);
        }
        body.push(`      const values = read(page);`);
        // A missing or misspelled field would give undefined values that sort as equal.
        body.push(
          `      expect(values.every((v) => typeof v === 'string' && v !== '')).toBe(true);`,
        );
        body.push(`      expect(values).toEqual(${ascending(order.direction, 'values')});`);
        if (offset) {
          const from = offset.from;
          // Other specs create, delete and restore entities while this one runs, so two queries
          // made a moment apart can legitimately differ. Re-query a few times: a real pagination
          // fault never agrees, while a concurrent change does not repeat.
          body.push(`      let matched = false;`);
          body.push(`      for (let attempt = 0; attempt < 3 && !matched; attempt++) {`);
          body.push(
            `        const again = await request.post(url, { headers, data: ${reqBody} });`,
          );
          body.push(`        expect(again.status()).toBe(200);`);
          body.push(`        const againItems = (await again.json()).items;`);
          body.push(
            `        const unpaged = await request.post(url, { headers, data: { ...${reqBody}, page: { limit: ${from + limit} } } });`,
          );
          body.push(`        expect(unpaged.status()).toBe(200);`);
          // The whole items, not just the sort field: records tied on it are told apart, and an
          // empty or short page cannot match a full slice.
          body.push(
            `        const slice = (await unpaged.json()).items.slice(${from}, ${from + limit});`,
          );
          body.push(`        matched = JSON.stringify(slice) === JSON.stringify(againItems);`);
          body.push(`      }`);
          body.push(
            `      expect(matched, 'offset page equals the same slice of an unpaged query').toBe(true);`,
          );
        } else {
          const opposite = order.direction === 'ASC' ? 'DESC' : 'ASC';
          body.push(
            `      const reversed = await request.post(url, { headers, data: { ...${reqBody}, sort: [{ field: ${field}, order: '${opposite}' }] } });`,
          );
          body.push(`      expect(reversed.status()).toBe(200);`);
          body.push(`      const reversedValues = read(await reversed.json());`);
          body.push(
            `      expect(reversedValues.every((v) => typeof v === 'string' && v !== '')).toBe(true);`,
          );
          body.push(
            `      expect(reversedValues).toEqual(${ascending(opposite, 'reversedValues')});`,
          );
        }
      }
      body.push(`    }`);
    }
    // Extraction. `extractInto` is the vendored helper from support/seeding.ts;
    // it skips the assignment when the value is `undefined` so seeded bindings
    // and earlier extracts in the same scenario aren't clobbered by a later step
    // whose response shape omits the field.
    // Role-bound steps: the role's helper handles its own response extraction
    // internally (driven by per-role data threaded through roleExtras —
    // e.g. the `extracts` list for deploymentGateway). Emitting the same
    // extracts outside the helper would call resp.json() a second time and
    // duplicate every assignment.
    // Exception: placeholderAlias entries (note === 'placeholderAlias') bind
    // to DIFFERENT ctx keys than the role helper's extracts (e.g. an alias
    // from processDefinitionKey → processDefinitionIdVar). The role helper
    // has no knowledge of these aliases, so they must still be emitted here.
    const effectiveExtracts = roleMatch
      ? (step.extract ?? []).filter((ex) => ex.note === 'placeholderAlias')
      : (step.extract ?? []);
    if (effectiveExtracts.length) {
      body.push(`    const json = await ${varName}.json();`);
      for (const ex of effectiveExtracts) {
        const optAcc = toOptionalAccessor(ex.fieldPath);
        body.push(`    extractInto(ctx, '${ex.bind}', json${optAcc});`);
      }
    }
    body.push('  });');
    // #159 PR B: render planner-annotated eventual-state waits AFTER the
    // producer step's block. Emitted as a sibling block (not nested inside
    // the producer's `{ ... }`) so its locals (`witnessUrl`, etc.) don't
    // collide with the producer's, and so the wait is visible at the same
    // indentation depth as the request steps it sits between in the source.
    // The index is forwarded so the per-wait response variable
    // (`witnessRespN`) stays unique when a single producer step has
    // multiple eventual waits.
    (step.eventualWaitsAfter ?? []).forEach((wait, waitIdx) => {
      body.push(...renderEventualWait(wait, waitIdx));
    });
  });
  body.push('});');
  return body.join('\n');
}

// Produce a seeded value expression for a binding variable name (string generation focus).
// buildSeedExpression removed in favor of centralized seeding (seedBinding)
