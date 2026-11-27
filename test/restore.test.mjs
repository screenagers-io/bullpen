import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.HERDR_BIN = '/nonexistent/herdr';
process.env.BULLPEN_LINK = '0';
const { startServer, internals } = await import('../server.mjs');
const { snapshotFromWorkspaces, restoreSession, RESUME_ARGS } = internals;

// a stand-in for herdr(): records every command and answers with Herdr's real result shapes
function fakeHerdr({ failAgent = null } = {}) {
  const calls = []; let w = 0, t = 0, p = 0;
  const run = async (args) => {
    calls.push(args);
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'workspace create') { w++; t++; p++; return { type: 'workspace_created', workspace: { workspace_id: `w${w}`, active_tab_id: `w${w}:t${t}` }, tab: { tab_id: `w${w}:t${t}` }, root_pane: { pane_id: `w${w}:p${p}` } }; }
    if (cmd === 'tab create') { t++; p++; return { root_pane: { pane_id: `w${w}:p${p}` }, tab: { tab_id: `w${w}:t${t}` } }; }
    if (cmd === 'pane split') { p++; return { pane: { pane_id: `w${w}:p${p}` }, type: 'pane_info' }; }
    if (cmd === 'agent start') { if (failAgent && args[2] === failAgent) throw new Error('boom'); return { type: 'agent_started' }; }
    throw new Error(`unexpected ${cmd}`);
  };
  return { run, calls };
}
const STATE_WS = [
  { id: 'w5', label: 'storefront', tabs: [{ id: 'w5:t1', label: 'claude', panes: [{ id: 'w5:p1', cwd: '/x/storefront', agent: 'claude', name: 'builder', sessionId: 'sess-1' }, { id: 'w5:p2', cwd: '/x/storefront', agent: null }] }, { id: 'w5:t2', label: 'codex', panes: [{ id: 'w5:p3', cwd: '/x/storefront/api', agent: 'codex', name: 'Bad Name!', sessionId: 'thread-9' }] }] },
  { id: 'laptop:w1', source: 'laptop', label: 'elsewhere', tabs: [{ id: 'laptop:w1:t1', label: '1', panes: [{ id: 'laptop:w1:p1', cwd: '/y', agent: 'claude', sessionId: 'z' }] }] },
  { id: 'w6', label: 'notes', tabs: [{ id: 'w6:t1', label: '1', panes: [{ id: 'w6:p1', cwd: '/x/notes', agent: 'gemini', name: 'g', sessionId: 'gem-1' }] }] },
];

test('a snapshot keeps layout, folders, kinds, names and session ids, and skips linked machines', () => {
  const snap = snapshotFromWorkspaces(STATE_WS, { herdr: '0.8.2' });
  assert.equal(snap.workspaces.length, 2);
  assert.deepEqual(snap.workspaces[0], { label: 'storefront', cwd: '/x/storefront', tabs: [{ label: 'claude', panes: [{ cwd: '/x/storefront', agent: 'claude', name: 'builder', sessionId: 'sess-1' }, { cwd: '/x/storefront', agent: null, name: null, sessionId: null }] }, { label: 'codex', panes: [{ cwd: '/x/storefront/api', agent: 'codex', name: 'Bad Name!', sessionId: 'thread-9' }] }] });
  assert.ok(snap.savedAt && snap.host);
});

test('restore replays the layout and starts each agent with its resume flag', async () => {
  const snap = snapshotFromWorkspaces(STATE_WS);
  const { run, calls } = fakeHerdr();
  const job = await restoreSession(snap, run, { settleMs: 0 });
  assert.equal(job.running, false); assert.equal(job.error, null);
  const cmds = calls.map((a) => a.join(' '));
  assert.deepEqual(cmds.filter((c) => !c.startsWith('agent')), [
    'workspace create --cwd /x/storefront --label storefront --no-focus',
    'pane split --pane w1:p1 --direction right --cwd /x/storefront --no-focus',
    'tab create --workspace w1 --cwd /x/storefront/api --label codex --no-focus',
    'workspace create --cwd /x/notes --label notes --no-focus',
  ]);
  assert.deepEqual(cmds.filter((c) => c.startsWith('agent')), [
    'agent start builder --kind claude --pane w1:p1 --timeout 90000 -- --resume sess-1',
    'agent start codex-1 --kind codex --pane w1:p3 --timeout 90000 -- resume thread-9',   // invalid saved name replaced
    'agent start g --kind gemini --pane w2:p4 --timeout 90000',                            // gemini: no resume flag known, fresh start
  ]);
  assert.ok(job.steps.every((s) => s.ok));
  assert.match(job.steps.at(-1).text, /done: 2 workspaces, 3 agents/);
  assert.deepEqual(Object.keys(RESUME_ARGS), ['claude', 'codex']);
});

test('one agent failing to start does not stop the rest', async () => {
  const snap = snapshotFromWorkspaces(STATE_WS);
  const { run, calls } = fakeHerdr({ failAgent: 'builder' });
  const job = await restoreSession(snap, run, { settleMs: 0 });
  assert.equal(job.steps.filter((s) => !s.ok).length, 1);
  assert.match(job.steps.find((s) => !s.ok).text, /builder.*boom/);
  assert.equal(calls.filter((a) => a[0] === 'agent').length, 3);
});

// ---- through the API, with the fake herdr injected
let srv, base, dataDir;
before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bullpen-restore-'));
  const fake = fakeHerdr();
  srv = await startServer({ port: 0, host: '127.0.0.1', pollMs: 60000, quiet: true, dataDir, herdrRunner: fake.run });
  base = srv.url;
});
after(async () => { await srv.close(); await fs.rm(dataDir, { recursive: true, force: true }); });

test('POST /api/restore runs in the background and GET reports the steps', async () => {
  assert.equal((await fetch(`${base}/api/restore`, { method: 'POST' })).status, 400); // nothing saved yet
  const snap = snapshotFromWorkspaces(STATE_WS);
  const r = await fetch(`${base}/api/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snapshot: snap }) });
  assert.equal(r.status, 202); const j = await r.json(); assert.equal(j.workspaces, 2); assert.equal(j.agents, 3);
  let st; for (let i = 0; i < 50; i++) { st = await (await fetch(`${base}/api/restore`)).json(); if (!st.running && st.finishedAt) break; await new Promise((x) => setTimeout(x, 50)); }
  assert.equal(st.running, false); assert.match(st.steps.at(-1).text, /done: 2 workspaces, 3 agents/);
});
