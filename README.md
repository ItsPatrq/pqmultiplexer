# PqMultiplexer

A layout and panel mod for the [Herdr](https://herdr.dev) desktop app (macOS), built around
Claude Code: **Projects | Workstreams | Overview / Work / Review / Changes / Files**,
with prompt-cache expiry everywhere, a "needs you" queue, review-and-comment, per-project session
history and handoff notes for the next agent. See [RECIPE.md](RECIPE.md) for what it looks like
and does.

![PqMultiplexer: Work view with an agent, its test and dev-server processes, and the dev server in the drawer below](preview.png)

| Overview | Review |
| --- | --- |
| ![Overview: task, ports, setup, scripts, history and README of a workstream](docs/screenshots/overview.png) | ![Review: the workstream's diff against main, with comment, merge and PR actions](docs/screenshots/review.png) |

- Project = a git repo under `~/Dev` (configurable).
- Workstream = a git worktree at `<repo>.worktrees/<name>` on branch `feat/<name>` (the main
  checkout is `main`); one app tab.
- Agent tabs = Claude Code sessions in the workstream, each with a prompt-cache timer. Started
  with `~/.local/bin/sclaude` when you have such a sandbox wrapper, else `claude`.
- Terminal tabs = plain shells in the workstream.

## Install

Needs Herdr.app, Claude Code, git and python3 (macOS's is fine); `gh` for PRs.

```sh
git clone https://github.com/ItsPatrq/pqmultiplexer && cd pqmultiplexer
./install.sh --claude        # without --claude: no skills/hooks in ~/.claude
herdr-app do layout.switch --name pqmultiplexer
```

`install.sh` copies `layouts/`, `mods/pqmultiplexer`, `themes/pqglass.json` into
`~/.config/herdr-app`, builds `pq-files` / `pq-changes` from Herdr's own Files and Changes (so
they follow the selected workstream) and `pq-picker` from its Go to… (⌘1-⌘9 pick a tab), installs `bin/pqmux-history` to `~/.local/bin`, binds ⌘J,
and with `--claude` adds the `project-history` and `handoff` skills plus SessionStart /
SessionEnd / PreCompact hooks to `~/.claude/settings.json` (backup kept). It never overwrites
your files unless you pass `--force`. `--link` symlinks the mod for development.

Settings (optional), `~/.config/herdr-app/pqmultiplexer.json`:
`{"roots": ["~/Dev"], "scan_depth": 2, "branch_prefix": "feat/", "default_ttl": 300, "only_roots": false}`
(`only_roots`: hide Claude sessions outside the roots, e.g. for screenshots).

## Model, context and usage from Claude's status line

The panel shows each agent's model and context use on its tab, and the account's 5-hour and
7-day usage at the top left. It reads them from `~/.claude/pqmux-status/<session>.json`, which
your Claude Code status-line script writes when it runs inside Herdr. Add to the top of it:

```bash
input=$(cat)
if [ -n "$HC_TERMINAL_ID" ]; then     # inside Herdr: hand the data to PqMultiplexer
  SID=$(echo "$input" | jq -r '.session_id // empty')
  [ -n "$SID" ] && mkdir -p ~/.claude/pqmux-status && echo "$input" > ~/.claude/pqmux-status/$SID.json
  exit 0   # print nothing: the panel shows model, context, cost and usage
fi
```

## Files

- `layouts/pqmultiplexer.json` – the layout; `themes/pqglass.json` – the theme.
- `mods/pqmultiplexer/main.js` – every panel (`props.panel`) and the right-click menu.
- `mods/pqmultiplexer/pqmultiplexer.py` – data helper (projects, workstreams, sessions and cache
  timers, worktree create/remove, review diffs). Prints JSON.
- `bin/pqmux-history` – the session registry and handoff notes (CLI and Claude Code hooks).
- `claude/skills/` – `project-history` and `handoff` skills for agents.

## Session history

`pqmux-history` (copied to `~/.local/bin`; rerun install.sh after edits, since a symlink into the repo may be unreadable for sandboxed agents) records every Claude Code session of a project in
`<repo>/.git/pqmux/sessions.json`, with a readable copy of each conversation in
`<repo>/.git/pqmux/sessions/<id>.md`. Agents find it through the `project-history` skill
(`~/.claude/skills/project-history/SKILL.md`). Run `pqmux-history --help`.

Note: the app does not notice edits made through the mod symlink. Reload with
`herdr-app do layout.switch --name main && herdr-app do layout.switch --name pqmultiplexer`.

## Making sure every agent uses the history

A SessionStart hook in `~/.claude/settings.json` runs `pqmux-history hook` in every Claude Code
session (startup, resume, clear, compact). Inside a git repo it adds the project's recent
sessions and how to search them to the session's context; elsewhere it prints nothing.

## Workflow

- **New workstream** (+ in Workstreams): a name and a task. Creates the worktree on
  `feat/<name>`, copies the files listed in `.worktreeinclude` (else `.env`, `.env.local`,
  `.envrc`), runs the install command it finds (pnpm/npm/yarn/bun/uv/poetry/...) in a terminal,
  and starts Claude with the task as its first message. The task is kept in
  `.git/pqmux/workstreams.json` and shown on the row and in Overview.
- **Stages** on workstream rows: new (no commits), active (uncommitted changes), review
  (committed, not merged), merged. Merged workstreams offer Finish (remove worktree, delete branch).
- **Review** view: the branch against its base (from the fork point, uncommitted and new files
  included). Click a line to comment; "Send N comments to agent" types them all as one message into
  the workstream's agent (`hc send`). Also: ask a fresh agent to review (read-only prompt), merge
  into the base in a terminal, push and open a PR.
- **Work** view: Claude sessions on the left, terminals in a column on the right, each with its own
  tab lane (AGENTS over the session, TERMINALS at the top of the column; the lane with the keyboard
  is lit and its tabs are numbered for ⌘1-⌘9). Each agent can pin one of its terminals under it
  in the **drawer** ("Pin under its agent" on the tab's right-click menu), so a dev server or test
  run stays in view. Every terminal has one home: the column or the drawer. It moves only through
  "Pin under its agent" / "⇥ move to column"; ⌃` folds the drawer to its bar and back (the terminal
  stays pinned), and with nothing pinned opens a new shell there. Tabs always show their × (also:
  middle-click); bars can't be dragged, only the column widths and the drawer's top edge. ⌘\\ hides or shows the
  terminals column; Review and Changes keep it hidden (for the diff's width) unless you open it there.
  Terminal names are unique in a workstream ("shell", "shell 2"…, whoever owns them). An agent with
  no terminals lists the workstream's detached ones, one click away. The AGENTS bar hides while
  the workstream has no agent. A workstream with nothing running yet shows only itself: no other
  workstream's agents, terminals or meters. Each terminal belongs to one agent (the one shown when you opened it) or is
  **detached** (opened from the workstream: "+ terminal" on its row in the tree, "+ detached shell"
  in the Overview, scripts and merge/push). The terminals column shows only the shown agent's
  terminals, or the detached ones ("detached n" in its header switches); a terminal is listed in
  one place only, and the drawer's is not also a column tab. A closed agent's terminals become
  detached; the right-click menu gives a terminal to the shown agent or detaches it. An agent tab
  is a pane where Claude runs now: once Claude quits there, the pane is a terminal. To show the
  agent what one printed, **Send to the agent** (⌥⌘↩, the tab menu or "↩ to agent" on the drawer)
  pastes its selection, or its last 60 lines, into the agent's prompt, unsent. Tabs never reorder
  by themselves: move one with ⌥⇧⌘← / → or its right-click menu. Everything running is also listed
  under its workstream in the middle column. **Processes** (scripts run from Overview, the setup
  install, merge, push + PR) keep their tab when they end: ▶ running with the ports they listen on,
  ✓ done or ✗ with the exit code.
- **Needs you** (top of Projects): agents waiting for permission, asking a question (their last
  message ends with "?" or uses AskUserQuestion), finished, or idle with the cache about to expire.
  cmd-j jumps to the first. The Dock badge counts the first two kinds. An idle agent with 20k+
  tokens of context gets a toast 5 min (1 h cache) or 1 min (5 min cache) before expiry.
- **Keys** (only while this layout shows; `keys/pqmultiplexer.json`, merged by install.sh):

  | Keys | Does |
  |---|---|
  | ⌘1-⌘9 | tab N of the lane with the keyboard (an agent or the pinned terminal focused: agents; a terminal: terminals) |
  | ⌥⌘1-⌥⌘9 | workstream N of the shown project (the number shows on the selected or hovered row; ⌃N likewise for projects) |
  | ⌃1-⌃9 | project N in the Projects list |
  | ⌘] / ⌘[ | next / previous workstream |
  | ⌥⌘] / ⌥⌘[ | next / previous project |
  | ⇧⌘] / ⇧⌘[, ⌃Tab / ⌃⇧Tab | next / previous tab in the lane |
  | ⌥⇧⌘→ / ⌥⇧⌘← | move the tab right / left in its lane (the order is yours; nothing else moves it) |
  | ⌘E | keyboard to the next of: agent, terminals column, drawer |
  | ⌃` | fold / unfold the drawer (the agent's pinned terminal); nothing pinned: a new shell there |
  | ⌘\\ | show / hide the terminals column |
  | ⌥⌘↩ | send the focused terminal (else the pinned one, else the column's) to the agent: its selection, else its last 60 lines, pasted into the agent's prompt as a draft for your question |
  | ⇧⌘O / A / T / R / G / E | Overview, Work on an agent, Work on a terminal, Review, Changes (git), Files |
  | ⌘T | new agent or terminal, in the lane with the keyboard |
  | ⌘W | close the tab with the keyboard, whatever it is (agent, terminal, drawer); not the workstream |
  | ⌘P, then ⌘1-⌘9 | Go to…: type to filter tabs; ⌘N jumps to the Nth tab listed |
  | ⌘J | jump to the agent that needs you |
  | ⌘F | on an agent: Claude's transcript search (type, Enter; Esc to leave); on a plain terminal: Herdr's Find |
  | ⌘G / ⌥⌘G | on an agent: next / previous search match (Enter first runs a query still being typed); on a plain terminal: back to Herdr's Find bar, where Enter / Shift+Enter move |

  A number with nothing behind it does nothing.
- **Ports**: each linked worktree gets 10 ports from 4100-8990 (stable per path):
  `PQMUX_PORT_BASE`, `PORT`, and `COMPOSE_PROJECT_NAME=<repo>-<worktree>` in its agents (set by
  sclaude) and terminals (set by the mod).
- **Handoffs**: `pqmux-history handoff` (SessionEnd and PreCompact hooks) writes an automatic note:
  last requests, last reply, commits, uncommitted files. The `handoff` skill (`/handoff`) has the
  agent write decisions, failures and next steps. The SessionStart hook gives the next session in
  the same workstream the newest note. Overview shows it with "Ask agent for a handoff".
- **Search all projects**: `pqmux-history --all list <words>`.

## Other pieces

- Overview view (click a workstream): README, discovered scripts (package.json, Makefile,
  justfile, Taskfile, pyproject, deno, cargo, go, compose, scripts/ and bin/) with ▶ Run in a new
  terminal, the workstream's past sessions.
- Right-click menus: this mod is the layout's `terminal_menu`, and panel rows/tabs open the same
  menu (`props.menu`: project, workstream, agent, terminal).
- Project icons: the best favicon/apple-touch-icon/logo within 4 levels of the repo, cached
  (ICO converted to PNG) in `~/.config/herdr-app/cache/pqmux-icons/` (re-checked every 6 h).

## License

MIT
