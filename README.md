# Bullpen

A 3D voxel office, in the spirit of [pixel-agents](https://github.com/pixel-agents-hq/pixel-agents), that shows what the coding agents inside [Herdr](https://herdr.dev) are doing right now. Built with three.js, no build step, no npm dependencies. Runs on macOS, Linux and Windows.

## Install

One line per OS, on a machine with nothing on it yet. It installs Herdr, Node.js and Bullpen as needed; re-run it to update Bullpen:

**macOS / Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/screenagers-io/bullpen/main/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://raw.githubusercontent.com/screenagers-io/bullpen/main/install.ps1 | iex
```

The installers bring in what is missing, in this order: [Herdr](https://herdr.dev) through its own installer (into `~/.local/bin` on macOS and Linux, `%LOCALAPPDATA%\Programs\Herdr` on Windows), then Node.js (a private copy under `~/.bullpen/node` with no sudo on macOS and Linux; Node LTS through winget on Windows, along with Git), then Bullpen itself (under `~/.bullpen` with a `bullpen` command in `~/.local/bin`, plus `~/Applications/Bullpen.app` on macOS; npm's per-user global folder plus a Desktop shortcut on Windows). Set `BULLPEN_NO_HERDR=1` to leave Herdr alone.

Afterwards, open a new terminal and run `herdr` (the workspace where agents live), then `bullpen`. Herdr drives agent CLIs such as Claude Code, Codex or Gemini CLI, so install at least one, for example `npm install -g @anthropic-ai/claude-code`; the installer lists the ones it can already see.

Already have Node 18.17+ and Git? This works everywhere too:

```sh
npm install -g git+https://github.com/screenagers-io/bullpen.git
```

## Run

`bullpen` starts a local server on http://127.0.0.1:4877 and opens it in your browser. Run it again and it notices the server is already up and just opens the page. Stop it with Ctrl+C (on Windows, closing the console window).

| Flag | Meaning |
| --- | --- |
| `-p, --port <n>` | port to listen on (default 4877, or the `PORT` variable) |
| `--host <addr>` | address to bind (default 127.0.0.1; use 0.0.0.0 to reach it from another device on your LAN) |
| `--herdr <path>` | which herdr binary to use, if it is not on PATH (or `HERDR_BIN`) |
| `--poll <ms>` | how often to ask Herdr for a snapshot (default 1000) |
| `--demo` | open the office with fake agents, no Herdr required |
| `--no-open` | start the server without opening a browser |

The page itself needs no network access: three.js and the two fonts are vendored under `public/vendor` by `npm run vendor`, which is the only script that ever goes online.

### What differs per OS

- **Finding Herdr.** The binary is looked up on PATH, then in Herdr's installer folders: `~/.local/bin`, Homebrew, Nix and mise on Unix; `%LOCALAPPDATA%\Programs\Herdr\bin` on Windows. Agent-kind detection reads Herdr's `agent-detection/status.toml`, found under `$XDG_STATE_HOME` or `~/.local/state`, and on Windows under `%LOCALAPPDATA%\herdr` or `%APPDATA%\herdr`. Set `BULLPEN_HERDR_STATE` if yours lives somewhere else.
- **Finding agent CLIs.** The **+ Agent** list only offers kinds whose CLI exists. On Unix that check uses your login shell's PATH (so npm and pipx globals count); on Windows it uses the current PATH plus `%APPDATA%\npm`, scoop shims and cargo, with `.exe`/`.cmd` resolution.
- **Open in Herdr terminal.** On macOS it raises the terminal app hosting the Herdr TUI, or opens Terminal.app running `herdr` if none is attached. On Linux it opens the first terminal emulator it finds (x-terminal-emulator, gnome-terminal, konsole, kitty, alacritty, wezterm, foot, xterm). On Windows it opens Windows Terminal, or a console window. Raising an already-open window is macOS only; elsewhere the pane is focused inside Herdr and the window is left where it is.
- Claude transcripts are read from `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`) on every OS.

Windows support in Herdr itself is in beta; Bullpen's Windows paths were written against Herdr's documentation and have not been exercised on a Windows machine yet, so [issues](https://github.com/screenagers-io/bullpen/issues) are welcome.

**Security note.** The server binds to 127.0.0.1 and refuses POST requests that carry a foreign `Origin` or `Sec-Fetch-Site` header, any request whose `Host` header does not name the server, and any web terminal connection that does not come from the Bullpen page itself, so web pages you visit cannot drive your Herdr session through Bullpen. There is no authentication: if you bind to a LAN address with `--host`, anyone on that network can control your agents and open the web terminal, which is a shell on your machine.

One cosy voxel office diorama: everything solid is built from unit cubes with a tiny in-page voxel builder (`Vox`). Walnut plank floor on a dark plinth, beige walls with white cornice and skirting, a bay window with lace valance and sun shafts striping the floor, a gallery wall of botanical prints, wall shelves with plush toys, a lounge with a knit armchair and flowered rug, a meeting table, a help desk, and a mustard backdrop.

Top-right buttons: **Orbit** auto-rotates, **Fit** resets the camera, **List** hides the side panel.

## Action bar

The bar along the bottom does real work in Herdr, not just in the view:

- **+ Agent** starts a coding agent. The kind list shows only agent CLIs actually installed on this machine, found by checking your login shell's PATH against the kinds Herdr can launch. Pick the kind, the workspace, an optional name, and whether it gets its own tab or splits an existing pane. The server creates the pane, then runs `herdr agent start` in it.
- **+ Workspace** creates a Herdr workspace from a folder. **Browse…** opens the system folder dialog (Finder, Explorer, or zenity/kdialog on Linux) on the machine running Bullpen; or type a path and end it with `/` to list subfolders as suggestions.
- If Herdr is not running yet, both buttons and the side panel offer **Start Herdr**, which launches `herdr server` headless in the background so workspaces and agents can be created straight away; **Open terminal** opens a terminal running `herdr` instead. Run `herdr` in any terminal later to attach to the same session.
- **Customize** restyles the office: Warm oak, Nordic, Walnut, Studio, Sakura, Midnight or Linen (warm neutral). The choice is remembered in this browser.
- **Blocked (n)** appears only when agents are waiting on you and jumps the camera to the next one. `b` does the same.
- **🔔** turns on browser notifications for when an agent needs an answer. Permission is asked when you click it, never on load, and nothing is sent while you are looking at the tab.
- **🏷** puts the name signs over the desk banks and spare desks away, and brings them back. Remembered in this browser.
- **▣ Terminal** opens Herdr's own terminal UI inside the page (see [Web terminal](#web-terminal)).
- **?** opens the legend and keyboard shortcuts.

Per-item actions live in a **⋯ menu** on each row of the side list, so nothing destructive sits one stray click away:

- **Agent ⋯** (or right-click the character): open in the Herdr terminal, focus in Herdr, follow it in the office, read its terminal, send it a prompt, rename it, **change its avatar**, and **close agent** at the bottom in orange. The avatar picker offers all ten figures plus Auto, which returns to the kind-based casting; the choice is remembered per agent session in this browser.
- **Shell ⋯** on a pane with no agent: focus, look at it, read its terminal, **start an agent here** in that existing shell, and **close shell**.

Every menu starts with **Open in Herdr terminal**: it focuses that pane in Herdr and brings the terminal window running the Herdr TUI to the front. If nothing is attached to the session, it starts Herdr in a new Terminal window, which reattaches to the session already running.
- **Workspace ⋯** on the heading: focus it, add an agent to it, **rename it** (the label on the desk-bank sign and in Herdr's tab bar), and **close workspace**.

Closing an agent ends its session and its Herdr pane, and closes the tab too if that was the tab's last pane. Closing a workspace lists every agent that would be ended, and requires typing the workspace name when any are running.

Both close endpoints refuse unless the request carries an explicit confirmation flag.

**Characters.** The cast is the ten figures from the cool-characters project, vendored under `public/characters/` as plain three.js modules: Nova, Moss, Pixel, Rivet, Juno, Koda, Luma, Ember, Milo and Echo, each defined as a colour set plus an accessory and build type. Agent kinds are cast to figures, so every claude is Luma, every codex is Rivet the robot, gemini is Nova and so on, with a small hue shift per agent so two of the same kind still differ. Kinds without a mapping draw from the whole roster. Change the casting in the `KIND_CAST` table; add or edit a figure in `public/characters/roster.js`.

The rig has hips, knees, shoulders, elbows, a head and a coffee cup on the right forearm. The idle, walking, sitting, typing and coffee poses are ported from that project's stage; wave, talk and fidget were added for the help desk, the meeting table and the queue, and finishing a task triggers the project's celebration hop.

**Landscape.** Blocky trees, bushes and fallen logs stand on the ground around the platform. They are placed by walking out along a ray until it leaves the platform rectangle, then padding beyond it, so nothing ever pokes up through the floor. The corner nearest the default camera is kept sparse so the view into the office stays clear.

**Wall ornaments.** Bunting runs under the cornice on both walls. On the left wall there is a working clock showing the real time, a pink neon "SHIP IT" sign, and above the bed a kanban board whose sticky notes are the agents themselves, sorted into Idle, Doing, Needs You and Done in the state colours. An LED strip along the cornice shifts colour with the office mood: orange while anyone is blocked, green while agents are working, warm white when quiet. A vine trails from the back-right corner, and a coat stand and fire extinguisher sit by the door.

**Artwork.** A big framed landscape hangs on the left wall above the desks: dusk sky, a low sun, snow on the high peaks, green hills and a lake. It is generated in voxels by `voxArtwork` in the page, so there is no image file behind it.

Clutter that carries live data:

- **Easel** shows the focused Herdr pane's terminal output, refreshed every few seconds.
- **Gallery wall**: one framed chart per workspace with tool calls per minute over the last 30 minutes. Spare frames hold botanical prints.
- **Mascot shelf** on the left wall: one voxel Rocky, the five-legged stone alien from *Project Hail Mary*, per agent kind with a live agent. Each wears its provider's brand colour (Anthropic clay, OpenAI green, Gemini blue-violet, Copilot purple, and so on, from the `KIND_COLORS` table), with Rocky's green patches on the shell and knees, or cream patches where the brand itself is green; the kinds currently working bounce, idle ones sit dimmed, and the shelf empties when nothing is running.
- **Bank plants** grow with that workspace's recent tool activity.
- **Floor papers** pile up around a desk once its stack is full of edits, and are tidied when the agent goes idle.
- **Bed**: an idle agent with no transcript activity for 30 minutes goes for a nap with a 💤 bubble.
- **Time of day**: the window light, sun colour and beams follow the wall clock (dawn, day, evening, night). Add `?hour=19` to the URL to preview a time.

- One **bank of desks per Herdr workspace** (its own rug and sign), one **white desk per pane**, an animated character per detected agent. The desk lamp glows with the agent's state.
- **working** → sits at the desk typing, code scrolls on the monitor, a bubble shows the current tool (📖 read, ✏️ edit, ⚙️ run, 👥 subagent, 💬 question). Edits stack paper on the desk; runs flash the screen.
- **idle** → stays seated at the desk for the first minute, resting, then walks to the lounge and sits on the sofa or armchair (or stands by the coffee table) sipping coffee. The timer runs from the last activity in the transcript, so an agent that has just finished a turn doesn't leap straight for the coffee machine.
- **done** → takes a chair at the meeting table with a ✓.
- **Lounge banter** → two idle agents in the lounge sometimes chat, a line at a time from `public/banter.js`, turned toward each other. Anything real (a prompt, a tool call) interrupts them.
- **Gaming area** → instead of coffee, an idle agent may take a beanbag in front of the TV, where a five-a-side football match plays while anyone holds a controller.
- **Back to work** → going from idle to working, or receiving a prompt, beams an agent straight back to its desk instead of making it walk.
- **The office cat** wanders between the sunny window, the rug, the door mat and the bed, and meows when clicked. It belongs to no pane.
- **blocked** → walks to the help desk and queues in arrival order. The one at the counter waves with a "?" until you answer; the others fidget in line and shuffle forward.
- **Sub-agents** → come in through the door, huddle around the parent's desk while they run, then leave.
- **Chat bubbles** → your new prompts and each tool call appear as fading speech bubbles; an event feed at the bottom-left logs state changes.
- **Gold ring** on the floor marks the pane that has focus in Herdr.
- Click a character, desk or list row to **focus that pane in Herdr**; double-click to **read its recent terminal output**.

## Web terminal

**▣ Terminal**, or *Open in Herdr terminal* in any ⋯ menu, opens a panel running the `herdr` client in the page, attached to the same session as every other Herdr window. The server starts it in a pseudo-terminal through `pty-bridge.py` (Python standard library only, so `python3` must be installed) and relays it over a WebSocket; it is available on macOS and Linux. The panel can go full height, keeps the keyboard while it has focus, and closes the client after an hour without input (`BULLPEN_TERMINAL_IDLE_MIN`); Herdr keeps running either way. When the web terminal is available, *Open Herdr app* in the menus still opens the desktop terminal.

**Uploads.** **⇪ Upload** in the panel's header, or dropping files anywhere on the panel, copies them into `~/uploads` on the machine running Herdr and types their paths at the cursor, ready to hand to an agent. A file never replaces another: a second `design.png` arrives as `design (1).png`. The limit is 50 MB per file (`BULLPEN_UPLOAD_MAX_MB`); the folder is `BULLPEN_UPLOAD_DIR`.

## Saved sessions

A reboot ends Herdr's processes, so while Herdr runs Bullpen keeps what it takes to bring the session back: each workspace with its tabs, panes and folders, and each agent's kind, name and session id, in `~/.config/bullpen/session.json` (the folder is `BULLPEN_DATA_DIR`). When Herdr is running with nothing open, the side list offers **Restore last session**; `bullpen restore` does the same from a terminal and prints each step. Workspaces, tabs and panes are recreated, and Claude Code and Codex agents pick their conversations back up; other kinds start fresh in their old place.

## Linked machines

Bullpen can show the agents of another machine you own (a laptop, a build box) in this office, as extra desk banks labelled with that machine's name. Everything works on them as on local ones: prompts, new agents and workspaces, restore, the web terminal and uploads.

Every Bullpen on macOS or Linux listens on a private unix socket (`~/.config/bullpen/link.sock`, mode 0600) that answers only requests carrying its link secret (`~/.config/bullpen/link.secret`, created on first run). `bullpen link` carries that socket to the office machine over SSH:

1. On the machine whose agents you want to see, with Bullpen running, run `bullpen link user@office-host` (needs key-based SSH to the office machine). It prints a `BULLPEN_SOURCES=...` line containing its secret, then keeps a reverse tunnel open from port 4901 on the office machine to the local socket. `--name` sets the label (default `laptop`), `--port` the port.
2. On the office machine, start Bullpen with that line: `BULLPEN_SOURCES='laptop=http://link:SECRET@127.0.0.1:4901' bullpen`. For several machines, give each its own `--name` and `--port` and join the entries with commas.
3. To keep the tunnel up across reboots, run `bullpen link user@office-host --install` (a launchd agent on macOS, a `systemd --user` service on Linux); `--uninstall` removes it. When the connection drops it retries after 15 seconds, doubling up to 10 minutes, and only resets once a tunnel has stayed up for two minutes, so an SSH server with fail2ban does not ban you.

Linked machines' banks are laid out in order of name, so desks do not move when one machine answers before another.

## Files from your own terminal

For when you work in your own terminal rather than the page's:

- `bullpen upload <file...> [--to user@host]` copies files into `~/uploads` on the other machine over SSH, with the same never-overwrite naming as the page, prints where each landed and copies the paths to the clipboard.
- `bullpen download <path...> [--to user@host] [--out DIR]` fetches files back; a second `report.md` arrives as `report (1).md` instead of replacing the first.

Without `--to`, both use the target of this machine's installed `bullpen link` service.

## Run from this checkout

One click on macOS: open **Bullpen** from `~/Applications` (there is an alias on the Desktop; drag it to the Dock if you like). It starts the server if it is not already running and opens the browser. Its launcher script lives at `Bullpen.app/Contents/Resources/launcher.sh` and logs to `~/Library/Logs/bullpen.log`. A cross-platform `bullpen install-app` that writes this launcher for you is planned.

From a terminal:

```bash
cd bullpen
npm run dev          # server + browser; same as: node bin/bullpen.mjs
npm start            # server only, on http://127.0.0.1:4877
npm test             # unit and integration tests (no Herdr needed)
```

Try it without Herdr: `bullpen --demo` or `http://127.0.0.1:4877/?demo=1`. Add `&gaming` to send every idle agent to the gaming area.

Environment variables: `PORT` (4877), `HOST` (127.0.0.1), `HERDR_BIN` (`herdr`), `POLL_MS` (1000), `BULLPEN_HERDR_STATE` (Herdr's state folder), `CLAUDE_CONFIG_DIR` (`~/.claude`), `BULLPEN_DATA_DIR` (`~/.config/bullpen`, saved sessions), `BULLPEN_SOURCES` (linked machines), `BULLPEN_LINK=0` (no link socket), `BULLPEN_LINK_SOCKET` and `BULLPEN_LINK_SECRET_FILE` (where they live), `BULLPEN_UPLOAD_DIR` (`~/uploads`), `BULLPEN_UPLOAD_MAX_MB` (50), `BULLPEN_TERMINAL_IDLE_MIN` (60).

**On a phone.** `/status` is the office as a plain list, blocked agents first, that loads in a blink and polls every few seconds. The office itself also works on a phone: the room keeps the screen, the list becomes a sheet raised by **List**, the most used buttons come first in the bar, and a long press on a character opens its menu. A phone reaches Bullpen only when it was started with `--host` on an address the phone can see; read the security note above first.

## How it works

`server.mjs` polls `herdr api snapshot` once a second and merges in per-agent activity from the Claude Code transcript that Herdr links to each pane (`~/.claude/projects/<cwd>/<session-id>.jsonl`, tail only, cached by file size). The merged state streams to the browser over Server-Sent Events at `/events`; `/api/focus` and `/api/read` wrap `herdr agent focus`, `herdr tab focus` and `herdr pane read`.

Only Claude Code sessions get tool-level detail today, because that is the transcript format the server parses. Other agents Herdr detects (codex, gemini, …) still get a character and the idle/working/blocked state from Herdr itself.

## Controls

Drag to orbit, scroll to zoom, right-drag to pan. `f` fits the camera, `b` jumps to the next blocked agent, `Esc` closes a dialog or the terminal popup and stops following. Click a character to focus its pane in Herdr, double-click to read its terminal, right-click for its menu.

**Following.** Clicking an agent in the side list, or choosing *Follow in office* from its menu, locks the camera onto that agent and tracks it as it walks, sits or queues. You can still orbit and zoom around it while following. A chip at the top left names who is being followed; click it, press `Esc`, or press **Fit** to let go.
