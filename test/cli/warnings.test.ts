import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { installWarningFilter } from '../../src/cli/warnings.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sqliteWarning = (): Error => Object.assign(new Error('SQLite is an experimental feature and might change at any time'), { name: 'ExperimentalWarning' });

function fake(extra: Record<string, unknown> = {}, withListener = true): { proc: NodeJS.Process; seen: string[]; original: (w: Error) => void } {
  const seen: string[] = [];
  const original = (w: Error): void => { seen.push(`${w.name}: ${w.message}`); };
  const proc = Object.assign(new EventEmitter(), { execArgv: [], env: {} }, extra) as unknown as NodeJS.Process;
  if (withListener) proc.on('warning', original);
  installWarningFilter(proc);
  return { proc, seen, original };
}

test('warning filter drops the SQLite ExperimentalWarning only', () => {
  const { proc, seen } = fake();
  proc.emit('warning', sqliteWarning());
  assert.deepEqual(seen, []);
  proc.emit('warning', Object.assign(new Error('Something else is experimental'), { name: 'ExperimentalWarning' }));
  proc.emit('warning', Object.assign(new Error('SQLite deprecated'), { name: 'DeprecationWarning' }));
  assert.equal(seen.length, 2);
  assert.equal(proc.listenerCount('warning'), 1);
});

test('warning filter installs nothing when there is no default listener', () => {
  const { proc } = fake({}, false);
  assert.equal(proc.listenerCount('warning'), 0);
});

test('warning filter respects --no-warnings, NODE_NO_WARNINGS=1 and noProcessWarnings', () => {
  for (const extra of [{ execArgv: ['--no-warnings'] }, { env: { NODE_NO_WARNINGS: '1' } }, { noProcessWarnings: true }]) {
    const { proc, seen, original } = fake(extra);
    assert.deepEqual(proc.listeners('warning'), [original]);
    proc.emit('warning', sqliteWarning());
    assert.equal(seen.length, 1);
  }
});

test('real bin --version prints no SQLite warning', { skip: !existsSync(path.join(root, 'dist', 'cli', 'warnings.js')) }, () => {
  const env = { ...process.env };
  delete env.NODE_NO_WARNINGS;
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'crowsnest.mjs'), '--version'], { encoding: 'utf8', env });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /SQLite/i);
});
