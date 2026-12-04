import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmissionFailures } from '../../materializer/src/emissionFailures.ts';
import {
  buildUrlExpression,
  MissingQueryParamsError,
} from '../../materializer/src/playwright/stepRenderer.ts';

/**
 * The materializer's feature and variant loops catch every per-file error,
 * warn and skip the file. A required query parameter without a value must
 * not be skipped that way: the suite would silently disappear instead of
 * failing generation (#854 review). `EmissionFailures` keeps the
 * warn-and-skip behaviour for other errors and makes this one fatal.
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
  it('fails after the loop for a missing query value, naming file and operation', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failures = new EmissionFailures();
    failures.record(
      'get--thing-scenarios.json',
      'feature',
      new MissingQueryParamsError('getThing', ['id']),
    );
    failures.record(
      'get--other-scenarios.json',
      'variant',
      new MissingQueryParamsError('getOther', ['from', 'to']),
    );
    expect(warn).not.toHaveBeenCalled();
    expect(() => failures.throwIfFatal()).toThrow(/get--thing-scenarios\.json.*getThing.*\bid\b/s);
    expect(() => failures.throwIfFatal()).toThrow(
      /get--other-scenarios\.json.*getOther.*from, to/s,
    );
  });

  it('keeps warn-and-skip for any other emission error', () => {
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
    expect(() => failures.throwIfFatal()).not.toThrow();
  });
});
