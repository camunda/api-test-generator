import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmissionFailures } from '../../materializer/src/emissionFailures.ts';
import {
  buildUrlExpression,
  MissingQueryParamsError,
} from '../../materializer/src/playwright/stepRenderer.ts';

/**
 * The materializer's feature and variant loops catch every per-file error,
 * warn and skip the file. A required query parameter without a value skips
 * only that operation's suite, never the whole run: the nightlies and the Hub
 * PR check generate from the latest upstream spec, so a new unconfigured
 * parameter must not stop every other test. It is reported instead: a
 * dedicated warning naming the operation and where to configure it, a
 * summary after both loops, and the operation shows in coverage.json
 * `unmappedOperations` (no feature spec emitted), which the Hub coverage
 * check, the Hub PR check's coverage-gap tracking and the pinned invariants
 * read (#854 review).
 */

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MissingQueryParamsError', () => {
  it('is what the emitter throws for a step with an unresolved required query param', () => {
    let thrown: unknown;
    try {
      buildUrlExpression('/x', { operationId: 'getThing', missingQueryParams: ['id'] });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(MissingQueryParamsError);
    expect(thrown).toMatchObject({ operationId: 'getThing', params: ['id'] });
  });
});

describe('EmissionFailures', () => {
  it('skips only the suite with a missing query value, with a dedicated warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record(
      'get--thing-scenarios.json',
      'feature',
      new MissingQueryParamsError('getThing', ['id']),
      'getThing',
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const [prefix, file, msg] = warn.mock.calls[0];
    expect(prefix).toContain('required query parameter without a value');
    expect(file).toBe('get--thing-scenarios.json');
    expect(String(msg)).toMatch(/getThing.*\bid\b.*queryParameters\.getThing/);
  });

  it('summarises every skipped operation after the loops, and never throws', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record(
      'a-scenarios.json',
      'feature',
      new MissingQueryParamsError('getThing', ['id']),
      'getThing',
    );
    failures.record(
      'b-scenarios.json',
      'variant',
      new MissingQueryParamsError('getOther', ['from', 'to']),
      'getOther',
    );
    expect(failures.skippedForMissingQueryParams()).toEqual([
      {
        file: 'a-scenarios.json',
        kind: 'feature',
        suite: 'getThing',
        operationId: 'getThing',
        params: ['id'],
      },
      {
        file: 'b-scenarios.json',
        kind: 'variant',
        suite: 'getOther',
        operationId: 'getOther',
        params: ['from', 'to'],
      },
    ]);
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    expect(() => failures.reportSummary()).not.toThrow();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /2 positive suite\(s\) skipped.*getThing.*getOther/s,
    );
  });

  // A prerequisite step in another endpoint's chain can lack the value: the
  // suite that is skipped belongs to that endpoint, so the report must name
  // the endpoint, with the prerequisite as the cause (#854 review).
  it('names the skipped endpoint, with the prerequisite as the cause', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record(
      'post--widgets--deletion-scenarios.json',
      'feature',
      new MissingQueryParamsError('getWidgetStats', ['from']),
      'deleteWidget',
    );
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /Skipping feature suite deleteWidget: its step getWidgetStats has no value for required query parameter\(s\) from/,
    );
    expect(failures.skippedForMissingQueryParams()).toEqual([
      {
        file: 'post--widgets--deletion-scenarios.json',
        kind: 'feature',
        suite: 'deleteWidget',
        operationId: 'getWidgetStats',
        params: ['from'],
      },
    ]);
    warn.mockClear();
    failures.reportSummary();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(
      /- deleteWidget \(feature\): step getWidgetStats lacks from/,
    );
  });

  it('falls back to the operation when the suite name is unknown (unparseable file)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record('x-scenarios.json', 'feature', new MissingQueryParamsError('getThing', ['id']));
    expect(failures.skippedForMissingQueryParams()[0]?.suite).toBe('getThing');
  });

  it('prints no summary when nothing was skipped for a missing query value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.reportSummary();
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports a lifecycle template skipped for a missing query value too', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record(
      'Group.json',
      'template',
      new MissingQueryParamsError('getGroup', ['view']),
      'Group',
    );
    failures.record('User.json', 'template', new Error('bad template JSON'));
    expect(String(warn.mock.calls[0]?.[0])).toContain('Skipping template suite');
    expect(warn).toHaveBeenCalledWith(
      'Skipping template file (parse/emission failed):',
      'User.json',
      'bad template JSON',
    );
    expect(failures.skippedForMissingQueryParams()).toEqual([
      {
        file: 'Group.json',
        kind: 'template',
        suite: 'Group',
        operationId: 'getGroup',
        params: ['view'],
      },
    ]);
  });

  it('keeps the plain warn-and-skip for any other emission error', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record(
      'a-scenarios.json',
      'feature',
      new Error('No published C# request DTO mapping'),
    );
    failures.record('b-scenarios.json', 'variant', 'not an Error');
    expect(warn).toHaveBeenCalledWith(
      'Skipping file (parse/emission failed):',
      'a-scenarios.json',
      'No published C# request DTO mapping',
    );
    expect(warn).toHaveBeenCalledWith(
      'Skipping variant file (parse/emission failed):',
      'b-scenarios.json',
      'not an Error',
    );
    expect(failures.skippedForMissingQueryParams()).toEqual([]);
  });
});
