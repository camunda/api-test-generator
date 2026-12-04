import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractResponseAndRequestVariants } from '../../../path-analyser/src/extractSchemas.ts';

/**
 * The success status a positive step asserts comes from the operation's first
 * declared 2xx response. Before the fix only 200/201/204 were recognised, so an
 * operation that answers only 202 Accepted (restore, takeRuntimeBackup,
 * triggerClusterRebalance, …) fell back to 200 and its positive test asserted
 * a status the spec never documents (#843).
 */

const SPEC = {
  openapi: '3.0.3',
  info: { title: 'success-status fixture', version: '1' },
  paths: {
    '/accepted': {
      post: {
        operationId: 'acceptedOnly',
        responses: {
          '202': {
            description: 'accepted',
            content: {
              'application/json': {
                schema: { type: 'object', properties: { changeId: { type: 'integer' } } },
              },
            },
          },
          '400': { description: 'bad request' },
        },
      },
    },
    '/partial': {
      get: {
        operationId: 'partialContentOnly',
        responses: { '206': { description: 'partial' }, '404': { description: 'nope' } },
      },
    },
    '/ok-and-accepted': {
      post: {
        operationId: 'okFirst',
        responses: { '200': { description: 'ok' }, '202': { description: 'accepted' } },
      },
    },
    '/no-content': {
      delete: { operationId: 'noContent', responses: { '204': { description: 'gone' } } },
    },
    '/errors-only': {
      get: { operationId: 'errorsOnly', responses: { '404': { description: 'nope' } } },
    },
  },
};

let dir: string;
const prevSpecPath = process.env.OPENAPI_SPEC_PATH;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'success-status-2xx-'));
  const specPath = path.join(dir, 'rest-api.bundle.json');
  writeFileSync(specPath, JSON.stringify(SPEC));
  process.env.OPENAPI_SPEC_PATH = specPath;
});

afterAll(() => {
  if (prevSpecPath === undefined) delete process.env.OPENAPI_SPEC_PATH;
  else process.env.OPENAPI_SPEC_PATH = prevSpecPath;
  rmSync(dir, { recursive: true, force: true });
});

async function extract() {
  return extractResponseAndRequestVariants(path.resolve(__dirname, '../../../path-analyser'), []);
}

describe('success status: first declared 2xx response', () => {
  it('records 202 for an operation that answers only 202 Accepted', async () => {
    const { successStatusByOp } = await extract();
    expect(successStatusByOp.acceptedOnly).toBe(202);
  });

  it('records any other 2xx (206) the same way', async () => {
    const { successStatusByOp } = await extract();
    expect(successStatusByOp.partialContentOnly).toBe(206);
  });

  it('keeps the first declared 2xx when several are declared', async () => {
    const { successStatusByOp } = await extract();
    expect(successStatusByOp.okFirst).toBe(200);
  });

  it('keeps 204 for a no-content operation', async () => {
    const { successStatusByOp } = await extract();
    expect(successStatusByOp.noContent).toBe(204);
  });

  it('records nothing for an operation without a 2xx response', async () => {
    const { successStatusByOp } = await extract();
    expect(successStatusByOp.errorsOnly).toBeUndefined();
  });

  it("extracts the 202 response's JSON shape, so the positive test validates the body", async () => {
    const { responses } = await extract();
    const accepted = responses.find((r) => r.operationId === 'acceptedOnly');
    expect(accepted?.successStatus).toBe(202);
    expect(accepted?.fields.map((f) => f.name)).toContain('changeId');
  });
});
