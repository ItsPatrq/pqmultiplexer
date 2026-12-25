# Changelog

Versions are git tags. Each has the same notes as a [release](https://github.com/ItsPatrq/pqmultiplexer/releases).

## v0.2.1 · 2026-12-25

New agents start reliably, and an agent can get more sandbox access for one run. [All code changes](https://github.com/ItsPatrq/pqmultiplexer/compare/v0.2.0...v0.2.1).

### Fixed

- **New agent opened a plain shell.** A question in `~/.zshrc` (such as oh-my-zsh's "Would you like to update?") kept Claude from starting in a new tab. Agents no longer start through your interactive shell.
- **New agent showed another project's agent first.** You now go straight to the right tab, which says "Starting the agent…" until the new one is ready.
- **A starting agent pulled you back.** If you go elsewhere while it starts, you stay there.

### New

- **Restart with sandbox access…** in an agent's right-click menu (its tab, its row or the chat) opens one more file or folder to it, read only or read and write. The same conversation restarts in the same place, and the access lasts for that run only. It suggests paths the sandbox blocked lately, or the path selected in the chat. Needs an `sclaude` wrapper that takes `--allow-read PATH` and `--allow-write PATH`.

### Changed

- When the only agent in a tab quits, its tab closes. A tab's first agent used to leave a shell behind.

### Known issues

- While you write the first comment on a branch with red CI, Review still shows two blue buttons.

## v0.2.0 · 2026-12-24

Ten rounds of UX review and fixes. Seven areas of the window changed. The daily flows, from starting work to finishing it, now show the next step, and most of them run by keyboard. [All code changes](https://github.com/ItsPatrq/pqmultiplexer/compare/v0.1.0...v0.2.0).

### What changed on screen

![The window now, with the changed areas numbered](docs/changelog/v0.2.0/areas.png)

<details><summary>How it looked before</summary>

![The window before](docs/changelog/v0.2.0/before.png)

</details>

<sub>Same demo data in both, drawn by a simulator.</sub>

| | Area | Before | Now |
|---|---|---|---|
| 1 | **Needs you** | Two lines per item. A click on one pulled its neighbours up under the pointer. | One line per item with its reason: permission, finished 11m, cache time, CI ✗, and now failed merges and pushes. The clicked row waits, dimmed, until the pointer leaves. Three to six rows high, so Projects stays put. |
| 2 | **Projects** | Status line cut off at the edge, one-letter tiles that look alike. | At most three facts, and the number of "need you" matches the list above. Two-letter coloured tiles, icons on grey so black ones show. |
| 3 | **Workstreams** | Branch, "active" and "new" badges repeated on every row. | Only "review", "merged" and pull request badges. Counts sit on the name line. Failed scripts are red, stopped ones grey. Every agent opens, also one that moved to its own worktree. |
| 4 | **View bar** | "Card" button, no help. | "Progress" for a working agent, <kbd>?</kbd> lists every shortcut, Review counts its changed files. |
| 5 | **Agent tabs** | The current title was cut, the second tab was pushed out. | The current tab keeps its title and scrolls into view, the others shrink. Every × is 24 px and always there. Meters shorten instead of the tabs. |
| 6 | **Under the prompt** | Model only. | Model, plus since when: working for, waiting for you for, finished 12 min ago and how long it took. |
| 7 | **Terminals column** | An agent without terminals left it empty. | Same width whatever agent shows. No terminals: it lists changed files and commits, a click opens Review. "Detached" says what runs there. Agents keep 640 px in a narrow window. |

### The flows now in place

#### Start new work

<kbd>⌘N</kbd>, name, task, <kbd>↩</kbd>. Then type.

| 1 | 2 | 3 |
| --- | --- | --- |
| ![Name and task in the column. ↩ creates. A draft survives a look elsewhere.](docs/changelog/v0.2.0/start-1.png) | ![Claude gets the task. Install starts beside it only once Claude is up, so your typing goes to Claude.](docs/changelog/v0.2.0/start-2.png) | ![Install went well: it moves to Detached by itself, and the column shows what changes.](docs/changelog/v0.2.0/start-3.png) |
| Name and task in the column. <kbd>↩</kbd> creates. A draft survives a look elsewhere. | Claude gets the task. Install starts beside it only once Claude is up, so your typing goes to Claude. | Install went well: it moves to Detached by itself, and the column shows what changes. |

#### Answer whoever waits

<kbd>⌘J</kbd> until the list is empty, <kbd>⇧⌘J</kbd> back.

| 1 | 2 |
| --- | --- |
| ![⌘J or a click opens the next one: permission, question, finished, red CI, failed merge.](docs/changelog/v0.2.0/answer-1.png) | ![Answer in place. The next ⌘J goes on, across projects. ⇧⌘J returns to where you began.](docs/changelog/v0.2.0/answer-2.png) |
| <kbd>⌘J</kbd> or a click opens the next one: permission, question, finished, red CI, failed merge. | Answer in place. The next <kbd>⌘J</kbd> goes on, across projects. <kbd>⇧⌘J</kbd> returns to where you began. |

#### Review, merge, finish

<kbd>⇧⌘R</kbd>, comment, <kbd>⌘↩</kbd>, <kbd>m</kbd>, Push main, Finish.

| 1 | 2 | 3 |
| --- | --- | --- |
| ![↑↓ to a line, ↩ to comment, ⌘↩ sends all comments to the agent.](docs/changelog/v0.2.0/review-1.png) | ![Merge asks in the panel and says why to wait: red CI, uncommitted changes, an agent still working.](docs/changelog/v0.2.0/review-2.png) | ![Merged. Finish is the one blue button, Push main sits beside it and keeps you here.](docs/changelog/v0.2.0/review-3.png) |
| <kbd>↑↓</kbd> to a line, <kbd>↩</kbd> to comment, <kbd>⌘↩</kbd> sends all comments to the agent. | Merge asks in the panel and says why to wait: red CI, uncommitted changes, an agent still working. | Merged. Finish is the one blue button, Push main sits beside it and keeps you here. |

#### When something fails

The bar in Review says what happened and what to do.

<img src="docs/changelog/v0.2.0/fail-1.png" width="560" alt="Conflict: undo and let the agent resolve it on its own branch, or undo, or read the output. A failed push offers Try again and Ask agent. Both stay in &quot;Needs you&quot; until handled.">

Conflict: undo and let the agent resolve it on its own branch, or undo, or read the output. A failed push offers Try again and Ask agent. Both stay in "Needs you" until handled.

#### Close without losing anything

<kbd>⌘W</kbd> closes the tab you type in.

| 1 | 2 |
| --- | --- |
| ![A working agent, a waiting agent and a running script ask first. Remove worktree and Close project count what would end.](docs/changelog/v0.2.0/close-1.png) | ![After the last tab you stay in that workstream, on its Overview. An agent that quits by itself offers Resume.](docs/changelog/v0.2.0/close-2.png) |
| A working agent, a waiting agent and a running script ask first. Remove worktree and Close project count what would end. | After the last tab you stay in that workstream, on its Overview. An agent that quits by itself offers Resume. |

#### Run a script

<kbd>⇧⌘O</kbd>, <kbd>↑↓</kbd>, <kbd>↩</kbd>.

<img src="docs/changelog/v0.2.0/script-1.png" width="560" alt="Run keeps you on Overview. Run again reuses the same tab and pin. A failure out of sight gives one notice and a red ✗ on its agent. ⌃` pins a terminal under the agent.">

Run keeps you on Overview. Run again reuses the same tab and pin. A failure out of sight gives one notice and a red ✗ on its agent. <kbd>⌃&#96;</kbd> pins a terminal under the agent.

#### Work with folded columns

<kbd>⇤</kbd> folds, a hover opens.

<img src="docs/changelog/v0.2.0/rails-1.png" width="560" alt="Icons carry the same marks as the lists and stay clickable. The top bar names project and workstream. All shortcuts work folded.">

Icons carry the same marks as the lists and stay clickable. The top bar names project and workstream. All shortcuts work folded.

### Changes

**Needs you**

- **New:** Failed merges and pushes are items until dismissed
- **New:** ⇧⌘J goes back to where the first ⌘J began
- **New:** How long ago an agent finished
- **Changed:** One 28 px line per item, reason at the right, full text in the tooltip
- **Changed:** Comments and fixes are never sent to an agent that waits for a permission; it is shown instead
- **Changed:** A clicked row stays in place, dimmed
- **Fixed:** ⌘J skipped pull requests
- **Fixed:** Merged branches still asked for a CI fix
- **Fixed:** The list always took six rows of space in the real app

**Agents**

- **New:** Since when it works, waits or is finished, under the prompt
- **New:** Resume in the notice of an agent that quit by itself
- **Changed:** Closing a working agent asks, a waiting one too
- **Changed:** ⌘W keeps the keyboard in its lane: the next tab takes over
- **Fixed:** An agent in a worktree inside the repo could not be opened
- **Fixed:** Closing the only agent threw you into another workstream
- **Fixed:** The current tab was cut off with four or more agents

**Terminals and scripts**

- **New:** Changed files and commits when an agent has no terminals
- **New:** Move a terminal to another agent or to Detached
- **New:** Notice when a script fails out of sight
- **Changed:** A rerun takes the last run's tab, agent and pin
- **Changed:** ⌃` pins the terminal you type in, then folds and unfolds it
- **Changed:** A finished install moves to Detached
- **Changed:** The column keeps its width whatever agent shows

**Review**

- **New:** Works on main: uncommitted changes, comments, send
- **New:** Whole panel by keyboard
- **New:** Bars for conflicts and failed pushes with the next step
- **New:** Push main after a merge
- **Changed:** Merge, push and remove always ask, in the panel, with the reasons
- **Changed:** Comments survive a reload; removed lines take comments
- **Fixed:** A half-written comment lost the keyboard

**Workstreams and projects**

- **New:** ⌘N form with Create and Cancel; errors show under the name
- **New:** Finish: closes what runs, removes the worktree, deletes the branch
- **Changed:** The form belongs to its project and keeps the draft
- **Changed:** Every agent and terminal starts at the root of its worktree
- **Fixed:** New project: Create did not work by click or Enter in every field
- **Fixed:** Typing right after Create went into the install terminal
- **Fixed:** A long project name pushed "+" out of sight

**Look and words**

- **Changed:** One mark, one meaning: ! waits for an answer, orange dot cache or review, red ✗ failed, green dot finished
- **Changed:** One blue button: the next step
- **Changed:** One word per thing: agent, terminal, script, detached
- **Changed:** Brighter dim text, targets of 24 px and more
- **Changed:** Fewer notices: "Added", "Finished", "Removed" are gone
- **New:** ⌘/ or ? shows all shortcuts; menus show theirs

### New shortcuts

| Keys | Does |
|---|---|
| <kbd>⌘N</kbd> | New workstream |
| <kbd>⌘.</kbd> | Menu of what you type in |
| <kbd>⌘/</kbd> | All shortcuts |
| <kbd>⇧⌘W</kbd> | Close, same as ⌘W |
| <kbd>⇧⌘J</kbd> | Back to before ⌘J |

### Upgrade

In your clone of this repo:

```sh
git pull
./install.sh --force          # replaces the layout, mod and theme; add --link if you linked the mod
herdr-app do layout.switch --name main && herdr-app do layout.switch --name pqmultiplexer
```

`--force` overwrites edits you made to the installed layout, mod or theme. Your own key bindings stay, and the five new ones are added where the key is free.

### Known issues

- While you write the first comment on a branch with red CI, Review shows two blue buttons.

## v0.1.0 · 2026-12-21

The first numbered version: everything up to agent-owned terminals, session history and handoff notes.
