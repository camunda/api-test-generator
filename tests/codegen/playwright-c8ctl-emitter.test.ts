// playwright-c8ctl: the Playwright suite run through the c8ctl CLI. The
// emitter must stay a pure delegate of PlaywrightEmitter (only the `test`
// import differs), and the vendored transport must map requests to c8ctl
// commands and c8ctl results back to HTTP statuses.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { PlaywrightEmitter } from '../../materializer/src/playwright/emitter.ts';
import {
  PLAYWRIGHT_C8CTL_EMITTER_ID,
  PlaywrightC8ctlEmitter,
  rawBodyOperations,
  rewriteTestImport,
  successStatusTable,
  usesPlaywrightRuntime,
} from '../../materializer/src/playwright-c8ctl/emitter.ts';
import {
  apiPath,
  bodyArgs,
  buildRoutes,
  C8ctlRequestContext,
  type CatalogCommand,
  createTransport,
  hasErrorEnvelope,
  paramEntries,
  parseCatalog,
  parseErrorOutput,
  parseSuccessStatusTable,
  resolveRequest,
  successBody,
  type Transport,
  UNKNOWN_FAILURE_STATUS,
} from '../../materializer/src/playwright-c8ctl/support/c8ctl-transport.ts';
import type { EndpointScenarioCollection } from '../../path-analyser/src/types.ts';

const COLLECTION: EndpointScenarioCollection = {
  endpoint: { operationId: 'createWidget', method: 'POST', path: '/widgets' },
  requiredSemanticTypes: [],
  optionalSemanticTypes: [],
  scenarios: [
    {
      id: 'sc1',
      name: 'happy path',
      operations: [{ operationId: 'createWidget', method: 'POST', path: '/widgets' }],
      producedSemanticTypes: [],
      satisfiedSemanticTypes: [],
    },
  ],
};

const CTX = {
  outDir: '/unused',
  configName: 'camunda-oca',
  emitterConfig: {},
  resolveConfigPath: (rel: string) => rel,
  suiteName: 'createWidget',
  mode: 'feature' as const,
};

describe('PlaywrightC8ctlEmitter delegates to PlaywrightEmitter', () => {
  test('has its own id and targets the Orchestration Cluster config only', () => {
    expect(PlaywrightC8ctlEmitter.id).toBe(PLAYWRIGHT_C8CTL_EMITTER_ID);
    expect(PlaywrightC8ctlEmitter.supportedConfigs).toEqual(['camunda-oca']);
  });

  test('shares the Playwright scaffold, role hooks and config schema', () => {
    expect(PlaywrightC8ctlEmitter.scaffold).toBe(PlaywrightEmitter.scaffold);
    expect(PlaywrightC8ctlEmitter.roleHooks).toBe(PlaywrightEmitter.roleHooks);
    expect(PlaywrightC8ctlEmitter.configSchema).toBe(PlaywrightEmitter.configSchema);
  });

  test('emits the Playwright suite with only the test import changed', async () => {
    const [http] = await PlaywrightEmitter.emit(COLLECTION, CTX);
    const [cli] = await PlaywrightC8ctlEmitter.emit(COLLECTION, CTX);
    expect(cli.relativePath).toBe(http.relativePath);
    const changed = cli.content
      .split('\n')
      .filter((line, i) => line !== http.content.split('\n')[i]);
    expect(changed).toEqual(["import { test, expect } from './support/c8ctl-test';"]);
  });

  test('the orchestrator treats both ids as Playwright suites', () => {
    expect(usesPlaywrightRuntime('playwright')).toBe(true);
    expect(usesPlaywrightRuntime(PLAYWRIGHT_C8CTL_EMITTER_ID)).toBe(true);
    expect(usesPlaywrightRuntime('js-sdk')).toBe(false);
  });
});

