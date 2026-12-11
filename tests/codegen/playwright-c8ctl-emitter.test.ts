// playwright-c8ctl: the Playwright suite run through the c8ctl CLI. The
// emitter must stay a pure delegate of PlaywrightEmitter (only the `test`
// import differs), and the vendored transport must map requests to c8ctl
// commands and c8ctl results back to HTTP statuses.

import { describe, expect, test } from 'vitest';
import { PlaywrightEmitter } from '../../materializer/src/playwright/emitter.ts';
import {
  PLAYWRIGHT_C8CTL_EMITTER_ID,
  PlaywrightC8ctlEmitter,
  rewriteTestImport,
  successStatusTable,
  usesPlaywrightRuntime,
} from '../../materializer/src/playwright-c8ctl/emitter.ts';
import {
  apiPath,
  buildRoutes,
  type CatalogCommand,
  parseCatalog,
  parseErrorOutput,
  parseSuccessStatusTable,
  resolveRequest,
  successBody,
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

  test('an envelope without a problem falls back to its error code', () => {
    const stderr = JSON.stringify({ status: 'error', code: 'conflict', message: 'm' });
    expect(parseErrorOutput('', stderr).status).toBe(409);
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
