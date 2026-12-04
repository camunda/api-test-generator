import fsSync from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifySemantic } from './bindSemanticInput.js';
import { buildCanonicalShapes } from './canonicalSchemas.js';
import {
  getActiveConfigDir,
  getActivePlannerConfig,
  getFeatureOutputDir,
  getScenariosDir,
  getSpecBundleDir,
  getTemplateScenariosDir,
  getTemplateScenariosRootDir,
  getVariantOutputDir,
} from './configResolver.js';
import {
  applyConflictReplay,
  applyStepBody,
  applyStepExtractAs,
  buildConflictSequenceScenarios,
  loadConflictReplay,
  loadConflictSequences,
  validateConflictSequences,
} from './conflictReplay.js';
import { writeExtractionOutputs } from './extractSchemas.js';
import { generateFeatureCoverageForEndpoint } from './featureCoverageGenerator.js';
import { loadGraph, loadOpenApiSemanticHints } from './graphLoader.js';
import {
  loadEdgesAbox,
  loadEntityKindsAbox,
  loadScenarioTemplatesAbox,
} from './ontology/loader.js';
import { isDeploymentGatewayOp, isJobActivatorOp } from './ontology/operationRoles.js';
import {
  buildOptionalFieldsScenarios,
  loadOptionalFields,
  validateOptionalFields,
} from './optionalFields.js';
import { deriveOptionalFields } from './optionalFieldsDerive.js';
import { resolveRequiredQueryParams, warnIgnoredQueryParams } from './queryParams.js';
import {
  generateOptionalSubShapeVariants,
  generateScenariosForEndpoint,
} from './scenarioGenerator.js';
import { instantiateAllTemplates } from './scenarioTemplateInstantiator.js';
import {
  buildSearchPagingScenarios,
  deriveSearchPaging,
  loadSearchPaging,
  validateSearchPaging,
} from './searchPaging.js';
import { computeSeedBindings } from './seedBindings.js';
import { loadSpecDocument } from './specWalk.js';
import type {
  ArtifactRegistryEntry,
  DomainSemantics,
  EndpointScenario,
  EndpointScenarioCollection,
  GenerationSummary,
  GenerationSummaryEntry,
  OperationGraph,
  OperationRef,
  RequestOneOfGroupSummary,
  RequestOneOfVariant,
  RequestStep,
  ResponseShapeSummary,
} from './types.js';
import { PENDING_BINDING } from './types.js';
import { normalizeEndpointFileName } from './utils.js';

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Whether the config ships a subject source for scenario-template
 * instantiation: an edges ABox (drives `EdgeLifecycle`) and/or an entity-kinds
 * ABox (drives `EntityLifecycle`). Presence-only.
 *
 * The pre-fix instantiation guard was `templatesAbox && edgesAbox`, treating an
 * edges ABox as the *only* subject source — so an entity-only config (e.g.
 * camunda-hub: File/Folder entity-kinds, no edges) got zero lifecycle
 * suites. Recognising an entity-kinds ABox as an independent subject source
 * fixes that without affecting configs that ship both (e.g. camunda-oca).
 */
export function hasScenarioTemplateSubjectSource(
  edgesAbox: object | null,
  entityKindsAbox: object | null,
): boolean {
  return Boolean(edgesAbox || entityKindsAbox);
}

