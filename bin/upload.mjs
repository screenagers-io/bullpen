// `bullpen upload` — put files from this machine into ~/uploads on the machine that runs the agents,
// for when you work in your own terminal rather than the office's, where ⇪ Upload already does this.
//
// Not scp: scp overwrites a file of the same name without a word, and the office's uploads never do.
// Instead the bytes are piped over one ssh connection into a small script that lands them with a hard
// link, which fails rather than replace, so a second design.png becomes "design (1).png" exactly as it
// would through the browser. The script prints the path it chose, which is what you paste to an agent.
//
// The script is passed as an argument rather than on stdin -- `sh -s` reads the script from stdin, and
// stdin is carrying the file.
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Single-quote for a POSIX shell: everything is literal except the quote itself. */
export const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** A path is only quoted when it has to be, so a pasted line stays readable. */
export const pastePath = (p) => (/^[\w@%+=:,./-]+$/.test(p) ? p : shQuote(p));

/** The same name rules the server applies, so both routes to ~/uploads behave alike. */
export function uploadName(raw) {
  let n = String(raw || '').split(/[\\/]/).pop();
  n = n.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (Buffer.byteLength(n) > 120) {
    const ext = path.extname(n).slice(0, 16);
    let stem = n.slice(0, n.length - ext.length);
    while (stem && Buffer.byteLength(stem + ext) > 120) stem = stem.slice(0, -1);
    n = stem + ext;
  }
  return n;
}

/** Where the link service already points: the target is configured once, not typed every time. */
export function targetFromService(text) {
  if (!text) return null;
  const plist = text.match(/<string>link<\/string>\s*<string>([^<\s]+@[^<\s]+)<\/string>/);   // launchd
  if (plist) return plist[1];
  const unit = text.match(/^ExecStart=.*?\blink\s+(\S+@\S+)/m);                                // systemd --user
  return unit ? unit[1] : null;
}

export function serviceFiles(home = os.homedir(), platform = process.platform) {
  return platform === 'darwin'
    ? [path.join(home, 'Library', 'LaunchAgents', 'bullpen-link.plist')]
    : [path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user', 'bullpen-link.service')];
}

export async function findTarget() {
  for (const f of serviceFiles()) {
    const text = await fs.readFile(f, 'utf8').catch(() => null);
    const t = targetFromService(text);
    if (t) return t;
  }
  return null;
}

// Runs on the other machine. Mirrors the server's receiveUpload: a temp file, then a hard link that
// fails instead of overwriting, and the chosen path on stdout.
export const REMOTE_SCRIPT = `set -eu
dir="\${BULLPEN_UPLOAD_DIR:-$HOME/uploads}"
mkdir -p "$dir"
chmod 700 "$dir" 2>/dev/null || true
name=$1
tmp="$dir/.bullpen-upload.$$.part"
cat > "$tmp"
chmod 600 "$tmp" 2>/dev/null || true
case "$name" in
  *.*) ext=".\${name##*.}"; stem="\${name%.*}" ;;
  *) ext=""; stem="$name" ;;
esac
i=0
while [ "$i" -le 999 ]; do
  if [ "$i" -eq 0 ]; then final="$dir/$name"; else final="$dir/$stem ($i)$ext"; fi
  if ln "$tmp" "$final" 2>/dev/null; then rm -f "$tmp"; printf '%s\\n' "$final"; exit 0; fi
  i=$((i + 1))
done
rm -f "$tmp"
echo "too many files named $name" >&2
exit 1`;

export const remoteCommand = (name) => `sh -c ${shQuote(REMOTE_SCRIPT)} bullpen-upload ${shQuote(name)}`;

function sendOne(target, file, name, sshArgs = []) {
  return new Promise((resolve, reject) => {
    const ssh = spawn('ssh', ['-o', 'BatchMode=yes', ...sshArgs, target, remoteCommand(name)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    ssh.stdout.on('data', (c) => (out += c));
    ssh.stderr.on('data', (c) => (err += c));
    ssh.on('error', reject);
    ssh.on('close', (code) => (code === 0 && out.trim() ? resolve(out.trim()) : reject(new Error(err.trim() || `ssh exited ${code}`))));
    const src = createReadStream(file);
    src.on('error', (e) => { ssh.kill(); reject(e); });
    src.pipe(ssh.stdin);
  });
}

function copyToClipboard(text) {
  const cmd = process.platform === 'darwin' ? ['pbcopy'] : process.platform === 'win32' ? ['clip'] : ['xclip', '-selection', 'clipboard'];
  return new Promise((resolve) => {
    const p = spawn(cmd[0], cmd.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
    p.stdin.end(text);
  });
}

export const HELP = `bullpen upload — copy files to ~/uploads on the machine that runs your agents

Usage: bullpen upload <file…> [--to user@host] [--no-copy]

  --to <user@host>   where to put them (default: the target this machine's link service uses)
  --no-copy          do not put the paths on the clipboard

Files never replace one another: a second design.png lands as "design (1).png", the same as
dropping it on the office's ⇪ Upload. The paths are printed, and copied to the clipboard so you
can paste them straight to an agent.`;

export async function run(args) {
  const files = []; let target = null, copy = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') { console.log(HELP); return 0; }
    else if (a === '--to') target = args[++i];
    else if (a === '--no-copy') copy = false;
    else if (a.startsWith('-')) { console.error(`bullpen upload: unknown option ${a} — try --help`); return 2; }
    else files.push(a);
  }
  if (!files.length) { console.error(`bullpen upload: name at least one file\n\n${HELP}`); return 2; }
  target = target || (await findTarget());
  if (!target) { console.error('bullpen upload: no target. Pass --to user@host, or run `bullpen link` first so it is remembered.'); return 2; }

  const done = [];
  for (const f of files) {
    const st = await fs.stat(f).catch(() => null);
    if (!st || !st.isFile()) { console.error(`bullpen upload: ${f} is not a file`); return 1; }
    const name = uploadName(path.basename(f));
    if (!name) { console.error(`bullpen upload: ${f} has no usable name`); return 1; }
    try {
      const remote = await sendOne(target, f, name);
      done.push(remote);
      console.log(remote);
    } catch (err) { console.error(`bullpen upload: ${f}: ${err.message}`); return 1; }
  }
  if (copy && done.length) {
    const line = done.map(pastePath).join(' ');
    if (await copyToClipboard(line)) console.error(`copied to the clipboard · paste it to an agent on ${target.split('@').pop()}`);
  }
  return 0;
}
