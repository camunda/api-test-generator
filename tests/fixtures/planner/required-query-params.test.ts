import { describe, expect, it } from 'vitest';
import { extractRequiredQueryParameters } from '../../../path-analyser/src/graphLoader.ts';
import { buildRequestPlan } from '../../../path-analyser/src/index.ts';
import {
  parseDurationOffsetMs,
  resolveRequiredQueryParams,
} from '../../../path-analyser/src/queryParams.ts';
import type {
  EndpointScenario,
  OperationGraph,
  RequiredQueryParameter,
} from '../../../path-analyser/src/types.ts';

/**
 * Required query parameters in positive scenarios (#843).
 *
 * The positive suite never sent query parameters: `buildRequestPlan` only
 * filled path params, so an operation with a REQUIRED query param
 * (`changeClusterMode` `mode`, `getUsageMetrics` `startTime`/`endTime`,
 * `getGlobalJobStatistics` `from`/`to`) was always sent without it and got a
 * 400 instead of exercising its success path.
 *
 * Values: `request-defaults.json` → `queryParameters.<operationId>.<name>`, a
 * literal, or `{ "now": "<ISO-8601 duration>" }` computed when the test runs;
 * otherwise the first enum value. A required param with neither is recorded
 * as missing on the step, and the emitter refuses to emit that test (an
 * operation suppressed from the positive suite never reaches the emitter, so
 * it can still be planned).
 */

describe('graph loader: required query parameters', () => {
  it('keeps only required query params, with enum, type and format', () => {
    const params = extractRequiredQueryParameters({
      parameters: [
        {
          name: 'mode',
          location: 'query',
          required: true,
          schema: { type: 'string', enum: ['PROCESSING', 'RECOVERING'] },
        },
        { name: 'dryRun', location: 'query', required: false, schema: { type: 'boolean' } },
        {
          name: 'from',
          location: 'query',
          required: true,
          schema: { type: 'string', format: 'date-time' },
        },
        { name: 'key', location: 'path', required: true, schema: { type: 'string' } },
      ],
    });
    expect(params).toEqual([
      { name: 'mode', type: 'string', enum: ['PROCESSING', 'RECOVERING'] },
      { name: 'from', type: 'string', format: 'date-time' },
    ]);
  });

  it('keeps numeric and boolean enum values as their query-string form (#854 review)', () => {
    const params = extractRequiredQueryParameters({
      parameters: [
        {
          name: 'level',
          location: 'query',
          required: true,
          schema: { type: 'integer', enum: [1, 2] },
        },
        {
          name: 'flag',
          location: 'query',
          required: true,
          schema: { type: 'boolean', enum: [true] },
        },
        {
          name: 'odd',
          location: 'query',
          required: true,
          schema: { type: 'string', enum: [null, 'a'] },
        },
      ],
    });
    expect(params).toEqual([
      { name: 'level', type: 'integer', enum: ['1', '2'] },
      { name: 'flag', type: 'boolean', enum: ['true'] },
      { name: 'odd', type: 'string', enum: ['a'] },
    ]);
  });

  it('returns undefined when there is no required query param', () => {
    expect(extractRequiredQueryParameters({ parameters: [] })).toBeUndefined();
    expect(extractRequiredQueryParameters({})).toBeUndefined();
  });
});

describe('parseDurationOffsetMs', () => {
  it.each([
    ['-P1D', -86_400_000],
    ['PT1H', 3_600_000],
    ['+PT5M', 300_000],
    ['-P1DT2H30M15S', -(86_400_000 + 2 * 3_600_000 + 30 * 60_000 + 15_000)],
    ['PT0S', 0],
  ])('%s → %d ms', (input, ms) => {
    expect(parseDurationOffsetMs(input)).toBe(ms);
  });

  it.each(['P1Y', 'P1M', '1D', 'P', 'PT', '-P', 'P1.5D', ''])('rejects %j', (input) => {
    expect(parseDurationOffsetMs(input)).toBeUndefined();
  });
});

