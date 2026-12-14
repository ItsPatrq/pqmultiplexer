// PqMultiplexer: Projects | Features | Sessions (Terminal / Changes / Files) for Claude Code.
//   project = a git repo under ~/Dev            -> one space (named after the repo)
//   workstream = a worktree + branch (main = repo) -> one tab in that space, named after it
//   session = a Claude Code terminal            -> a pane in that tab (right side)
// props.panel: "brand" | "spacer" | "projects" | "features" | "sessions" | "overview" | "empty-*"
// Data: pqmultiplexer.py (beside this file). The projects copy polls Claude sessions and shares
// them as shared("pqmux.sessions"); the other panels read that.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextView } from "gpui-base";
import { agents, checking, closeOverlay, exec, readTextFile, watchFolder, focused, home, layout, nextCommand, notify, openOverlay, panes, props, run, setBadge, setShared, settings, shared, spaces, theme, window } from "herdr";

// Homebrew's Python when present (Finder-launched apps don't get the shell's PATH), else macOS's
let PY = "/opt/homebrew/bin/python3";
const helper = () => `${home()}/.config/herdr-app/mods/pqmultiplexer/pqmultiplexer.py`;
// Agents start with ~/.local/bin/sclaude (a sandbox wrapper) when it exists, else plain `claude`
let AGENT = null;
const claudeArgv = () => AGENT || [`${home()}/.local/bin/sclaude`];
// settings (~/.config/herdr-app/pqmultiplexer.json): only_roots hides sessions outside the roots
let ONLY_ROOTS = false;
async function detectTools() {
  try { ONLY_ROOTS = !!JSON.parse(await readTextFile(`${home()}/.config/herdr-app/pqmultiplexer.json`)).only_roots; } catch (e) {}
  const ok = async (p) => { try { return (await exec("/bin/test", ["-x", p])).code === 0; } catch (e) { return false; } };
  if (!(await ok(PY))) PY = "/usr/bin/python3";
  AGENT = (await ok(`${home()}/.local/bin/sclaude`)) ? [`${home()}/.local/bin/sclaude`] : ["claude"];
}
const HC = () => `${home()}/.local/bin/herdr-core`;
const HIST = () => `${home()}/.local/bin/pqmux-history`;
const sq = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;   // shell single-quote

async function call(...args) {
  try {
    const r = await exec(PY, [helper(), ...args], { timeout: 60000 });
    return JSON.parse(r.stdout || "null");
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- model helpers
const within = (p, base) => !!p && !!base && (p === base || p.startsWith(base + "/"));
const base = (p) => (p || "").split("/").filter(Boolean).pop() || p;

function projectOf(path, roots) {
  // a worktree at <root>.worktrees/<name> belongs to <root>
  let best = null;
  for (const r of roots) {
    if ((within(path, r) || within(path, r + ".worktrees")) && (!best || r.length > best.length)) best = r;
  }
  return best;
}

function spaceFor(root) {
  const name = base(root);
  const cands = spaces().filter((s) => s.machine == null && (within(s.folder, root) || within(s.folder, root + ".worktrees")));
  return cands.find((s) => s.name === name) || cands[0] || null;
}

function featureOf(cwd, feats) {
  let best = null;
  for (const f of feats) if (within(cwd, f.path) && (!best || f.path.length > best.path.length)) best = f;
  return best;
}

function tabsFor(space, feat, feats) {
  if (!space) return [];
  const byName = space.tabs.filter((t) => t.name === feat.name);
  if (byName.length) return byName;
  const names = new Set(feats.map((f) => f.name));
  return space.tabs.filter((t) => !names.has(t.name) &&
    panes().some((p) => p.tab === t.id && p.terminal && featureOf(p.cwd, feats) === feat));
}

// ---------------------------------------------------------------- cache view
function cacheKind(s, now, status) {
  if (status === "working") return ["live", null];
  if (status === "shell") return ["shell", null];
  if (!s || !s.last_api) return ["new", null];
  const rem = s.last_api + s.ttl - now;
  if (rem <= 0) return ["cold", rem];
  return [rem <= (s.ttl >= 3600 ? 300 : 60) ? "warning" : "warm", rem];
}

function dur(sec) {
  sec = Math.max(0, Math.floor(sec));
  if (sec >= 600) {
    const m = Math.floor(sec / 60);
    return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}m`;
  }
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function cacheText(kind, rem) {
  if (kind === "live") return "live";
  if (kind === "shell") return "shell";
  if (kind === "new") return "new";
  if (kind === "cold") return "cold";
  return dur(rem);
}

// the longer form for rows with room: what the cache does and until when
function cacheLong(kind, rem, s, now) {
  if (kind === "live") return "working · cache refreshing";
  if (kind === "shell") return "waiting for a shell command";
  if (kind === "new") return "no cache yet";
  if (kind === "cold") return s?.last_api ? `cache expired ${ago(s.last_api + s.ttl, now)} ago` : "cache expired";
  const until = s?.last_api ? new Date((s.last_api + s.ttl) * 1000).toTimeString().slice(0, 5) : "";
  return `cache ${dur(rem)}${until ? ` · until ${until}` : ""}`;
}
// the group's most urgent session (for its texts)
function groupPick(list, now) {
  let best = null, bestKey = Infinity;
  for (const x of list) {
    const [k, r] = cacheKind(x.s, now, x.status);
    const key = k === "live" ? -2 : k === "shell" ? -1 : k === "warning" || k === "warm" ? r : k === "cold" ? 1e9 : 2e9;
    if (key < bestKey) { best = x; bestKey = key; }
  }
  return best;
}

function kindColor(t, kind) {
  return { live: t.working, shell: t.working, warm: t.accent, warning: t.blocked, cold: t.dim, new: t.dim }[kind] || t.dim;
}

function ago(ts, now) {
  if (!ts) return "";
  const d = now - ts;
  if (d < 3600) return `${Math.max(1, Math.floor(d / 60))}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

// the group's most urgent cache: live, else the soonest-expiring warm one
function groupCache(list, now) {
  let pick = null;
  for (const { s, status } of list) {
    const [k, rem] = cacheKind(s, now, status);
    if (k === "live") return ["live", null];
    if (k === "shell") pick = ["shell", null];
    if ((k === "warm" || k === "warning") && (!pick || (pick[0] !== "shell" && rem < pick[1]))) pick = [k, rem];
  }
  if (pick) return pick;
  if (!list.length) return [null, null];
  // cold only if some session really had a cache; a session with no API call yet is "new"
  return list.some(({ s }) => s && s.last_api) ? ["cold", null] : ["new", null];
}

const RANK = { blocked: 0, done: 1, working: 2, shell: 3, idle: 4 };
function worst(statuses) {
  return statuses.filter(Boolean).sort((a, b) => RANK[a] - RANK[b])[0] || null;
}

function mark(t, status) {
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  if (status === "blocked") return slot.child(div().text_size(11).font_semibold().text_color(t.blocked).child("!"));
  // Claude's turn ended but a background shell command it started still runs: it carries on after
  if (status === "shell") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.dim).spin(2400));
  const dot = div().size(7).rounded_full();
  if (status === "done") return slot.child(dot.bg(t.done));
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return slot;
}

// which child the right-hand stack shows (layout() includes the person's clicks)
function activeView() {
  const find = (n) => {
    if (!n || typeof n !== "object") return null;
    if (n.id === "view") return n;
    for (const c of n.children || []) { const r = find(c); if (r) return r; }
    return null;
  };
  return find(layout())?.active || "terminal";
}

// VS Code on the shown workstream: the git top level of the focused terminal's folder
function openVSCode(cx) {
  const f = focused();
  const space = spaces().find((s) => s.active);
  const cwd = f?.cwd || space?.folder || home();
  cx.spawn(async () => {
    let dir = cwd;
    try {
      const r = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
      if (r.code === 0 && r.stdout.trim()) dir = r.stdout.trim();
    } catch (e) {}
    try {
      const r = await exec("open", ["-a", "Visual Studio Code", dir]);
      if (r.code !== 0) notify({ title: "VS Code didn't open", body: r.stderr.trim(), level: "error" });
    } catch (e) {
      notify({ title: "VS Code didn't open", body: String(e), level: "error" });
    }
  });
}

// which project a tab belongs to: its panes' folders, or its Claude sessions' working folders
function tabProject(tabId, roots) {
  for (const x of liveSessions()) if (x.a.tab === tabId) { const r = projectOf(x.cwd, roots); if (r) return r; }
  for (const p of panes()) if (p.tab === tabId && p.cwd) { const r = projectOf(p.cwd, roots); if (r) return r; }
  return null;
}
// show a project everywhere: its space, else the space of a Claude working in it; else the
// right side shows "nothing open" for it (sync handles that)
// Shows the project's open Claude session, wherever it runs (busiest first: working, asking,
// warm cache, then idle); with none open, the project's Overview.
function selectProject(root) {
  setShared("pqmux.project", root);
  // back to the workstream and view that were open here last
  const last = (shared("pqmux.lastws") || {})[root];
  const [lsp, ltb] = last ? wsTab(last) : [null, null];
  // ... unless that was the Agent view of a tab without an agent while one works in this project
  // elsewhere (e.g. started in another space): then show that agent, below
  const lv = lastView(last) || "agent";
  const agentElsewhere = ltb && lv === "agent" && !tabPanes(ltb.id).agents.length
    && liveSessions().some((l) => projectOf(l.cwd, shared("pqmux.roots") || [root]) === root);
  if (ltb && !agentElsewhere) {
    setShared("pqmux.ws", last);
    goTab(lsp, ltb, lv, last);
    return;
  }
  const roots = shared("pqmux.roots") || [root];
  const now = Date.now() / 1000;
  const score = (l) => (l.status === "working" ? 3 : l.status === "blocked" ? 2 : 0)
    + (l.s?.last_api && now - l.s.last_api < (l.s.ttl || 300) ? 1 : 0);
  const x = liveSessions().filter((l) => projectOf(l.cwd, roots) === root).sort((a, b) => score(b) - score(a))[0];
  const space = spaceFor(root);
  const busy = Boolean(x);
  // no Claude session open in the project: open its Overview
  const overview = () => { setShared("pqmux.view", "overview"); run("layout.select", { stack: "view", child: "overview" }); };
  if (!busy) { overview(); if (space) run("space.select", { id: space.id }); return; }
  // someone is busy: show that agent
  if (x.a.space) run("space.select", { id: x.a.space });
  if (x.a.tab) run("tab.select", { id: x.a.tab });
  run("agent.focus", { terminal: x.a.address });
  setShared("pqmux.view", "agent");
  run("layout.select", { stack: "view", child: "agent" });
}

function sessionsNow() {
  return shared("pqmux.sessions") || {};
}
// conversations a running Claude holds now, in Herdr or not (pqmultiplexer.py sessions -> _live,
// the same rule pqmux-history uses), plus resumes started in the last 30 s (the new agent takes a
// moment to show up). Never offered for resume.
function liveIds() {
  const ids = new Set(shared("pqmux.live") || []);
  const now = Date.now();
  for (const [id, at] of Object.entries(shared("pqmux.resuming") || {})) if (now - at < 30000) ids.add(id);
  return ids;
}

// terminals of a project running a program (rsync, a dev server...): not idle shells, not agents
const WRAPPERS = new Set(["caffeinate", "nohup", "time", "sudo", "env", "npx", "uvx"]);
function busyTerminals(root) {
  const sp = spaceFor(root);
  if (!sp) return [];
  const tabs = new Set(sp.tabs.map((x) => x.id));
  const agentPanes = new Set(agents().map((a) => a.pane));
  return panes().filter((p) => p.terminal && tabs.has(p.tab) && !agentPanes.has(p.pane) && !p.status
    && p.program && p.program.key !== "shell").map((p) => {
      // "caffeinate -i rsync -rt ..." -> rsync
      const words = (p.title || "").split(/\s+/).filter((w) => w && !w.startsWith("-"));
      const name = WRAPPERS.has(p.program.name) && words.length > 1 ? words.find((w) => !WRAPPERS.has(w)) || p.program.name : p.program.name;
      return { p, name };
    });
}

// ---------------------------------------------------------------- the left column (nav)
// cmd-b (keys.json layout:pqmultiplexer) or the button in the brand / workstreams header
function navHidden() {
  const n = findNode(layout(), "nav");
  return Boolean(n?.hidden);
}
function toggleNav() { run("layout.toggle", { id: "nav" }); }

// Auto-collapse: a window too narrow for Projects + Workstreams + the work area folds the two into
// rails (icons with status dots); hovering a rail opens both panels over the content (an overlay),
// leaving them closes it. pqmux.rails: "auto" (default) | "closed" (always rails) | "open" (never).
const RAIL = 56;
const MIN_WORK = 760;
const collapsed = () => Boolean(shared("pqmux.collapsed"));
const colWidth = (id) => findNode(layout(), id)?.size?.px || null;
// the open widths, as the panels measured themselves (layout() keeps the file's sizes, not drags)
function railWidths() {
  if (collapsed()) return shared("pqmux.railsaved") || { nav: 303, features: 450 };
  const m = shared("pqmux.colw") || {};
  return { nav: m.nav || colWidth("nav") || 303, features: m.features || colWidth("features-col") || 450 };
}
function setCollapsed(on) {
  if (on === collapsed()) return;
  if (on) {
    setShared("pqmux.railsaved", railWidths());
    setShared("pqmux.collapsed", true);
    run("layout.resize", { id: "nav", px: RAIL });
    run("layout.resize", { id: "features-col", px: RAIL });
  } else {
    const w = railWidths();
    setShared("pqmux.collapsed", false);
    run("layout.resize", { id: "nav", px: w.nav });
    run("layout.resize", { id: "features-col", px: w.features });
  }
}
function autoRails(vw) {
  if (!vw) return;
  const mode = shared("pqmux.rails") || "auto";
  const w = railWidths();
  const need = (navHidden() ? 0 : w.nav) + w.features + MIN_WORK;
  const want = mode === "closed" ? true : mode === "open" ? false : collapsed() ? vw < need + 40 : vw < need;
  if (want !== collapsed()) setCollapsed(want);
}
function setRailMode(mode) {
  setShared("pqmux.rails", mode);
  if (mode === "closed") setCollapsed(true);
  if (mode === "open") setCollapsed(false);
}
// a rail's own panel as it is when open, above the content where the rail sits:
// "projects" (brand + Projects) at the left edge, "features" (Workstreams) right of the Projects rail
function openFlyout(kind) {
  const w = railWidths();
  const x0 = kind === "projects" || navHidden() ? 0 : RAIL;
  const width = kind === "projects" ? w.nav : w.features;
  const blk = (id, panel, px) => ({ id, type: "block", ...(px ? { size: { px } } : {}),
    content: { mod: "pqmultiplexer", props: { panel, flyout: true, x0, width, main: panel === kind } } });
  const col = kind === "projects"
    ? { id: "fly-col", type: "column", children: [blk("fly-brand", "brand", 44), blk("fly-projects", "projects")] }
    : { id: "fly-col", type: "column", children: [blk("fly-top", "spacer", 44), blk("fly-features", "features")] };
  return openOverlay({ layout: col, kind: "popup", at: { x: x0, y: 0 }, width, height: 1 });
}
const sidebarIcon = (t, id, tip) => div().id(id).flex_none().px(6).py(2).rounded(5).cursor_pointer()
  .text_size(13).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .on_click(() => toggleNav()).child("◧");
const iconBtn = (t, id, tip, glyph, fn) => div().id(id).flex_none().px(6).py(2).rounded(5).cursor_pointer()
  .text_size(13).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .on_click(fn).child(glyph);

// ---------------------------------------------------------------- one-shot requests
// Shared state outlives reloads and restarts, so a request ("start this project's agent", "delete
// this conversation") is posted with a time and taken once: read, cleared, dropped when stale.
function post(key, value) { setShared(key, { ...value, at: Date.now() }); }
function take(key, maxAge) {
  const v = shared(key);
  if (!v) return null;
  setShared(key, null);
  return Date.now() - (v.at || 0) <= maxAge ? v : null;
}

// ---------------------------------------------------------------- pull requests and CI (gh)
// shared("pqmux.prs") = {root: {branches: {branch: pr}, main: {state, url}, worktrees}} from
// pqmultiplexer.py prs (the projects panel loads it for the shown project and busy ones)
function prOf(root, branch) {
  const p = (shared("pqmux.prs") || {})[root];
  return branch && p?.branches ? p.branches[branch] || null : null;
}
function prChip(t, pr) {
  if (!pr) return null;
  const c = pr.checks?.state;
  if (pr.state === "MERGED") return [`#${pr.number} merged`, t.done, "Pull request merged"];
  if (pr.state === "CLOSED") return [`#${pr.number} closed`, t.dim, "Pull request closed without merging"];
  if (c === "fail") return [`#${pr.number} ✗ CI`, t.blocked, `Checks failed: ${(pr.checks.failed || []).join(", ")}`];
  if (pr.review === "CHANGES_REQUESTED") return [`#${pr.number} changes asked`, t.blocked, "A reviewer asked for changes"];
  if (c === "pending") return [`#${pr.number} …`, t.working, "Checks running"];
  if (pr.review === "APPROVED") return [`#${pr.number} ✓ approved`, t.done, `Approved${c === "pass" ? ", checks pass" : ""}`];
  if (c === "pass") return [`#${pr.number} ✓`, t.done, "Checks pass"];
  return [`#${pr.number}${pr.draft ? " draft" : ""}`, t.muted, pr.draft ? "Draft pull request" : "Open pull request, no checks"];
}
function ciChip(t, ci) {
  if (!ci) return null;
  const [sign, col] = { fail: ["✗", t.blocked], pending: ["…", t.working], pass: ["✓", t.done] }[ci.state] || ["", t.muted];
  return [`CI ${sign}`, col, `${ci.branch} @ ${ci.sha}: ${ci.state === "fail" ? "failed: " + (ci.failed || []).join(", ") : ci.state}`];
}
// open PRs with failed checks or requested changes, and a red default branch: for "Needs you"
function prAttention(roots) {
  const all = shared("pqmux.prs") || {};
  const out = [];
  for (const root of roots) {
    const p = all[root];
    if (!p || p.error) continue;
    for (const [branch, pr] of Object.entries(p.branches || {})) {
      if (pr.state !== "OPEN") continue;
      const wt = (p.worktrees || {})[branch];
      const ws = wt ? wsOf(root, wt) : null;
      if (pr.checks?.state === "fail")
        out.push({ root, ws, pr, key: `${root}#${pr.number}ci`, why: `PR #${pr.number}: checks failed (${(pr.checks.failed || []).join(", ")})`,
          fix: `CI failed on pull request #${pr.number} (${pr.url}). Run \`gh pr checks ${pr.number}\`, read the failed logs with \`gh run view --log-failed\`, fix the cause, run the tests locally, then commit and push.` });
      else if (pr.review === "CHANGES_REQUESTED")
        out.push({ root, ws, pr, key: `${root}#${pr.number}rv`, why: `PR #${pr.number}: changes requested`,
          fix: `A reviewer asked for changes on pull request #${pr.number} (${pr.url}). Read the review with \`gh pr view ${pr.number} --comments\` and \`gh api repos/{owner}/{repo}/pulls/${pr.number}/comments\`, address each point, then commit and push.` });
    }
    if (p.main?.state === "fail") {
      const ws = { root, name: "main", path: root, branch: p.main.branch, main: true };
      out.push({ root, ws, pr: { url: p.main.url, title: `${p.main.branch} @ ${p.main.sha}` }, key: `${root}@main`,
        why: `${p.main.branch}: CI failed (${(p.main.failed || []).join(", ")})`,
        fix: `CI failed on ${p.main.branch} (${p.main.url}). Read the failed logs with \`gh run view --log-failed\`, find the cause, fix it on a branch, and tell me before pushing to ${p.main.branch}.` });
    }
  }
  return out;
}

// Claude terminals with their pane, agent status and cache info
function liveSessions() {
  const info = sessionsNow();
  const ps = panes();
  return agents().filter((a) => (a.app || "").startsWith("claude")).map((a) => {
    const p = ps.find((x) => x.pane === a.pane);
    // where Claude works now (from its transcript) when that is inside a project; else where it runs
    const roots = shared("pqmux.roots") || [];
    const work = (info[a.address]?.work_cwds || []).find((c) => projectOf(c, roots));
    const cwd = work || p?.cwd || info[a.address]?.cwd;
    const s = info[a.address];
    const status = s?.proc === "shell" && (a.status === "idle" || a.status === "done") ? "shell" : a.status;
    return { a, pane: p, s, status, cwd };
  }).filter((x) => !ONLY_ROOTS || projectOf(x.cwd, shared("pqmux.roots") || []));
}


// ---------------------------------------------------------------- agent / terminal tabs
// A workstream (app tab) holds panes. Agent panes show in the "agent" block (one at a time,
// chosen with agent.focus); shell panes show in the "terminal" block (its content is set to
// the chosen terminal with layout.set). The strip draws the tabs for both.
function shownTab() {
  const sp = spaces().find((s) => s.active);
  return sp?.tabs.find((x) => x.active) || null;
}
function tabPanes(tabId) {
  const like = new Set(shared("pqmux.agentlike") || []);
  const ag = agents();
  const byPane = new Set(ag.map((a) => a.pane)), byTerm = new Set(ag.map((a) => a.address));
  const ps = panes().filter((p) => p.tab === tabId && p.terminal);
  const isAgent = (p) => byPane.has(p.pane) || byTerm.has(p.terminal) || like.has(p.pane)
    || Boolean(p.program?.agent) || (p.app || "").startsWith("claude");
  return { all: ps, agents: ps.filter(isAgent), shells: ps.filter((p) => !isAgent(p)) };
}
function findNode(n, id) {
  if (!n || typeof n !== "object") return null;
  if (n.id === id) return n;
  for (const c of n.children || []) { const r = findNode(c, id); if (r) return r; }
  return null;
}
function terminalBlock() {
  return findNode(layout(), "terminal")?.content?.terminal || null;
}
function setTerminalBlock(addr) {
  const tree = JSON.parse(JSON.stringify(layout()));
  let node = findNode(tree, "terminal");
  if (!node) {   // the layout lost its terminal block (it held a terminal that ended): put one back
    const stack = findNode(tree, "view");
    if (!stack) return;
    node = { id: "terminal", type: "block", content: { terminal: addr } };
    const at = stack.children.findIndex((c) => c.id === "agent");
    stack.children.splice(at >= 0 ? at + 1 : stack.children.length, 0, node);
  } else if (node.content?.terminal === addr) return;
  node.content = { terminal: addr };
  run("layout.set", { layout: tree });
}
function wantedView() {
  return shared("pqmux.view") || "agent";
}
// What the person had open last, so switching back lands there instead of a default:
// pqmux.lastview = {workstream path: view}, pqmux.lastws = {project root: workstream}.
function remember(view, ws = shared("pqmux.ws"), target = false) {
  // only for the workstream on screen (or the one being switched to): a view picked while another
  // tab shows (e.g. an agent outside every project) is not this workstream's
  if (!target && ws?.path && wsTab(ws)[1]?.id !== shownTab()?.id) return;
  if (!ws?.path || !["overview", "agent", "terminal", "review", "changes", "files"].includes(view)) return;
  const lv = shared("pqmux.lastview") || {}, lw = shared("pqmux.lastws") || {};
  if (lv[ws.path] !== view) setShared("pqmux.lastview", { ...lv, [ws.path]: view });
  if (lw[ws.root]?.path !== ws.path) setShared("pqmux.lastws", { ...lw, [ws.root]: ws });
}
const lastView = (ws) => (shared("pqmux.lastview") || {})[ws?.path] || null;
// Show a workstream's tab in a view. Herdr ignores space.select / tab.select while focus is in a
// terminal of the tab being left (the Agent or Terminal view), so the switch moves focus itself:
// to the tab's agent, to its shell, or (other views, or nothing to focus) onto a mod panel first.
function goTab(sp, tb, view, ws) {
  wantView(view, ws);
  const tp = tabPanes(tb.id);
  const has = (a) => a && tp.agents.some((p) => p.terminal === a);
  const sel = (shared("pqmux.agentsel") || {})[tb.id];
  const agent = has(sel) ? sel : tp.agents[0]?.terminal;
  const want = (shared("pqmux.term") || {})[tb.id];
  const shell = tp.shells.find((p) => p.terminal === want)?.terminal || tp.shells[0]?.terminal;
  if (view === "agent" && agent) {
    run("layout.select", { stack: "view", child: waitingFor(agent) ? "waiting" : "agent" });
    focusAgent(agent);
    return;
  }
  const child = view === "agent" ? "noagent" : view === "terminal" ? "noterm" : view;
  if (view === "terminal" && shell) {
    // pane.focus does not change tabs: get there through its agent (or a panel), then the shell
    setShared("pqmux.term", { ...(shared("pqmux.term") || {}), [tb.id]: shell });
    if (agent) run("agent.focus", { terminal: agent });
    else { run("layout.select", { stack: "view", child }); run("space.select", { id: sp.id }); run("tab.select", { id: tb.id }); }
    setTerminalBlock(shell);
    run("layout.select", { stack: "view", child: "terminal" });
    run("pane.focus", { terminal: shell });
    return;
  }
  run("layout.select", { stack: "view", child });
  run("space.select", { id: sp.id });
  run("tab.select", { id: tb.id });
  if (child === "noterm" && tp.all.length) autoShell(tb.id, tp);
}
// For a switch that also changes the tab: only say which view is wanted. Choosing the stack child
// now would judge the old tab ("no agent here") and flash an empty panel; syncView (0.1 s) picks
// the child for the new tab.
function wantView(view, ws) {
  setShared("pqmux.view", view);
  remember(view, ws, true);
}
// a clicked agent shows as selected at once, before Herdr reports the focus change
function focusAgent(addr) {
  setShared("pqmux.focusing", { addr, at: Date.now() });
  run("agent.focus", { terminal: addr });
}
function isFocused(a) {
  const f = shared("pqmux.focusing");
  return f && Date.now() - f.at < 1500 ? a.address === f.addr : a.focused;
}
// the stack child that shows a view, given what the workstream has
// The waiting card: while the shown agent works, pane 3 shows its turn at a glance (prompt, steps,
// todos) instead of the streaming transcript, and goes back to the live agent once it stops (done,
// idle, a question). pqmux.watch {addr: true}: watch this agent live until it stops working;
// pqmux.waitcard false: never show the card.
function waitingFor(addr) {
  if (!addr || shared("pqmux.waitcard") === false || (shared("pqmux.watch") || {})[addr]) return false;
  const x = liveSessions().find((l) => l.a.address === addr);
  return Boolean(x) && (x.status === "working" || x.status === "shell") && !x.s?.asks;
}
function setWatch(addr, on) {
  const w = { ...(shared("pqmux.watch") || {}) };
  if (on) w[addr] = true; else delete w[addr];
  setShared("pqmux.watch", w);
}
function childFor(view, tp) {
  if (view === "agent") return !tp.agents.length ? "noagent" : waitingFor(agentFor(tp.agents[0].tab, tp)) ? "waiting" : "agent";
  if (view === "terminal") return tp.shells.length && findNode(layout(), "terminal") ? "terminal" : "noterm";
  return view;
}
function openNewProject() {
  openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "newproject" }, width: 560, height: 640 });
}

