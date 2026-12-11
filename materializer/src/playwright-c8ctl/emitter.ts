/**
 * Playwright suite over the c8ctl CLI (`--target=playwright-c8ctl`).
 *
 * Runs the same scenarios as the Playwright/REST emitter, through c8ctl's
 * `cluster-api` commands instead of HTTP, to test the CLI end to end against
 * a live cluster. It is not a second renderer: `scaffold`, `emit`, role hooks
 * and config all come from {@link PlaywrightEmitter}. The only differences
 * are in the output:
 *
 *   - each suite imports `test`/`expect` from `support/c8ctl-test` (Playwright's
 *     `test` with the `request` fixture replaced by the c8ctl transport)
 *     instead of from `@playwright/test`;
 *   - `support/` also holds the transport (`c8ctl-transport.ts`,
 *     `c8ctl-test.ts`) and a table of each operation's success status, which
 *     the CLI does not report.
 *
 * Any fix to the Playwright renderer therefore applies to this suite too.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EmitterStrategy } from '@camunda8/emitter-sdk';
import { PlaywrightEmitter } from '../playwright/emitter.js';
import { SUPPORT_DIR_NAME } from '../playwright/materialize-support.js';

export const PLAYWRIGHT_C8CTL_EMITTER_ID = 'playwright-c8ctl';

/** Transport files vendored into `<outDir>/support/`. */
export const C8CTL_SUPPORT_FILES = ['c8ctl-transport.ts', 'c8ctl-test.ts'] as const;

/** Must match `SUCCESS_STATUS_FILE` in support/c8ctl-transport.ts. */
export const C8CTL_SUCCESS_STATUS_FILE = 'c8ctl-success-status.json';
/** Must match `RAW_BODY_FILE` in support/c8ctl-transport.ts. */
export const C8CTL_RAW_BODY_FILE = 'c8ctl-raw-body.json';

/** Matches the `test`/`expect` import both Playwright renderers write. */
const PLAYWRIGHT_TEST_IMPORT =
  /^import \{ ((?:test, expect)|(?:expect, test)) \} from '@playwright\/test';$/m;

/**
 * Point a generated suite's `test`/`expect` import at the c8ctl fixture.
 * `relativePath` is the suite's path under the output directory; it decides
 * how far up `support/` is. Throws when the import is missing, so a change
 * to the Playwright renderer's import line fails generation instead of
 * silently producing an HTTP suite.
 */
export function rewriteTestImport(source: string, relativePath: string): string {
  if (!PLAYWRIGHT_TEST_IMPORT.test(source)) {
    throw new Error(
      `${PLAYWRIGHT_C8CTL_EMITTER_ID}: ${relativePath} has no \`import { test, expect } from '@playwright/test'\` line to point at the c8ctl transport`,
    );
  }
  const depth = relativePath.split(/[\\/]+/).filter(Boolean).length - 1;
  const prefix = depth === 0 ? './' : '../'.repeat(depth);
  return source.replace(
    PLAYWRIGHT_TEST_IMPORT,
    (_line, names: string) => `import { ${names} } from '${prefix}${SUPPORT_DIR_NAME}/c8ctl-test';`,
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

/** operationId → lowest 2xx response code declared in the OpenAPI spec. */
export function successStatusTable(spec: unknown): Record<string, number> {
  const table: Record<string, number> = {};
  if (!isRecord(spec) || !isRecord(spec.paths)) return table;
  for (const item of Object.values(spec.paths)) {
    if (!isRecord(item)) continue;
    for (const [method, op] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method) || !isRecord(op) || typeof op.operationId !== 'string')
        continue;
      if (!isRecord(op.responses)) continue;
      const codes = Object.keys(op.responses)
        .filter((code) => /^2\d\d$/.test(code))
        .map(Number)
        .sort((a, b) => a - b);
      if (codes.length > 0) table[op.operationId] = codes[0];
    }
  }
  return Object.fromEntries(Object.entries(table).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * operationIds whose lowest 2xx response has content but no JSON media type
 * (e.g. `application/octet-stream` downloads): c8ctl prints their bytes raw.
 */
export function rawBodyOperations(spec: unknown): string[] {
  const ops: string[] = [];
  if (!isRecord(spec) || !isRecord(spec.paths)) return ops;
  for (const item of Object.values(spec.paths)) {
    if (!isRecord(item)) continue;
    for (const [method, op] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method) || !isRecord(op) || typeof op.operationId !== 'string')
        continue;
      if (!isRecord(op.responses)) continue;
      const code = Object.keys(op.responses)
        .filter((c) => /^2\d\d$/.test(c))
        .sort()[0];
      const response = code === undefined ? undefined : op.responses[code];
      if (!isRecord(response) || !isRecord(response.content)) continue;
      const types = Object.keys(response.content);
      if (types.length > 0 && !types.some((t) => /[/+]json\b/i.test(t))) ops.push(op.operationId);
    }
  }
  return ops.sort((a, b) => a.localeCompare(b));
}

function supportSourceDir(): string {
  // Same layout as the Playwright support templates: staged next to the
  // compiled module under dist/, read from src/ when running through tsx.
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (here.includes(`${path.sep}dist${path.sep}`)) return path.join(here, 'support-templates');
  return path.join(here, 'support');
}

/**
 * Vendor the transport into `<outDir>/support/` and write the success-status
 * table from the bundled spec. Runs after the Playwright support files are
 * in place.
 */
export async function materializeC8ctlSupport(outDir: string, specFile: string): Promise<void> {
  const destDir = path.join(outDir, SUPPORT_DIR_NAME);
  await fs.mkdir(destDir, { recursive: true });
  const srcDir = supportSourceDir();
  for (const name of C8CTL_SUPPORT_FILES) {
    await fs.copyFile(path.join(srcDir, name), path.join(destDir, name));
  }
  const spec: unknown = JSON.parse(await fs.readFile(specFile, 'utf8'));
  await fs.writeFile(
    path.join(destDir, C8CTL_SUCCESS_STATUS_FILE),
    `${JSON.stringify(successStatusTable(spec), null, 2)}\n`,
    'utf8',
  );
  await fs.writeFile(
    path.join(destDir, C8CTL_RAW_BODY_FILE),
    `${JSON.stringify(rawBodyOperations(spec), null, 2)}\n`,
    'utf8',
  );
}

export const PlaywrightC8ctlEmitter: EmitterStrategy = {
  ...PlaywrightEmitter,
  id: PLAYWRIGHT_C8CTL_EMITTER_ID,
  name: 'Playwright (c8ctl CLI)',
  // The transport maps requests through `c8ctl cluster-api`, which covers
  // the Orchestration Cluster API only.
  supportedConfigs: ['camunda-oca'],
  async emit(collection, ctx) {
    const files = await PlaywrightEmitter.emit(collection, ctx);
    return files.map((file) => ({
      ...file,
      content: rewriteTestImport(file.content, file.relativePath),
    }));
  },
};

/**
 * Emitters whose output is a Playwright suite, and so get the Playwright
 * support files, fixtures, response schemas, role bundles, scenario-template
 * coverage and template suites from the orchestrator.
 */
export function usesPlaywrightRuntime(emitterId: string): boolean {
  return emitterId === PlaywrightEmitter.id || emitterId === PLAYWRIGHT_C8CTL_EMITTER_ID;
}
