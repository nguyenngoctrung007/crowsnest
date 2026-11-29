import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../../web/src', import.meta.url));

function walk(dir: string, ext: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), ext) : ext.test(e.name) ? [join(dir, e.name)] : []);
}

const FORBIDDEN = [/\bstyle\s*=/, /\.style\b/, /setAttribute\(\s*['"]style/, /dangerouslySetInnerHTML/, /<style\b/];

test('csp: no inline-style or raw-HTML escape hatches in web/src ts/tsx', () => {
  const files = walk(WEB, /.tsx?$/);
  assert.ok(files.length > 5);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const re of FORBIDDEN) assert.ok(!re.test(src), `${f} matches ${re}`);
  }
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

test('css order: .swatch declares no background (series classes color it)', () => {
  const css = readFileSync(join(WEB, 'styles/components.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const m = /(?:^|\})\s*\.swatch\s*\{([^}]*)\}/.exec(css);
  assert.ok(m, '.swatch rule exists');
  assert.ok(!/background/.test(m[1]!));
});
