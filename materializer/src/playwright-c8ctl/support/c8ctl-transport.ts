/**
 * c8ctl transport for the generated Playwright suite.
 *
 * Implements Playwright's `APIRequestContext` by running every request as a
 * c8ctl command (`c8ctl cluster-api <words> <positionals> --flag=… --body=…`)
 * instead of sending it over HTTP. The generated suite keeps all of its own
 * logic (seeding, extraction, eventual waits, response validation); only the
 * transport changes, so the same scenarios test the CLI end to end.
 *
 * The request URL is mapped to a command through `c8ctl cluster-api catalog`
 * (method + path template → command words, positionals and flags), so the
 * transport has no per-operation knowledge of its own.
 *
 * Environment:
 *   API_BASE_URL   cluster REST address (default http://localhost:8080/v2);
 *                  passed to c8ctl as CAMUNDA_BASE_URL. Credentials come from
 *                  the usual CAMUNDA_* variables, which c8ctl reads itself.
 *   C8CTL_BIN      the c8ctl to run (default `c8ctl` on PATH). A path ending
 *                  in .ts/.js/.mjs runs under the current Node, e.g. a c8ctl
 *                  checkout's src/index.ts.
 *   C8CTL_CALL_LOG optional JSONL file that records every command run.
 */
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { APIRequestContext, APIResponse } from '@playwright/test';

/**
 * operationId → the status a successful call returns (the lowest 2xx in the
 * spec). The emitter writes this table next to this module at codegen time,
 * because c8ctl reports success without an HTTP status.
 */
export const SUCCESS_STATUS_FILE = 'c8ctl-success-status.json';

/** One `cluster-api` command, as listed by `c8ctl cluster-api catalog`. */
export interface CatalogFlag {
  name: string;
  queryParam?: string;
  bodyField?: string;
}
export interface CatalogCommand {
  command: string;
  operationId: string;
  method: string;
  path: string;
  positionals: string[];
  flags: CatalogFlag[];
}

export interface Route {
  command: CatalogCommand;
  regex: RegExp;
  params: string[];
  /** Length of the path template without its parameters; longest wins. */
  literalLength: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

function toFlag(v: unknown): CatalogFlag | undefined {
  if (!isRecord(v) || typeof v.name !== 'string') return undefined;
  return {
    name: v.name,
    queryParam: typeof v.queryParam === 'string' ? v.queryParam : undefined,
    bodyField: typeof v.bodyField === 'string' ? v.bodyField : undefined,
  };
}

/** Parse the JSON printed by `c8ctl cluster-api catalog`. */
export function parseCatalog(json: string): CatalogCommand[] {
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed) || !Array.isArray(parsed.commands)) {
    throw new Error('c8ctl cluster-api catalog: expected an object with a `commands` array');
  }
  const out: CatalogCommand[] = [];
  for (const c of parsed.commands) {
    if (
      !isRecord(c) ||
      typeof c.command !== 'string' ||
      typeof c.operationId !== 'string' ||
      typeof c.method !== 'string' ||
      typeof c.path !== 'string' ||
      !isStringArray(c.positionals) ||
      !Array.isArray(c.flags)
    ) {
      throw new Error(`c8ctl cluster-api catalog: malformed entry ${JSON.stringify(c)}`);
    }
    const flags = c.flags.map(toFlag).filter((f): f is CatalogFlag => f !== undefined);
    out.push({
      command: c.command,
      operationId: c.operationId,
      method: c.method.toUpperCase(),
      path: c.path,
      positionals: c.positionals,
      flags,
    });
  }
  return out;
}

export function buildRoutes(commands: readonly CatalogCommand[]): Route[] {
  return commands.map((command) => {
    const params: string[] = [];
    const pattern = command.path
      .replace(/[.*+?^$()|[\]\\]/g, '\\$&')
      .replace(/\{([^}]+)\}/g, (_m, name: string) => {
        params.push(name);
        return '([^/]+)';
      });
    return {
      command,
      regex: new RegExp(`^${pattern}$`),
      params,
      literalLength: command.path.replace(/\{[^}]+\}/g, '').length,
    };
  });
}