function showView(view, ws) {
  setShared("pqmux.view", view);
  remember(view, ws);
  const tab = shownTab();
  // the shown tab belongs to another project: agent / terminal show "nothing open here" at once
  const sel = shared("pqmux.project");
  const away = Boolean(sel) && tab && tabProject(tab.id, shared("pqmux.roots") || []) !== sel;
  const tp = tab && !away ? tabPanes(tab.id) : { all: [], agents: [], shells: [] };
  const child = away && (view === "agent" || view === "terminal") ? "noproject" : childFor(view, tp);
  run("layout.select", { stack: "view", child });
  if (child === "terminal") { const a = terminalBlock(); if (a) run("pane.focus", { terminal: a }); }
  if (child === "agent") { const a = agentFor(tab.id, tp); if (a) run("agent.focus", { terminal: a }); }
  if (child === "noterm" && tab) autoShell(tab.id, tp);
}
// the agent to show in a workstream: the last one picked there, the focused one if it is
// here, else its first
function agentFor(tabId, tp) {
  const has = (a) => a && tp.agents.some((p) => p.terminal === a);
  // an agent clicked just now wins; if it isn't in this tab (the tab switch hasn't landed yet),
  // focus nothing rather than pull the person back to this tab's agent
  const f = shared("pqmux.focusing");
  if (f && Date.now() - f.at < 1500) return has(f.addr) ? f.addr : null;
  const mine = (shared("pqmux.agentsel") || {})[tabId];
  if (has(mine)) return mine;
  const fa = focused()?.agent;
  return has(fa) ? fa : tp.agents[0]?.terminal || null;
}
function pickAgent(tabId, addr) {
  setShared("pqmux.agentsel", { ...(shared("pqmux.agentsel") || {}), [tabId]: addr });
  setShared("pqmux.view", "agent");
  remember("agent");
  run("layout.select", { stack: "view", child: waitingFor(addr) ? "waiting" : "agent" });
  focusAgent(addr);
}
// Terminal view on a workstream with no shell: start one instead of asking (once per visit)
function autoShell(tabId, tp) {
  const pend = shared("pqmux.pending");
  if (pend && pend.tab === tabId && Date.now() - pend.at < 30000) return;
  if (!tp.all.length) return;   // the tab's first pane isn't there yet; sync retries
  newPane("terminal");
}
function pickShell(tabId, addr) {
  setShared("pqmux.term", { ...(shared("pqmux.term") || {}), [tabId]: addr });
  remember("terminal");
  setTerminalBlock(addr);
}
// a new agent or shell in the shown workstream; the strip selects it once it appears
// sclaude refuses these folders (see ~/.local/bin/sclaude); an agent needs a project
function agentFolderOk(cwd) {
  const h = home();
  return !!cwd && ![h, "/", `${h}/Dev`, "/Users"].includes(cwd.replace(/\/+$/, "") || "/");
}
function newPane(kind) {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const last = tp.all[tp.all.length - 1];
  if (!last) return;
  if (kind === "agent" && !agentFolderOk(last.cwd)) {
    notify({ title: "No agent here", body: `${last.cwd || "This folder"} is not a project. Pick a project or workstream on the left first.`, level: "warning" });
    return;
  }
  setShared("pqmux.pending", { kind, tab: tab.id, known: tp.all.map((p) => p.pane), at: Date.now() });
  setShared("pqmux.view", kind);
  if (kind === "agent") run("pane.split", { direction: "down", pane: last.pane, argv: claudeArgv() });
  else run("pane.split", { direction: "down", pane: last.pane });
}
// the app tab of a workstream: one named after it, else one whose panes work inside its folder
function wsTab(ws) {
  const space = spaceFor(ws.root);
  if (!space) return [null, null];
  const tab = space.tabs.find((t) => t.name === ws.name)
    || space.tabs.find((t) => panes().some((p) => p.tab === t.id && p.cwd && within(p.cwd, ws.path)));
  return [space, tab || null];
}
// a linked worktree's own ports and Compose name (sclaude sets the same for agents)
function wsEnv(ws) {
  if (!ws || ws.main || !ws.ports) return "";
  const name = `${base(ws.root)}-${base(ws.path)}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return `export PQMUX_PORT_BASE=${ws.ports} PORT=${ws.ports} COMPOSE_PROJECT_NAME=${name}; `;
}
function termArgv(ws, cmd) {
  const env = wsEnv(ws);
  if (cmd) return ["/bin/zsh", "-lc", env + cmd];
  return env ? ["/bin/zsh", "-lc", env + 'exec "${SHELL:-/bin/zsh}" -l'] : undefined;
}
// start something in a workstream: kind "agent" (Claude, optionally with a first message), or
// "terminal" with an optional command
function launchIn(ws, kind, cmd, prompt) {
  if (kind === "agent" && !agentFolderOk(ws.path)) {
    notify({ title: "No agent here", body: `${ws.path} is not a project folder.`, level: "warning" });
    return;
  }
  const argv = kind === "agent" ? [...claudeArgv(), ...(prompt ? [prompt] : [])] : termArgv(ws, cmd);
  const [space, tab] = wsTab(ws);
  setShared("pqmux.view", kind);
  if (tab) {
    run("space.select", { id: space.id });
    run("tab.select", { id: tab.id });
    const ps = panes().filter((p) => p.tab === tab.id && p.terminal);
    const last = ps[ps.length - 1];
    setShared("pqmux.pending", { kind, tab: tab.id, known: ps.map((p) => p.pane), at: Date.now() });
    run("pane.split", { direction: "down", pane: last?.pane, ...(argv ? { argv } : {}) });
  } else if (space) {
    run("space.select", { id: space.id });
    run("tab.new", { name: ws.name, space: space.id, folder: ws.path, ...(argv ? { argv } : {}) });
  } else {
    run("space.new", { name: base(ws.root), folder: ws.path, tab: ws.name, ...(argv ? { argv } : {}) });
  }
}
function wsOf(root, f) {
  return { root, name: f.name, path: f.path, branch: f.branch, main: !!f.main, ports: f.ports || null,
    base: f.base || null, task: f.task || null, stage: f.stage || null };
}
// context used: a bar with the percentage, green / yellow at 70% / red at 90%
function ctxBar(t, s, w, id) {
  const pct = Math.max(0, Math.min(100, s.ctx_pct || 0));
  const col = pct >= 90 ? t.blocked : pct >= 70 ? t.working : t.done;
  return h_flex().id(id).flex_none().gap(5).items_center()
    .tooltip(`Context: ${Math.round((s.ctx_used || 0) / 1000)}k of ${Math.round((s.ctx_size || 0) / 1000)}k tokens (${Math.round(pct)}%)`)
    .child(div().w(w).h(6).rounded(3).bg(t.raised).child(div().h_full().rounded(3).bg(col).w(Math.max(2, Math.round(w * pct / 100)))))
    .child(div().text_size(11.5).font_medium().text_color(col).child(`${Math.round(pct)}%`));
}
// subscription usage (5-hour and 7-day windows) as bars, from Claude Code's status line
function untilText(ts) {
  if (!ts) return "";
  const m = Math.max(0, Math.round((ts - Date.now() / 1000) / 60));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m`;
}
// rows for the Projects panel: one bar per window, full width
function usageRows(t) {
  const u = shared("pqmux.usage");
  if (!u) return [];
  const one = (id, label, pct, reset, name, after) => {
    if (pct == null && after) {   // the window reset and no session has reported the new one yet
      const at = new Date(after * 1000).toTimeString().slice(0, 5);
      return h_flex().id(id).h(22).px(8).gap(8).flex_none().items_center()
        .tooltip(`Claude ${name} limit reset at ${at}; the new window shows after the next reply in any session`)
        .child(div().w(18).text_size(12).font_medium().text_color(t.muted).child(label))
        .child(div().flex_1())
        .child(div().w(110).h(6).rounded(3).bg(t.raised))
        .child(div().w(34).text_size(12).text_color(t.dim).child("—"))
        .child(div().w(52).text_size(11.5).text_color(t.dim).child(`reset ${at}`));
    }
    if (pct == null) return null;
    const p = Math.max(0, Math.min(100, pct));
    const col = p >= 90 ? t.blocked : p >= 70 ? t.working : t.done;
    return h_flex().id(id).h(22).px(8).gap(8).flex_none().items_center()
      .tooltip(`Claude ${name} limit: ${Math.round(p)}% used, resets in ${untilText(reset)}`)
      .child(div().w(18).text_size(12).font_medium().text_color(t.muted).child(label))
      .child(div().flex_1())
      .child(div().w(110).h(6).rounded(3).bg(t.raised).child(div().h_full().rounded(3).bg(col).w(Math.max(2, Math.round(110 * p / 100)))))
      .child(div().w(34).text_size(12).font_medium().text_color(col).child(`${Math.round(p)}%`))
      .child(div().w(52).text_size(11.5).text_color(t.dim).child(untilText(reset)));
  };
  return [one("cp-u5", "5h", u.five_pct, u.five_reset, "5-hour", u.five_after), one("cp-u7", "7d", u.week_pct, u.week_reset, "weekly", u.week_after)].filter(Boolean);
}
const mainOf = (ws) => ({ root: ws.root, name: "main", path: ws.root, branch: ws.base, main: true });

// ---------------------------------------------------------------- talking to agents
// a live Claude working in this workstream: the focused one, else an idle one, else any
function wsAgent(ws) {
  const xs = liveSessions().filter((x) => within(x.cwd, ws.path));
  return xs.find((x) => x.a.focused) || xs.find((x) => x.status !== "working") || xs[0] || null;
}
function jumpTo(x) {
  // the selection follows the agent: its project, or none for one outside every project (else the
  // right side would show "nothing open in this project" instead of the agent)
  setShared("pqmux.project", projectOf(x.cwd, shared("pqmux.roots") || []) || null);
  if (x.a.space) run("space.select", { id: x.a.space });
  if (x.a.tab) run("tab.select", { id: x.a.tab });
  setShared("pqmux.view", "agent");
  run("layout.select", { stack: "view", child: "agent" });
  focusAgent(x.a.address);
}
// type a message into the workstream's agent (hc send); none running: start one with it
async function sendToAgent(ws, text, startIfNone = true) {
  const x = wsAgent(ws);
  if (!x) {
    if (startIfNone) { launchIn(ws, "agent", null, text); return true; }
    notify({ title: "No agent in this workstream", body: "Start one first.", level: "warning" });
    return false;
  }
  try {
    const r = await exec(HC(), ["send", x.a.address, text], { timeout: 30000 });
    if (r.code !== 0) { notify({ title: "Not sent", body: (r.stderr || r.stdout).trim().slice(0, 300), level: "error" }); return false; }
  } catch (e) {
    notify({ title: "Not sent", body: String(e), level: "error" });
    return false;
  }
  jumpTo(x);
  return true;
}

