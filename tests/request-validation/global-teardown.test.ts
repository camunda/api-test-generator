import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression coverage for `global-teardown.ts` (#614's review) — cancels the
 * process instances `global-setup.ts`'s runtime-key provisioning created for
 * a SUCCESSFUL run, which otherwise left them (and the job under the
 * service-task one) running on the broker forever.
 *
 * Guards locked in here:
 *   1. reads the recorded process instance keys, cancels each one, and
 *      removes the state file afterward;
 *   2. is a true no-op (no fetch calls at all) when the state file doesn't
 *      exist — the `rbac` profile, or a config without these BPMN fixtures,
 *      never created anything for global-setup.ts to record;
 *   3. is a no-op when the state file records an empty array;
 *   4. a cancellation that doesn't succeed (non-2xx, not 404) is NOT treated
 *      as cleaned up — teardown throws (fails the run's exit code) and
 *      rewrites the state file with only the still-outstanding key(s),
 *      rather than swallowing the failure and deleting the file anyway;
 *   5. only ENOENT (the file genuinely doesn't exist) is a no-op — a
 *      present-but-corrupted/unreadable/wrong-shape file throws instead of
 *      being treated identically to "nothing recorded" (#614's review
 *      discussion).
 */

let readFileMock: ReturnType<typeof vi.fn>;
let writeFileMock: ReturnType<typeof vi.fn>;
let renameMock: ReturnType<typeof vi.fn>;
let rmMock: ReturnType<typeof vi.fn>;

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: vi.fn(),
      writeFile: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      rm: vi.fn(async () => undefined),
    },
  };
});

beforeEach(async () => {
  vi.resetModules();
  const fs = await import('node:fs');
  readFileMock = vi.mocked(fs.promises.readFile);
  writeFileMock = vi.mocked(fs.promises.writeFile);
  renameMock = vi.mocked(fs.promises.rename);
  rmMock = vi.mocked(fs.promises.rm);
  readFileMock.mockReset();
  writeFileMock.mockReset().mockResolvedValue(undefined);
  renameMock.mockReset().mockResolvedValue(undefined);
  rmMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function loadGlobalTeardown() {
  const mod = await import('../../request-validation/templates/support/global-teardown.js');
  return mod.default;
}

describe('globalTeardown', () => {
  // scripts/e2e/run-oca.sh's end-of-run pass (#843) runs with the cluster in
  // RECOVERING mode and sets RV_SKIP_FIXTURE_PROVISIONING=1. Cancelling the
  // normal pass's leftover instances there fails (nothing is processed), so
  // teardown must leave them, and the state file, for a later run.
  it('does nothing under RV_SKIP_FIXTURE_PROVISIONING=1, keeping the state file', async () => {
    process.env.RV_SKIP_FIXTURE_PROVISIONING = '1';
    try {
      readFileMock.mockResolvedValue(JSON.stringify(['PI-LEFTOVER']));
      const fetchMock = vi.fn(async () => new Response('{}', { status: 503 }));
      vi.stubGlobal('fetch', fetchMock);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      const globalTeardown = await loadGlobalTeardown();
      await expect(globalTeardown()).resolves.toBeUndefined();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(readFileMock).not.toHaveBeenCalled();
      expect(writeFileMock).not.toHaveBeenCalled();
      expect(renameMock).not.toHaveBeenCalled();
      expect(rmMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.RV_SKIP_FIXTURE_PROVISIONING;
    }
  });

  it('cancels every recorded process instance and removes the state file', async () => {
    readFileMock.mockResolvedValue(JSON.stringify(['PI-USERTASK', 'PI-SERVICE']));
    const cancelledKeys: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const match = /\/v2\/process-instances\/([^/]+)\/cancellation$/.exec(String(input));
        if (match) {
          cancelledKeys.push(match[1]);
          return new Response('{}', { status: 200 });
        }
        throw new Error(`unexpected fetch: ${String(input)}`);
      }),
    );

    const globalTeardown = await loadGlobalTeardown();
    await globalTeardown();

    expect(cancelledKeys.sort()).toEqual(['PI-SERVICE', 'PI-USERTASK']);
    expect(rmMock).toHaveBeenCalledTimes(1);
  });

  it('makes no fetch calls when the state file is missing', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const globalTeardown = await loadGlobalTeardown();
    await globalTeardown();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(rmMock).not.toHaveBeenCalled();
  });

  it('makes no fetch calls when the state file records an empty array', async () => {
    readFileMock.mockResolvedValue('[]');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const globalTeardown = await loadGlobalTeardown();
    await globalTeardown();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws and retains only the still-outstanding key when one cancellation fails', async () => {
    readFileMock.mockResolvedValue(JSON.stringify(['PI-OK', 'PI-FAILS']));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const match = /\/v2\/process-instances\/([^/]+)\/cancellation$/.exec(String(input));
        const key = match?.[1];
        if (key === 'PI-OK') return new Response('{}', { status: 200 });
        if (key === 'PI-FAILS') return new Response('boom', { status: 500 });
        throw new Error(`unexpected fetch: ${String(input)}`);
      }),
    );

    const globalTeardown = await loadGlobalTeardown();
    await expect(globalTeardown()).rejects.toThrow(/failed to cancel 1 process instance/);

    // The state file is rewritten with only the key that's still
    // outstanding, not deleted — a future teardown/retry has it to act on.
    // Via a temp file + rename (atomic), not a direct write — this record
    // is the only retry path for PI-FAILS, so a truncated direct write
    // would itself turn the transient cancellation failure into a
    // permanent, untracked leak (#614's review discussion).
    expect(writeFileMock).toHaveBeenCalledWith(
      expect.stringMatching(/\.tmp$/),
      JSON.stringify(['PI-FAILS']),
      'utf8',
    );
    const [tmpPath] = writeFileMock.mock.calls[0];
    expect(renameMock).toHaveBeenCalledWith(tmpPath, expect.not.stringMatching(/\.tmp$/));
    expect(rmMock).not.toHaveBeenCalled();
  });

  it('treats a 404 (already gone) as successfully cleaned up', async () => {
    readFileMock.mockResolvedValue(JSON.stringify(['PI-ALREADY-GONE']));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404 })),
    );

    const globalTeardown = await loadGlobalTeardown();
    await globalTeardown();

    expect(rmMock).toHaveBeenCalledTimes(1);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('throws on a present-but-corrupted state file, rather than treating it as nothing recorded', async () => {
    readFileMock.mockResolvedValue('{not valid json');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const globalTeardown = await loadGlobalTeardown();
    await expect(globalTeardown()).rejects.toThrow(/couldn't be read/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a state file with an unexpected shape (not a string array)', async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ not: 'an array' }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const globalTeardown = await loadGlobalTeardown();
    await expect(globalTeardown()).rejects.toThrow(/couldn't be read/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws on a non-ENOENT read error (e.g. a permission error), not just a corrupted file', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const globalTeardown = await loadGlobalTeardown();
    await expect(globalTeardown()).rejects.toThrow(/couldn't be read/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