/**
 * The API path of a request URL, relative to the base URL's path
 * (`/v2/process-instances/1` → `/process-instances/1`). A URL outside the
 * base path (cluster-admin operations under `/cluster/v2/…`) keeps its full
 * path, which is how the catalog lists those operations.
 */
export function apiPath(url: URL, basePath: string): string {
  const path = decodeURIComponent(url.pathname);
  const base = basePath.replace(/\/+$/, '');
  if (base && (path === base || path.startsWith(`${base}/`))) return path.slice(base.length);
  return path;
}

export type Resolution =
  | { ok: true; command: CatalogCommand; args: string[] }
  | { ok: false; error: string };

/** Map a request to c8ctl arguments: command words, positionals, query flags. */
export function resolveRequest(
  routes: readonly Route[],
  method: string,
  url: URL,
  basePath: string,
): Resolution {
  const path = apiPath(url, basePath);
  let best: { route: Route; match: RegExpExecArray } | undefined;
  for (const route of routes) {
    if (route.command.method !== method) continue;
    const match = route.regex.exec(path);
    if (match && (!best || route.literalLength > best.route.literalLength)) {
      best = { route, match };
    }
  }
  if (!best) return { ok: false, error: `no cluster-api command for ${method} ${path}` };
  const { route, match } = best;
  const values = new Map(route.params.map((name, i) => [name, match[i + 1] ?? '']));
  const args = route.command.command.split(' ');
  for (const p of route.command.positionals) {
    const value = values.get(p);
    if (value === undefined) {
      return {
        ok: false,
        error: `positional ${p} is not a path parameter of ${route.command.path}`,
      };
    }
    args.push(value);
  }
  for (const [key, value] of url.searchParams) {
    const flag = route.command.flags.find((f) => f.queryParam === key);
    if (!flag) {
      return { ok: false, error: `query parameter ${key} has no flag on ${route.command.command}` };
    }
    args.push(`--${flag.name}=${value}`);
  }
  return { ok: true, command: route.command, args };
}

/** HTTP status for a c8ctl error code when the cluster sent no problem detail. */
const STATUS_BY_ERROR_CODE: Readonly<Record<string, number>> = {
  'invalid-input': 400,
  'request-rejected': 400,
  unauthorized: 401,
  forbidden: 403,
  'not-found': 404,
  conflict: 409,
};

/** Status used when c8ctl failed without saying how (crash, unparsable output). */
export const UNKNOWN_FAILURE_STATUS = 598;
/** Status used when a request has no matching c8ctl command. */
export const UNMAPPED_REQUEST_STATUS = 599;

/**
 * Turn c8ctl's JSON error envelope (`{"status":"error","code":…,"problem":…}`,
 * printed in JSON output mode) into the HTTP status and body the cluster
 * returned. The body is the RFC 9457 problem when there is one.
 */
export function parseErrorOutput(stdout: string, stderr: string): { status: number; body: string } {
  const lines = `${stdout}\n${stderr}`.split('\n');
  const line =
    lines.find((l) => l.startsWith('{"status":"error"')) ?? lines.find((l) => l.startsWith('{'));
  if (line) {
    try {
      const envelope: unknown = JSON.parse(line);
      if (isRecord(envelope)) {
        const problem = isRecord(envelope.problem) ? envelope.problem : undefined;
        const fromProblem = typeof problem?.status === 'number' ? problem.status : undefined;
        const fromCode =
          typeof envelope.code === 'string' ? STATUS_BY_ERROR_CODE[envelope.code] : undefined;
        return {
          status: fromProblem ?? fromCode ?? UNKNOWN_FAILURE_STATUS,
          body: JSON.stringify(problem ?? envelope),
        };
      }
    } catch {
      // Not JSON after all: fall through to the raw output.
    }
  }
  return { status: UNKNOWN_FAILURE_STATUS, body: JSON.stringify({ stdout, stderr }) };
}

/**
 * The response body of a successful command. Operations without a response
 * body print a success message (`… succeeded` or a `{"status":"success"}`
 * envelope); those become an empty body, as over HTTP.
 */
export function successBody(stdout: string): string {
  const out = stdout.trim();
  if (/^\S.* succeeded$/.test(out) || out.startsWith('{"status":"success"')) return '';
  return stdout;
}

