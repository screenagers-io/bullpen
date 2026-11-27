// A second Bullpen on the same machine must leave the first one's link socket alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.HERDR_BIN = '/nonexistent/herdr';
const { startServer } = await import('../server.mjs');

test('a link socket that answers is not replaced', { skip: process.platform === 'win32' && 'no unix sockets' }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-sock-'));
  const sock = path.join(tmp, 'link.sock');
  const first = net.createServer((c) => c.end('first'));
  await new Promise((r) => first.listen(sock, r));
  const srv = await startServer({ port: 0, host: '127.0.0.1', pollMs: 60000, quiet: true, dataDir: tmp, linkSocket: sock, linkSecret: 'a-link-secret-0123456789abcdef0123' });
  try {
    assert.equal(srv.linkSocket, null, 'the second server runs without a link socket');
    const reply = await new Promise((resolve, reject) => { const c = net.connect(sock); let d = ''; c.on('data', (x) => (d += x)); c.on('end', () => resolve(d)); c.on('error', reject); });
    assert.equal(reply, 'first', 'the first server still owns the socket');
  } finally {
    await srv.close(); first.close(); await fs.rm(tmp, { recursive: true, force: true });
  }
});
