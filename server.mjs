#!/usr/bin/env node
// Bullpen server: streams live Herdr agent state to a 3D office in the browser.
// Zero dependencies. Requires the `herdr` binary (found on PATH or in Herdr's usual install folders).
// Runs on macOS, Linux and Windows; see the "platform" section for what differs per OS.

import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { isWebSocketUpgrade, acceptWebSocket } from './ws.mjs';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
export const VERSION = JSON.parse(fsSync.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
const PORT = Number(process.env.PORT || 4877);
const HOST = process.env.HOST || '127.0.0.1';
const POLL_MS = Number(process.env.POLL_MS || 1000);
const TAIL_BYTES = 256 * 1024;

// ------------------------------------------------------------------ platform

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const HOME = os.homedir();
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const XDG_STATE = process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state');
const XDG_CONFIG = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');

// Where Herdr's installers put the binary when it is not on this process's PATH
// (GUI launchers and Windows services often start with a minimal PATH).
const HERDR_BIN_DIRS = IS_WIN
  ? [path.join(LOCALAPPDATA, 'Programs', 'Herdr', 'bin'), path.join(HOME, '.herdr', 'bin'), path.join(APPDATA, 'npm')]
  : [path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin', path.join(HOME, '.nix-profile', 'bin'), path.join(HOME, '.local', 'share', 'mise', 'shims')];
// Herdr keeps agent-detection state under XDG_STATE_HOME on Unix; on Windows the location is not documented,
// so every plausible folder is tried and the first one holding status.toml wins.
const HERDR_STATE_DIRS = [
  process.env.BULLPEN_HERDR_STATE,
  path.join(XDG_STATE, 'herdr'),
  IS_WIN && path.join(LOCALAPPDATA, 'herdr'),
  IS_WIN && path.join(APPDATA, 'herdr'),
  path.join(XDG_CONFIG, 'herdr'),
  IS_MAC && path.join(HOME, 'Library', 'Application Support', 'herdr'),
].filter(Boolean);
const CLAUDE_PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects');

// Settings for the optional features. Defaults suit one person on one machine; every one can be
// overridden by startServer() options, which is how the tests point them at temporary folders.
const CONFIG = {
  dataDir: process.env.BULLPEN_DATA_DIR || path.join(XDG_CONFIG, 'bullpen'),  // saved session + linked machines' snapshots
  terminalCommand: process.env.BULLPEN_TERMINAL_COMMAND || null, // test hook: command to run instead of `herdr`
  uploadDir: process.env.BULLPEN_UPLOAD_DIR || path.join(HOME, 'uploads'),   // files dropped on the web terminal land here
  uploadMaxBytes: Number(process.env.BULLPEN_UPLOAD_MAX_MB || 50) * 1024 * 1024,
  // Links: another Bullpen, on another machine of yours, may read this one as a "source" and show its
  // agents. That side talks to a unix socket, reached through a reverse SSH tunnel, and must present the
  // link secret.
  linkSocket: process.env.BULLPEN_LINK === '0' || process.platform === 'win32' ? null : (process.env.BULLPEN_LINK_SOCKET || path.join(XDG_CONFIG, 'bullpen', 'link.sock')),
  linkSecretFile: process.env.BULLPEN_LINK_SECRET_FILE || path.join(XDG_CONFIG, 'bullpen', 'link.secret'),
  linkSecret: null,
  // Sources: other Bullpens whose agents appear in this office. "name=http://link:SECRET@127.0.0.1:4901,…"
  sources: parseSources(process.env.BULLPEN_SOURCES),
  herdrRunner: null,                                         // test hook: replaces herdr() for session restore
  terminalIdleMs: Number(process.env.BULLPEN_TERMINAL_IDLE_MIN || 60) * 60000,
};
function parseSources(spec) {
  const out = [];
  for (const part of String(spec || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^([a-z0-9][a-z0-9-]{0,15})=(https?:\/\/\S+)$/i);
    if (!m) throw new Error(`bad BULLPEN_SOURCES entry "${part}" (want name=http://link:SECRET@host:port)`);
    let u; try { u = new URL(m[2]); } catch { throw new Error(`bad source URL in "${part}"`); }
    out.push({ name: m[1].toLowerCase(), url: `${u.protocol}//${u.host}`, secret: decodeURIComponent(u.password || ''), last: null });
  }
  const names = new Set(); for (const s of out) { if (names.has(s.name)) throw new Error(`duplicate source name ${s.name}`); names.add(s.name); }
  return out;
}
export async function ensureLinkSecret(file = CONFIG.linkSecretFile) {
  try { const v = (await fs.readFile(file, 'utf8')).trim(); if (v.length >= 32) return v; } catch { /* create */ }
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const v = crypto.randomBytes(32).toString('hex');
  await fs.writeFile(file, v + '\n', { mode: 0o600 });
  return v;
}
const SOURCE_ID = /^([a-z0-9][a-z0-9-]{0,15}):(w[0-9a-z]+(?::p[0-9a-z]+)?)$/i;
function sourceByName(name) { return CONFIG.sources.find((x) => x.name === String(name || '').toLowerCase()) || null; }
// which source (if any) a request is about: ?source=name, or an id prefixed with the source name
function sourceFor(url) {
  const explicit = url.searchParams.get('source'); if (explicit) return { src: sourceByName(explicit), explicit: true };
  for (const key of ['pane', 'workspace']) {
    const v = url.searchParams.get(key); if (!v) continue;
    const m = v.match(SOURCE_ID); if (m) return { src: sourceByName(m[1]), explicit: false };
  }
  return null;
}
// Windows resolves bare command names through PATHEXT; real .exe first, script shims last.
const EXEC_EXTS = IS_WIN
  ? ['.exe', '.com', ...(process.env.PATHEXT || '.BAT;.CMD').split(';').map((e) => e.toLowerCase()).filter((e) => e && e !== '.exe' && e !== '.com')]
  : [''];

function pathDirs(envPath = process.env.PATH) { return [...new Set(String(envPath || '').split(path.delimiter).filter(Boolean))]; }
async function isExecutable(file) {
  try { await fs.access(file, IS_WIN ? fsSync.constants.F_OK : fsSync.constants.X_OK); return (await fs.stat(file)).isFile(); } catch { return false; }
}
async function findInDirs(name, dirs) {
  const names = IS_WIN && !/\.[a-z0-9]+$/i.test(name) ? EXEC_EXTS.map((e) => name + e) : [name];
  for (const d of dirs) for (const n of names) { const f = path.join(d, n); if (await isExecutable(f)) return f; }
  return null;
}
// cmd.exe script shims (.cmd/.bat) cannot be exec'd directly; they need a shell and CRT-style quoting.
const needsShell = (bin) => IS_WIN && /\.(cmd|bat)$/i.test(bin);
function cmdQuote(a) {
  if (/^[\w.:\\/=@%+,-]+$/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

let herdrPath = null;
let herdrLookupAt = 0;
async function herdrBinPath() {
  if (herdrPath) return herdrPath;
  if (Date.now() - herdrLookupAt < 5000) return null; // do not hammer the filesystem while herdr is absent
  herdrLookupAt = Date.now();
  const want = process.env.HERDR_BIN || 'herdr';
  herdrPath = path.isAbsolute(want) || want.includes(path.sep) || want.includes('/')
    ? ((await isExecutable(want)) ? want : null)                       // explicit path: use it only if it exists
    : await findInDirs(want, [...pathDirs(), ...HERDR_BIN_DIRS]);
  return herdrPath;
}
function herdrMissingMessage() {
  const want = process.env.HERDR_BIN;
  if (want && (path.isAbsolute(want) || want.includes(path.sep) || want.includes('/'))) return `herdr was not found at ${want} (from HERDR_BIN / --herdr).`;
  return `herdr was not found on PATH or in ${HERDR_BIN_DIRS.join(', ')}. Install it from https://herdr.dev or set HERDR_BIN.`;
}

// ---------------------------------------------------------------- herdr calls

function herdrError(err, args) {
  // execFile rejects with "Command failed: …" and buries the reason in stdout/stderr
  const out = String(err.stdout || '').trim(), errText = String(err.stderr || '').trim();
  for (const text of [out, errText]) {
    try {
      const j = JSON.parse(text);
      if (j.error) {
        if (j.error.code === 'server_not_running') return 'Herdr is not running. Start it from Bullpen, or run `herdr` in a terminal.';
        return `${j.error.message || JSON.stringify(j.error)}${j.error.code ? ` (${j.error.code})` : ''}`;
      }
    } catch { /* not json */ }
  }
  if (errText) return errText.split('\n').filter(Boolean).slice(-3).join(' · ');
  if (out) return out.split('\n').filter(Boolean).slice(-3).join(' · ');
  if (err.killed || /ETIMEDOUT|timed out/i.test(String(err.message))) return `herdr ${args.slice(0, 2).join(' ')} timed out`;
  return String(err.message || err);
}
async function herdr(args, { json = true, timeout = 5000 } = {}) {
  const bin = await herdrBinPath();
  if (!bin) { const e = new Error(herdrMissingMessage()); e.herdr = true; throw e; }
  let stdout;
  try {
    const opts = { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true };
    ({ stdout } = needsShell(bin)
      ? await run(cmdQuote(bin), args.map(cmdQuote), { ...opts, shell: true })
      : await run(bin, args, opts));
  } catch (err) {
    if (err.code === 'ENOENT') herdrPath = null; // binary vanished (uninstall / update); re-resolve next time
    const e = new Error(herdrError(err, args)); e.herdr = true; throw e;
  }
  if (!json) return stdout;
  const parsed = JSON.parse(stdout);
  if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));
  return parsed.result;
}

// ------------------------------------------------------- transcript activity

const transcriptPathCache = new Map(); // sessionId -> path | null
const transcriptCache = new Map(); // path -> { size, mtimeMs, activity }

function encodeCwd(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

async function findTranscript(sessionId, cwd) {
  if (transcriptPathCache.has(sessionId)) return transcriptPathCache.get(sessionId);
  const candidates = [];
  if (cwd) candidates.push(path.join(CLAUDE_PROJECTS, encodeCwd(cwd), `${sessionId}.jsonl`));
  let found = null;
  for (const c of candidates) {
    if (fsSync.existsSync(c)) { found = c; break; }
  }
  if (!found) {
    try {
      const dirs = await fs.readdir(CLAUDE_PROJECTS);
      for (const d of dirs) {
        const p = path.join(CLAUDE_PROJECTS, d, `${sessionId}.jsonl`);
        if (fsSync.existsSync(p)) { found = p; break; }
      }
    } catch { /* no projects dir */ }
  }
  transcriptPathCache.set(sessionId, found);
  return found;
}

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const RUN_TOOLS = new Set(['Bash', 'Monitor']);
const AGENT_TOOLS = new Set(['Agent', 'Task', 'Workflow', 'SendMessage']);
const ASK_TOOLS = new Set(['AskUserQuestion']);

function categorize(name) {
  if (READ_TOOLS.has(name)) return 'read';
  if (WRITE_TOOLS.has(name)) return 'write';
  if (RUN_TOOLS.has(name)) return 'run';
  if (AGENT_TOOLS.has(name)) return 'agent';
  if (ASK_TOOLS.has(name)) return 'ask';
  if (name && name.startsWith('mcp__')) return 'mcp';
  return 'other';
}

function summarize(name, input = {}) {
  const trunc = (s, n = 60) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  if (input.file_path) return path.basename(String(input.file_path));
  if (input.notebook_path) return path.basename(String(input.notebook_path));
  if (name === 'Bash' && input.command) return trunc(String(input.command).split('\n')[0].trim());
  if (input.pattern) return trunc(String(input.pattern), 40);
  if (input.description) return trunc(String(input.description), 50);
  if (input.url) { try { return new URL(String(input.url)).host; } catch { return trunc(String(input.url), 40); } }
  if (input.query) return trunc(String(input.query), 40);
  if (input.prompt) return trunc(String(input.prompt), 50);
  return '';
}

function parseActivity(lines) {
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  const main = entries.filter((e) => !e.isSidechain);
  const pendingAgents = new Set();
  const pendingTools = new Set();
  let lastTool = null;
  let lastUserPrompt = null;
  let lastTs = null;
  let lastAssistantTs = null;
  let toolCount = 0;
  let firstTs = null;
  const toolTimes = [];

  for (const e of main) {
    if (e.timestamp) { lastTs = e.timestamp; if (!firstTs) firstTs = e.timestamp; }
    const content = e.message && Array.isArray(e.message.content) ? e.message.content : null;
    if (e.type === 'assistant') {
      lastAssistantTs = e.timestamp || lastAssistantTs;
      if (content) {
        for (const c of content) {
          if (c && c.type === 'tool_use') {
            toolCount++;
            if (e.timestamp) toolTimes.push(e.timestamp);
            pendingTools.add(c.id);
            if (AGENT_TOOLS.has(c.name)) pendingAgents.add(c.id);
            lastTool = { name: c.name, category: categorize(c.name), detail: summarize(c.name, c.input), at: e.timestamp || null, id: c.id };
          }
        }
      }
    } else if (e.type === 'user') {
      if (content) {
        let isResult = false;
        for (const c of content) {
          if (c && c.type === 'tool_result') {
            isResult = true;
            pendingTools.delete(c.tool_use_id);
            pendingAgents.delete(c.tool_use_id);
          }
        }
        if (!isResult) {
          const text = content.filter((c) => c && c.type === 'text').map((c) => c.text).join(' ');
          if (text) lastUserPrompt = { text: text.slice(0, 160), at: e.timestamp || null };
        }
      } else if (e.message && typeof e.message.content === 'string') {
        lastUserPrompt = { text: e.message.content.slice(0, 160), at: e.timestamp || null };
      }
    }
  }
  return {
    lastTool,
    toolInFlight: lastTool ? pendingTools.has(lastTool.id) : false,
    pendingAgents: pendingAgents.size,
    lastUserPrompt,
    lastTs,
    firstTs,
    lastAssistantTs,
    toolCountInWindow: toolCount,
    toolTimes: toolTimes.slice(-400),
  };
}

async function readActivity(sessionId, cwd) {
  const file = await findTranscript(sessionId, cwd);
  if (!file) return null;
  let st;
  try { st = await fs.stat(file); } catch { return null; }
  const cached = transcriptCache.get(file);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.activity;
  const start = Math.max(0, st.size - TAIL_BYTES);
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    const activity = parseActivity(text.split('\n'));
    activity.transcript = file;
    transcriptCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, activity });
    return activity;
  } finally {
    await fh.close();
  }
}