/** Parse the success-status table; unknown shapes are an error, not a default. */
export function parseSuccessStatusTable(json: string): Map<string, number> {
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed)) throw new Error(`${SUCCESS_STATUS_FILE}: expected an object`);
  const table = new Map<string, number>();
  for (const [operationId, status] of Object.entries(parsed)) {
    if (typeof status !== 'number') {
      throw new Error(`${SUCCESS_STATUS_FILE}: status of ${operationId} is not a number`);
    }
    table.set(operationId, status);
  }
  return table;
}

class C8ctlResponse implements APIResponse {
  constructor(
    private readonly code: number,
    private readonly bodyText: string,
    private readonly requestUrl: string,
  ) {}
  url(): string {
    return this.requestUrl;
  }
  status(): number {
    return this.code;
  }
  ok(): boolean {
    return this.code >= 200 && this.code < 300;
  }
  statusText(): string {
    return '';
  }
  headers(): { [key: string]: string } {
    return {};
  }
  headersArray(): Array<{ name: string; value: string }> {
    return [];
  }
  async text(): Promise<string> {
    return this.bodyText;
  }
  async body(): Promise<Buffer> {
    return Buffer.from(this.bodyText);
  }
  async json(): Promise<unknown> {
    return JSON.parse(this.bodyText);
  }
  async dispose(): Promise<void> {}
  async [Symbol.asyncDispose](): Promise<void> {}
}

type RequestOptions = NonNullable<Parameters<APIRequestContext['fetch']>[1]>;

interface CliRun {
  rc: number;
  stdout: string;
  stderr: string;
}

/** Runs c8ctl with an isolated data dir, JSON output and the suite's cluster. */
class C8ctlCli {
  readonly dataDir = mkdtempSync(join(tmpdir(), 'c8ctl-transport-'));
  readonly basePath: string;
  private readonly program: string;
  private readonly prefixArgs: string[];
  private readonly env: NodeJS.ProcessEnv;

  constructor() {
    const baseUrl = process.env.API_BASE_URL || 'http://localhost:8080/v2';
    this.basePath = new URL(baseUrl).pathname;
    const bin = process.env.C8CTL_BIN || 'c8ctl';
    const runsUnderNode = /\.(ts|js|mjs|cjs)$/.test(bin);
    this.program = runsUnderNode ? process.execPath : bin;
    this.prefixArgs = runsUnderNode ? [bin] : [];
    this.env = {
      ...process.env,
      C8CTL_DATA_DIR: this.dataDir,
      CAMUNDA_BASE_URL: baseUrl,
      NODE_OPTIONS: '',
    };
    this.runSync(['output', 'json']);
  }

