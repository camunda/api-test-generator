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
 *                  Limitation: c8ctl authenticates every command, including the
 *                  cluster-admin `/cluster/v2/*` operations, with those same
 *                  CAMUNDA_* credentials. The HTTP suite's separate
 *                  CLUSTER_ADMIN_BASIC_AUTH_USER/_PASSWORD chain is not used, so
 *                  on a cluster with authentication the CAMUNDA_* principal must
 *                  also be allowed to call the cluster-admin operations, or those
 *                  steps fail with 401/403.
 *   C8CTL_BIN      the c8ctl to run (default `c8ctl` on PATH). A path ending
 *                  in .ts/.js/.mjs runs under the current Node, e.g. a c8ctl
 *                  checkout's src/index.ts.
 *   C8CTL_CALL_LOG optional JSONL file that records every command run.
 */

import type { ChildProcess } from 'node:child_process';
import { execFile, execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
/**
 * Operations whose success body is raw bytes (a document download), not JSON.
 * c8ctl writes those bytes straight to stdout, so neither the error-envelope
 * check nor the success-message check may look at their stdout.
 */
export const RAW_BODY_FILE = 'c8ctl-raw-body.json';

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
  // Matched raw (still percent-encoded): each captured path parameter is
  // decoded on its own, so an encoded `/` stays inside its parameter.
  const path = url.pathname;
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
  const values = new Map<string, string>();
  for (const [i, name] of route.params.entries()) {
    const raw = match[i + 1] ?? '';
    try {
      values.set(name, decodeURIComponent(raw));
    } catch {
      return { ok: false, error: `path parameter ${name} is not valid percent-encoding: ${raw}` };
    }
  }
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

/** Status used when c8ctl failed without saying how (crash, unparsable output). */
export const UNKNOWN_FAILURE_STATUS = 598;
/** Status used when a request has no matching c8ctl command. */
export const UNMAPPED_REQUEST_STATUS = 599;

/** Whether c8ctl printed its JSON error envelope (`{"status":"error",…}`). */
export function hasErrorEnvelope(stdout: string): boolean {
  return stdout.split('\n').some((l) => l.startsWith('{"status":"error"'));
}

/**
 * Turn c8ctl's JSON error envelope (`{"status":"error","code":…,"problem":…}`,
 * printed in JSON output mode) into the HTTP status and body the cluster
 * returned. The body is the RFC 9457 problem when there is one.
 *
 * The status comes only from the cluster's problem detail. An envelope with no
 * problem means c8ctl failed on its own (an unknown profile, a lookup it made
 * itself, a crash), so it maps to 598 with the envelope kept in the body: a
 * locally raised `not-found` must never pass as the cluster's 404.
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
        if (problem && typeof problem.status === 'number') {
          return { status: problem.status, body: JSON.stringify(problem) };
        }
        return { status: UNKNOWN_FAILURE_STATUS, body: JSON.stringify(envelope) };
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

/** Parse the raw-body operation list (a JSON array of operationIds). */
export function parseRawBodyList(json: string): Set<string> {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === 'string')) {
    throw new Error(`${RAW_BODY_FILE}: expected an array of operationIds`);
  }
  return new Set(parsed);
}

class C8ctlResponse implements APIResponse {
  private readonly bytes: Buffer;
  constructor(
    private readonly code: number,
    body: string | Buffer,
    private readonly requestUrl: string,
  ) {
    // Kept as bytes so binary downloads (documents) survive unchanged.
    this.bytes = typeof body === 'string' ? Buffer.from(body) : body;
  }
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
    return this.bytes.toString('utf8');
  }
  async body(): Promise<Buffer> {
    return Buffer.from(this.bytes);
  }
  async json(): Promise<unknown> {
    return JSON.parse(this.bytes.toString('utf8'));
  }
  async dispose(): Promise<void> {}
  async [Symbol.asyncDispose](): Promise<void> {}
}

type RequestOptions = NonNullable<Parameters<APIRequestContext['fetch']>[1]>;

