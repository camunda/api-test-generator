/**
 * `useRoot: true` builds against the bare API root (`API_ROOT_URL`, no
 * version segment) instead of the default `/v2` base — for operations whose
 * OpenAPI path item overrides `servers` (see `RequestStep.serverOverride`),
 * e.g. the Orchestration Cluster REST API's cluster-admin operations,
 * served at `{host}:{port}/cluster/v2/...` outside the document's `/v2`
 * base.
 *
 * When `API_ROOT_URL` isn't set, fall back to `API_BASE_URL` with a
 * trailing `/v2` stripped rather than a hardcoded default — a setup that
 * only sets `API_BASE_URL` against a non-default host (the pre-existing
 * contract) would otherwise silently route cluster-admin requests to
 * `localhost` instead.
 */
export function buildBaseUrl(useRoot = false): string {
  if (useRoot) {
    return (
      process.env.API_ROOT_URL ||
      process.env.API_BASE_URL?.replace(/\/v2\/?$/, '') ||
      'http://localhost:8080'
    );
  }
  return process.env.API_BASE_URL || 'http://localhost:8080/v2';
}

let clusterAdminPartialCredsWarned = false;

/**
 * Basic header for the cluster-admin credential chain (`/cluster/v2/*`,
 * #544): a separate credential set that rejects the regular admin
 * credentials and ignores the unprotected-API toggle. Sent only when both
 * `CLUSTER_ADMIN_BASIC_AUTH_USER` and `_PASSWORD` are set; a partial
 * credential is ignored with a one-time warning, matching the
 * request-validation suite's `clusterAdminAuthHeaders()`.
 */
function clusterAdminAuthHeaders(): Record<string, string> {
  const username = process.env.CLUSTER_ADMIN_BASIC_AUTH_USER || undefined;
  const password = process.env.CLUSTER_ADMIN_BASIC_AUTH_PASSWORD || undefined;
  if (username && password) {
    return {
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
    };
  }
  if ((username || password) && !clusterAdminPartialCredsWarned) {
    clusterAdminPartialCredsWarned = true;
    console.warn(
      '[auth] Only one of CLUSTER_ADMIN_BASIC_AUTH_USER / CLUSTER_ADMIN_BASIC_AUTH_PASSWORD is set — Basic auth requires both. The partial credential is ignored.',
    );
  }
  return {};
}

/**
 * `clusterAdmin: true` selects the cluster-admin credential set; the emitter
 * passes it for every request on the cluster-admin base (see
 * `authHeadersCall` in the materializer's stepRenderer). The regular
 * `BEARER_TOKEN` is never sent to that chain.
 */
export async function authHeaders(
  options: { clusterAdmin?: boolean } = {},
): Promise<Record<string, string>> {
  if (options.clusterAdmin) return clusterAdminAuthHeaders();
  // Do not set Content-Type here; request options (data vs multipart) will determine it.
  const bearer = process.env.BEARER_TOKEN;
  if (bearer) return { Authorization: `Bearer ${bearer}` };
  return {};
}

/**
 * Read an integer from an env var, for a `clientMintedFixtures` entry of
 * `type: "integer"` (#843: the backup id the restore test sends, which the
 * server rejects as a string). Fails with the variable's name when it is
 * unset or not an integer, instead of sending `null` and getting a 400.
 */
export function integerFromEnv(name: string): number {
  const raw = process.env[name];
  // Plain decimal digits only (surrounding whitespace allowed): Number() alone
  // would also read hex, binary and exponent forms ('0x10', '0b11', '1e3').
  const trimmed = raw?.trim() ?? '';
  const value = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be set to an integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}
