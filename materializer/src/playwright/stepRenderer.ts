import type { EventualWaitSpec, RequestStep } from 'path-analyser/types';

/**
 * Shared per-step rendering primitives consumed by both the per-endpoint
 * Playwright emitter (`emitter.ts`) and the template-scenario emitter
 * (`templateEmitter.ts`).
 *
 * Both emitters previously maintained their own copies of these
 * primitives. PR #274 reviews surfaced a recurring class of bugs caused
 * by divergence (placeholder-substitution regex, eventual-consistency
 * wrapping, single-parse-of-response-JSON, etc.). Centralising the
 * primitives here eliminates the entire class — the only way a future
 * change can drift one path from the other is if a caller reimplements
 * a primitive locally.
 */

/**
 * Regex matching body-template placeholders. Accepts both forms the
 * planner is known to emit:
 *
 *   - `"${var}"`   — bare (template scenarios)
 *   - `"\${var}"`  — backslash-escaped (per-endpoint scenarios; the
 *                     planner backslash-escapes inside multipart values)
 *
 * Centralising the regex prevents one emitter from accepting only one
 * form and silently passing the other through as a literal string.
 */
export const BODY_PLACEHOLDER_RE = /"\\?\$\{([^}]+)\}"/g;

/**
 * Build the `baseUrl + ${...}` URL expression for a path template.
 * Substitutes `{paramName}` with `${ctx.paramNameVar || '${paramName}'}`
 * — the literal-placeholder fallback gives the broker a recognisable
 * URL (and a 4xx) when a path-param binding is missing, rather than
 * the ambiguous string `"undefined"`.
 */
export function buildUrlExpression(
  pathTemplate: string,
  query?: Pick<RequestStep, 'operationId' | 'queryParams' | 'missingQueryParams'>,
): string {
  const pathExpr =
    '`' +
    pathTemplate.replace(/\{([^}]+)\}/g, (_, p) => `\${ctx.${camelCase(p)}Var || '\${${p}}'}`) +
    '`';
  return pathExpr + queryStringExpression(query);
}

/**
 * A positive step whose operation has a required query parameter the planner
 * found no value for (#843). The materializer skips that suite with a
 * dedicated warning and a summary (see `EmissionFailures`).
 */
export class MissingQueryParamsError extends Error {
  readonly operationId: string;
  readonly params: readonly string[];
  constructor(operationId: string, params: readonly string[]) {
    super(
      `${operationId}: required query parameter(s) ${params.join(', ')} have no value. ` +
        `Add them to configs/<config>/request-defaults.json → queryParameters.${operationId} ` +
        '(a literal, or { "now": "<ISO-8601 duration>" }), or suppress the operation in positive-suppress.json.',
    );
    this.name = 'MissingQueryParamsError';
    this.operationId = operationId;
    this.params = params;
  }
}

/**
 * The ` + '?' + new URLSearchParams({...}).toString()` suffix for a step's
 * required query params (#843), or '' when it has none. A `now` value is an
 * expression evaluated when the test runs, not a literal frozen at
 * generation time. A step the planner could not find a value for is refused:
 * sending it without the param would only ever produce a 400.
 */
function queryStringExpression(
  query: Pick<RequestStep, 'operationId' | 'queryParams' | 'missingQueryParams'> | undefined,
): string {
  if (query?.missingQueryParams?.length) {
    throw new MissingQueryParamsError(query.operationId, query.missingQueryParams);
  }
  const params = query?.queryParams ?? [];
  if (params.length === 0) return '';
  const entries = params.map(({ name, value }) => {
    if (value.kind === 'literal') return `${JSON.stringify(name)}: ${JSON.stringify(value.value)}`;
    const at =
      value.offsetMs < 0 ? `Date.now() - ${-value.offsetMs}` : `Date.now() + ${value.offsetMs}`;
    const expr = value.as === 'iso' ? `new Date(${at}).toISOString()` : `String(${at})`;
    return `${JSON.stringify(name)}: ${expr}`;
  });
  return ` + '?' + new URLSearchParams({ ${entries.join(', ')} }).toString()`;
}

/**
 * Decide whether an emitted test's single `baseUrl` constant should resolve
 * against the API root instead of the runtime's default base — e.g. the
 * Orchestration Cluster REST API's cluster-admin operations, served at
 * `{host}:{port}/cluster/v2/...` outside the default `/v2` base (see
 * `OperationRef.serverOverride`).
 *
 * Every emitted test hoists exactly ONE `baseUrl` for all of its steps
 * (`renderInlineStepLines` and friends all reference that single variable),
 * so this only works while a scenario never mixes operations with
 * different overrides — including a mix of "has an override" and "uses the
 * default base": picking the override for the whole test would send the
 * default-base steps to the wrong host just as surely as picking between
 * two different overrides would. Nothing in the current spec does —
 * cluster-admin operations take no producers and are consumed by nothing
 * downstream, so they only ever appear as a scenario's sole step — but if a
 * future spec change did mix them, silently picking one base would send
 * some of the scenario's requests to the wrong host. Fail loudly instead.
 */
