import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};
const MAX_FILE_BYTES = 32 * 1024 * 1024;

// Whitelist for one decoded path segment: no separators, NUL, ':' (drive letters, NTFS streams),
// '%', spaces, leading dot (dot segments, hidden files) or trailing dot (Windows name trimming).
const SEGMENT = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

export interface StaticFile { body: Buffer; contentType: string }

// Decodes and validates a raw URL path. null means "reject" (never falls back to index.html).
function segmentsOf(rawPath: string): string[] | null {
  if (rawPath === '/') return [];
  const out: string[] = [];
  for (const raw of rawPath.slice(1).split('/')) {
    let seg: string;
    try { seg = decodeURIComponent(raw); } catch { return null; }
    if (!SEGMENT.test(seg) || RESERVED.test(seg)) return null;
    out.push(seg);
  }
  return out;
}

const isInside = (child: string, root: string): boolean => {
  const rel = path.relative(root, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// Real path of a regular file under root, or null. Symlinks are followed, then confined.
async function resolveFile(root: string, segments: string[]): Promise<{ file: string; size: number } | null> {
  const candidate = path.resolve(root, ...segments);
  if (!isInside(candidate, root)) return null;
  try {
    const real = await realpath(candidate);
    if (!isInside(real, root)) return null;
    const st = await stat(real);
    return st.isFile() ? { file: real, size: st.size } : null;
  } catch {
    return null;
  }
}

// rootReal must already be a realpath. Returns null for "not found".
export async function loadStatic(rootReal: string, rawPath: string): Promise<StaticFile | null> {
  const segments = segmentsOf(rawPath);
  if (segments === null) return null;
  const wanted = segments.length === 0 ? ['index.html'] : segments;
  let hit = await resolveFile(rootReal, wanted);
  // SPA fallback: client-side routes have no file extension
  if (!hit && path.extname(wanted.at(-1)!) === '') hit = await resolveFile(rootReal, ['index.html']);
  if (!hit || hit.size > MAX_FILE_BYTES) return null;
  const body = await readFile(hit.file);
  return { body, contentType: TYPES[path.extname(hit.file).toLowerCase()] ?? 'application/octet-stream' };
}