interface CliRun {
  rc: number;
  stdout: Buffer;
  stderr: string;
  /** Set when the command was killed (timeout or dispose), e.g. `SIGTERM`. */
  signal?: string;
}

/**
 * Per-command limit. Kept below the suite's 60s test timeout so a hung c8ctl
 * fails its own step (as 598, with the signal in the body) instead of
 * outliving the test.
 */
export const COMMAND_TIMEOUT_MS = 50_000;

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
      // Playwright's worker sets NODE_OPTIONS (its TypeScript loader), which
      // must not leak into c8ctl. This also drops any NODE_OPTIONS of your
      // own (CA bundle, proxy flags); pass those through c8ctl's own
      // environment instead. A `.ts` C8CTL_BIN therefore needs a Node that
      // strips types by default (22.18+ or 23.6+).
      NODE_OPTIONS: '',
    };
    this.runSync(['output', 'json']);
  }

  runSync(args: string[]): string {
    return execFileSync(this.program, [...this.prefixArgs, ...args], {
      env: this.env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // Bounded like run(): a hung setup command would otherwise block the
      // worker's event loop with no test timeout able to fire.
      timeout: COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      // Keep c8ctl's status messages out of the test runner's output.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  run(args: string[], active?: Set<ChildProcess>): Promise<CliRun> {
    return new Promise((done) => {
      const child = execFile(
        this.program,
        [...this.prefixArgs, ...args],
        {
          env: this.env,
          maxBuffer: 64 * 1024 * 1024,
          timeout: COMMAND_TIMEOUT_MS,
          // Raw bytes: a document download may not be UTF-8.
          encoding: 'buffer',
        },
        (err, stdout, stderr) => {
          active?.delete(child);
          const signal = err?.signal ?? undefined;
          const rc = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          done({ rc, stdout, stderr: stderr.toString('utf8'), signal });
        },
      );
      active?.add(child);
    });
  }
}

function logCall(line: Record<string, unknown>): void {
  const file = process.env.C8CTL_CALL_LOG;
  if (file) appendFileSync(file, `${JSON.stringify(line)}\n`);
}

export interface Transport {
  cli: C8ctlCli;
  routes: Route[];
  successStatus: Map<string, number>;
  rawBody: Set<string>;
}

/**
 * Set up the CLI (data dir, output mode, catalog). The data dir is removed
 * when the process exits.
 */
export function createTransport(
  successStatus?: Map<string, number>,
  rawBody?: Set<string>,
): Transport {
  const cli = new C8ctlCli();
  process.once('exit', () => rmSync(cli.dataDir, { recursive: true, force: true }));
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    cli,
    routes: buildRoutes(parseCatalog(cli.runSync(['cluster-api', 'catalog']))),
    successStatus:
      successStatus ??
      parseSuccessStatusTable(readFileSync(join(here, SUCCESS_STATUS_FILE), 'utf8')),
    rawBody:
      rawBody ??
      (successStatus
        ? new Set()
        : parseRawBodyList(readFileSync(join(here, RAW_BODY_FILE), 'utf8'))),
  };
}

let shared: Transport | undefined;

/** One CLI setup per worker process. */
function transport(): Transport {
  shared ??= createTransport();
  return shared;
}

/** Playwright's `request` fixture, backed by the c8ctl CLI. */
export class C8ctlRequestContext implements APIRequestContext {
  private readonly transport: Transport;
  /** Commands still running, killed by dispose() so none outlives its test. */
  private readonly active = new Set<ChildProcess>();
  /** Set by dispose(); later requests reject instead of spawning c8ctl. */
  private disposed = false;

  constructor(t?: Transport) {
    this.transport = t ?? transport();
  }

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
  async fetch(
    urlOrRequest: string | { url(): string },
    options?: RequestOptions,
  ): Promise<APIResponse> {
    if (typeof urlOrRequest !== 'string') {
      throw new Error('c8ctl transport: fetch() takes a URL string, not a Request');
    }
    return this.send((options?.method ?? 'GET').toUpperCase(), urlOrRequest, options);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const child of this.active) child.kill('SIGKILL');
    this.active.clear();
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
  storageState(): ReturnType<APIRequestContext['storageState']> {
    throw new Error('c8ctl transport: storageState() is not supported');
  }

