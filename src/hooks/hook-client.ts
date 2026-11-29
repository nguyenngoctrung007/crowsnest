import { readFileSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../core/paths.ts';

// Entry run by Claude Code for every hook event. Contract: never write to stdout/stderr
// (some hook stdout is interpreted by Claude Code), always exit 0, finish in well under 1 s.

const MAX_STDIN_BYTES = 64 * 1024;
const TOTAL_BUDGET_MS = 900;
const STDIN_DEADLINE_MS = 300;
const POST_TIMEOUT_MS = 800;
const HARD_EXIT_AT_MS = 950; // since process start

// Resolves with the full payload, or null when stdin exceeds the cap, errors, or does not
// close before the deadline (a truncated JSON body is useless, so it is dropped).
export function readStdin(
  stdin: NodeJS.ReadableStream,
  deadlineMs: number,
  maxBytes: number = MAX_STDIN_BYTES,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      // keep a no-op error listener so a late stream error can never become an uncaught exception
      stdin.on('error', () => {});
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > maxBytes) return finish(null);
      chunks.push(buf);
    };
    const onEnd = (): void => finish(Buffer.concat(chunks));
    const onError = (): void => finish(null);
    const timer = setTimeout(() => finish(null), deadlineMs);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
  });
}

// Plain node:http to 127.0.0.1 with agent:false: no fetch/undici, so no env proxy can see the token.
function post(port: number, token: string, body: Buffer, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/hooks/claude-code',
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          'x-crowsnest-token': token,
        },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
        res.on('error', () => resolve());
        res.on('close', () => resolve());
      },
    );
    req.on('error', () => resolve());
    req.on('close', () => resolve());
    req.end(body);
  });
}

// Token + port from the data dir, strictly validated; null when missing or malformed. Throws on unreadable files (callers swallow).
export function readCredentials(env: NodeJS.ProcessEnv): { port: number; token: string } | null {
  const dir = dataDir(env);
  const token = readFileSync(path.join(dir, 'hook-token'), 'utf8').trim();
  const portText = readFileSync(path.join(dir, 'port'), 'utf8').trim();
  // strict: digits only, so values like "80@evil.com" or "8080/x" are never interpolated anywhere
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  // visible ASCII only: rejects CR/LF and any other header-injection material
  if (!/^[\x21-\x7e]+$/.test(token) || port < 1 || port > 65535) return null;
  return { port, token };
}

export async function runHook(stdin: NodeJS.ReadableStream, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const started = Date.now();
    const body = await readStdin(stdin, STDIN_DEADLINE_MS);
    if (body === null || body.length === 0) return;

    const cred = readCredentials(env);
    if (cred === null) return;
    const { port, token } = cred;

    const remaining = TOTAL_BUDGET_MS - (Date.now() - started);
    if (remaining <= 0) return;
    await post(port, token, body, Math.min(POST_TIMEOUT_MS, remaining));
  } catch {
    // swallow everything: a hook must never fail or print
  }
}

// Entry-point check must survive symlinks/junctions: import.meta.url is a realpath, argv[1] may not be.
export function isEntryPoint(moduleUrl: string = import.meta.url): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  const norm = (u: string): string => (process.platform === 'win32' ? u.toLowerCase() : u);
  let target = argv1;
  try {
    target = realpathSync(argv1);
  } catch {
    // fall back to the raw path
  }
  return norm(moduleUrl) === norm(pathToFileURL(target).href);
}

if (isEntryPoint()) {
  // Hard stop so nothing (open stdin, sockets) can hold the process past the budget;
  // measured from process start, not from now.
  setTimeout(() => process.exit(0), Math.max(50, HARD_EXIT_AT_MS - performance.now())).unref();
  runHook(process.stdin, process.env).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