describe('rewriteTestImport', () => {
  test('points a nested template suite at ../../support', () => {
    const src =
      "import { expect, test } from '@playwright/test';\nimport { x } from '../../support/env';\n";
    expect(rewriteTestImport(src, 'templates/EntityLifecycle/User.lifecycle.spec.ts')).toBe(
      "import { expect, test } from '../../support/c8ctl-test';\nimport { x } from '../../support/env';\n",
    );
  });

  test('accepts Windows separators in the relative path', () => {
    const src = "import { test, expect } from '@playwright/test';\n";
    expect(rewriteTestImport(src, 'templates\\A\\b.spec.ts')).toContain(
      "'../../support/c8ctl-test'",
    );
  });

  test('throws when the renderer no longer writes the import, instead of emitting an HTTP suite', () => {
    expect(() => rewriteTestImport("import { test } from 'vitest';\n", 'a.spec.ts')).toThrow(
      /no `import \{ test, expect \} from '@playwright\/test'`/,
    );
  });
});

describe('rawBodyOperations', () => {
  test('lists operations whose success body has no JSON media type', () => {
    const spec = {
      paths: {
        '/d': {
          get: {
            operationId: 'getDocument',
            responses: { '200': { content: { 'application/octet-stream': {} } } },
          },
          post: {
            operationId: 'createDocument',
            responses: { '201': { content: { 'application/json': {} } } },
          },
          delete: { operationId: 'deleteDocument', responses: { '204': {} } },
        },
        '/p': {
          get: {
            operationId: 'getProblem',
            responses: { '200': { content: { 'application/problem+json': {} } } },
          },
        },
      },
    };
    expect(rawBodyOperations(spec)).toEqual(['getDocument']);
  });
});

describe('successStatusTable', () => {
  test('takes the lowest 2xx per operation and ignores non-operation keys', () => {
    const spec = {
      paths: {
        '/a': {
          parameters: [],
          post: { operationId: 'createA', responses: { '201': {}, '200': {}, '400': {} } },
          delete: { operationId: 'deleteA', responses: { '204': {}, default: {} } },
        },
        '/b': { get: { operationId: 'getB', responses: { '404': {} } } },
      },
    };
    expect(successStatusTable(spec)).toEqual({ createA: 200, deleteA: 204 });
  });

  test('round-trips through the transport parser', () => {
    const table = parseSuccessStatusTable(JSON.stringify({ deleteA: 204 }));
    expect(table.get('deleteA')).toBe(204);
    expect(() => parseSuccessStatusTable('{"x":"204"}')).toThrow(/not a number/);
  });
});

const CATALOG: CatalogCommand[] = parseCatalog(
  JSON.stringify({
    commands: [
      {
        command: 'cluster-api get process-instance',
        operationId: 'getProcessInstance',
        method: 'get',
        path: '/process-instances/{processInstanceKey}',
        positionals: ['processInstanceKey'],
        flags: [],
      },
      {
        command: 'cluster-api search process-instances',
        operationId: 'searchProcessInstances',
        method: 'POST',
        path: '/process-instances/search',
        positionals: [],
        flags: [],
      },
      {
        command: 'cluster-api create process-instance',
        operationId: 'createProcessInstance',
        method: 'POST',
        path: '/process-instances',
        positionals: [],
        flags: [],
      },
      {
        command: 'cluster-api get document',
        operationId: 'getDocument',
        method: 'GET',
        path: '/documents/{documentId}',
        positionals: ['documentId'],
        flags: [{ name: 'store-id', queryParam: 'storeId' }],
      },
      {
        command: 'cluster-api get cluster-status',
        operationId: 'getClusterStatus',
        method: 'GET',
        path: '/cluster/v2/status',
        positionals: [],
        flags: [],
      },
    ],
  }),
);
const ROUTES = buildRoutes(CATALOG);

function resolve(method: string, url: string) {
  return resolveRequest(ROUTES, method, new URL(url), '/v2');
}

