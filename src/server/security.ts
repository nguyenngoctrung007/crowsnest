import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
  + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// Set on every reply (including errors). No CORS headers are ever sent.
export function applySecurityHeaders(res: ServerResponse, isApi: boolean): void {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (isApi) res.setHeader('Cache-Control', 'no-store');
}

export interface Rejection { status: number; error: string }

// DNS-rebinding and cross-site guard. Returns null when the request may proceed.
// - Host must be exactly 127.0.0.1:<port> or localhost:<port> (case-insensitive).
// - Origin, when present, must be our own origin; the hook route accepts no Origin at all.
// - Sec-Fetch-Site cross-site / same-site (another local port is "same-site") is refused.
export function checkRequest(req: IncomingMessage, port: number, isHook: boolean): Rejection | null {
  if (req.headersDistinct.host?.length !== 1) return { status: 400, error: 'bad request' };
  const host = req.headers.host?.toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return { status: 421, error: 'misdirected request' };
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (isHook) return { status: 403, error: 'forbidden' };
    const o = origin.toLowerCase();
    if (o !== `http://127.0.0.1:${port}` && o !== `http://localhost:${port}`) return { status: 403, error: 'forbidden' };
  }
  const site = req.headers['sec-fetch-site']?.toLowerCase();
  if (site === 'cross-site' || site === 'same-site') return { status: 403, error: 'forbidden' };
  return null;
}

// Constant-time comparison. A length mismatch returns early, leaking only the length.
export function tokenMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== 'string' || expected.length === 0) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const TOKEN_RE = /^[0-9a-f]{64}$/;

// Reads <dir>/hook-token, creating it (32 random bytes, hex, mode 0600) when missing or malformed.
// A valid existing regular file is tightened to 0600 (no-op on Windows). Anything else at that path
// (symlink, malformed file) is unlinked and the token is recreated with O_EXCL, so we never write
// through a link planted there.
export function loadOrCreateHookToken(dir: string): string {
  const file = path.join(dir, 'hook-token');
  let st: Stats | null = null;
  try { st = lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (st?.isDirectory()) throw new Error('hook-token path is a directory');
  if (st?.isFile()) {
    const existing = readFileSync(file, 'utf8').trim();
    if (TOKEN_RE.test(existing)) {
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      return existing;
    }
  }
  if (st) unlinkSync(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  writeFileSync(file, token, { mode: 0o600, flag: 'wx' });
  return token;
}
