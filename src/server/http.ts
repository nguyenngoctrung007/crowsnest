import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Collector, CollectorRecord } from '../core/ports.ts';
import type { Price } from './pricing.ts';
import type { Store } from './store/store.ts';
import { HttpError, matchApi, type ApiContext } from './routes.ts';
import { createOpener, isOpenTarget, RateLimiter, realDir, usableDir, type Opener } from './open.ts';
import { ControlHub } from './control.ts';
import type { SessionProcess } from './session-process.ts';
import { applySecurityHeaders, checkRequest, tokenMatches } from './security.ts';
import { SseHub } from './sse.ts';
import { loadStatic } from './static.ts';
import { toRecordViews } from './views.ts';

export interface ServerOptions {
  port: number; store: Store; collector: Collector; pricing: Record<string, Price>;
  webRoot: string | null; hookToken: string; tz?: string; version?: string;
  opener?: Opener; // injected by tests; defaults to launching real programs
  control?: ControlHub; // away mode and held control-hook requests; a fresh hub (owned and closed by the server) by default
  // Stops / resumes sessions. The caller builds it (createSessionProcess needs Claude's sessions dir, and the server
  // never imports adapters); without one, stop and resume answer 501.
  sessionProcess?: SessionProcess;
  timeouts?: { requestMs?: number; headersMs?: number }; // tests only: shorten the server's request timeouts
}
export interface RunningServer {
  url: string; port: number;
  control: ControlHub;
  close(): Promise<void>;
  // Broadcasts records (the changed rows returned by store.apply) to SSE clients.
  publish(records: CollectorRecord[]): void;
}

const HOST = '127.0.0.1';
const HOOK_BODY_LIMIT = 64 * 1024;
const DISCARD_LIMIT = 1024 * 1024; // unread body we are willing to drain after an early reply
const AGENT_KIND = /^[a-z0-9][a-z0-9-]{0,31}$/;
const OPEN_BODY_LIMIT = 1024;
const CONTROL_HOOK_PATH = 'claude-code/control';
const CONTROL_HOOK_BODY_LIMIT = 256 * 1024;
const CONTROL_BODY_LIMIT = 8 * 1024;
// A 4000-char message may need up to 6 bytes per char once JSON-escaped (\uXXXX); 8 KB would cut legitimate replies.
const RESOLVE_BODY_LIMIT = 32 * 1024;
const PENDING_ID = /^[0-9a-f]{16}$/;
const NO_SESSION_PROCESS: SessionProcess = {
  stop: async () => 'not_supported',
  resume: () => 'not_supported',
};
const isPlainObject =(v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) { res.destroy(); return; }
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, ...extra });
  res.end(data);
}
const sendError = (res: ServerResponse, status: number, error: string, extra?: Record<string, string>): void =>
  sendJson(res, status, { error }, extra);

// Drains an unwanted request body so the reply can be read by the client, but cuts the
// connection when the client keeps sending far more than any legitimate request would.
function discard(req: IncomingMessage): void {
  let n = 0;
  req.on('data', (chunk: Buffer) => { n += chunk.length; if (n > DISCARD_LIMIT) req.destroy(); });
  req.on('error', () => {});
  req.resume();
}

// Reads at most `limit` bytes. 'too_large' as soon as the limit is crossed (the rest is discarded).
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | 'too_large' | 'aborted'> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = (v: Buffer | 'too_large' | 'aborted'): void => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      resolve(v);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) { done('too_large'); discard(req); return; }
      chunks.push(chunk);
    };
    const onEnd = (): void => done(Buffer.concat(chunks));
    const onError = (): void => done('aborted');
    const onClose = (): void => { if (!req.complete) done('aborted'); };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

const isJson = (req: IncomingMessage): boolean =>
  (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';

// Reads a JSON body of at most `limit` bytes and replies itself on failure (null = already answered).
async function readJson(req: IncomingMessage, res: ServerResponse, limit: number): Promise<{ value: unknown } | null> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > DISCARD_LIMIT) {
    sendError(res, 413, 'payload too large', { Connection: 'close' });
    res.on('finish', () => req.destroy());
    return null;
  }
  if (declared > limit) { discard(req); sendError(res, 413, 'payload too large'); return null; }
  const body = await readBody(req, limit);
  if (body === 'aborted') return null;
  if (body === 'too_large') { sendError(res, 413, 'payload too large'); return null; }
  try { return { value: JSON.parse(body.toString('utf8')) }; } catch { sendError(res, 400, 'bad request'); return null; }
}