// ------------------------------------------------- opening the real Herdr TUI

// ------------------------------------------------------- native folder picker
// The browser cannot hand us a real path from <input type=file>, but the server runs on the same
// machine, so it can open the OS folder dialog itself and return the chosen path.
let pickerOpen = false;
async function pickFolder() {
  const title = 'Choose the folder for the new Herdr workspace';
  if (IS_MAC) {
    const lines = ['tell application "System Events"', 'activate', `set f to choose folder with prompt "${title}"`, 'end tell', 'POSIX path of f'];
    try { const { stdout } = await run('osascript', lines.flatMap((l) => ['-e', l]), { timeout: 600000 }); return stdout.trim().replace(/\/$/, '') || null; }
    catch (err) { if (/-128|cancel/i.test(`${err.stderr || ''} ${err.message || ''}`)) return null; throw new Error(herdrError(err, [])); }
  }
  if (IS_WIN) {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '${title}'; $d.ShowNewFolderButton = $true; $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0 }; if ($d.ShowDialog($owner) -eq 'OK') { Write-Output $d.SelectedPath }`;
    const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps], { timeout: 600000, windowsHide: true });
    return stdout.trim() || null;
  }
  const zenity = await findInDirs('zenity', pathDirs());
  if (zenity) {
    try { const { stdout } = await run(zenity, ['--file-selection', '--directory', `--title=${title}`], { timeout: 600000 }); return stdout.trim() || null; }
    catch (err) { if (err.code === 1) return null; throw err; }
  }
  const kdialog = await findInDirs('kdialog', pathDirs());
  if (kdialog) {
    try { const { stdout } = await run(kdialog, ['--getexistingdirectory', HOME, '--title', title], { timeout: 600000 }); return stdout.trim() || null; }
    catch (err) { if (err.code === 1) return null; throw err; }
  }
  throw new Error('no folder dialog available here (install zenity or kdialog); type the path instead');
}

// `herdr server` runs Herdr headless. Bullpen can start it when nothing is running yet, so the
// office works before the user has ever opened the Herdr TUI; `herdr` in a terminal then attaches.
async function herdrAlive() { try { await herdr(['api', 'snapshot'], { timeout: 4000 }); return true; } catch { return false; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function startHerdrServer() {
  if (await herdrAlive()) return { already: true };
  const bin = await herdrBinPath();
  if (!bin) throw new Error(herdrMissingMessage());
  spawnDetached(bin, ['server'], { windowsHide: true });
  for (let i = 0; i < 30; i++) { await sleep(500); if (await herdrAlive()) return { started: true }; }
  throw new Error('herdr server did not come up within 15 seconds; run `herdr` in a terminal to see why');
}

// ---------------------------------------------------- terminal integration
// "Open in Herdr terminal" needs to know whether a Herdr TUI is attached and, on macOS, which .app hosts it.

async function psList() { // unix only
  const { stdout } = await run('ps', IS_MAC ? ['-axo', 'pid=,ppid=,comm='] : ['-eo', 'pid=,ppid=,comm='], { timeout: 5000 });
  return stdout.split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], comm: m[3] }));
}
// the herdr command line that is a TUI (no subcommand, or a session attach) rather than the background server
function isTuiCommandLine(argv) {
  if (!argv || !argv.length) return false;
  const exe = argv[0].replace(/^["']|["']$/g, '');
  if (!/(^|[\\/])herdr(\.exe)?$/i.test(exe)) return false;
  const rest = argv.slice(1).join(' ').trim();
  return rest === '' || /^(--session|--remote|session attach)/.test(rest);
}
async function findHerdrClient() {
  if (IS_WIN) {
    const ps = 'Get-CimInstance Win32_Process -Filter "Name = \'herdr.exe\'" | ForEach-Object { "$($_.ProcessId)\t$($_.CommandLine)" }';
    const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000, windowsHide: true });
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^(\d+)\t(.*)$/); if (!m) continue;
      const argv = m[2].match(/"[^"]*"|\S+/g) || [];
      if (isTuiCommandLine(argv)) return +m[1];
    }
    return null;
  }
  const { stdout } = await run('ps', IS_MAC ? ['-axo', 'pid=,args='] : ['-eo', 'pid=,args='], { timeout: 5000 });
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/); if (!m) continue;
    if (isTuiCommandLine(m[2].split(/\s+/))) return +m[1];
  }
  return null;
}
// macOS: walk up the process tree to the .app bundle that owns the window
async function hostAppOf(pid) {
  if (!IS_MAC) return null;
  const list = await psList(); const byPid = new Map(list.map((p) => [p.pid, p]));
  let cur = byPid.get(pid);
  for (let i = 0; i < 12 && cur && cur.pid > 1; i++) {
    const m = cur.comm.match(/^(.*?\.app)\/Contents\/MacOS\//);
    if (m) return m[1];
    cur = byPid.get(cur.ppid);
  }
  return null;
}
// nothing attached: open a terminal window running `herdr`, which attaches to the session already running
async function launchHerdrTerminal() {
  const bin = await herdrBinPath();
  if (!bin) throw new Error(herdrMissingMessage());
  if (IS_MAC) {
    await run('osascript', ['-e', `tell application "Terminal" to do script "exec ${bin.replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate'], { timeout: 15000 });
    return 'Terminal';
  }
  if (IS_WIN) {
    const wt = await findInDirs('wt', [...pathDirs(), path.join(LOCALAPPDATA, 'Microsoft', 'WindowsApps')]);
    if (wt) { spawnDetached(wt, [bin]); return 'Windows Terminal'; }
    spawnDetached('cmd.exe', ['/d', '/c', 'start', '"Herdr"', bin], { windowsVerbatimArguments: true });
    return 'Console';
  }
  // Linux: first terminal emulator that exists
  const terms = [['x-terminal-emulator', ['-e', bin]], ['gnome-terminal', ['--', bin]], ['konsole', ['-e', bin]], ['xfce4-terminal', ['-e', bin]], ['kitty', [bin]], ['alacritty', ['-e', bin]], ['wezterm', ['start', '--', bin]], ['foot', [bin]], ['xterm', ['-e', bin]]];
  for (const [name, args] of terms) {
    const exe = await findInDirs(name, pathDirs());
    if (exe) { spawnDetached(exe, args); return name; }
  }
  throw new Error('no terminal emulator found; run `herdr` in a terminal yourself');
}
function spawnDetached(cmd, args, extra = {}) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false, ...extra });
  // callers pass windowsHide: true for background daemons such as `herdr server`
  child.on('error', () => { /* reported by the caller's fallback */ });
  child.unref();
}

// ------------------------------------------------------------- agent kinds

let herdrStatusFile = null;
async function findHerdrStatusFile() {
  if (herdrStatusFile && fsSync.existsSync(herdrStatusFile)) return herdrStatusFile;
  for (const d of HERDR_STATE_DIRS) {
    const f = path.join(d, 'agent-detection', 'status.toml');
    if (fsSync.existsSync(f)) return (herdrStatusFile = f);
  }
  return null;
}
let kindsCache = { at: 0, kinds: [] };
async function agentKinds() {
  if (Date.now() - kindsCache.at < 60000) return kindsCache.kinds;
  try {
    const file = await findHerdrStatusFile();
    if (!file) throw new Error('no status.toml');
    const text = await fs.readFile(file, 'utf8');
    const kinds = [...text.matchAll(/^\[agents\.([a-z0-9_-]+)\]/gm)].map((m) => m[1]);
    kindsCache = { at: Date.now(), kinds };
  } catch { kindsCache = { at: Date.now(), kinds: [] }; }
  return kindsCache.kinds;
}

// Herdr can launch two dozen agent kinds; only offer the ones whose CLI is actually here.
const KIND_BINARIES = { copilot: ['copilot', 'github-copilot'], cursor: ['cursor-agent', 'cursor'], qwen: ['qwen', 'qwen-code'], kimi: ['kimi', 'kimi-code'], qodercli: ['qodercli', 'qoder'], mastracode: ['mastracode', 'mastra'] };
// Agent CLIs are usually installed by npm/pipx/brew and only appear on the user's login-shell PATH,
// which a launcher-started server may not have. Merge that with our own PATH and the usual folders.
let toolDirs = null;
async function shellDirs() {
  if (toolDirs) return toolDirs;
  let login = '';
  if (!IS_WIN) {
    const shell = process.env.SHELL || '/bin/sh';
    try { ({ stdout: login } = await run(shell, ['-lc', 'printf %s "$PATH"'], { timeout: 6000 })); }
    catch { try { ({ stdout: login } = await run('/bin/sh', ['-lc', 'printf %s "$PATH"'], { timeout: 6000 })); } catch { /* keep going */ } }
  }
  const extra = IS_WIN
    ? [path.join(APPDATA, 'npm'), path.join(LOCALAPPDATA, 'Programs'), path.join(HOME, '.cargo', 'bin'), path.join(HOME, 'scoop', 'shims')]
    : [path.join(HOME, '.local', 'bin'), path.join(HOME, '.cargo', 'bin'), path.join(HOME, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  toolDirs = [...new Set([...pathDirs(login.trim()), ...pathDirs(), ...HERDR_BIN_DIRS, ...extra])];
  return toolDirs;
}
async function isInstalled(kind, dirs) {
  for (const name of KIND_BINARIES[kind] || [kind]) if (await findInDirs(name, dirs)) return true;
  return false;
}
let startableCache = { at: 0, kinds: [], all: [] };
async function startableKinds() {
  if (Date.now() - startableCache.at < 300000 && startableCache.all.length) return startableCache;
  let all = [];
  try {
    const out = await herdr(['completion', 'zsh'], { json: false, timeout: 8000 });
    const m = out.match(/KIND:\(([^)]*)\)/);
    all = m ? m[1].trim().split(/\s+/) : [];
  } catch { /* herdr not reachable */ }
  const dirs = await shellDirs();
  const kinds = [];
  for (const k of all) if (await isInstalled(k, dirs)) kinds.push(k);
  startableCache = { at: Date.now(), kinds, all };
  return startableCache;
}

// ------------------------------------------------------------- state builder

async function buildState() {
  const ts = Date.now();
  let snapshot;
  try {
    ({ snapshot } = await herdr(['api', 'snapshot']));
  } catch (err) {
    const workspaces = []; const sources = await mergeSources(workspaces);
    return { ts, sources, agentKinds: [...new Set(sources.flatMap((x) => x.agentKinds))], startableKinds: [], allKinds: [], herdr: { running: false, error: String(err.message || err) }, bullpen: { version: VERSION, terminal: await terminalAvailable() }, workspaces, focused: {} };
  }

  const paneActivity = new Map();
  await Promise.all(
    (snapshot.panes || []).map(async (p) => {
      const sess = p.agent_session;
      if (!sess || sess.kind !== 'id' || !sess.value) return;
      try {
        const act = await readActivity(sess.value, p.cwd);
        if (act) paneActivity.set(p.pane_id, act);
      } catch { /* ignore transcript errors */ }
    }),
  );

  const tabsByWs = new Map();
  for (const t of snapshot.tabs || []) {
    if (!tabsByWs.has(t.workspace_id)) tabsByWs.set(t.workspace_id, []);
    tabsByWs.get(t.workspace_id).push({ id: t.tab_id, label: t.label, number: t.number, focused: t.focused, agent_status: t.agent_status, panes: [] });
  }
  const tabById = new Map();
  for (const list of tabsByWs.values()) for (const t of list) tabById.set(t.id, t);

  const agentByPane = new Map((snapshot.agents || []).map((a) => [a.pane_id, a]));
  for (const p of snapshot.panes || []) {
    const tab = tabById.get(p.tab_id);
    if (!tab) continue;
    const ag = agentByPane.get(p.pane_id);
    tab.panes.push({
      id: p.pane_id,
      cwd: p.cwd,
      cwdName: path.basename(p.cwd || '') || p.cwd,
      agent: p.agent || null,
      name: (ag && ag.name) || null,
      agent_status: p.agent_status || 'unknown',
      focused: !!p.focused,
      title: p.terminal_title_stripped || null,
      rawTitle: p.terminal_title || null,
      sessionId: p.agent_session && p.agent_session.kind === 'id' ? p.agent_session.value : null,
      activity: paneActivity.get(p.pane_id) || null,
    });
  }

  const workspaces = (snapshot.workspaces || []).map((w) => ({
    id: w.workspace_id,
    label: w.label,
    number: w.number,
    focused: w.focused,
    agent_status: w.agent_status,
    active_tab_id: w.active_tab_id,
    tabs: (tabsByWs.get(w.workspace_id) || []).sort((a, b) => a.number - b.number),
  }));

  const sources = await mergeSources(workspaces);
  return {
    ts,
    sources,
    agentKinds: [...new Set([...(await agentKinds()), ...sources.flatMap((x) => x.agentKinds)])],
    ...(({ kinds, all }) => ({ startableKinds: kinds, allKinds: all }))(await startableKinds()),
    herdr: { running: true, version: snapshot.version, protocol: snapshot.protocol },
    bullpen: { version: VERSION, terminal: await terminalAvailable(), session: sessionSummary(await readSnapshot(SNAPSHOT_FILE()), { running: true, openWorkspaces: workspaces.filter((w) => !w.source).length }) },
    restore: { running: restoreJob.running, startedAt: restoreJob.startedAt, finishedAt: restoreJob.finishedAt, steps: restoreJob.steps, error: restoreJob.error },
    focused: { workspace: snapshot.focused_workspace_id, tab: snapshot.focused_tab_id, pane: snapshot.focused_pane_id },
    workspaces,
  };
}

// ---------------------------------------------------------------- SSE + HTTP

const clients = new Set();
let lastPayload = '';
let lastSentAt = 0;
let latestState = null;
let polling = false;

function broadcast(payload) {
  for (const res of clients) {
    res.write(`data: ${payload}\n\n`);
  }
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const state = await buildState();
    latestState = state;
    if (state.herdr.running) await saveSnapshot(SNAPSHOT_FILE(), snapshotFromWorkspaces(state.workspaces, { herdr: state.herdr.version })).catch((err) => console.error('[bullpen] snapshot:', err.message));
    const { ts, ...rest } = state;
    const payload = JSON.stringify(rest);
    const now = Date.now();
    if (payload !== lastPayload || now - lastSentAt > 10000) {
      lastPayload = payload;
      lastSentAt = now;
      broadcast(JSON.stringify(state));
    }
  } catch (err) {
    console.error('[bullpen] poll failed:', err.message);
  } finally {
    polling = false;
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

async function serveStatic(reqPath, res) {
  const rel = reqPath === '/' ? '/index.html' : reqPath === '/status' ? '/status.html' : reqPath;   // typed on a phone, the extension is just noise
  const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(rel)));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  try {
    const data = await fs.readFile(file);
    const cache = rel.startsWith('/vendor/') ? 'public, max-age=86400' : 'no-cache'; // vendored libs are versioned by path
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(obj));
}

