#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Stages the runtime support templates that emitters vendor into generated
// test suites.
//
// The Playwright emitter vendors runtime support files from
// src/playwright/support/. This script copies them into a templates
// directory under dist/ where materializeSupport() resolves them at
// codegen time.
//
// SDK emitters (js-sdk, python-sdk, csharp-sdk) handle their own
// scaffolding via SDK-specific materialize<Sdk>Support() functions;
// they do not use this template-staging infrastructure.
//
// Output layout:
//   dist/src/playwright/support-templates/
//     env.ts
//     recorder.ts
//     seeding.ts
//     fixtures.ts
//     seed-rules.json
//     await-eventually.ts
//     evidence.ts
// ---------------------------------------------------------------------------
import { promises as fs } from 'node:fs';
import path from 'node:path';

// The playwright-c8ctl emitter vendors its c8ctl transport the same way, from
// src/playwright-c8ctl/support/ to dist/src/playwright-c8ctl/support-templates/.
const GROUPS = [
  {
    srcDir: 'src/playwright/support',
    destDir: 'dist/src/playwright/support-templates',
    files: [
      'env.ts',
      'recorder.ts',
      'seeding.ts',
      'fixtures.ts',
      'seed-rules.json',
      'await-eventually.ts',
      'evidence.ts',
    ],
  },
  {
    srcDir: 'src/playwright-c8ctl/support',
    destDir: 'dist/src/playwright-c8ctl/support-templates',
    files: ['c8ctl-transport.ts', 'c8ctl-test.ts'],
  },
];

async function main() {
  const root = process.cwd();
  for (const group of GROUPS) {
    const srcDir = path.join(root, group.srcDir);
    const destDir = path.join(root, group.destDir);
    await fs.mkdir(destDir, { recursive: true });
    for (const name of group.files) {
      const src = path.join(srcDir, name);
      try {
        await fs.access(src);
      } catch {
        console.error('[copy-support-templates] source not found:', src);
        process.exit(1);
      }
      await fs.copyFile(src, path.join(destDir, name));
    }
    console.log(
      `[copy-support-templates] staged ${group.files.length} templates -> ${path.relative(root, destDir)}`,
    );
  }
}

main().catch((e) => {
  console.error('[copy-support-templates] error', e);
  process.exit(1);
});
