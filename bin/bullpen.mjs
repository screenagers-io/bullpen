#!/usr/bin/env node
// Bullpen command line: starts the server (or finds one already running) and opens the browser.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { startServer, VERSION } = await import(pathToFileURL(path.join(here, '..', 'server.mjs')).href);

const HELP = `bullpen ${VERSION} — a 3D voxel office for the coding agents inside Herdr

Usage: bullpen [options]
       bullpen restore [--port N]                    bring back the last saved session (workspaces, panes,
                                                     agents resumed) into the Herdr this Bullpen watches
       bullpen link <user@host> [--port N] [--name laptop]   show this machine's agents in the office of
                                                     another machine you own: keeps a reverse SSH tunnel
                                                     from <host> to this Bullpen's link socket
       bullpen link <user@host> --install            same, as a background service that survives reboots
                                                     (launchd on macOS, systemd --user on Linux); --uninstall removes it
       bullpen upload <file...> [--to user@host]    copy files into ~/uploads on the machine your link
                                                     points at, for when you work in your own terminal
       bullpen download <path...> [--out DIR]       fetch files back from that machine

  -p, --port <n>       port to listen on            (default 4877, env PORT)
      --host <addr>    address to bind              (default 127.0.0.1, env HOST)
      --herdr <path>   herdr binary to use          (default: found on PATH, env HERDR_BIN)
      --poll <ms>      Herdr polling interval       (default 1000, env POLL_MS)
      --demo           open the office with fake agents (no Herdr needed)
      --no-open        start the server without opening a browser
  -v, --version        print the version
  -h, --help           show this help

Linked machines: on the machine whose office you watch, list the others in BULLPEN_SOURCES, e.g.
  BULLPEN_SOURCES='laptop=http://link:SECRET@127.0.0.1:4901' bullpen
(\`bullpen link\` on the other machine prints that line with its own secret.)

Requires Herdr (https://herdr.dev) running on this machine for live data.
Press Ctrl+C to stop.`;