describe('c8ctl transport: request → command', () => {
  test('strips the base path and passes path parameters as positionals', () => {
    expect(resolve('GET', 'http://h:8080/v2/process-instances/2251799813685249')).toEqual({
      ok: true,
      command: CATALOG[0],
      args: ['cluster-api', 'get', 'process-instance', '2251799813685249'],
    });
  });

  test('prefers the literal route over a parameter match', () => {
    const r = resolve('POST', 'http://h/v2/process-instances/search');
    expect(r.ok && r.command.operationId).toBe('searchProcessInstances');
  });

  test('maps query parameters to their flags and rejects unknown ones', () => {
    const ok = resolve('GET', 'http://h/v2/documents/d1?storeId=in-memory');
    expect(ok.ok && ok.args).toEqual([
      'cluster-api',
      'get',
      'document',
      'd1',
      '--store-id=in-memory',
    ]);
    expect(resolve('GET', 'http://h/v2/documents/d1?nope=1')).toEqual({
      ok: false,
      error: 'query parameter nope has no flag on cluster-api get document',
    });
  });

  test('keeps paths outside the base path (cluster-admin operations)', () => {
    expect(apiPath(new URL('http://h/cluster/v2/status'), '/v2')).toBe('/cluster/v2/status');
    const r = resolve('GET', 'http://h/cluster/v2/status');
    expect(r.ok && r.command.operationId).toBe('getClusterStatus');
  });

  test('matches the raw path and decodes each parameter on its own', () => {
    const r = resolve('GET', 'http://h/v2/documents/a%2Fb%20c');
    expect(r.ok && r.args).toEqual(['cluster-api', 'get', 'document', 'a/b c']);
    expect(resolve('GET', 'http://h/v2/documents/bad%E0')).toEqual({
      ok: false,
      error: 'path parameter documentId is not valid percent-encoding: bad%E0',
    });
  });

  test('reports a request with no command', () => {
    expect(resolve('DELETE', 'http://h/v2/process-instances/1')).toEqual({
      ok: false,
      error: 'no cluster-api command for DELETE /process-instances/1',
    });
  });
});

describe('c8ctl transport: result → response', () => {
  test("an error envelope yields the cluster's problem status and body", () => {
    const problem = { type: 'about:blank', title: 'NOT_FOUND', status: 404, detail: 'x' };
    const stdout = `${JSON.stringify({ status: 'error', code: 'not-found', problem })}\n`;
    expect(parseErrorOutput(stdout, '')).toEqual({ status: 404, body: JSON.stringify(problem) });
  });

  test('an envelope without a problem is an unknown failure, never a status c8ctl made up', () => {
    // A locally raised not-found must not pass a step that expects the cluster's 404.
    for (const code of ['not-found', 'conflict', 'invalid-input', 'unauthorized', 'forbidden']) {
      const envelope = { status: 'error', code, message: 'm' };
      expect(parseErrorOutput('', JSON.stringify(envelope))).toEqual({
        status: UNKNOWN_FAILURE_STATUS,
        body: JSON.stringify(envelope),
      });
    }
  });

  test('an error envelope is recognised on a zero exit code too', () => {
    expect(hasErrorEnvelope('{"status":"error","code":"x"}\n')).toBe(true);
    expect(hasErrorEnvelope('{"status":"success"}')).toBe(false);
  });

  test('unparsable output is an unknown failure, never a success', () => {
    expect(parseErrorOutput('Segmentation fault', '').status).toBe(UNKNOWN_FAILURE_STATUS);
  });

  test('success messages of body-less operations become an empty body', () => {
    expect(successBody('Cancel process instance succeeded\n')).toBe('');
    expect(successBody('{"status":"success","message":"done"}')).toBe('');
    expect(successBody('{"processInstanceKey":"1"}')).toBe('{"processInstanceKey":"1"}');
  });
});

