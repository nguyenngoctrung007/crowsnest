import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../core/paths.ts';

// Entry run by Claude Code for every hook event. Contract: never write to stdout/stderr
// (some hook stdout is interpreted by Claude Code), always exit 0, finish in well under 1 s.

const MAX_STDIN_BYTES = 64 * 1024;
const TOTAL_BUDGET_MS = 900;
const STDIN_DEADLINE_MS = 300;
const POST_TIMEOUT_MS = 800;

// Resolves with the full payload, or null when stdin exceeds the cap, errors, or does not
// close before the deadline (a truncated JSON body is useless, so it is dropped).
function readStdin(stdin: NodeJS.ReadableStream, deadlineMs: number): Promise<Buffer | null> {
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
      stdin.removeListener('error', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > MAX_STDIN_BYTES) return finish(null);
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

export async function runHook(stdin: NodeJS.ReadableStream, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const started = Date.now();
    const body = await readStdin(stdin, STDIN_DEADLINE_MS);
    if (body === null || body.length === 0) return;

    const dir = dataDir(env);
    const token = readFileSync(path.join(dir, 'hook-token'), 'utf8').trim();
    const port = Number(readFileSync(path.join(dir, 'port'), 'utf8').trim());
    if (!token || !Number.isInteger(port) || port < 1 || port > 65535) return;

    const remaining = TOTAL_BUDGET_MS - (Date.now() - started);
    if (remaining <= 0) return;
    await fetch(`http://127.0.0.1:${port}/api/hooks/claude-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-crowsnest-token': token },
      body: body.toString('utf8'),
      signal: AbortSignal.timeout(Math.min(POST_TIMEOUT_MS, remaining)),
    });
  } catch {
    // swallow everything: a hook must never fail or print
  }
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  // Hard stop so nothing (open stdin, keep-alive sockets) can hold the process past the budget.
  setTimeout(() => process.exit(0), 1000).unref();
  runHook(process.stdin, process.env).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
