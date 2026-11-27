// `bullpen download` — the other direction. An agent writes a report, a diff, a screenshot, and it
// sits on a machine you are not sitting at. This fetches it over the ssh you already have.
//
// Symmetric with upload on the part that matters: nothing is overwritten. A second report.md arrives
// as "report (1).md" rather than quietly replacing the one you already pulled, which is the mistake
// you only notice when the first one turns out to have been the interesting one.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { shQuote, findTarget } from './upload.mjs';

// Runs on the far machine. ~ is expanded here rather than by the shell, because the path arrives
// quoted -- which is what stops a stray character in a filename from becoming a command.
export const REMOTE_SCRIPT = `set -eu
f=$1
case "$f" in
  "~") f="$HOME" ;;
  "~/"*) f="$HOME/\${f#\\~/}" ;;
esac
[ -e "$f" ] || exit 3
[ -f "$f" ] || exit 4
cat -- "$f"`;

export const remoteCommand = (remotePath) => `sh -c ${shQuote(REMOTE_SCRIPT)} bullpen-download ${shQuote(remotePath)}`;

/** The first free name in dir, opened for writing: taken atomically, so two pulls cannot collide. */
export async function openUnique(dir, name) {
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length) || name;
  for (let i = 0; i < 1000; i++) {
    const p = path.join(dir, i ? `${stem} (${i})${ext}` : name);
    try { return { path: p, handle: await fs.open(p, 'wx') }; }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  throw new Error(`too many files named ${name}`);
}

const REASON = { 3: 'no such file', 4: 'not a regular file' };

export function fetchOne(target, remotePath, out, sshArgs = []) {
  return new Promise((resolve, reject) => {
    const ssh = spawn('ssh', ['-o', 'BatchMode=yes', ...sshArgs, target, remoteCommand(remotePath)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '', bytes = 0;
    ssh.stderr.on('data', (c) => (err += c));
    ssh.stdout.on('data', (c) => (bytes += c.length));
    ssh.stdout.pipe(out);
    ssh.on('error', reject);
    ssh.on('close', (code) => (code === 0 ? resolve(bytes) : reject(new Error(REASON[code] || err.trim() || `ssh exited ${code}`))));
  });
}

export const HELP = `bullpen download — fetch files from the machine that runs your agents

Usage: bullpen download <remote path…> [--to user@host] [--out DIR]

  --to <user@host>   where to fetch from (default: the target this machine's link service uses)
  --out <dir>        where to put them (default: here)

Paths may start with ~. Nothing is overwritten: a second report.md arrives as "report (1).md".`;

export async function run(args) {
  const paths = []; let target = null, out = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') { console.log(HELP); return 0; }
    else if (a === '--to') target = args[++i];
    else if (a === '--out') out = args[++i];
    else if (a.startsWith('-')) { console.error(`bullpen download: unknown option ${a} — try --help`); return 2; }
    else paths.push(a);
  }
  if (!paths.length) { console.error(`bullpen download: name at least one remote path\n\n${HELP}`); return 2; }
  target = target || (await findTarget());
  if (!target) { console.error('bullpen download: no target. Pass --to user@host, or run `bullpen link` first so it is remembered.'); return 2; }
  const dirStat = await fs.stat(out).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) { console.error(`bullpen download: ${out} is not a directory`); return 2; }

  for (const remote of paths) {
    const name = path.posix.basename(remote.replace(/\/+$/, '')) || 'download';
    let opened;
    try {
      opened = await openUnique(out, name);
      const bytes = await fetchOne(target, remote, createWriteStream('', { fd: opened.handle.fd, autoClose: false }));
      await opened.handle.close();
      console.log(`${opened.path}  (${bytes} bytes)`);
    } catch (err) {
      if (opened) { await opened.handle.close().catch(() => {}); await fs.rm(opened.path, { force: true }); }   // no empty stub on failure
      console.error(`bullpen download: ${remote}: ${err.message}`);
      return 1;
    }
  }
  return 0;
}