describe('c8ctl transport: request options', () => {
  test('params in every Playwright shape keep repeated keys', () => {
    expect(paramEntries({ a: 1, b: true })).toEqual([
      ['a', '1'],
      ['b', 'true'],
    ]);
    expect(paramEntries(new URLSearchParams('a=1&a=2'))).toEqual([
      ['a', '1'],
      ['a', '2'],
    ]);
    expect(paramEntries('?x=1&y=2')).toEqual([
      ['x', '1'],
      ['y', '2'],
    ]);
    expect(paramEntries(undefined)).toEqual([]);
  });

  test('a mixed multipart body stages the file part and passes the fields in --body', () => {
    const upload: CatalogCommand = {
      command: 'cluster-api create document',
      operationId: 'createDocument',
      method: 'POST',
      path: '/documents',
      positionals: [],
      flags: [{ name: 'file', bodyField: 'file' }],
    };
    const dir = mkdtempSync(join(tmpdir(), 'c8ctl-bodyargs-'));
    try {
      const args = bodyArgs(
        upload,
        {
          multipart: {
            file: { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') },
            tenantId: '<default>',
          },
        },
        dir,
      );
      expect(args).toHaveLength(2);
      const fileArg = args[0] ?? '';
      expect(fileArg.startsWith(`--file=${dir}`)).toBe(true);
      expect(readFileSync(fileArg.slice('--file='.length), 'utf8')).toBe('hi');
      expect(args[1]).toBe('--body={"tenantId":"<default>"}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('JSON bodies become --body', () => {
    const cmd = CATALOG[2];
    if (!cmd) throw new Error('catalog fixture');
    expect(bodyArgs(cmd, { data: { a: 1 } }, undefined)).toEqual(['--body={"a":1}']);
    expect(bodyArgs(cmd, undefined, undefined)).toEqual([]);
  });
});

// A fake C8CTL_BIN: prints the catalog, otherwise behaves per the first body
// flag so the whole send() path runs without a cluster.
const FAKE_C8CTL = `
const args = process.argv.slice(2);
if (args[0] === 'output') process.exit(0);
if (args[0] === 'cluster-api' && args[1] === 'catalog') {
  process.stdout.write(JSON.stringify({ commands: ${JSON.stringify([
    {
      command: 'cluster-api get document',
      operationId: 'getDocument',
      method: 'GET',
      path: '/documents/{documentId}',
      positionals: ['documentId'],
      flags: [{ name: 'store-id', queryParam: 'storeId' }],
    },
    {
      command: 'cluster-api create document',
      operationId: 'createDocument',
      method: 'POST',
      path: '/documents',
      positionals: [],
      flags: [{ name: 'file', bodyField: 'file' }],
    },
    {
      command: 'cluster-api delete document',
      operationId: 'deleteDocument',
      method: 'DELETE',
      path: '/documents/{documentId}',
      positionals: ['documentId'],
      flags: [],
    },
  ])} }));
  process.exit(0);
}
const id = args[3];
if (id === 'binary') { process.stdout.write(Buffer.from([0xff, 0x00, 0xfe])); process.exit(0); }
if (id === 'local404') { process.stdout.write('{"status":"error","code":"not-found"}\\n'); process.exit(1); }
if (id === 'zero-exit-error') { process.stdout.write('{"status":"error","code":"x"}\\n'); process.exit(0); }
if (id === 'doc-error-json') { process.stdout.write('{"status":"error","code":"x"}\\n'); process.exit(0); }
if (id === 'doc-success-json') { process.stdout.write('{"status":"success"}'); process.exit(0); }
if (id === 'stderr-error') { process.stderr.write('{"status":"error","code":"x"}\\n'); process.exit(0); }
if (id === 'hang') { setTimeout(() => {}, 600000); }
else process.stdout.write(JSON.stringify({ argv: args }));
`;

describe('c8ctl transport: send() through a fake c8ctl', () => {
  let dir = '';
  let transport: Transport;
  const saved = process.env.C8CTL_BIN;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'fake-c8ctl-'));
    const bin = join(dir, 'c8ctl.mjs');
    writeFileSync(bin, FAKE_C8CTL);
    process.env.C8CTL_BIN = bin;
    transport = createTransport(
      new Map([
        ['getDocument', 200],
        ['createDocument', 201],
      ]),
      new Set(),
    );
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.C8CTL_BIN;
    else process.env.C8CTL_BIN = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  test('routes params, keeps binary bytes and rejects unmapped requests', async () => {
    const ctx = new C8ctlRequestContext(transport);
    const ok = await ctx.get('http://localhost:8080/v2/documents/d1', {
      params: new URLSearchParams('storeId=s1'),
    });
    expect(ok.status()).toBe(200);
    expect(await ok.json()).toEqual({
      argv: ['cluster-api', 'get', 'document', 'd1', '--store-id=s1'],
    });
    const bin = await ctx.get('http://localhost:8080/v2/documents/binary');
    expect([...(await bin.body())]).toEqual([0xff, 0x00, 0xfe]);
    expect((await ctx.put('http://localhost:8080/v2/documents/d1')).status()).toBe(599);
  });

  test('a c8ctl-local not-found and a zero-exit error envelope are unknown failures', async () => {
    const ctx = new C8ctlRequestContext(transport);
    expect((await ctx.get('http://localhost:8080/v2/documents/local404')).status()).toBe(598);
    const z = await ctx.get('http://localhost:8080/v2/documents/zero-exit-error');
    expect(z.status()).toBe(598);
  });

  test('a zero-exit error envelope on stderr is an unknown failure', async () => {
    const ctx = new C8ctlRequestContext(transport);
    expect((await ctx.get('http://localhost:8080/v2/documents/stderr-error')).status()).toBe(598);
  });

  test('a raw download that looks like a c8ctl envelope keeps its bytes', async () => {
    const raw = createTransport(new Map([['getDocument', 200]]), new Set(['getDocument']));
    const ctx = new C8ctlRequestContext(raw);
    const e = await ctx.get('http://localhost:8080/v2/documents/doc-error-json');
    expect(e.status()).toBe(200);
    expect(await e.text()).toBe('{"status":"error","code":"x"}\n');
    const s = await ctx.get('http://localhost:8080/v2/documents/doc-success-json');
    expect(s.status()).toBe(200);
    expect(await s.text()).toBe('{"status":"success"}');
  });

  test('an operation missing from the success-status table is an unknown failure', async () => {
    const ctx = new C8ctlRequestContext(transport);
    const r = await ctx.delete('http://localhost:8080/v2/documents/d1');
    expect(r.status()).toBe(598);
    expect(await r.text()).toContain('no success status for deleteDocument');
  });

  test('dispose() kills a running command and reports the signal', async () => {
    const ctx = new C8ctlRequestContext(transport);
    const pending = ctx.get('http://localhost:8080/v2/documents/hang');
    await new Promise((r) => setTimeout(r, 300));
    await ctx.dispose();
    const r = await pending;
    expect(r.status()).toBe(598);
    expect(await r.json()).toMatchObject({ killed: true, signal: 'SIGKILL' });
  });

  test('a request after dispose() rejects without spawning c8ctl', async () => {
    const ctx = new C8ctlRequestContext(transport);
    await ctx.dispose();
    const calls = ['get', 'post', 'put', 'patch', 'delete', 'head'] as const;
    for (const m of calls) {
      await expect(ctx[m]('http://localhost:8080/v2/documents/hang')).rejects.toThrow(/disposed/);
    }
    await expect(ctx.fetch('http://localhost:8080/v2/documents/hang')).rejects.toThrow(/disposed/);
  });

  test('a poll that resumes after dispose() rejects instead of starting a command', async () => {
    const ctx = new C8ctlRequestContext(transport);
    const poll = (async () => {
      await new Promise((r) => setTimeout(r, 100));
      return ctx.get('http://localhost:8080/v2/documents/hang');
    })();
    await ctx.dispose();
    await expect(poll).rejects.toThrow(/disposed/);
  });

  test('fetch() rejects a Request object instead of throwing', async () => {
    const ctx = new C8ctlRequestContext(transport);
    await expect(ctx.fetch({ url: () => 'x' })).rejects.toThrow(/URL string/);
  });
});
