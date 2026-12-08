import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * RV_SKIP_FIXTURE_PROVISIONING=1 skips the unsecured/secured global setup's
 * runtime-key fixtures (#843). scripts/e2e/run-oca.sh sets it for the
 * end-of-run phase: the cluster is then in RECOVERING mode, where deploying
 * the fixture BPMN and starting instances fails and would abort the run, and
 * the restore and mode operations take no resource keys anyway.
 */
describe('global-setup: RV_SKIP_FIXTURE_PROVISIONING', () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.RV_SKIP_FIXTURE_PROVISIONING;
    process.env.RV_PROFILE = 'unsecured';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.RV_SKIP_FIXTURE_PROVISIONING;
    delete process.env.RV_PROFILE;
  });

  it('makes no request and says it skipped the fixtures', async () => {
    process.env.RV_SKIP_FIXTURE_PROVISIONING = '1';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { default: globalSetup } = await import(
      '../../request-validation/templates/support/global-setup.js'
    );
    await globalSetup();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'RV_SKIP_FIXTURE_PROVISIONING',
    );
  });

  // The switch applies to every profile, rbac included: its setup creates the
  // probe principals, roles and grants, which recovery mode refuses too.
  it('skips the rbac setup as well, making no request', async () => {
    process.env.RV_SKIP_FIXTURE_PROVISIONING = '1';
    process.env.RV_PROFILE = 'rbac';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { default: globalSetup } = await import(
      '../../request-validation/templates/support/global-setup.js'
    );
    await globalSetup();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'RV_SKIP_FIXTURE_PROVISIONING',
    );
  });

  it('does not skip without the switch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no server in this test')));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { default: globalSetup } = await import(
      '../../request-validation/templates/support/global-setup.js'
    );
    // Provisioning itself fails here (no fixture files, no server); only that
    // it was attempted rather than skipped matters.
    await globalSetup().catch(() => undefined);
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).not.toContain(
      'RV_SKIP_FIXTURE_PROVISIONING',
    );
  });
});
