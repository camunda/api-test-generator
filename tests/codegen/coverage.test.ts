import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  buildCoverage,
  reconcileCoverageWithEmittedSpecs,
} from '../../materializer/src/coverage.ts';

/**
 * Coverage extractor unit tests (#331 / PR #332).
 *
 * These lock in three behaviours that are easy to break by a rename or
 * a default-flip and have no upstream test guarding them:
 *
 *  1. `suppressesFeatureTest: false` on the ABox is honoured (the
 *     reader's property name and the schema field name must agree).
 *  2. Omitting `suppressesFeatureTest` defaults to suppressing.
 *  3. `prereqChain` steps are excluded — only `invoke` / `observe`
 *     step kinds contribute to the suppression set. This is the
 *     closed taxonomy declared in `scenarioTemplateSchema.ts`.
 */
describe('buildCoverage (#331)', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-'));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function writeScenario(
    templateScenariosRootDir: string,
    templateName: string,
    subjectName: string,
    steps: Array<{ kind: string; operationId?: string }>,
  ) {
    const dir = path.join(templateScenariosRootDir, templateName);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${subjectName}.json`),
      JSON.stringify({
        templateName,
        subjectName,
        subjectKind: 'Entity',
        scenario: { steps },
      }),
    );
  }

  test('default (no ABox) treats every template as suppressing', async () => {
    const root = path.join(tmp, 'scenarios', 'templates');
    await writeScenario(root, 'EntityLifecycle', 'User', [
      { kind: 'invoke', operationId: 'createUser' },
      { kind: 'observe', operationId: 'getUser' },
    ]);

    const result = await buildCoverage({
      templateScenariosRootDir: root,
      templatesAboxPath: undefined,
      templateNames: ['EntityLifecycle'],
    });

    expect([...result.suppressedOpIds].sort()).toEqual(['createUser', 'getUser']);
  });

  test('suppressesFeatureTest: false on the ABox excludes that template from suppression', async () => {
    const root = path.join(tmp, 'scenarios', 'templates');
    await writeScenario(root, 'EntityLifecycle', 'User', [
      { kind: 'invoke', operationId: 'createUser' },
    ]);
    await writeScenario(root, 'SmokeTemplate', 'Tenant', [
      { kind: 'invoke', operationId: 'createTenant' },
    ]);

    const aboxPath = path.join(tmp, 'scenario-templates.json');
    await fs.writeFile(
      aboxPath,
      JSON.stringify({
        templates: [
          { name: 'EntityLifecycle' }, // default → true
          { name: 'SmokeTemplate', suppressesFeatureTest: false }, // explicit opt-out
        ],
      }),
    );

    const result = await buildCoverage({
      templateScenariosRootDir: root,
      templatesAboxPath: aboxPath,
      templateNames: ['EntityLifecycle', 'SmokeTemplate'],
    });

    expect(result.suppressedOpIds.has('createUser')).toBe(true);
    expect(result.suppressedOpIds.has('createTenant')).toBe(false);
  });

  test('only invoke and observe steps contribute — prereqChain is scaffolding', async () => {
    const root = path.join(tmp, 'scenarios', 'templates');
    await writeScenario(root, 'EntityLifecycle', 'User', [
      { kind: 'prereqChain', operationId: 'createTenant' }, // excluded
      { kind: 'invoke', operationId: 'createUser' },
      { kind: 'observe', operationId: 'getUser' },
    ]);

    const result = await buildCoverage({
      templateScenariosRootDir: root,
      templatesAboxPath: undefined,
      templateNames: ['EntityLifecycle'],
    });

    expect([...result.suppressedOpIds].sort()).toEqual(['createUser', 'getUser']);
    expect(result.suppressedOpIds.has('createTenant')).toBe(false);
  });

  test('templates not present in the buildCoverage templateNames option are skipped (no spec emitted, no coverage claimed)', async () => {
    const root = path.join(tmp, 'scenarios', 'templates');
    await writeScenario(root, 'UnwiredTemplate', 'Thing', [
      { kind: 'invoke', operationId: 'doThing' },
    ]);

    const result = await buildCoverage({
      templateScenariosRootDir: root,
      templatesAboxPath: undefined,
      templateNames: [], // not wired
    });

    expect(result.suppressedOpIds.size).toBe(0);
    expect(result.entries).toEqual([]);
  });
});

/**
 * Template coverage must only claim a lifecycle spec that was actually
 * written (#854 review). Coverage is computed from the planner's template
 * scenarios BEFORE emission and suppresses the covered operations' feature
 * specs; if a lifecycle file then fails to emit, those operations had no
 * test at all yet still counted as covered, so they never reached
 * `unmappedOperations`. Reconciling against the files on disk drops them from
 * coverage, so the summary reports them as unmapped.
 */
describe('reconcileCoverageWithEmittedSpecs (#854 review)', () => {
  let suiteDir: string;

  beforeEach(async () => {
    suiteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-reconcile-'));
  });

  afterEach(async () => {
    await fs.rm(suiteDir, { recursive: true, force: true });
  });

  const entry = (operationId: string, subject: string) => ({
    operationId,
    template: 'EntityLifecycle',
    appliesToKind: 'Entity',
    aboxRow: subject,
    stepKind: 'invoke' as const,
    emittedSpec: path.join('templates', 'EntityLifecycle', `${subject}.lifecycle.spec.ts`),
  });

  async function writeSpec(subject: string) {
    const dir = path.join(suiteDir, 'templates', 'EntityLifecycle');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${subject}.lifecycle.spec.ts`), '// spec');
  }

  test('drops entries whose lifecycle spec was not written and recomputes the suppressed set', async () => {
    await writeSpec('User');
    const coverage = {
      entries: [
        entry('createUser', 'User'),
        entry('createGroup', 'Group'),
        entry('getGroup', 'Group'),
      ],
      suppressedOpIds: new Set(['createUser', 'createGroup', 'getGroup']),
    };
    const { coverage: reconciled, dropped } = await reconcileCoverageWithEmittedSpecs(
      coverage,
      suiteDir,
    );
    expect(reconciled.entries.map((e) => e.operationId)).toEqual(['createUser']);
    expect([...reconciled.suppressedOpIds]).toEqual(['createUser']);
    expect(dropped.map((e) => e.operationId)).toEqual(['createGroup', 'getGroup']);
  });

  test('keeps an operation covered when another of its lifecycle specs exists', async () => {
    await writeSpec('User');
    const coverage = {
      entries: [entry('getTenant', 'Group'), entry('getTenant', 'User')],
      suppressedOpIds: new Set(['getTenant']),
    };
    const { coverage: reconciled, dropped } = await reconcileCoverageWithEmittedSpecs(
      coverage,
      suiteDir,
    );
    expect([...reconciled.suppressedOpIds]).toEqual(['getTenant']);
    expect(dropped).toHaveLength(1);
  });

  test('changes nothing when every lifecycle spec exists', async () => {
    await writeSpec('User');
    const coverage = {
      entries: [entry('createUser', 'User')],
      suppressedOpIds: new Set(['createUser']),
    };
    const { coverage: reconciled, dropped } = await reconcileCoverageWithEmittedSpecs(
      coverage,
      suiteDir,
    );
    expect(reconciled.entries).toEqual(coverage.entries);
    expect(dropped).toEqual([]);
  });
});