// ---------------------------------------------------------------- attention queue
// live agents that need the person, most urgent first: permission prompts, questions, finished
// turns, then idle agents whose prompt cache is about to expire
function attention(now) {
  const list = [];
  for (const x of liveSessions()) {
    const [k, rem] = cacheKind(x.s, now, x.status);
    let why = null, rank = 9;
    const hookWait = x.s?.hook === "permission" && x.status !== "working" && x.status !== "done";
    if (x.status === "blocked" || hookWait) { why = "needs your permission"; rank = 0; }
    else if (x.status !== "working" && x.s?.asks) { why = "asks you a question"; rank = 1; }
    else if (x.status === "done") { why = "finished"; rank = 2; }
    else if (x.status !== "working" && k === "warning") { why = `cache expires in ${dur(rem)}`; rank = 3; }
    if (why) list.push({ x, why, rank, at: x.s?.last_api || 0 });
  }
  return list.sort((a, b) => a.rank - b.rank || a.at - b.at);
}

// ---------------------------------------------------------------- workstream lifecycle
const reviewPrompt = (ws) => `Review the work on branch ${ws.branch} against ${ws.base || "main"}: run git diff $(git merge-base ${ws.base || "main"} HEAD) and include uncommitted changes. ${ws.task ? `The task was: "${ws.task}". ` : ""}Look for bugs, missing or weak tests, risky changes, and scope creep beyond the task. Report findings ranked by severity with file:line and a suggested fix. Do not edit files.`;
function askReviewer(ws) { launchIn(ws, "agent", null, reviewPrompt(ws)); }
function mergeWs(ws) {
  const b = sq(ws.branch), into = ws.base || "main";
  launchIn(mainOf(ws), "terminal", `git switch ${sq(into)} && git merge --no-edit ${b} && echo && echo "Merged ${ws.branch} into ${into}. Push when ready: git push"`);
}
function prWs(ws) {
  launchIn(ws, "terminal", `git push -u origin ${sq(ws.branch)} && gh pr create --fill --base ${sq(ws.base || "main")} --head ${sq(ws.branch)}`);
}
async function finishWs(ws) {
  const rm = await call("remove-feature", ws.root, ws.path);
  if (!rm || rm.error) { notify({ title: `Can't remove ${ws.name}`, body: rm?.error || "no answer", level: "warning" }); return; }
  const del = await call("delete-branch", ws.root, ws.branch);
  notify(del && !del.error ? { title: `Finished ${ws.name}`, body: `worktree removed, branch ${ws.branch} deleted (it was merged)`, level: "success" }
    : { title: `Worktree removed, branch kept`, body: del?.error || "", level: "warning" });
}

// close a pane; the last pane of a tab closes the tab (the worktree and branch stay)
function closePane(p) {
  const left = panes().filter((x) => x.tab === p.tab && x.terminal).length;
  if (left <= 1 && p.tab) run("tab.close", { id: p.tab, confirmed: true });
  else run("pane.close", { pane: p.pane });
}


// ---------------------------------------------------------------- keyboard
// keys.json "layout:pqmultiplexer" sends these (see install.sh). Numbers follow what the
// panels show: cmd-N = Nth workstream in the middle, ctrl-N = Nth project on the left.
// A number past the end does nothing (no "no such tab" toast).
function openWs(ws) {
  setShared("pqmux.ws", ws);
  const [sp, tb] = wsTab(ws);
  if (!tb) { showView("overview"); return; }
  goTab(sp, tb, lastView(ws) || "agent", ws);
}
// the item d steps from cur in list, wrapping; cur not in list: the first (or last going back)
function stepIn(list, cur, d) {
  const n = list.length;
  if (!n) return null;
  const i = list.indexOf(cur);
  if (i < 0) return d > 0 ? list[0] : list[n - 1];
  return list[(i + d + n) % n];
}
// the shown view's tabs in the strip: agents or terminals of the shown workstream
function stepPane(d) {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  if (wantedView() === "terminal") {
    const next = stepIn(tp.shells.map((p) => p.terminal), terminalBlock(), d);
    if (!next) return;
    pickShell(tab.id, next);
    setShared("pqmux.view", "terminal");
    run("layout.select", { stack: "view", child: "terminal" });
    run("pane.focus", { terminal: next });
  } else {
    const next = stepIn(tp.agents.map((p) => p.terminal), agentFor(tab.id, tp), d);
    if (next) pickAgent(tab.id, next);
  }
}
function keyCommand(c) {
  const wo = shared("pqmux.worder");
  const wss = wo && wo.root === shared("pqmux.project") ? wo.list : [];
  const roots = shared("pqmux.porder") || [];
  let m;
  if ((m = /^ws([1-9])$/.exec(c))) { const ws = wss[+m[1] - 1]; if (ws) openWs(ws); return; }
  if ((m = /^rails-(auto|closed|open)$/.exec(c))) { setRailMode(m[1]); return; }
  if ((m = /^fly-(projects|features)$/.exec(c))) { if (collapsed()) openFlyout(m[1]); return; }
  if ((m = /^proj([1-9])$/.exec(c))) { const r = roots[+m[1] - 1]; if (r) selectProject(r); return; }
  if (c === "ws-next" || c === "ws-prev") {
    const cur = shared("pqmux.ws")?.path;
    const p = stepIn(wss.map((w) => w.path), cur, c === "ws-next" ? 1 : -1);
    const ws = wss.find((w) => w.path === p);
    if (ws) openWs(ws);
    return;
  }
  if (c === "proj-next" || c === "proj-prev") { const r = stepIn(roots, shared("pqmux.project"), c === "proj-next" ? 1 : -1); if (r) selectProject(r); return; }
  if (c === "pane-next" || c === "pane-prev") { stepPane(c === "pane-next" ? 1 : -1); return; }
  if ((m = /^view-(overview|agent|terminal|review|changes|files)$/.exec(c))) { showView(m[1]); return; }
  if (c === "view-toggle") { showView(wantedView() === "agent" ? "terminal" : "agent"); return; }
  if (c === "new") { const v = wantedView(); newPane(v === "terminal" ? "terminal" : "agent"); if (v !== "agent" && v !== "terminal") showView("agent"); return; }
}
// a small key hint on a row ("⌘1"), for the first nine
const keyHint = (t, prefix, i) => i < 9 ? div().flex_none().text_size(10.5).text_color(t.dim).opacity(0.7).child(`${prefix}${i + 1}`) : null;

// a pull request's workstream in the Review view (link.js posts {root, branch} to pqmux.open)
function openReview(req) {
  const wt = req && ((shared("pqmux.prs") || {})[req.root]?.worktrees || {})[req.branch];
  if (!wt || wt.main) return;
  selectProject(req.root);
  setShared("pqmux.ws", wsOf(req.root, wt));
  wantView("review", wsOf(req.root, wt));
}

// ---------------------------------------------------------------- delete a conversation for good
// Asks first (the shipped confirm dialog runs "pqmultiplexer.delete-confirmed", which the projects
// panel takes from nextCommand). An open agent is closed first, then pqmux-history delete removes
// the transcript, file history, prompt history lines, background-job entry, log, registry entries
// and handoff notes. claude.ai copies (cloud / Remote Control) can't be reached from here.
function askDelete(req) {
  post("pqmux.delete", req);
  openOverlay({ mod: "confirm", kind: "dialog", modal: true, width: 460, height: 250, props: {
    title: "Delete this conversation for good?",
    detail: `“${(req.title || req.id).slice(0, 80)}”${req.pane ? " will be closed and" : ""} deleted from this Mac: transcript, sub-agents, file history, prompt history, log, handoff notes and its History entry. It can't be resumed afterwards. Copies on claude.ai (cloud or Remote Control) stay; delete those at claude.ai/code.`,
    command: { name: "pqmultiplexer.delete-confirmed" },
  } });
}
async function deleteConfirmed() {
  const req = take("pqmux.delete", 120000);
  if (!req?.id) return;
  const mp = req.pane && panes().find((x) => x.pane === req.pane);
  if (mp) closePane(mp);
  let res = null;
  try {   // a closed agent's process needs a moment to let go of the conversation: the CLI waits
    const r = await exec(PY, [HIST(), "delete", req.id, "--wait", mp ? "15" : "0"], { timeout: 120000 });
    res = JSON.parse(r.stdout || "null");
  } catch (e) { res = { error: String(e) }; }
  if (!res || res.error) { notify({ title: "Not deleted", body: res?.error || "no answer", level: "error", timeout: 8000 }); return; }
  setShared("pqmux.histrev", Date.now());   // history panels read it again
  notify({ title: "Conversation deleted", body: `${(req.title || req.id).slice(0, 60)} · ${res.removed.length} items removed${res.notes.length > 1 ? " · " + res.notes.slice(0, -1).join("; ") : ""}`, level: "success", timeout: 6000 });
}

// ---------------------------------------------------------------- right-click menus
// One menu mod for everything: the layout's terminal_menu (props {tab:"pane", target}) and the
// panels' rows (props {menu: "project" | "workstream" | "agent" | "terminal", ...}).
// An item: {label, icon, run: () => void} | {title} | {sep: true}.
const ICON = (n) => `mods/workspace-chrome/${n}.svg`;
async function copyText(text) {
  try { await exec("/bin/sh", ["-c", 'printf %s "$1" | pbcopy', "_", text]); notify({ title: "Copied", body: text.slice(0, 120), level: "success", timeout: 2500 }); } catch (e) {}
}
function openIn(app, path) {
  exec("open", app ? ["-a", app, path] : [path]).catch(() => {});
}
async function openLog(cwd, id) {
  try {
    const r = await exec(PY, [`${home()}/.local/bin/pqmux-history`, "--root", cwd, "path"], { timeout: 60000 });
    const dir = r.stdout.trim().replace(/sessions\.json$/, "sessions");
    openIn("Visual Studio Code", `${dir}/${id}.md`);
  } catch (e) {}
}
function openMenu(p, n) {
  const items = menuItems(p);
  const h = items.reduce((a, it) => a + (it.sep ? 9 : it.title ? 24 : 30), 12);
  openOverlay({ mod: "pqmultiplexer", kind: "popup", props: p, width: 270, height: Math.min(620, items.length ? h : 14 + n * 31) });
}
// rows open menus on right-click; returns the element so it chains
function withMenu(el, p, n) {
  return el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu(p, n || 12); });
}

function wsItems(ws) {
  if (!ws) return [];
  return [
    { title: `Workstream · ${ws.name}` },
    { label: "Overview", icon: "layers", run: () => { setShared("pqmux.ws", ws); showView("overview"); } },
    { label: "New Claude agent", icon: "plus", run: () => launchIn(ws, "agent") },
    { label: "New terminal", icon: "terminal", run: () => launchIn(ws, "terminal") },
    { label: "Open in VS Code", icon: "file-text", run: () => openIn("Visual Studio Code", ws.path) },
    { label: "Reveal in Finder", icon: "folder", run: () => openIn(null, ws.path) },
    { label: "Copy path", icon: "files", run: () => copyText(ws.path) },
    ...(ws.branch ? [{ label: `Copy branch (${ws.branch})`, icon: "git-branch", run: () => copyText(ws.branch) }] : []),
    ...(!ws.main && ws.branch ? [
      { sep: true },
      { label: "Review changes", icon: "git-compare", run: () => { setShared("pqmux.ws", ws); showView("review"); } },
      { label: "Ask an agent to review", icon: "search", run: () => askReviewer(ws) },
      { label: `Merge into ${ws.base || "main"}`, icon: "git-branch", run: () => mergeWs(ws) },
      { label: "Push and open a PR", icon: "git-compare", run: () => prWs(ws) },
      { label: "Ask agent for a handoff note", icon: "file-text", run: () => sendToAgent(ws, "/handoff", false) },
    ] : []),
  ];
}
function terminalItems(addr, paneId) {
  const mp = panes().find((p) => p.terminal === addr) || panes().find((p) => p.pane === paneId);
  const ag = agents().find((a) => a.address === addr);
  const info = sessionsNow()[addr];
  const roots = shared("pqmux.roots") || [];
  const cwd = (info?.work_cwds || []).find((c) => projectOf(c, roots)) || mp?.cwd || info?.cwd;
  const siblings = mp ? panes().filter((p) => p.tab === mp.tab && p.terminal).length : 0;
  const what = ag ? "agent" : "terminal";
  const ws = shared("pqmux.ws");
  const wsHere = ws && cwd && within(cwd, ws.path) ? ws : null;
  return [
    { title: ag ? `Agent · ${info?.title || mp?.title || addr}` : `Terminal · ${base(mp?.cwd) || mp?.title || addr}` },
    { label: "Copy", icon: "files", run: () => run("terminal.copy", {}) },
    { label: "Paste", icon: "file-text", run: () => run("terminal.paste", {}) },
    { label: "Select all", icon: "square", run: () => run("terminal.select_all", { terminal: addr }) },
    { label: "Find…", icon: "search", run: () => run("terminal.search", {}) },
    ...(mp ? [{ label: "Rename", icon: "square-pen", run: () => run("pane.rename", { pane: mp.pane }) }] : []),
    ...(ag && info?.id ? [
      { label: "Copy session id", icon: "clock", run: () => copyText(info.id) },
      { label: "Open conversation log", icon: "file-text", run: () => openLog(cwd || home(), info.id) },
    ] : []),
    ...(cwd ? [{ label: "Copy folder path", icon: "folder", run: () => copyText(cwd) }] : []),
    { label: "Send right-clicks to the program", icon: "monitor", run: () => run("terminal.right_click", { terminal: addr, to: "program" }) },
    ...(mp ? [{ label: siblings > 1 ? `Close this ${what}` : `Close this ${what} (and its tab)`, icon: "x", danger: true, run: () => closePane(mp) }] : []),
    ...(mp && ag && info?.id ? [{ label: "Close and delete conversation…", icon: "x", danger: true,
      run: () => askDelete({ id: info.id, title: info.title || mp.title, pane: mp.pane }) }] : []),
    ...(wsHere ? [{ sep: true }, ...wsItems(wsHere)] : []),
  ];
}
function projectItems(root) {
  const space = spaceFor(root);
  const main = { root, name: "main", path: root, branch: null, main: true };
  return [
    { title: `Project · ${base(root)}` },
    { label: "Show", icon: "layers", run: () => selectProject(root) },
    { label: "Start Claude in main", icon: "plus", run: () => { setShared("pqmux.project", root); launchIn(main, "agent"); } },
    { label: "Open terminal in main", icon: "terminal", run: () => { setShared("pqmux.project", root); launchIn(main, "terminal"); } },
    { label: "Overview of main", icon: "file-text", run: () => { selectProject(root); setShared("pqmux.ws", main); wantView("overview", main); } },
    { label: "Open in VS Code", icon: "file-text", run: () => openIn("Visual Studio Code", root) },
    { label: "Reveal in Finder", icon: "folder", run: () => openIn(null, root) },
    { label: "Copy path", icon: "files", run: () => copyText(root) },
    ...(space ? [{ sep: true }, { label: "Close its space (ends its terminals)", icon: "x", danger: true, run: () => run("space.close", { id: space.id }) }] : []),
  ];
}
function menuItems(p) {
  if (p?.tab === "pane") return terminalItems(p.target?.terminal, p.target?.pane);
  if (p?.menu === "project") return projectItems(p.root);
  if (p?.menu === "workstream") {
    const items = wsItems(p.ws);
    if (!p.ws.main && p.ws.stage === "merged") items.push({ sep: true }, { label: "Finish: remove worktree, delete branch", icon: "archive", danger: true, run: () => finishWs(p.ws) });
    if (!p.ws.main) items.push({ sep: true }, { label: "Remove worktree (branch kept)", icon: "archive", danger: true, run: async () => {
      try {
        const r = await exec(PY, [helper(), "remove-feature", p.ws.root, p.ws.path], { timeout: 60000 });
        const o = JSON.parse(r.stdout || "{}");
        notify(o.error ? { title: "Not removed", body: o.error, level: "error" } : { title: "Worktree removed", body: p.ws.name, level: "success" });
      } catch (e) {}
    } });
    return items;
  }
  if (p?.menu === "agent" || p?.menu === "terminal") return terminalItems(p.terminal, p.pane);
  return [];
}

