import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  getActiveConfigDir,
  getPlaywrightSuiteDir,
  getRequestValidationSuiteDir,
  getSdkOutDir,
} from '../../path-analyser/src/configResolver.ts';

/**
 * Class-of-defect guard test (PR #89 review comment 2).
 *
 * The emitter declares `ctx` as `Record<string, unknown>` rather than
 * `Record<string, any>` to keep the generated suite biome-clean
 * (`noExplicitAny` is escalated to error). The reviewer's concern was that
 * `unknown` would break any consumer who runs `tsc --strict` over the
 * emitted suite — particularly the `ctx.<param>Var || '${param}'` URL
 * fallback pattern, which is a truthy-context use of an `unknown` value.
 *
 * `||`/`&&`/`??` are in fact permitted on `unknown` in TS, and template
 * `${expr}` slots accept any expression, so the current emit shape
 * typechecks under `strict: true`. This test pins that contract: any
 * future emitter change that produces a pattern requiring narrowing
 * (e.g. arithmetic, member access, or call on an `unknown` ctx value)
 * will trip `tsc` here regardless of which specific operation site
 * regressed.
 *
 * Both generators ship a strict-mode `tsconfig.json` alongside their
 * output; we invoke `tsc --noEmit` against each.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

interface Suite {
  label: string;
  tsconfig: string;
}

/**
 * The c8ctl suite exists only when the active config enables the
 * `playwright-c8ctl` target (camunda-oca); camunda-hub does not generate it.
 * When it is enabled, a missing output still fails the test.
 */
function c8ctlTargetEnabled(): boolean {
  const file = path.join(getActiveConfigDir(REPO_ROOT), 'codegen', 'emitters.json');
  if (!existsSync(file)) return false;
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  return (
    typeof parsed === 'object' &&
    parsed !== null &&
    'emitters' in parsed &&
    Array.isArray(parsed.emitters) &&
    parsed.emitters.includes('playwright-c8ctl')
  );
}

const SUITES: readonly Suite[] = [
  {
    label: 'path-analyser',
    tsconfig: path.join(getPlaywrightSuiteDir(REPO_ROOT), 'tsconfig.json'),
  },
  // The same scenarios over the c8ctl CLI: also typechecks the vendored
  // transport against Playwright's APIRequestContext/APIResponse types.
  ...(c8ctlTargetEnabled()
    ? [
        {
          label: 'playwright-c8ctl',
          tsconfig: path.join(getSdkOutDir(REPO_ROOT, 'playwright-c8ctl'), 'tsconfig.json'),
        },
      ]
    : []),
  {
    // The request-validation suite is emitted as two parallel self-contained
    // profiles (unsecured/ + secured/), each with its own tsconfig.json. Both
    // must typecheck under strict mode.
    label: 'request-validation (unsecured)',
    tsconfig: path.join(getRequestValidationSuiteDir(REPO_ROOT), 'unsecured', 'tsconfig.json'),
  },
  {
    label: 'request-validation (secured)',
    tsconfig: path.join(getRequestValidationSuiteDir(REPO_ROOT), 'secured', 'tsconfig.json'),
  },
];

describe.each(SUITES)('emitted $label suite typechecks under strict mode', ({
  label,
  tsconfig,
}) => {
  test(`${label}: tsc --noEmit succeeds`, () => {
    if (!existsSync(tsconfig)) {
      throw new Error(
        `${label} suite tsconfig not found at ${tsconfig}. ` +
          `Run \`npm run testsuite:generate && npm run generate:request-validation\` to produce it before running this test.`,
      );
    }
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const result = spawnSync(npx, ['--no-install', 'tsc', '--noEmit', '-p', tsconfig], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    if (result.error) {
      throw new Error(
        `Failed to launch tsc for ${label} suite: ${result.error.message}. ` +
          `Ensure the repo's pinned \`typescript\` is installed (run \`npm ci\`).`,
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `tsc failed for ${label} suite (exit ${result.status === null ? 'null (process did not exit normally)' : result.status}):\n${result.stdout}\n${result.stderr}`,
      );
    }
    expect(result.status).toBe(0);
  }, 120_000);
});
