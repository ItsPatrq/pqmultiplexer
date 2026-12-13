# Ideas for PqMultiplexer (research, 2026-12-13)

Built on 2026-12-13: A1 review view, A2 attention queue, A3 ports, A4 worktree setup, A5 task-first,
A6 stages + finish, B7 handoff notes, B9 search all projects, C12 expiry toasts, C13 cost in
History, E Dock badge and cmd-j. Not built: B8 promote-to-CLAUDE.md button (the handoff note has a
"Lessons" section instead), B10 decision log, C11 cache-break causes, per-project accent, split view.

Gathered from herdr's issue tracker (herdrdev/herdr), comparable tools (Conductor, Claude Squad,
cmux, Agent Deck, Vibe Kanban, Cline Kanban, Nimbalyst/Crystal) and Claude Code practice write-ups.
Ranked by value for one person running Claude Code across private repos.

## A. Workflow gaps (highest value)

1. **Review before merge, in the app.** The common bottleneck in every write-up is review, not
   generation. Add a "Review" view per workstream: `git diff main...feat/x` file list + diff,
   inline comments that are sent back to that workstream's agent as one message (Conductor's best
   feature), and buttons: "Ask an agent to review" (spawn a reviewer Claude with the diff),
   "Merge into main" (fast-forward or squash, one at a time), "Open PR" (gh).
2. **Attention queue.** One list of agents that need you (blocked > done > idle-with-warm-cache),
   oldest first, with a key to jump to the next one (cmux's Cmd+Shift+U "jump to latest unread").
   Herdr already reports blocked/done; put it at the top of Projects and in the Dock badge/toast.
3. **Runtime isolation per workstream.** Worktrees isolate files only; agents still collide on
   ports, Docker Compose names, databases (herdr #6241, closed as a feature request). Per
   workstream: a port block (e.g. 3000+10·n) exported as `PORT`/`PQMUX_PORT_BASE`, a unique
   `COMPOSE_PROJECT_NAME`, optional DB suffix; set in the terminals/agents we launch. Show the
   ports in the Overview.
4. **Worktree setup on create.** New worktrees lack `.env`, `node_modules`, venvs. On "+":
   copy files listed in `.worktreeinclude` (Claude Code's convention), then run the project's
   install script found by the overview scan (pnpm install / uv sync), in a terminal tab.
5. **Task first, then workstream.** Kanban-style tools start from a written task (title, goal,
   acceptance), and the task becomes the agent's first message. Add "New workstream" with a
   task field: creates the worktree, starts Claude with the task as its first prompt
   (`tab.new {task}`), stores it in the registry so History shows *why* the workstream exists.
6. **Finish = clean up.** Workstream lifecycle: active → in review → merged → archived. After
   merge: offer remove worktree + delete branch; keep its sessions in History (already kept).

## B. Memory and handoff (builds on pqmux-history)

7. **Handoff note on stop.** Community pattern: a Stop/PreCompact hook (or `/handoff` skill)
   rewrites `HANDOFF.md`-style state: what's done, what failed, decisions + why, next steps.
   Store it per session in `.git/pqmux/sessions/<id>.handoff.md`, show it in History, and inject
   the newest one for the workstream at SessionStart (alongside the session list).
8. **Lessons file, curated.** Durable facts belong in CLAUDE.md (keep it short, under ~200 lines);
   volatile state in handoffs. Add "Promote to CLAUDE.md" on a handoff line, so lessons move up
   deliberately instead of piling up.
9. **Search across all projects** (`pqmux-history --all list <words>`), and a palette entry for it.
10. **Decision log view.** Pull "decided"/"because" passages from logs into a per-project list.

## C. Prompt cache (the timer is the start)

11. **Warn before cache-breaking actions.** A cache miss comes from: idle past TTL, switching model,
    toggling fast mode, editing CLAUDE.md/skills/MCP mid-session (prefix changes), /compact.
    Show a hint on the agent tab when one happened ("cache rebuilt: model switch").
12. **Expiry nudge.** Toast at 5 min (1 h TTL) / 1 min (5 min TTL) before expiry for agents idle
    with a large context ("send now or let it go"), plus a "let it expire" dismiss.
13. **Cost per session/workstream** from the transcript (`cost-state`), next to the cache text.

## D. Herdr-specific fixes and risks seen in the tracker

- AskUserQuestion is sometimes reported idle instead of blocked (#6421, #6393, #5593): our
  attention queue should also treat "idle, last message is a question" as needing you.
- Claude `/restart` leaves the pane on its old session id (#6337): our transcript lookup already
  follows the newest transcript; keep that.
- `<mod>.<command>` fails when the mod has no shown copy (#6422): don't rely on mod commands from
  keys while a panel is hidden.
- Full pane listings can block the main thread on macOS (#6122): keep `hc get` polling light
  (we call it per Claude terminal every 3 s; batch or slow down when many agents run).
- Worktree actions can resolve to the wrong repo when spaces share a checkout (#5496, #3214):
  we key workstreams by path, not by space; keep it that way.

## E. Polish

- Keyboard: ⌘1..9 projects, ⌥1..9 workstreams, ⌘J next agent needing attention, ⌘K palette
  entries for every pqmux action.
- Dock badge with the number of blocked agents; system notification names project + workstream.
- Per-project accent from its icon's dominant color.
- Split view option (agent | terminal side by side) as a fifth view.

## Sources

- herdr issues: https://github.com/herdrdev/herdr/issues/6241, /6421, /6393, /5593, /6337, /6422, /6122, /5496, /3214
- Parallel agents with worktrees: https://www.mindstudio.ai/blog/parallel-ai-coding-agents-git-worktrees ,
  https://blog.restatolabs.com/claude-code-git-parallel-workflows/ ,
  https://nimbalyst.com/blog/git-worktrees-for-ai-coding-agents-complete-guide/
- Tool comparisons: https://dev.to/gabrielanhaia/conductor-vs-claude-squad-vs-hermes-ide-3-worktree-managers-for-parallel-agents-4818 ,
  https://omniscio.com/compare/conductor-vs-claude-squad , https://crystl.dev/blog/best-ai-agent-orchestration-tools/
- cmux / attention: https://cmux.com/ , https://productimpossible.com/articles/terminal-multiplexers-coding-agents-2026/
- Kanban flow: https://github.com/BloopAI/vibe-kanban , https://docs.cline.bot/kanban
- Handoff pattern: https://github.com/anthropics/claude-code/issues/11455 ,
  https://dev.to/devforgedev/the-one-file-that-makes-claude-code-sessions-actually-persistent-48n2 ,
  https://weihaoqu.github.io/learnAIDoc/wiki/claude-code-handover-skill/
- Prompt caching: https://code.claude.com/docs/en/prompt-caching ,
  https://claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything
