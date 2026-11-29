import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIn } from '../../web/src/api.ts';

const stub = (f: unknown) => { globalThis.fetch = f as typeof fetch; };

test('openIn maps responses and sends the contract request', async () => {
  const real = globalThis.fetch;
  try {
    let seen: { url: string; init: RequestInit } | undefined;
    stub(async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(null, { status: 204 }); });
    assert.deepEqual(await openIn('session', 'a/b', 'vscode'), { ok: true });
    assert.equal(seen?.url, '/api/sessions/a%2Fb/open');
    assert.equal(seen?.init.method, 'POST');
    assert.deepEqual(seen?.init.headers, { 'Content-Type': 'application/json', 'X-Crowsnest-Action': 'open' });
    assert.equal(seen?.init.body, '{"target":"vscode"}');

    stub(async () => new Response('{"error":"folder missing"}', { status: 409 }));
    assert.deepEqual(await openIn('workspace', 'w', 'explorer'), { ok: false, error: 'folder missing' });
    stub(async () => new Response('oops', { status: 500 }));
    assert.deepEqual(await openIn('workspace', 'w', 'terminal'), { ok: false, error: 'error' });
    stub(async () => { throw new TypeError('x'); });
    assert.deepEqual(await openIn('session', 's', 'vscode'), { ok: false, error: 'network' });
  } finally { globalThis.fetch = real; }
});
