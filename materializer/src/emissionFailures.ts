import { MissingQueryParamsError } from './playwright/stepRenderer.js';

export interface SkippedForMissingQueryParams {
  file: string;
  kind: 'feature' | 'variant' | 'template';
  /** The suite that was skipped: the endpoint operation, or the template subject. */
  suite: string;
  /** The operation whose step lacks the value; a prerequisite when it differs from `suite`. */
  operationId: string;
  params: readonly string[];
}

/**
 * Per-file error handling for the materializer's feature, variant and template emission.
 *
 * Every per-file error skips that file and the run goes on. Most are
 * per-emitter gaps (an SDK emitter with no DTO mapping for an operation) and
 * get the plain warning. A required query parameter without a value (#843)
 * gets its own warning naming the operation and where to configure it, and a
 * summary after both loops. It never stops the run: the nightlies and the Hub
 * PR check generate from the latest upstream spec, and one new unconfigured
 * parameter must not stop every other test. The gap stays visible because a
 * skipped feature suite leaves the operation in coverage.json
 * `unmappedOperations` (read by the Hub coverage check and the Hub PR check's
 * coverage-gap tracking) and fails the pinned invariants that the daily
 * spec-bump check runs against the latest spec (#854 review).
 */
export class EmissionFailures {
  private readonly skipped: SkippedForMissingQueryParams[] = [];

  /**
   * `suite` names what the file emits (the endpoint operation, or the
   * template subject). A step lacking a value may be a prerequisite in that
   * endpoint's chain: the endpoint's suite is what is skipped, so it is named,
   * with the prerequisite as the cause (#854 review). Falls back to the
   * failing operation when the file could not be parsed far enough to know.
   */
  record(
    file: string,
    kind: 'feature' | 'variant' | 'template',
    error: unknown,
    suite?: string,
  ): void {
    const msg = error instanceof Error ? error.message : String(error);
    if (error instanceof MissingQueryParamsError) {
      const owner = suite ?? error.operationId;
      this.skipped.push({
        file,
        kind,
        suite: owner,
        operationId: error.operationId,
        params: error.params,
      });
      const prefix =
        owner === error.operationId
          ? `⚠ Skipping ${kind} suite ${owner} (required query parameter without a value):`
          : `⚠ Skipping ${kind} suite ${owner}: its step ${error.operationId} has no value for required query parameter(s) ${error.params.join(', ')}:`;
      console.warn(prefix, file, msg);
      return;
    }
    const prefix = {
      feature: 'Skipping file (parse/emission failed):',
      variant: 'Skipping variant file (parse/emission failed):',
      template: 'Skipping template file (parse/emission failed):',
    }[kind];
    console.warn(prefix, file, msg);
  }

  skippedForMissingQueryParams(): readonly SkippedForMissingQueryParams[] {
    return this.skipped;
  }

  /** One warning after all emission (feature, variant, template) listing every suite skipped for a missing query value. */
  reportSummary(): void {
    if (this.skipped.length === 0) return;
    const lines = this.skipped.map((s) =>
      s.suite === s.operationId
        ? `  - ${s.suite} (${s.kind}): lacks ${s.params.join(', ')}`
        : `  - ${s.suite} (${s.kind}): step ${s.operationId} lacks ${s.params.join(', ')}`,
    );
    console.warn(
      `⚠ ${this.skipped.length} positive suite(s) skipped: required query parameter without a value. ` +
        'Configure configs/<config>/request-defaults.json → queryParameters, or suppress the operation in positive-suppress.json.\n' +
        lines.join('\n'),
    );
  }
}
