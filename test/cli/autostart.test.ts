import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { autostartEntry, autostartScript, winArgQuote } from '../../src/cli/autostart.ts';

const temps: string[] = [];
const mk = (): string => { const d = mkdtempSync(path.join(tmpdir(), 'crowsnest-as-')); temps.push(d); return d; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

const appData = 'C:\\Users\\A B\\AppData\\Roaming';

test('autostart entry is ASCII only and decodes to the exact script for adversarial paths', () => {
  const adversarial = 'C:\\R&D ^ 100% it\'s \u2019x\u2019 $env:X `t "q" Vi\u1ec7t\\main.js';
  const node = 'C:\\Program Files\\node\'s\u2018js\\node.exe';
  const e = autostartEntry('win32', appData, node, adversarial)!;
  assert.equal(e.file, path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'crowsnest.cmd'));
  assert.match(e.content, /^[\x20-\x7e\r\n]*$/, 'ASCII only');
  const lines = e.content.split('\r\n');
  assert.equal(lines[0], '@echo off');
  const m = /^powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(lines[1]!);
  assert.ok(m, 'fixed command line with base64 only');
  const script = Buffer.from(m[1]!, 'base64').toString('utf16le');
  assert.equal(script,
    "Start-Process -FilePath 'C:\\Program Files\\node''s\u2018\u2018js\\node.exe' "
    + "-ArgumentList @('\"C:\\R&D ^ 100% it''s \u2019\u2019x\u2019\u2019 $env:X `t \\\"q\\\" Vi\u1ec7t\\main.js\"','--no-open') -WindowStyle Hidden");
  assert.ok(autostartScript(node, adversarial, 'wait').endsWith('-NoNewWindow -Wait'));
});

test('autostart quoting follows the Windows argv rules for backslashes', () => {
  assert.equal(winArgQuote('C:\\a b\\'), '"C:\\a b\\\\"');
  assert.equal(winArgQuote('a\\"b'), '"a\\\\\\"b"');
});

test('autostart cmd runs node with the exact adversarial path through cmd.exe', { skip: process.platform !== 'win32' }, () => {
  const dir = mk();
  const evil = path.join(dir, "R&D ^ 100% it's \u2019x\u2019 $envX `t (Vi\u1ec7t) ;,!");
  mkdirSync(evil, { recursive: true });
  const mainJs = path.join(evil, 'main.js');
  const out = path.join(dir, 'argv.json');
  writeFileSync(mainJs, "require('node:fs').writeFileSync(process.env.PROBE_OUT, JSON.stringify(process.argv));");
  const e = autostartEntry('win32', dir, process.execPath, mainJs, 'wait')!;
  const cmdFile = path.join(dir, 'probe.cmd');
  writeFileSync(cmdFile, e.content, 'latin1');
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmdFile}"`], {
    env: { ...process.env, PROBE_OUT: out }, windowsVerbatimArguments: true, timeout: 60000,
  });
  assert.equal(r.status, 0, String(r.stderr));
  assert.ok(existsSync(out), 'node ran');
  const argv = JSON.parse(readFileSync(out, 'utf8')) as string[];
  assert.deepEqual(argv.slice(1), [mainJs, '--no-open']);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('INJECTED')), []);
});

test('autostart cmd does not execute metacharacters from the path (injection regression)', { skip: process.platform !== 'win32' }, () => {
  const dir = mk();
  const evil = path.join(dir, 'R&D&echo INJECTED&x');
  mkdirSync(evil, { recursive: true });
  const mainJs = path.join(evil, 'main.js');
  const out = path.join(dir, 'argv.json');
  writeFileSync(mainJs, "require('node:fs').writeFileSync(process.env.PROBE_OUT, JSON.stringify(process.argv));");
  const cmdFile = path.join(dir, 'probe.cmd');
  writeFileSync(cmdFile, autostartEntry('win32', dir, process.execPath, mainJs, 'wait')!.content, 'latin1');
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmdFile}"`], {
    cwd: dir, env: { ...process.env, PROBE_OUT: out }, windowsVerbatimArguments: true, timeout: 60000,
  });
  assert.equal(r.status, 0, String(r.stderr));
  assert.doesNotMatch(String(r.stdout), /INJECTED/);
  assert.deepEqual((JSON.parse(readFileSync(out, 'utf8')) as string[]).slice(1), [mainJs, '--no-open']);
});