// ---------------------------------------------------------------- the view
export default class PqMultiplexer extends View {
  init(_props, cx) {
    this.panel = props()?.overlay && !props()?.panel ? "menu" : props()?.panel || "projects";
    if (this.panel === "menu") { this.at = -1; this.handle = cx.focus_handle(); this.handle.focus(); return; }
    if (this.panel === "newproject") return this.initNewProject(cx);
    if (this.panel === "waiting") return this.initWaiting(cx);
    this.projects = [];
    this.features = {};      // root -> [feature]
    this.history = {};       // root -> [past session] from pqmux-history
    this.historyAt = {};     // root -> when loaded (ms)
    this.historyOpen = false;
    this.ov = {};            // path -> overview (readme, scripts)
    this.ovAt = {};
    this.loading = {};
    this.adding = false;     // new-feature input open
    this.busy = false;
    this.now = Date.now() / 1000;
    if (checking()) return;
    cx.spawn(async () => { await detectTools(); });
    this.flyout = Boolean(props()?.flyout);
    if (this.flyout) this.initFlyout(cx);
    if (this.panel === "projects" && this.flyout) {
      this.filter = "";
      this.moreOpen = false;
      this.filterInput = InputState.new({ value: "", placeholder: "Filter projects" });
      this.filterInput.on("change", (_e, cx) => { this.filter = this.filterInput.value().trim().toLowerCase(); cx.notify(); });
      this.projects = shared("pqmux.projlist") || [];
      this.prs = {};
      this.refreshProjects(cx);
    }
    if (this.panel === "projects" && !this.flyout) {
      this.filter = "";
      this.moreOpen = false;
      this.filterInput = InputState.new({ value: "", placeholder: "Filter projects" });
      this.filterInput.on("change", (_e, cx) => { this.filter = this.filterInput.value().trim().toLowerCase(); cx.notify(); });
      this.refreshProjects(cx);
      cx.timer.every(30000, (cx) => this.refreshProjects(cx));
      this.pollSessions(cx);
      // Claude's hooks (pqmux-history state) write ~/.claude/pqmux-state on every prompt, stop,
      // permission wait, start and end: poll right then; the 10 s timer keeps the cache clocks current
      cx.timer.every(10000, (cx) => { if (window()?.visible !== false) this.pollSessions(cx); });
      cx.spawn(async (cx) => {
        for (;;) {
          try { await watchFolder(`${home()}/.claude/pqmux-state`); } catch (e) { return; }
          this.pollSessions(cx);
        }
      });
      this.prs = {};
      this.prsAt = {};
      cx.timer.every(5000, (cx) => this.loadPrs(cx));
      this.nudged = {};
      cx.timer.every(1000, () => this.watchAttention());
      // a project made in the New project dialog: list it, show it, start its agent
      cx.timer.every(250, (cx) => {
        // taken once: kept, it was replayed on every reload and started the agent again
        const c = take("pqmux.created", 60000);
        if (!c) return;
        cx.spawn(async (cx) => {
          const list = await call("projects");
          if (Array.isArray(list)) { this.projects = list; cx.notify(); }
          selectProject(c.path);
          const main = { root: c.path, name: "main", path: c.path, branch: "main", main: true };
          setShared("pqmux.ws", main);
          if (c.start) launchIn(main, "agent", null, c.task || null);
        });
      });
      // keys: cmd-j (keys.json "pqmultiplexer.next") jumps to the agent that needs you most
      cx.spawn(async () => {
        for (;;) {
          const c = await nextCommand();
          if (c === "new-project") openNewProject();
          if (c === "delete-confirmed") { deleteConfirmed(); continue; }
          if (c === "toggle-nav") { toggleNav(); continue; }
          if (c === "open-review") { openReview(take("pqmux.open", 10000)); continue; }
          if (c === "next") { const top = attention(Date.now() / 1000)[0]; if (top) jumpTo(top.x); else notify({ title: "Nobody needs you", body: "No agent is waiting.", timeout: 2500 }); }
          else keyCommand(c);
        }
      });
    }
    if (this.panel === "review") {
      this.rv = {};            // path -> {data, at}
      this.diffs = {};         // path|file -> diff text
      this.comments = {};      // path -> [{file, line, code, text}]
      cx.timer.every(250, (cx) => {
        const ws = shared("pqmux.ws");
        if (!ws || ws.main || !ws.branch) return;
        const r = this.rv[ws.path];
        if (this.loadingReview !== ws.path && (!r || Date.now() - r.at > 12000)) this.loadReview(ws, cx);
      });
    }
    if (this.panel === "features") {
      cx.timer.every(8000, (cx) => { if (window()?.visible !== false) this.loadFeatures(this.root(), cx, true); });
    }
    // react to a new project / workstream within 0.1 s (cheap checks; loads only on change)
    if (["features", "sessions", "overview"].includes(this.panel)) {
      cx.timer.every(100, (cx) => {
        if (this.panel === "features") {
          const root = this.root();
          if (root !== this.seenRoot) {
            this.seenRoot = root;
            if (root && !this.features[root]) this.loadFeatures(root, cx);
            if (root && Date.now() - (this.historyAt[root] || 0) > 30000) this.loadHistory(root, cx);
            cx.notify();
          }
          this.syncWorkstream(root);
        }
        if (this.panel === "sessions") this.syncView();
        if (this.panel === "overview") {
          const ws = shared("pqmux.ws");
          const key = ws ? `${ws.root}|${ws.path}` : "";
          if (key !== this.seenWs) {
            this.seenWs = key;
            if (ws && Date.now() - (this.ovAt[ws.path] || 0) > 5000) this.loadOverview(ws, cx);
            if (ws && Date.now() - (this.historyAt[ws.root] || 0) > 30000) this.loadHistory(ws.root, cx);
            cx.notify();
          }
        }
      });
    }
    if (["projects", "features", "sessions", "overview"].includes(this.panel)) {
      // the clock: every second while a cache is about to expire, else every 10 s
      cx.timer.every(1000, (cx) => {
        const now = Date.now() / 1000;
        const rev = shared("pqmux.histrev");   // a conversation was deleted: read history again
        if (rev !== this.histrev) { if (this.histrev !== undefined) this.historyAt = {}; this.histrev = rev; }
        if (this.panel === "features") {  // a newly picked project: fetch its features now
          const root = this.root();
          this.runPendingSetup();
          if (root && !this.features[root]) this.loadFeatures(root, cx);
          if (root && Date.now() - (this.historyAt[root] || 0) > 30000) this.loadHistory(root, cx);
          this.syncWorkstream(root);
        }
        if (this.panel === "sessions") this.syncView();
        if (this.panel === "overview") {
          const ws = shared("pqmux.ws");
          if (ws && Date.now() - (this.ovAt[ws.path] || 0) > 15000) this.loadOverview(ws, cx);
          if (ws && Date.now() - (this.historyAt[ws.root] || 0) > 30000) this.loadHistory(ws.root, cx);
        }
        const urgent = Object.values(sessionsNow()).some((s) => s.last_api && s.last_api + s.ttl - now < 600 && s.last_api + s.ttl > now);
        if (urgent || now - this.now >= 10) { this.now = now; cx.notify(); }
      });
    }
  }

  // Dock badge = agents blocked or asking; a toast when an idle agent's big cache is about to expire
  watchAttention() {
    const now = Date.now() / 1000;
    const q = attention(now);
    const n = q.filter((a) => a.rank <= 1).length;
    if (n !== this.badge) { this.badge = n; setBadge(n ? String(n) : null); }
    const roots = shared("pqmux.roots") || [];
    for (const a of q) {
      if (a.rank !== 3 || !a.x.s?.last_api || (a.x.s.ctx || 0) < 20000) continue;
      const key = `${a.x.a.address}:${a.x.s.last_api}`;
      if (this.nudged[key]) continue;
      this.nudged[key] = true;
      const rem = a.x.s.last_api + a.x.s.ttl - now;
      notify({
        title: `Cache expires in ${dur(rem)}`,
        body: `${base(projectOf(a.x.cwd, roots) || a.x.cwd)} · ${a.x.s.title || a.x.a.title || a.x.a.address}: reply now to keep ${Math.round(a.x.s.ctx / 1000)}k tokens cached, or let it go.`,
        level: "warning", timeout: 20000, action: { name: "agent.focus", args: { terminal: a.x.a.address } },
      });
    }
  }

  loadReview(ws, cx) {
    this.rv[ws.path] = { ...(this.rv[ws.path] || {}), at: Date.now() };
    cx.spawn(async (cx) => {
      const d = await call("review", ws.path, ws.base || "main");
      if (!d) return;
      const old = this.rv[ws.path]?.data;
      this.rv[ws.path] = { data: d, at: Date.now() };
      this.sel = this.sel || {};
      if (!this.sel[ws.path] && d.files?.length) this.sel[ws.path] = d.files[0].file;   // open the first file
      const sel = this.sel[ws.path];
      if (sel && (JSON.stringify(old) !== JSON.stringify(d) || !this.diffs[`${ws.path}|${sel}`])) await this.loadDiff(ws, sel);
      if (JSON.stringify(old) !== JSON.stringify(d)) cx.notify();
    });
  }

  async loadDiff(ws, file) {
    const d = await call("review-diff", ws.path, ws.base || "main", file);
    if (d) this.diffs[`${ws.path}|${file}`] = d.diff + (d.cut ? "\n(diff cut at 300 KB)" : "");
  }

  // a new workstream's install command runs in a terminal beside its agent once its tab exists
  runPendingSetup() {
    const p = this.pendingSetup;
    if (!p) return;
    if (Date.now() - p.at > 30000) { this.pendingSetup = null; return; }
    const [, tab] = wsTab(p.ws);
    const ps = tab ? panes().filter((x) => x.tab === tab.id && x.terminal) : [];
    if (!ps.length) return;
    this.pendingSetup = null;
    run("pane.split", { direction: "down", pane: ps[ps.length - 1].pane, argv: termArgv(p.ws, p.cmd) });
  }

  refreshProjects(cx) {
    cx.spawn(async (cx) => {
      const list = await call("projects");
      if (Array.isArray(list)) {
        this.projects = list;
        if (!this.flyout && JSON.stringify(list) !== JSON.stringify(shared("pqmux.projlist"))) setShared("pqmux.projlist", list);
        cx.notify();
      }
    });
  }

  // a panel inside the hover flyout: closes the flyout once the pointer has left all its panels
  initFlyout(cx) {
    if (this.panel === "features") {
      const cache = shared("pqmux.featlist");
      if (cache?.root) this.features[cache.root] = cache.list;
    }
    if (!props()?.main) return;
    // the pointer, not hover events (a popup does not always report leaving): outside this
    // panel's columns for 0.3 s closes it. Moving left onto the Projects rail counts as outside.
    const { x0 = 0, width = 300 } = props();
    let out = 0;
    cx.timer.every(100, () => {
      let m = null;
      try { m = globalThis.window?.mouse_position?.(); } catch (e) { m = null; }
      if (!m) return;
      const inside = m.x >= x0 && m.x <= x0 + width + 6;
      out = inside ? 0 : out + 1;
      if (out >= 3) { out = -1000; closeOverlay(props().overlay); }
    });
  }
  // a rail: hovering it a moment opens the flyout
  railHover(h, cx) {
    this.railIn = h;
    if (!h) return;
    cx.timer.after(160, () => { if (this.railIn) { this.railIn = false; openFlyout(this.panel); } });
  }

  pollSessions(cx) {
    if (this.polling) { this.pollAgain = true; return; }
    this.polling = true;
    cx.spawn(async (cx) => {
      const data = await call("sessions");
      this.polling = false;
      if (this.pollAgain) { this.pollAgain = false; this.pollSessions(cx); }
      if (!data) return;
      const usage = data._usage || null;
      const live = data._live || [];
      delete data._usage;
      delete data._live;
      if (JSON.stringify(live) !== JSON.stringify(shared("pqmux.live") || [])) setShared("pqmux.live", live);
      if (JSON.stringify(data) !== JSON.stringify(sessionsNow())) setShared("pqmux.sessions", data);
      if (JSON.stringify(usage) !== JSON.stringify(shared("pqmux.usage") ?? null)) setShared("pqmux.usage", usage);
    });
  }

  // PRs and CI of the shown project and of projects with a live agent, each every 90 s
  loadPrs(cx) {
    if (window()?.visible === false || this.prsLoading) return;
    const roots = shared("pqmux.roots") || [];
    const want = new Set([this.root(), ...liveSessions().map((x) => projectOf(x.cwd, roots))].filter(Boolean));
    const due = [...want].filter((r) => Date.now() - (this.prsAt[r] || 0) > 90000);
    if (!due.length) return;
    this.prsLoading = true;
    for (const r of due) this.prsAt[r] = Date.now();
    cx.spawn(async (cx) => {
      await Promise.all(due.map(async (r) => { const d = await call("prs", r); if (d) this.prs[r] = d; }));
      this.prsLoading = false;
      const keep = {};
      for (const r of want) if (this.prs[r]) keep[r] = this.prs[r];
      if (JSON.stringify(keep) !== JSON.stringify(shared("pqmux.prs") || {})) setShared("pqmux.prs", keep);
    });
  }

  loadFeatures(root, cx, force = false) {
    if (!root || this.loading[root] || (!force && this.features[root])) return;
    this.loading[root] = true;
    cx.spawn(async (cx) => {
      const list = await call("features", root);
      this.loading[root] = false;
      if (Array.isArray(list)) {
        this.features[root] = list;
        if (!this.flyout && root === this.root()) setShared("pqmux.featlist", { root, list });
        this.syncWorkstream(root);
        cx.notify();
      }
    });
  }

  // pqmux.ws = the workstream the right side is about: the shown tab's, else the project's main
  syncWorkstream(root) {
    const feats = root && this.features[root];
    if (!feats || !feats.length) return;
    const ws = shared("pqmux.ws");
    const tab = shownTab();
    let f = null;
    if (tab && tabProject(tab.id, shared("pqmux.roots") || [root]) === root && tab.id !== this.wsTab) {
      this.wsTab = tab.id;
      const p = panes().find((x) => x.tab === tab.id && x.cwd);
      const x = liveSessions().find((l) => l.a.tab === tab.id);
      f = featureOf(x?.cwd || p?.cwd, feats);
    }
    if (!f && ws?.root !== root) f = feats.find((x) => x.main) || feats[0];
    if (f && (ws?.path !== f.path || ws?.root !== root)) { setShared("pqmux.ws", wsOf(root, f)); return; }
    // same workstream, newer facts (stage, task): keep the shared copy current
    const cur = ws?.root === root && feats.find((x) => x.path === ws.path);
    if (cur && JSON.stringify(wsOf(root, cur)) !== JSON.stringify(ws)) setShared("pqmux.ws", wsOf(root, cur));
  }

  // every session the project ever had (pqmux-history keeps <repo>/.git/pqmux/sessions.json)
  loadHistory(root, cx) {
    this.historyAt[root] = Date.now();
    cx.spawn(async (cx) => {
      try {
        const r = await exec(PY, [`${home()}/.local/bin/pqmux-history`, "--root", root, "--json", "list"], { timeout: 60000 });
        if (r.code === 0) { this.history[root] = JSON.parse(r.stdout); cx.notify(); }
      } catch (e) {}
    });
  }

  loadOverview(ws, cx) {
    this.ovAt[ws.path] = Date.now();
    cx.spawn(async (cx) => {
      const o = await call("overview", ws.path);
      if (o && !o.error) { this.ov[ws.path] = o; cx.notify(); }
    });
  }

  resumeSession(root, h) {
    // already open in an agent: go there instead of starting a second copy of the conversation
    const holder = liveSessions().find((x) => x.s?.id === h.id);
    if (holder) { jumpTo(holder); notify({ title: "Already open", body: "That conversation is running in this agent.", timeout: 3000 }); return; }
    if (liveIds().has(h.id)) return;   // open outside these panels, or a resume of it is starting
    // the folder it worked in last inside the project (cwds are in first-seen order)
    const folder = [...(h.cwds || [])].reverse().find((c) => projectOf(c, [root]) === root);
    if (!folder || !h.transcript_exists) return;
    const now = Date.now();
    setShared("pqmux.resuming", Object.fromEntries([...Object.entries(shared("pqmux.resuming") || {}).filter(([, at]) => now - at < 30000), [h.id, now]]));
    const name = (h.title || "resumed").slice(0, 24);
    const argv = [...claudeArgv(), "--resume", h.id];
    const space = spaceFor(root);
    if (space) { run("space.select", { id: space.id }); run("tab.new", { name, space: space.id, folder, argv }); }
    else run("space.new", { name: base(root), folder, tab: name, argv });
    setShared("pqmux.view", "agent");
  }

  roots() {
    const known = (shared("pqmux.roots") || []);
    return this.projects.length ? this.projects.map((p) => p.root) : known;
  }

  // selected project: what the person picked, else the shown space's project
  root() {
    const picked = shared("pqmux.project");
    if (picked) return picked;
    const active = spaces().find((s) => s.active);
    return active ? projectOf(active.folder, shared("pqmux.roots") || []) : null;
  }

  // ---------------------------------------------------------------- actions
  openFeature(root, f, feats) {
    const space = spaceFor(root);
    if (!space) {
      run("space.new", { name: base(root), folder: f.path, tab: f.name, argv: claudeArgv() });
      return;
    }
    const tabs = tabsFor(space, f, feats);
    if (tabs.length) {
      run("space.select", { id: space.id });
      run("tab.select", { id: tabs[0].id });
    } else {
      run("space.select", { id: space.id });
      run("tab.new", { name: f.name, space: space.id, folder: f.path, argv: claudeArgv() });
    }
  }

  addSession(root, f, feats) {
    const space = spaceFor(root);
    const tab = space && tabsFor(space, f, feats)[0];
    if (!tab) return this.openFeature(root, f, feats);
    const ws = wsOf(root, f);
    setShared("pqmux.ws", ws);
    launchIn(ws, "agent");
  }

  // new workstream: a name, then the task (the agent's first message; may stay empty)
  startAdding(cx) {
    this.adding = true;
    this.input = InputState.new({ value: "" });
    this.taskInput = InputState.new({ value: "" });
    this.input.on("submit", () => this.taskInput.focus());
    this.taskInput.on("submit", (_e, cx) => this.createFeature(cx));
    this.input.focus();
    cx.notify();
  }

  createFeature(cx) {
    const name = (this.input?.value() || "").trim();
    const task = (this.taskInput?.value() || "").trim();
    const root = this.root();
    this.adding = false;
    if (!name || !root) { cx.notify(); return; }
    this.busy = true;
    cx.spawn(async (cx) => {
      const f = await call("new-feature", root, name, task);
      this.busy = false;
      if (!f || f.error) {
        notify({ title: "New workstream failed", body: f?.error || "pqmultiplexer.py did not answer", level: "error" });
      } else {
        const list = await call("features", root);
        if (Array.isArray(list)) this.features[root] = list;
        const ws = wsOf(root, (list || []).find((x) => x.path === f.path) || f);
        setShared("pqmux.ws", ws);
        launchIn(ws, "agent", null, task || null);
        if (f.setup) this.pendingSetup = { ws, cmd: f.setup, at: Date.now() };
        notify({ title: `Workstream ${f.name}`, level: "success", timeout: 6000,
          body: [`${f.branch} in ${base(f.path)}`, f.copied?.length ? `copied ${f.copied.join(", ")}` : "",
            f.setup ? `running ${f.setup}` : "", f.ports ? `ports ${f.ports}-${f.ports + 9}` : ""].filter(Boolean).join(" · ") });
      }
      cx.notify();
    });
  }

  removeFeature(root, f, cx) {
    cx.spawn(async (cx) => {
      const r = await call("remove-feature", root, f.path);
      if (!r || r.error) notify({ title: `Can't remove ${f.name}`, body: r?.error || "no answer", level: "warning" });
      else notify({ title: `Removed ${f.name}`, body: `worktree gone, branch ${f.branch} kept`, level: "success" });
      this.loadFeatures(root, cx, true);
    });
  }

  // ---------------------------------------------------------------- render
  render(cx) {
    const t = theme();
    if (this.flyout) {
      const inner = this.panel === "brand" ? this.renderBrand(t) : this.panel === "spacer" ? this.renderSpacer(t)
        : this.panel === "features" ? this.renderFeatures(t, cx) : this.renderProjects(t);
      return div().id(`fly-${this.panel}`).size_full().bg(t.background).child(inner);
    }
    if (collapsed() && (this.panel === "brand" || this.panel === "spacer")) return div().size_full();
    // open Projects / Workstreams report their width, which the rails restore
    if (!collapsed() && (this.panel === "projects" || this.panel === "features")) {
      const key = this.panel === "projects" ? "nav" : "features";
      const inner = this.panel === "projects" ? this.renderProjects(t) : this.renderFeatures(t, cx);
      return div().id(`cw-${key}`).size_full().on_size_change((size, cx) => {
        const w = Math.round(size.width / (settings().zoom || 1));
        const m = shared("pqmux.colw") || {};
        if (!collapsed() && w > RAIL + 20 && Math.abs((m[key] || 0) - w) >= 4) setShared("pqmux.colw", { ...m, [key]: w });
      }).child(inner);
    }
    if (collapsed() && this.panel === "features") return this.renderFeatureRail(t);
    if (this.panel === "brand") return this.renderBrand(t);
    if (this.panel === "spacer") return this.renderSpacer(t);
    if (this.panel === "features") return this.renderFeatures(t, cx);
    if (this.panel === "sessions") return this.renderSessions(t);
    if (this.panel === "empty-agent") return this.renderEmpty(t, "agent");
    if (this.panel === "waiting") return this.renderWaiting(t);
    if (this.panel === "empty-terminal") return this.renderEmpty(t, "terminal");
    if (this.panel === "empty-project") return this.renderEmptyProject(t);
    if (this.panel === "overview") return this.renderOverview(t);
    if (this.panel === "review") return this.renderReview(t, cx);
    if (this.panel === "menu") return this.renderMenu(t);
    if (this.panel === "newproject") return this.renderNewProject(t);
    return this.renderProjects(t);
  }

