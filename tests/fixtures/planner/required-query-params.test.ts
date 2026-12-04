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
      ignored: [],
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
      ignored: [],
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

  // A configured name the operation does not require (any more) is upstream
  // drift or a typo. The nightlies plan against the latest upstream spec, so
  // it must not stop the planner: it is ignored and returned for a warning,
  // and the pinned invariant fails on it (#854 review).
  it('ignores a configured param the operation does not require, and reports it', () => {
    const resolved = resolveRequiredQueryParams('op', [mode], { mode: 'RECOVERING', typo: 'x' });
    expect(resolved.queryParams).toEqual([
      { name: 'mode', value: { kind: 'literal', value: 'RECOVERING' } },
    ]);
    expect(resolved.missing).toEqual([]);
    expect(resolved.ignored).toEqual(['typo']);
  });

  it('reports a configured operation without any required query param as ignored', () => {
    expect(resolveRequiredQueryParams('op', undefined, { mode: 'RECOVERING' })).toEqual({
      queryParams: [],
      missing: [],
      ignored: ['mode'],
    });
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

describe('buildRequestPlan: an eventual-wait witness gets its required query params (#854 review)', () => {
  // The witness GET is a request like any other: if its operation has a
  // required query param, the wait must send it, or refuse to emit the test
  // (missing), rather than poll a URL that can only answer 400.
  function graph(witnessParams: RequiredQueryParameter[]): OperationGraph {
    const op = (operationId: string, method: string, path: string) => ({
      operationId,
      method,
      path,
      requires: { required: [], optional: [] },
      produces: [],
    });
    return {
      operations: {
        createWidget: op('createWidget', 'POST', '/widgets'),
        deleteWidget: op('deleteWidget', 'POST', '/widgets/deletion'),
        getWidget: {
          ...op('getWidget', 'GET', '/widgets/state'),
          requiredQueryParameters: witnessParams,
        },
      },
      producersByType: {},
      domain: {
        version: 1,
        runtimeStates: {
          WidgetReady: {
            kind: 'state',
            producedBy: ['createWidget'],
            eventual: true,
            witness: { operationId: 'getWidget', predicate: { path: 'state', equals: 'READY' } },
          },
        },
        operationRequirements: { deleteWidget: { requires: ['WidgetReady'] } },
      },
    };
  }
  const scenario: EndpointScenario = {
    id: 'feature-1',
    operations: [
      { operationId: 'createWidget', method: 'POST', path: '/widgets' },
      { operationId: 'deleteWidget', method: 'POST', path: '/widgets/deletion' },
    ],
    producedSemanticTypes: [],
    satisfiedSemanticTypes: [],
  };

  it('stamps resolved and missing witness query params on the wait', () => {
    const plan = buildRequestPlan(
      scenario,
      undefined,
      graph([
        { name: 'view', type: 'string', enum: ['FULL', 'SHORT'] },
        { name: 'since', type: 'string', format: 'date-time' },
      ]),
      {},
      {},
      {},
    );
    const witness = plan[0].eventualWaitsAfter?.[0]?.witness;
    expect(witness?.operationId).toBe('getWidget');
    expect(witness?.queryParams).toEqual([
      { name: 'view', value: { kind: 'literal', value: 'FULL' } },
    ]);
    expect(witness?.missingQueryParams).toEqual(['since']);
  });

  it('leaves both unset for a witness without required query params', () => {
    const plan = buildRequestPlan(scenario, undefined, graph([]), {}, {}, {});
    const witness = plan[0].eventualWaitsAfter?.[0]?.witness;
    expect(witness).toBeDefined();
    expect(witness?.queryParams).toBeUndefined();
    expect(witness?.missingQueryParams).toBeUndefined();
  });
});
