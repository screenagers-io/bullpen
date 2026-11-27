// Uploads into the web terminal's machine. The happy path is the easy part; these tests hold the
// doors: bytes arrive unchanged, nothing is overwritten, a hostile name cannot leave the upload folder,
// the size cap holds whether or not the client declares a length, an aborted upload leaves no debris,
// and a file for a linked machine is piped there intact.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.HERDR_BIN = '/nonexistent/herdr';
const { startServer } = await import('../server.mjs');

const LINK_SECRET = 'laptop-link-secret-0123456789abcdef';
const CAP = 64 * 1024;
let srv, base, tmp, dir, laptop, laptopPort, laptopGot = null;

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-up-'));
  dir = path.join(tmp, 'uploads');
  laptop = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      laptopGot = { url: req.url, link: req.headers['x-bullpen-link'], body: Buffer.concat(chunks) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: '/Users/me/uploads/x.bin', name: 'x.bin', size: laptopGot.body.length }));
    });
  });
  await new Promise((r) => laptop.listen(0, '127.0.0.1', r)); laptopPort = laptop.address().port;
  srv = await startServer({
    port: 0, host: '127.0.0.1', pollMs: 60000, quiet: true,
    linkSocket: path.join(tmp, 'link.sock'), linkSecret: 'my-own-link-secret-0123456789abcdef',
    sources: `laptop=http://link:${LINK_SECRET}@127.0.0.1:${laptopPort}`,
    uploadDir: dir, uploadMaxBytes: CAP, dataDir: path.join(tmp, 'data'),
  });
  base = srv.url;
});
after(async () => { await srv.close(); laptop.close(); await fs.rm(tmp, { recursive: true, force: true }); });

const up = (name, body, { source } = {}) =>
  fetch(`${base}/api/upload?name=${encodeURIComponent(name)}${source ? `&source=${source}` : ''}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body });
const bytes = (n) => Buffer.from(Array.from({ length: n }, (_, i) => i % 256));
const listing = async () => (await fs.readdir(dir).catch(() => [])).sort();
const parts = async () => (await listing()).filter((f) => f.endsWith('.part'));

test('a binary file arrives byte for byte, private, inside the upload folder', async () => {
  const data = bytes(40000);
  const r = await up('design.png', data); const j = await r.json();
  assert.equal(r.status, 200, j.error);
  assert.equal(j.name, 'design.png'); assert.equal(j.size, data.length);
  assert.equal(path.dirname(j.path), dir);
  assert.deepEqual(await fs.readFile(j.path), data);
  assert.equal((await fs.stat(j.path)).mode & 0o777, 0o600);
});

test('the same name twice keeps both files', async () => {
  const a = await (await up('notes.txt', Buffer.from('first'))).json();
  const b = await (await up('notes.txt', Buffer.from('second'))).json();
  assert.equal(a.name, 'notes.txt'); assert.equal(b.name, 'notes (1).txt');
  assert.equal(await fs.readFile(a.path, 'utf8'), 'first');
  assert.equal(await fs.readFile(b.path, 'utf8'), 'second');
});

test('a hostile name cannot leave the upload folder', async () => {
  for (const [raw, want] of [['../../escape.txt', 'escape.txt'], ['a\\b\\evil.txt', 'evil.txt'], ['.hidden', 'hidden'], ['x\u0000y.txt', 'xy.txt']]) {
    const j = await (await up(raw, Buffer.from('z'))).json();
    assert.equal(j.name, want, raw); assert.equal(path.dirname(j.path), dir, raw);
  }
  for (const raw of ['', '..', '/', '....']) assert.equal((await up(raw, Buffer.from('z'))).status, 400, JSON.stringify(raw));
  assert.deepEqual((await fs.readdir(tmp)).filter((f) => !['uploads', 'link.sock', 'data'].includes(f)), [], 'nothing written beside the folder');
});

test('over the cap with a declared length: refused, nothing left behind', async () => {
  const before = await listing();
  const r = await up('big.bin', bytes(CAP + 1));
  assert.equal(r.status, 413); assert.match((await r.json()).error, /too large/);
  assert.deepEqual(await listing(), before);
});

test('over the cap without a declared length: refused mid-stream, nothing left behind', async () => {
  const before = await listing();
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/upload?name=chunked.bin`, { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? resolve('reset') : reject(e)));
    const chunk = bytes(8192); let sent = 0;
    (function pump() { while (sent < CAP * 2) { sent += chunk.length; if (!req.write(chunk)) return req.once('drain', pump); } req.end(); })();
  });
  assert.ok(status === 413 || status === 'reset', `got ${status}`);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(await parts(), []); assert.deepEqual(await listing(), before);
});

test('an upload cut off halfway leaves no debris', async () => {
  const before = await listing();
  await new Promise((resolve) => {
    const req = http.request(`${base}/api/upload?name=half.bin`, { method: 'POST', headers: { 'content-length': String(40000) } });
    req.on('error', () => resolve());
    req.write(bytes(10000));
    setTimeout(() => { req.destroy(); resolve(); }, 50);
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await parts(), []); assert.deepEqual(await listing(), before);
});

test('a file for a linked machine is piped there intact, with the link secret, and not kept here', async () => {
  laptopGot = null; const before = await listing();
  const data = bytes(50000);
  const r = await up('from-browser.bin', data, { source: 'laptop' }); const j = await r.json();
  assert.equal(r.status, 200, j.error); assert.equal(j.path, '/Users/me/uploads/x.bin');
  assert.ok(laptopGot, 'the laptop was contacted');
  assert.deepEqual(laptopGot.body, data, 'bytes identical after the proxy');
  assert.equal(laptopGot.link, LINK_SECRET);
  assert.match(laptopGot.url, /^\/api\/upload\?name=from-browser\.bin$/, 'source parameter stripped');
  assert.deepEqual(await listing(), before, 'nothing written on this machine');
});