const PANE_ID = /^w[0-9a-z]+:p[0-9a-z]+$/i;

function findTabForPane(paneId) {
  for (const w of (latestState && latestState.workspaces) || []) for (const t of w.tabs) for (const p of t.panes) if (p.id === paneId) return t.id;
  return null;
}

// --------------------------------------------------------- session snapshots
// A reboot kills Herdr's processes, so Bullpen keeps what it takes to bring the session back: the
// layout (workspaces, tabs, panes with their folders) and each agent's kind, name and session id.
// Saved every poll when something changed, restored on request by replaying Herdr commands and
// starting each agent with its resume flag.
const SNAPSHOT_FILE = () => path.join(CONFIG.dataDir, 'session.json');
const SOURCE_SNAPSHOT_FILE = (name) => path.join(CONFIG.dataDir, 'sources', `${name}.json`);
function snapshotFromWorkspaces(workspaces, extra = {}) {
  return {
    savedAt: new Date().toISOString(), host: os.hostname(), ...extra,
    workspaces: workspaces.filter((w) => !w.source).map((w) => ({
      label: w.label,
      cwd: (w.tabs[0] && w.tabs[0].panes[0] && w.tabs[0].panes[0].cwd) || null,
      tabs: w.tabs.map((t) => ({ label: t.label, panes: t.panes.map((p) => ({ cwd: p.cwd, agent: p.agent || null, name: p.name || null, sessionId: p.sessionId || null })) })),
    })),
  };
}
const snapshotAgents = (snap) => snap.workspaces.reduce((n, w) => n + w.tabs.reduce((m, t) => m + t.panes.filter((p) => p.agent).length, 0), 0);
const stable = (snap) => JSON.stringify({ ...snap, savedAt: null });
const lastSaved = new Map(); // file -> stable json
async function saveSnapshot(file, snap) {
  if (!snap.workspaces.length) return;            // never overwrite a good snapshot with an empty session
  const key = stable(snap); if (lastSaved.get(file) === key) return;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(snap, null, 2), { mode: 0o600 }); await fs.rename(tmp, file);
  lastSaved.set(file, key);
}
async function readSnapshot(file) { try { const j = JSON.parse(await fs.readFile(file, 'utf8')); return j && Array.isArray(j.workspaces) ? j : null; } catch { return null; } }
function sessionSummary(snap, { running, openWorkspaces }) {
  if (!snap) return null;
  return { savedAt: snap.savedAt, host: snap.host || null, workspaces: snap.workspaces.length, agents: snapshotAgents(snap), restorable: !!running && openWorkspaces === 0 && snap.workspaces.length > 0 && !restoreJob.running };
}

// agents that can pick their conversation back up, and how to ask them
const RESUME_ARGS = { claude: (id) => ['--resume', id], codex: (id) => ['resume', id] };
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
let restoreJob = { running: false, startedAt: null, finishedAt: null, steps: [], error: null, source: null };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function restoreSession(snap, run = (args, opts) => herdr(args, opts), { settleMs = 1500 } = {}) {
  if (restoreJob.running) throw new Error('a restore is already running');
  restoreJob = { running: true, startedAt: new Date().toISOString(), finishedAt: null, steps: [], error: null, snapshotSavedAt: snap.savedAt };
  const step = (text, ok = true) => { restoreJob.steps.push({ text, ok, at: new Date().toISOString() }); console.log(`[bullpen] restore: ${ok ? '' : 'FAILED '}${text}`); };
  const usedNames = new Set(); let counter = 0;
  const nameFor = (p) => { let n = p.name && AGENT_NAME.test(p.name) ? p.name : `${p.agent}-${++counter}`; while (usedNames.has(n)) n = `${p.agent}-${++counter}`; usedNames.add(n); return n; };
  try {
    const agentPanes = [];
    for (const w of snap.workspaces) {
      const cwd = w.cwd || HOME;
      let created;
      try { created = await run(['workspace', 'create', '--cwd', cwd, '--label', w.label || path.basename(cwd), '--no-focus'], { timeout: 20000 }); }
      catch (err) { step(`workspace ${w.label}: ${err.message}`, false); continue; }
      const wsId = created.workspace && created.workspace.workspace_id; let firstRoot = created.root_pane && created.root_pane.pane_id;
      step(`workspace ${w.label} → ${wsId}`);
      for (let ti = 0; ti < w.tabs.length; ti++) {
        const t = w.tabs[ti]; let prev;
        if (ti === 0) prev = firstRoot;
        else {
          try { const r = await run(['tab', 'create', '--workspace', wsId, '--cwd', (t.panes[0] && t.panes[0].cwd) || cwd, '--label', t.label || String(ti + 1), '--no-focus'], { timeout: 20000 }); prev = r.root_pane && r.root_pane.pane_id; step(`tab ${t.label || ti + 1} → ${prev}`); }
          catch (err) { step(`tab ${t.label || ti + 1}: ${err.message}`, false); continue; }
        }
        const ids = [prev];
        for (let pi = 1; pi < t.panes.length; pi++) {
          try { const r = await run(['pane', 'split', '--pane', prev, '--direction', 'right', '--cwd', t.panes[pi].cwd || cwd, '--no-focus'], { timeout: 20000 }); prev = r.pane && r.pane.pane_id; ids.push(prev); }
          catch (err) { step(`split in ${t.label || ti + 1}: ${err.message}`, false); ids.push(null); }
        }
        t.panes.forEach((p, i) => { if (p.agent && ids[i]) agentPanes.push({ ...p, paneId: ids[i], ws: w.label }); });
      }
    }
    if (agentPanes.length) await sleepMs(settleMs); // fresh shells need a moment to reach their prompt
    for (const p of agentPanes) {
      const name = nameFor(p);
      const resume = p.sessionId && RESUME_ARGS[p.agent] ? RESUME_ARGS[p.agent](p.sessionId) : null;
      const args = ['agent', 'start', name, '--kind', p.agent, '--pane', p.paneId, '--timeout', '90000', ...(resume ? ['--', ...resume] : [])];
      try { await run(args, { timeout: 120000 }); step(`${p.agent} "${name}" in ${p.paneId}${resume ? ' (conversation resumed)' : ' (fresh; this kind cannot resume)'}`); }
      catch (err) { const msg = String(err.message || err); if (/agent_not_ready/.test(msg)) step(`${p.agent} "${name}" started in ${p.paneId}, still warming up`); else step(`${p.agent} "${name}" in ${p.paneId}: ${msg}`, false); }
    }
    step(`done: ${snap.workspaces.length} workspace${snap.workspaces.length === 1 ? '' : 's'}, ${agentPanes.length} agent${agentPanes.length === 1 ? '' : 's'}`);
  } catch (err) { restoreJob.error = String(err.message || err); step(restoreJob.error, false); }
  finally { restoreJob.running = false; restoreJob.finishedAt = new Date().toISOString(); setTimeout(poll, 300); }
  return restoreJob;
}

