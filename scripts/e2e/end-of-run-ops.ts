// Turns configs/<config>/end-of-run.json into the Playwright --grep patterns
// scripts/e2e/run-oca.sh uses to keep these operations out of the normal run
// and to run them, one group or one operation at a time, at the end (#843).
// configs/camunda-oca/regression-invariants.test.ts checks the patterns against
// the generated suites, so the script and the check share this one definition.
//
// CLI (plain `node`, type stripping):
//   node scripts/e2e/end-of-run-ops.ts <configDir> pattern <group...>   one regex for the groups' operations
//   node scripts/e2e/end-of-run-ops.ts <configDir> list <group>         the group's operation ids, one per line
//   node scripts/e2e/end-of-run-ops.ts <configDir> pattern-op <operationId>
//   node scripts/e2e/end-of-run-ops.ts <configDir> restores                     operation ids with `restore: true`
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const END_OF_RUN_GROUPS = ['processing', 'recovering'] as const;
export type EndOfRunGroup = (typeof END_OF_RUN_GROUPS)[number];

export interface EndOfRunEntry {
  operationId: string;
  reason: string;
  /** Restores the cluster (back to PROCESSING): the script gives it its own backup and RECOVERING cycle. */
  restore?: boolean;
}
export type EndOfRunOps = Record<EndOfRunGroup, EndOfRunEntry[]>;

function isEntry(v: unknown): v is EndOfRunEntry {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof Reflect.get(v, 'operationId') === 'string' &&
    typeof Reflect.get(v, 'reason') === 'string' &&
    ['undefined', 'boolean'].includes(typeof Reflect.get(v, 'restore'))
  );
}

export function loadEndOfRunOps(configDir: string): EndOfRunOps {
  const path = join(configDir, 'end-of-run.json');
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof raw !== 'object' || raw === null) throw new Error(`${path}: expected an object`);
  const out: EndOfRunOps = { processing: [], recovering: [] };
  for (const group of END_OF_RUN_GROUPS) {
    const entries: unknown = Reflect.get(raw, group) ?? [];
    if (!Array.isArray(entries) || !entries.every(isEntry)) {
      throw new Error(`${path}: "${group}" must be a list of { operationId, reason }`);
    }
    out[group] = entries;
  }
  const seen = new Set<string>();
  for (const group of END_OF_RUN_GROUPS) {
    for (const e of out[group]) {
      if (seen.has(e.operationId)) throw new Error(`${path}: ${e.operationId} is listed twice`);
      seen.add(e.operationId);
    }
  }
  return out;
}

/**
 * A regex matching the Playwright titles of these operations' tests, and no
 * other test. Positive titles are `feature-1 - <op> - base (1)` /
 * `variant-2 - <op> - …`; negative ones are `<op> - <scenario>` or
 * `<op>__<kind>__…`; Playwright matches against the title path joined by
 * spaces. The operation id between a space (or the start) and ` - ` or `__`
 * matches it exactly, so `restore` does not match `restoreAsClusterAdmin` or
 * `getRestoreStatus`.
 */
export function titlePattern(operationIds: readonly string[]): string {
  if (operationIds.length === 0) throw new Error('titlePattern: no operations');
  for (const id of operationIds) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(id))
      throw new Error(`titlePattern: unexpected operationId ${id}`);
  }
  return `(^|\\s)(${operationIds.join('|')})(\\s-\\s|__)`;
}

export function groupOperationIds(ops: EndOfRunOps, groups: readonly EndOfRunGroup[]): string[] {
  return groups.flatMap((g) => ops[g].map((e) => e.operationId));
}

function isGroup(v: string): v is EndOfRunGroup {
  return END_OF_RUN_GROUPS.some((g) => g === v);
}

function main(argv: string[]): void {
  const [configDir, command, ...rest] = argv;
  if (!configDir || !command)
    throw new Error('usage: end-of-run-ops.ts <configDir> <pattern|list|pattern-op|restores> …');
  const ops = loadEndOfRunOps(configDir);
  if (command === 'pattern' || command === 'list') {
    const groups = rest.filter(isGroup);
    if (groups.length !== rest.length || groups.length === 0) {
      throw new Error(
        `expected group names (${END_OF_RUN_GROUPS.join(', ')}), got: ${rest.join(' ')}`,
      );
    }
    const ids = groupOperationIds(ops, groups);
    // An empty group prints nothing: run-oca.sh treats an empty pattern as
    // "nothing to hold back", rather than failing before its EXIT trap is set.
    if (ids.length === 0) {
      process.stdout.write('\n');
      return;
    }
    process.stdout.write(command === 'list' ? `${ids.join('\n')}\n` : `${titlePattern(ids)}\n`);
    return;
  }
  if (command === 'pattern-op') {
    const [id] = rest;
    if (!id || !groupOperationIds(ops, END_OF_RUN_GROUPS).includes(id)) {
      throw new Error(`pattern-op: ${id ?? '(none)'} is not in end-of-run.json`);
    }
    process.stdout.write(`${titlePattern([id])}\n`);
    return;
  }
  if (command === 'restores') {
    const ids = END_OF_RUN_GROUPS.flatMap((g) =>
      ops[g].filter((e) => e.restore).map((e) => e.operationId),
    );
    process.stdout.write(ids.length ? `${ids.join('\n')}\n` : '');
    return;
  }
  throw new Error(`unknown command ${command}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
