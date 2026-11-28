import fs from 'node:fs/promises';

export interface TailState { offset: number; size: number; ino?: number }

const CHUNK = 64 * 1024;
const NL = 0x0a;

export async function readNewLines(
  file: string,
  state: TailState,
  maxBytes = 4 * 1024 * 1024,
): Promise<{ lines: { text: string; offset: number }[]; state: TailState; more: boolean }> {
  const handle = await fs.open(file, 'r');
  try {
    const st = await handle.stat();
    const size = st.size;
    const ino = st.ino || undefined;
    const replaced = state.ino !== undefined && ino !== undefined && state.ino !== ino;
    let offset = size < state.offset || replaced ? 0 : state.offset;

    const lines: { text: string; offset: number }[] = [];
    const buf = Buffer.allocUnsafe(CHUNK);
    let pending: Buffer[] = []; // bytes of the current incomplete line
    let pendingLen = 0;
    let lineStart = offset; // byte offset of the current line start
    let pos = offset; // next byte to read
    let consumed = 0;

    while (pos < size && !(consumed >= maxBytes && lines.length > 0)) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(CHUNK, size - pos, consumed < maxBytes ? maxBytes - consumed : CHUNK), pos);
      if (bytesRead === 0) break;
      consumed += bytesRead;
      let start = 0;
      for (let i = buf.indexOf(NL, 0); i !== -1 && i < bytesRead; i = buf.indexOf(NL, start)) {
        const piece = buf.subarray(start, i);
        const full = pending.length ? Buffer.concat([...pending, piece], pendingLen + piece.length) : piece;
        pending = [];
        pendingLen = 0;
        let end = full.length;
        if (end > 0 && full[end - 1] === 0x0d) end--;
        lines.push({ text: full.toString('utf8', 0, end), offset: lineStart });
        lineStart = pos + i + 1;
        start = i + 1;
      }
      if (start < bytesRead) {
        const rest = Buffer.from(buf.subarray(start, bytesRead)); // copy: buf is reused
        pending.push(rest);
        pendingLen += rest.length;
      }
      pos += bytesRead;
    }

    offset = lineStart;
    return { lines, state: { offset, size, ino }, more: offset < size && pos < size };
  } finally {
    await handle.close();
  }
}
