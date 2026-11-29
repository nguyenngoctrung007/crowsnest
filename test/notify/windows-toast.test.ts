import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createWindowsToastSender, isSafeLaunchUrl, powershellPath, toastPayload, toastScript } from '../../src/notify/windows-toast.ts';

class FakeProc extends EventEmitter {
  written = '';
  ended = false;
  killed = false;
  stdin = Object.assign(new EventEmitter(), {
    write: (s: string) => { this.written += s; return true; },
    end: () => { this.ended = true; },
  });
  kill(): boolean { this.killed = true; return true; }
}

function harness(opts: { timeoutMs?: number; throwOnSpawn?: boolean } = {}) {
  const procs: FakeProc[] = [];
  const calls: { file: string; args: string[] }[] = [];
  const spawnFn = ((file: string, args: string[]) => {
    if (opts.throwOnSpawn) throw new Error('ENOENT');
    calls.push({ file, args });
    const p = new FakeProc();
    procs.push(p);
    return p;
  }) as never;
  const sender = createWindowsToastSender({ baseUrl: () => 'http://127.0.0.1:4747', spawnFn, timeoutMs: opts.timeoutMs });
  return { sender, procs, calls };
}

const notice = { title: 't', body: 'b', sessionId: null };

test('isSafeLaunchUrl accepts http://127.0.0.1:4747/ and rejects https, localhost, other hosts, credentials, javascript:', () => {
  assert.equal(isSafeLaunchUrl('http://127.0.0.1:4747/'), true);
  for (const bad of [
    'https://127.0.0.1:4747/', 'http://localhost:4747/', 'http://example.com:4747/', 'http://127.0.0.1/',
    'http://u:p@127.0.0.1:4747/', 'http://u@127.0.0.1:4747/', 'javascript:alert(1)', 'not a url', '',
  ]) assert.equal(isSafeLaunchUrl(bad), false, bad);
});

test('payload carries launch only for a safe base url and a session id', () => {
  const n = { title: 't', body: 'b', sessionId: 'a/b c' };
  assert.equal(JSON.parse(toastPayload(n, 'http://127.0.0.1:4747')).launch, 'http://127.0.0.1:4747/#/session/a%2Fb%20c');
  assert.equal(JSON.parse(toastPayload(n, 'http://127.0.0.1:4747/')).launch, 'http://127.0.0.1:4747/#/session/a%2Fb%20c');
  assert.equal(JSON.parse(toastPayload(n, 'http://evil.com:4747')).launch, null);
  assert.equal(JSON.parse(toastPayload(n, null)).launch, null);
  assert.equal(JSON.parse(toastPayload(notice, 'http://127.0.0.1:4747')).launch, null);
});

test('payload encodes hostile text as data', () => {
  const title = '"; Remove-Item C:\\ -Recurse; "<x>&';
  const body = "$(calc) '\n\u{1F600}";
  const p = JSON.parse(toastPayload({ title, body, sessionId: null }, null));
  assert.equal(p.title, title);
  assert.equal(p.body, body);
});

test('argv never contains notice text', () => {
  const { sender, calls } = harness();
  sender.send({ title: 'SECRET-TITLE', body: 'SECRET-BODY', sessionId: 'SECRET-SID' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, powershellPath());
  assert.doesNotMatch(calls[0]!.args.join(' '), /SECRET/);
});

test('payload is written to stdin and stdin is closed', () => {
  const { sender, procs } = harness();
  sender.send({ title: 'T', body: 'B', sessionId: null });
  assert.equal(JSON.parse(procs[0]!.written).title, 'T');
  assert.equal(procs[0]!.ended, true);
});

test('encoded command decodes back to toastScript()', () => {
  const { sender, calls } = harness();
  sender.send(notice);
  const args = calls[0]!.args;
  const i = args.indexOf('-EncodedCommand');
  assert.ok(i >= 0);
  assert.equal(Buffer.from(args[i + 1]!, 'base64').toString('utf16le'), toastScript());
  assert.ok(args.includes('-NoProfile') && args.includes('-NonInteractive'));
});

test('kills the process on timeout', async () => {
  const { sender, procs } = harness({ timeoutMs: 20 });
  sender.send(notice);
  assert.equal(procs[0]!.killed, false);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(procs[0]!.killed, true);
});

test('swallows spawn errors and EPIPE', () => {
  const t = harness({ throwOnSpawn: true });
  assert.doesNotThrow(() => t.sender.send(notice));
  const { sender, procs } = harness();
  sender.send(notice);
  assert.doesNotThrow(() => {
    procs[0]!.stdin.emit('error', new Error('EPIPE'));
    procs[0]!.emit('error', new Error('boom'));
  });
});

test('drops when 2 toasts are in flight', () => {
  const { sender, procs } = harness();
  sender.send(notice); sender.send(notice); sender.send(notice);
  assert.equal(procs.length, 2);
  procs[0]!.emit('exit', 0);
  sender.send(notice);
  assert.equal(procs.length, 3);
});

test('powershellPath is absolute under SystemRoot and ignores a suspicious SystemRoot', () => {
  const fallback = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
  assert.equal(powershellPath({ SystemRoot: String.raw`D:\Win` }), String.raw`D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe`);
  assert.equal(powershellPath({}), fallback);
  assert.equal(powershellPath({ SystemRoot: String.raw`.\evil` }), fallback);
  assert.equal(powershellPath({ SystemRoot: String.raw`C:\x" & calc` }), fallback);
});
