import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitCtxSeeding } from '../../materializer/src/playwright/ctxSeeding.ts';
import {
  readClientMintedFixtures,
  renderPlaywrightSuite,
} from '../../materializer/src/playwright/emitter.ts';
import type { EndpointScenarioCollection } from '../../path-analyser/src/types.ts';

/**
 * Typed client-minted fixtures (#843). An env-var fixture was always a
 * string, but some request fields are numbers: `restore` takes
 * `backupIds: int64[]`, and the server rejects the string form with 400
 * ("Request property [backupIds.null] cannot be parsed"). A fixture can now
 * declare `{ "env": "...", "type": "integer" }`; the emitted test then reads
 * it with `integerFromEnv`, which fails clearly when the variable is unset or
 * not an integer.
 */

describe('readClientMintedFixtures', () => {
  it('reads the string form as a string fixture and the object form with its type', () => {
    expect(
      readClientMintedFixtures({
        clientMintedFixtures: {
          emailVar: 'POS_FIXTURE_MEMBER_EMAIL',
          restoreBackupIdVar: { env: 'POS_FIXTURE_RESTORE_BACKUP_ID', type: 'integer' },
        },
      }),
    ).toEqual({
      emailVar: { env: 'POS_FIXTURE_MEMBER_EMAIL', type: 'string' },
      restoreBackupIdVar: { env: 'POS_FIXTURE_RESTORE_BACKUP_ID', type: 'integer' },
    });
  });

  it('fails on a malformed entry, naming it', () => {
    expect(() =>
      readClientMintedFixtures({ clientMintedFixtures: { idVar: { env: 'X', type: 'float' } } }),
    ).toThrow(/clientMintedFixtures\.idVar/);
    expect(() => readClientMintedFixtures({ clientMintedFixtures: { idVar: 42 } })).toThrow(
      /clientMintedFixtures\.idVar/,
    );
  });

  it('returns undefined when there are none', () => {
    expect(readClientMintedFixtures({})).toBeUndefined();
  });
});

describe('emitCtxSeeding: integer fixtures', () => {
  const fixtures = {
    idVar: { env: 'POS_FIXTURE_ID', type: 'integer' as const },
    nameVar: { env: 'POS_FIXTURE_NAME', type: 'string' as const },
  };

  it('reads a seeded integer fixture with integerFromEnv', () => {
    const out = emitCtxSeeding({
      indent: '  ',
      bindings: {},
      seedBindings: ['idVar', 'nameVar'],
      globalContextSeeds: [],
      fixtureEnvByBinding: fixtures,
    }).join('\n');
    expect(out).toContain(`ctx['idVar'] = ctx['idVar'] ?? integerFromEnv("POS_FIXTURE_ID");`);
    expect(out).toContain(
      `ctx['nameVar'] = ctx['nameVar'] ?? (process.env["POS_FIXTURE_NAME"] || seedBinding('nameVar'));`,
    );
  });

  it('reads a literal integer fixture with integerFromEnv', () => {
    const out = emitCtxSeeding({
      indent: '  ',
      bindings: { idVar: '7' },
      seedBindings: [],
      globalContextSeeds: [],
      fixtureEnvByBinding: fixtures,
    }).join('\n');
    expect(out).toContain(`ctx['idVar'] = integerFromEnv("POS_FIXTURE_ID");`);
  });
});

describe('support env.ts integerFromEnv', () => {
  const KEY = 'POS_FIXTURE_TEST_INTEGER';
  beforeEach(() => {
    vi.resetModules();
    delete process.env[KEY];
  });
  afterEach(() => {
    delete process.env[KEY];
  });

  it('returns the integer value', async () => {
    process.env[KEY] = '1001';
    const { integerFromEnv } = await import('../../materializer/src/playwright/support/env.ts');
    expect(integerFromEnv(KEY)).toBe(1001);
  });

  it('accepts surrounding whitespace (a trailing newline from a file)', async () => {
    process.env[KEY] = ' 12\n';
    const { integerFromEnv } = await import('../../materializer/src/playwright/support/env.ts');
    expect(integerFromEnv(KEY)).toBe(12);
  });

  // Number() would read these as integers (16, 1000, 3); only plain decimal
  // digits are an integer here.
  it.each([
    undefined,
    '',
    'abc',
    '1.5',
    '0x10',
    '1e3',
    '0b11',
    '+5',
    '1 2',
  ])('throws for %j, naming the variable', async (value) => {
    if (value !== undefined) process.env[KEY] = value;
    const { integerFromEnv } = await import('../../materializer/src/playwright/support/env.ts');
    expect(() => integerFromEnv(KEY)).toThrow(new RegExp(KEY));
  });
});

describe('renderPlaywrightSuite: integerFromEnv import', () => {
  function collection(seed: string): EndpointScenarioCollection {
    return {
      endpoint: { operationId: 'restoreWidget', method: 'POST', path: '/widgets/restore' },
      requiredSemanticTypes: [],
      optionalSemanticTypes: [],
      scenarios: [
        {
          id: 'feature-1',
          operations: [{ operationId: 'restoreWidget', method: 'POST', path: '/widgets/restore' }],
          producedSemanticTypes: [],
          satisfiedSemanticTypes: [],
          seedBindings: [seed],
          requestPlan: [
            {
              operationId: 'restoreWidget',
              method: 'POST',
              pathTemplate: '/widgets/restore',
              expect: { status: 202 },
              bodyKind: 'json',
              bodyTemplate: { ids: [`\${${seed}}`] },
            },
          ],
        },
      ],
    };
  }
  const clientMintedFixtures = {
    idVar: { env: 'POS_FIXTURE_ID', type: 'integer' as const },
  };

  it('imports integerFromEnv when an integer fixture is used', () => {
    const src = renderPlaywrightSuite(collection('idVar'), { clientMintedFixtures });
    expect(src).toMatch(/import \{[^}]*\bintegerFromEnv\b[^}]*\} from '\.\/support\/env';/);
    expect(src).toContain('integerFromEnv("POS_FIXTURE_ID")');
  });

  it('does not import it otherwise', () => {
    const src = renderPlaywrightSuite(collection('otherVar'), { clientMintedFixtures });
    expect(src).not.toContain('integerFromEnv');
  });
});
