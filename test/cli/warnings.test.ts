import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { installWarningFilter } from '../../src/cli/warnings.ts';

function fake(): { proc: NodeJS.Process; seen: string[] } {
  const seen: string[] = [];
  const proc = new EventEmitter() as unknown as NodeJS.Process;
  proc.on('warning', (w: Error) => seen.push(`${w.name}: ${w.message}`));
  installWarningFilter(proc);
  return { proc, seen };
}

test('warning filter drops the SQLite ExperimentalWarning only', () => {
  const { proc, seen } = fake();
  const sqlite = Object.assign(new Error('SQLite is an experimental feature and might change at any time'), { name: 'ExperimentalWarning' });
  proc.emit('warning', sqlite);
  assert.deepEqual(seen, []);
  proc.emit('warning', Object.assign(new Error('Something else is experimental'), { name: 'ExperimentalWarning' }));
  proc.emit('warning', Object.assign(new Error('SQLite deprecated'), { name: 'DeprecationWarning' }));
  assert.equal(seen.length, 2);
  assert.equal(proc.listenerCount('warning'), 1);
});
