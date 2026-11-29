import { request } from 'node:http';
import { performance } from 'node:perf_hooks';
import { isEntryPoint, readCredentials, readStdin } from './hook-client.ts';

// Entry run by Claude Code for the control hook events (PermissionRequest, AskUserQuestion, Stop).
// Unlike the observation client it may wait long for the dashboard owner to answer. Contract: always exit 0,
// never write to stderr, write to stdout ONLY a decision object returned by the local server with HTTP 200
// (anything else means "no decision": Claude Code continues normally), and never outlive the hook timeout (600 s).

const MAX_STDIN_BYTES = 1024 * 1024;
const STDIN_DEADLINE_MS = 1000;
const POST_TIMEOUT_MS = 560_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const HARD_EXIT_AT_MS = 580_000; // since process start

export interface ControlOptions {
  postTimeoutMs?: number;
  write?: (text: string) => void;
}

// Resolves with the decision object on a 200 whose JSON body has an object `output`; null for everything else.
function post(port: number, token: string, body: Buffer, timeoutMs: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/hooks/claude-code/control',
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
        if (res.statusCode !== 200) {
          res.resume();
          res.on('end', () => resolve(null));
          res.on('error', () => resolve(null));
          res.on('close', () => resolve(null));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) {
            chunks.length = 0;
            res.destroy();
            resolve(null);
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const output = typeof parsed === 'object' && parsed !== null ? (parsed as { output?: unknown }).output : undefined;
            resolve(typeof output === 'object' && output !== null && !Array.isArray(output) ? (output as Record<string, unknown>) : null);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
        res.on('close', () => resolve(null));
      },
    );
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
    req.end(body);
  });
}

export async function runControl(stdin: NodeJS.ReadableStream, env: NodeJS.ProcessEnv, opts: ControlOptions = {}): Promise<void> {
  try {
    const body = await readStdin(stdin, STDIN_DEADLINE_MS, MAX_STDIN_BYTES);
    if (body === null || body.length === 0) return;
    const cred = readCredentials(env);
    if (cred === null) return;
    const output = await post(cred.port, cred.token, body, opts.postTimeoutMs ?? POST_TIMEOUT_MS);
    if (output === null) return;
    (opts.write ?? ((t: string) => void process.stdout.write(t)))(JSON.stringify(output));
  } catch {
    // swallow everything: a hook must never fail
  }
}

if (isEntryPoint(import.meta.url)) {
  // Hard stop so nothing can hold the process past the hook timeout; measured from process start.
  setTimeout(() => process.exit(0), Math.max(50, HARD_EXIT_AT_MS - performance.now())).unref();
  runControl(process.stdin, process.env).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}
