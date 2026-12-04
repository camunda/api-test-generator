import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitTemplateSuites } from '../../materializer/src/playwright/templateEmitter.ts';

/**
 * A lifecycle template file that fails to emit is skipped, as before, but the
 * failure goes to the caller's `onError` so the materializer can report it with
 * the feature and variant failures (#854 review). Without `onError` the
 * previous warn-and-skip stays.
 */
describe('emitTemplateSuites: per-file errors reach onError', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'template-errors-'));
    await fs.mkdir(path.join(tmp, 'scenarios'));
    await fs.writeFile(path.join(tmp, 'scenarios', 'Broken.json'), '{ not json');
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('passes the file and error to onError and writes no spec for it', async () => {
    const onError = vi.fn();
    const written = await emitTemplateSuites({
      scenariosDir: path.join(tmp, 'scenarios'),
      outDir: path.join(tmp, 'out'),
      globalContextSeeds: [],
      onError,
    });
    expect(written).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBe('Broken.json');
    expect(onError.mock.calls[0][1]).toBeInstanceOf(Error);
  });

  it('keeps the plain warning when no onError is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await emitTemplateSuites({
      scenariosDir: path.join(tmp, 'scenarios'),
      outDir: path.join(tmp, 'out'),
      globalContextSeeds: [],
    });
    expect(warn.mock.calls[0]?.[0]).toBe('Skipping template file (parse/emission failed):');
    expect(warn.mock.calls[0]?.[1]).toBe('Broken.json');
  });
});