function fail(msg) { console.error(`bullpen: ${msg}`); process.exit(2); }
const argv = process.argv.slice(2);
if (argv[0] === 'restore') {
  let port = Number(process.env.PORT || 4877);
  for (let i = 1; i < argv.length; i++) { if (argv[i] === '--port' || argv[i] === '-p') port = Number(argv[++i]); else if (argv[i] === '-h' || argv[i] === '--help') { console.log(HELP); process.exit(0); } }
  const base = `http://127.0.0.1:${port}`;
  const j = async (p, init) => { const r = await fetch(base + p, init); const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`); return b; };
  try {
    const before = await j('/api/restore');
    if (!before.snapshot) fail('no saved session yet; Bullpen saves one whenever Herdr has workspaces open');
    console.log(`saved ${before.snapshot.savedAt}: ${before.snapshot.workspaces} workspace(s), ${before.snapshot.agents} agent(s)`);
    if (!before.snapshot.restorable && !before.running) console.log('note: Herdr already has workspaces open; restoring adds the saved ones alongside them');
    await j('/api/restore', { method: 'POST' });
    let shown = 0;
    for (;;) {
      const st = await j('/api/restore');
      for (const s of st.steps.slice(shown)) console.log(`${s.ok ? '  ✓' : '  ✗'} ${s.text}`);
      shown = st.steps.length;
      if (!st.running) { if (st.error) fail(st.error); break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (err) { fail(err.code === 'ECONNREFUSED' ? `no Bullpen at ${base}; start it first (bullpen --no-open)` : err.message); }
  process.exit(0);
} else if (argv[0] === 'link') {
  const { ensureLinkSecret } = await import(pathToFileURL(path.join(here, '..', 'server.mjs')).href);
  const largs = argv.slice(1); let target = null, port = 4901, name = 'laptop', install = false, uninstall = false;
  for (let i = 0; i < largs.length; i++) {
    const a = largs[i];
    if (a === '--port') port = Number(largs[++i]);
    else if (a === '--name') name = largs[++i];
    else if (a === '--install') install = true;
    else if (a === '--uninstall') uninstall = true;
    else if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
    else if (a.startsWith('-')) fail(`unknown link option ${a}`);
    else target = a;
  }
  const os0 = await import('node:os'); const fsp = await import('node:fs/promises'); const { execFileSync } = await import('node:child_process');
  const LABEL = 'bullpen-link';
  if (uninstall) {
    if (process.platform === 'darwin') { const plist = path.join(os0.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`); try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}`, plist], { stdio: 'ignore' }); } catch { /* not loaded */ } await fsp.rm(plist, { force: true }); console.log(`removed ${plist}`); }
    else { try { execFileSync('systemctl', ['--user', 'disable', '--now', 'bullpen-link'], { stdio: 'ignore' }); } catch { /* not there */ } await fsp.rm(path.join(process.env.XDG_CONFIG_HOME || path.join(os0.homedir(), '.config'), 'systemd', 'user', 'bullpen-link.service'), { force: true }); console.log('removed bullpen-link user service'); }
    process.exit(0);
  }
  if (!target || !/^[^@\s]+@[^@\s]+$/.test(target)) fail('usage: bullpen link <user@host> [--port N] [--name laptop] [--install]');
  if (!/^[a-z0-9][a-z0-9-]{0,15}$/.test(name)) fail('name: lowercase letters, digits, dashes, max 16');
  const os = await import('node:os');
  const cfgDir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const sock = process.env.BULLPEN_LINK_SOCKET || path.join(cfgDir, 'bullpen', 'link.sock');
  const secret = await ensureLinkSecret();
  const spec = `${name}=http://link:${secret}@127.0.0.1:${port}`;
  console.log(`bullpen link → ${target}, remote port ${port}, local socket ${sock}`);
  console.log(`\nOn ${target.split('@').pop()}, start Bullpen with this machine as a source (once; keep the secret private):\n  BULLPEN_SOURCES='${spec}' bullpen\nSeveral machines: separate the entries with commas, each with its own --port and --name.\n`);
  if (install) {
    const self = process.argv[1]; const nodeBin = process.execPath;
    if (process.platform === 'darwin') {
      const dir = path.join(os0.homedir(), 'Library', 'LaunchAgents'); await fsp.mkdir(dir, { recursive: true });
      const plist = path.join(dir, `${LABEL}.plist`);
      const logf = path.join(os0.homedir(), 'Library', 'Logs', 'bullpen-link.log');
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${LABEL}</string>\n<key>ProgramArguments</key><array><string>${nodeBin}</string><string>${self}</string><string>link</string><string>${target}</string><string>--port</string><string>${port}</string><string>--name</string><string>${name}</string></array>\n<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>\n<key>StandardOutPath</key><string>${logf}</string><key>StandardErrorPath</key><string>${logf}</string>\n<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin</string></dict>\n</dict></plist>\n`;
      try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}`, plist], { stdio: 'ignore' }); } catch { /* first install */ }
      await fsp.writeFile(plist, xml);
      execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plist]);
      console.log(`installed ${plist} (runs at login, restarts on failure; log ${logf})`);
    } else {
      const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os0.homedir(), '.config'), 'systemd', 'user'); await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, 'bullpen-link.service'), `[Unit]\nDescription=Bullpen link to ${target}\nAfter=network-online.target\n[Service]\nExecStart=${nodeBin} ${self} link ${target} --port ${port} --name ${name}\nRestart=always\nRestartSec=5\n[Install]\nWantedBy=default.target\n`);
      execFileSync('systemctl', ['--user', 'daemon-reload']); execFileSync('systemctl', ['--user', 'enable', '--now', 'bullpen-link']);
      console.log('installed bullpen-link user service (systemctl --user status bullpen-link)');
    }
    process.exit(0);
  }
  console.log('Keep this running (Ctrl+C stops it). Start bullpen on this machine if it is not running yet.\n');
  // SSH servers often run fail2ban (commonly 5 failures in 10 minutes bans the address for an hour),
  // so retries start slow and the backoff only resets after the tunnel has stayed up.
  const MIN_BACKOFF = 15000, MAX_BACKOFF = 600000, STABLE_MS = 120000;
  let backoff = MIN_BACKOFF;
  const loop = () => {
    const started = Date.now();
    const child = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'IdentitiesOnly=yes', '-R', `127.0.0.1:${port}:${sock}`, target], { stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(`[link] connecting (ssh pid ${child.pid})`);
    child.on('exit', (code) => {
      if (Date.now() - started >= STABLE_MS) backoff = MIN_BACKOFF;
      console.log(`[link] tunnel closed (exit ${code}); reconnecting in ${backoff / 1000}s`);
      setTimeout(loop, backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF);
    });
  };
  loop();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { console.log('\nbullpen link stopped'); process.exit(0); });
} else if (argv[0] === 'upload') {
  const { run } = await import(pathToFileURL(path.join(here, 'upload.mjs')).href);
  process.exit(await run(argv.slice(1)));
} else if (argv[0] === 'download') {
  const { run } = await import(pathToFileURL(path.join(here, 'download.mjs')).href);
  process.exit(await run(argv.slice(1)));
} else {
const opts = { port: Number(process.env.PORT || 4877), host: process.env.HOST || '127.0.0.1', pollMs: Number(process.env.POLL_MS || 1000), open: true, demo: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], next = () => { if (i + 1 >= argv.length) fail(`${a} needs a value`); return argv[++i]; };
  if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
  else if (a === '-v' || a === '--version') { console.log(VERSION); process.exit(0); }
  else if (a === '-p' || a === '--port') opts.port = Number(next());
  else if (a.startsWith('--port=')) opts.port = Number(a.slice(7));
  else if (a === '--host') opts.host = next();
  else if (a === '--herdr') process.env.HERDR_BIN = next();
  else if (a === '--poll') opts.pollMs = Number(next());
  else if (a === '--demo') opts.demo = true;
  else if (a === '--no-open') opts.open = false;
  else if (a === '--open') opts.open = true;
  else fail(`unknown option ${a}\n\n${HELP}`);
}
if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) fail('port must be a number between 0 and 65535');
if (!Number.isFinite(opts.pollMs) || opts.pollMs < 200) fail('poll interval must be at least 200 ms');


function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => console.log(`open ${url} in your browser`));
    child.unref();
  } catch { console.log(`open ${url} in your browser`); }
}

async function alreadyRunning(url) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 1500);
    const res = await fetch(`${url}/api/version`, { signal: ctl.signal }); clearTimeout(t);
    if (!res.ok) return null;
    const j = await res.json();
    return j && j.name === 'bullpen' ? j : null;
  } catch { return null; }
}

let url;
try {
  ({ url } = await startServer(opts));
} catch (err) {
  if (err.code === 'EADDRINUSE') {
    const base = `http://${opts.host}:${opts.port}`;
    const other = await alreadyRunning(base);
    if (other) {
      console.log(`bullpen ${other.version} is already running at ${base}`);
      if (opts.open) openBrowser(opts.demo ? `${base}/?demo=1` : base);
      process.exit(0);
    }
    fail(`port ${opts.port} is in use by something else; pick another with --port`);
  }
  fail(err.message);
}
if (opts.open) openBrowser(opts.demo ? `${url}/?demo=1` : url);
if (!opts.open && opts.demo) console.log(`demo: ${url}/?demo=1`);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { console.log('\nbullpen stopped'); process.exit(0); });
}