async function main() {
  // Robust base directory detection: if the current working directory already IS the
  // path-analyser package, use it directly; otherwise append the relative path.
  const cwd = process.cwd();
  const suffix = 'path-analyser';
  const baseDir = cwd.endsWith(suffix) ? cwd : path.resolve(cwd, suffix);
  const repoRoot = path.resolve(baseDir, '..');
  // #288 Phase 2 (review feedback): load the entity-kinds ABox ONCE
  // per pipeline run and thread the parsed object to every consumer
  // (post-hint identifier filter below + template instantiation
  // further down). Re-loading + re-validating the same JSON file
  // multiple times in one run was wasted I/O.
  const entityKindsAbox = loadEntityKindsAbox(repoRoot);
  // Per-config layout (#128 PR 2): scenario JSON + feature output land
  // under generated/<config>/, not inside the path-analyser workspace.
  const outputDir = getScenariosDir(repoRoot);
  const featureDir = getFeatureOutputDir(repoRoot);
  const variantDir = getVariantOutputDir(repoRoot);
  // Wipe before write so files left over from a previous spec version (e.g.
  // an operationId that no longer exists upstream) cannot survive into the
  // current run and silently break Layer-3 invariants. Without this, local
  // pre-push validation can diverge from CI — CI checks out a fresh tree
  // and never sees the stale files.
  await rm(outputDir, { recursive: true, force: true });
  await rm(featureDir, { recursive: true, force: true });
  await rm(variantDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  await mkdir(featureDir, { recursive: true });
  await mkdir(variantDir, { recursive: true });

  const graph = await loadGraph(baseDir);
  applyConflictReplay(graph, loadConflictReplay(getActiveConfigDir(repoRoot)));
  const conflictSequences = loadConflictSequences(getActiveConfigDir(repoRoot));
  validateConflictSequences(graph, conflictSequences);
  const searchPagingConfig = loadSearchPaging(getActiveConfigDir(repoRoot));
  const searchPaging = searchPagingConfig?.auto
    ? deriveSearchPaging(
        searchPagingConfig,
        loadSpecDocument(baseDir, path.join(getSpecBundleDir(repoRoot), 'rest-api.bundle.json')),
      )
    : searchPagingConfig;
  if (searchPaging) validateSearchPaging(graph, searchPaging);
  const optionalFieldsConfig = loadOptionalFields(getActiveConfigDir(repoRoot));
  const optionalFields = optionalFieldsConfig?.auto
    ? deriveOptionalFields(
        optionalFieldsConfig,
        loadSpecDocument(baseDir, path.join(getSpecBundleDir(repoRoot), 'rest-api.bundle.json')),
      )
    : optionalFieldsConfig;
  if (optionalFields) validateOptionalFields(graph, optionalFields);
  // Build canonical deep schema shapes (requests + responses)
  const canonical = await buildCanonicalShapes(path.resolve(baseDir, '../'));
  // Drift guard: every response-side semantic leaf reported by the
  // extractor must resolve in the canonical response shape produced by
  // the bundler. Mismatch points at an extractor↔bundler divergence
  // (e.g. one walked through an allOf branch the other didn't), which
  // would silently produce response extracts whose fieldPath cannot be
  // navigated at runtime.
  //
  // Pre-#251 this guard validated `domain.operationRequirements[*].valueBindings['response.*']`
  // LHSs against the canonical shape. Those entries were retired in
  // #251 once the planner began auto-deriving response extracts from
  // the dependency graph (`responseSemanticTypes` / `responseSemanticLeaves`,
  // both populated from `x-semantic-type` on response fields; the
  // `provider` flag tracked here is the authoritative-producer signal
  // sourced from the container's `x-semantic-provider: [...]` array).
  // The guard now reads from the same source the planner uses — the
  // graph — instead of from the ABox.
  const validationErrors: string[] = [];
  for (const [opId, op] of Object.entries(graph.operations)) {
    const leaves = op.responseSemanticLeaves;
    if (!leaves?.length) continue;
    const providerLeaves = leaves.filter((l) => l.provider);
    if (providerLeaves.length === 0) continue;
    const shape = canonical[opId];
    if (!shape) {
      // An op with `provider:true` response leaves MUST have a 2xx
      // JSON response shape; otherwise the extractor lifted a leaf
      // from a response the bundler didn't materialise — a true
      // extractor↔bundler divergence. Fail loud rather than skip.
      validationErrors.push(
        `${opId}: extractor reported ${providerLeaves.length} provider:true response leaf(s) but bundler produced no canonical response shape`,
      );
      continue;
    }
    const respSet = new Set((shape.response || []).map((n) => n.path));
    const seen = new Set<string>();
    for (const leaf of providerLeaves) {
      if (seen.has(leaf.fieldPath)) continue;
      seen.add(leaf.fieldPath);
      if (!respSet.has(leaf.fieldPath)) {
        validationErrors.push(`${opId}: '${leaf.fieldPath}' not in canonical response shape`);
      }
    }
  }
  if (validationErrors.length) {
    const msg =
      'Canonical path validation failed with ' +
      validationErrors.length +
      ' issue(s)\n' +
      validationErrors.map((e) => `  - ${e}`).join('\n');
    throw new Error(msg);
  }
  // Extract response shapes & request variants (oneOf groups)
  const semanticTypes = Object.keys(graph.producersByType || {});
  const { requestIndex, responses, successStatusByOp } = await writeExtractionOutputs(
    baseDir,
    semanticTypes,
  );
  const responseByOp: Record<string, ResponseShapeSummary> = {};
  for (const r of responses) responseByOp[r.operationId] = r;

  // Enrich requirements from OpenAPI hints
  const hints = await loadOpenApiSemanticHints(baseDir);
  // #288 Phase 2: rebuild the kind→identifiers map locally so the
  // post-hint re-application of the establisher self-satisfaction drop
  // uses the same "owned identifier only" filter that graphLoader
  // applied during normalisation. Without this, foreign-key components
  // (e.g. `tenantId` on createTenantClusterVariable) get suppressed
  // from `requires.required` again here, undoing the Phase 2 fix and
  // letting BFS plan a single-op scenario with no chain to mint the
  // foreign key.
  const kindIdentifiersByKind: Map<string, Set<string>> | null =
    entityKindsAbox !== null
      ? new Map(entityKindsAbox.kinds.map((k) => [k.name, new Set(k.identifiers)]))
      : null;
  for (const [opId, op] of Object.entries(graph.operations)) {
    const hint = hints[opId];
    if (hint) {
      const reqReq = new Set(op.requires.required);
      hint.required.forEach((s) => {
        reqReq.add(s);
      });
      op.requires.required = [...reqReq];
      const optReq = new Set(op.requires.optional);
      hint.optional.forEach((s) => {
        optReq.add(s);
      });
      op.requires.optional = [...optReq];
    }
    // Issue #104: re-apply the establisher self-satisfaction drop here.
    // graphLoader's `normalizeOp` already strips established semantics
    // from `requires`, but `loadOpenApiSemanticHints` walks the raw
    // OpenAPI request schema independently and re-adds the same
    // semantics back via the `x-semantic-type` annotations on the
    // identifier fields the establisher mints. Without this second
    // drop, self-establishing endpoints like `createUser` are
    // regenerated as needing their own `Username`, BFS skips them as
    // their own producer (`producerOpId === endpointOpId`), and the
    // endpoint plans an unsatisfied scenario instead of the trivial
    // "establisher alone" chain. Edge establishers (`shape: 'edge'`)
    // are skipped — their `identifiedBy` components are pre-existing
    // inputs and the hint-derived `requires` for them is correct.
    if (op.establishes && op.establishes.shape !== 'edge') {
      // #288 Phase 2: mirror the kind-identifier filter applied in
      // graphLoader.normalizeOp — only TRUE identifiers of the
      // established kind get suppressed here. Foreign-key components
      // (e.g. `tenantId` on `createTenantClusterVariable`) remain in
      // `requires` so BFS chains in the establisher of the referenced
      // entity (`createTenant`).
      const kindIdentifiers = kindIdentifiersByKind?.get(op.establishes.kind);
      const established = new Set(
        op.establishes.identifiedBy
          .filter((i) => !kindIdentifiers || kindIdentifiers.has(i.semanticType))
          .map((i) => i.semanticType),
      );
      op.requires.required = op.requires.required.filter((s) => !established.has(s));
      op.requires.optional = op.requires.optional.filter((s) => !established.has(s));
    }
  }

  const summaryEntries: GenerationSummaryEntry[] = [];
  let processed = 0;
  // Aggregate deployment artifacts referenced by scenarios for manifest output
  const artifactsManifest = new Map<string, { kind: string; path: string; description?: string }>();
  // #288 Phase 3b — canonical-scenario cache. Captures the planner's
  // authoritative scenario (`chainSource` after the producer-authority
  // filter, falling back to the first integration candidate, falling
  // back to the first scenario) for every endpoint. Consumed by
  // `generateFeatureCoverageForEndpoint` (variants inherit operations
  // + bindings) and by `instantiateAllTemplates` after the loop
  // (template prereq chains).
  const canonicalByEndpoint: Map<string, EndpointScenario> = new Map();

  // #292 — per-config planner caps. Resolved once per pipeline run so
  // every endpoint sees the same caps; the two literals previously
  // hard-coded here (BFS chain alternatives + variant scenarios per
  // endpoint) now flow from `configs/<active>/`'s `planner` block via
  // `getActivePlannerConfig`. Absent block → defaults preserve the
  // pre-#292 emission shape.
  const plannerConfig = getActivePlannerConfig(repoRoot);

  for (const op of Object.values(graph.operations)) {
    // Generate scenarios for every endpoint, even if it has no semantic requirements.
    const collection = generateScenariosForEndpoint(graph, op.operationId, {
      maxChainAlternatives: plannerConfig.maxChainAlternatives,
    });
    // Augment scenarios with response shape
    const resp = responseByOp[op.operationId];
    if (resp) {
      for (const s of collection.scenarios) {
        s.responseShapeSemantics = resp.producedSemantics || undefined;
        s.responseShapeFields = resp.fields.map((f) => ({
          name: f.name,
          type: f.type,
          semantic: f.semantic,
          required: f.required,
          nullable: f.nullable,
        }));
        if (resp.nestedSlices) s.responseNestedSlices = resp.nestedSlices;
        if (resp.nestedItems) s.responseArrayItemFields = resp.nestedItems;
        s.requestPlan = buildRequestPlan(
          s,
          resp,
          graph,
          canonical,
          requestIndex.byOperation,
          successStatusByOp,
        );
        s.seedBindings = computeSeedBindings(s);
      }
    }
    const fileName = normalizeEndpointFileName(op.method, op.path);
    await writeFile(path.join(outputDir, fileName), JSON.stringify(collection, null, 2), 'utf8');
    // Choose a representative integration scenario to supply the
    // dependency chain. Shortest non-`unsatisfied` chain with >1 ops,
    // *gated on producer authority for the endpoint's required types*.
    //
    // The planner's `producersByType` index is intentionally permissive
    // (it includes echo-only response fields so domain-progression and
    // witness lenses stay connected — see graphLoader.ts #95). That
    // means a chain like `createDocument -> cancelProcessInstance` can
    // satisfy the BFS for ProcessInstanceKey even though createDocument
    // merely echoes `metadata.processInstanceKey` (provider:false) from
    // the request. If the selector picked that chain, the extracted
    // value would be empty at runtime and the URL placeholder would
    // leak.
    //
    // Resolution: among multi-op chains, prefer those whose prerequisite
    // operations include at least one *authoritative* (provider:true)
    // producer for every required semantic type. Fall back to the
    // length-only sort when no such chain exists, so endpoints whose
    // required types have no authoritative producer anywhere in the
    // graph (an upstream-spec gap) are not regressed.
    //
    // #288 Phase 3b: this block runs BEFORE `generateFeatureCoverageForEndpoint`
    // so the canonical scenario can be passed in as the source of
    // operations + bindings inheritance for every variant. The
    // post-call graft/donor-binding-inherit blocks have been deleted
    // in favour of inheritance at variant-construction time.
    const integrationCandidates = collection.scenarios.filter((sc) => sc.id !== 'unsatisfied');
    const requiredTypes = collection.requiredSemanticTypes ?? [];
    // Restrict the authoritative-producer check to required types that
    // actually have an authoritative producer somewhere in the graph.
    // If an endpoint requires types `[A, B]` and only `A` has an
    // authoritative producer anywhere, requiring chains to authoritatively
    // produce both would reject every candidate and force the fallback to
    // length-only selection — at which point the chain might also miss
    // the authoritative producer for `A`. Filtering first means we still
    // gate on `A` while exempting `B` (an upstream-spec gap), matching
    // the L3 invariant's exemption rule.
    const requiredTypesWithAuthoritativeProducer = requiredTypes.filter((t) =>
      (graph.producersByType[t] ?? []).some(
        (opId) => graph.operations[opId]?.providerMap?.[t] === true,
      ),
    );
    const isAuthoritativeChain = (sc: EndpointScenario): boolean => {
      if (!requiredTypesWithAuthoritativeProducer.length) return true;
      // Endpoint-self does not count: an op cannot bind its own URL
      // placeholder from its own response.
      const prereqOpIds = sc.operations.slice(0, -1).map((o) => o.operationId);
      if (!prereqOpIds.length) return false;
      return requiredTypesWithAuthoritativeProducer.every((t) =>
        prereqOpIds.some((opId) => graph.operations[opId]?.providerMap?.[t] === true),
      );
    };
    const multiOpCandidates = integrationCandidates.filter((sc) => sc.operations.length > 1);
    const byLength = (a: EndpointScenario, b: EndpointScenario) =>
      a.operations.length - b.operations.length;
    const authoritativeMultiOp = multiOpCandidates.filter(isAuthoritativeChain);
    const chainSource =
      [...authoritativeMultiOp].sort(byLength)[0] ||
      [...multiOpCandidates].sort(byLength)[0] ||
      integrationCandidates[0];
    // Canonical scenario for this endpoint — fed into
    // `generateFeatureCoverageForEndpoint` below and into the template
    // instantiator after the loop. Falls back to any scenario so
    // single-op / unsatisfied-only endpoints still have an entry.
    const canonicalForEndpoint = chainSource || integrationCandidates[0] || collection.scenarios[0];
    if (canonicalForEndpoint) {
      // #288 Phase 3b — hydrate the canonical entry with `requestPlan`
      // + `seedBindings` if the planner did not already do so.
      // The planner's `if (resp)` augmentation block above only runs
      // when the endpoint has a response shape, so 204 No-Content
      // endpoints (cancelProcessInstance, completeJob, deleteUser, …)
      // arrive here without a plan. Pre-3b this didn't matter because
      // `featureScenarioStash` held the feature scenario (always
      // hydrated post-`buildRequestPlan`); 3b's template instantiator
      // reads from `canonicalByEndpoint` instead and refuses to
      // compile templates whose referenced scenarios lack a plan.
      //
      // The hydration runs on a SHALLOW CLONE rather than the live
      // `canonicalForEndpoint` reference, because `buildRequestPlan`
      // has side-effects that mutate `scenario.bindings` (body-builder
      // synthesises missing required-field placeholders, jobTypeVar
      // for artifact deploys, globalContextSeeds entries, etc.). The
      // original planner scenario is what feature-variant overlays
      // inherit bindings from — mutating it would shift the per-
      // variant binding-key insertion order in `feature-output/`,
      // perturbing files we want to keep byte-identical across the
      // refactor. The clone gets the plan; templates read it from
      // the clone via `canonicalByEndpoint`.
      let canonicalEntry = canonicalForEndpoint;
      if (!canonicalForEndpoint.requestPlan) {
        canonicalEntry = {
          ...canonicalForEndpoint,
          bindings: { ...(canonicalForEndpoint.bindings ?? {}) },
        };
        canonicalEntry.requestPlan = buildRequestPlan(
          canonicalEntry,
          resp,
          graph,
          canonical,
          requestIndex.byOperation,
          successStatusByOp,
        );
        canonicalEntry.seedBindings = computeSeedBindings(canonicalEntry);
      }
      canonicalByEndpoint.set(op.operationId, canonicalEntry);
    }

    // Feature coverage scenarios (enhanced with integration chain + rudimentary body synthesis)
    const featureCollection = generateFeatureCoverageForEndpoint(graph, op.operationId, {
      requestVariants: requestIndex.byOperation[op.operationId],
      // #288 Phase 3b — variants inherit operations + bindings from
      // the canonical scenario at construction time, unless a variant
      // explicitly sets `inheritChainPrereqs: false` (currently only
      // search-empty-negative).
      canonical: canonicalForEndpoint,
    });
    // Per-endpoint variant cap is enforced inside
    // `generateFeatureCoverageForEndpoint` (via `maxVariantOverlays`,
    // default 35), not here. The 90-cap previously at this site
    // (`MAX_FEATURE_SCENARIOS = 90`) was structurally unreachable
    // because the inner cap of 35 already truncates first; it was
    // removed in #288 Phase 3c. #292 will lift the variant cap into
    // per-config configuration.
    // #288 Phase 3b — the chain-graft and donor-binding-inherit blocks
    // that previously lived here have been moved into
    // `buildScenarioFromVariant` (`featureCoverageGenerator.ts`),
    // which now clones the canonical scenario's operations + bindings
    // before applying variant overlay. The post-pass below only adds
    // per-scenario response-shape data and rebuilds requestPlan +
    // seedBindings against the final (overlay-merged) bindings.
    for (const s of featureCollection.scenarios) {
      if (resp) {
        s.responseShapeSemantics = resp.producedSemantics || undefined;
        s.responseShapeFields = resp.fields.map((f) => ({
          name: f.name,
          type: f.type,
          semantic: f.semantic,
          required: f.required,
          nullable: f.nullable,
        }));
        if (resp.nestedSlices) s.responseNestedSlices = resp.nestedSlices;
        if (resp.nestedItems) s.responseArrayItemFields = resp.nestedItems;
      }
      s.requestPlan = buildRequestPlan(
        s,
        resp,
        graph,
        canonical,
        requestIndex.byOperation,
        successStatusByOp,
      );
      s.seedBindings = computeSeedBindings(s);
      try {
        const final = s.requestPlan?.[s.requestPlan.length - 1];
        const groups = requestIndex.byOperation[op.operationId] || [];
        const isError = s.expectedResult && s.expectedResult.kind === 'error';
        if (final?.bodyKind === 'json' && final?.bodyTemplate && groups.length && !isError) {
          const presentKeys = new Set(Object.keys(final.bodyTemplate));
          for (const g of groups) {
            // Count variants whose required keys are fully present in the body
            const hits = g.variants.filter((v) => v.required.every((k) => presentKeys.has(k)));
            // Deduplicate by required set (some variants only differ by discriminator value but share the same required keys)
            const uniqByReq = new Map<string, (typeof hits)[number]>();
            for (const v of hits) {
              const key = [...v.required].sort().join('|');
              if (!uniqByReq.has(key)) uniqByReq.set(key, v);
            }
            const uniqCount = uniqByReq.size;
            if (uniqCount !== 1) {
              throw new Error(
                `oneOf validation failed for ${op.operationId} group '${g.groupId}': expected exactly 1 variant's required keys present, found ${uniqCount}`,
              );
            }
          }
        }
      } catch {}
    }
    // Collect artifact references from feature scenarios (multipart files)
    try {
      const domainRules = graph.domain?.operationArtifactRules || {};
      for (const sc of featureCollection.scenarios) {
        const steps = sc.requestPlan || [];
        for (const st of steps) {
          const mt = isPlainRecord(st?.multipartTemplate) ? st.multipartTemplate : undefined;
          const mtFiles = mt && isPlainRecord(mt.files) ? mt.files : undefined;
          if (st?.bodyKind === 'multipart' && mtFiles) {
            for (const [_k, v] of Object.entries<unknown>(mtFiles)) {
              const s = typeof v === 'string' ? v : '';
              if (!s.startsWith('@@FILE:')) continue;
              const rel = s.slice('@@FILE:'.length);
              // Determine artifact kind: prefer scenario artifact rule mapping
              let kind: string | undefined;
              const rulesForOp = domainRules?.[st.operationId]?.rules || [];
              if (Array.isArray(sc.artifactsApplied) && sc.artifactsApplied.length) {
                const rid = sc.artifactsApplied[0];
                const r = rulesForOp.find((r) => r.id === rid);
                kind = r?.artifactKind;
              }
              // Fallback by extension mapping
              if (!kind) {
                const ext = path.extname(rel).toLowerCase();
                const kinds = graph.domain?.artifactFileKinds?.[ext] || [];
                kind = kinds[0];
              }
              const desc = getArtifactsRegistry().find(
                (e) => e.kind === kind && e.path === rel,
              )?.description;
              const key = `${kind || 'unknown'}::${rel}`;
              if (!artifactsManifest.has(key))
                artifactsManifest.set(key, {
                  kind: kind || 'unknown',
                  path: rel,
                  description: desc,
                });
            }
          }
        }
      }
    } catch {}
    await writeFile(
      path.join(featureDir, fileName),
      JSON.stringify(featureCollection, null, 2),
      'utf8',
    );

    // Issue #37: optional sub-shape variant scenarios. Only emit a file
    // when this endpoint has at least one optional sub-shape, so the
    // variant-output directory remains a clear signal of which endpoints
    // have populated-shape coverage.
    const conflictScenarios = canonicalForEndpoint
      ? [
          ...buildConflictSequenceScenarios(canonicalForEndpoint, conflictSequences, graph),
          ...(searchPaging ? buildSearchPagingScenarios(canonicalForEndpoint, searchPaging) : []),
          ...(optionalFields
            ? buildOptionalFieldsScenarios(canonicalForEndpoint, optionalFields, graph)
            : []),
        ]
      : [];
    if (op.optionalSubShapes?.length || conflictScenarios.length) {
      const variantCollection: EndpointScenarioCollection = op.optionalSubShapes?.length
        ? generateOptionalSubShapeVariants(graph, op.operationId, {
            maxVariantsPerEndpoint: plannerConfig.maxVariantsPerEndpoint,
          })
        : {
            endpoint: featureCollection.endpoint,
            requiredSemanticTypes: featureCollection.requiredSemanticTypes,
            optionalSemanticTypes: featureCollection.optionalSemanticTypes,
            scenarios: [],
          };
      variantCollection.scenarios.push(...conflictScenarios);
      // Augment with response shape (when available) so downstream codegen
      // has the same metadata as base/feature scenarios. The requestPlan
      // call is intentionally unconditional — variant scenarios for
      // 204/no-response endpoints (e.g. modifyProcessInstance) still need
      // a plan so the emitter renders runnable test bodies. Without this,
      // those tests would render an empty body that fails biome's
      // unused-`request`-param lint after `dist/generated-tests` is
      // formatted (#105).
      for (const s of variantCollection.scenarios) {
        if (resp) {
          s.responseShapeSemantics = resp.producedSemantics || undefined;
          s.responseShapeFields = resp.fields.map((f) => ({
            name: f.name,
            type: f.type,
            semantic: f.semantic,
            required: f.required,
            nullable: f.nullable,
          }));
          if (resp.nestedSlices) s.responseNestedSlices = resp.nestedSlices;
          if (resp.nestedItems) s.responseArrayItemFields = resp.nestedItems;
        }
        s.requestPlan = buildRequestPlan(
          s,
          resp,
          graph,
          canonical,
          requestIndex.byOperation,
          successStatusByOp,
        );
        // #172: the modelDerivedBindings marker is a planner-internal
        // handoff consumed by buildRequestPlan's deploy step. Drop it so it
        // never leaks into emitted variant scenario JSON.
        s.modelDerivedBindings = undefined;
        s.seedBindings = computeSeedBindings(s);
      }
      if (variantCollection.scenarios.length) {
        await writeFile(
          path.join(variantDir, fileName),
          JSON.stringify(variantCollection, null, 2),
          'utf8',
        );
      }
    }
    summaryEntries.push({
      operationId: op.operationId,
      method: op.method,
      path: op.path,
      scenarioCount: collection.scenarios.length,
      unsatisfied: !!collection.unsatisfied,
      missingSemanticTypes: collection.scenarios.find((s) => s.id === 'unsatisfied')
        ?.missingSemanticTypes,
    });
    processed++;
  }

  const summary: GenerationSummary = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    endpoints: summaryEntries,
  };
  await writeFile(path.join(outputDir, 'index.json'), JSON.stringify(summary, null, 2), 'utf8');
  // Write artifact manifest for programmatic builds
  if (artifactsManifest.size) {
    const artifacts = Array.from(artifactsManifest.values()).sort((a, b) =>
      (a.kind + a.path).localeCompare(b.kind + b.path),
    );
    await writeFile(
      path.join(outputDir, 'deployment-artifacts.manifest.json'),
      JSON.stringify({ artifacts }, null, 2),
      'utf8',
    );
  }

  console.log(`Generated scenario files for ${processed} endpoints.`);

  // #270 — Phase 2 of #268. After every endpoint has been planned and
  // its feature scenario stashed, instantiate any ABox-declared
  // scenario templates against their applicable subjects and write
  // one JSON file per (template × subject) pair to
  //   generated/<config>/scenarios/templates/<TemplateName>/<SubjectName>.json
  // The output is purely additive — existing BFS-derived scenarios
  // under generated/<config>/scenarios/*.json are untouched, so this
  // step cannot perturb byte-stability of the per-endpoint suites.
  const templatesAbox = loadScenarioTemplatesAbox(repoRoot);
  const edgesAbox = loadEdgesAbox(repoRoot);
  const entityKindsAboxForTemplates = entityKindsAbox;
  // `instantiateAllTemplates` iterates `edges.edges`, so pass an empty edges
  // ABox when the config ships none (entity-only configs still instantiate
  // EntityLifecycle — see hasScenarioTemplateSubjectSource).
  if (templatesAbox && hasScenarioTemplateSubjectSource(edgesAbox, entityKindsAboxForTemplates)) {
    const results = instantiateAllTemplates(
      graph,
      templatesAbox,
      edgesAbox ?? { version: 1, edges: [] },
      canonicalByEndpoint,
      entityKindsAboxForTemplates,
    );
    // Wipe the ENTIRE templates partition first, then recreate the
    // per-template subdirectories we actually produced. Deriving the
    // wipe set from `results.map(r => r.templateName)` would miss
    // templates removed from the ABox (or whose `appliesTo` changed
    // to match no subject), leaving their previous per-template
    // directory — and stale per-subject JSON inside it — on disk
    // across runs. (#270 review.)
    await rm(getTemplateScenariosRootDir(repoRoot), { recursive: true, force: true });
    const templatesByName = new Set(results.map((r) => r.templateName));
    for (const tplName of templatesByName) {
      const dir = getTemplateScenariosDir(repoRoot, tplName);
      await mkdir(dir, { recursive: true });
    }
    for (const r of results) {
      const file: import('./types.js').TemplateScenarioFile = {
        templateName: r.templateName,
        subjectName: r.subjectName,
        subjectKind: r.subjectKind,
        scenario: r.scenario,
      };
      const dir = getTemplateScenariosDir(repoRoot, r.templateName);
      await writeFile(
        path.join(dir, `${r.subjectName}.json`),
        JSON.stringify(file, null, 2),
        'utf8',
      );
    }
    console.log(
      `Generated ${results.length} template scenario file(s) across ${templatesByName.size} template(s).`,
    );
  }
}

