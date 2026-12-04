import type { QueryParamValue, RequiredQueryParameter } from './types.js';

/**
 * Required query parameters for positive scenarios (#843).
 *
 * A value comes from `configs/<config>/request-defaults.json` →
 * `queryParameters.<operationId>.<name>`:
 *   - a string, number or boolean: sent as is;
 *   - `{ "now": "<ISO-8601 duration>" }`: the moment the test runs plus that
 *     offset (`-P1D`, `PT1H`), sent as an ISO-8601 timestamp, or as epoch
 *     milliseconds when the parameter is an integer. Computed at run time, so
 *     a date window brackets the data the run itself creates and the
 *     generated code stays deterministic.
 * Without a configured value, an enum parameter gets its first value. Any
 * other required parameter is reported as missing.
 */

const DURATION_RE = /^([+-])?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/**
 * Parse a signed ISO-8601 duration limited to days, hours, minutes and
 * seconds (years and months have no fixed length) into milliseconds.
 * Returns undefined for anything else, including an empty `P`/`PT`.
 */
export function parseDurationOffsetMs(input: string): number | undefined {
  const m = DURATION_RE.exec(input);
  if (!m) return undefined;
  const [, sign, d, h, min, sec] = m;
  if (d === undefined && h === undefined && min === undefined && sec === undefined)
    return undefined;
  // A bare `T` with no time part (`P1DT`) is not a valid duration.
  if (input.includes('T') && h === undefined && min === undefined && sec === undefined) {
    return undefined;
  }
  const ms =
    Number(d ?? 0) * 86_400_000 +
    Number(h ?? 0) * 3_600_000 +
    Number(min ?? 0) * 60_000 +
    Number(sec ?? 0) * 1_000;
  return sign === '-' ? -ms : ms;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function configuredValue(
  opId: string,
  param: RequiredQueryParameter,
  raw: unknown,
): QueryParamValue {
  const where = `request-defaults.json queryParameters.${opId}.${param.name}`;
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return { kind: 'literal', value: String(raw) };
  }
  if (isRecord(raw) && Object.keys(raw).length === 1 && typeof raw.now === 'string') {
    const offsetMs = parseDurationOffsetMs(raw.now);
    if (offsetMs === undefined) {
      throw new Error(
        `${where}: "now" must be an ISO-8601 duration in days, hours, minutes or seconds (e.g. "-P1D", "PT1H"), got ${JSON.stringify(raw.now)}.`,
      );
    }
    const as = param.type === 'integer' || param.type === 'number' ? 'epochMillis' : 'iso';
    return { kind: 'now', offsetMs, as };
  }
  throw new Error(
    `${where}: expected a string, number, boolean or { "now": "<ISO-8601 duration>" }, got ${JSON.stringify(raw)}.`,
  );
}

export function resolveRequiredQueryParams(
  opId: string,
  params: readonly RequiredQueryParameter[] | undefined,
  configured: Record<string, unknown> | undefined,
): { queryParams: { name: string; value: QueryParamValue }[]; missing: string[] } {
  const required = params ?? [];
  // A configured name the operation does not require is stale or a typo:
  // fail rather than silently ignore it.
  const requiredNames = new Set(required.map((p) => p.name));
  for (const name of Object.keys(configured ?? {})) {
    if (!requiredNames.has(name)) {
      throw new Error(
        `request-defaults.json queryParameters.${opId}.${name}: ${opId} has no required query parameter "${name}".`,
      );
    }
  }
  const queryParams: { name: string; value: QueryParamValue }[] = [];
  const missing: string[] = [];
  for (const param of required) {
    if (configured && Object.hasOwn(configured, param.name)) {
      queryParams.push({
        name: param.name,
        value: configuredValue(opId, param, configured[param.name]),
      });
    } else if (param.enum && param.enum.length > 0) {
      queryParams.push({ name: param.name, value: { kind: 'literal', value: param.enum[0] } });
    } else {
      missing.push(param.name);
    }
  }
  return { queryParams, missing };
}