export function resolveScenarioServerOverride(
  operations: readonly { serverOverride?: string }[],
): string | undefined {
  // `!== undefined`, not a truthiness check: an OpenAPI `servers[].url` can
  // legitimately be the empty string (relative to the current host), which
  // is a real override and must not be conflated with "no override".
  const withOverride = operations.filter((o) => o.serverOverride !== undefined);
  const withoutOverride = operations.filter((o) => o.serverOverride === undefined);
  const overrides = new Set(withOverride.map((o) => o.serverOverride));
  if (overrides.size > 1 || (overrides.size === 1 && withoutOverride.length > 0)) {
    const labels = [...overrides];
    if (withoutOverride.length > 0) labels.push('<default>');
    throw new Error(
      `Scenario mixes operations with different server overrides (${labels.join(', ')}) — ` +
        'per-step base-URL resolution is not implemented; every request in one emitted test ' +
        'currently shares a single baseUrl.',
    );
  }
  return overrides.size === 1 ? [...overrides][0] : undefined;
}

/**
 * The `authHeaders(...)` call expression for one emitted request. An
 * operation whose path item overrides `servers` (the cluster-admin
 * `/cluster/v2/*` operations) sits behind a separate Basic credential chain
 * that rejects the regular admin credentials (#544), so it gets the
 * cluster-admin set; every other request keeps the regular one.
 *
 * Keyed on the same signal as `resolveScenarioServerOverride` (the base URL
 * choice), so a request can't reach the cluster-admin base with the regular
 * credentials or the reverse. The two public cluster-admin operations
 * (`getClusterStatus`, `getClusterUpgradeStatus`, `security: []`) get the
 * cluster-admin set too; they ignore it.
 */
export function authHeadersCall(serverOverride: string | undefined): string {
  // `!== undefined`: an empty-string `servers[].url` is a real override.
  return serverOverride !== undefined ? 'authHeaders({ clusterAdmin: true })' : 'authHeaders()';
}

