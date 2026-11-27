// `bullpen download`. As with upload, the part worth testing is the script that runs on the far
// machine, so it is run here for real, plus the local rule that nothing already here is overwritten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REMOTE_SCRIPT, remoteCommand, openUnique } from '../bin/download.mjs';

// exactly what ssh runs on the far side
function fetchLocally(remotePath, home) {
  return new Promise((resolve) => {
    const p = spawn('sh', ['-c', REMOTE_SCRIPT, 'bullpen-download', remotePath], { env: { ...process.env, HOME: home } });
    const chunks = []; let err = '';
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.on('data', (c) => (err += c));
    p.on('close', (code) => resolve({ code, body: Buffer.concat(chunks), err: err.trim() }));
  });
}

test('a file comes back byte for byte', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-dl-'));
  const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
  await fs.writeFile(path.join(home, 'report.bin'), bytes);
  const r = await fetchLocally(path.join(home, 'report.bin'), home);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.body, bytes);
  await fs.rm(home, { recursive: true, force: true });
});

test('~ is expanded on the far machine, not by the local shell', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-dl-'));
  await fs.mkdir(path.join(home, 'uploads'));
  await fs.writeFile(path.join(home, 'uploads', 'notes.md'), 'from the agent');
  const r = await fetchLocally('~/uploads/notes.md', home);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.body.toString(), 'from the agent');
  await fs.rm(home, { recursive: true, force: true });
});

test('a missing path and a directory are told apart, and neither prints bytes', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-dl-'));
  const missing = await fetchLocally(path.join(home, 'nope.txt'), home);
  assert.equal(missing.code, 3); assert.equal(missing.body.length, 0);
  const dir = await fetchLocally(home, home);
  assert.equal(dir.code, 4); assert.equal(dir.body.length, 0);
  await fs.rm(home, { recursive: true, force: true });
});

test('a name with spaces and an apostrophe survives the remote shell', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-dl-'));
  const odd = "it's a draft.md";
  await fs.writeFile(path.join(home, odd), 'ok');
  const r = await fetchLocally(path.join(home, odd), home);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.body.toString(), 'ok');
  assert.match(remoteCommand(odd), /it'\\''s a draft\.md/, 'the quoting is what makes that safe');
  await fs.rm(home, { recursive: true, force: true });
});

test('pulling the same name twice keeps both copies', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-dl-out-'));
  const a = await openUnique(dir, 'report.md'); await a.handle.writeFile('first'); await a.handle.close();
  const b = await openUnique(dir, 'report.md'); await b.handle.writeFile('second'); await b.handle.close();
  const c = await openUnique(dir, 'report.md'); await c.handle.close();
  assert.deepEqual([a, b, c].map((x) => path.basename(x.path)), ['report.md', 'report (1).md', 'report (2).md']);
  assert.equal(await fs.readFile(a.path, 'utf8'), 'first', 'the first pull is left alone');
  await fs.rm(dir, { recursive: true, force: true });
});
