---
name: handoff
description: Write a handoff note for the next session in this workstream - decisions and why, what failed, current state, next steps. Use when the person says they are done, stopping, switching, or asks for a handoff; before stopping after substantial work; or before a /compact.
---

# Handoff note

The next Claude session in this workstream (same worktree) gets the newest note at start,
through the pqmux-history SessionStart hook. An automatic note (prompts, last reply, git
state) is written at session end anyway; yours adds what a transcript can't show: why.

1. Get the file name: `pqmux-history handoff-path` (prints
   `<repo>/.git/pqmux/handoffs/<workstream>-<stamp>.md`; .git is never committed).
2. Write it with the sections below. Short, concrete, under 60 lines. Name files,
   functions, commands, branch names, PR links. No narrative of the session.
3. Tell the person the path in one line.

```markdown
# Handoff · <workstream> · <YYYY-MM-DD HH:MM>

## Goal
What this workstream is for, in one or two sentences.

## State
Done / in progress / not started. Branch, last commit, pushed or not, PR, tests passing or not.

## Decisions (and why)
- Chose X over Y because ... (only decisions a newcomer might undo by accident)

## Tried and failed
- Approach, why it failed, so nobody retries it.

## Next steps
1. The very next concrete action.

## Gotchas
Sandbox walls hit, flaky tests, env quirks, ports in use.

## Lessons for CLAUDE.md (proposals)
Durable rules worth keeping for every future session. Don't edit CLAUDE.md yourself;
list them here and ask the person.
```

Rules:
- Facts you verified, not guesses. Mark anything unverified.
- One note per stop. Don't edit older notes; write a new one.
- If nothing substantial happened, say so and skip writing.