  private async send(method: string, url: string, options?: RequestOptions): Promise<APIResponse> {
    // A poll that resumes after teardown (e.g. a test timed out mid-sleep) must
    // not start a c8ctl process nobody will kill. Checked before anything
    // async, so no command can be spawned once dispose() has run.
    if (this.disposed) {
      throw new Error(`c8ctl transport: ${method} ${url} after the request context was disposed`);
    }
    const target = new URL(url);
    for (const [k, v] of paramEntries(options?.params)) target.searchParams.append(k, v);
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
    const uploadDir = hasMultipart(options) ? mkdtempSync(join(cli.dataDir, 'upload-')) : undefined;
    let run: CliRun;
    try {
      args.push(...bodyArgs(command, options, uploadDir));
      run = await cli.run(args, this.active);
    } finally {
      if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
    }
    const { rc, stdout, stderr, signal } = run;
    const operationId = command.operationId;
    if (signal) {
      const body = { c8ctlTransport: `c8ctl was killed (${signal})`, killed: true, signal };
      logCall({ operationId, args, rc, signal, status: UNKNOWN_FAILURE_STATUS, stderr });
      return new C8ctlResponse(UNKNOWN_FAILURE_STATUS, JSON.stringify(body), url);
    }
    const text = stdout.toString('utf8');
    // c8ctl may print its error envelope on either stream. stdout is only
    // checked when it carries CLI output: a raw download is the document's
    // own bytes, which may look like an envelope.
    const raw = this.transport.rawBody.has(operationId);
    const envelope = hasErrorEnvelope(stderr) || (!raw && hasErrorEnvelope(text));
    if (rc === 0 && !envelope) {
      const status = this.transport.successStatus.get(operationId);
      if (status === undefined) {
        const error = `no success status for ${operationId} in ${SUCCESS_STATUS_FILE}`;
        logCall({ operationId, args, rc, status: UNKNOWN_FAILURE_STATUS, error });
        return new C8ctlResponse(
          UNKNOWN_FAILURE_STATUS,
          JSON.stringify({ c8ctlTransport: error }),
          url,
        );
      }
      logCall({ operationId, args, rc, status });
      const empty = !raw && successBody(text) === '';
      return new C8ctlResponse(status, empty ? '' : stdout, url);
    }
    const failure = parseErrorOutput(text, stderr);
    logCall({ operationId, args, rc, status: failure.status, stderr });
    return new C8ctlResponse(failure.status, failure.body, url);
  }
}

/**
 * Query params in any shape Playwright accepts (object, URLSearchParams,
 * query string), as key/value pairs with repeated keys kept.
 */
export function paramEntries(params: RequestOptions['params']): [string, string][] {
  if (params === undefined) return [];
  if (typeof params === 'string' || params instanceof URLSearchParams) {
    return [...new URLSearchParams(params)];
  }
  return Object.entries(params).map(([k, v]) => [k, String(v)]);
}

function hasMultipart(options?: RequestOptions): boolean {
  return options?.multipart !== undefined;
}

/**
 * `--body` for JSON bodies; one file flag per uploaded part, staged under
 * `uploadDir`. Plain multipart fields go into `--body`, which c8ctl merges
 * with the files into the multipart form.
 */
export function bodyArgs(
  command: CatalogCommand,
  options: RequestOptions | undefined,
  uploadDir: string | undefined,
): string[] {
  if (options?.form !== undefined) {
    throw new Error('c8ctl transport: form bodies are not supported');
  }
  const multipart = options?.multipart;
  if (multipart !== undefined) {
    if (multipart instanceof FormData) {
      throw new Error('c8ctl transport: FormData multipart bodies are not supported');
    }
    if (uploadDir === undefined) {
      throw new Error('c8ctl transport: multipart body without an upload directory');
    }
    const args: string[] = [];
    const fields: Record<string, string | number | boolean> = {};
    const dir = uploadDir;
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
