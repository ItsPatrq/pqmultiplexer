# PqMultiplexer

A layout and panel mod for the [Herdr](https://herdr.dev) desktop app (macOS), built around
Claude Code: **Projects | Workstreams | Overview / Work / Review / Changes / Files**,
with prompt-cache expiry everywhere, a "needs you" queue, review-and-comment, per-project session
history and handoff notes for the next agent. See [RECIPE.md](RECIPE.md) for what it looks like
and does.

![PqMultiplexer: Work view with projects, workstreams, what needs you, an agent and its terminals beside it](preview.png)

| Overview | Review |
| --- | --- |
| ![Overview: task, ports, setup, scripts, history and README of a workstream](docs/screenshots/overview.png) | ![Review: the workstream's diff against main, with comment, merge and PR actions](docs/screenshots/review.png) |

The pictures show demo data, rendered by a simulator of the app.

What changed in each version, with pictures: [CHANGELOG.md](CHANGELOG.md).

- Project = a git repo under `~/Dev` (configurable).
- Workstream = a git worktree at `<repo>.worktrees/<name>` on branch `feat/<name>` (the main
  checkout is `main`); one app tab.
- Agent tabs = Claude Code sessions in the workstream, each with a prompt-cache timer. Started
  with `~/.local/bin/sclaude` when you have such a sandbox wrapper, else `claude`.
  Right-click an agent (its tab, its row or the chat) > **Restart with sandbox access…** opens one more file
  or folder to it: same conversation, for that run only. It suggests the paths the sandbox blocked
  lately, or the path you selected in the chat. Needs a wrapper that takes `--allow-read PATH` and
  `--allow-write PATH`.
- Terminal tabs = shells and scripts in the workstream.

## Install

Needs Herdr.app, Claude Code, git and python3 (macOS's is fine); `gh` for PRs.

```sh
git clone https://github.com/ItsPatrq/pqmultiplexer && cd pqmultiplexer
./install.sh --claude        # without --claude: no skills/hooks in ~/.claude
herdr-app do layout.switch --name pqmultiplexer
```

`install.sh` copies `layouts/`, `mods/pqmultiplexer`, `themes/pqglass.json` into
`~/.config/herdr-app`, builds `pq-files` / `pq-changes` from Herdr's own Files and Changes (so
they follow the selected workstream) and `pq-picker` from its Go to… (⌘1-⌘9 pick a tab), installs `bin/pqmux-history` to `~/.local/bin`, binds the keys below,
and with `--claude` adds the `project-history` and `handoff` skills plus SessionStart /
SessionEnd / PreCompact hooks to `~/.claude/settings.json` (backup kept). It never overwrites
your files unless you pass `--force`. `--link` symlinks the mod for development.

Settings (optional), `~/.config/herdr-app/pqmultiplexer.json`:
`{"roots": ["~/Dev"], "scan_depth": 2, "branch_prefix": "feat/", "default_ttl": 300, "only_roots": false}`
(`only_roots`: hide Claude sessions outside the roots, e.g. for screenshots).

## Model, context and usage from Claude's status line

The panel shows the shown agent's model and effort right under its prompt (in the pinned
terminal's header when one is pinned), its context use
beside the agent tabs, and the account's 5-hour and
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
- **Workstream rows** show ±uncommitted ↑ahead ↓behind, "review" once work is committed and not merged,
  "merged" after that (the menu then offers Finish: remove worktree, delete branch), the pull request
  or CI, and the branch only when it isn't `feat/<name>`.
- **Review** view: the branch against its base (from the fork point, uncommitted and new files
  included). Click a line to comment, or use the keys: ↑↓ line, ←→ file, ↩ comment; "Send N
  comments to agent" (⌘↩) types them all as one message into the workstream's agent. An agent that
  waits for a permission or an answer gets nothing typed into it: it is shown instead. Also: ask a
  fresh agent to review (read-only prompt), merge into the base (m), push and open a PR (p); both
  ask first, and say when something is uncommitted, still running or red in CI. A merge that stops with conflicts, or a
  push that fails, says so in a bar with what to do next (undo and let the agent resolve it, try
  again, show the output). On `main` it shows the uncommitted changes, and "Push main" when main is ahead
  of its remote (also offered right after a merge). The Review tab counts the changed files.
- **Work** view: Claude sessions on the left, terminals in a column on the right, each with its own
  tab lane (AGENTS over the session, TERMINALS at the top of the column). The lane with the keyboard
  is lit and its tabs are numbered for ⌘1-⌘9; with many tabs a lane scrolls.
  - **Whose terminal**: each terminal belongs to one agent (the one shown when you opened it) or is
    **detached** (opened from the workstream: ❯ on its row, scripts, merge
    and push). The column shows the shown agent's terminals; "detached: ▶ dev ›" in its header
    switches to the others, "‹ agent's terminals" back. A closed agent's terminals become detached.
    "Move to …" in the right-click menu gives a terminal to another agent or to none.
  - **No terminals**: the column keeps its width and lists what changed in the workstream (files,
    commits, detached terminals); a click on a file opens it in Review.
  - **Finished setup**: the install terminal of a new workstream moves to Detached when it ends well.
  - **Pinned terminal**: each agent can pin one of its terminals under it, so a dev server or test
    run stays in view. ⌃` pins the terminal you type in (from the agent: a new one), then hides and
    shows it; "unpin" puts it back in the column. A terminal is listed in one place only.
  - **Processes** (scripts run from Overview, the setup install, merge, push) keep their tab when they
    end: ▶ running with the ports they listen on, ✓ done or ✗ with the exit code. "Run again" takes
    the place of the last run. One that fails out of sight gives a notice and a red ✗ on its agent's tab,
    on "detached" and on the folded columns' icons until you look.
  - **To the agent**: ⌥⌘↩, or "↩ to agent", pastes a terminal's selection, else its last 60 lines,
    into the agent's prompt, not sent.
  - Tabs never reorder by themselves: move one with ⌥⇧⌘← / → or its menu. Closing a tab where
    an agent works or a program runs asks first. An agent tab is a pane where Claude runs now: once
    Claude quits there, the pane is a terminal, and a notice offers to resume the session.
  - ⌘\ hides or shows the terminals column. Review and Changes keep it hidden (for the diff's width)
    unless you open it there.
- **Closing**: a working agent, one that waits for your answer and a running script ask first. After the
  last tab of a workstream closes you stay in it, on its Overview.
- **Since when**: under the agent, beside its model: "working for 4 min", "waiting for you for 12 min",
  "finished 12 min ago · took 8 min".
- **Marks**: "!" waits for your answer, orange dot is a cache about to expire or a review, red ✗ failed,
  green dot finished, green ✓ passed, spinner works.
- **Needs you** (top of Projects): agents waiting for permission, asking a question (their last
  message ends with "?" or uses AskUserQuestion), failed merges and pushes, finished agents, idle ones
  with the cache about to expire, and pull requests with failed checks or requested changes ("fix" asks
  the workstream's agent). ⌘J goes through them one by one, ⇧⌘J back to where you were. The Dock
  badge counts the first two kinds. With the left columns folded or
  hidden, an idle agent with 20k+ tokens of context also gets a notice 5 min (1 h cache) or 1 min
  (5 min cache) before expiry.
- **Keys** (only while this layout shows; `keys/pqmultiplexer.json`, merged by install.sh). ⌘/ or "?" in the top bar lists them in the app.

  | Keys | Does |
  |---|---|
  | ⌘1-⌘9 | tab N of the lane with the keyboard (an agent or the pinned terminal focused: agents; a terminal: terminals) |
  | ⌥⌘1-⌥⌘9 | workstream N of the shown project (the number shows on the selected row) |
  | ⌃1-⌃9 | project N in the Projects list |
  | ⌘] / ⌘[ | next / previous workstream |
  | ⌥⌘] / ⌥⌘[ | next / previous project |
  | ⇧⌘] / ⇧⌘[, ⌃Tab / ⌃⇧Tab | next / previous tab in the lane |
  | ⌥⇧⌘→ / ⌥⇧⌘← | move the tab right / left in its lane (the order is yours; nothing else moves it) |
  | ⌘E | keyboard to the next of: agent, terminals column (opens it when hidden), pinned terminal |
  | ⌃` | hide / show the agent's pinned terminal; nothing pinned: pin the terminal with the keyboard, from the agent a new shell |
  | ⌘\\ | show / hide the terminals column |
  | ⌥⌘↩ | send the focused terminal (else the pinned one, else the column's) to the agent: its selection, else its last 60 lines, pasted into the agent's prompt as a draft for your question |
  | ⇧⌘O / A / T / R / G / E | Overview, Work on an agent, Work on a terminal, Review, Changes (git), Files |
  | ⌘T | new agent or terminal, in the lane with the keyboard |
  | ⌘N | new workstream |
  | ⌘. | menu of the tab with the keyboard |
  | ⌘W, ⇧⌘W | close the tab with the keyboard (agent, terminal, pinned terminal); not the workstream |
  | ⌘P, then ⌘1-⌘9 | Go to…: type to filter tabs; the number picks from the list |
  | ⌘J / ⇧⌘J | next in "Needs you" / back to where the first ⌘J started |
  | ⌘B | hide / show the projects column |
  | ⌘/ | all keys |
  | ↑ ↓ ← → ↩ c ⌘↩ m p Esc | in Review: line, file, comment, send, merge, push, back to Work |
  | ↑ ↓ ↩ Esc | in Overview: script or session, its first button, back to Work |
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

- Overview view (⇧⌘O): README, discovered scripts (package.json, Makefile,
  justfile, Taskfile, pyproject, deno, cargo, go, compose, scripts/ and bin/) with Run / Stop /
  Show, the workstream's ended sessions, the newest handoff note.
- Right-click menus: this mod is the layout's `terminal_menu`, and panel rows/tabs open the same
  menu (`props.menu`: project, workstream, agent, terminal).
- Project icons: the best favicon/apple-touch-icon/logo within 4 levels of the repo, cached
  (ICO converted to PNG) in `~/.config/herdr-app/cache/pqmux-icons/` (re-checked every 6 h).

## License

MIT