// Only auto-invoke main() when this module is executed directly as a
// CLI (e.g. `node path-analyser/dist/src/index.js`), not when imported
// by another module. Without the guard, importing exported helpers
// under Vitest would kick off the generator pipeline (filesystem
// writes against `generated/`) inside the test process. Standard ESM
// CLI idiom: the module's own URL matches the file URL of
// `process.argv[1]`.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

/**
 * Turns a planned scenario into the ordered request steps the emitters consume.
 *
 * Exported for the Layer-2 planner fixtures (see
 * `tests/fixtures/planner/final-step-by-position.test.ts`). The CLI guard above
 * keeps importing this module from kicking off the generator pipeline, so the
 * export is inert outside tests.
 *
 * `isFinal` is derived by POSITION, never by comparing `operationId` against the
 * last operation's id: a chain may repeat an operationId (a prerequisite that is
 * also the endpoint, a conflict replay, a cursor warm-up), and an identity
 * comparison would mark EVERY occurrence final — duplicating the replay step,
 * giving each one the endpoint's body variant and error status, and suppressing
 * the producer extracts the earlier occurrence exists to supply. The final
 * position is the last operation unless the scenario names another one
 * (`finalStepIndex`, or `optionalFields.targetIndex` when a read-back GET
 * follows the target).
 */
export function buildRequestPlan(
  scenario: EndpointScenario,
  resp: ResponseShapeSummary | undefined,
  graph: OperationGraph,
  canonical: Record<string, CanonicalShape>,
  requestGroupsIndex: Record<string, RequestOneOfGroupSummary[]>,
  successStatusByOp: Record<string, number>,
): RequestStep[] {
  const steps: RequestStep[] = [];
  // Each operation becomes a step; final step uses response shape for extraction
  // An optional-fields variant with a read-back ends in a GET after the target; the target is
  // still the logical final step (its body, expected status and oneOf choice are the endpoint's own).
  const finalIndex =
    scenario.finalStepIndex ??
    scenario.optionalFields?.targetIndex ??
    scenario.operations.length - 1;
  for (const [opIndex, opRef] of scenario.operations.entries()) {
    const isFinal = opIndex === finalIndex;
    const step: RequestStep = {
      operationId: opRef.operationId,
      method: opRef.method,
      pathTemplate: opRef.path,
      serverOverride: opRef.serverOverride,
      expect: {
        status: determineExpectedStatus(
          scenario,
          resp,
          isFinal,
          successStatusByOp[opRef.operationId],
        ),
        ...(isFinal &&
        scenario.expectedResult?.kind === 'error' &&
        scenario.expectedResult.detailContains
          ? { detailContains: scenario.expectedResult.detailContains }
          : {}),
      },
    };
    // #843: required query parameters. Resolved for every step (a
    // prerequisite needs its required params as much as the endpoint does);
    // the emitter appends `queryParams` to the URL and refuses to emit a
    // step with `missingQueryParams`.
    const { queryParams, missing, ignored } = resolveRequiredQueryParams(
      opRef.operationId,
      graph.operations[opRef.operationId]?.requiredQueryParameters,
      loadRequestDefaults().queryParameters?.[opRef.operationId],
    );
    warnIgnoredQueryParams(opRef.operationId, ignored);
    if (queryParams.length) step.queryParams = queryParams;
    if (missing.length) step.missingQueryParams = missing;
    // #304: stamp 409-declaration so the emitter can flag client-minted
    // identifier bindings consumed by this step as `{ unique: true }`,
    // ensuring cross-run identifiers diverge and the second run against
    // the same cluster doesn't 409 on the first run's IDs.
    const declared = graph.operations[opRef.operationId]?.responseLeafPaths;
    if (declared && '409' in declared) {
      step.declares409 = true;
    }
    // The legacy `response.*` valueBindings-driven extract block was
    // retired in #251 — the ABox no longer carries `response.*` entries
    // because the planner now auto-derives the equivalent extracts from
    // `graph.operations[opId].responseSemanticTypes` (populated from
    // `x-semantic-type` on response field schemas). See the producer-
    // step block further down. (The authoritative-producer signal
    // sourced from `x-semantic-provider: [...]` lives on
    // `responseSemanticLeaves[].provider`, not on
    // `responseSemanticTypes` entries; the auto-derive intentionally
    // emits an extract for every annotated leaf, not just
    // provider:true ones, because some scenarios consume non-provider
    // identifier echoes for downstream filters.)
    // Canonical request body synthesis for POST/PUT/PATCH using requestByMediaType
    if (['POST', 'PUT', 'PATCH'].includes(opRef.method)) {
      // #309 Phase A — intentional discovery body wrapping. When the
      // planner stamped a `discoveryIntent` on this opRef (it's the
      // inserted runtimeEmission discovery step, e.g. searchUserTasks
      // for UserTaskKey), emit ONLY the structurally-correct filter
      // wrapper `{ filter: { [filterBy]: '${fromBinding}' } }` and
      // skip the generic semantics synthesis pass. The intent guarantees
      // the upstream producer's binding name (`fromBinding`) was already
      // bound by an earlier step's extract; this step must therefore
      // query for *that exact* runtime-emitted entity, not throw a flat
      // bag of placeholder filters at the server.
      if (opRef.discoveryIntent) {
        const intent = opRef.discoveryIntent;
        step.bodyTemplate = {
          filter: { [intent.filterBy]: `\${${intent.fromBinding}}` },
        };
        step.bodyKind = 'json';
        step.discoveryIntent = intent;
      } else {
        const plan = buildRequestBodyFromCanonical(
          opRef.operationId,
          scenario,
          graph,
          canonical,
          requestGroupsIndex,
          isFinal,
        );
        if (plan?.kind === 'json') {
          step.bodyTemplate = plan.template;
          step.bodyKind = 'json';
        } else if (plan?.kind === 'multipart') {
          step.multipartTemplate = plan.template;
          step.bodyKind = 'multipart';
          step.expectedDeploymentSlices = plan.expectedSlices;
        }
      }
    }
    if (isFinal && resp?.fields?.length) {
      // Basic extraction: semantic-labeled fields
      const extract: { fieldPath: string; bind: string; semantic?: string }[] = [];
      for (const f of resp.fields) {
        if (f.semantic) {
          const bind = `${camelCase(f.semantic)}Var`;
          extract.push({ fieldPath: f.name, bind, semantic: f.semantic });
        }
      }
      if (extract.length) step.extract = (step.extract || []).concat(extract);
    }
    // Producer-step auto-derive: emit semantic-labeled extracts from
    // the dependency graph's `responseSemanticTypes` (populated from
    // `x-semantic-type` on response field schemas, including nested
    // paths like `metadata.processInstanceKey` — unlike
    // `extractSchemas.flattenTopLevelFields`, which only sees
    // top-level). Without this, a grafted prerequisite chain could
    // exist but never populate the URL var, leaving `${...Var}`
    // literally in the emitted URL.
    //
    // Pre-#251 the equivalent extracts on FINAL steps were also seeded
    // by the now-retired ABox `response.*` valueBindings (see the
    // comment higher up in this function). Final-step behaviour is
    // preserved by `resp.fields` (top-level leaves) above; nested
    // leaves on a final step were extracted into ctx vars that no
    // later step consumes, so dropping them is behaviour-preserving
    // for runtime semantics. The L3 invariant in
    // configs/camunda-oca/regression-invariants.test.ts pins the
    // specific (op, fieldPath, bind) triples that downstream URL and
    // body templates rely on (each of which appears as a non-final
    // prereq in some scenario, where this block emits it).
    if (!isFinal) {
      const stepNode = graph.operations[opRef.operationId];
      const stepSuccess = successStatusByOp[opRef.operationId];
      const responseEntries = stepNode?.responseSemanticTypes?.[String(stepSuccess)] ?? [];
      if (responseEntries.length) {
        const extract: { fieldPath: string; bind: string; semantic?: string }[] = [];
        const existingBinds = new Set((step.extract ?? []).map((e) => e.bind));
        for (const entry of responseEntries) {
          const bind = `${camelCase(entry.semanticType)}Var`;
          if (existingBinds.has(bind)) continue;
          // Never extract over a clientMintedAttribute binding the
          // planner already pinned to a concrete value. The planner IS
          // the authoritative source for that classification, and a
          // producer step's echo of the same field is `nullable: true`
          // whenever the producer did not itself set it. `extractInto`
          // guards only `undefined`, so an echoed `null` would clobber
          // the minted value and the consuming step would send `null`
          // for a field the planner had already satisfied.
          //
          // Concrete case: `createProcessInstance` echoes a nullable
          // `businessId` (null when creation set none) and
          // `assignProcessInstanceBusinessId` REQUIRES `businessId` —
          // extracting the echo turned a valid mint into a 400.
          //
          // Deliberately scoped to `clientMintedAttribute`, NOT to every
          // literal binding: producer-bound synthetic fallbacks (e.g. a
          // variant's `processDefinitionKey_<suffix>` placeholder) are
          // literals that the real producer extract is SUPPOSED to
          // overwrite. Suppressing those would strand a fake key.
          const pinned = scenario.bindings?.[bind];
          if (
            pinned !== undefined &&
            pinned !== PENDING_BINDING &&
            classifySemantic(entry.semanticType, graph) === 'clientMintedAttribute'
          ) {
            continue;
          }
          // semantic-graph-extractor emits array item paths with `[]`
          // markers (schema-analyzer.ts: `${fieldPath}[]`). The Playwright
          // emitter's accessor builder expects numeric indices, so
          // normalise to first-element access.
          const fieldPath = entry.fieldPath.replace(/\[\]/g, '[0]');
          extract.push({
            fieldPath,
            bind,
            semantic: entry.semanticType,
          });
          existingBinds.add(bind);
        }
        if (extract.length) step.extract = (step.extract || []).concat(extract);
      }
    }
    step.bodyTemplate = applyStepBody(step.bodyTemplate, scenario.stepBodies, steps.length);
    step.extract = applyStepExtractAs(step.extract, scenario.stepExtractAs, steps.length);
    steps.push(step);
    // If this is the final step and scenario has duplicateTest, append a duplicate invocation
    const optional = scenario.optionalFields;
    if (optional && steps.length - 1 === optional.targetIndex && isPlainRecord(step.bodyTemplate)) {
      step.bodyTemplate = { ...step.bodyTemplate, ...optional.body };
      step.echoChecks = optional.echo;
    }
    if (optional?.readBackEcho) {
      if (isFinal) step.validateResponse = true;
      else if (steps.length - 1 === scenario.operations.length - 1)
        step.echoChecks = optional.readBackEcho;
    }
    if (isFinal && scenario.searchPaging && isPlainRecord(step.bodyTemplate)) {
      step.bodyTemplate = { ...step.bodyTemplate, ...scenario.searchPaging.body };
      step.searchChecks = scenario.searchPaging.checks;
    }
    if (isFinal && scenario.duplicateTest) {
      const changeBody = scenario.duplicateTest.changeBody;
      if (changeBody && isPlainRecord(step.bodyTemplate)) {
        step.bodyTemplate = { ...step.bodyTemplate, ...changeBody };
      }
      const dup: RequestStep = {
        ...step,
        expect: {
          status:
            scenario.duplicateTest.secondStatus ||
            (scenario.duplicateTest.mode === 'conflict' ? 409 : 200),
        },
      };
      // Mark duplicate step for emitter logic
      dup.notes = `${dup.notes ? `${dup.notes}; ` : ''}duplicate-invocation`;
      steps.push(dup);
    }
  }
  // Issue #105 (Phase 3): for variant scenarios, deep-merge the populated
  // sub-shape into the FINAL step's bodyTemplate. The planner stamps
  // `populatesSubShape` on each variant scenario; the emitter expects the
  // `${semanticVar}` placeholders to already be present in the body so it
  // can substitute them via its standard `"${var}"` → `ctx["var"]` rewrite.
  // Producer extracts for each leaf semantic are populated by the
  // non-final-step block above (responseSemanticTypes), so the placeholders
  // resolve at runtime to values pulled from the prerequisite chain.
  mergePopulatesSubShapeIntoFinalBody(scenario, steps);
  // Issue #61: alias producer extracts under placeholder-derived var names.
  // The Playwright emitter substitutes `{placeholder}` with
  // `ctx.<camelCase(placeholder)>Var`, but producer steps bind under
  // `<camelCase(semanticType)>Var`. When the OpenAPI path-param's name
  // differs from its `x-semantic-type` (e.g. `{adHocSubProcessInstanceKey}`
  // with semantic type `ElementInstanceKey`), the names never meet and the
  // literal `${...}` leaks into the URL at runtime. For each path
  // placeholder on the final step whose semantic type was already extracted
  // by an earlier step under a differently-named bind, push an additional
  // alias extract on that producer step bound to the placeholder-derived
  // name. Keeps the emitter dumb and the alias visible in scenario JSON.
  aliasProducerExtractsToPlaceholders(scenario, steps, graph);
  // #159 PR B: for each consumer step whose requires names an eventual
  // state, find the most recent earlier producer step in the chain and
  // annotate it with `eventualWaitsAfter` so the emitter inserts an
  // `awaitEventually(witness)` block between producer and consumer.
  annotateEventualWaits(steps, graph);
  return steps;
}