  heading(t, title, extra) {
    return h_flex().h(30).flex_none().px(12).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title).when(Boolean(extra), (el) => el.child(extra));
  }

  renderBrand(t) {
    const mode = shared("pqmux.rails") || "auto";
    const railBtn = this.flyout
      ? iconBtn(t, "cp-rails-pin", "Keep these panels open (no auto-collapse)", "⇥", () => { setRailMode("open"); closeOverlay(props().overlay); })
      : mode === "open"
        ? iconBtn(t, "cp-rails-auto", "Collapse automatically when the window is narrow", "⇤", () => setRailMode("auto"))
        : iconBtn(t, "cp-rails-close", "Collapse to rails (hover them to open)", "⇤", () => setRailMode("closed"));
    return h_flex().size_full().pl(84).pr(8).gap(2).items_center().text_size(12.5).font_semibold().text_color(t.muted)
      .child(div().flex_1().child("PqMultiplexer")).child(railBtn)
      .when(!this.flyout, (el) => el.child(sidebarIcon(t, "cp-nav-hide", "Hide projects (⌘B)")));
  }
  renderSpacer(t) {
    return h_flex().size_full().pl(navHidden() ? 84 : 8).items_center()
      .when(navHidden(), (el) => el.child(sidebarIcon(t, "cp-nav-show", "Show projects (⌘B)")));
  }

  renderProjects(t) {
    const now = this.now;
    const roots = this.projects.map((p) => p.root);
    if (roots.length && JSON.stringify(roots) !== JSON.stringify(shared("pqmux.roots"))) setShared("pqmux.roots", roots);
    const live = liveSessions();
    const selected = this.root();
    const rows = this.projects.map((p) => {
      const space = spaceFor(p.root);
      const ss = live.filter((x) => projectOf(x.cwd, roots) === p.root);
      const status = worst([...(space ? [space.status] : []), ...ss.map((x) => x.status)]);
      const last = Math.max(p.last || 0, ...ss.map((x) => x.s?.last_api || 0));
      return { ...p, space, ss, status, last, rank: status === "blocked" || status === "working" ? 0 : space ? 1 : 2 };
    }).sort((a, b) => a.rank - b.rank || b.last - a.last || a.name.localeCompare(b.name));
    if (collapsed() && !this.flyout) return this.renderProjectRail(t, rows, selected, now);

    // Claude sessions outside every project (e.g. one started in ~): listed apart, never in a project
    const others = live.filter((x) => !projectOf(x.cwd, roots));
    const otherRows = others.map((x) => {
      const [k, r] = cacheKind(x.s, now, x.status);
      return h_flex().id(`cp-o-${x.a.address}`).h(28).px(6).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
        .when(isFocused(x.a), (el) => el.bg(t.selected)).hover((s) => s.bg(isFocused(x.a) ? t.selected : t.hover))
        .tooltip(`${x.cwd || ""} · not in a project`)
        .on_click(() => jumpTo(x))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: x.a.address, pane: x.a.pane }, 12); })
        .child(mark(t, x.status))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
          .child(`${x.a.space_name} · ${x.s?.title || x.a.title || x.a.address}`))
        .child(div().flex_none().text_size(11.5).text_color(kindColor(t, k)).child(cacheText(k, r)));
    });

    const needs = attention(now).map((q) => {
      const x = q.x;
      const col = q.rank <= 1 ? t.blocked : q.rank === 2 ? t.done : t.blocked;
      return v_flex().id(`cp-n-${x.a.address}`).px(8).py(4).flex_none().rounded(7).cursor_pointer()
        .hover((st) => st.bg(t.hover)).tooltip(x.s?.last_text ? `“…${x.s.last_text}”` : x.cwd || "")
        .on_click(() => jumpTo(x))
        .child(h_flex().gap(6).items_center()
          .child(mark(t, q.rank <= 1 ? "blocked" : q.rank === 2 ? "done" : "idle"))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground)
            .child(`${base(projectOf(x.cwd, roots) || x.cwd || "")} · ${x.s?.title || x.a.title || x.a.address}`)))
        .child(div().pl(20).truncate().text_size(11).text_color(col).child(q.why));
    });

    // pull requests and the default branch with red CI or requested changes: open it, or send a fix
    for (const q of prAttention(roots)) {
      const small = (sid, label, tip, fn) => div().id(sid).flex_none().px(5).rounded(5).text_size(11).text_color(t.dim)
        .hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); fn(); }).child(label);
      needs.push(v_flex().id(`cp-npr-${q.key}`).px(8).py(4).flex_none().rounded(7).cursor_pointer()
        .hover((st) => st.bg(t.hover)).tooltip(`${q.pr.title || ""}\n${q.pr.url || ""}`)
        .on_click(() => { if (q.ws) { selectProject(q.root); setShared("pqmux.ws", q.ws); wantView(q.ws.main ? "overview" : "review", q.ws); } else if (q.pr.url) openIn(null, q.pr.url); })
        .child(h_flex().gap(6).items_center()
          .child(mark(t, "blocked"))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground)
            .child(`${base(q.root)} · ${q.ws ? q.ws.name : q.pr.title || ""}`))
          .when(Boolean(q.ws), (el) => el.child(small(`cp-nfix-${q.key}`, "fix", "Send the fix request to this workstream's agent (starts one if none)", () => sendToAgent(q.ws, q.fix))))
          .when(Boolean(q.pr.url), (el) => el.child(small(`cp-nweb-${q.key}`, "web", "Open on GitHub", () => openIn(null, q.pr.url)))))
        .child(div().pl(20).truncate().text_size(11).text_color(t.blocked).child(q.why)));
    }

    const usage = usageRows(t);
    return v_flex().size_full().min_h(0).text_size(13)
      .when(usage.length > 0, (el) => el
        .child(this.heading(t, "Claude plan", div().text_color(t.dim).opacity(0.8).child("usage · resets in")))
        .child(v_flex().px(6).pb(8).gap(2).children(usage)))
      .when(needs.length > 0, (el) => el
        .child(this.heading(t, "Needs you", div().text_color(t.dim).opacity(0.8).tooltip("⌘J jumps to the first").child(`${needs.length} · ⌘J`)))
        .child(v_flex().px(6).pb(6).gap(1).children(needs)))
      .when(otherRows.length > 0, (el) => el
        .child(this.heading(t, "Other sessions", div().text_color(t.dim).opacity(0.8).child(String(otherRows.length))))
        .child(v_flex().px(6).pb(6).gap(1).children(otherRows)))
      .child(this.heading(t, "Projects", h_flex().gap(6).items_center()
        .child(div().text_color(t.dim).opacity(0.8).child(String(rows.length)))
        .child(div().id("cp-new-project").px(6).rounded(5).text_size(15).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("New project: folder, git, optional GitHub repo")
          .on_click(() => openNewProject()).child("+"))))
      .when(rows.length > 8, (el) => el.child(div().px(10).pb(6).flex_none()
        .child(Input.new(this.filterInput).h(26).px(8).rounded(6).border_1().border_color(this.filter ? t.accent : t.border)
          .bg(t.background).text_size(12).text_color(t.foreground))))
      .child(v_flex().id("cp-projects").flex_1().min_h(0).px(6).pb(8).gap(1).overflow_y_scrollbar()
        .children(this.projectList(t, rows, selected, now)));
  }

  // the folded Projects: open projects as icons with a status dot; hover opens the full panels
  renderProjectRail(t, rows, selected, now) {
    this.projectList(t, rows, selected, now);   // keeps pqmux.porder (⌃1-9) current
    const open = rows.filter((r) => r.ss.length || r.space || busyTerminals(r.root).length);
    const dot = (status) => status === "blocked" ? t.blocked : status === "working" || status === "shell" ? t.working : status === "done" ? t.done : null;
    const item = (r) => {
      const col = dot(r.status);
      return div().id(`rl-p-${r.name}`).relative().size(40).flex_none().rounded(8).cursor_pointer()
        .flex().items_center().justify_center()
        .when(r.root === selected, (el) => el.bg(t.selected)).hover((st) => st.bg(r.root === selected ? t.selected : t.hover))
        .tooltip(r.name).on_click(() => selectProject(r.root))
        .child(r.icon ? div().size(24).rounded(5).overflow_hidden().child(image(r.icon).size(24))
          : h_flex().size(24).rounded(5).items_center().justify_center().bg(t.raised).text_size(13).font_semibold().text_color(t.muted).child((r.name[0] || "?").toUpperCase()))
        .when(Boolean(col), (el) => el.child(div().absolute().right(5).bottom(5).size(8).rounded(4).bg(col).border_1().border_color(t.surface || t.background)));
    };
    return v_flex().id("rl-projects").size_full().pt(4).gap(4).items_center().overflow_y_scrollbar()
      .on_hover((h, cx) => this.railHover(h, cx))
      .children(open.map(item))
      .child(div().w(24).h(1).my(4).bg(t.border))
      .child(div().id("rl-more").size(40).flex().items_center().justify_center().rounded(8).text_size(15).text_color(t.dim)
        .hover((st) => st.bg(t.hover)).tooltip("All projects").child("⋯"));
  }

  // the folded Workstreams: one letter per workstream with its agents' state
  renderFeatureRail(t) {
    const root = this.root();
    const feats = (root && this.features[root]) || [];
    const live = liveSessions().filter((x) => projectOf(x.cwd, shared("pqmux.roots") || [root]) === root);
    const cur = shared("pqmux.ws");
    const item = (f) => {
      const st = worst(live.filter((x) => featureOf(x.cwd, feats) === f).map((x) => x.status));
      const col = st === "blocked" ? t.blocked : st === "working" || st === "shell" ? t.working : st === "done" ? t.done : null;
      const on = cur?.path === f.path;
      return div().id(`rl-w-${f.name}`).relative().size(40).flex_none().rounded(8).cursor_pointer().flex().items_center().justify_center()
        .when(on, (el) => el.bg(t.selected)).hover((s2) => s2.bg(on ? t.selected : t.hover))
        .tooltip(`${f.name}${f.branch && f.branch !== f.name ? ` · ${f.branch}` : ""}`)
        .on_click(() => openWs(wsOf(root, f)))
        .child(div().text_size(13).font_semibold().text_color(on ? t.foreground : t.muted).child(f.main ? "m" : (f.name[0] || "?").toUpperCase()))
        .when(Boolean(col), (el) => el.child(div().absolute().right(5).bottom(5).size(8).rounded(4).bg(col).border_1().border_color(t.surface || t.background)));
    };
    return v_flex().id("rl-features").size_full().pt(4).gap(4).items_center().overflow_y_scrollbar().border_l_1().border_color(t.border)
      .on_hover((h, cx) => this.railHover(h, cx))
      .children(feats.map(item));
  }

  // Projects: busy ones as cards (agents by state, cache), the rest as one-line rows, newest first.
  // ⌃1-9 follow this order (pqmux.porder).
  projectList(t, rows, selected, now) {
    const f = this.filter;
    const match = (r) => !f || r.name.toLowerCase().includes(f) || r.root.toLowerCase().includes(f);
    for (const r of rows) r.busy = busyTerminals(r.root);
    const active = rows.filter((r) => match(r) && (r.ss.length || r.space || r.busy.length));
    const rest = rows.filter((r) => match(r) && !(r.ss.length || r.space || r.busy.length));
    const LIMIT = 10;
    const restShown = f || this.moreOpen ? rest : rest.slice(0, LIMIT);
    const order = [...active, ...restShown].map((r) => r.root);
    if (JSON.stringify(order) !== JSON.stringify(shared("pqmux.porder"))) setShared("pqmux.porder", order);
    const short = (root) => root.startsWith(home()) ? "~" + root.slice(home().length) : root;
    const icon = (r, size) => r.icon
      ? div().size(size).flex_none().rounded(4).overflow_hidden().child(image(r.icon).size(size))
      : h_flex().size(size).flex_none().rounded(4).items_center().justify_center().bg(t.raised)
          .text_size(size * 0.58).font_semibold().text_color(t.muted).child((r.name[0] || "?").toUpperCase());
    const base_ = (r, id, h) => (r.root === selected ? (el) => el.bg(t.selected) : (el) => el)(
      div().id(id).flex_none().rounded(8).cursor_pointer().when(h != null, (el) => el.h(h))
        .hover((s) => s.bg(r.root === selected ? t.selected : t.hover))
        .tooltip(short(r.root))
        .on_click(() => selectProject(r.root))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "project", root: r.root }, 11); }));

    // agents by state: "1 working · 1 needs you · 2 idle"
    const summary = (r) => {
      const n = { blocked: 0, working: 0, shell: 0, done: 0, idle: 0 };
      for (const x of r.ss) n[x.status === "blocked" || (x.status !== "working" && x.s?.asks) ? "blocked" : x.status in n ? x.status : "idle"]++;
      const parts = [["blocked", "needs you", t.blocked], ["working", "working", t.working], ["shell", "shell running", t.working],
        ["done", "done", t.done], ["idle", "idle", t.dim]].filter(([k]) => n[k]).map(([k, label, col]) => [`${n[k]} ${label}`, col, null]);
      // terminals running something: "rsync running"
      const names = [...new Set(r.busy.map((b) => b.name))];
      if (names.length) parts.push([`${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""} running`, t.working,
        r.busy.map((b) => b.p.title).join("\n")]);
      if (!parts.length) return [div().text_color(t.dim).child(r.space ? "open · no agent" : "")];
      return parts.map(([label, col, tip], i) => h_flex().gap(4).items_center()
        .when(i > 0, (el) => el.child(div().text_color(t.dim).opacity(0.6).child("·")))
        .child(div().id(`cp-ps-${r.name}-${i}`).text_color(col).when(Boolean(tip), (el) => el.tooltip(tip)).child(label)));
    };

    const card = (r, i) => {
      const [kind, rem] = groupCache(r.ss, now);
      const showCache = Boolean(kind) && kind !== "new" && kind !== "live" && kind !== "shell";
      return base_(r, `cp-p-${r.name}`, null).px(8).py(7)
        .child(v_flex().gap(3)
          .child(h_flex().gap(8).items_center()
            .child(icon(r, 18))
            .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_medium().text_color(t.foreground).child(r.name))
            .when(r.status && r.status !== "idle", (el) => el.child(mark(t, r.status)))
            .when(i < 9, (el) => el.child(keyHint(t, "⌃", i))))
          .child(h_flex().pl(26).gap(4).items_center().text_size(11.5).children(summary(r))
            .child(div().flex_1())
            .when(showCache, (el) => el.child(div().flex_none().text_size(11).text_color(kindColor(t, kind))
              .tooltip(cacheLong(kind, rem, groupPick(r.ss, now)?.s, now))
              .child(kind === "cold" ? "cache cold" : `cache ${dur(rem)}`)))));
    };
    const line = (r, i) => base_(r, `cp-p-${r.name}`, 30).px(8)
      .child(h_flex().size_full().gap(8).items_center()
        .child(icon(r, 16))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(r.root === selected ? t.foreground : t.muted).child(r.name))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(r.last ? ago(r.last, now) : ""))
        .when(i < 9, (el) => el.child(keyHint(t, "⌃", i))));
    const label = (text, extra) => h_flex().h(24).px(8).pt(4).items_center().justify_between().flex_none()
      .text_size(10.5).font_medium().text_color(t.dim).child(text).when(extra != null, (el) => el.child(extra));

    const out = [];
    if (active.length) {
      out.push(label("ACTIVE"));
      active.forEach((r, i) => out.push(card(r, i)));
    }
    if (restShown.length) {
      out.push(label(active.length ? "RECENT" : "ALL"));
      restShown.forEach((r, i) => out.push(line(r, active.length + i)));
    }
    if (!f && rest.length > LIMIT) out.push(div().id("cp-p-more").px(8).py(4).flex_none().text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.moreOpen = !this.moreOpen; cx.notify(); })
      .child(this.moreOpen ? "show fewer" : `${rest.length - LIMIT} more`));
    if (f && !active.length && !rest.length) out.push(div().px(8).py(6).text_size(12).text_color(t.dim).child(`No project matches “${f}”`));
    return out;
  }

  renderFeatures(t, cx) {
    const now = this.now;
    const root = this.root();
    if (!root) {
      return v_flex().size_full().child(this.heading(t, "Workstreams"))
        .child(div().px(14).text_size(12).text_color(t.dim).child("Pick a project on the left."));
    }
    // features load from the clock in init (a fetch started from render does not run)
    const feats = this.features[root] || [];
    const space = spaceFor(root);
    const live = liveSessions().filter((x) => projectOf(x.cwd, shared("pqmux.roots") || [root]) === root);
    const activeTab = space?.tabs.find((x) => x.active)?.id;

    const plus = div().id("cp-add").px(6).rounded(5).text_size(15).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("New workstream: worktree + branch + Claude")
      .on_click((_e, cx) => this.startAdding(cx)).child("+");

    const wl = feats.map((f) => wsOf(root, f));
    const wo = shared("pqmux.worder");
    if (!wo || wo.root !== root || JSON.stringify(wo.list) !== JSON.stringify(wl)) setShared("pqmux.worder", { root, list: wl });
    const rows = feats.map((f, fi) => {
      const tabs = tabsFor(space, f, feats);
      const ss = live.filter((x) => featureOf(x.cwd, feats) === f);
      const status = worst(ss.map((x) => x.status));
      const [kind, rem] = groupCache(ss, now);
      const shown = shared("pqmux.ws")?.path === f.path;
      const git = [f.branch || "no git", f.dirty ? `±${f.dirty}` : "", f.ahead ? `↑${f.ahead}` : "", f.behind ? `↓${f.behind}` : ""].filter(Boolean).join("  ");
      const id = f.name.replace(/[^a-zA-Z0-9-]/g, "_");
      // a branch with a pull request (the main checkout too, when it is on one), else main's CI
      const pr = prOf(root, f.branch);
      const ci = !pr && f.main ? (shared("pqmux.prs") || {})[root]?.main : null;
      const chip = pr ? prChip(t, pr) : ciChip(t, ci);
      const prUrl = pr?.url || ci?.url;
      const action = (aid, label, tip, fn) => div().id(aid).px(5).rounded(5).text_size(11.5).text_color(t.dim)
        .hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(tip)
        .on_click((e, cx) => { cx.stop_propagation(); fn(cx); }).child(label);

      const head = v_flex().id(`cp-f-${id}`).px(8).py(5).gap(2).rounded(8).cursor_pointer()
        .when(shown, (el) => el.bg(t.selected)).hover((s) => s.bg(shown ? t.selected : t.hover))
        .on_click(() => {
          const ws = wsOf(root, f);
          setShared("pqmux.ws", ws);
          const [sp, tb] = wsTab(ws);
          if (tb) goTab(sp, tb, lastView(ws) || "agent", ws);
          else showView("overview", ws);
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "workstream", ws: wsOf(root, f) }, f.main ? 9 : 11); })
        .child(h_flex().gap(6).items_center()
          .child(mark(t, status))
          .child(div().flex_1().min_w(0).truncate().font_medium().text_color(tabs.length ? t.foreground : t.muted).child(f.name))
          .child(action(`cp-s-${id}`, "+ agent", "Another Claude agent in this workstream", () => this.addSession(root, f, feats)))
          .when(!f.main && !tabs.length, (el) => el.child(action(`cp-rm-${id}`, "remove", "Remove the worktree (branch kept)", (cx) => this.removeFeature(root, f, cx))))
          .when(Boolean(kind), (el) => el.child(div().flex_none().text_size(11.5).text_color(kindColor(t, kind)).child(cacheText(kind, rem))))
          .when(fi < 9, (el) => el.child(keyHint(t, "⌘", fi))))
        .when(Boolean(f.task), (el) => el.child(div().pl(20).truncate().text_size(11.5).text_color(t.muted).child(f.task)))
        .child(h_flex().pl(20).gap(8).items_center().text_size(11.5)
          .when(Boolean(f.stage), (el) => el.child(div().flex_none().px(5).rounded(4).text_size(10.5)
            .bg(t.raised).text_color(f.stage === "merged" ? t.done : f.stage === "review" ? t.accent : t.muted)
            .tooltip({ new: "No commits yet", active: "Work in progress (uncommitted changes)", review: "Committed work not yet merged: review it", merged: "Merged: finish it from the right-click menu" }[f.stage])
            .child(f.stage)))
          .when(Boolean(chip), (el) => el.child(div().id(`cp-pr-${id}`).flex_none().px(5).rounded(4).text_size(10.5).bg(t.raised)
            .text_color(chip[1]).cursor_pointer().tooltip(`${chip[2]} · ${prUrl || ""}\nclick: open on GitHub`)
            .on_click((e, cx) => { cx.stop_propagation(); if (prUrl) openIn(null, prUrl); }).child(chip[0])))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(git))
          .when(Boolean(kind) && kind !== "new", (el) => el.child(div().flex_none().text_color(kindColor(t, kind))
            .child(cacheLong(kind, rem, groupPick(ss, now)?.s, now)))));

      const sessionRows = ss.map((x, i) => {
        const [k, r] = cacheKind(x.s, now, x.status);
        return h_flex().id(`cp-ss-${x.a.address}`).h(24).pl(28).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
          .when(isFocused(x.a), (el) => el.bg(t.hover)).hover((s) => s.bg(t.hover))
          .on_click(() => {
            const ws = wsOf(root, f);
            setShared("pqmux.ws", ws);
            focusAgent(x.a.address);
            if (x.a.space) run("space.select", { id: x.a.space });
            if (x.a.tab) run("tab.select", { id: x.a.tab });
            wantView("agent", ws);
          })
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: x.a.address, pane: x.a.pane }, 20); })
          .child(div().text_size(11).text_color(t.dim).child(i === ss.length - 1 ? "└" : "├"))
          .child(mark(t, x.status))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(isFocused(x.a) ? t.foreground : t.muted)
            .child(x.s?.title || x.a.title || x.a.address))
          .child(div().flex_none().text_size(11.5).text_color(kindColor(t, k)).child(cacheLong(k, r, x.s, now)));
      });
      return v_flex().gap(1).child(head).children(sessionRows);
    });

    return v_flex().size_full().min_h(0).text_size(13)
      .child(this.heading(t, h_flex().gap(6).child("Workstreams").child(div().text_color(t.muted).child(base(root))), plus))
      .when(this.adding, (el) => el.child(v_flex().px(10).pb(8).gap(4)
        .child(div().text_size(11).text_color(t.dim).child("Name"))
        .child(Input.new(this.input).h(30).px(8).rounded(7).border_1().border_color(t.accent).bg(t.background).text_size(12.5).text_color(t.foreground))
        .child(div().pt(2).text_size(11).text_color(t.dim).child("Task: Claude's first message (optional)"))
        .child(Input.new(this.taskInput).h(30).px(8).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground))
        .child(div().text_size(11).text_color(t.dim).child(`Enter: worktree ${base(root)}.worktrees/<name> on feat/<name>, copies .env / .worktreeinclude files, installs, starts Claude`))))
      .when(this.busy, (el) => el.child(div().px(14).pb(6).text_size(11.5).text_color(t.dim).child("creating worktree…")))
      .child(v_flex().id("cp-features").flex_1().min_h(0).px(6).pb(8).gap(4).overflow_y_scrollbar()
        .when(!feats.length, (el) => el.child(div().px(8).text_size(12).text_color(t.dim).child("loading…")))
        .children(rows)
        .child(this.renderHistory(t, root)));
  }

  renderHistory(t, root) {
    const now = this.now;
    const ids = liveIds();
    // live ones are open already; empty ones (no prompt, e.g. only a slash command) have nothing to resume
    const all = (this.history[root] || []).filter((h) => !ids.has(h.id) && (h.prompts || 0) > 0);
    const shown = this.historyOpen ? all.slice(0, 40) : all.slice(0, 5);
    const link = (id, label, tip, fn) => div().id(id).px(5).rounded(5).text_size(11.5).text_color(t.dim)
      .hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(tip)
      .on_click((e, cx) => { cx.stop_propagation(); fn(cx); }).child(label);
    const rows = shown.map((h) => {
      const id = h.id.slice(0, 8);
      const canResume = h.transcript_exists && (h.cwds || []).some((c) => projectOf(c, [root]) === root);
      const title = h.title || (h.first_prompt || "").split("\n")[0] || "(untitled)";
      return v_flex().id(`cp-h-${id}`).px(8).py(4).gap(1).rounded(7).hover((s) => s.bg(t.hover))
        .tooltip(`${h.first_prompt || ""}\n\n${h.id}`.trim())
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(title))
          .when(canResume, (el) => el.child(link(`cp-hr-${id}`, "resume", "Continue this conversation in a new agent tab", () => this.resumeSession(root, h))))
          .child(link(`cp-hd-${id}`, "delete", "Delete this conversation for good (asks first)", () => askDelete({ id: h.id, title })))
          .child(link(`cp-hl-${id}`, "log", "Open the readable conversation in VS Code",
            (cx) => cx.spawn(async () => { try { await exec("open", ["-a", "Visual Studio Code", h.log]); } catch (e) {} }))))
        .child(div().truncate().text_size(11).text_color(t.dim)
          .child([h.workstream || "-", `${h.prompts || 0} prompts`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "", h.last_active ? `${ago(h.last_active, now)} ago` : "", !h.transcript_exists ? "log only" : ""].filter(Boolean).join(" · ")));
    });
    const more = all.length > 5 ? div().id("cp-h-more").px(8).py(2).text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.historyOpen = !this.historyOpen; cx.notify(); })
      .child(this.historyOpen ? "show fewer" : `show all ${all.length}`) : null;
    return v_flex().pt(10).gap(1)
      .child(h_flex().px(8).h(24).items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
        .child("History").child(div().opacity(0.8).child(String(all.length))))
      .when(!this.history[root], (el) => el.child(div().px(8).text_size(11.5).text_color(t.dim).child("reading past sessions…")))
      .when(Boolean(this.history[root]) && !all.length, (el) => el.child(div().px(8).text_size(11.5).text_color(t.dim).child("no past sessions yet")))
      .children(rows)
      .when(Boolean(more), (el) => el.child(more));
  }

  // strip over the terminals: the shown tab's sessions with their cache timers
  // keep the right side on the shown workstream: its agent, its chosen shell, the right stack child
  syncView() {
    // after a reload the layout comes back at its saved widths: fold it again if it was folded
    if (!this.railsInit) {
      this.railsInit = true;
      if (collapsed()) { run("layout.resize", { id: "nav", px: RAIL }); run("layout.resize", { id: "features-col", px: RAIL }); }
    }
    autoRails(this.vw);
    const tab = shownTab();
    if (!tab) return;
    const roots = shared("pqmux.roots") || [];
    const sel = shared("pqmux.project");
    const tabRoot = tabProject(tab.id, roots);
    if (tab.id !== this.syncedTab && this.syncedTab && tabRoot !== sel) setShared("pqmux.project", tabRoot || null);  // switched elsewhere
    const away = Boolean(shared("pqmux.project")) && tabRoot !== shared("pqmux.project");
    let tp = tabPanes(tab.id);
    const pend = shared("pqmux.pending");
    // a pane being started: once it is there, show it (focusing it also brings its tab, even if
    // the tab switch before the split was refused)
    if (pend) {
      const fresh = tabPanes(pend.tab).all.find((p) => !pend.known.includes(p.pane));
      if (fresh && pend.kind === "agent") {
        const like = shared("pqmux.agentlike") || [];
        if (!like.includes(fresh.pane)) { setShared("pqmux.agentlike", [...like, fresh.pane].slice(-50)); tp = tabPanes(tab.id); }
        if (agents().some((a) => a.pane === fresh.pane)) {   // Claude is up: show it
          setShared("pqmux.pending", null);
          setShared("pqmux.agentsel", { ...(shared("pqmux.agentsel") || {}), [pend.tab]: fresh.terminal });
          run("layout.select", { stack: "view", child: "agent" });
          focusAgent(fresh.terminal);
        }
      } else if (fresh) {
        setShared("pqmux.pending", null);
        pickShell(pend.tab, fresh.terminal);
        run("pane.focus", { terminal: fresh.terminal });
      }
      if (shared("pqmux.pending") && Date.now() - pend.at > 30000) setShared("pqmux.pending", null);
    }
    if (tab.id !== this.syncedTab) {   // a different workstream: show its first agent
      this.syncedTab = tab.id;
      const a = agentFor(tab.id, tp);
      if (a && a !== focused()?.agent) run("agent.focus", { terminal: a });
    }
    const want = (shared("pqmux.term") || {})[tab.id];
    const cur = terminalBlock();
    const target = tp.shells.find((p) => p.terminal === want)?.terminal
      || (tp.shells.some((p) => p.terminal === cur) ? cur : tp.shells[0]?.terminal);
    if (target && target !== cur) setTerminalBlock(target);
    // a stack switch made outside the strip (palette, keys, CLI) becomes the wanted view
    const now = activeView();
    let v = wantedView();
    if (this.lastChild && now !== this.lastChild && !["noagent", "noterm", "noproject", "waiting"].includes(now)) {
      const w = now;
      // setShared lands later, so use the new view in this pass too
      if (w !== "noproject" && w !== v) { setShared("pqmux.view", w); remember(w); v = w; }
    }
    const child = away && (v === "agent" || v === "terminal") ? "noproject" : childFor(v, tp);
    if (now !== child) run("layout.select", { stack: "view", child });
    if (child === "agent" && now === "waiting") { const a = agentFor(tab.id, tp); if (a) run("agent.focus", { terminal: a }); }
    const watch = shared("pqmux.watch") || {};
    for (const addr of Object.keys(watch)) {
      const x = liveSessions().find((l) => l.a.address === addr);
      if (!x || (x.status !== "working" && x.status !== "shell")) setWatch(addr, false);
    }
    // entering the Terminal view of a workstream without a shell (switch, new workstream): start one
    const visit = `${tab.id}|${v}`;
    if (child !== "noterm") this.shellVisit = visit;
    else if (this.shellVisit !== visit && tp.all.length) { this.shellVisit = visit; autoShell(tab.id, tp); }
    this.lastChild = child;
    // settled on a workstream (its tab is the shown one): keep its view for the next visit
    const ws = shared("pqmux.ws");
    if (!away && ws && wsTab(ws)[1]?.id === tab.id) remember(v, ws);
  }

  // ------------------------------------------------------------- New project dialog
  initNewProject(cx) {
    this.np = { parent: null, roots: [], gh: false, login: null, readme: true, claude_md: true, gitignore: ["macos"],
      remote: "none", visibility: "private", start: true, busy: false, error: null };
    this.npName = InputState.new({ value: "", placeholder: "my-project" });
    this.npDesc = InputState.new({ value: "", placeholder: "What it is (optional): README, CLAUDE.md, GitHub" });
    this.npUrl = InputState.new({ value: "", placeholder: "git@github.com:you/repo.git" });
    this.npTask = InputState.new({ value: "", placeholder: "First message for Claude (optional)" });
    this.npName.on("change", (_e, cx) => cx.notify());
    this.npName.on("submit", (_e, cx) => this.createProject(cx));
    this.npName.focus();
    cx.spawn(async (cx) => {
      const g = await call("gh-user");
      if (g) {
        Object.assign(this.np, { gh: g.gh, login: g.login, roots: g.roots || [] });
        this.np.parent = this.np.parent || (g.roots || [])[0] || g.home;
        this.home = g.home;
        cx.notify();
      }
    });
  }

  pickParent(cx) {
    cx.spawn(async (cx) => {
      try {
        const start = this.np.parent || home();
        const r = await exec("osascript", ["-e", `POSIX path of (choose folder with prompt "Where should the new project folder go?" default location (POSIX file ${JSON.stringify(start)}))`], { timeout: 600000 });
        const dir = (r.stdout || "").trim().replace(/\/$/, "");
        if (r.code === 0 && dir) { this.np.parent = dir; cx.notify(); }
      } catch (e) {}
    });
  }

  createProject(cx) {
    const np = this.np;
    const name = this.npName.value().trim();
    if (np.busy) return;
    if (!/^[A-Za-z0-9._-]+$/.test(name)) { np.error = "Name: letters, digits, dot, dash and underscore only"; cx.notify(); return; }
    if (!np.parent) { np.error = "Pick a location"; cx.notify(); return; }
    if (np.remote === "url" && !this.npUrl.value().trim()) { np.error = "Enter the remote's URL"; cx.notify(); return; }
    np.busy = true; np.error = null; cx.notify();
    const spec = { parent: np.parent, name, description: this.npDesc.value().trim(), readme: np.readme, claude_md: np.claude_md,
      gitignore: np.gitignore, remote: np.remote === "url" ? "url" : np.remote === "none" ? "none" : "github",
      visibility: np.remote === "public" ? "public" : "private", url: this.npUrl.value().trim() };
    cx.spawn(async (cx) => {
      const r = await call("new-project", JSON.stringify(spec));
      np.busy = false;
      if (!r || r.error) { np.error = r?.error || "pqmultiplexer.py did not answer"; cx.notify(); return; }
      post("pqmux.created", { path: r.path, start: np.start, task: this.npTask.value().trim() });
      notify({ title: `Project ${r.name}`, level: r.notes?.some((n) => /fail|not made|not found/.test(n)) ? "warning" : "success", timeout: 8000,
        body: [r.path.replace(home(), "~"), r.web || "", ...(r.notes || [])].filter(Boolean).join(" · ") });
      closeOverlay(props().overlay);
    });
  }

  renderNewProject(t) {
    const np = this.np;
    const tilde = (p) => (p && home() && p.startsWith(home()) ? "~" + p.slice(home().length) : p || "");
    const label = (x) => div().pt(12).pb(5).text_size(11.5).font_medium().text_color(t.dim).child(x);
    const chip = (id, text, on, fn, tip) => h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(7).cursor_pointer()
      .border_1().border_color(on ? t.accent : t.border).when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(on ? t.selected : t.hover))
      .text_size(12).text_color(on ? t.foreground : t.muted).when(Boolean(tip), (el) => el.tooltip(tip))
      .on_click((_e, cx) => { fn(cx); cx.notify(); }).child(text);
    const check = (id, text, key, tip) => chip(id, `${np[key] ? "✓ " : ""}${text}`, np[key], () => { np[key] = !np[key]; }, tip);
    const field = (state) => Input.new(state).h(30).px(8).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground);
    const name = this.npName.value().trim();
    const where = np.parent ? `${tilde(np.parent)}/${name || "…"}` : "…";
    const btn = (id, text, solid, fn) => h_flex().id(id).h(30).px(14).flex_none().items_center().rounded(7).cursor_pointer()
      .when(solid, (el) => el.bg(t.accent).text_color(t.background || "#fff")).when(!solid, (el) => el.border_1().border_color(t.border).text_color(t.foreground))
      .when(solid && np.busy, (el) => el.opacity(0.6))
      .hover((s) => s.opacity(0.85)).on_click((_e, cx) => fn(cx)).child(text);
    const roots = [...new Set([...(np.roots || []), ...(np.parent ? [np.parent] : [])])];
    return v_flex().id("np").size_full().p(20).bg(t.popover).text_size(12.5).text_color(t.foreground).overflow_y_scrollbar()
      .on_key_down((e) => { if (e.key === "escape") closeOverlay(props().overlay); })
      .child(div().text_size(16).font_semibold().child("New project"))
      .child(label("Name")).child(field(this.npName))
      .child(label("Description")).child(field(this.npDesc))
      .child(label("Location"))
      .child(h_flex().gap(6).flex_wrap().children(roots.map((r, i) => chip(`np-root-${i}`, tilde(r), np.parent === r, () => { np.parent = r; })))
        .child(chip("np-pick", "Choose folder…", false, (cx) => this.pickParent(cx), "Pick any folder (it is added to the project folders)")))
      .child(div().pt(6).text_size(11.5).text_color(t.dim).child(`Creates ${where} · git, branch main`))
      .child(label("Start with"))
      .child(h_flex().gap(6).flex_wrap()
        .child(check("np-readme", "README.md", "readme"))
        .child(check("np-claude", "CLAUDE.md", "claude_md", "Project instructions for Claude, to fill in")))
      .child(div().pt(8).text_size(11.5).text_color(t.dim).child(".gitignore (pick any; none = no file)"))
      .child(h_flex().pt(4).gap(6).flex_wrap().children(["macos", "node", "python", "go", "rust"].map((g) => {
        const on = np.gitignore.includes(g);
        return chip(`np-gi-${g}`, `${on ? "✓ " : ""}${{ macos: "macOS", node: "Node", python: "Python", go: "Go", rust: "Rust" }[g]}`, on,
          () => { np.gitignore = on ? np.gitignore.filter((x) => x !== g) : [...np.gitignore, g]; });
      })))
      .child(label(`Remote${np.login ? ` · GitHub as ${np.login}` : np.gh ? " · gh is not signed in" : ""}`))
      .child(h_flex().gap(6).flex_wrap()
        .child(chip("np-r-none", "None (local only)", np.remote === "none", () => { np.remote = "none"; }))
        .when(np.gh && Boolean(np.login), (el) => el
          .child(chip("np-r-priv", "New GitHub repo · private", np.remote === "private", () => { np.remote = "private"; }, "gh repo create --private, then push"))
          .child(chip("np-r-pub", "New GitHub repo · public", np.remote === "public", () => { np.remote = "public"; }, "gh repo create --public, then push")))
        .child(chip("np-r-url", "Existing remote URL", np.remote === "url", () => { np.remote = "url"; this.npUrl.focus(); }, "Sets origin and pushes main")))
      .when(np.remote === "url", (el) => el.child(div().pt(6).child(field(this.npUrl))))
      .child(label("Then"))
      .child(h_flex().gap(6).child(check("np-start", "Start Claude in it", "start")))
      .when(np.start, (el) => el.child(div().pt(6).child(field(this.npTask))))
      .when(Boolean(np.error), (el) => el.child(div().pt(12).text_size(12).text_color(t.blocked).child(np.error)))
      .child(div().flex_1().min_h(16))
      .child(h_flex().pt(14).gap(8).justify_end()
        .child(btn("np-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(btn("np-create", np.busy ? "Creating…" : "Create project", true, (cx) => this.createProject(cx))));
  }

  renderMenu(t) {
    const items = menuItems(props());
    const actions = items.map((it, i) => [it, i]).filter(([it]) => it.run);
    const close = () => closeOverlay(props().overlay);
    const choose = (it) => { close(); it.run(); };
    return v_flex().id("pm-menu").track_focus(this.handle).size_full().p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        const pos = actions.findIndex(([, i]) => i === this.at);
        if (e.key === "down") this.at = actions[(pos + 1) % actions.length]?.[1];
        else if (e.key === "up") this.at = actions[(pos - 1 + actions.length) % actions.length]?.[1];
        else if (e.key === "enter") { const it = items[this.at]; if (it?.run) choose(it); }
        else if (e.key === "escape") close();
        else return;
        cx.notify();
      })
      .children(items.map((it, i) => {
        if (it.sep) return div().mx(7).my(4).h(1).flex_none().bg(t.border);
        if (it.title) return div().px(8).pt(i ? 6 : 3).pb(3).flex_none().truncate().text_size(11).font_medium().text_color(t.dim).child(it.title);
        return h_flex().id(`pm-${i}`).h(30).flex_none().px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(it.danger ? t.blocked : t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click(() => choose(it))
          .child(svg(ICON(it.icon || "terminal")).size(14).flex_none().text_color(it.danger ? t.blocked : t.muted))
          .child(div().flex_1().truncate().child(it.label));
      }));
  }

  renderOverview(t) {
    const ws = shared("pqmux.ws");
    if (!ws) return v_flex().size_full().items_center().justify_center().text_size(13).text_color(t.muted).child("Pick a workstream");
    const o = this.ov[ws.path];
    const now = this.now;
    // pictures: shown at their size (retina screenshots at half), at most maxW wide; click opens the file
    const picture = (x, id, maxW) => {
      const w0 = x.w >= 1400 ? x.w / 2 : x.w;
      const w = Math.max(16, Math.min(maxW, w0)), h = Math.round(w * x.h / x.w);
      return div().id(id).flex_none().w(w).h(h).rounded(6).overflow_hidden().border_1().border_color(t.border).cursor_pointer()
        .tooltip(`${x.alt || x.name} · ${x.w}×${x.h} · click to open`)
        .on_click((_e, cx) => cx.spawn(async () => { try { await exec("open", [`${home()}/.config/herdr-app/${x.src}`]); } catch (e) {} }))
        .child(image(x.src).w(w).h(h));
    };
    const inReadme = new Set((o?.readme_parts || []).filter((p) => p.img).map((p) => p.img.src));
    const shots = (o?.shots || []).filter((x) => !inReadme.has(x.src));
    const section = (title, extra) => h_flex().pt(18).pb(6).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title).when(extra != null, (el) => el.child(extra));
    const btn = (id, label, solid, fn, tip) => h_flex().id(id).h(28).px(12).flex_none().items_center().rounded(7).cursor_pointer()
      .text_size(12.5).font_medium().when(solid, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!solid, (el) => el.border_1().border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(tip), (el) => el.tooltip(tip)).on_click(fn).child(label);
    const short = ws.path.startsWith(home()) ? "~" + ws.path.slice(home().length) : ws.path;

    // scripts, grouped
    const groups = {};
    for (const sc of o?.scripts || []) (groups[sc.group] = groups[sc.group] || []).push(sc);
    const scriptRows = Object.entries(groups).map(([g, list]) => v_flex().gap(1)
      .child(div().pt(6).pb(2).text_size(11).text_color(t.dim).child(g))
      .children(list.map((sc, i) => h_flex().id(`ov-s-${g}-${i}`).h(28).px(8).gap(10).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).tooltip(`Run in a new terminal: ${sc.cmd}`)
        .on_click(() => launchIn(ws, "terminal", sc.cmd))
        .child(div().text_size(11).text_color(t.accent).child("▶"))
        .child(div().w(180).flex_none().truncate().text_size(12.5).text_color(t.foreground).child(sc.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).font_family("Menlo").child(sc.cmd)))));

    // this workstream's past sessions
    const ids = liveIds();
    const hist = (this.history[ws.root] || []).filter((h) => (h.workstream || "main") === ws.name)
      .map((h) => ({ ...h, live: ids.has(h.id) }));
    const histRows = hist.slice(0, 12).map((h) => {
      const id = h.id.slice(0, 8);
      const canResume = h.transcript_exists && (h.cwds || []).some((c) => within(c, ws.path));
      return h_flex().id(`ov-h-${id}`).px(8).py(5).gap(10).items_center().rounded(6).hover((s) => s.bg(t.hover))
        .tooltip(`${h.first_prompt || ""}`.slice(0, 400))
        .child(div().flex_none().w(8).h(8).rounded(4).bg(h.live ? t.working : t.border))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12.5).text_color(t.foreground).child(h.title || (h.first_prompt || "").split("\n")[0] || "(untitled)"))
          .child(div().truncate().text_size(11).text_color(t.dim)
            .child([h.last_active ? `${ago(h.last_active, now)} ago` : "", `${h.prompts || 0} prompts`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "", (h.branches || []).join(", "), h.live ? "live" : ""].filter(Boolean).join(" · "))))
        .when(canResume && !h.live, (el) => el.child(btn(`ov-hr-${id}`, "Resume", false, () => this.resumeSession(ws.root, h))))
        .when(!h.live, (el) => el.child(btn(`ov-hd-${id}`, "Delete", false, () => askDelete({ id: h.id, title: h.title || (h.first_prompt || "").split("\n")[0] }), "Delete this conversation for good (asks first)")))
        .child(btn(`ov-hl-${id}`, "Log", false, (_e, cx) => cx.spawn(async () => { try { await exec("open", ["-a", "Visual Studio Code", h.log]); } catch (e) {} })));
    });

    return v_flex().id("ov").size_full().px(24).pb(24).overflow_y_scrollbar()
      .child(h_flex().pt(16).gap(10).items_center()
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child(ws.name))
        .child(div().text_size(12).text_color(t.dim).child(`${base(ws.root)} · ${ws.branch || ""}`)))
      .child(div().pt(2).text_size(11.5).text_color(t.dim).child(short))
      .when(Boolean(ws.task), (el) => el.child(div().pt(8).text_size(13).text_color(t.foreground).child(`Task: ${ws.task}`)))
      .when(Boolean(ws.ports), (el) => el.child(div().pt(4).text_size(11.5).text_color(t.dim)
        .child(`Ports ${ws.ports}–${ws.ports + 9}: PORT=${ws.ports} and its own COMPOSE_PROJECT_NAME in this workstream's agents and terminals`)))
      .child(h_flex().pt(12).gap(8).flex_wrap()
        .child(btn("ov-agent", "Start Claude", true, () => launchIn(ws, "agent"), "A new Claude Code agent in this workstream"))
        .child(btn("ov-term", "Open terminal", false, () => launchIn(ws, "terminal")))
        .when(!ws.main, (el) => el.child(btn("ov-review", "Review", false, () => showView("review"), "Diff against the base branch, comment on lines, send to the agent")))
        .when(Boolean(o?.setup), (el) => el.child(btn("ov-setup", `Set up: ${o?.setup}`, false, () => launchIn(ws, "terminal", o.setup), "Install dependencies in a terminal")))
        .when(Boolean(o?.web?.url), (el) => el.child(btn("ov-web", `${o.web.host === "github.com" ? "GitHub" : o.web.host === "gitlab.com" ? "GitLab" : o.web.host} ↗`, false,
          (_e, cx) => cx.spawn(async () => { try { await exec("open", [ws.main ? o.web.url : `${o.web.url}/tree/${ws.branch}`]); } catch (e) {} }),
          ws.main ? `Open ${o.web.url} in the browser` : `Open the ${ws.branch} branch on ${o.web.host} (once pushed)`)))
        .child(btn("ov-code", "VS Code ↗", false, (_e, cx) => cx.spawn(async () => { try { await exec("open", ["-a", "Visual Studio Code", ws.path]); } catch (e) {} }))))
      .when(Boolean(o?.agent_docs?.length), (el) => el.child(div().pt(8).text_size(11.5).text_color(t.dim).child(`Agent instructions: ${o.agent_docs.join(", ")}`)))
      .child(section("Handoff", o?.handoff ? `${o.handoff.auto ? "automatic" : "by an agent"} · ${ago(o.handoff.mtime, now)} ago` : null))
      .child(h_flex().gap(8).pb(6)
        .child(btn("ov-ho-ask", "Ask agent for a handoff", false, () => sendToAgent(ws, "/handoff", false), "Types /handoff into this workstream's agent: it writes decisions, failures and next steps"))
        .when(Boolean(o?.handoff), (el) => el.child(btn("ov-ho-open", "Open", false, () => openIn("Visual Studio Code", o.handoff.path)))))
      .when(Boolean(o?.handoff), (el) => el.child(div().p(14).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .child(TextView.markdown(`ov-ho-${o.handoff.path}`, o.handoff.text).text_size(12.5))))
      .when(Boolean(o) && !o.handoff, (el) => el.child(div().text_size(12).text_color(t.dim)
        .child("No handoff yet. The next session here gets the newest one at start; one is written automatically when a session ends.")))
      .child(section("Scripts", String((o?.scripts || []).length)))
      .when(!o, (el) => el.child(div().text_size(12).text_color(t.dim).child("looking…")))
      .when(Boolean(o) && !(o.scripts || []).length, (el) => el.child(div().text_size(12).text_color(t.dim)
        .child("No scripts found (package.json, Makefile, justfile, Taskfile, pyproject, deno, cargo, go, compose, scripts/).")))
      .children(scriptRows)
      .child(section("History", String(hist.length)))
      .when(!hist.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(this.history[ws.root] ? "no sessions in this workstream yet" : "reading…")))
      .children(histRows)
      .when(shots.length > 0, (el) => el.child(section("Screenshots", shots.map((x) => x.name).join(", ")))
        .child(v_flex().gap(10).pb(6).children(shots.map((x, i) => picture(x, `ov-shot-${i}`, 760)))))
      .child(section("README", o?.readme_path ? base(o.readme_path) : null))
      .when(Boolean(o?.readme), (el) => el.child(v_flex().p(16).gap(8).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .children((o.readme_parts?.length ? o.readme_parts : [{ md: o.readme }]).map((part, i) => part.img
          ? picture(part.img, `ov-rimg-${i}`, 720)
          : TextView.markdown(`ov-readme-${ws.path}-${i}`, part.md).text_size(13)))))
      .when(Boolean(o) && !o.readme, (el) => el.child(div().text_size(12).text_color(t.dim).child("No README.")));
  }

  // ---------------------------------------------------------------- review
  // The workstream's branch against its base: files, a file's diff, comments on lines, then one
  // message to the workstream's agent with all comments. Plus reviewer agent, merge, PR, finish.
  renderReview(t, cx) {
    const ws = shared("pqmux.ws");
    const center = (msg) => v_flex().size_full().items_center().justify_center().gap(6).text_size(13).text_color(t.muted).child(msg);
    if (!ws) return center("Pick a workstream");
    if (ws.main || !ws.branch) return center(`${ws.name} is the base branch. Pick a workstream to review its changes against it.`);
    const r = this.rv[ws.path];
    const d = r?.data;
    if (!d) return center("reading changes…");
    if (d.error) return center(d.error);
    this.sel = this.sel || {};
    const files = d.files || [];
    const sel = this.sel[ws.path] && files.some((f) => f.file === this.sel[ws.path]) ? this.sel[ws.path] : null;
    const comments = (this.comments[ws.path] = this.comments[ws.path] || []);
    const btn = (id, label, solid, fn, tip) => h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(7).cursor_pointer()
      .text_size(12).font_medium().when(solid, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!solid, (el) => el.border_1().border_color(t.border).text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)))
      .when(Boolean(tip), (el) => el.tooltip(tip)).on_click(fn).child(label);
    const pick = (file) => (_e, cx) => {
      this.sel[ws.path] = file; this.commenting = null; cx.notify();
      cx.spawn(async (cx) => { await this.loadDiff(ws, file); cx.notify(); });
    };
    const send = (_e, cx) => {
      const lines = comments.map((c, i) => `${i + 1}. ${c.file}:${c.line} \`${c.code.trim().slice(0, 120)}\`\n   ${c.text}`);
      const msg = `Review comments on ${ws.branch} (against ${ws.base || "main"}):\n${lines.join("\n")}\nAddress each one, then say what you changed.`;
      cx.spawn(async (cx) => { if (await sendToAgent(ws, msg)) { this.comments[ws.path] = []; cx.notify(); } });
    };

    const fileRows = files.map((f) => h_flex().id(`rv-f-${f.file}`).h(26).px(8).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
      .when(f.file === sel, (el) => el.bg(t.selected)).hover((st) => st.bg(f.file === sel ? t.selected : t.hover))
      .tooltip(f.file).on_click(pick(f.file))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(f.file.split("/").pop()))
      .when(f.new, (el) => el.child(div().text_size(10.5).text_color(t.done).child("new")))
      .child(div().flex_none().text_size(11).text_color(t.done).child(f.add != null ? `+${f.add}` : "bin"))
      .child(div().flex_none().text_size(11).text_color(t.blocked).child(f.del ? `−${f.del}` : ""))
      .when(comments.some((c) => c.file === f.file), (el) => el.child(div().text_size(10.5).text_color(t.accent).child("●"))));

    // the selected file's diff, line by line; click a line to comment on it
    const rows = [];
    const text = sel ? this.diffs[`${ws.path}|${sel}`] : null;
    if (sel && text == null) rows.push(div().p(12).text_size(12).text_color(t.dim).child("loading diff…"));
    if (text != null) {
      let n = 0, count = 0;
      for (const l of text.split("\n")) {
        if (count++ > 3000) { rows.push(div().p(8).text_size(11.5).text_color(t.dim).child("… diff cut at 3000 lines; open the file in VS Code for the rest")); break; }
        if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename|old mode|new mode)/.test(l)) continue;
        let kind = "ctx", line = null, body = l.slice(1);
        if (l.startsWith("@@")) { const m = /\+(\d+)/.exec(l); n = m ? +m[1] : n; kind = "hunk"; body = l; }
        else if (l.startsWith("+")) { kind = "add"; line = n++; }
        else if (l.startsWith("-")) { kind = "del"; }
        else if (l.startsWith(" ")) { line = n++; }
        else if (!l) continue;
        else { kind = "hunk"; body = l; }
        const bg = kind === "add" ? "#32d74b1f" : kind === "del" ? "#ff453a1f" : kind === "hunk" ? t.surface : null;
        const key = `${sel}:${line}`;
        const row = h_flex().id(`rv-l-${count}`).min_h(19).flex_none().items_start().when(Boolean(bg), (el) => el.bg(bg))
          .when(line != null, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click((_e, cx) => {
            this.commenting = { file: sel, line, code: body };
            this.cinput = InputState.new({ value: "" });
            this.cinput.on("submit", (_e, cx) => {
              const v = this.cinput.value().trim();
              if (v) comments.push({ ...this.commenting, text: v });
              this.commenting = null; cx.notify();
            });
            this.cinput.focus(); cx.notify();
          }))
          .child(div().w(46).flex_none().pr(8).text_right().text_size(11).text_color(t.dim).font_family("Menlo").child(line != null ? String(line) : ""))
          .child(div().w(12).flex_none().text_size(12).font_family("Menlo").text_color(kind === "add" ? t.done : kind === "del" ? t.blocked : t.dim)
            .child(kind === "add" ? "+" : kind === "del" ? "−" : ""))
          .child(div().flex_1().min_w(0).text_size(12).font_family("Menlo").whitespace_normal()
            .text_color(kind === "hunk" ? t.dim : t.foreground).child(body.replace(/\t/g, "    ") || " "));
        rows.push(row);
        comments.forEach((c, i) => {
          if (`${c.file}:${c.line}` !== key) return;
          rows.push(h_flex().mx(58).my(3).px(10).py(6).gap(8).flex_none().items_start().rounded(7).bg(t.raised).border_1().border_color(t.accent)
            .child(div().flex_1().text_size(12).text_color(t.foreground).child(c.text))
            .child(div().id(`rv-cx-${i}`).text_size(12).text_color(t.dim).cursor_pointer().hover((st) => st.text_color(t.foreground))
              .on_click((_e, cx) => { comments.splice(i, 1); cx.notify(); }).child("×")));
        });
        if (this.commenting && this.commenting.file === sel && this.commenting.line === line && line != null) {
          rows.push(v_flex().mx(58).my(3).gap(3).flex_none()
            .child(Input.new(this.cinput).h(30).px(8).rounded(7).border_1().border_color(t.accent).bg(t.background).text_size(12.5).text_color(t.foreground))
            .child(div().text_size(11).text_color(t.dim).child("Enter adds the comment · Esc or another line to cancel")));
        }
      }
    }

    const ahead = (d.commits || []).length;
    return v_flex().size_full().min_h(0).text_size(13)
      .child(v_flex().px(16).pt(12).pb(8).gap(6).flex_none()
        .child(h_flex().gap(10).items_center()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(ws.name))
          .child(div().text_size(12).text_color(t.dim).child(`${ws.branch} vs ${ws.base || "main"} · ${ahead} commit${ahead === 1 ? "" : "s"} · ${files.length} files${d.dirty ? " · uncommitted changes included" : ""}`)))
        .when(Boolean(ws.task), (el) => el.child(div().truncate().text_size(12).text_color(t.muted).child(`Task: ${ws.task}`)))
        .child(h_flex().gap(6).flex_wrap()
          .child(btn("rv-send", comments.length ? `Send ${comments.length} comment${comments.length === 1 ? "" : "s"} to agent` : "Click a line to comment", comments.length > 0,
            comments.length ? send : () => {}, "All comments as one message to this workstream's agent (starts one if none runs)"))
          .child(btn("rv-ask", "Ask an agent to review", false, () => askReviewer(ws), "A new Claude reads the diff and reports findings; it doesn't edit"))
          .child(btn("rv-merge", `Merge into ${ws.base || "main"}`, false, () => mergeWs(ws), "Runs git merge in the main checkout, in a terminal you can watch"))
          .child(btn("rv-pr", "Push + PR", false, () => prWs(ws), "git push, then gh pr create --fill"))
          .when(ws.stage === "merged", (el) => el.child(btn("rv-finish", "Finish", false, (_e, cx) => cx.spawn(async () => finishWs(ws)), "Remove the worktree and delete the merged branch")))))
      .child(h_flex().flex_1().min_h(0).border_t_1().border_color(t.border)
        .child(v_flex().id("rv-files").w(240).flex_none().p(6).gap(1).border_r_1().border_color(t.border).overflow_y_scrollbar()
          .when(!files.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("No changes against the base yet.")))
          .children(fileRows)
          .when(ahead > 0, (el) => el.child(div().pt(12).px(8).pb(4).text_size(11).font_medium().text_color(t.dim).child("Commits"))
            .children((d.commits || []).map((c) => div().px(8).py(1).truncate().text_size(11.5).text_color(t.muted).child(`${c.sha} ${c.subject}`)))))
        .child(v_flex().id("rv-diff").flex_1().min_w(0).py(6).overflow_y_scrollbar()
          .when(!sel, (el) => el.child(div().p(16).text_size(12.5).text_color(t.dim).child(files.length ? "Pick a file on the left." : "")))
          .children(rows)));
  }

  renderEmptyProject(t) {
    const root = shared("pqmux.project");
    const btn = (id, label, solid, fn) => h_flex().id(id).h(28).px(12).items_center().rounded(7).cursor_pointer()
      .text_size(12.5).font_medium().when(solid, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!solid, (el) => el.border_1().border_color(t.border).text_color(t.muted))
      .hover((s) => s.opacity(0.9)).on_click(fn).child(label);
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child(root ? `Nothing open in ${base(root)}` : "Pick a project"))
      .when(Boolean(root), (el) => el.child(h_flex().gap(8)
        .child(btn("cp-ep-agent", "Start Claude in main", true, () => run("space.new", { name: base(root), folder: root, tab: "main", argv: claudeArgv() })))
        .child(btn("cp-ep-term", "Open a terminal", false, () => { setShared("pqmux.view", "terminal"); run("space.new", { name: base(root), folder: root, tab: "main" }); }))))
      .child(div().text_size(11.5).text_color(t.dim).child("or pick a workstream in the middle"));
  }

  // ---------------------------------------------------------------- the waiting card
  initWaiting(cx) {
    this.act = null; this.actFor = null; this.actAt = 0; this.tick = 0;
    this.msg = InputState.new({ value: "", placeholder: "Message it: queued until it finishes the current step" });
    this.msg.on("submit", (_e, cx) => this.sendQueued(cx));
    cx.timer.every(1000, (cx) => {
      if (activeView() !== "waiting") return;
      this.tick++;
      const x = this.waitingAgent();
      if (x?.s?.id && (x.s.id !== this.actFor || this.tick % 2 === 0)) {
        const id = x.s.id;
        cx.spawn(async (cx) => {
          const a = await call("activity", id);
          if (a) { this.act = a; this.actFor = id; }
          cx.notify();
        });
      } else cx.notify();
    });
  }
  waitingAgent() {
    const tab = shownTab();
    if (!tab) return null;
    const a = agentFor(tab.id, tabPanes(tab.id));
    return liveSessions().find((l) => l.a.address === a) || null;
  }
  sendQueued(cx) {
    const text = this.msg.value().trim(), x = this.waitingAgent();
    if (!text || !x) return;
    this.msg.set_value("");
    cx.spawn(async () => {
      const r = await exec(HC(), ["send", x.a.address, text], { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      notify(r.code === 0 ? { title: "Queued", body: text.slice(0, 120), timeout: 2500 }
        : { title: "Not sent", body: (r.stderr || r.stdout || "").trim().slice(0, 300), level: "error" });
    });
  }
  renderWaiting(t) {
    const x = this.waitingAgent();
    const s = x?.s || {};
    const a = x && s.id === this.actFor ? this.act : null;
    const now = Date.now() / 1000;
    const since = a?.prompt?.at ? dur(Math.max(0, now - a.prompt.at)) : null;
    const label = (txt) => div().text_size(11).font_medium().text_color(t.dim).child(txt);
    const btn = (id, txt, tip, fn, primary) => h_flex().id(id).h(26).px(11).flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).tooltip(tip)
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground).hover((st) => st.opacity(0.9)))
      .when(!primary, (el) => el.border_1().border_color(t.border).text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)))
      .on_click(fn).child(txt);
    const live = () => { if (x) { setWatch(x.a.address, true); run("layout.select", { stack: "view", child: "agent" }); run("agent.focus", { terminal: x.a.address }); } };
    const step = (st, i, cur) => h_flex().id(`wt-step-${i}`).gap(8).items_center().min_w(0)
      .child(cur ? mark(t, "working") : div().w(14).flex_none().text_size(10).text_color(t.dim).child("✓"))
      .child(div().flex_none().px(6).rounded(4).bg(t.raised).text_size(11).text_color(cur ? t.foreground : t.muted).child(st.tool))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(cur ? t.foreground : t.dim).child(st.arg || ""));
    const steps = a?.steps || [];
    const todos = a?.todos || [];
    const doneN = todos.filter((d) => d.state === "completed").length;
    const todoRow = (d, i) => h_flex().gap(8).items_start().min_w(0)
      .child(div().w(14).flex_none().text_size(11.5).text_color(d.state === "completed" ? t.done : d.state === "in_progress" ? t.working : t.dim)
        .child(d.state === "completed" ? "✓" : d.state === "in_progress" ? "▸" : "○"))
      .child(div().flex_1().min_w(0).text_size(12).text_color(d.state === "completed" ? t.dim : d.state === "in_progress" ? t.foreground : t.muted).child(d.text));

    return v_flex().id("wt").size_full().overflow_y_scrollbar().items_center().bg(t.background)
      .child(v_flex().w_full().max_w(780).px(28).py(22).gap(18)
        // who and how long
        .child(h_flex().gap(10).items_center()
          .child(mark(t, x?.status === "shell" ? "shell" : "working"))
          .child(div().flex_1().min_w(0).truncate().text_size(15).font_medium().text_color(t.foreground).child(s.title || x?.a.title || "Claude"))
          .child(div().flex_none().text_size(12).text_color(t.working).child(x?.status === "shell" ? "running a command" : "working"))
          .when(Boolean(since), (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).tooltip("Since your last message").child(since)))
          .when(s.cost != null, (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).child(`$${s.cost.toFixed(2)}`))))
        // what was asked
        .when(Boolean(a?.prompt?.text), (el) => el.child(v_flex().gap(6)
          .child(label("YOU ASKED"))
          .child(div().p(12).rounded(8).bg(t.raised).text_size(12.5).text_color(t.muted)
            .child(a.prompt.text.length > 700 ? a.prompt.text.slice(0, 700) + "…" : a.prompt.text))))
        // steps so far, newest last
        .child(v_flex().gap(7)
          .child(h_flex().justify_between().child(label("STEPS")).child(div().text_size(11).text_color(t.dim).child(a ? `${a.count} so far` : "reading…")))
          .when(a && a.count > steps.length, (el) => el.child(div().pl(22).text_size(11.5).text_color(t.dim).child(`… ${a.count - steps.length} earlier`)))
          .children(steps.map((st, i) => step(st, i, i === steps.length - 1)))
          .when(Boolean(a) && !steps.length, (el) => el.child(h_flex().gap(8).child(mark(t, "working")).child(div().text_size(12).text_color(t.muted).child("thinking…")))))
        // its plan
        .when(todos.length > 0, (el) => el.child(v_flex().gap(6)
          .child(h_flex().justify_between().child(label("PLAN")).child(div().text_size(11).text_color(t.dim).child(`${doneN} / ${todos.length}`)))
          .children(todos.map(todoRow))))
        // its latest words
        .when(Boolean(a?.said), (el) => el.child(v_flex().gap(6)
          .child(label("LATEST FROM CLAUDE"))
          .child(div().text_size(12.5).text_color(t.muted).child(a.said))))
        // talk to it, or watch
        .child(v_flex().gap(10).pt(4)
          .child(h_flex().h(34).px(10).rounded(8).border_1().border_color(t.border).items_center()
            .child(Input.new(this.msg).flex_1().text_size(12.5).text_color(t.foreground)))
          .child(h_flex().gap(8).items_center()
            .child(btn("wt-live", "Show live", "Watch the transcript until it finishes", live, true))
            .child(btn("wt-never", "Always show live", "Turn the waiting card off (back on from the agent bar)", () => { setShared("pqmux.waitcard", false); live(); }, false))
            .child(div().flex_1())
            .child(div().text_size(11.5).text_color(t.dim).child("switches to the agent when it finishes or asks you")))));
  }

  renderEmpty(t, kind) {
    const agent = kind === "agent";
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child(agent ? "No agent in this workstream" : "No terminal in this workstream"))
      .child(h_flex().id(`cp-empty-${kind}`).h(28).px(12).items_center().rounded(7).cursor_pointer()
        .bg(t.solid).text_color(t.solid_foreground).text_size(12.5).font_medium()
        .hover((s) => s.opacity(0.9))
        .on_click(() => newPane(kind))
        .child(agent ? "New Claude agent" : "New terminal"));
  }

  renderSessions(t) {
    const now = this.now;
    // the bar fits its width: full, compact (shorter labels), narrow (icons, no per-tab extras),
    // tiny (the shown agent's summary gets a row of its own; the block grows to hold it)
    const W = this.barW || 9999;
    try { this.vw = globalThis.window?.viewport_size?.()?.width || this.vw; } catch (e) { /* no window (check) */ }
    const tier = W >= 1080 ? 3 : W >= 820 ? 2 : W >= 620 ? 1 : 0;
    const tab = shownTab();
    const sel = shared("pqmux.project");
    const away = Boolean(sel) && tab && tabProject(tab.id, shared("pqmux.roots") || []) !== sel;
    const tp = tab && !away ? tabPanes(tab.id) : { all: [], agents: [], shells: [] };
    const live = liveSessions();
    const view = wantedView();
    const fa = shared("pqmux.focusing");   // a clicked agent tab lights up at once
    const shownAgent = fa && Date.now() - fa.at < 1500 ? fa.addr : focused()?.agent;
    const shownShell = terminalBlock();
    const canClose = tp.all.length > 0;   // closing the last pane closes its tab, the worktree stays

    const closeX = (id, p, what) => div().id(id).px(3).rounded(4).text_size(12).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`Close this ${what} (ends it)`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); closePane(p); })
      .child("×");
    const tabEl = (id, on, color) => h_flex().id(id).h(26).pl(9).pr(4).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
      .border_1().border_color(on ? color : t.border).when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(on ? t.selected : t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());

    const agentTab = (p) => {
      const x = live.find((l) => l.a.pane === p.pane);
      const a = agents().find((g) => g.pane === p.pane);
      const st = x?.status ?? a?.status;
      const [k, r] = cacheKind(x?.s, now, st);
      const hit = x?.s?.hit != null ? ` · ${Math.round(x.s.hit * 100)}%` : "";
      const on = p.terminal === shownAgent;
      return tabEl(`cp-at-${p.pane}`, on, kindColor(t, k))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => pickAgent(tab.id, p.terminal))
        .child(mark(t, st !== "working" && st !== "shell" && x?.s?.asks ? "blocked" : st))
        .child(div().max_w(tier >= 2 ? 260 : on ? 180 : 120).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(x?.s?.title || p.name || p.title || p.terminal))
        .when(tier >= 3 && Boolean(x?.s?.model), (el) => el.child(div().text_size(11).text_color(t.dim).child(x.s.model.replace(/^Claude /, ""))))
        .when(tier >= 2 && x?.s?.ctx_pct != null, (el) => el.child(ctxBar(t, x.s, 36, `cp-ctx-${p.pane}`)))
        .child(div().text_size(11.5).text_color(kindColor(t, k)).child(cacheText(k, r) + hit))
        .when(canClose, (el) => el.child(closeX(`cp-ax-${p.pane}`, p, "agent")));
    };
    const shellTab = (p) => {
      const on = p.terminal === shownShell;
      return tabEl(`cp-st-${p.pane}`, on, t.accent).tooltip(p.cwd || p.title)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => { pickShell(tab.id, p.terminal); setShared("pqmux.view", "terminal"); run("layout.select", { stack: "view", child: "terminal" }); run("pane.focus", { terminal: p.terminal }); })
        .child(div().text_size(11).text_color(t.dim).child("❯"))
        .child(div().max_w(tier >= 2 ? 200 : 120).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(p.name || base(p.cwd) || p.title))
        .when(tier >= 1 && Boolean(p.title) && !p.name, (el) => el.child(div().max_w(120).truncate().text_size(11).text_color(t.dim).child(p.title)))
        .when(canClose, (el) => el.child(closeX(`cp-sx-${p.pane}`, p, "terminal")));
    };
    const noAgentHere = !agentFolderOk(tp.all[tp.all.length - 1]?.cwd);
    const plus = (kind) => div().id(`cp-new-${kind}`).h(26).px(8).flex_none().rounded(6).cursor_pointer()
      .text_size(15).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(kind === "agent" && noAgentHere, (el) => el.opacity(0.4))
      .tooltip(kind === "agent" ? (noAgentHere ? "Not a project folder: agents start only in a project" : "New Claude agent in this workstream") : "New terminal in this workstream")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => newPane(kind)).child("+");

    // cache summary for the agent being shown
    let summary = div();
    const act = live.find((x) => x.a.address === shownAgent && tp.agents.some((p) => p.pane === x.a.pane));
    if (view === "agent" && act) {
      const [k, r] = cacheKind(act.s, now, act.status);
      const s = act.s || {};
      const ttl = s.ttl >= 3600 ? "1 h" : "5 min";
      const until = s.last_api ? new Date((s.last_api + s.ttl) * 1000).toTimeString().slice(0, 5) : "";
      const text = k === "live" ? "working" : k === "warm" || k === "warning" ? (tier >= 3 ? `cache ${dur(r)} · ${until}` : `cache ${dur(r)}`)
        : k === "cold" ? (tier >= 2 ? `cache expired ${ago(s.last_api + s.ttl, now)} ago` : "cache cold") : tier >= 2 ? "no cache yet" : "no cache";
      const tip = k === "live" ? "Working: each API call refreshes the prompt cache."
        : k === "warm" || k === "warning" ? `Prompt cache (${ttl}) stays warm until ${until}. Send before then to reuse it.`
        : k === "cold" ? "The cache expired: the next prompt writes it again (full price for the whole context)."
        : "No API call yet.";
      const frac = k === "live" ? 1 : r != null && r > 0 ? r / s.ttl : 0;
      const ctx = s.ctx_pct != null ? h_flex().flex_none().gap(7).items_center()
        .when(tier >= 3 || tier === 0, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Context")))
        .child(ctxBar(t, s, tier >= 3 || tier === 0 ? 120 : 60, "cp-ctx-main"))
        .when(tier >= 2 || tier === 0, (el) => el.child(div().text_size(11.5).text_color(t.muted).child(`${Math.round(s.ctx_used / 1000)}k / ${s.ctx_size >= 1e6 ? `${s.ctx_size / 1e6}M` : `${Math.round(s.ctx_size / 1000)}k`}`))) : null;
      const cost = s.cost != null ? div().flex_none().text_size(11.5).text_color(t.working).tooltip("This session's cost so far").child(`$${s.cost.toFixed(2)}`) : null;
      summary = h_flex().flex_none().gap(tier >= 2 || tier === 0 ? 14 : 10).items_center()
        .when(Boolean(ctx), (el) => el.child(ctx)).when(Boolean(cost), (el) => el.child(cost))
        .child(h_flex().id("cp-cache").flex_none().gap(7).items_center().tooltip(tip)
        .when(tier !== 1, (el) => el.child(div().w(44).h(4).rounded(2).bg(t.raised).child(div().h_full().rounded(2).bg(kindColor(t, k)).w(Math.round(44 * frac)))))
        .child(div().text_size(11.5).text_color(kindColor(t, k)).child(text)));
    }

    const VKEY = { overview: "⇧⌘O", agent: "⇧⌘A", terminal: "⇧⌘T", review: "⇧⌘R", changes: "⇧⌘G", files: "⇧⌘E" };
    const seg = (id, label, n) => h_flex().id(`cp-view-${id}`).tooltip(`${label}  ${VKEY[id]}`).h(24).px(W >= 560 ? 10 : 6).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).font_medium()
      .when(view === id, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(view !== id, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => showView(id))
      .child(label)
      .when(n != null && n > 0, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(String(n))));
    const vscode = h_flex().id("cp-vscode").h(24).px(10).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
      .border_1().border_color(t.border).text_size(12).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open this workstream's folder in VS Code")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => openVSCode(cx))
      .child(tier >= 1 ? "VS Code ↗" : "↗");

    // watching a working agent live: offer the card back
    const cardBack = view === "agent" && act && (act.status === "working" || act.status === "shell") && !waitingFor(act.a.address)
      ? h_flex().id("cp-card").h(24).px(10).flex_none().items_center().rounded(6).cursor_pointer()
        .border_1().border_color(t.border).text_size(12).text_color(t.muted)
        .hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip("Show the waiting card instead of the transcript while it works")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => { setShared("pqmux.waitcard", true); setWatch(act.a.address, false); run("layout.select", { stack: "view", child: "waiting" }); })
        .child(tier >= 1 ? "Card" : "▤") : null;
    const tabs = view === "agent" ? [...tp.agents.map(agentTab), plus("agent")]
      : view === "terminal" ? [...tp.shells.map(shellTab), plus("terminal")] : [];
    // two rows: the views (+ cache, VS Code), then this view's agent / terminal tabs at full width
    const ownRow = tier === 0 && view === "agent" && Boolean(act);
    const rows = ownRow ? 3 : 2;
    if (rows !== this.barRows) { this.barRows = rows; run("layout.resize", { id: "sessions", px: rows === 3 ? 98 : 72 }); }
    return v_flex().id("cp-bar").size_full().px(10).pt(5).gap(5).text_size(12)
      .on_size_change((size, cx) => {
        const w = Math.round(size.width / (settings().zoom || 1));
        if (Math.abs(w - (this.barW || 0)) >= 4) { this.barW = w; cx.notify(); }
      })
      .child(h_flex().flex_none().gap(8).items_center().min_w(0)
        .child(h_flex().flex_none().p(2).gap(2).rounded(8).bg(t.raised)
          .child(seg("overview", "Overview")).child(seg("agent", "Agent", tp.agents.length)).child(seg("terminal", "Terminal", tp.shells.length))
          .child(seg("review", "Review")).child(seg("changes", "Changes")).child(seg("files", "Files")))
        .child(div().flex_1().min_w(0))
        .when(!ownRow, (el) => el.child(summary))
        .when(Boolean(cardBack), (el) => el.child(cardBack))
        .child(vscode))
      .when(ownRow, (el) => el.child(h_flex().flex_none().h(22).items_center().justify_end().child(summary)))
      .child(tabs.length ? h_flex().id("cp-tabs").flex_none().h(28).gap(6).items_center().overflow_x_scrollbar().children(tabs)
        : h_flex().flex_none().h(28).gap(8).items_center().text_size(12).text_color(t.dim).children((() => {
          const ws = shared("pqmux.ws");
          if (!ws) return [div().child("Pick a project and a workstream on the left")];
          return [div().font_medium().text_color(t.muted).child(`${base(ws.root)} · ${ws.name}`),
            div().child(ws.branch || ""), div().flex_1().min_w(0).truncate().child(ws.task || "")];
        })()));
  }
}
