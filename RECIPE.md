# PqMultiplexer

A three-column Herdr layout for one person running Claude Code across many git repos: projects on
the left, the selected project's workstreams (git worktrees) in the middle, and the selected
workstream's work on the right (Overview, Work, Review, Changes, Files). Everything
shows when each agent's prompt cache expires, which agents need you, and what was done before.

![PqMultiplexer](preview.png)

## What you see

Left to right, no title bar (traffic lights at 12,16), dark glass theme `pqglass` with window blur:

1. **Projects column** (250 px, `#141417a6`): "PqMultiplexer" title (44 px), then
   - **Needs you** (always there, at least three rows high, scrolls past six): one 28 px line each
     with status mark, project icon, title and the reason in a word: "permission", "question",
     "merge ✗", "finished", "◷ 4:47", "CI ✗"; "n · ⌘J" in the heading.
   - **Other sessions** (only when non-empty): Claude terminals outside every project.
   - **Projects**: every git repo under `~/Dev` (2 levels), those with something open first. An
     open one is a card with the repo's favicon (18 px on mid grey, else two letters on a
     hue of the name), name, status mark and a
     line like "3 need you · 1 working · ▶ node" (the cache time only when it is about to expire); the
     others are one line with their age.
2. **Workstreams column** (560 px, `#19191db0`): "Workstreams <project>" heading with "+".
   One row per worktree (main first): status mark, name, cache time ("◷26m", grey unless about to
   expire; "+" and "❯" on hover: new agent, new detached terminal); ±dirty ↑ahead ↓behind beside the name; the task; a "review" or
   "merged" badge, the PR or CI, and the branch only when it isn't `feat/<name>`; under it a tree
   of everything running there, every label after a fixed 14 px status slot: each Claude session
   (title; cache time only near expiry) with its own terminals nested under it, then a DETACHED
   group (terminals of no agent), in the order of their tabs (processes ▶ green / ✓ green / ✗ red with
   "exit N"; "pinned" on the pinned one), each listed once; the row with the keyboard is filled; a
   click shows it. Below: **Ended sessions**, every past Claude session of the project (title,
   workstream, prompts, cost, age; filter after "show all"). A click opens the
   conversation in a dialog (its readable log, start and end of a long one) with Resume.
3. **Work column** (`#1c1c1fc2`):
   - a 38 px view bar (`sessions`): segmented views *Overview · Work n · Review · Changes · Files*
     (Work's count turns into an orange "!n" pill while an agent there needs you), "?" (all keys)
     and a "VS Code ↗" button.
   - below it a `split` row. The `main` column: `agenttabs` (38 px, the AGENTS lane: numbered
     agent tabs with status, title, ×; + agent right after the last tab; the shown agent's context,
     cost and cache at the right end, dimmed while a terminal has the keyboard; a
     "⇤ terminals n" chip when the terminals column is hidden), the view stack, `agentfoot` (26 px,
     only with an agent in Work: its model and effort, right under the prompt, and at the right since when it
     works, waits or is finished; with a terminal pinned
     there, its header shows them instead), `drawerbar` (28 px:
     the model, PINNED, the process state and name; "↩ to agent", "unpin", "▾ hide") and the
     drawer (a pinned terminal, both hidden until ⌃`, and outside Work). The `side` column (620 px,
     ⌘\\ hides it): `sidetabs` (38 px, the TERMINALS lane: numbered shell and process tabs, at
     least 104 px, scrolling; "↩ to agent", "+ terminal", the button to the detached ones, ⇥ hide; from three
     tabs the buttons go short) over `sidestack` (the chosen terminal, or
     with no terminals: changed files, commits, detached terminals).
     Only the lane with the keyboard is lit: its label in the accent, its current tab with the
     accent border and a 2 px accent bar under it; the other lane's current tab keeps a grey
     border. With the drawer focused, its header lights instead. Tabs keep the order they first
     appeared in; only ⌥⇧⌘← / → or the tab menu moves one.
   - a stack showing the chosen view. Overview: name, branch, path, task, ports, buttons
     (Start agent and + terminal while no agent runs; Set up, GitHub), discovered scripts (each with its last run's state: ▶ running / ✓ done /
     ✗ exit N; Run, Stop and Show buttons), the workstream's ended sessions, the newest handoff
     note, the README.
     Review: branch vs base with file list, commits and a diff (Menlo 12, green/red line tints);
     click a line to comment; buttons to send all comments to the agent, ask a reviewer agent,
     merge, push + PR, finish.

## How it behaves

- Status marks: working = spinning yellow `#ffd60a`; blocked or asking = orange "!" `#ff9f0a`;
  a cache about to expire or a review = orange dot; failed = red ✗; done = green dot `#32d74b`;
  passed = green ✓; idle = hollow ring.
- Cache colors: live yellow, warm blue `#0a84ff`, under 5 min (1 h TTL) or 1 min (5 min TTL)
  orange, cold and new grey. Times tick every second while one is close to expiry.
- Clicking a project switches all three columns (its space, its first agent; "Nothing open in
  <project>" with start buttons when it has no terminals). Clicking a workstream shows it the
  way you left it (Overview when nothing runs there).
- "+" asks a name and a task: creates `<repo>.worktrees/<name>` on `feat/<name>`, copies
  `.worktreeinclude` files (else .env files), runs the install command it finds in a terminal,
  starts Claude with the task as first message.
- ⌘J goes through "Needs you" one by one, ⇧⌘J back to where you were. The Dock badge counts blocked and asking agents.
  With the left columns folded an idle agent with 20k+ tokens gets a notice before its cache expires.
- Right-click on any project, workstream, agent tab, terminal tab or terminal opens a menu
  (copy/paste, rename, close; new agent, new terminal, VS Code, Finder, copy path/branch; review,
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