describe('resolveRequiredQueryParams', () => {
  const mode: RequiredQueryParameter = {
    name: 'mode',
    type: 'string',
    enum: ['PROCESSING', 'RECOVERING'],
  };
  const from: RequiredQueryParameter = { name: 'from', type: 'string', format: 'date-time' };
  const start: RequiredQueryParameter = { name: 'start', type: 'integer', format: 'int64' };
  const id: RequiredQueryParameter = { name: 'id', type: 'string' };

  it('uses a configured literal over the first enum value', () => {
    expect(resolveRequiredQueryParams('op', [mode], { mode: 'RECOVERING' })).toEqual({
      queryParams: [{ name: 'mode', value: { kind: 'literal', value: 'RECOVERING' } }],
      missing: [],
    });
  });

  it('falls back to the first enum value', () => {
    expect(resolveRequiredQueryParams('op', [mode], undefined).queryParams).toEqual([
      { name: 'mode', value: { kind: 'literal', value: 'PROCESSING' } },
    ]);
  });

  it('resolves { now } to an ISO timestamp for a string param', () => {
    expect(resolveRequiredQueryParams('op', [from], { from: { now: '-P1D' } }).queryParams).toEqual(
      [{ name: 'from', value: { kind: 'now', offsetMs: -86_400_000, as: 'iso' } }],
    );
  });

  it('resolves { now } to epoch milliseconds for an integer param', () => {
    expect(
      resolveRequiredQueryParams('op', [start], { start: { now: 'PT1H' } }).queryParams,
    ).toEqual([{ name: 'start', value: { kind: 'now', offsetMs: 3_600_000, as: 'epochMillis' } }]);
  });

  it('records a required param with no value and no enum as missing', () => {
    expect(resolveRequiredQueryParams('op', [id, mode], undefined)).toEqual({
      queryParams: [{ name: 'mode', value: { kind: 'literal', value: 'PROCESSING' } }],
      missing: ['id'],
    });
  });

  it('fails on a malformed configured value, naming the operation and param', () => {
    expect(() => resolveRequiredQueryParams('op', [from], { from: { now: 'yesterday' } })).toThrow(
      /queryParameters\.op\.from/,
    );
    expect(() => resolveRequiredQueryParams('op', [from], { from: { later: 'PT1H' } })).toThrow(
      /queryParameters\.op\.from/,
    );
  });

  it('fails on a configured param the operation does not require (stale config)', () => {
    expect(() =>
      resolveRequiredQueryParams('op', [mode], { mode: 'RECOVERING', typo: 'x' }),
    ).toThrow(/queryParameters\.op\.typo/);
  });
});

describe('buildRequestPlan: required query params reach the step', () => {
  const OP = 'changeWidgetMode';
  function graph(): OperationGraph {
    return {
      operations: {
        [OP]: {
          operationId: OP,
          method: 'PATCH',
          path: '/widgets/mode',
          requires: { required: [], optional: [] },
          produces: [],
          requiredQueryParameters: [
            { name: 'mode', type: 'string', enum: ['ON', 'OFF'] },
            { name: 'until', type: 'string', format: 'date-time' },
          ],
        },
      },
      producersByType: {},
    };
  }
  const scenario: EndpointScenario = {
    id: 'feature-1',
    operations: [{ operationId: OP, method: 'PATCH', path: '/widgets/mode' }],
    producedSemanticTypes: [],
    satisfiedSemanticTypes: [],
  };

  it('stamps the resolved params and the missing ones on the step', () => {
    const [step] = buildRequestPlan(scenario, undefined, graph(), {}, {}, {});
    expect(step.queryParams).toEqual([{ name: 'mode', value: { kind: 'literal', value: 'ON' } }]);
    expect(step.missingQueryParams).toEqual(['until']);
  });
});
