/**
 * Playwright `test` with the `request` fixture replaced by the c8ctl
 * transport. The playwright-c8ctl emitter points every generated suite's
 * `test`/`expect` import here instead of at `@playwright/test`.
 */
import { test as base, expect } from '@playwright/test';
import { C8ctlRequestContext } from './c8ctl-transport.js';

export const test = base.extend({
  // `request` is test-scoped in Playwright; the context is cheap because the
  // CLI setup and catalog are shared per worker.
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature takes a destructured fixtures object
  request: async ({}, use) => {
    const context = new C8ctlRequestContext();
    try {
      await use(context);
    } finally {
      // Kill any command still running, so a timed-out test's c8ctl call
      // cannot keep changing the shared cluster after the test has ended.
      await context.dispose();
    }
  },
});

export { expect };
