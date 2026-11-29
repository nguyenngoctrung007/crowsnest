import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WEB = new URL('../../web/src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function walk(dir: string, ext: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), ext) : ext.test(e.name) ? [join(dir, e.name)] : []);
}

test('csp: no style= attribute in web/src tsx', () => {
  for (const f of walk(WEB, /\.tsx$/)) assert.ok(!/\bstyle\s*=/.test(readFileSync(f, 'utf8')), f);
});

// Walks the stylesheet tracking brace nesting; returns offending hex colors found outside :root or dark-scheme @media.
function strayHex(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const stack: string[] = [];
  const bad: string[] = [];
  let buf = '';
  for (const ch of text) {
    if (ch === '{') { stack.push(buf.trim()); buf = ''; continue; }
    if (ch === '}' ) { checkDecl(buf); stack.pop(); buf = ''; continue; }
    if (ch === ';') { checkDecl(buf); buf = ''; continue; }
    buf += ch;
  }
  function checkDecl(decl: string): void {
    if (!/#[0-9a-fA-F]{3,8}\b/.test(decl)) return;
    const inRoot = stack.some((s) => s === ':root');
    const inDark = stack.some((s) => /^@media.*prefers-color-scheme:\s*dark/.test(s));
    if (!inRoot && !(inDark && stack.at(-1) === ':root')) bad.push(`${stack.join(' > ')} :: ${decl.trim()}`);
  }
  return bad;
}

test('css: hex colors only inside :root or dark-scheme blocks', () => {
  const files = walk(WEB, /\.css$/);
  assert.ok(files.length >= 3);
  for (const f of files) assert.deepEqual(strayHex(readFileSync(f, 'utf8')), [], f);
  assert.deepEqual(strayHex('a { color: #fff; }'), ['a :: color: #fff']);
  assert.deepEqual(strayHex(':root { --x: #fff; } @media (prefers-color-scheme: dark) { :root { --x: #000; } }'), []);
});
