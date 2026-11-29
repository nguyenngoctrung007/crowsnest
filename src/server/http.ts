import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Collector, CollectorRecord } from '../core/ports.ts';
import type { Price } from './pricing.ts';
import type { Store } from './store/store.ts';
import { HttpError, matchApi, type ApiContext } from './routes.ts';
import { createOpener, isOpenTarget, RateLimiter, realDir, usableDir, type Opener } from './open.ts';
import { applySecurityHeaders, checkRequest, tokenMatches } from './security.ts';
import { SseHub } from './sse.ts';
import { loadStatic } from './static.ts';
import { toRecordViews } from './views.ts';

export interface ServerOptions {
  port: number; store: Store; collector: Collector; pricing: Record<string, Price>;
  webRoot: string | null; hookToken: string; tz?: string; version?: string;
  opener?: Opener; // injected by tests; defaults to launching real programs
}
export interface RunningServer {
  url: string; port: number;
  close(): Promise<void>;
  // Broadcasts records (the changed rows returned by store.apply) to SSE clients.
  publish(records: CollectorRecord[]): void;
}

const HOST = '127.0.0.1';
const HOOK_BODY_LIMIT = 64 * 1024;
const DISCARD_LIMIT = 1024 * 1024; // unread body we are willing to drain after an early reply
const AGENT_KIND = /^[a-z0-9][a-z0-9-]{0,31}$/;
const OPEN_BODY_LIMIT = 1024;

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

  // The only route that makes the machine start a program. The folder comes from the store, never the request.
  // Beyond checkRequest it demands proof the call came from our own page: an exact Origin (a plain form or a
  // no-cors fetch from another site cannot fake it), a custom header (forces a CORS preflight we never answer)
  // and a JSON content type.
  async function handleOpen(req: IncomingMessage, res: ServerResponse, kind: string, id: string): Promise<void> {
    const reject = (status: number, error: string, extra?: Record<string, string>): void => {
      discard(req);
      sendError(res, status, error, extra);
    };
    if (req.method !== 'POST') return reject(405, 'method not allowed', { Allow: 'POST' });
    // Request-origin checks come before any lookup, so a foreign caller learns nothing about which ids exist.
    const origin = req.headers.origin?.toLowerCase();
    if (origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return reject(403, 'forbidden');
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site.toLowerCase() !== 'same-origin') return reject(403, 'forbidden');
    if (req.headers['x-crowsnest-action'] !== 'open') return reject(403, 'forbidden');
    const dir = kind === 'sessions' ? opts.store.getSession(id)?.cwd : opts.store.getWorkspace(id)?.path;
    if (dir === undefined || dir === null || dir === '') return reject(404, 'not found');
    if (!isJson(req)) return reject(415, 'unsupported media type');
    const body = await readJson(req, res, OPEN_BODY_LIMIT);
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
    if (hookKind !== null) return handleHook(req, res, hookKind);
    const seg = isApi ? decodeSegments(rawPath.slice('/api/'.length)) : null;
    if (seg !== null && seg.length === 3 && (seg[0] === 'sessions' || seg[0] === 'workspaces') && seg[2] === 'open') {
      return handleOpen(req, res, seg[0], seg[1]!);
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
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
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
    publish(records: CollectorRecord[]): void {
      if (records.length === 0) return;
      hub.send('records', toRecordViews(opts.store, records));
    },
    close(): Promise<void> {
      hub.close();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
