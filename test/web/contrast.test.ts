import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('../../web/src/styles/tokens.css', import.meta.url)), 'utf8');
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
const darkStart = stripped.indexOf('@media');
const parse = (block: string): Record<string, string> =>
  Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
const light = parse(stripped.slice(0, darkStart));
const dark = { ...light, ...parse(stripped.slice(darkStart)) };

const lum = (hex: string): number => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
const ratio = (a: string, b: string): number => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

const STATUS = ['waiting', 'working', 'idle', 'ended', 'failed', 'succeeded'];
const MODELS = ['opus', 'sonnet', 'haiku', 'fable', 'other'];

for (const [name, t] of [['light', light], ['dark', dark]] as const) {
  test(`contrast ${name}: key token pairs >= 4.5`, () => {
    const pairs: [string, string][] = [];
    for (const fg of ['--text', '--muted']) for (const bg of ['--bg', '--surface', '--surface-2']) pairs.push([fg, bg]);
    pairs.push(['--accent', '--surface'], ['--on-accent', '--accent']);
    for (const s of STATUS) pairs.push([`--c-${s}-fg`, `--c-${s}-bg`]);
    pairs.push(['--c-info-fg', '--c-info-bg']);
    for (const m of MODELS) pairs.push([`--m-${m}-fg`, `--m-${m}-bg`]);
    for (const [fg, bg] of pairs) {
      assert.ok(t[fg] && t[bg], `${fg}/${bg} defined`);
      const r = ratio(t[fg]!, t[bg]!);
      assert.ok(r >= 4.5, `${name} ${fg} ${t[fg]} on ${bg} ${t[bg]} = ${r.toFixed(2)}`);
    }
  });
}

test('every light color token has a dark override', () => {
  const darkOnly = parse(stripped.slice(darkStart));
  const skip = new Set(['--r', '--r-sm', '--r-pill', '--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--font', '--mono']);
  const missing = Object.keys(light).filter((k) => !skip.has(k) && !(k in darkOnly));
  assert.deepEqual(missing, []);
});