  runSync(args: string[]): string {
    return execFileSync(this.program, [...this.prefixArgs, ...args], {
      env: this.env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // Keep c8ctl's status messages out of the test runner's output.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  run(args: string[]): Promise<CliRun> {
    return new Promise((done) => {
      execFile(
        this.program,
        [...this.prefixArgs, ...args],
        { env: this.env, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
        (err, stdout, stderr) => {
          const rc = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          done({ rc, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }
}

function logCall(line: Record<string, unknown>): void {
  const file = process.env.C8CTL_CALL_LOG;
  if (file) appendFileSync(file, `${JSON.stringify(line)}\n`);
}

interface Transport {
  cli: C8ctlCli;
  routes: Route[];
  successStatus: Map<string, number>;
}

let shared: Transport | undefined;

/** One CLI setup (data dir, output mode, catalog) per worker process. */
function transport(): Transport {
  if (!shared) {
    const cli = new C8ctlCli();
    const here = dirname(fileURLToPath(import.meta.url));
    shared = {
      cli,
      routes: buildRoutes(parseCatalog(cli.runSync(['cluster-api', 'catalog']))),
      successStatus: parseSuccessStatusTable(readFileSync(join(here, SUCCESS_STATUS_FILE), 'utf8')),
    };
  }
  return shared;
}

/** Playwright's `request` fixture, backed by the c8ctl CLI. */
export class C8ctlRequestContext implements APIRequestContext {
  private readonly transport = transport();

  get(url: string, options?: RequestOptions): Promise<APIResponse> {
    return this.send('GET', url, options);
  }
  post(url: string, options?: RequestOptions): Promise<APIResponse> {
    return this.send('POST', url, options);
  }
  put(url: string, options?: RequestOptions): Promise<APIResponse> {
    return this.send('PUT', url, options);
  }
  patch(url: string, options?: RequestOptions): Promise<APIResponse> {
    return this.send('PATCH', url, options);
  }
  delete(url: string, options?: RequestOptions): Promise<APIResponse> {
    return this.send('DELETE', url, options);
  }
  head(url: string, options?: RequestOptions): Promise<APIResponse> {
    return this.send('HEAD', url, options);
  }
  fetch(urlOrRequest: string | { url(): string }, options?: RequestOptions): Promise<APIResponse> {
    if (typeof urlOrRequest !== 'string') {
      throw new Error('c8ctl transport: fetch() takes a URL string, not a Request');
    }
    return this.send((options?.method ?? 'GET').toUpperCase(), urlOrRequest, options);
  }
  async dispose(): Promise<void> {}
  async [Symbol.asyncDispose](): Promise<void> {}
  storageState(): ReturnType<APIRequestContext['storageState']> {
    throw new Error('c8ctl transport: storageState() is not supported');
  }

  private async send(method: string, url: string, options?: RequestOptions): Promise<APIResponse> {
    const target = new URL(url);
    for (const [k, v] of Object.entries(options?.params ?? {})) {
      target.searchParams.set(k, String(v));
    }
    const { cli, routes } = this.transport;
    const resolution = resolveRequest(routes, method, target, cli.basePath);
    if (!resolution.ok) {
      logCall({ method, url, mappingError: resolution.error });
      return new C8ctlResponse(
        UNMAPPED_REQUEST_STATUS,
        JSON.stringify({ c8ctlTransport: resolution.error }),
        url,
      );
    }
    const { command, args } = resolution;
    args.push(...this.bodyArgs(command, options));
    const { rc, stdout, stderr } = await cli.run(args);
    if (rc === 0) {
      const status = this.transport.successStatus.get(command.operationId) ?? 200;
      logCall({ operationId: command.operationId, args, rc, status });
      return new C8ctlResponse(status, successBody(stdout), url);
    }
    const failure = parseErrorOutput(stdout, stderr);
    logCall({ operationId: command.operationId, args, rc, status: failure.status, stderr });
    return new C8ctlResponse(failure.status, failure.body, url);
  }

  /** `--body` for JSON bodies; one file flag per uploaded part. */
  private bodyArgs(command: CatalogCommand, options?: RequestOptions): string[] {
    if (options?.form !== undefined) {
      throw new Error('c8ctl transport: form bodies are not supported');
    }
    const multipart = options?.multipart;
    if (multipart !== undefined) {
      if (multipart instanceof FormData) {
        throw new Error('c8ctl transport: FormData multipart bodies are not supported');
      }
      const args: string[] = [];
      const fields: Record<string, string | number | boolean> = {};
      const dir = mkdtempSync(join(this.transport.cli.dataDir, 'upload-'));
      for (const [key, value] of Object.entries(multipart)) {
        if (typeof value !== 'object') {
          fields[key] = value;
          continue;
        }
        if (!('buffer' in value)) {
          throw new Error(`c8ctl transport: multipart part ${key} must be a buffer, not a stream`);
        }
        const flag =
          command.flags.find((f) => f.bodyField === key) ??
          command.flags.find((f) => f.name === 'file');
        if (!flag) {
          throw new Error(`c8ctl transport: ${command.command} has no flag for part ${key}`);
        }
        // One sub-directory per part keeps repeated file names apart.
        const partDir = join(dir, `${args.length}`);
        mkdirSync(partDir, { recursive: true });
        const file = join(partDir, value.name);
        writeFileSync(file, value.buffer);
        args.push(`--${flag.name}=${file}`);
      }
      if (Object.keys(fields).length > 0) args.push(`--body=${JSON.stringify(fields)}`);
      return args;
    }
    if (options?.data === undefined) return [];
    const data = options.data;
    if (typeof data === 'string') return [`--body=${data}`];
    if (Buffer.isBuffer(data)) return [`--body=${data.toString('utf8')}`];
    return [`--body=${JSON.stringify(data)}`];
  }
}
