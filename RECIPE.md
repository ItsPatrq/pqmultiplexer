# PqMultiplexer

A three-column Herdr layout for one person running Claude Code across many git repos: projects on
the left, the selected project's workstreams (git worktrees) in the middle, and the selected
workstream's work on the right (Overview, Work, Review, Changes, Files). Everything
shows when each agent's prompt cache expires, which agents need you, and what was done before.

![PqMultiplexer](preview.png)

## What you see

Left to right, no title bar (traffic lights at 12,16), dark glass theme `pqglass` with window blur:

1. **Projects column** (250 px, `#141417a6`): "PqMultiplexer" title (44 px), then
   - **Needs you** (only when non-empty): agents waiting for permission, asking a question,
     finished, or idle with the cache about to expire; "⌘J" hint.
   - **Other sessions** (only when non-empty): Claude terminals outside every project.
   - **Projects**: every git repo under `~/Dev` (2 levels), busiest first. A row (54 px, 72 px
     with cache info) shows the repo's favicon (18 px, else a letter badge), name, status mark,
     cache time or age; the path and "N sessions"; and a cache line ("cache 41m · until 00:41",
     "cache expired 2d ago", "working · cache refreshing").
2. **Workstreams column** (560 px, `#19191db0`): "Workstreams <project>" heading with "+".
   One row per worktree (main first): status mark, name, cache time ("◷26m", grey unless about to
   expire; "+ agent" / "remove" on hover); the task; a stage badge (new / active / review /
   merged) with branch (left out when it is the name) and ±dirty ↑ahead ↓behind; under it a tree
   of everything running there, every label after a fixed 14 px status slot: each Claude session
   (title; cache time only near expiry) with its own terminals nested under it, then a DETACHED
   group (terminals of no agent): shells, then processes (▶ green / ✓ grey / ✗ red with
   "exit N"; "pinned" on a drawer's), each listed once; the row with the keyboard is filled; a
   click shows it. Below: **Ended sessions**, every past Claude session of the project (title,
   workstream, prompts, cost, age; resume / delete / log on hover). A click opens the
   conversation in a dialog (its readable log, start and end of a long one) with Resume.
3. **Work column** (`#1c1c1fc2`):
   - a 38 px view bar (`sessions`): segmented views *Overview · Work n · Review · Changes · Files*
     (Work's count turns into an orange "!n" pill while an agent there needs you), then the shown
     agent's context, cost (grey under $5) and cache ("◷ 26m left · until 15:35"; dimmed while a
     terminal has the keyboard), a "VS Code ↗" button.
   - below it a `split` row. The `main` column: `agenttabs` (38 px, the AGENTS lane: numbered
     agent tabs with status, title, cache, × on the current or hovered one; + agent; a
     "⇤ n terminals" chip when the terminals column is hidden), the view stack, `drawerbar` (28 px:
     PINNED, the process state and name, "⌘N in Terminals", "↩ to agent", "⇥ to column", "▾ hide") and the
     drawer (a pinned terminal, both hidden until ⌃`, and outside Work). The `side` column (620 px,
     ⌘\\ hides it): `sidetabs` (38 px, the TERMINALS lane: numbered shell and process tabs that
     shrink to fit, ⇣ on the pinned one; + shell, ⇥ hide) over `sidestack` (the chosen terminal, or
     a "no terminal" card).
     Only the lane with the keyboard is lit: its label in the accent, its current tab with the
     accent border and a 2 px accent bar under it; the other lane's current tab keeps a grey
     border. With the drawer focused, its header lights instead. Tabs keep the order they first
     appeared in; only ⌥⇧⌘← / → or the tab menu moves one.
   - a stack showing the chosen view. Overview: name, branch, path, task, ports, buttons
     (Start Claude, as a primary button only while no agent runs, else "+ agent"; + shell, Review,
     Set up, VS Code), the newest handoff note, discovered scripts (each with its last run's state:
     ▶ running / ✓ done / ✗ exit N, its age and tab; Run and Show buttons), the workstream's
     sessions (open ones with "open · tab N" and Show), the README.
     Review: branch vs base with file list, commits and a diff (Menlo 12, green/red line tints);
     click a line to comment; buttons to send all comments to the agent, ask a reviewer agent,
     merge, push + PR, finish.

## How it behaves

- Status marks: working = spinning yellow `#ffd60a`; blocked or asking = orange "!" `#ff9f0a`;
  done = green dot `#32d74b`; idle = hollow ring.
- Cache colors: live yellow, warm blue `#0a84ff`, under 5 min (1 h TTL) or 1 min (5 min TTL)
  orange, cold and new grey. Times tick every second while one is close to expiry.
- Clicking a project switches all three columns (its space, its first agent; "Nothing open in
  <project>" with start buttons when it has no terminals). Clicking a workstream opens Overview.
- "+" asks a name and a task: creates `<repo>.worktrees/<name>` on `feat/<name>`, copies
  `.worktreeinclude` files (else .env files), runs the install command it finds in a terminal,
  starts Claude with the task as first message.
- ⌘J jumps to the first "Needs you" agent. The Dock badge counts blocked and asking agents.
  An idle agent with 20k+ tokens gets a toast before its cache expires (click focuses it).
- Right-click on any project, workstream, agent tab, terminal tab or terminal opens a menu
  (copy/paste, rename, close; Start Claude, terminal, VS Code, Finder, copy path/branch; review,
  merge, PR, handoff, finish, remove worktree).
- Linked worktrees get 10 ports (`PQMUX_PORT_BASE`, `PORT`) and `COMPOSE_PROJECT_NAME` in the
  terminals the layout opens.

## Built from

- Layout `layouts/pqmultiplexer.json`: row → nav column (brand + projects blocks), features
  column (spacer + features), work column (sessions block 72 px + stack `view` with children
  `overview`, `review`, `agent` (`{agent:"focused"}`), `terminal` (`{terminal}` set at runtime
  with `layout.set`), `noagent`, `noterm`, `changes` (`pq-changes`, bare), `noproject`, `files`
  (`pq-files`, bare)). Root `terminal_menu: "pqmultiplexer"`.
- One mod, `mods/pqmultiplexer`, in every block; `props.panel` picks its role: brand, spacer,
  projects, features, sessions, overview, review, empty-agent, empty-terminal, empty-project; a
  popup copy without a panel is the right-click menu.
- `pq-files` / `pq-changes`: `mod.clone` of Herdr's Files and Changes with `location()` returning
  `shared("pqmux.ws").path` when set (install.sh does it).
- Shared state: `pqmux.roots`, `pqmux.project`, `pqmux.ws` (selected workstream), `pqmux.view`,
  `pqmux.sessions` (cache info per terminal), `pqmux.term`, `pqmux.pending`, `pqmux.agentlike`.
- herdr: `agents`, `panes`, `spaces`, `focused`, `layout`, `run` (`space.*`, `tab.*`,
  `pane.split`, `pane.close`, `agent.focus`, `layout.select`, `layout.set`, `terminal.*`),
  `openOverlay`, `notify`, `setBadge`, `nextCommand`, `exec`, `TextView.markdown`.
- Programs: `pqmultiplexer.py` (python3; git, `herdr-core ls/get`, Claude Code transcripts in
  `~/.claude`), `~/.local/bin/pqmux-history`, `herdr-core send`, `git`, `gh`, `open`, `pbcopy`.
  Agents start with `~/.local/bin/sclaude` if present, else `claude`.

## Watch out

- The mod runs programs (`exec`, `hc`), reads `~/.claude` transcripts and session files, and
  writes `<repo>/.git/pqmux/` (history registry, handoffs, workstream notes). It reaches no
  network itself (`gh pr create` only when you press Push + PR).
- Cache expiry is computed from the transcript: last API response + TTL (1 h or 5 min, read from
  `usage.cache_creation`). A Claude session is matched to a terminal through `herdr-core get`'s
  foreground pid and `~/.claude/sessions/<pid>.json`.
- A project is found from the session's newest working folders inside `~/Dev` (Claude follows
  `cd`). Roots, depth and branch prefix: `~/.config/herdr-app/pqmultiplexer.json`.
- Herdr can drop the `terminal` block when its terminal ends; the mod puts it back.
- Edits through a symlinked mod folder aren't noticed: switch layouts to reload.
- macOS only (paths, `open`, `pbcopy`, Dock badge).

## Done when

- Projects lists your repos with icons; clicking one switches the middle and right columns.
- A running Claude shows its cache countdown in all three columns, and "live" while working.
- "+" with a name and task creates the worktree, starts Claude with the task, runs install.
- Review shows a workstream's diff; a comment sent arrives in that workstream's agent.
- ⌘J focuses an agent that is waiting for permission.
- Files and Changes show the selected workstream's folder, not the home folder.