function decodeSegments(raw: string): string[] | null {
  try { return raw.split('/').map((s) => decodeURIComponent(s)); } catch { return null; }
}

// Away mode only holds requests from sessions the store knows as interactive; unknown ones are let through.
export const interactiveIn = (store: Store) => (id: string): boolean => store.getSession(id)?.mode === 'interactive';

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  if (opts.tz !== undefined) {
    try { new Intl.DateTimeFormat('en-CA', { timeZone: opts.tz }); } catch { throw new Error(`Invalid time zone: ${opts.tz}`); }
  }
  const ctx: ApiContext = { store: opts.store, collector: opts.collector, pricing: opts.pricing, tz: opts.tz, version: opts.version };
  const hub = new SseHub();
  let webRoot: string | null = null;
  if (opts.webRoot !== null) {
    try { webRoot = await realpath(opts.webRoot); } catch { webRoot = null; }
  }
  let port = 0;
  const opener = opts.opener ?? createOpener();
  const openLimiter = new RateLimiter(5, 10_000);
  const controlLimiter = new RateLimiter(20, 10_000);
  const ownsControl = opts.control === undefined;
  const control = opts.control ?? new ControlHub({ isInteractive: interactiveIn(opts.store) });
  const sessionProcess: SessionProcess = opts.sessionProcess ?? NO_SESSION_PROCESS;
  const unsubscribe = control.subscribe((s) => hub.send('control', s));

  async function handleHook(req: IncomingMessage, res: ServerResponse, agentKind: string): Promise<void> {
    const reject = (status: number, error: string, extra?: Record<string, string>): void => {
      discard(req);
      sendError(res, status, error, extra);
    };
    if (req.method !== 'POST') return reject(405, 'method not allowed', { Allow: 'POST' });
    if (!AGENT_KIND.test(agentKind)) return reject(404, 'not found');
    if (!tokenMatches(req.headers['x-crowsnest-token'], opts.hookToken)) return reject(401, 'unauthorized');
    if (!isJson(req)) return reject(415, 'unsupported media type');
    const body = await readJson(req, res, HOOK_BODY_LIMIT);
    if (!body) return;
    res.writeHead(204);
    res.end();
    setImmediate(() => {
      try { opts.collector.ingestHook(agentKind, body.value); } catch { /* collector errors never reach the client */ }
    });
  }

  const reject = (req: IncomingMessage, res: ServerResponse, status: number, error: string,
    extra?: Record<string, string>): void => {
    discard(req);
    sendError(res, status, error, extra);
  };

  // Guard for every route that makes the machine act (start a program, decide for Claude, stop a session).
  // Beyond checkRequest it demands proof the call came from our own page: an exact Origin (a plain form or a
  // no-cors fetch from another site cannot fake it), Sec-Fetch-Site same-origin when sent (another local port is
  // same-site, not same-origin) and a custom header (forces a CORS preflight we never answer). It runs before
  // any lookup, so a foreign caller learns nothing about which ids exist. false = already answered.
  function browserGuard(req: IncomingMessage, res: ServerResponse, action: string): boolean {
    if (req.method !== 'POST') { reject(req, res, 405, 'method not allowed', { Allow: 'POST' }); return false; }
    const origin = req.headers.origin?.toLowerCase();
    const site = req.headers['sec-fetch-site'];
    if ((origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`)
      || (site !== undefined && site.toLowerCase() !== 'same-origin')
      || req.headers['x-crowsnest-action'] !== action) {
      reject(req, res, 403, 'forbidden');
      return false;
    }
    return true;
  }

  // JSON content type, then a body of at most `limit` bytes. null = already answered.
  async function readGuardedJson(req: IncomingMessage, res: ServerResponse, limit: number): Promise<{ value: unknown } | null> {
    if (!isJson(req)) { reject(req, res, 415, 'unsupported media type'); return null; }
    return readJson(req, res, limit);
  }

  // The only route that makes the machine start a program. The folder comes from the store, never the request.
  async function handleOpen(req: IncomingMessage, res: ServerResponse, kind: string, id: string): Promise<void> {
    if (!browserGuard(req, res, 'open')) return;
    const dir = kind === 'sessions' ? opts.store.getSession(id)?.cwd : opts.store.getWorkspace(id)?.path;
    if (dir === undefined || dir === null || dir === '') return reject(req, res, 404, 'not found');
    const body = await readGuardedJson(req, res, OPEN_BODY_LIMIT);
    if (!body) return;
    const target = (body.value as { target?: unknown } | null)?.target;
    if (typeof body.value !== 'object' || Array.isArray(body.value) || !isOpenTarget(target)) {
      return sendError(res, 400, 'bad request');
    }
    if (!openLimiter.take()) return sendError(res, 429, 'too many requests');
    // Check the folder as stored, then again with links resolved: a junction must not lead to a network share.
    const real = usableDir(dir) ? realDir(dir) : null;
    if (real === null || !usableDir(real)) return sendError(res, 409, 'folder missing');
    const result = opener.open(target, real);
    if (result === 'app_not_found') return sendError(res, 503, 'app not found');
    if (result === 'not_supported') return sendError(res, 501, 'not supported');
    res.writeHead(204);
    res.end();
  }

  // The control hook. Same token as the observing hook; held until the user decides on the dashboard, away mode
  // ends, the hold times out or the hook disconnects. The full payload only ever lives in the hub's memory.
  async function handleControlHook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') return reject(req, res, 405, 'method not allowed', { Allow: 'POST' });
    if (!tokenMatches(req.headers['x-crowsnest-token'], opts.hookToken)) return reject(req, res, 401, 'unauthorized');
    if (!isJson(req)) return reject(req, res, 415, 'unsupported media type');
    const body = await readJson(req, res, CONTROL_HOOK_BODY_LIMIT);
    if (!body) return;
    // The request is fully read, so requestTimeout/headersTimeout (which bound receiving it) no longer apply,
    // keepAliveTimeout only counts between requests and server.timeout is 0: nothing cuts the hold but the hub.
    const ac = new AbortController();
    const onClose = (): void => ac.abort();
    res.on('close', onClose);
    if (res.destroyed || req.socket.destroyed) ac.abort();
    let out: unknown | null = null;
    try { out = await control.hold(body.value, ac.signal); } finally { res.off('close', onClose); }
    if (res.destroyed || res.writableEnded) return;
    if (out === null) { res.writeHead(204); res.end(); return; }
    sendJson(res, 200, { output: out });
  }

  async function handleAway(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!browserGuard(req, res, 'control')) return;
    const body = await readGuardedJson(req, res, CONTROL_BODY_LIMIT);
    if (!body) return;
    const v = body.value;
    const hours = isPlainObject(v) ? v.hours : undefined;
    if (!isPlainObject(v) || typeof v.on !== 'boolean'
      || (hours !== undefined && (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24))) {
      return sendError(res, 400, 'bad request');
    }
    if (!controlLimiter.take()) return sendError(res, 429, 'too many requests');
    sendJson(res, 200, control.setAway(v.on, hours));
  }

  async function handleResolve(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    if (!browserGuard(req, res, 'control')) return;
    const body = await readGuardedJson(req, res, RESOLVE_BODY_LIMIT);
    if (!body) return;
    if (!controlLimiter.take()) return sendError(res, 429, 'too many requests');
    if (!PENDING_ID.test(id)) return sendError(res, 404, 'not found');
    const r = control.resolve(id, body.value as never); // the hub validates the shape itself
    if (r === 'not_found') return sendError(res, 404, 'not found');
    if (r === 'bad_action') return sendError(res, 400, 'bad request');
    res.writeHead(204);
    res.end();
  }

  // Stop a running session / resume an ended one. The session and its folder come from the store only.
  async function handleSessionAction(req: IncomingMessage, res: ServerResponse, id: string,
    action: 'stop' | 'resume'): Promise<void> {
    if (!browserGuard(req, res, 'control')) return;
    const s = opts.store.getSession(id);
    if (!s) return reject(req, res, 404, 'not found');
    const body = await readGuardedJson(req, res, CONTROL_BODY_LIMIT);
    if (!body) return;
    if (!isPlainObject(body.value)) return sendError(res, 400, 'bad request');
    if (!controlLimiter.take()) return sendError(res, 429, 'too many requests');
    if (action === 'stop') {
      const r = await sessionProcess.stop(s);
      if (r === 'not_running') return sendError(res, 409, 'not running');
      if (r === 'not_supported') return sendError(res, 501, 'not supported');
      if (r === 'failed') return sendError(res, 500, 'failed');
    } else {
      if (s.status !== 'ended') return sendError(res, 409, 'not ended');
      // Same folder checks as open: as stored, then with links resolved (a junction must not lead to a share).
      const real = s.cwd !== null && usableDir(s.cwd) ? realDir(s.cwd) : null;
      if (real === null || !usableDir(real)) return sendError(res, 409, 'folder missing');
      const r = sessionProcess.resume(s, real);
      if (r === 'app_not_found') return sendError(res, 503, 'app not found');
      if (r === 'not_supported') return sendError(res, 501, 'not supported');
      if (r === 'bad_id') return sendError(res, 400, 'bad request');
    }
    res.writeHead(204);
    res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const qi = rawUrl.indexOf('?');
    const rawPath = qi === -1 ? rawUrl : rawUrl.slice(0, qi);
    const query = new URLSearchParams(qi === -1 ? '' : rawUrl.slice(qi + 1));
    const isApi = rawPath === '/api' || rawPath.startsWith('/api/');
    const hookKind = rawPath.startsWith('/api/hooks/') ? rawPath.slice('/api/hooks/'.length) : null;
    applySecurityHeaders(res, isApi);

    const denied = checkRequest(req, port, hookKind !== null);
    if (denied) { discard(req); return sendError(res, denied.status, denied.error); }
    if (hookKind === CONTROL_HOOK_PATH) return handleControlHook(req, res);
    if (hookKind !== null) return handleHook(req, res, hookKind);
    const seg = isApi ? decodeSegments(rawPath.slice('/api/'.length)) : null;
    if (seg !== null && seg.length === 3 && (seg[0] === 'sessions' || seg[0] === 'workspaces') && seg[2] === 'open') {
      return handleOpen(req, res, seg[0], seg[1]!);
    }
    if (seg !== null && seg.length === 3 && seg[0] === 'sessions' && (seg[2] === 'stop' || seg[2] === 'resume')) {
      return handleSessionAction(req, res, seg[1]!, seg[2]);
    }
    if (seg !== null && seg[0] === 'control' && seg.length === 2 && seg[1] === 'away') return handleAway(req, res);
    if (seg !== null && seg[0] === 'control' && seg.length === 3 && seg[1] === 'pending') {
      return handleResolve(req, res, seg[2]!);
    }
    discard(req); // nothing below reads a request body
    if (!rawPath.startsWith('/')) return sendError(res, 400, 'bad request');

    if (isApi) {
      if (seg === null) return sendError(res, 400, 'bad request');
      if (seg.length === 1 && seg[0] === 'stream') {
        if (req.method !== 'GET') return sendError(res, 405, 'method not allowed', { Allow: 'GET' });
        if (!hub.add(res)) sendError(res, 503, 'too many streams');
        return;
      }
      if (seg.length === 1 && seg[0] === 'control') {
        if (req.method !== 'GET') return sendError(res, 405, 'method not allowed', { Allow: 'GET' });
        return sendJson(res, 200, control.state());
      }
      const handler = matchApi(ctx, seg);
      if (!handler) return sendError(res, 404, 'not found');
      if (req.method !== 'GET') return sendError(res, 405, 'method not allowed', { Allow: 'GET' });
      const out = await handler(query);
      return sendJson(res, out.status, out.body);
    }

    if (req.method !== 'GET') return sendError(res, 405, 'method not allowed', { Allow: 'GET' });
    const file = webRoot === null ? null : await loadStatic(webRoot, rawPath);
    if (!file) return sendError(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': file.contentType, 'Content-Length': file.body.length, 'Cache-Control': 'no-cache' });
    res.end(file.body);
  }

  // connectionsCheckingInterval makes headersTimeout/requestTimeout fire promptly (default check is every 30 s)
  const server = createServer({ connectionsCheckingInterval: 1_000 }, (req, res) => {
    handle(req, res).catch((e: unknown) => {
      // generic messages only: never a stack trace or a filesystem path
      if (e instanceof HttpError) sendError(res, e.status, e.message);
      else sendError(res, 500, 'internal error');
    });
  });
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = opts.timeouts?.headersMs ?? 10_000;
  server.requestTimeout = opts.timeouts?.requestMs ?? 30_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 128;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, HOST, () => { server.off('error', reject); resolve(); });
  });
  port = (server.address() as AddressInfo).port;

  return {
    url: `http://${HOST}:${port}`,
    port,
    control,
    publish(records: CollectorRecord[]): void {
      if (records.length === 0) return;
      hub.send('records', toRecordViews(opts.store, records));
    },
    close(): Promise<void> {
      unsubscribe();
      if (ownsControl) control.close(); // release every held hook before the sockets go
      hub.close();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