// ------------------------------------------------------------------ sources
// A source is another Bullpen reached at a localhost port (the far end of a reverse SSH tunnel to its
// link socket). Its state is merged into ours with ids prefixed "name:", and requests about its panes
// are forwarded to it with the link secret.
function sourceRequest(src, { method = 'GET', pathname, headers = {}, body = null, bodyStream = null, timeout = 4000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(src.url);
    const req = http.request({ host: u.hostname, port: u.port, method, path: pathname, headers: { host: 'link', 'x-bullpen-link': src.secret, ...headers }, timeout }, resolve);
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject);
    if (bodyStream) { bodyStream.on('error', (e) => req.destroy(e)); bodyStream.pipe(req); }   // uploads: piped, never buffered
    else { if (body) req.write(body); req.end(); }
  });
}
async function fetchSourceState(src) {
  try {
    const res = await sourceRequest(src, { pathname: '/api/state' });
    let d = ''; for await (const c of res) d += c;
    if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}${res.statusCode === 403 ? ' (link secret rejected)' : ''}`);
    const st = JSON.parse(d);
    src.last = { ok: true, at: Date.now(), state: st, error: null };
  } catch (err) {
    src.last = { ok: false, at: Date.now(), state: null, error: err.code === 'ECONNREFUSED' ? 'not connected (is `bullpen link` running there?)' : String(err.message || err) };
  }
  return src.last;
}
function prefixWorkspace(name, w) {
  const p = (id) => (id ? `${name}:${id}` : id);
  return { ...w, id: p(w.id), source: name, active_tab_id: p(w.active_tab_id), tabs: (w.tabs || []).map((t) => ({ ...t, id: p(t.id), panes: (t.panes || []).map((q) => ({ ...q, id: p(q.id), source: name })) })) };
}
async function sourceSummary(src, last) {
  const st = last.ok ? last.state : null;
  if (st && st.workspaces && st.workspaces.length) await saveSnapshot(SOURCE_SNAPSHOT_FILE(src.name), snapshotFromWorkspaces(st.workspaces, { host: src.name })).catch(() => {});
  const stored = await readSnapshot(SOURCE_SNAPSHOT_FILE(src.name));
  const session = stored ? { savedAt: stored.savedAt, host: stored.host || src.name, workspaces: stored.workspaces.length, agents: snapshotAgents(stored), restorable: !!(st && st.herdr && st.herdr.running) && (st.workspaces || []).length === 0 && stored.workspaces.length > 0 && !(st.restore && st.restore.running) } : null;
  return { name: src.name, ok: last.ok, error: last.error, herdr: st ? st.herdr : null, startableKinds: st ? st.startableKinds || [] : [], agentKinds: st ? st.agentKinds || [] : [], terminal: !!(st && st.bullpen && st.bullpen.terminal), version: st && st.bullpen ? st.bullpen.version : null, session, restore: st ? st.restore || null : null };
}
async function mergeSources(workspaces) {
  const results = await Promise.all(CONFIG.sources.map(async (src) => {
    const last = await fetchSourceState(src);
    return { src, last, summary: await sourceSummary(src, last) };
  }));
  // by name, never by which machine answered first: the banks are laid out in this order, so a
  // race between two sources would move every desk in the office once a second
  results.sort((a, b) => a.src.name.localeCompare(b.src.name));
  for (const { src, last } of results) {
    if (last.ok) for (const w of last.state.workspaces || []) workspaces.push(prefixWorkspace(src.name, w));
  }
  return results.map((r) => r.summary);
}
async function proxyToSource(src, req, res, url) {
  // rewrite ids back to the source's own ids and forward the request as-is
  const q = new URLSearchParams(url.searchParams);
  q.delete('source');
  for (const key of ['pane', 'workspace']) { const v = q.get(key); if (v && v.startsWith(`${src.name}:`)) q.set(key, v.slice(src.name.length + 1)); }
  const streamBody = url.pathname === '/api/upload';   // a file: pipe it through; readBody is text and capped
  let body = req.method === 'GET' || req.method === 'HEAD' || streamBody ? null : await readBody(req).catch(() => '');
  if (url.pathname === '/api/restore' && req.method === 'POST' && !body) { const stored = await readSnapshot(SOURCE_SNAPSHOT_FILE(src.name)); if (stored) body = JSON.stringify({ snapshot: stored }); }
  try {
    const up = await sourceRequest(src, { method: req.method, pathname: `${url.pathname}${q.toString() ? `?${q}` : ''}`, headers: { 'content-type': req.headers['content-type'] || 'application/json', ...(streamBody && req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}) }, body, bodyStream: streamBody ? req : null, timeout: 130000 });
    res.writeHead(up.statusCode, { 'Content-Type': up.headers['content-type'] || 'application/json', 'Cache-Control': 'no-cache' });
    up.pipe(res);
    up.on('end', () => setTimeout(poll, 250));
  } catch (err) { sendJson(res, 502, { error: `${src.name}: ${err.code === 'ECONNREFUSED' ? 'not connected' : err.message}` }); }
}
function spliceUpgradeToSource(src, req, socket, head) {
  const u = new URL(src.url);
  const lines = ['GET /api/terminal HTTP/1.1', 'host: link', `x-bullpen-link: ${src.secret}`, 'connection: Upgrade', 'upgrade: websocket', `sec-websocket-key: ${req.headers['sec-websocket-key']}`, `sec-websocket-version: ${req.headers['sec-websocket-version'] || '13'}`];
  if (req.headers['sec-websocket-protocol']) lines.push(`sec-websocket-protocol: ${req.headers['sec-websocket-protocol']}`);
  const up = net.connect(Number(u.port), u.hostname, () => { up.write(lines.join('\r\n') + '\r\n\r\n'); if (head && head.length) up.write(head); socket.pipe(up); up.pipe(socket); });
  up.on('error', () => refuseSocket(socket, 502, 'Bad Gateway'));
  socket.on('error', () => up.destroy()); socket.on('close', () => up.destroy()); up.on('close', () => socket.destroy());
  socket.setNoDelay(true); up.setNoDelay(true);
}
const PROXIED_PATHS = new Set(['/api/restore', '/api/focus', '/api/rename', '/api/workspace/rename', '/api/agent/new', '/api/workspace/new', '/api/prompt', '/api/dirs', '/api/agent/close', '/api/workspace/close', '/api/pick-folder', '/api/herdr/start', '/api/read', '/api/explain', '/api/upload']);

// ------------------------------------------------------------- web terminal
// The Herdr terminal UI, in the page. Bullpen runs as the same user as Herdr, so it can start the `herdr`
// client in a pseudo-terminal (pty-bridge.py, standard library only) and relay bytes over a WebSocket.
// Binary frames carry terminal data both ways; text frames are JSON control messages
// ({type:'resize',cols,rows} from the page, {type:'exit',code} / {type:'error',message} from here).
const PTY_BRIDGE = path.join(__dirname, 'pty-bridge.py');
let pythonPath = null;
async function findPython() {
  if (pythonPath) return pythonPath;
  pythonPath = await findInDirs('python3', pathDirs()) || await findInDirs('python', pathDirs());
  return pythonPath;
}
export async function terminalAvailable() { return !IS_WIN && !!(await findPython()); }
const terminals = new Set();
for (const sig of ['exit']) process.on(sig, () => { for (const t of terminals) { try { t.child.kill('SIGKILL'); } catch { /* ignore */ } } });
async function openTerminal(req, socket, head) {
  const ws = acceptWebSocket(req, socket, head); if (!ws) return;
  const py = await findPython();
  if (!py) { ws.sendText(JSON.stringify({ type: 'error', message: 'python3 is needed on the server for the web terminal' })); return ws.close(1011, 'no python'); }
  const cmd = CONFIG.terminalCommand ? ['sh', '-c', CONFIG.terminalCommand] : [await herdrBinPath()];
  if (!cmd[0]) { ws.sendText(JSON.stringify({ type: 'error', message: herdrMissingMessage() })); return ws.close(1011, 'no herdr'); }
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: process.env.LANG || 'C.UTF-8' };
  const child = spawn(py, [PTY_BRIDGE, ...cmd], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const session = { ws, child, viewer: req.viewer || 'local', startedAt: Date.now(), lastInput: Date.now() };
  terminals.add(session);
  logAction(req, `terminal opened (${cmd.join(' ')})`);
  const send = (kind, payload) => { const h = Buffer.alloc(5); h[0] = kind; h.writeUInt32BE(payload.length, 1); if (child.stdin.writable) child.stdin.write(Buffer.concat([h, payload])); };
  child.stdout.on('data', (d) => ws.send(d));
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 4000) stderr = stderr.slice(-4000); });
  ws.on('message', (data, isBinary) => {
    if (isBinary) { session.lastInput = Date.now(); send(0, data); return; }
    try { const m = JSON.parse(data.toString('utf8')); if (m.type === 'resize' && m.cols > 0 && m.rows > 0) send(1, Buffer.from(JSON.stringify({ cols: Math.min(500, m.cols | 0), rows: Math.min(200, m.rows | 0) }))); } catch { /* ignore */ }
  });
  const idle = setInterval(() => { if (Date.now() - session.lastInput > CONFIG.terminalIdleMs) { ws.sendText(JSON.stringify({ type: 'exit', code: 0, reason: 'idle' })); ws.close(1000, 'idle'); } }, 30000); idle.unref();
  const finish = (code) => { clearInterval(idle); terminals.delete(session); if (!ws.closed) { ws.sendText(JSON.stringify({ type: 'exit', code, message: stderr.trim().split('\n').pop() || '' })); ws.close(1000, 'exit'); } };
  child.on('exit', (code, sig) => finish(code ?? (sig ? 128 : 1)));
  child.on('error', (err) => { ws.sendText(JSON.stringify({ type: 'error', message: err.message })); finish(1); });
  const reap = () => { if (child.exitCode !== null) return; try { child.stdin.end(); } catch { /* gone */ } setTimeout(() => { if (child.exitCode === null) child.kill('SIGTERM'); }, 1500).unref(); setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 4000).unref(); };
  session.reap = reap;
  ws.on('close', () => { clearInterval(idle); terminals.delete(session); reap(); });
  ws.on('error', () => { /* socket errors end in close */ });
}

// ------------------------------------------------------------ request guard
// The POST endpoints drive the user's Herdr session (start agents, send prompts, close workspaces).
// A web page in the same browser could otherwise fire such requests at 127.0.0.1 (CSRF), and a DNS
// rebinding attack could point a public hostname at the loopback address. So: the Host header must
// name this server, and a POST must come from our own origin (or from a non-browser client, which
// sends neither Origin nor Sec-Fetch-Site). Requests on the link socket are the exception: no browser
// is on the other end, and they must carry the link secret instead.
let boundHost = HOST, boundPort = PORT;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0', '[::]', '::']);
function allowedHost(hostHeader) {
  if (!hostHeader) return false;
  const m = hostHeader.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/); if (!m) return false;
  const name = m[1].toLowerCase(), port = m[2] ? Number(m[2]) : 80;
  if (port !== boundPort) return false;
  if (LOOPBACK.has(boundHost)) return LOOPBACK.has(name) && name !== '0.0.0.0' && name !== '[::]' && name !== '::';
  return name === boundHost.toLowerCase() || LOOPBACK.has(name) || /^(\[?[0-9a-f:.]+\]?)$/i.test(name); // bound to a LAN address on purpose
}
function refuseSocket(socket, status, text) { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); }
function linkSecretMatches(given) {
  if (!given || !CONFIG.linkSecret) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(CONFIG.linkSecret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function guard(req, res) {
  if (req.isLink) { // arrived on the link socket: only the link secret counts
    if (!linkSecretMatches(req.headers['x-bullpen-link'])) { sendJson(res, 403, { error: 'link secret missing or wrong' }); return false; }
    req.viewer = 'link'; return true;
  }
  if (!allowedHost(req.headers.host)) { sendJson(res, 421, { error: 'unexpected Host header' }); return false; }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
    if (origin && origin.toLowerCase() !== `http://${req.headers.host.toLowerCase()}`) { sendJson(res, 403, { error: 'cross-origin request refused' }); return false; }
    if (site && site !== 'same-origin' && site !== 'none') { sendJson(res, 403, { error: 'cross-site request refused' }); return false; }
  }
  return true;
}
function logAction(req, what) { console.log(`[bullpen] ${req.viewer || 'local'}: ${what}`); }

