import fs from 'node:fs/promises';

export interface TailState { offset: number; size: number; ino?: number; skip?: boolean }

const CHUNK = 64 * 1024;
const NL = 0x0a;
const MAX_LINE = 8 * 1024 * 1024;

export async function readNewLines(
  file: string,
  state: TailState,
  maxBytes = 4 * 1024 * 1024,
  maxLineBytes = MAX_LINE,
): Promise<{ lines: { text: string; offset: number }[]; state: TailState; more: boolean }> {
  const handle = await fs.open(file, 'r');
  try {
    const st = await handle.stat();
    const size = st.size;
    const ino = st.ino || undefined;
    const replaced = state.ino !== undefined && ino !== undefined && state.ino !== ino;
    let offset = size < state.offset || replaced ? 0 : state.offset;

    // skip: discarding the rest of an over-long line (carried across reads)
    let skipping = offset === state.offset && state.skip === true;
    const lines: { text: string; offset: number }[] = [];
    const buf = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = []; // bytes of the current incomplete line
    let pendingLen = 0;
    let lineStart = offset; // byte offset of the current line start
    let pos = offset; // next byte to read
    let consumed = 0;

    // Budget: stop once spent if we have lines, or if we are only skipping an over-long line (state carries over).
    while (pos < size && !(consumed >= maxBytes && (lines.length > 0 || skipping))) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(CHUNK, size - pos, consumed < maxBytes ? maxBytes - consumed : CHUNK), pos);
      if (bytesRead === 0) break;
      consumed += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      let start = 0;
      for (let i = chunk.indexOf(NL); i !== -1; i = chunk.indexOf(NL, start)) {
        const piece = chunk.subarray(start, i);
        if (skipping || pendingLen + piece.length > maxLineBytes) {
          skipping = false;
        } else {
          const full = pending.length ? Buffer.concat([...pending, piece], pendingLen + piece.length) : piece;
          let end = full.length;
          if (end > 0 && full[end - 1] === 0x0d) end--;
          lines.push({ text: full.toString('utf8', 0, end), offset: lineStart });
        }
        pending = [];
        pendingLen = 0;
        lineStart = pos + i + 1;
        start = i + 1;
      }
      if (start < bytesRead) {
        if (skipping || pendingLen + (bytesRead - start) > maxLineBytes) {
          skipping = true; // over-long line: drop what we have, discard up to the next newline
          pending = [];
          pendingLen = 0;
        } else {
          const rest = Buffer.from(chunk.subarray(start)); // copy: buf is reused
          pending.push(rest);
          pendingLen += rest.length;
        }
      }
      pos += bytesRead;
    }

    offset = skipping ? pos : lineStart;
    return { lines, state: { offset, size, ino, skip: skipping }, more: offset < size && pos < size };
  } finally {
    await handle.close();
  }
}
