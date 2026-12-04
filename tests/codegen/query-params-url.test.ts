import { describe, expect, it } from 'vitest';
import {
  buildUrlExpression,
  MissingQueryParamsError,
  renderEventualWait,
} from '../../materializer/src/playwright/stepRenderer.ts';

/**
 * The positive emitter appends a step's required query params to its URL
 * (#843). Values configured as `{ now: <duration> }` are computed when the
 * test runs, so a date window brackets the data the run itself creates.
 */

function evalUrl(expr: string, ctx: Record<string, unknown> = {}): string {
  // The expression is emitted into `const url = baseUrl + <expr>;`.
  // biome-ignore lint/plugin: test-only evaluation of emitted code; Function returns unknown-typed `any`.
  return new Function('ctx', `return ${expr};`)(ctx) as string;
}

describe('buildUrlExpression: query params', () => {
  it('leaves a step without query params unchanged', () => {
    expect(buildUrlExpression('/mode')).toBe('`/mode`');
    expect(buildUrlExpression('/mode', { operationId: 'op' })).toBe('`/mode`');
  });

  it('appends a literal value, URL-encoded', () => {
    const expr = buildUrlExpression('/mode', {
      operationId: 'changeClusterMode',
      queryParams: [{ name: 'mode', value: { kind: 'literal', value: 'RECOVERING' } }],
    });
    expect(evalUrl(expr)).toBe('/mode?mode=RECOVERING');
  });

  it('computes { now } values at run time: ISO for date-time, epoch ms for integers', () => {
    const expr = buildUrlExpression('/stats', {
      operationId: 'op',
      queryParams: [
        { name: 'from', value: { kind: 'now', offsetMs: -86_400_000, as: 'iso' } },
        { name: 'end', value: { kind: 'now', offsetMs: 3_600_000, as: 'epochMillis' } },
      ],
    });
    // Not frozen at generation time: the emitted code calls Date.now().
    expect(expr).toContain('Date.now()');
    const before = Date.now();
    const url = new URL(`http://h${evalUrl(expr)}`);
    const after = Date.now();
    const from = Date.parse(url.searchParams.get('from') ?? '');
    expect(from).toBeGreaterThanOrEqual(before - 86_400_000);
    expect(from).toBeLessThanOrEqual(after - 86_400_000);
    const end = Number(url.searchParams.get('end'));
    expect(end).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(end).toBeLessThanOrEqual(after + 3_600_000);
  });

  it('keeps path-param substitution alongside the query string', () => {
    const expr = buildUrlExpression('/items/{itemKey}', {
      operationId: 'op',
      queryParams: [{ name: 'q', value: { kind: 'literal', value: 'a b' } }],
    });
    expect(evalUrl(expr, { itemKeyVar: '42' })).toBe('/items/42?q=a+b');
  });

  it('refuses to emit a step whose required query params have no value', () => {
    expect(() =>
      buildUrlExpression('/clusters/usage-metrics', {
        operationId: 'getClusterUsageMetrics',
        missingQueryParams: ['id'],
      }),
    ).toThrow(/getClusterUsageMetrics.*\bid\b.*queryParameters/);
  });
});

describe('renderEventualWait: witness query params (#854 review)', () => {
  const witness = {
    operationId: 'getWidget',
    method: 'GET',
    pathTemplate: '/widgets/state',
    predicate: { path: 'state', equals: 'READY' },
  };

  it("sends the witness operation's required query params", () => {
    const out = renderEventualWait(
      {
        state: 'WidgetReady',
        witness: {
          ...witness,
          queryParams: [{ name: 'view', value: { kind: 'literal', value: 'FULL' } }],
        },
      },
      0,
    ).join('\n');
    expect(out).toMatch(
      /const witnessUrl = baseUrl \+ `\/widgets\/state` \+ '\?' \+ new URLSearchParams\(\{ "view": "FULL" \}\)/,
    );
  });

  it('refuses a witness whose required query param has no value', () => {
    expect(() =>
      renderEventualWait(
        { state: 'WidgetReady', witness: { ...witness, missingQueryParams: ['since'] } },
        0,
      ),
    ).toThrow(MissingQueryParamsError);
  });
});
