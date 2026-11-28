import type { ServerResponse } from 'node:http';

export const MAX_SSE_CLIENTS = 32;
const HEARTBEAT_MS = 15_000;
const MAX_BUFFERED_BYTES = 1024 * 1024; // a client this far behind is dropped instead of growing memory

// Fan-out of server-sent events to connected browsers.
export class SseHub {
  readonly #clients = new Set<ServerResponse>();
  readonly #timer: NodeJS.Timeout;

  constructor(heartbeatMs = HEARTBEAT_MS) {
    this.#timer = setInterval(() => this.#writeAll(': ping\n\n'), heartbeatMs);
    this.#timer.unref();
  }

  get size(): number { return this.#clients.size; }

  // Takes over the response. Returns false (response untouched) when the client cap is reached.
  add(res: ServerResponse): boolean {
    if (this.#clients.size >= MAX_SSE_CLIENTS) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    this.#clients.add(res);
    res.on('error', () => this.#clients.delete(res));
    res.on('close', () => this.#clients.delete(res));
    return true;
  }

  // data is JSON-serialized, so it never contains a raw newline.
  send(event: string, data: unknown): void {
    if (this.#clients.size === 0) return;
    this.#writeAll(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  #writeAll(chunk: string): void {
    for (const res of this.#clients) {
      if (res.writableLength > MAX_BUFFERED_BYTES) {
        this.#clients.delete(res);
        res.destroy();
        continue;
      }
      res.write(chunk);
    }
  }

  close(): void {
    clearInterval(this.#timer);
    for (const res of this.#clients) res.end();
    this.#clients.clear();
  }
}
