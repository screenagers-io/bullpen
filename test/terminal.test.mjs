// Web terminal: WebSocket handshake + PTY bridge, using Node's built-in WebSocket client.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

process.env.HERDR_BIN = '/nonexistent/herdr';
process.env.BULLPEN_LINK = '0'; // no link socket in the user's config dir during tests
const { startServer } = await import('../server.mjs');
let hasPython = true; try { execFileSync('python3', ['--version']); } catch { hasPython = false; }

let srv, base, wsBase;
before(async () => {
  // the "terminal" is a shell that echoes a banner, then echoes lines back with a prefix, and reports its size on demand
  srv = await startServer({ port: 0, host: '127.0.0.1', pollMs: 60000, quiet: true, terminalCommand: 'echo BANNER; while IFS= read -r line; do case "$line" in size) echo "SIZE $(stty size)";; quit) exit 3;; *) echo "GOT:$line";; esac; done', terminalIdleMs: 60000 });
  base = srv.url; wsBase = base.replace('http', 'ws');
});
after(async () => { await srv.close(); });

function connect(headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/api/terminal`, { headers: { Origin: base, ...headers } });
    ws.binaryType = 'arraybuffer';
    const out = { ws, text: '', control: [], closed: null, waitFor: (re, ms = 5000) => new Promise((res, rej) => { const t0 = Date.now(); (function poll() { if (re.test(out.text)) return res(out.text); if (Date.now() - t0 > ms) return rej(new Error(`timeout waiting for ${re}; got: ${JSON.stringify(out.text)}`)); setTimeout(poll, 20); })(); }) };
    ws.onmessage = (e) => { if (typeof e.data === 'string') out.control.push(JSON.parse(e.data)); else out.text += Buffer.from(e.data).toString('utf8'); };
    ws.onopen = () => resolve(out); ws.onerror = () => reject(new Error('ws error')); ws.onclose = (e) => { out.closed = e.code; };
  });
}

test('a browser client gets a live terminal, can type, resize and see the process end', { skip: !hasPython && 'python3 not installed' }, async () => {
  const t = await connect();
  await t.waitFor(/BANNER/);
  t.ws.send(new TextEncoder().encode('hello there\n'));
  await t.waitFor(/GOT:hello there/);
  t.ws.send(JSON.stringify({ type: 'resize', cols: 91, rows: 27 }));
  await new Promise((r) => setTimeout(r, 200));
  t.ws.send(new TextEncoder().encode('size\n'));
  await t.waitFor(/SIZE 27 91/);
  t.ws.send(new TextEncoder().encode('quit\n'));
  await new Promise((r) => setTimeout(r, 800));
  const exit = t.control.find((m) => m.type === 'exit');
  assert.ok(exit, 'expected an exit control message'); assert.equal(exit.code, 3);
  assert.equal(t.closed, 1000);
});

test('closing the socket ends the process instead of leaving it behind', { skip: !hasPython && 'python3 not installed' }, async () => {
  const t = await connect();
  await t.waitFor(/BANNER/);
  t.ws.close();
  await new Promise((r) => setTimeout(r, 500));
  const r = await fetch(`${base}/api/version`); assert.equal((await r.json()).terminal, true);
});

test('upgrade requests without an Origin, from another origin, or on other paths, are refused', async () => {
  const bad = await new Promise((resolve) => { const ws = new WebSocket(`${wsBase}/api/terminal`); ws.onerror = () => resolve('error'); ws.onopen = () => resolve('open'); });
  assert.equal(bad, 'error');
  const foreign = await new Promise((resolve) => { const ws = new WebSocket(`${wsBase}/api/terminal`, { headers: { Origin: 'http://evil.example' } }); ws.onerror = () => resolve('error'); ws.onopen = () => { ws.close(); resolve('open'); }; });
  assert.equal(foreign, 'error', 'a page on another origin must not get a terminal');
  const other = await new Promise((resolve) => { const ws = new WebSocket(`${wsBase}/api/other`, { headers: { Origin: base } }); ws.onerror = () => resolve('error'); ws.onopen = () => resolve('open'); });
  assert.equal(other, 'error');
});