/**
 * Walk a built request plan and stamp `eventualWaitsAfter` on every
 * producer step whose response advances an `eventual: true` state that a
 * later step requires. The annotation is self-contained — it carries the
 * witness's method + pathTemplate resolved against the graph here — so
 * the emitter does not need to re-consult `graph.operations` at
 * emission time (#159).
 *
 * Invariants:
 *   - The wait is attached to the producer step (earliest event-shape
 *     anchor), not the consumer, so emitter order is producer-block →
 *     wait-block → consumer-block without lookahead.
 *   - Duplicates are deduped per (producer step, state) — multiple
 *     downstream consumers that require the same eventual state collapse
 *     to a single wait.
 *   - Misconfigurations (eventual with no witness, unknown witness opId,
 *     non-GET witness method) are caught at load time:
 *     `validateDomainSemantics` rejects the eventual-without-witness
 *     shape, and `validateRuntimeStateWitnessGraphRefs` (called from
 *     `loadGraph`) rejects unknown opIds and non-GET methods. The
 *     defensive `continue` branches below are belt-and-braces for tests
 *     that build partial graphs without going through the loader.
 */
function annotateEventualWaits(steps: RequestStep[], graph: OperationGraph): void {
  const states = graph.domain?.runtimeStates;
  const opReqs = graph.domain?.operationRequirements;
  if (!states || !opReqs) return;
  for (let i = 0; i < steps.length; i++) {
    const consumerOp = steps[i].operationId;
    const requires = opReqs[consumerOp]?.requires ?? [];
    for (const stateName of requires) {
      const state = states[stateName];
      if (!state?.eventual || !state.witness) continue;
      const producers = new Set(state.producedBy ?? []);
      let producerIdx = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (producers.has(steps[j].operationId)) {
          producerIdx = j;
          break;
        }
      }
      if (producerIdx < 0) continue; // no producer earlier in the chain
      const witnessOp = graph.operations[state.witness.operationId];
      if (!witnessOp) continue; // unknown witness — validator should have caught
      const producerStep = steps[producerIdx];
      producerStep.eventualWaitsAfter ||= [];
      if (producerStep.eventualWaitsAfter.some((w) => w.state === stateName)) continue;
      // The witness GET needs its required query params like any step (#843).
      const witnessQuery = resolveRequiredQueryParams(
        state.witness.operationId,
        witnessOp.requiredQueryParameters,
        loadRequestDefaults().queryParameters?.[state.witness.operationId],
      );
      warnIgnoredQueryParams(state.witness.operationId, witnessQuery.ignored);
      producerStep.eventualWaitsAfter.push({
        state: stateName,
        witness: {
          operationId: state.witness.operationId,
          method: witnessOp.method,
          pathTemplate: witnessOp.path,
          predicate: {
            path: state.witness.predicate.path,
            equals: state.witness.predicate.equals,
          },
          waitUpToMs: state.witness.waitUpToMs,
          pollIntervalMs: state.witness.pollIntervalMs,
          ...(witnessQuery.queryParams.length ? { queryParams: witnessQuery.queryParams } : {}),
          ...(witnessQuery.missing.length ? { missingQueryParams: witnessQuery.missing } : {}),
        },
      });
    }
  }
}

function mergePopulatesSubShapeIntoFinalBody(
  scenario: EndpointScenario,
  steps: RequestStep[],
): void {
  const sub = scenario.populatesSubShape;
  if (!sub?.leafPaths?.length) return;
  if (!steps.length) return;
  const finalStep = steps[steps.length - 1];
  if (finalStep.bodyKind !== 'json') return;
  const body: Record<string, unknown> = isPlainRecord(finalStep.bodyTemplate)
    ? { ...finalStep.bodyTemplate }
    : {};
  const leafSemantics = sub.leafSemantics ?? [];
  for (let i = 0; i < sub.leafPaths.length; i++) {
    const leafPath = sub.leafPaths[i];
    const semantic = leafSemantics[i];
    if (!semantic) continue;
    const bind = `${camelCase(semantic)}Var`;
    setLeafPlaceholder(body, leafPath, `\${${bind}}`);
    scenario.bindings ||= {};
    if (!scenario.bindings[bind]) scenario.bindings[bind] = PENDING_BINDING;
  }
  finalStep.bodyTemplate = body;
}

/**
 * Walks `path` (e.g. `startInstructions[].elementId`, or
 * `filter.processInstanceKey`) and inserts `value` at the leaf, creating
 * intermediate objects/arrays as needed. `[]` segments coerce the parent
 * to a single-element array.
 */
function setLeafPlaceholder(root: Record<string, unknown>, path: string, value: string): void {
  // Tokenise: each segment is either `name` or `name[]`.
  const segments = path.split('.');
  // `cursor` is the current container being mutated in place; for array
  // segments, we ensure `cursor[key]` is an array and then descend into
  // element [0].
  let cursor: unknown = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isArray = seg.endsWith('[]');
    const key = isArray ? seg.slice(0, -2) : seg;
    const isLast = i === segments.length - 1;
    if (!isPlainRecord(cursor)) return; // defensive: malformed input
    if (isArray) {
      // Ensure cursor[key] is an array with at least one element object.
      const existing = cursor[key];
      let arr: unknown[];
      if (Array.isArray(existing)) {
        arr = existing;
      } else {
        arr = [];
        cursor[key] = arr;
      }
      if (arr.length === 0 || !isPlainRecord(arr[0])) {
        arr[0] = {};
      }
      if (isLast) {
        // Leaf is itself an array root with no further segment; treat as
        // scalar slot at index 0. (The planner currently only emits
        // sub-shapes whose leaf is a deeper field, so this branch is a
        // safety net for future leaf-as-root variants.)
        arr[0] = value;
        return;
      }
      cursor = arr[0];
      continue;
    }
    if (isLast) {
      cursor[key] = value;
      return;
    }
    const next = cursor[key];
    if (isPlainRecord(next)) {
      cursor = next;
    } else {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    }
  }
}

export function aliasProducerExtractsToPlaceholders(
  scenario: EndpointScenario,
  steps: RequestStep[],
  graph: OperationGraph,
): void {
  // The last step consumes the chain; so does the logical target of an optional-fields variant
  // when a read-back follows it.
  const targetIndex = scenario.finalStepIndex ?? scenario.optionalFields?.targetIndex;
  const consumers = new Set([steps.length - 1]);
  if (targetIndex !== undefined && targetIndex < steps.length) consumers.add(targetIndex);
  for (const consumer of [...consumers].sort((a, b) => a - b)) {
    aliasForConsumer(scenario, steps, graph, consumer);
  }
}

