import { MissingQueryParamsError } from './playwright/stepRenderer.js';

/**
 * Per-file error handling for the materializer's feature and variant loops.
 *
 * Most emission errors are per-emitter gaps (an SDK emitter with no DTO
 * mapping for an operation, say): the file is skipped with a warning and the
 * run goes on, as before. A required query parameter without a value is
 * different: skipping would drop the positive suite without a trace, so it is
 * collected and fails the run once every file has been tried, listing all of
 * them at once (#843, #854 review).
 */
export class EmissionFailures {
  private readonly fatal: string[] = [];

  record(file: string, kind: 'feature' | 'variant', error: unknown): void {
    const msg = error instanceof Error ? error.message : String(error);
    if (error instanceof MissingQueryParamsError) {
      this.fatal.push(`${file}: ${msg}`);
      return;
    }
    console.warn(
      kind === 'feature'
        ? 'Skipping file (parse/emission failed):'
        : 'Skipping variant file (parse/emission failed):',
      file,
      msg,
    );
  }

  throwIfFatal(): void {
    if (this.fatal.length === 0) return;
    throw new Error(
      `Positive suite generation failed: ${this.fatal.length} scenario file(s) have a required query parameter without a value.\n${this.fatal.join('\n')}`,
    );
  }
}
