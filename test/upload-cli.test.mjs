// `bullpen upload`. The interesting part is the script that runs on the other machine, so it is run
// here for real -- same text that is shipped over ssh -- against a temporary folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { shQuote, pastePath, uploadName, targetFromService, REMOTE_SCRIPT } from '../bin/upload.mjs';

// Exactly what ssh runs on the far side, with the bytes on stdin. spawn, not execFile: the async
// execFile has no `input` option, so the child's stdin would never close and `cat` would wait for ever.
function land(dir, name, bytes) {
  return new Promise((resolve, reject) => {
    const p = spawn('sh', ['-c', REMOTE_SCRIPT, 'bullpen-upload', name], { env: { ...process.env, BULLPEN_UPLOAD_DIR: dir } });
    let out = '', err = '';
    p.stdout.on('data', (c) => (out += c)); p.stderr.on('data', (c) => (err += c));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim() || `exit ${code}`))));
    p.stdin.end(bytes);
  });
}

test('the name rules match the ones the server applies', () => {
  assert.equal(uploadName('../../escape.txt'), 'escape.txt');
  assert.equal(uploadName('a\\b\\evil.txt'), 'evil.txt');
  assert.equal(uploadName('.hidden'), 'hidden');
  assert.equal(uploadName('x\u0000y.txt'), 'xy.txt');
  assert.equal(uploadName('..'), '');
  assert.ok(Buffer.byteLength(uploadName('n'.repeat(300) + '.png')) <= 120);
  assert.ok(uploadName('n'.repeat(300) + '.png').endsWith('.png'), 'the extension survives the trim');
});

test('shell quoting survives the characters that would otherwise end the quote', () => {
  assert.equal(shQuote('plain.txt'), "'plain.txt'");
  assert.equal(shQuote("it's here.txt"), "'it'\\''s here.txt'");
  assert.equal(pastePath('/home/me/uploads/a.txt'), '/home/me/uploads/a.txt', 'a simple path is left bare');
  assert.equal(pastePath('/home/me/uploads/my file.txt'), "'/home/me/uploads/my file.txt'");
});

test('the target comes from whichever link service this machine runs', () => {
  const plist = '<array><string>bullpen.mjs</string><string>link</string><string>you@build-box.local</string><string>--port</string></array>';
  assert.equal(targetFromService(plist), 'you@build-box.local');
  const unit = '[Service]\nExecStart=/usr/bin/node /x/bullpen.mjs link alice@example.com --port 4901 --name laptop\nRestart=always\n';
  assert.equal(targetFromService(unit), 'alice@example.com');
  assert.equal(targetFromService('nothing here'), null);
  assert.equal(targetFromService(null), null);
});

test('the remote script lands the bytes, private, and reports where', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-cli-'));
  const bytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 256));
  const at = await land(dir, 'design.png', bytes);
  assert.equal(at, path.join(dir, 'design.png'));
  assert.deepEqual(await fs.readFile(at), bytes, 'binary arrives unchanged');
  assert.equal((await fs.stat(at)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  await fs.rm(dir, { recursive: true, force: true });
});

test('a second file of the same name does not replace the first', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-cli-'));
  const a = await land(dir, 'notes.txt', Buffer.from('first'));
  const b = await land(dir, 'notes.txt', Buffer.from('second'));
  const c = await land(dir, 'notes.txt', Buffer.from('third'));
  assert.deepEqual([a, b, c].map((p) => path.basename(p)), ['notes.txt', 'notes (1).txt', 'notes (2).txt']);
  assert.equal(await fs.readFile(a, 'utf8'), 'first', 'the original is untouched');
  assert.equal(await fs.readFile(c, 'utf8'), 'third');
  assert.deepEqual((await fs.readdir(dir)).filter((f) => f.endsWith('.part')), [], 'no temporary files left');
  await fs.rm(dir, { recursive: true, force: true });
});

test('a name with no extension, and one with spaces and quotes, still land', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-cli-'));
  assert.equal(path.basename(await land(dir, 'Makefile', Buffer.from('x'))), 'Makefile');
  assert.equal(path.basename(await land(dir, 'Makefile', Buffer.from('y'))), 'Makefile (1)', 'no extension, no stray dot');
  const odd = "it's a mock up.png";
  assert.equal(path.basename(await land(dir, odd, Buffer.from('z'))), odd, 'quotes and spaces survive the shell');
  await fs.rm(dir, { recursive: true, force: true });
});
