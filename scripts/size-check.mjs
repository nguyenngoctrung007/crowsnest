// Fails when dist/web exceeds the gzip budget. Usage: node scripts/size-check.mjs [dir] [budgetKB]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const dir = path.resolve(process.argv[2] ?? 'dist/web');
const budgetKb = Number(process.argv[3] ?? 150);

function* files(d) {
  for (const name of readdirSync(d)) {
    const full = path.join(d, name);
    if (statSync(full).isDirectory()) yield* files(full);
    else yield full;
  }
}

let raw = 0;
let gz = 0;
for (const f of files(dir)) {
  const buf = readFileSync(f);
  const g = gzipSync(buf, { level: 9 }).length;
  raw += buf.length;
  gz += g;
  console.log(`${path.relative(dir, f).padEnd(36)} ${String(buf.length).padStart(8)} B  gzip ${String(g).padStart(7)} B`);
}
console.log(`total: ${raw} B raw, ${gz} B gzip (${(gz / 1024).toFixed(1)} KB, budget ${budgetKb} KB)`);
if (gz > budgetKb * 1024) {
  console.error('size budget exceeded');
  process.exit(1);
}