export function camelCase(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

export function escapeQuotes(s: string): string {
  // Escape for embedding in a single-quoted TS string literal: backslashes
  // first (otherwise they'd swallow the apostrophe-escaping backslash we
  // add next), then apostrophes. The previous shape (`'` → `'`) was a
  // no-op typo that would have emitted invalid TypeScript for any label
  // containing an apostrophe (e.g. "user's profile"). (#274 review.)
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Build an accessor using optional chaining for nested/array paths,
 * e.g. `a.b[0].c` → `?.a?.b?.[0]?.c`. Used by both emitters when
 * rendering `extractInto(ctx, '<bind>', json<...accessor>)`.
 */
export function toOptionalAccessor(fieldPath: string): string {
  if (!fieldPath) return '';
  const parts = fieldPath.split('.');
  return parts
    .map((p) => {
      const m = p.match(/^([a-zA-Z_][a-zA-Z0-9_]*)(\[[0-9]+\])?$/);
      if (m) {
        const base = `?.${m[1]}`;
        const idx = m[2] ? `?.${m[2]}` : '';
        return base + idx;
      }
      return `?.['${p.replace(/'/g, "\\'")}']`;
    })
    .join('');
}

/**
 * Predicate-only EC wrap decision. A step is wrappable iff:
 *   1. its `operationId` is in `ecOps` (the planner-derived set of
 *      operations marked `x-eventually-consistent`);
 *   2. it is a read shape — `GET` or `POST .../search` (writes return
 *      quickly even when EC; the lag manifests on the next read);
 *   3. it expects a `200` (we never poll an error scenario).
 *
 * Returning `boolean` (instead of a Set of step indices) makes the
 * predicate uniformly usable from both emitters, regardless of how they
 * carry the EC set on the scenario object.
 */
export function stepNeedsAwaitForOp(step: RequestStep, ecOps: ReadonlySet<string>): boolean {
  if (!ecOps.has(step.operationId)) return false;
  if (step.expect.status !== 200) return false;
  const method = step.method.toUpperCase();
  const isReadShape =
    method === 'GET' || (method === 'POST' && /\/search\/?$/.test(step.pathTemplate));
  return isReadShape;
}

/**
 * Inputs to {@link renderInlineStepLines}. Optional fields default to
 * the per-endpoint emitter's pre-refactor behaviour so existing
 * callers stay byte-identical without passing extra arguments.
 */
export interface InlineStepRenderInput {
  step: RequestStep;
  idx: number;
  varName: string;
  urlExpr: string;
  method: string;
  /** Whether this step should be wrapped with `awaitEventually(...)`. */
  shouldAwaitEventually?: boolean;
  /**
   * Optional JS expression for the `predicate:` option of the
   * `awaitEventually(...)` call. Must evaluate to a `(body: unknown)
   * => boolean | Promise<boolean>` function. Only spliced in when
   * {@link shouldAwaitEventually} is also true; ignored otherwise.
   *
   * Used by the EdgeLifecycle observe-membership step to drive
   * polling toward the polarity of the membership assertion (present
   * vs absent) instead of relying on the runtime's default
   * `items.length > 0` heuristic, which is wrong for the absent case
   * (an empty page is the success terminator, not a transient retry).
   *
   * The expression is interpolated verbatim into the emitted source —
   * callers are responsible for producing a self-contained expression
   * with balanced braces and any required type narrowing.
   */
  awaitEventuallyPredicate?: string;
}

/**
 * Render the generic per-step inline body lines (URL + body + auth +
 * EC wrap + request call + status assertion + error logging). The
 * returned lines start at 4-space indent — the per-endpoint emitter
 * appends them directly inside a `test.step(...)` callback at 2-space
 * outer depth; the template emitter re-indents them by 2 extra spaces
 * to fit its `test.describe` → `test(...)` → `test.step(...)` nesting.
 *
 * Body-template placeholder substitution uses {@link BODY_PLACEHOLDER_RE}
 * which accepts both `"${var}"` and `"\${var}"` forms.
 */
export function renderInlineStepLines({
  step,
  idx,
  varName,
  urlExpr,
  method,
  shouldAwaitEventually,
  awaitEventuallyPredicate,
}: InlineStepRenderInput): string[] {
  const lines: string[] = [];
  const bodyVar = `body${idx + 1}`;
  lines.push(`    const url = baseUrl + ${urlExpr};`);
  if (step.bodyKind === 'json' && step.bodyTemplate) {
    const json = JSON.stringify(step.bodyTemplate, null, 4).replace(
      BODY_PLACEHOLDER_RE,
      (_, v) => `ctx["${v}"]`,
    );
    lines.push(`    const ${bodyVar} = ${json};`);
  } else if (step.bodyKind === 'multipart' && step.multipartTemplate) {
    const tpl = JSON.stringify(step.multipartTemplate, null, 4).replace(
      BODY_PLACEHOLDER_RE,
      (_, v) => `ctx["${v}"]`,
    );
    lines.push(`    const ${bodyVar} = ${tpl};`);
  }
  lines.push(`    const headers = await ${authHeadersCall(step.serverOverride)};`);
  const opts: string[] = [];
  opts.push('headers');
  if (step.bodyKind === 'json' && step.bodyTemplate) opts.push(`data: ${bodyVar}`);
  if (step.bodyKind === 'multipart' && step.multipartTemplate) {
    lines.push(
      `    const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = {};`,
    );
    lines.push(`    for (const [k,v] of Object.entries(${bodyVar}.fields||{})) {`);
    lines.push(`      if (v !== undefined && v !== null) multipart[k] = String(v);`);
    lines.push(`    }`);
    lines.push(`    for (const [k,v] of Object.entries(${bodyVar}.files||{})) {
        if (typeof v === 'string' && v.startsWith('@@FILE:')) {
          const p = v.slice('@@FILE:'.length);
          const buf = await resolveFixture(p);
          const name = p.split('/').pop() || 'file';
          multipart[k] = { name, mimeType: 'application/octet-stream', buffer: buf };
        } else {
          multipart[k] = String(v);
        }
      }`);
    opts.push('multipart: multipart');
  }
  if (shouldAwaitEventually) {
    lines.push(`    const ${varName} = await awaitEventually(`);
    lines.push(`      async () => request.${method}(url, { ${opts.join(', ')} }),`);
    if (awaitEventuallyPredicate) {
      lines.push(`      {`);
      lines.push(`        method: '${step.method.toUpperCase()}',`);
      lines.push(`        operationId: '${step.operationId}',`);
      lines.push(`        predicate: ${awaitEventuallyPredicate},`);
      lines.push(`      },`);
    } else {
      lines.push(
        `      { method: '${step.method.toUpperCase()}', operationId: '${step.operationId}' },`,
      );
    }
    lines.push(`    );`);
  } else {
    lines.push(`    const ${varName} = await request.${method}(url, { ${opts.join(', ')} });`);
  }
  lines.push(`    if (${varName}.status() !== ${step.expect.status}) {`);
  lines.push(`      try { console.error('Response body:', await ${varName}.text()); } catch {}`);
  lines.push(`    }`);
  const hasBodyVar =
    (step.bodyKind === 'json' && step.bodyTemplate) ||
    (step.bodyKind === 'multipart' && step.multipartTemplate);
  const evidenceBody = hasBodyVar ? bodyVar : 'undefined';
  lines.push(
    `    await attachEvidenceOnFailure(testInfo, ${varName}, { operationId: ${JSON.stringify(step.operationId)}, method: ${JSON.stringify(step.method.toUpperCase())}, url, headers, body: ${evidenceBody}, expectedStatus: ${step.expect.status} });`,
  );
  lines.push(`    expect(${varName}.status()).toBe(${step.expect.status});`);
  if (step.expect.detailContains) {
    // #404 — pin WHY the request was rejected (e.g. "multi-tenancy is
    // disabled"), not just that it was. Guards against this assertion
    // coincidentally passing for an unrelated reason.
    lines.push(`    {`);
    lines.push(`      const detailBody = await ${varName}.json().catch(() => undefined);`);
    lines.push(
      `      expect(typeof detailBody?.detail === 'string' && detailBody.detail.includes(${JSON.stringify(step.expect.detailContains)}), \`expected detail to contain ${JSON.stringify(step.expect.detailContains)}, got: \${JSON.stringify(detailBody)}\`).toBe(true);`,
    );
    lines.push(`    }`);
  }
  return lines;
}

/**
 * Render a planner-annotated eventual-state wait as a sibling block to
 * a producer step (#159 PR B). Returned lines start at 2-space outer
 * indent (sibling to the producer's `await test.step(...)` call); the
 * template emitter re-indents by +2 spaces to fit its deeper nesting.
 *
 * The witness predicate's `path` is validated to a JS identifier by
 * the domain-semantics validator (`WitnessPredicateSchema`), so the
 * bracket-access key emitted below is identifier-safe.
 */
export function renderEventualWait(wait: EventualWaitSpec, idx: number): string[] {
  const out: string[] = [];
  const w = wait.witness;
  const respVar = `witnessResp${idx + 1}`;
  out.push(`  // Wait for ${wait.state} (eventual; witness: ${w.operationId})`);
  out.push(`  {`);
  out.push(`    const witnessUrl = baseUrl + ${buildUrlExpression(w.pathTemplate, w)};`);
  out.push(`    const headers = await authHeaders();`);
  const optionFields: string[] = [
    `method: '${w.method.toUpperCase()}'`,
    `operationId: '${w.operationId}'`,
  ];
  if (typeof w.waitUpToMs === 'number') optionFields.push(`waitUpToMs: ${w.waitUpToMs}`);
  if (typeof w.pollIntervalMs === 'number')
    optionFields.push(`pollIntervalMs: ${w.pollIntervalMs}`);
  optionFields.push(`predicate: (body) => {
        if (body === null || typeof body !== 'object') return false;
        const v = (body as Record<string, unknown>)['${w.predicate.path}'];
        return v === ${JSON.stringify(w.predicate.equals)};
      }`);
  const method = w.method.toLowerCase();
  out.push(`    const ${respVar} = await awaitEventually(`);
  out.push(`      async () => request.${method}(witnessUrl, { headers }),`);
  out.push(`      {`);
  for (let i = 0; i < optionFields.length; i++) {
    const sep = i === optionFields.length - 1 ? '' : ',';
    out.push(`        ${optionFields[i]}${sep}`);
  }
  out.push(`      },`);
  out.push(`    );`);
  out.push(`    if (${respVar}.status() !== 200) {`);
  out.push(
    `      try { console.error('Witness response body:', await ${respVar}.text()); } catch {}`,
  );
  out.push(`    }`);
  out.push(
    `    await attachEvidenceOnFailure(testInfo, ${respVar}, { operationId: ${JSON.stringify(w.operationId)}, method: ${JSON.stringify(w.method.toUpperCase())}, url: witnessUrl, headers, expectedStatus: 200 });`,
  );
  out.push(`    expect(${respVar}.status()).toBe(200);`);
  out.push(`  }`);
  return out;
}

/**
 * Re-indent a block of pre-rendered lines by prepending `extra` to
 * every non-empty line. Used by callers (the template emitter) that
 * embed shared-rendered blocks inside a deeper outer scope than the
 * per-endpoint emitter assumes.
 */
export function reindent(lines: readonly string[], extra: string): string[] {
  return lines.map((l) => (l.length === 0 ? l : extra + l));
}