function aliasForConsumer(
  scenario: EndpointScenario,
  steps: RequestStep[],
  graph: OperationGraph,
  consumerIndex: number,
): void {
  if (consumerIndex < 1) return;
  const finalStep = steps[consumerIndex];
  const placeholders = [...finalStep.pathTemplate.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  if (placeholders.length === 0) return;
  const finalNode = graph.operations[finalStep.operationId];
  const pathParams = finalNode?.pathParameters ?? [];
  for (const ph of placeholders) {
    const param = pathParams.find((p) => p.name === ph);
    const semanticType = param?.semanticType;
    if (!semanticType) continue;
    const placeholderVar = `${camelCase(ph)}Var`;
    const semanticVar = `${camelCase(semanticType)}Var`;
    if (placeholderVar === semanticVar) continue;
    // Walk earlier steps to find an extract bound under the semanticType-
    // derived var. Prefer the most recent such extract so the alias points
    // at the freshest production in the chain.
    for (let i = consumerIndex - 1; i >= 0; i--) {
      const earlier = steps[i];
      const sourceExtract = (earlier.extract ?? []).find((e) => e.bind === semanticVar);
      if (!sourceExtract) continue;
      const existingBinds = new Set((earlier.extract ?? []).map((e) => e.bind));
      if (existingBinds.has(placeholderVar)) break;
      earlier.extract = (earlier.extract ?? []).concat({
        fieldPath: sourceExtract.fieldPath,
        bind: placeholderVar,
        semantic: sourceExtract.semantic,
        note: 'placeholderAlias',
      });
      scenario.bindings ||= {};
      if (!scenario.bindings[placeholderVar]) scenario.bindings[placeholderVar] = PENDING_BINDING;
      break;
    }
  }
}

function determineExpectedStatus(
  scenario: EndpointScenario,
  resp: ResponseShapeSummary | undefined,
  isFinal: boolean,
  opSuccessStatus: number | undefined,
): number {
  if (
    isFinal &&
    scenario.expectedResult &&
    scenario.expectedResult.kind === 'error' &&
    scenario.expectedResult.code
  ) {
    const n = Number(scenario.expectedResult.code);
    if (!Number.isNaN(n)) return n;
  }
  // Prefer the operation's own declared success status for every step
  // (covers 204 endpoints, and prerequisite steps whose status differs
  // from the final step). Only the final step falls back to the
  // endpoint response shape's `successStatus`; non-final steps fall
  // back directly to 200 because `resp` describes the final endpoint,
  // not the prerequisite.
  return opSuccessStatus ?? (isFinal ? (resp?.successStatus ?? 200) : 200);
}

function _synthesizeBodyTemplate(scenario: EndpointScenario, opRef: OperationRef) {
  // Heuristic: for search endpoints, include binding-derived fields
  const bindings = scenario.bindings || {};
  if (!bindings || Object.keys(bindings).length === 0) return undefined;
  const result: Record<string, string> = {};
  const isSearch = /\/search$/.test(opRef.path) || /search/i.test(opRef.operationId);
  // Map binding var names like processDefinitionKeyVar -> processDefinitionKey
  for (const [k, _v] of Object.entries(bindings)) {
    if (!k.endsWith('Var')) continue;
    const base = k.slice(0, -3); // remove 'Var'
    // Only include if variant actually uses this optional semantic OR it's required semantic for endpoint
    const used = scenario.filtersUsed?.includes(capitalizeFirst(base.replace(/Var$/, ''))) || false;
    if (isSearch && used) {
      result[base] = `\${${k}}`; // placeholder replaced later in emitter
    }
  }
  return result;
}

function capitalizeFirst(s: string) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function camelCase(name: string) {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

export type CanonicalShape = {
  requestByMediaType?: Record<
    string,
    {
      path: string;
      type: string;
      required: boolean;
      enum?: unknown[];
      itemEnum?: unknown[];
      format?: string;
    }[]
  >;
};

type RequestBodyPlan =
  | { kind: 'json'; template: Record<string, unknown> }
  | {
      kind: 'multipart';
      template: {
        fields: Record<string, string>;
        files: Record<string, string>;
      };
      expectedSlices: string[];
    };

/**
 * Synthesize a single placeholder element for a required `type: array`
 * request-body field whose item shape is described by canonical nodes.
 *
 * Background (#326): the body builder previously emitted `[]` for any
 * required array property without a binding/provider/default. Servers
 * reject that — `required` here is at the property level, but `[]`
 * carries no items, so validation messages like "No elements provided"
 * surface at runtime. The class-scoped fix is to ensure such fields
 * always emit at least one element whose shape honours the item
 * schema's own `required` set, recursively across nested objects and
 * arrays.
 *
 * Canonical-node layout reminder (see `walkSchema` in
 * canonicalSchemas.ts):
 *   - object property `foo`     → node path `foo`     (type matches schema)
 *   - nested object `foo.bar`   → node path `foo.bar` (type 'object')
 *   - array property `xs`       → node path `xs[]`    (type 'array')
 *   - array item object's prop  → node path `xs[].k`  (type per schema)
 *   - nested array under item   → node path `xs[].ys[]` (type 'array')
 *
 * The helper walks "direct children" of a given prefix (no further `.`
 * in the tail), and:
 *   - if the child tail ends with `[]` (a nested array property) it
 *     recurses to build a one-element array;
 *   - if the child is type `object` it recurses into the nested
 *     object's required properties (avoids emitting `{}` for objects
 *     that themselves declare required content);
 *   - otherwise it seeds a string `'placeholder'`.
 *
 * Item-schema enums are sourced from the bundled spec (#338): top-level
 * array nodes carry an `itemEnum` field captured during canonical-shape
 * walking, and `buildRequestBodyFromCanonical` short-circuits to
 * `[itemEnum[0]]` before delegating to this helper. Scalar leaves are
 * enum-aware via `scalarSeedLiteral` (it returns `node.enum[0]` when the
 * leaf declares an enum). Deeper nested arrays of enum primitives remain
 * enum-unaware — `synthesizeArrayElement` still seeds a `'placeholder'`
 * element for them, tracked separately.
 */
export type CanonicalNode = {
  path: string;
  type: string;
  required: boolean;
  enum?: unknown[];
  itemEnum?: unknown[];
  format?: string;
};

/**
 * Map OpenAPI `format` keywords to format-valid seed literals (#397).
 * Returns `undefined` for formats that don't need a special literal (they
 * can safely fall through to the generic `${varName}` seed).
 *
 * Note on `email`: this returns a literal, but the top-level request-body
 * branches deliberately do NOT call it for email — they route email through
 * runtime seeding (the `seed-rules.json` rule) so addresses vary per call and
 * `{ unique: true }` bindings still apply. The email literal here is used only
 * by `synthesizeObjectFromPrefix`, where there is no binding context.
 */
function formatSeedLiteral(format: string): string | undefined {
  switch (format) {
    case 'email':
      return 'seed@example.com';
    case 'uuid':
      return '00000000-0000-4000-8000-000000000001';
    case 'date-time':
      return '2024-01-01T00:00:00.000Z';
    case 'date':
      return '2024-01-01';
    case 'uri':
    case 'url':
      return 'https://example.com';
    default:
      return undefined;
  }
}

/**
 * Type-aware scalar seed for nested-object leaves. Nested-object synthesis has
 * no `scenario.bindings` context, so it must emit a concrete literal rather
 * than a `${var}` seed. That literal MUST match the field's declared JSON type
 * or the server rejects the whole body: a `boolean` field seeded with the
 * string `'placeholder'` produced `400 "Request body is not readable"` for
 * `createCluster`'s `license.validLicense` (Gap B). Resolution order:
 *   1. first declared `enum` member — an enum is a closed value set, so any
 *      non-member is rejected even when it is format-valid or type-correct:
 *      `createAgentInstance`'s `history[].role` seeded with `'placeholder'`
 *      produced `400 Unexpected value 'placeholder' for enum field 'role'`;
 *   2. format-valid literal (#397) — e.g. a `uuid`/`date-time` string;
 *   3. type-correct literal — `boolean` → `true`, `integer`/`number` → `1`;
 *   4. generic `'placeholder'` string fallback for plain strings / unknown.
 */
function scalarSeedLiteral(node: CanonicalNode): unknown {
  // Step 1 must precede the format check: a format-valid literal that is not an
  // enum member is still rejected, whereas enum members are authored to be valid.
  if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum[0];
  if (node.format) {
    const lit = formatSeedLiteral(node.format);
    if (lit !== undefined) return lit;
  }
  switch (node.type) {
    case 'boolean':
      return true;
    case 'integer':
    case 'number':
      return 1;
    case 'null':
      return null;
    default:
      return 'placeholder';
  }
}

export function synthesizeObjectFromPrefix(
  prefix: string,
  nodes: CanonicalNode[],
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const n of nodes) {
    if (!n.path.startsWith(prefix)) continue;
    const tail = n.path.slice(prefix.length);
    if (tail.length === 0) continue;
    // Direct children only: tail is either `<key>` or `<key>[]` (no
    // intermediate `.`). Deeper descendants are handled by recursion.
    const isArrayChild = tail.endsWith('[]');
    const inner = isArrayChild ? tail.slice(0, -2) : tail;
    if (inner.length === 0 || inner.includes('.') || inner.includes('[]')) continue;
    if (!n.required) continue;
    if (Object.hasOwn(obj, inner)) continue;
    if (isArrayChild) {
      obj[inner] = [synthesizeArrayElement(`${prefix}${inner}`, nodes)];
    } else if (n.type === 'object') {
      obj[inner] = synthesizeObjectFromPrefix(`${prefix}${inner}.`, nodes);
    } else if (n.type === 'array') {
      // Defensive: walkSchema records arrays with a `[]` suffix on
      // path, but if a future change ever records type:'array' on a
      // bare-key node, treat it the same way to keep the synth
      // schema-honest.
      obj[inner] = [synthesizeArrayElement(`${prefix}${inner}`, nodes)];
    } else {
      // Type-aware scalar seed (#397 for format, Gap B for boolean/number).
      // Nested-object synthesis has no scenario.bindings context here, so it
      // cannot route through runtime seeding — email therefore gets the fixed
      // `seed@example.com` literal rather than the per-call `${emailVar}` seed.
      // A nested required-and-unique email field could collide; no such field
      // exists in the current specs, and the fixed literal is still strictly
      // better than the old invalid 'placeholder'. `scalarSeedLiteral` also
      // honours the declared type so a boolean/integer field is not seeded
      // with a type-invalid string.
      obj[inner] = scalarSeedLiteral(n);
    }
  }
  return obj;
}

function synthesizeArrayElement(basePath: string, nodes: CanonicalNode[]): unknown {
  const prefix = `${basePath}[].`;
  const hasItemProperties = nodes.some((n) => n.path.startsWith(prefix));
  if (!hasItemProperties) {
    // Array of primitives/enums; the canonical node walker doesn't
    // record sub-paths for primitive item types beyond the array node
    // itself. A bare string placeholder is the safest seed.
    return 'placeholder';
  }
  return synthesizeObjectFromPrefix(prefix, nodes);
}

export function buildRequestBodyFromCanonical(
  opId: string,
  scenario: EndpointScenario,
  graph: OperationGraph,
  canonical: Record<string, CanonicalShape>,
  requestGroupsIndex: Record<string, RequestOneOfGroupSummary[]>,
  isEndpoint: boolean,
): RequestBodyPlan | undefined {
  const shape = canonical[opId];
  if (!shape?.requestByMediaType) return undefined;
  // Prefer multipart when available (e.g., createDeployment), else application/json
  const ctOrder = ['multipart/form-data', 'application/json'];
  let chosenCt: string | undefined;
  for (const ct of ctOrder)
    if (shape.requestByMediaType[ct]) {
      chosenCt = ct;
      break;
    }
  if (!chosenCt) return undefined;
  const nodes = shape.requestByMediaType[chosenCt] ?? [];
  // Build quick lookup of expected (declared) JSON field types by leaf name (top-level) for type-aware wrong-type mutation
  const declaredTypeByLeaf: Record<string, string> = {};
  try {
    for (const n of nodes) {
      // Top-level array fields are recorded by walkSchema as 'field[]' (with type: 'array').
      // Normalize those to bare name so declaredTypeByLeaf['field'] === 'array'.
      // Guard: stripped path must have no '.' (confirming it's truly top-level, not 'parent.items[]').
      const strippedPath = n.path.endsWith('[]') ? n.path.slice(0, -2) : n.path;
      const isTopLevelArray =
        n.path.endsWith('[]') && !strippedPath.includes('[]') && !strippedPath.includes('.');
      const normalizedPath = isTopLevelArray ? strippedPath : n.path;
      if (!normalizedPath.includes('[]')) {
        const leaf = normalizedPath.split('.').pop() ?? '';
        if (leaf && !declaredTypeByLeaf[leaf]) declaredTypeByLeaf[leaf] = n.type;
      }
    }
  } catch {}
  // Include top-level array required nodes (path ends with '[]', no '[]' or '.' in the base path)
  // so that required array fields like 'moveInstructions' are not silently dropped.
  const requiredFields = nodes.filter((n) => {
    if (!n.required) return false;
    if (!n.path.includes('[]')) return true;
    const strippedPath = n.path.slice(0, -2);
    return n.path.endsWith('[]') && !strippedPath.includes('[]') && !strippedPath.includes('.');
  });
  // Bindings map from domain valueBindings (request.* -> parameter name).
  // Two RHS grammars are supported:
  //   1. `state.parameter`        — legacy form; parameter name is the leaf of the RHS.
  //   2. `semantic:<SemanticType>` — witness form (#70); parameter name is the leaf
  //      of the LHS field-path, since the typed-dataflow lens replaces the
  //      state.parameter pair.
  const opDom = graph.domain?.operationRequirements?.[opId];
  const bindingMap: Record<string, string> = {};
  if (opDom?.valueBindings) {
    for (const [k, v] of Object.entries<string>(opDom.valueBindings)) {
      if (k.startsWith('request.')) {
        const raw = k.slice('request.'.length);
        const param = v.startsWith('semantic:')
          ? (raw.split('.').pop() ?? '')
          : (v.split('.').pop() ?? '');
        bindingMap[raw] = param;
      }
    }
  }
  // Auto-derive semantic-type bindings from requestBodySemantics for consumer fields whose
  // semantic type has a graph-level response producer. This avoids the need to manually
  // duplicate x-semantic-type information in ontology-derived valueBindings entries.
  // Filter paths are excluded — those are deferred to issue #168 (setter-chain reuse).
  const semanticFallback: Record<string, string> = {};
  for (const entry of graph.operations[opId]?.requestBodySemantics ?? []) {
    if (entry.fieldPath.startsWith('filter.') || entry.fieldPath.startsWith('filter[')) continue;
    if (bindingMap[entry.fieldPath]) continue;
    // Only auto-derive when the graph has a response-producer for this semantic type.
    // This excludes clientMintedAttribute semantics (Tag, BusinessId) which have no
    // graph-level response producer — those used to be populated by the dedicated
    // bindClientMintedAttribute helper in the feature suite, which was removed in
    // issue #247 because the optional-population scenarios now live exclusively in
    // the variant suite (`generateOptionalSubShapeVariants`).
    if (!graph.producersByType[entry.semantic]?.length) continue;
    semanticFallback[entry.fieldPath] = camelCase(entry.semantic);
  }

  // If JSON and oneOf groups exist, figure out which fields are allowed
  const requestGroups = requestGroupsIndex?.[opId] || [];
  // Load request defaults (operation-level overrides global)
  const defaults = getRequestDefaultsForOperation(opId);
  let allowedFields: Set<string> | undefined;
  let chosenVariantRequired: string[] | undefined;
  let chosenVariant: RequestOneOfVariant | undefined;
  if (chosenCt === 'application/json' && requestGroups.length) {
    // Determine selected variant for endpoint scenarios
    const selected = isEndpoint ? scenario.requestVariants?.[0] : undefined;
    const groupId = selected?.groupId || requestGroups[0]?.groupId;
    const group = requestGroups.find((g) => g.groupId === groupId) || requestGroups[0];
    // Choose a concrete variant: prefer one that contains a '*Key' field if possible
    const variants: RequestOneOfVariant[] = group?.variants || [];
    let chosen = selected ? variants.find((v) => v.variantName === selected.variant) : undefined;
    if (!chosen)
      chosen = variants.find((v) => v.required.some((f) => /Key$/.test(f))) || variants[0];
    // For non-endpoint dependent steps, prefer Key similarly
    if (!isEndpoint) {
      chosen = variants.find((v) => v.required.some((f) => /Key$/.test(f))) || chosen;
    }
    chosenVariant = chosen;
    chosenVariantRequired = [...(chosen?.required || [])];
    // Allow chosen required, plus chosen optional that are NOT required by any other variant
    const otherRequired = new Set<string>(
      variants.filter((v) => v !== chosen).flatMap((v) => v.required || []),
    );
    const safeOptional = (chosen?.optional || []).filter((n) => !otherRequired.has(n));
    const names: string[] = [...(chosen?.required || []), ...safeOptional];
    allowedFields = new Set(names);
  }
  // Build template
  if (chosenCt === 'application/json') {
    const template: Record<string, unknown> = {};
    if (requestGroups.length) {
      // oneOf-aware synthesis
      if (chosenVariantRequired?.length) {
        for (const name of chosenVariantRequired) {
          if (allowedFields && !allowedFields.has(name)) continue;
          // Special-case: map domain jobType -> request.type if not explicitly bound
          const mappedName =
            name === 'type' && !bindingMap[name] && bindingMap.jobType ? 'jobType' : name;
          const viaProvider = resolveProvider(opId, name, scenario);
          if (viaProvider !== undefined) {
            template[name] = viaProvider;
            continue;
          }
          const semanticParam = semanticFallback[mappedName];
          const varName = `${camelCase(bindingMap[mappedName] || semanticParam || name || 'value')}Var`;
          const hasBinding = !!(bindingMap[mappedName] || semanticParam);
          if (hasBinding) {
            scenario.bindings ||= {};
            if (!scenario.bindings[varName]) scenario.bindings[varName] = PENDING_BINDING;
            template[name] = `${'${'}${varName}}`;
          } else if (defaults && Object.hasOwn(defaults, name)) {
            template[name] = defaults[name];
          } else if (chosenVariant?.fieldEnums?.[name]?.length) {
            // #338 — schema declares an enum for this required field.
            // Emit the first enum literal instead of seeding a
            // `${var}` placeholder that the server rejects with 400.
            const values = chosenVariant.fieldEnums[name];
            template[name] = values[0];
          } else if ((declaredTypeByLeaf[name] ?? chosenVariant?.fieldTypes?.[name]) === 'object') {
            // Object-typed required field: recursively fill its OWN required
            // children rather than a bare {}, which drops required nested fields
            // and triggers a server 400 (see the non-oneOf branch below). Yields
            // {} unchanged when there are no required children.
            template[name] = synthesizeObjectFromPrefix(`${name}.`, nodes);
          } else if ((declaredTypeByLeaf[name] ?? chosenVariant?.fieldTypes?.[name]) === 'array') {
            // #326 — emit a synthesised one-element array honouring the
            // item schema's own required set rather than `[]`, which
            // servers reject ("No elements provided" etc.).
            // #338 — when the array's item schema declares an enum
            // (e.g. `permissionTypes: array of PermissionTypeEnum`),
            // emit `[enum[0]]` instead of the generic placeholder
            // element so the request validates server-side.
            const itemEnum = chosenVariant?.fieldItemEnums?.[name];
            if (itemEnum?.length) {
              template[name] = [itemEnum[0]];
            } else {
              template[name] = [synthesizeArrayElement(name, nodes)];
            }
          } else {
            // #397 — for format-constrained scalars, emit a format-valid literal
            // rather than a generic ${varName} seed that would fail server validation.
            // Canonical nodes don't descend oneOf variants, so fall back to the
            // variant's own fieldFormats when the canonical lookup returns nothing.
            // Exception: email uses runtime seeding (seed rule: seed-<salt>@example.com)
            // so values vary per call and unique-binding constraints can apply.
            const nodeFormat =
              nodes.find((n) => n.path === name)?.format ?? chosenVariant?.fieldFormats?.[name];
            const fmtLiteral =
              nodeFormat && nodeFormat !== 'email' ? formatSeedLiteral(nodeFormat) : undefined;
            if (fmtLiteral !== undefined) {
              template[name] = fmtLiteral;
            } else {
              scenario.bindings ||= {};
              if (!scenario.bindings[varName]) scenario.bindings[varName] = PENDING_BINDING;
              template[name] = `${'${'}${varName}}`;
            }
          }
        }
      }
    } else {
      // Non-oneOf: use canonical required flags
      for (const f of requiredFields) {
        // Array nodes are recorded as 'field[]'; strip the suffix for the template key.
        const leaf = f.path.replace(/\[\]$/, '').split('.').pop() ?? '';
        // A required NESTED field (path contains '.', e.g. `filter.workspaceKey`)
        // is filled by its required parent object via synthesizeObjectFromPrefix
        // (the `f.type === 'object'` branch below). Projecting its leaf here would
        // both HOIST it to the body root and leave the parent as an empty `{}` —
        // producing `{ filter: {}, workspaceKey: … }` and a server 400
        // ("filter.workspaceKey must not be null"). Skip it; the parent owns it.
        if (f.path.replace(/\[\]$/, '').includes('.')) continue;
        if (allowedFields && !allowedFields.has(leaf)) continue;
        const viaProvider = resolveProvider(opId, leaf, scenario);
        if (viaProvider !== undefined) {
          template[leaf] = viaProvider;
          continue;
        }
        // Special-case: support mapping jobType -> type
        const hasJobType = !!bindingMap.jobType;
        const normalizedPath = f.path.replace(/\[\]$/, '');
        const mapJobTypeToType = leaf === 'type' && !bindingMap[normalizedPath] && hasJobType;
        const semanticParam = semanticFallback[normalizedPath];
        const mappedParamName = mapJobTypeToType
          ? 'jobType'
          : bindingMap[normalizedPath] || semanticParam || leaf || 'value';
        const varName = `${camelCase(mappedParamName)}Var`;
        const hasBinding = mapJobTypeToType
          ? true
          : !!(bindingMap[normalizedPath] || semanticParam);
        if (hasBinding) {
          scenario.bindings ||= {};
          if (!scenario.bindings[varName]) scenario.bindings[varName] = PENDING_BINDING;
          template[leaf] = `${'${'}${varName}}`;
        } else if (defaults && Object.hasOwn(defaults, leaf)) {
          template[leaf] = requestDefaultValue(defaults[leaf]);
        } else if (f.enum?.length) {
          // #338 — schema declares an enum for this required scalar
          // field. Emit the first enum literal instead of seeding a
          // `${var}` placeholder that the server rejects with 400.
          template[leaf] = f.enum[0];
        } else if (f.type === 'object') {
          // Object-typed required field: recursively fill its OWN required
          // children (synthesizeObjectFromPrefix) rather than emitting a bare
          // {}. A bare {} silently drops required NESTED fields — e.g. a search
          // body's required `filter.workspaceKey` — which the server then
          // rejects with 400 ("filter.workspaceKey must not be null"). When the
          // object has no required children, this still yields {} (unchanged).
          template[leaf] = synthesizeObjectFromPrefix(`${normalizedPath}.`, nodes);
        } else if (f.type === 'array') {
          // #326 — see synthesizeArrayElement docblock. `f.path` is
          // recorded as `<field>[]` for top-level arrays; strip the
          // suffix so the helper's prefix match (`<base>[].<key>`)
          // lines up with the canonical sub-nodes.
          // #338 — when the array's item schema declares an enum
          // (captured on the canonical node as `itemEnum`), emit
          // `[itemEnum[0]]` instead of synthesising a placeholder
          // element. Servers reject `["placeholder"]` with 400.
          if (f.itemEnum?.length) {
            template[leaf] = [f.itemEnum[0]];
          } else {
            const basePath = f.path.replace(/\[\]$/, '');
            template[leaf] = [synthesizeArrayElement(basePath, nodes)];
          }
        } else {
          // #397 — for format-constrained scalars, embed a format-valid literal
          // so the body passes server-side format validation.
          // Exception: email uses runtime seeding (seed rule: seed-<salt>@example.com)
          // so values vary per call and unique-binding constraints can apply.
          const fmtLiteral =
            f.format && f.format !== 'email' ? formatSeedLiteral(f.format) : undefined;
          if (fmtLiteral !== undefined) {
            template[leaf] = fmtLiteral;
          } else {
            scenario.bindings ||= {};
            if (!scenario.bindings[varName]) scenario.bindings[varName] = PENDING_BINDING;
            template[leaf] = `${'${'}${varName}}`;
          }
        }
      }
      // For search-like empty-negative scenarios, allow provider-injected optional filters to drive an empty result
      const isSearchLikeOp = isJobActivatorOp(graph.domain, opId) || /search/i.test(opId);
      const isEmptyNeg = scenario?.expectedResult && scenario.expectedResult.kind === 'empty';
      if (isSearchLikeOp && isEmptyNeg) {
        for (const f of nodes.filter((n) => !n.required && !n.path.includes('[]'))) {
          const leaf = f.path.split('.').pop() ?? '';
          if (allowedFields && !allowedFields.has(leaf)) continue;
          if (template[leaf] !== undefined) continue;
          const viaProvider = resolveProvider(opId, leaf, scenario);
          if (viaProvider !== undefined) {
            template[leaf] = viaProvider;
          }
        }
      }
    }
    // Fill a few optional fields if present and we have bindings.
    //
    // Restricted to top-level fields (no '.' in path): otherwise the
    // leaf-projection (`path.split('.').pop()`) silently lifts deeply
    // nested optional properties (e.g. `filter.name` in a SearchQueryRequest
    // whose top is `{additionalProperties: false, properties: {sort, filter,
    // page}}`) into the top-level body when a binding happens to share
    // the leaf name (e.g. `nameVar`). The server then rejects the request
    // with 400 "Request property [name] cannot be parsed". This is the
    // same defect class as #174 sub-class 1.
    // #416 — a sub-shape variant exercises its leaf ONLY on the endpoint
    // under test (injected by mergePopulatesSubShapeIntoFinalBody). A
    // prerequisite step must NOT opportunistically fill an optional field of
    // the same leaf from the variant's binding: the binding is __PENDING__
    // (or resolved only by a later producer step), so the prereq would send a
    // not-yet-created key. e.g. updateFile's folderKey variant chains
    // createFile → createFolder → updateFile; without this guard createFile
    // sends the seeded folderKey before createFolder runs → 403.
    const variantLeafNames =
      !isEndpoint && scenario.populatesSubShape
        ? new Set(
            (scenario.populatesSubShape.leafPaths ?? []).map(
              (p) => p.replace(/\[\]$/, '').split('.').pop() ?? '',
            ),
          )
        : undefined;
    // #247 — a top-level field whose ONLY semantic-type annotations are OPTIONAL
    // is owned by the variant suite (`generateOptionalSubShapeVariants`, injected
    // into the final body by `mergePopulatesSubShapeIntoFinalBody` AFTER this
    // pass). The fill binding below is derived from the field's own leaf name
    // (`tenantId` → `tenantIdVar`), so populating it here merely because some
    // OTHER step in the chain minted a same-named binding couples an operation's
    // body shape to unrelated prerequisites: once the ABox gave correlateMessage a
    // chain, createDeployment's multipart `globalContextSeeds` binding leaked
    // `tenantId` into correlateMessage's feature-BASE body. Mirrors the
    // clientMintedAttribute exclusion in `semanticFallback` above, which drops the
    // same class of optional population for the same reason.
    const optionalOnlySemanticTopLevel = new Set<string>();
    {
      const anyRequiredByField = new Map<string, boolean>();
      for (const entry of graph.operations[opId]?.requestBodySemantics ?? []) {
        const fieldPath = entry.fieldPath.replace(/\[\]$/, '');
        // Nested paths are already out of this loop's scope; `$`-prefixed
        // segments are filter operator pseudo-fields, not real body leaves.
        if (fieldPath.includes('.') || fieldPath.startsWith('$')) continue;
        anyRequiredByField.set(
          fieldPath,
          (anyRequiredByField.get(fieldPath) ?? false) || entry.required,
        );
      }
      for (const [fieldPath, anyRequired] of anyRequiredByField) {
        if (!anyRequired) optionalOnlySemanticTopLevel.add(fieldPath);
      }
    }
    for (const f of nodes.filter(
      (n) => !n.required && !n.path.includes('[]') && !n.path.includes('.'),
    )) {
      const leaf = f.path.split('.').pop() ?? '';
      if (allowedFields && !allowedFields.has(leaf)) continue;
      if (variantLeafNames?.has(leaf)) continue;
      const varBase = `${camelCase(bindingMap[f.path] || leaf || 'value')}Var`;
      if (!template[leaf]) {
        // An explicit ABox `request.<field>` valueBinding is operator intent, not
        // a name collision, so it keeps its fill (and is re-applied by the
        // "ensure all domain request.* bindings are present" pass below).
        // `defaults` stays reachable either way — request-defaults.json is
        // explicit per-config configuration.
        const suppressBindingFill = !bindingMap[f.path] && optionalOnlySemanticTopLevel.has(leaf);
        if (!suppressBindingFill && scenario.bindings?.[varBase]) {
          template[leaf] = `${'${'}${varBase}}`;
        } else if (defaults && Object.hasOwn(defaults, leaf)) {
          template[leaf] = requestDefaultValue(defaults[leaf]);
        }
      }
    }
    // An optional top-level ARRAY field (recorded as `field[]`) has no scalar
    // binding to fill it from, so the loop above skips it. A request default
    // declared for this operation fills it instead: e.g. Hub's createCredential
    // needs a `credentialTemplateSchema` for any credential template Hub cannot
    // look up (#757). Only `operations.<opId>` defaults apply, not `global`
    // ones, so a global array default (camunda-oca's `fetchVariable`,
    // `tenantIds`) is not sent by every operation that declares the field.
    const operationDefaults = loadRequestDefaults().operations?.[opId];
    if (operationDefaults) {
      for (const f of nodes.filter((n) => !n.required && n.path.endsWith('[]'))) {
        const leaf = f.path.slice(0, -2);
        if (leaf.includes('[]') || leaf.includes('.')) continue;
        if (allowedFields && !allowedFields.has(leaf)) continue;
        if (variantLeafNames?.has(leaf)) continue;
        if (template[leaf] === undefined && Object.hasOwn(operationDefaults, leaf)) {
          template[leaf] = requestDefaultValue(operationDefaults[leaf]);
        }
      }
    }
    // Fallback: ensure all domain request.* bindings are present even if
    // canonical nodes are missing (e.g., oneOf variants). Restricted to
    // top-level fields for the same reason as the loop above — deep-leaf
    // bleed-up corrupts the body shape for any schema with
    // additionalProperties:false.
    const leafSet = new Set(
      nodes
        .filter((n) => !n.path.includes('[]') && !n.path.includes('.'))
        .map((n) => n.path.split('.').pop() ?? ''),
    );
    for (const [fieldPath, param] of Object.entries(bindingMap)) {
      if (fieldPath.includes('.')) continue;
      const leaf = fieldPath.split('.').pop() ?? '';
      if (!leafSet.has(leaf)) continue; // don't inject fields not in schema
      if (allowedFields && !allowedFields.has(leaf)) continue;
      const varName = `${camelCase(param)}Var`;
      scenario.bindings ||= {};
      if (!scenario.bindings[varName]) scenario.bindings[varName] = PENDING_BINDING;
      if (template[leaf] === undefined) {
        template[leaf] = `${'${'}${varName}}`;
      }
    }
    // Post-process: if jobType binding exists but schema expects 'type', prefer mapping into 'type'
    if (bindingMap.jobType) {
      const jtVar = 'jobTypeVar';
      if (template.type === undefined) {
        template.type = `${'${'}${jtVar}}`;
      }
      // ensure we don't carry a non-schema jobType field
      if (!leafSet.has('jobType')) delete template.jobType;
    }
    // Scenario-specific overrides
    // For job-activator negative-empty scenarios, use config-driven non-existent job type and short requestTimeout
    if (
      isJobActivatorOp(graph.domain, opId) &&
      scenario?.expectedResult &&
      scenario.expectedResult.kind === 'empty'
    ) {
      const opDefaults = getRequestDefaultsForOperation(opId) || {};
      const negRaw = opDefaults.negativeEmpty;
      const neg: Record<string, unknown> =
        negRaw !== null && typeof negRaw === 'object' ? { ...negRaw } : {};
      const nonExistentType = typeof neg.type === 'string' ? neg.type : '__NON_EXISTENT_JOB_TYPE__';
      const shortTimeout =
        typeof neg.requestTimeout === 'number' && Number.isFinite(neg.requestTimeout)
          ? neg.requestTimeout
          : 250;
      template.type = nonExistentType;
      template.requestTimeout = shortTimeout;
      // Seed binding for completeness, though template uses a literal
      scenario.bindings ||= {};
      if (!scenario.bindings.jobTypeVar || scenario.bindings.jobTypeVar === PENDING_BINDING) {
        scenario.bindings.jobTypeVar = nonExistentType;
      }
    }
    // #408 / #168 — bind a REQUIRED nested `filter.*` scope field to its
    // produced semantic's var. The `semanticFallback` pass above deliberately
    // skips `filter.*` paths (line ~1327), and a required nested filter scalar
    // is otherwise materialised by `synthesizeObjectFromPrefix`, which has no
    // binding context and emits the literal `'placeholder'`. That leaves a
    // scoped search unscoped even when the chain produced the key — e.g.
    // `searchVersions` chains createFile (→ fileKeyVar) but its body was
    // `{ filter: { fileKey: 'placeholder' } }`. Rewrite the dotted body path to
    // the produced `${…Var}` instead. Gated to REQUIRED filter fields whose
    // semantic has a graph producer/establisher (so the planner chained it and
    // the var resolves at runtime) — optional filters stay unbound (#168).
    const requiredBodyPaths = new Set(
      nodes.filter((n) => n.required).map((n) => n.path.replace(/\[\]$/, '')),
    );
    for (const entry of graph.operations[opId]?.requestBodySemantics ?? []) {
      const fieldPath = entry.fieldPath;
      if (!(fieldPath.startsWith('filter.') || fieldPath.startsWith('filter['))) continue;
      // Gate on REQUIRED filter fields whose semantic has a graph
      // producer/establisher: a required field forces the planner to chain that
      // producer (so the `${…Var}` is extracted upstream and resolves at
      // runtime), while an optional filter stays unbound (preserving #168). The
      // feature-suite scenario object doesn't carry `producedSemanticTypes`, so
      // the producer index — not the scenario's produced set — is the reliable
      // signal here. Normalise the trailing `[]` off the semantic fieldPath to
      // match `requiredBodyPaths` (built from canonical node paths the same way)
      // so a required ARRAY filter field (`filter.tags[]`) can match too; the
      // original `fieldPath` (with `[]`) is still passed to setLeafPlaceholder,
      // which handles the array segment.
      if (!requiredBodyPaths.has(fieldPath.replace(/\[\]$/, ''))) continue;
      const hasProducer =
        !!graph.producersByType[entry.semantic]?.length ||
        !!graph.establishersByType?.[entry.semantic]?.length;
      if (!hasProducer) continue;
      const varName = `${camelCase(entry.semantic)}Var`;
      scenario.bindings ||= {};
      if (!scenario.bindings[varName]) scenario.bindings[varName] = PENDING_BINDING;
      setLeafPlaceholder(template, fieldPath, `${'${'}${varName}}`);
    }
    // Removed prior absolute guard (folded into unified omission pass above).
    return { kind: 'json' as const, template };
  }
  if (chosenCt === 'multipart/form-data') {
    // Represent multipart template as { fields: Record<string,string>, files: Record<string,string> }
    // Detect array of binaries: look for paths matching resources[] with type string/binary
    const template: {
      fields: Record<string, string>;
      files: Record<string, string>;
    } = {
      fields: {},
      files: {},
    };
    const fileFields = nodes.filter(
      (n) => /\bstring\b/i.test(n.type) && /resources\[\]/.test(n.path),
    );
    if (fileFields.length) {
      // Choose fixture based on artifact rule selection if present
      const ruleId = scenario.artifactsApplied?.[0] || undefined;
      const domainRules = graph.domain?.operationArtifactRules?.[opId]?.rules || [];
      const rule = ruleId ? domainRules.find((r) => r.id === ruleId) : undefined;
      let kind = rule?.artifactKind;
      if (!kind && isDeploymentGatewayOp(graph.domain, opId)) {
        // Lift 17 / #257: derive the deployment-gateway's default
        // artifact kind from the ABox
        // (`operationArtifactRules[op].rules[0].artifactKind`) instead
        // of a hard-coded `'bpmnProcess'`. Lift 9 / #225 routed the
        // *operation lookup* through the ABox; this completes the chain
        // so the *kind* is also ABox-sourced. A second-API config whose
        // deployment-gateway op produces a different default artifact
        // kind no longer silently coerces to BPMN.
        kind = graph.domain?.operationArtifactRules?.[opId]?.rules?.[0]?.artifactKind;
      }
      // Pick the registry entry whose effective providesStates covers the
      // states this createDeployment step must produce for the chain (#159).
      // requiredStates is derived from operationRequirements.<op>.requires
      // across the chain, minus states produced by non-deployment ops.
      // The selector then filters registry entries by `kind` and effective
      // providesStates (entry-level ∪ kind-level), tie-breaking by smallest
      // entry.providesStates so a chain that doesn't impose any runtime
      // characteristics on the fixture falls through to the most generic
      // candidate.
      const requiredStates = computeDeploymentRequiredStates(scenario, graph.domain);
      const hardRequiredStates = computeDeploymentHardRequiredStates(scenario, graph.domain);
      const kindLevelProvides = new Set<string>(
        kind ? (graph.domain?.artifactKinds?.[kind]?.producesStates ?? []) : [],
      );
      const regHit = chooseFixtureFromRegistry(
        kind,
        requiredStates,
        kindLevelProvides,
        hardRequiredStates,
      );
      if (!regHit) {
        // Lift 17 / #257 retired the hard-coded `defaultFixtures` map
        // and the `'@@FILE:bpmn/simple.bpmn'` second-fallback that
        // previously masked this misconfiguration. The L3 invariant
        // "every artifact-kind referenced by an operationArtifactRule
        // resolves to at least one registry fixture" catches the
        // recurring shape of this defect at build time.
        throw new Error(
          `No deployment fixture available for operationId="${opId}", artifactKind="${kind ?? `(unresolved — declare operationRules[operationId="${opId}"].rules[0].artifactKind in the active config's ontology/artifact-kinds.json ABox)`}". ` +
            `Add a fixture entry of kind "${kind ?? '<kind>'}" to the active config's fixtures/deployment-artifacts.json, or declare a default ABox rule under operationRules[operationId="${opId}"].rules. ` +
            `Lift 17 / #257 removed the silent OCA-flavoured fallback (@@FILE:bpmn/simple.bpmn) that previously masked this case.`,
        );
      }
      const fileRef = regHit.ref;
      // Seed scenario bindings from the chosen fixture's providesValues.
      // Each entry maps a semantic-type name (e.g. "JobType", "MessageName")
      // to its concrete model-derived value(s); we select index-0 and bind
      // as `<camelCase(type)>Var`. Generalises the former JobType-only block
      // to cover MessageName, CorrelationKey, and any future modelDerived
      // semantic whose value is baked into the fixture. See #305.
      //
      // The `jobType` → `type` mapping special-case elsewhere in
      // `buildRequestBodyFromCanonical` (pairing the semantically-named
      // `jobType` binding with the spec-named `type` field) is
      // intentionally left in place — that's a separate architectural
      // cleanup tracked by #162 PR 3 (unified dispatch).
      if (regHit?.providesValues) {
        for (const [semanticType, values] of Object.entries(regHit.providesValues)) {
          if (values?.[0] !== undefined) {
            const varName = `${camelCase(semanticType)}Var`;
            scenario.bindings ||= {};
            if (!scenario.bindings[varName]) scenario.bindings[varName] = values[0];
          }
        }
      }
      // #172: fulfill modelDerived variant placeholders from the chosen
      // deploy fixture. The variant generator installs a synthetic
      // placeholder for a modelDerived leaf (e.g.
      // `startInstructions[].elementId`) because the real value — a model
      // flow-node id — is only knowable once the deploy fixture is selected
      // (here). Replace the placeholder with an id picked BY TYPE from the
      // fixture's `providesElements`, using the per-semantic acceptable-type
      // list (`semanticTypes.<X>.modelElementTypes`). Strictly guarded so we
      // never touch a runtime-emission or producer-chain binding:
      //   - sole deployment step (avoid source/target ambiguity in
      //     multi-deploy migration chains), and
      //   - the binding still equals the exact recorded placeholder (so a
      //     real/extracted value is never clobbered — runtime-emission
      //     leaves carry `__PENDING__` + a step extract and never a
      //     modelDerivedBindings marker).
      if (scenario.modelDerivedBindings?.length) {
        const deployOpCount = scenario.operations.filter((o) =>
          isDeploymentGatewayOp(graph.domain, o.operationId),
        ).length;
        if (deployOpCount === 1) {
          for (const m of scenario.modelDerivedBindings) {
            if (scenario.bindings?.[m.varName] !== m.placeholder) continue;
            const acceptableTypes = graph.domain?.semanticTypes?.[m.semantic]?.modelElementTypes;
            const picked = selectModelDerivedElementValue(regHit.providesElements, acceptableTypes);
            if (picked !== undefined) {
              scenario.bindings ||= {};
              scenario.bindings[m.varName] = picked;
              // Mark as an authoritative model value so the materializer
              // does NOT strip + unique-seed it (#172; see the field doc
              // on EndpointScenario.modelDerivedLiteralBindings).
              scenario.modelDerivedLiteralBindings ||= [];
              if (!scenario.modelDerivedLiteralBindings.includes(m.varName)) {
                scenario.modelDerivedLiteralBindings.push(m.varName);
              }
            }
          }
        }
      }
      template.files.resources = fileRef;
    }
    // Inject per-operation file fixtures from the domain sidecar for
    // non-deployment-gateway multipart operations (e.g. ingestCatalogAssets
    // with `readme[]` and `template[]` binary file arrays). Each entry maps
    // a multipart field name to an `@@FILE:<path>` reference resolved by the
    // Playwright emitter's `resolveFixture` helper at runtime.
    const fileFixturesForOp = graph.domain?.operationFileFixtures?.[opId];
    if (fileFixturesForOp) {
      for (const [fieldName, fixturePath] of Object.entries(fileFixturesForOp)) {
        template.files[fieldName] = `@@FILE:${fixturePath}`;
      }
    }
    // Wire global context seeds (e.g. tenantIdVar) into multipart fields by
    // matching the seed's `fieldName` against the canonical schema nodes.
    // Each match seeds the planner binding with `__PENDING__` (resolved at
    // emission time by the universal-seed prologue derived from the same
    // `globalContextSeeds` entry — see codegen/playwright/emitter.ts) and
    // substitutes a `${binding}` reference into the multipart fields. Driven
    // entirely from the per-config sidecar so configs without relevant
    // globalContextSeeds entries get no field substitution. Lifts previously
    // hard-coded field/binding name literals out of generic planner code (#200).
    for (const seed of graph.domain?.globalContextSeeds ?? []) {
      const node = nodes.find((n) => n.path === seed.fieldName);
      if (!node) continue;
      scenario.bindings ||= {};
      if (!scenario.bindings[seed.binding]) scenario.bindings[seed.binding] = PENDING_BINDING;
      template.fields[seed.fieldName] = `\${${seed.binding}}`;
    }
    // Derive expected deployment slices using domain sidecar mapping (explicit). Fallback to heuristic later in emitter.
    const expectedSlicesSet = new Set<string>();
    try {
      const fileKinds = graph.domain?.artifactFileKinds;
      const kindsSpec = graph.domain?.artifactKinds;
      for (const [_name, val] of Object.entries<unknown>(template.files)) {
        const s = typeof val === 'string' ? val : '';
        const pth = s.startsWith('@@FILE:') ? s.slice('@@FILE:'.length) : s;
        if (!pth) continue;
        const ext = path.extname(pth).toLowerCase();
        const kinds = fileKinds?.[ext] || [];
        for (const k of kinds) {
          const spec = kindsSpec?.[k];
          const slices: string[] = spec?.deploymentSlices || [];
          slices.forEach((x) => {
            expectedSlicesSet.add(x);
          });
        }
      }
    } catch {}
    const expectedSlices = Array.from(expectedSlicesSet);
    return { kind: 'multipart' as const, template, expectedSlices };
  }
  return undefined;
}

/**
 * Validate and copy a registry entry's `providesValues` shape. Each value
 * must be an array of strings; anything else is dropped silently so a
 * malformed entry doesn't poison the cache (the L3 coherence invariant
 * surfaces the issue separately). Returns `undefined` when the input
 * isn't a usable record, so callers can early-out cheaply.
 */
function normaliseProvidesValues(input: unknown): Record<string, string[]> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!Array.isArray(v)) continue;
    const strings: string[] = [];
    for (const x of v) {
      if (typeof x === 'string') strings.push(x);
    }
    if (strings.length) out[k] = strings;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate and copy a registry entry's `providesElements` shape (#172).
 * Each entry must be an object with non-empty string `id` and `type`;
 * values are trimmed and anything malformed or blank is dropped so a bad
 * entry (the config is an unchecked boundary) doesn't silently survive and
 * then fail type-matching downstream. Returns `undefined` when no usable
 * entry survives.
 */
function normaliseProvidesElements(input: unknown): { id: string; type: string }[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: { id: string; type: string }[] = [];
  for (const x of input) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) continue;
    const rawId = Reflect.get(x, 'id');
    const rawType = Reflect.get(x, 'type');
    if (typeof rawId !== 'string' || typeof rawType !== 'string') continue;
    const id = rawId.trim();
    const type = rawType.trim();
    if (id.length === 0 || type.length === 0) continue;
    out.push({ id, type });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Pick a model-element id from a fixture's `providesElements` for a
 * `modelDerived` semantic (#172), selecting BY TYPE rather than position.
 *
 * `acceptableTypes` (from `semanticTypes.<X>.modelElementTypes`) lists the
 * element `type` values valid for the semantic, in preference order: the
 * first list entry with a matching element wins. When `acceptableTypes` is
 * absent/empty the first declared element is returned (positional
 * fallback). Returns `undefined` when no acceptable element exists so the
 * caller keeps the synthetic placeholder (body stays well-formed).
 *
 * Pure string-equality matching — the planner carries no BPMN/OCA element
 * vocabulary; both the candidate `type`s and the acceptable list live in
 * config.
 */
function selectModelDerivedElementValue(
  providesElements: { id: string; type: string }[] | undefined,
  acceptableTypes: string[] | undefined,
): string | undefined {
  if (!providesElements?.length) return undefined;
  if (acceptableTypes?.length) {
    for (const t of acceptableTypes) {
      const hit = providesElements.find((e) => e.type === t);
      if (hit) return hit.id;
    }
    return undefined;
  }
  return providesElements[0].id;
}
let artifactsRegistryCache: ArtifactRegistryEntry[] | undefined;
function getArtifactsRegistry(): ArtifactRegistryEntry[] {
  if (artifactsRegistryCache) return artifactsRegistryCache;
  // The fixture registry lives under the active config directory at the repo
  // root (#221 / Lift 11: `configs/<config>/fixtures/deployment-artifacts.json`).
  // Probe both repo-root and path-analyser-relative cwds so the script keeps
  // working from either invocation site, mirroring loadRequestDefaults().
  //
  // Only treat "configs.json absent at this candidate" and ENOENT/ENOTDIR
  // on the registry file as "try the next candidate". Any other error
  // (malformed JSON, EACCES, unknown CONFIG, malformed configs.json) is
  // a real misconfiguration that we surface rather than silently falling
  // back to an empty registry — an empty registry changes planner
  // behaviour (no fixture selection, no providesValues seeding) and would
  // be very confusing to debug.
  const repoRootCandidates = [process.cwd(), path.resolve(process.cwd(), '..')];
  let firstRealError: Error | undefined;
  for (const root of repoRootCandidates) {
    let configDir: string;
    try {
      configDir = getActiveConfigDir(root);
    } catch (err) {
      // configs.json missing or unreadable at this candidate — try next.
      // getActiveConfigDir throws "Failed to read configs.json at <p>: ENOENT…"
      // for the missing-file case; treat any "configs.json"-mentioning error
      // here as "wrong candidate root".
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('configs.json')) continue;
      throw err;
    }
    const p = path.resolve(configDir, 'fixtures', 'deployment-artifacts.json');
    let data: string;
    try {
      data = fsSync.readFileSync(p, 'utf8');
    } catch (err) {
      let code: string | undefined;
      if (err && typeof err === 'object') {
        const c = Reflect.get(err, 'code');
        if (typeof c === 'string') code = c;
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      firstRealError ??= err instanceof Error ? err : new Error(String(err));
      continue;
    }
    const json = JSON.parse(data);
    const arr = Array.isArray(json?.artifacts) ? json.artifacts : Array.isArray(json) ? json : [];
    artifactsRegistryCache = arr.map((e: ArtifactRegistryEntry) => ({
      kind: e.kind,
      path: e.path,
      description: e.description,
      providesStates: Array.isArray(e.providesStates) ? [...e.providesStates] : undefined,
      providesValues: normaliseProvidesValues(e.providesValues),
      providesElements: normaliseProvidesElements(e.providesElements),
    }));
    return artifactsRegistryCache || [];
  }
  if (firstRealError) {
    throw new Error(
      `getArtifactsRegistry: failed to read deployment-artifacts.json under any of ` +
        `[${repoRootCandidates.join(', ')}]: ${firstRealError.message}`,
    );
  }
  artifactsRegistryCache = [];
  return artifactsRegistryCache;
}

// -------- Request Defaults support ---------
type RequestDefaults = {
  operations?: Record<string, Record<string, unknown>>;
  global?: Record<string, unknown>;
  /**
   * Values for required query parameters, per operation (#843): a literal, or
   * `{ "now": "<ISO-8601 duration>" }` computed at test run time. See
   * `path-analyser/src/queryParams.ts`.
   */
  queryParameters?: Record<string, Record<string, unknown>>;
};
let requestDefaultsCache: RequestDefaults | null = null;
function loadRequestDefaults(): RequestDefaults {
  if (requestDefaultsCache) return requestDefaultsCache;
  // Sidecar lives under the active config directory at the repo root
  // (see #128). Probe both repo-root and path-analyser-relative cwds
  // so the script keeps working from either invocation site. Each
  // candidate is computed lazily because getActiveConfigDir reads
  // configs.json and throws when it is absent (e.g. the parent of the
  // repo root).
  //
  // A missing file means "no defaults", but a file that exists and does not
  // parse is a real misconfiguration: falling back to empty defaults would
  // silently put the seeded string placeholders back into bodies that need
  // typed values (Hub's createCredential, #757) and fail at runtime instead.
  const repoRootCandidates = [process.cwd(), path.resolve(process.cwd(), '..')];
  for (const root of repoRootCandidates) {
    let data: string;
    let p: string;
    try {
      p = path.resolve(getActiveConfigDir(root), 'request-defaults.json');
      data = fsSync.readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    try {
      // biome-ignore lint/plugin: JSON.parse returns `any`; the file shape is the runtime contract for request-defaults.json.
      requestDefaultsCache = JSON.parse(data) as RequestDefaults;
    } catch (err) {
      throw new Error(
        `Malformed request-defaults.json at ${p}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return requestDefaultsCache;
  }
  requestDefaultsCache = { operations: {}, global: {} };
  return requestDefaultsCache;
}

/**
 * A request default as a fresh copy, so a later in-place write into one
 * generated body (e.g. a variant's `setLeafPlaceholder` filling an array
 * element) cannot change the cached default every other scenario reads.
 */
function requestDefaultValue(value: unknown): unknown {
  return structuredClone(value);
}
function getRequestDefaultsForOperation(opId: string): Record<string, unknown> | undefined {
  const all = loadRequestDefaults();
  const op = all.operations?.[opId] || {};
  const glob = all.global || {};
  return { ...glob, ...op };
}

// -------- Filter Providers (search filters, oneOf negatives) ---------
type ProviderSpec = {
  from: 'ctx' | 'const' | 'enumFirst' | 'base64' | 'now';
  var?: string;
  value?: unknown;
};
type ProviderConfig = {
  globals?: Record<string, ProviderSpec>;
  operations?: Record<string, Record<string, ProviderSpec>>;
};
let providerConfigCache: ProviderConfig | null = null;
function loadProviderConfig(): ProviderConfig {
  if (providerConfigCache) return providerConfigCache;
  // Sidecar lives under the active config directory at the repo root
  // (see #128). Probe both repo-root and path-analyser-relative cwds
  // so the script keeps working from either invocation site. Each
  // candidate is computed lazily because getActiveConfigDir reads
  // configs.json and throws when it is absent (e.g. the parent of the
  // repo root).
  const repoRootCandidates = [process.cwd(), path.resolve(process.cwd(), '..')];
  for (const root of repoRootCandidates) {
    try {
      const p = path.resolve(getActiveConfigDir(root), 'filter-providers.json');
      const data = fsSync.readFileSync(p, 'utf8');
      // biome-ignore lint/plugin: JSON.parse returns `any`; the file shape is the runtime contract for filter-providers.json.
      providerConfigCache = JSON.parse(data) as ProviderConfig;
      return providerConfigCache;
    } catch {}
  }
  providerConfigCache = { globals: {}, operations: {} };
  return providerConfigCache;
}
function resolveProvider(opId: string, field: string, scenario: EndpointScenario): unknown {
  const cfg = loadProviderConfig();
  const opMap = cfg.operations?.[opId] || {};
  const spec = opMap[field] || cfg.globals?.[field];
  if (!spec) return undefined;
  switch (spec.from) {
    case 'ctx': {
      const vname = spec.var || `${field}Var`;
      return scenario.bindings && scenario.bindings[vname] !== undefined
        ? `\${${vname}}`
        : undefined;
    }
    case 'const':
      return spec.value;
    case 'base64':
      return typeof spec.value === 'string' ? spec.value : 'AA==';
    case 'now':
      return new Date().toISOString();
    case 'enumFirst':
      return undefined;
  }
}

/**
 * Pick the fixture registry entry whose effective providesStates (per-entry ∪
 * kind-level `artifactKinds.<kind>.producesStates`) covers `requiredStates`.
 *
 * Selection algorithm:
 *   1. Filter to entries whose `kind` matches.
 *   2. Two-tier match (#305 Phase 3):
 *        a. Keep entries whose effective providesStates is a superset of
 *           `requiredStates` (hard + soft). An empty `requiredStates`
 *           matches every entry — chains that don't impose runtime
 *           characteristics on the fixture fall through to the tie-break.
 *        b. If no entry covers (a) AND `hardRequiredStates` is non-empty,
 *           retry the superset check against `hardRequiredStates` alone.
 *           Hard states (semantic `op.requires`, `runtimeEmission.emittedBy.
 *           guardedBy` guards) are necessary for the chain to function at
 *           runtime; soft states (`chainCleanupRequires`) are hygiene
 *           preferences that may legitimately conflict with a hard
 *           requirement — e.g. a self-completing BPMN cannot simultaneously
 *           contain a user-task element. Correctness wins over hygiene.
 *   3. Tie-break across surviving candidates: smallest |entry.providesStates|
 *      wins (most specific match; fewer extra states the chain didn't ask
 *      for). Ties break by array order in the registry.
 *
 * Returns the chosen entry's `@@FILE:<path>` ref plus its `providesValues`
 * (the per-fixture modelDerived value source — #162 PR 1), or `undefined`
 * when no entry of the right kind exists at all.
 *
 * When neither (a) nor (b) finds a covering candidate (a real
 * misconfiguration — the chain asked for a state nothing provides), the
 * function still returns the first entry of that kind so the caller can
 * emit a runnable suite; the diagnostic should be caught earlier by the
 * fixture-registry validator or the bundled-spec invariants.
 *
 * `hardRequiredStates` is optional — callers that don't compute a hard/
 * soft split pass `undefined` and get single-tier (a)-only selection.
 */
function chooseFixtureFromRegistry(
  kind: string | undefined,
  requiredStates: ReadonlySet<string>,
  kindLevelProvides: ReadonlySet<string>,
  hardRequiredStates?: ReadonlySet<string>,
):
  | {
      ref: string;
      providesValues?: Record<string, string[]>;
      providesElements?: { id: string; type: string }[];
    }
  | undefined {
  if (!kind) return undefined;
  const candidates = getArtifactsRegistry().filter((e) => e.kind === kind);
  if (candidates.length === 0) return undefined;

  const effectiveProvides = (e: { providesStates?: string[] }) => {
    const provides = new Set<string>(kindLevelProvides);
    for (const s of e.providesStates ?? []) provides.add(s);
    return provides;
  };
  const isSuperset = (provides: Set<string>, required: ReadonlySet<string>) => {
    for (const r of required) if (!provides.has(r)) return false;
    return true;
  };

  // Two-tier selection (#305 Phase 3): try the full requirement set first
  // (hard + soft). If nothing covers, drop the soft `chainCleanupRequires`
  // bias and retry with hardRequiredStates alone — hard states (semantic
  // op.requires, runtimeEmission `emittedBy.guardedBy` guards) are
  // necessary for the chain to function at runtime; soft states are
  // hygiene preferences that may legitimately conflict with a hard
  // requirement (e.g. a self-completing BPMN can't also contain a
  // user-task element). Only when no fixture covers the hard set
  // either do we fall through to the first registered candidate.
  let covers = candidates.filter((e) => isSuperset(effectiveProvides(e), requiredStates));
  if (covers.length === 0 && hardRequiredStates && hardRequiredStates.size > 0) {
    covers = candidates.filter((e) => isSuperset(effectiveProvides(e), hardRequiredStates));
  }

  // Fall back to the first registered candidate when the requirement is
  // unsatisfiable — the caller still gets a runnable suite, and the
  // misconfiguration surfaces through the L3 invariant rather than as a
  // generator crash. Skipping the tie-break here keeps fallback behaviour
  // deterministic and matches the docstring.
  if (covers.length === 0) {
    const fallback = candidates[0];
    return {
      ref: `@@FILE:${fallback.path}`,
      providesValues: fallback.providesValues,
      providesElements: fallback.providesElements,
    };
  }
  const best = covers.reduce((acc, e) => {
    const accSize = acc.providesStates?.length ?? 0;
    const eSize = e.providesStates?.length ?? 0;
    return eSize < accSize ? e : acc;
  });
  return {
    ref: `@@FILE:${best.path}`,
    providesValues: best.providesValues,
    providesElements: best.providesElements,
  };
}

/**
 * Compute the set of runtime states the deployment-gateway step in a chain
 * must provide. Walks every operation in the scenario chain, accumulating
 * required states from `operationRequirements.<op>.requires` and from the
 * post-condition hygiene set `chainCleanupRequires` (#249), then subtracts
 * states produced by any non-deployment-gateway op in the chain (those are
 * satisfied by their own producer step, not by the deployment gateway). The
 * chain is BFS-ordered with producers before their consumers, so a simple
 * unordered subtraction is equivalent to a left-to-right walk here.
 *
 * `chainCleanupRequires` differs from `requires` in that it is INVISIBLE to
 * the BFS scenario planner — it never gates feasibility, never schedules a
 * producer op, and never filters the consumer op out of the scenario set.
 * It exists solely to bias fixture selection toward fixtures that leave the
 * broker in the desired terminal state (e.g. a self-completing BPMN process
 * for `createProcessInstance`'s base scenario, so the test doesn't strand
 * a running instance). Subsequent ops in the chain whose `produces` /
 * `implicitAdds` cover the state discharge the hygiene requirement.
 *
 * The deployment-gateway op is identified via `isDeploymentGatewayOp`
 * (Lift 9 / #225 — see `ontology/operationRoles.ts`), not by a hard-coded
 * operationId.
 *
 * Returns the residual — states that have to come from the
 * deployment-gateway step's fixture selection. An empty set means any
 * fixture of the right kind is acceptable.
 */
function computeDeploymentRequiredStates(
  scenario:
    | { operations?: ReadonlyArray<{ operationId: string }>; producedSemanticTypes?: string[] }
    | undefined,
  domain: DomainSemantics | undefined,
): Set<string> {
  const result = new Set<string>();
  if (!scenario?.operations || !domain?.operationRequirements) return result;
  const opReqs = domain.operationRequirements;
  for (const opRef of scenario.operations) {
    const req = opReqs[opRef.operationId];
    if (!req) continue;
    for (const s of req.requires ?? []) result.add(s);
    for (const s of req.chainCleanupRequires ?? []) result.add(s);
  }
  for (const g of collectRuntimeEmissionGuards(scenario, domain)) result.add(g);
  // States produced by non-deployment-gateway ops earlier in the chain are
  // satisfied by their own producer step; the deployment gateway doesn't
  // need to provide them. The deployment-gateway op is identified via the
  // ABox role lookup (Lift 9 / #225) instead of a hard-coded literal.
  for (const opRef of scenario.operations) {
    if (isDeploymentGatewayOp(domain, opRef.operationId)) continue;
    const req = opReqs[opRef.operationId];
    if (!req) continue;
    for (const s of req.produces ?? []) result.delete(s);
    for (const s of req.implicitAdds ?? []) result.delete(s);
  }
  return result;
}

/**
 * #305 Phase 3 — the **hard** subset of deployment-required states: those
 * whose absence would break the chain at runtime (semantic op.requires +
 * runtimeEmission `emittedBy.guardedBy` guards), excluding the soft
 * hygiene preferences from `chainCleanupRequires`. Used by the fixture
 * selector as a fallback predicate when no candidate covers the full
 * (hard ∪ soft) requirement set — a self-completing BPMN can't
 * simultaneously contain a user-task element, so the selector must
 * privilege correctness over hygiene.
 */
function computeDeploymentHardRequiredStates(
  scenario:
    | { operations?: ReadonlyArray<{ operationId: string }>; producedSemanticTypes?: string[] }
    | undefined,
  domain: DomainSemantics | undefined,
): Set<string> {
  const result = new Set<string>();
  if (!scenario?.operations || !domain?.operationRequirements) return result;
  const opReqs = domain.operationRequirements;
  for (const opRef of scenario.operations) {
    const req = opReqs[opRef.operationId];
    if (!req) continue;
    for (const s of req.requires ?? []) result.add(s);
  }
  for (const g of collectRuntimeEmissionGuards(scenario, domain)) result.add(g);
  for (const opRef of scenario.operations) {
    if (isDeploymentGatewayOp(domain, opRef.operationId)) continue;
    const req = opReqs[opRef.operationId];
    if (!req) continue;
    for (const s of req.produces ?? []) result.delete(s);
    for (const s of req.implicitAdds ?? []) result.delete(s);
  }
  return result;
}

/**
 * Walk the scenario's `producedSemanticTypes` and yield every
 * `emittedBy.guardedBy` capability declared by a `runtimeEmission`
 * semantic type in the ABox. Shared by `computeDeploymentRequiredStates`
 * and `computeDeploymentHardRequiredStates`.
 */
function collectRuntimeEmissionGuards(
  scenario:
    | { producedSemanticTypes?: string[]; operations?: ReadonlyArray<{ operationId: string }> }
    | undefined,
  domain: DomainSemantics | undefined,
): string[] {
  const out: string[] = [];
  const semantics = domain?.semanticTypes;
  if (!semantics || !scenario) return out;
  const seen = new Set<string>();
  for (const s of scenario.producedSemanticTypes ?? []) {
    const decl = semantics[s];
    if (decl?.kind === 'runtimeEmission' && decl.emittedBy?.guardedBy) {
      for (const g of decl.emittedBy.guardedBy) {
        if (!seen.has(g)) {
          seen.add(g);
          out.push(g);
        }
      }
    }
  }
  // Feature/variant scenarios are cloned from the canonical scenario with
  // `producedSemanticTypes` stripped (overlay rebuild). Re-derive the
  // guards by scanning operations for any `runtimeEmission` semantic whose
  // `discoveredVia.operationId` appears in the chain — that's the
  // structural signal that the planner expanded a runtimeEmission for
  // this scenario, independent of whether `producedSemanticTypes` was
  // re-hydrated.
  const opIds = new Set((scenario.operations ?? []).map((o) => o.operationId));
  if (opIds.size > 0) {
    for (const decl of Object.values(semantics)) {
      if (
        decl?.kind === 'runtimeEmission' &&
        decl.discoveredVia?.operationId &&
        opIds.has(decl.discoveredVia.operationId) &&
        decl.emittedBy?.guardedBy
      ) {
        for (const g of decl.emittedBy.guardedBy) {
          if (!seen.has(g)) {
            seen.add(g);
            out.push(g);
          }
        }
      }
    }
  }
  return out;
}