// ---- uploads: files dropped on the web terminal. Streamed straight to disk -- never held in memory and
// never through readBody, which is text-only and capped for JSON -- under a size cap enforced as the
// bytes arrive, then moved into place under a name that cannot leave the upload folder or replace a
// file already there. fs.link fails on an existing name, so two uploads of the same file at the same
// moment still end up as two files instead of one silently overwriting the other.
function uploadName(raw) {
  let n = String(raw || '').split(/[\\/]/).pop();                     // a basename, whatever the browser sent
  n = n.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (Buffer.byteLength(n) > 120) { const ext = path.extname(n).slice(0, 16); let stem = n.slice(0, n.length - ext.length); while (stem && Buffer.byteLength(stem + ext) > 120) stem = stem.slice(0, -1); n = stem + ext; }
  return n;
}
async function receiveUpload(req, dir, rawName, maxBytes) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const name = uploadName(rawName);
  if (!name) throw fail(400, 'a file name is required');
  const tooBig = () => fail(413, `too large: the limit is ${Math.round(maxBytes / 1048576)} MB`);
  if (Number(req.headers['content-length']) > maxBytes) throw tooBig();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${crypto.randomBytes(6).toString('hex')}.part`);
  let size = 0;
  try {
    await new Promise((resolve, reject) => {
      const out = createWriteStream(tmp, { mode: 0o600, flags: 'wx' });
      req.on('data', (c) => { size += c.length; if (size > maxBytes) { req.unpipe(out); out.destroy(); reject(tooBig()); } });
      req.on('close', () => { if (!req.complete) { out.destroy(); reject(fail(400, 'upload aborted')); } });
      out.on('error', reject); out.on('finish', resolve);
      req.pipe(out);
    });
    const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
    for (let i = 0; i < 1000; i++) {
      const final = path.join(dir, i ? `${stem} (${i})${ext}` : name);
      try { await fs.link(tmp, final); return { path: final, name: path.basename(final), size }; }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    throw fail(409, 'too many files with that name');
  } finally { await fs.rm(tmp, { force: true }); }
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleRequest(req, res) {
  if (!guard(req, res)) return;
  const url = new URL(req.url, `http://${req.headers.host || 'link'}`);
  try {
    if (PROXIED_PATHS.has(url.pathname) && CONFIG.sources.length && !req.isLink) {
      const hit = sourceFor(url);
      if (hit) { if (!hit.src) return sendJson(res, 400, { error: 'unknown source' }); return proxyToSource(hit.src, req, res, url); }
    }
    if (url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': connected\n\n');
      clients.add(res);
      if (latestState) res.write(`data: ${JSON.stringify(latestState)}\n\n`);
      const keepalive = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(keepalive); clients.delete(res); });
      return;
    }
    if (url.pathname === '/api/restore' && req.method === 'GET') {
      return sendJson(res, 200, { ...restoreJob, snapshot: sessionSummary(await readSnapshot(SNAPSHOT_FILE()), { running: !!(latestState && latestState.herdr.running), openWorkspaces: latestState ? latestState.workspaces.filter((w) => !w.source).length : 0 }) });
    }
    if (url.pathname === '/api/restore' && req.method === 'POST') {
      let body = {}; try { body = JSON.parse((await readBody(req)) || '{}'); } catch { /* no body */ }
      const snap = body.snapshot && Array.isArray(body.snapshot.workspaces) ? body.snapshot : await readSnapshot(SNAPSHOT_FILE());
      if (!snap || !snap.workspaces.length) return sendJson(res, 400, { error: 'no saved session to restore' });
      if (restoreJob.running) return sendJson(res, 409, { error: 'a restore is already running' });
      if (!CONFIG.herdrRunner && !(await herdrAlive())) return sendJson(res, 400, { error: 'Herdr is not running; start it first' });
      logAction(req, `restore session saved ${snap.savedAt} (${snap.workspaces.length} workspaces, ${snapshotAgents(snap)} agents)`);
      restoreSession(snap, CONFIG.herdrRunner || undefined, CONFIG.herdrRunner ? { settleMs: 0 } : {}); // runs in the background; GET /api/restore and the state stream report progress
      return sendJson(res, 202, { ok: true, started: true, workspaces: snap.workspaces.length, agents: snapshotAgents(snap) });
    }
    if (url.pathname === '/api/version') {
      return sendJson(res, 200, { name: 'bullpen', version: VERSION, platform: process.platform, herdr: await herdrBinPath(), terminal: await terminalAvailable() });
    }
    if (url.pathname === '/api/state') {
      return sendJson(res, 200, latestState || (await buildState()));
    }
    if (url.pathname === '/api/focus' && req.method === 'POST') {
      const pane = url.searchParams.get('pane') || '';
      if (!PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      // Agent panes accept `agent focus <pane>`; plain shell panes fall back to focusing their tab.
      let result;
      try { result = await herdr(['agent', 'focus', pane]); }
      catch {
        const tabId = findTabForPane(pane);
        if (!tabId) throw new Error(`no tab found for ${pane}`);
        result = await herdr(['tab', 'focus', tabId]);
      }
      setTimeout(poll, 150);
      return sendJson(res, 200, { ok: true, result });
    }
    if (url.pathname === '/api/rename' && req.method === 'POST') {
      const pane = url.searchParams.get('pane') || '';
      if (!PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      const name = (url.searchParams.get('name') || '').trim();
      if (name && !/^[a-z][a-z0-9_-]{0,31}$/.test(name)) return sendJson(res, 400, { error: 'name must match [a-z][a-z0-9_-]{0,31}' });
      try {
        const result = await herdr(name ? ['agent', 'rename', pane, name] : ['agent', 'rename', pane, '--clear']);
        setTimeout(poll, 150);
        return sendJson(res, 200, { ok: true, result });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/workspace/rename' && req.method === 'POST') {
      const wsId = url.searchParams.get('workspace') || '';
      const label = (url.searchParams.get('label') || '').trim();
      if (!/^w[0-9a-z]+$/i.test(wsId)) return sendJson(res, 400, { error: 'bad workspace id' });
      if (!label) return sendJson(res, 400, { error: 'label is required' });
      if (label.length > 40) return sendJson(res, 400, { error: 'label must be 40 characters or fewer' });
      try {
        logAction(req, `rename workspace ${wsId} -> ${label}`);
        const result = await herdr(['workspace', 'rename', wsId, label]);
        setTimeout(poll, 150);
        return sendJson(res, 200, { ok: true, result });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/agent/new' && req.method === 'POST') {
      const wsId = url.searchParams.get('workspace') || '';
      const kind = url.searchParams.get('kind') || '';
      const placement = url.searchParams.get('placement') === 'split' ? 'split' : 'tab';
      const intoPane = url.searchParams.get('pane') || '';   // start in a shell pane that already exists
      let name = (url.searchParams.get('name') || '').trim();
      if (intoPane && !PANE_ID.test(intoPane)) return sendJson(res, 400, { error: 'bad pane id' });
      if (!intoPane && !/^w[0-9a-z]+$/i.test(wsId)) return sendJson(res, 400, { error: 'bad workspace id' });
      const { kinds, all } = await startableKinds();
      if (all.length && !all.includes(kind)) return sendJson(res, 400, { error: `unknown agent kind "${kind}"` });
      if (kinds.length && !kinds.includes(kind)) return sendJson(res, 400, { error: `${kind} is not installed on this machine` });
      if (name && !/^[a-z][a-z0-9_-]{0,31}$/.test(name)) return sendJson(res, 400, { error: 'name must match [a-z][a-z0-9_-]{0,31}' });
      const state = latestState || (await buildState());
      const ws = state.workspaces.find((w) => (intoPane ? w.tabs.some((t) => t.panes.some((q) => q.id === intoPane)) : w.id === wsId));
      if (!ws) return sendJson(res, 400, { error: intoPane ? 'pane not found' : 'workspace not found' });
      const panes = ws.tabs.flatMap((t) => t.panes);
      if (intoPane) {
        const target = panes.find((q) => q.id === intoPane);
        if (target.agent) return sendJson(res, 400, { error: `${target.agent} is already running in that pane` });
      }
      const cwd = (panes[0] && panes[0].cwd) || os.homedir();
      if (!name) {
        const taken = new Set(panes.map((p) => p.name).filter(Boolean));
        let i = 1; while (taken.has(`${kind}-${i}`)) i++; name = `${kind}-${i}`;
      }
      try {
        let paneId = intoPane;
        if (intoPane) { /* use the shell that is already there */ }
        else if (placement === 'split') {
          const target = panes[panes.length - 1];
          if (!target) return sendJson(res, 400, { error: 'no pane to split' });
          const r = await herdr(['pane', 'split', '--pane', target.id, '--direction', 'right', '--cwd', cwd, '--no-focus']);
          paneId = r.pane && r.pane.pane_id;
        } else {
          const r = await herdr(['tab', 'create', '--workspace', wsId, '--cwd', cwd, '--label', name, '--no-focus']);
          paneId = r.root_pane && r.root_pane.pane_id;
        }
        if (!paneId) return sendJson(res, 500, { error: 'could not create a pane' });
        try {
          logAction(req, `start ${kind} "${name}" in ${paneId}`);
          await herdr(['agent', 'start', name, '--kind', kind, '--pane', paneId, '--timeout', '90000'], { timeout: 120000 });
        } catch (err) {
          const msg = String(err.message || err);
          setTimeout(poll, 200);
          if (/agent_not_ready/.test(msg)) return sendJson(res, 200, { ok: true, warning: 'agent started but is not ready yet', pane: paneId, name });
          return sendJson(res, 400, { error: `${kind} did not start in ${paneId}: ${msg}`, pane: paneId });
        }
        setTimeout(poll, 200);
        return sendJson(res, 200, { ok: true, pane: paneId, name });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/workspace/new' && req.method === 'POST') {
      let cwd = (url.searchParams.get('cwd') || '').trim();
      const label = (url.searchParams.get('label') || '').trim();
      if (!cwd) return sendJson(res, 400, { error: 'folder is required' });
      if (cwd.startsWith('~')) cwd = path.join(os.homedir(), cwd.slice(1));
      cwd = path.resolve(cwd);
      try { if (!(await fs.stat(cwd)).isDirectory()) throw new Error('not a directory'); }
      catch { return sendJson(res, 400, { error: `no such folder: ${cwd}` }); }
      try {
        logAction(req, `create workspace ${cwd}`);
        const args = ['workspace', 'create', '--cwd', cwd, '--no-focus'];
        if (label) args.push('--label', label);
        const r = await herdr(args, { timeout: 15000 });
        setTimeout(poll, 200);
        return sendJson(res, 200, { ok: true, result: r });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/prompt' && req.method === 'POST') {
      const pane = url.searchParams.get('pane') || '';
      const text = url.searchParams.get('text') || '';
      if (!PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      if (!text.trim()) return sendJson(res, 400, { error: 'prompt is empty' });
      try {
        logAction(req, `prompt -> ${pane}: ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
        const r = await herdr(['agent', 'prompt', pane, text], { timeout: 20000 });
        setTimeout(poll, 300);
        return sendJson(res, 200, { ok: true, result: r });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      try {
        const r = await receiveUpload(req, CONFIG.uploadDir, url.searchParams.get('name'), CONFIG.uploadMaxBytes);
        logAction(req, `uploaded ${r.name} (${r.size} bytes) to ${CONFIG.uploadDir}`);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (err) {
        res.on('finish', () => { if (!req.complete) req.destroy(); });   // stop reading a body that was refused
        return sendJson(res, err.status || 500, { error: err.message });
      }
    }
    if (url.pathname === '/api/dirs') {
      let dir = (url.searchParams.get('path') || '~').trim();
      if (dir.startsWith('~')) dir = path.join(os.homedir(), dir.slice(1));
      try {
        const entries = await fs.readdir(path.resolve(dir), { withFileTypes: true });
        const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(path.resolve(dir), e.name)).sort().slice(0, 200);
        return sendJson(res, 200, { path: path.resolve(dir), dirs });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/agent/close' && req.method === 'POST') {
      const pane = url.searchParams.get('pane') || '';
      const scope = url.searchParams.get('scope') === 'tab' ? 'tab' : 'pane';
      if (url.searchParams.get('confirm') !== 'yes') return sendJson(res, 400, { error: 'confirmation required' });
      if (!PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      const state = latestState || (await buildState());
      let tabId = null, siblings = 0;
      for (const w of state.workspaces) for (const t of w.tabs) for (const q of t.panes) if (q.id === pane) { tabId = t.id; siblings = t.panes.length; }
      if (!tabId) return sendJson(res, 400, { error: 'pane not found' });
      try {
        // closing the last pane of a tab leaves an empty tab behind, so close the tab instead
        const useTab = scope === 'tab' || siblings <= 1;
        logAction(req, `close ${useTab ? `tab ${tabId}` : `pane ${pane}`}`);
        const r = await herdr(useTab ? ['tab', 'close', tabId] : ['pane', 'close', pane], { timeout: 15000 });
        setTimeout(poll, 250);
        return sendJson(res, 200, { ok: true, closed: useTab ? tabId : pane, result: r });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/workspace/close' && req.method === 'POST') {
      const wsId = url.searchParams.get('workspace') || '';
      if (url.searchParams.get('confirm') !== 'yes') return sendJson(res, 400, { error: 'confirmation required' });
      if (!/^w[0-9a-z]+$/i.test(wsId)) return sendJson(res, 400, { error: 'bad workspace id' });
      const state = latestState || (await buildState());
      if (!state.workspaces.some((w) => w.id === wsId)) return sendJson(res, 400, { error: 'workspace not found' });
      try {
        logAction(req, `close workspace ${wsId}`);
        const r = await herdr(['workspace', 'close', wsId], { timeout: 15000 });
        setTimeout(poll, 250);
        return sendJson(res, 200, { ok: true, closed: wsId, result: r });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/pick-folder' && req.method === 'POST') {
      if (pickerOpen) return sendJson(res, 409, { error: 'a folder dialog is already open' });
      pickerOpen = true;
      try { const dir = await pickFolder(); return sendJson(res, 200, dir ? { ok: true, path: dir } : { ok: true, cancelled: true }); }
      catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
      finally { pickerOpen = false; }
    }
    if (url.pathname === '/api/herdr/start' && req.method === 'POST') {
      try { logAction(req, 'start herdr server'); const r = await startHerdrServer(); setTimeout(poll, 100); return sendJson(res, 200, { ok: true, ...r }); }
      catch (err) { return sendJson(res, 500, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/open-terminal' && req.method === 'POST') {
      const pane = url.searchParams.get('pane') || '';
      const dry = url.searchParams.get('dry') === '1';
      if (pane && !PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      try {
        if (pane && !dry) { // put Herdr on that pane before raising the window
          try { await herdr(['agent', 'focus', pane]); }
          catch { const tabId = findTabForPane(pane); if (tabId) await herdr(['tab', 'focus', tabId]); }
        }
        const clientPid = await findHerdrClient();
        const app = clientPid ? await hostAppOf(clientPid) : null;
        if (dry) return sendJson(res, 200, { ok: true, dry: true, clientPid, app, wouldLaunch: !clientPid });
        if (app) {
          await run('open', ['-a', app], { timeout: 8000 });
          return sendJson(res, 200, { ok: true, action: 'raised', app, pid: clientPid });
        }
        if (clientPid) return sendJson(res, 200, { ok: true, action: 'focused', note: 'Herdr is attached in a terminal this app cannot raise' });
        const launched = await launchHerdrTerminal();
        return sendJson(res, 200, { ok: true, action: 'launched', app: launched });
      } catch (err) { return sendJson(res, 400, { error: String(err.message || err) }); }
    }
    if (url.pathname === '/api/read') {
      const pane = url.searchParams.get('pane') || '';
      if (!PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      const lines = String(Math.min(200, Math.max(5, Number(url.searchParams.get('lines') || 40))));
      const text = await herdr(['pane', 'read', pane, '--lines', lines, '--format', 'text'], { json: false });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(text);
    }
    if (url.pathname === '/api/explain') {
      const pane = url.searchParams.get('pane') || '';
      if (!PANE_ID.test(pane)) return sendJson(res, 400, { error: 'bad pane id' });
      const text = await herdr(['agent', 'explain', pane], { json: false });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(text);
    }
    return serveStatic(url.pathname, res);
  } catch (err) {
    return sendJson(res, 500, { error: String(err.message || err) });
  }
}
function handleUpgrade(req, socket, head) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/api/terminal' || !isWebSocketUpgrade(req)) return refuseSocket(socket, 404, 'Not Found');
  // same walls as HTTP requests, answered on the raw socket
  const fake = { writeHead: (st) => { fake.status = st; }, end: () => {}, status: 200 };
  if (!guard(req, fake)) return refuseSocket(socket, fake.status || 403, fake.status === 421 ? 'Misdirected Request' : 'Forbidden');
  if (!req.isLink) {
    // A WebSocket handshake is a GET, so the POST origin check in guard() does not cover it, and any page
    // open in the browser may attempt one. Browsers always send Origin on these: it must be this page.
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!origin || origin !== `http://${String(req.headers.host).toLowerCase()}`) return refuseSocket(socket, 403, 'Forbidden');
    const srcName = url.searchParams.get('source');
    if (srcName) {
      const src = sourceByName(srcName); if (!src) return refuseSocket(socket, 404, 'Not Found');
      logAction(req, `terminal opened on source ${src.name}`); return spliceUpgradeToSource(src, req, socket, head);
    }
  }
  openTerminal(req, socket, head).catch((err) => { console.error('[bullpen] terminal:', err.message); try { socket.destroy(); } catch { /* ignore */ } });
}
const server = http.createServer(handleRequest);
server.on('upgrade', handleUpgrade);
let linkServer = null;

export function startServer({ port = PORT, host = HOST, pollMs = POLL_MS, quiet = false, uploadDir, uploadMaxBytes, dataDir, terminalCommand, terminalIdleMs, linkSocket, linkSecret, sources, herdrRunner } = {}) {
  if (herdrRunner !== undefined) CONFIG.herdrRunner = herdrRunner;
  if (linkSocket !== undefined) CONFIG.linkSocket = linkSocket;
  if (linkSecret !== undefined) CONFIG.linkSecret = linkSecret;
  if (sources !== undefined) CONFIG.sources = typeof sources === 'string' ? parseSources(sources) : sources;
  if (terminalCommand !== undefined) CONFIG.terminalCommand = terminalCommand;
  if (terminalIdleMs !== undefined) CONFIG.terminalIdleMs = terminalIdleMs;
  if (dataDir !== undefined) CONFIG.dataDir = dataDir;
  if (uploadDir !== undefined) CONFIG.uploadDir = uploadDir;
  if (uploadMaxBytes !== undefined) CONFIG.uploadMaxBytes = uploadMaxBytes;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, async () => {
      boundHost = host; boundPort = server.address().port;
      const url = `http://${host.includes(':') ? `[${host}]` : host}:${boundPort}`;
      const bin = await herdrBinPath();
      if (!quiet) {
        console.log(`bullpen ${VERSION}  →  ${url}   (herdr: ${bin || 'not found'}, polling every ${pollMs}ms)`);
        if (!bin) console.warn(`[bullpen] ${herdrMissingMessage()}`);
      }
      // link listener: a unix socket (0600) that another Bullpen reaches through a reverse SSH tunnel
      if (CONFIG.linkSocket) {
        try {
          if (!CONFIG.linkSecret) CONFIG.linkSecret = await ensureLinkSecret();
          await fs.mkdir(path.dirname(CONFIG.linkSocket), { recursive: true, mode: 0o700 });
          // a second Bullpen on this machine must not take the socket from the first: only a dead one is replaced
          const inUse = await new Promise((r) => { const c = net.connect(CONFIG.linkSocket, () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
          if (inUse) throw new Error(`${CONFIG.linkSocket} belongs to another running Bullpen`);
          try { await fs.unlink(CONFIG.linkSocket); } catch { /* none */ }
          linkServer = http.createServer((req, res) => { req.isLink = true; handleRequest(req, res); });
          linkServer.on('upgrade', (req, socket, head) => { req.isLink = true; handleUpgrade(req, socket, head); });
          await new Promise((res, rej) => { linkServer.once('error', rej); linkServer.listen(CONFIG.linkSocket, res); });
          await fs.chmod(CONFIG.linkSocket, 0o600);
          if (!quiet) console.log(`[bullpen] link socket ${CONFIG.linkSocket} (secret in ${CONFIG.linkSecretFile}; \`bullpen link <ssh-target>\` publishes it)`);
        } catch (err) { if (!quiet) console.warn(`[bullpen] link listener disabled: ${err.message}`); linkServer = null; }
      }
      if (CONFIG.sources.length && !quiet) console.log(`[bullpen] sources: ${CONFIG.sources.map((x) => `${x.name} → ${x.url}`).join(', ')}`);
      poll();
      const timer = setInterval(poll, pollMs);
      timer.unref();
      resolve({ url, port: boundPort, server, linkSocket: linkServer ? CONFIG.linkSocket : null, close: () => { clearInterval(timer); for (const c of clients) c.end(); return Promise.all([new Promise((r) => server.close(r)), linkServer ? new Promise((r) => linkServer.close(r)) : null]); } });
    });
  });
}

export const internals = { pathDirs, findInDirs, cmdQuote, needsShell, isTuiCommandLine, HERDR_BIN_DIRS, HERDR_STATE_DIRS, parseSources, prefixWorkspace, snapshotFromWorkspaces, restoreSession, RESUME_ARGS };

// `node server.mjs` still works as before; `bin/bullpen.mjs` imports startServer instead.
const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) startServer().catch((err) => { console.error(`[bullpen] ${err.message}`); process.exit(1); });
