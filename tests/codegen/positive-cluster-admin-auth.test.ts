import type { RequestStep } from 'path-analyser/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderInlineStepLines } from '../../materializer/src/playwright/stepRenderer.ts';

/**
 * Positive-suite cluster-admin credentials (#544).
 *
 * Operations whose path item overrides `servers` (the Orchestration Cluster
 * REST API's `/cluster/v2/*` operations) sit behind a separate Basic
 * credential chain that rejects the regular admin credentials. The positive
 * suite already routes them to the API root (`buildBaseUrl(true)`); these
 * tests pin that it also sends the cluster-admin credential set for them, and
 * only for them.
 */

function step(serverOverride?: string): RequestStep {
  return {
    operationId: serverOverride === undefined ? 'getTopology' : 'getClusterTopology',
    method: 'get',
    pathTemplate: serverOverride === undefined ? '/topology' : '/cluster/v2/topology',
    ...(serverOverride === undefined ? {} : { serverOverride }),
    expect: { status: 200 },
  };
}

describe('renderInlineStepLines — auth header choice follows the server override', () => {
  it('emits cluster-admin auth for a step whose operation overrides servers', () => {
    const out = renderInlineStepLines({
      step: step('{schema}://{host}:{port}'),
      idx: 0,
      varName: 'resp1',
      urlExpr: "'/cluster/v2/topology'",
      method: 'get',
    }).join('\n');
    expect(out).toContain('const headers = await authHeaders({ clusterAdmin: true });');
    expect(out).not.toContain('await authHeaders();');
  });

  it('emits the regular auth for a step without a server override', () => {
    const out = renderInlineStepLines({
      step: step(),
      idx: 0,
      varName: 'resp1',
      urlExpr: "'/topology'",
      method: 'get',
    }).join('\n');
    expect(out).toContain('const headers = await authHeaders();');
    expect(out).not.toContain('clusterAdmin');
  });

  it('treats an empty-string override as an override (servers[].url may be relative)', () => {
    const out = renderInlineStepLines({
      step: step(''),
      idx: 0,
      varName: 'resp1',
      urlExpr: "'/cluster/v2/topology'",
      method: 'get',
    }).join('\n');
    expect(out).toContain('authHeaders({ clusterAdmin: true })');
  });
});

const ENV_KEYS = [
  'BEARER_TOKEN',
  'CLUSTER_ADMIN_BASIC_AUTH_USER',
  'CLUSTER_ADMIN_BASIC_AUTH_PASSWORD',
] as const;

describe('positive support env.ts — authHeaders({ clusterAdmin })', () => {
  beforeEach(() => {
    vi.resetModules();
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    vi.restoreAllMocks();
  });

  async function load() {
    return import('../../materializer/src/playwright/support/env.ts');
  }

  it('returns cluster-admin Basic when both CLUSTER_ADMIN_BASIC_AUTH_* are set', async () => {
    process.env.CLUSTER_ADMIN_BASIC_AUTH_USER = 'cluster-operator';
    process.env.CLUSTER_ADMIN_BASIC_AUTH_PASSWORD = 'cluster-secret';
    const { authHeaders } = await load();
    const encoded = Buffer.from('cluster-operator:cluster-secret').toString('base64');
    expect(await authHeaders({ clusterAdmin: true })).toEqual({
      Authorization: `Basic ${encoded}`,
    });
  });

  it('never sends the regular BEARER_TOKEN to the cluster-admin chain', async () => {
    process.env.BEARER_TOKEN = 'tok123';
    const { authHeaders } = await load();
    expect(await authHeaders({ clusterAdmin: true })).toEqual({});
  });

  it('returns {} and warns once when only one CLUSTER_ADMIN_BASIC_AUTH_* var is set', async () => {
    process.env.CLUSTER_ADMIN_BASIC_AUTH_USER = 'cluster-operator';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { authHeaders } = await load();
    expect(await authHeaders({ clusterAdmin: true })).toEqual({});
    expect(await authHeaders({ clusterAdmin: true })).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('partial credential is ignored');
  });

  it('keeps the regular chain unchanged: Bearer when set, cluster-admin creds never leak in', async () => {
    process.env.BEARER_TOKEN = 'tok123';
    process.env.CLUSTER_ADMIN_BASIC_AUTH_USER = 'cluster-operator';
    process.env.CLUSTER_ADMIN_BASIC_AUTH_PASSWORD = 'cluster-secret';
    const { authHeaders } = await load();
    expect(await authHeaders()).toEqual({ Authorization: 'Bearer tok123' });
    expect(await authHeaders({ clusterAdmin: false })).toEqual({ Authorization: 'Bearer tok123' });
  });
});
