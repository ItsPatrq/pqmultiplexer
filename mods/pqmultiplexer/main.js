// PqMultiplexer: Projects | Features | Sessions (Terminal / Changes / Files) for Claude Code.
//   project = a git repo under ~/Dev            -> one space (named after the repo)
//   workstream = a worktree + branch (main = repo) -> one tab in that space, named after it
//   session = a Claude Code terminal            -> a pane in that tab (right side)
// props.panel: "brand" | "spacer" | "projects" | "features" | "sessions" | "overview" | "empty-*"
// Data: pqmultiplexer.py (beside this file). The projects copy polls Claude sessions and shares
// them as shared("pqmux.sessions"); the other panels read that.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle, TextView } from "gpui-base";
import { agents, checking, closeOverlay, exec, readTextFile, watchFolder, focused, home, layout, nextCommand, notify, openOverlay, panes, props, run, setBadge, setShared as hostSetShared, settings, shared as hostShared, spaces, terminalRows, terminals, theme, window } from "herdr";

// Read-your-writes for the small keys the view is decided from: Herdr's copy of a value set here
// may land a moment later, so a read returns this copy's own write until Herdr's copy shows it, for
// up to 1 s. If Herdr's copy changes to anything else (another panel wrote it), that wins.
const OWN = new Set(["pqmux.view", "pqmux.agentsel", "pqmux.term", "pqmux.watch", "pqmux.waitcard", "pqmux.expect",
  "pqmux.focusing", "pqmux.project", "pqmux.order", "pqmux.owner", "pqmux.tscope", "pqmux.drawer", "pqmux.pfocus", "pqmux.tname", "pqmux.kind", "pqmux.sidewide", "pqmux.depth"]);
const recent = new Map();   // key -> {value, json, before (Herdr's copy then, as JSON), at}
function shared(key) {
  const w = recent.get(key);
  if (!w) return hostShared(key);
  const host = hostShared(key);
  const now = JSON.stringify(host ?? null);
  if (Date.now() - w.at < 1000 && now === w.before) return w.value;   // not landed yet
  recent.delete(key);
  return host;
}
function setShared(key, value) {
  if (OWN.has(key)) {
    const before = JSON.stringify(hostShared(key) ?? null), json = JSON.stringify(value ?? null);
    if (before !== json) recent.set(key, { value, before, at: Date.now() }); else recent.delete(key);
  }
  return hostSetShared(key, value);
}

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

// run a Python tool and parse its JSON answer; null when it fails
async function runJson(script, args, timeout = 60000) {
  try {
    const r = await exec(PY, [script, ...args], { timeout });
    return JSON.parse(r.stdout || "null");
  } catch (e) {
    return null;
  }
}
const call = (...args) => runJson(helper(), args);
const callHist = (...args) => runJson(HIST(), args);
// type text into a terminal (hc send); a toast when it fails
async function hcSend(addr, text) {
  try {
    const r = await exec(HC(), ["send", addr, text], { timeout: 30000 });
    if (r.code === 0) return true;
    notify({ title: "Not sent", body: (r.stderr || r.stdout || "").trim().slice(0, 300), level: "error" });
  } catch (e) {
    notify({ title: "Not sent", body: String(e), level: "error" });
  }
  return false;
}
const knownRoots = (fallback = []) => shared("pqmux.roots") || fallback;
// shared map key[id] = val
function setIn(key, id, val) { setShared(key, { ...(shared(key) || {}), [id]: val }); }
// shared map key without id
function unsetIn(key, id) { const m = { ...(shared(key) || {}) }; delete m[id]; setShared(key, m); }
// Lists that keep the order their items first showed up in: a new item goes last and nothing moves
// because of activity or focus. Herdr's own order can change, and a list that re-sorts by status
// moves rows (and their ⌘/⌃ numbers) while you reach for them. pqmux.order {key: [id]}, append-only:
// "projects" keeps closed projects' places; syncPass drops panes that are gone from the other keys.
// list sorted by when each item (idOf) first showed up under key
function keepOrder(key, list, idOf) {
  const all = shared("pqmux.order") || {};
  let order = all[key] || [];
  const seen = new Set(order);
  const add = list.map(idOf).filter((x) => !seen.has(x));
  if (add.length) { order = [...order, ...add]; setShared("pqmux.order", { ...all, [key]: order }); }
  const pos = new Map(order.map((x, i) => [x, i]));
  return list.sort((a, b) => pos.get(idOf(a)) - pos.get(idOf(b)));
}

// ---------------------------------------------------------------- model helpers
// During one syncView pass (10 a second) panes and live sessions are read once: it asks for them
// many times (tabProject, childFor, waitingFor, ...). null outside a pass.
let tick = null;
const allPanes = () => (tick ? (tick.panes = tick.panes || panes()) : panes());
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

const noProjects = () => shared("pqmux.projlist")?.length === 0 && !shared("pqmux.project");
// where a pane works: an agent's own folder (it may have made itself a worktree and moved there, its
// terminal's folder stays where it started), any other terminal's folder. Every place that asks
// "whose tab is this" uses it: two answers left such an agent out of reach behind "no agent yet".
function paneCwd(p) {
  return liveSessions().find((x) => x.a.pane === p.pane)?.cwd || p.cwd;
}
function tabsFor(space, feat, feats) {
  if (!space) return [];
  const byName = space.tabs.filter((t) => t.name === feat.name);
  if (byName.length) return byName;
  const names = new Set(feats.map((f) => f.name));
  return space.tabs.filter((t) => !names.has(t.name) &&
    allPanes().some((p) => p.tab === t.id && p.terminal && featureOf(paneCwd(p), feats) === feat));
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
  return kind === "warm" || kind === "warning" ? `◷ ${dur(rem)}` : kind === "new" ? "" : kind;
}

// the longer form for rows with room: what the cache does and until when
function cacheLong(kind, rem, s, now) {
  if (kind === "live") return "working · cache refreshing";
  if (kind === "shell") return "waiting for a shell command";
  if (kind === "new") return "no cache yet";
  if (kind === "cold") return s?.last_api ? `cache expired ${ago(s.last_api + s.ttl, now)} ago` : "cache expired";
  const until = s?.last_api ? new Date((s.last_api + s.ttl) * 1000).toTimeString().slice(0, 5) : "";
  return `cache ${dur(rem)}${until ? ` · ${until}` : ""}`;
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
  // only a cache about to expire, or one in use, takes a color: blue stays for focus and selection
  return { live: t.working, shell: t.working, warm: t.muted, warning: t.blocked, cold: t.dim, new: t.dim }[kind] || t.dim;
}

// a past conversation's title: its own, else its first prompt line
const histTitle = (h) => h.title || (h.first_prompt || "").split("\n")[0] || "(untitled)";
function ago(ts, now) {
  if (!ts) return "";
  const d = now - ts;
  if (d < 3600) return `${Math.max(1, Math.floor(d / 60))}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  return `${Math.floor(d / 86400)}d`;
}

// the group's most urgent cache: live, else shell, else the soonest-expiring warm one, else cold,
// else new: [kind, rem, its session info]
function groupCache(list, now) {
  const x = groupPick(list, now);
  return x ? [...cacheKind(x.s, now, x.status), x.s] : [null, null, null];
}

const RANK = { blocked: 0, done: 1, working: 2, shell: 3, idle: 4 };
function worst(statuses) {
  return statuses.filter(Boolean).sort((a, b) => RANK[a] - RANK[b])[0] || null;
}

// "!" waits for an answer · orange dot: cache or review · red ✗ failed · green dot finished · spinner works
const red = (t) => t.ansi1 || "#e5534b";
function mark(t, status) {
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  if (status === "blocked") return slot.child(div().text_size(11).font_semibold().text_color(t.blocked).child("!"));
  // Claude's turn ended but a background shell command it started still runs: it carries on after
  if (status === "shell") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.dim).spin(2400));
  const dot = div().size(7).rounded_full();
  if (status === "done") return slot.child(dot.bg(t.done));
  if (status === "warn") return slot.child(dot.bg(t.blocked));
  if (status === "fail") return slot.child(div().text_size(11).font_semibold().text_color(red(t)).child("✗"));
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return slot;
}

// which child the right-hand stack shows (layout() includes the person's clicks)
function activeView() {
  return findNode(layout(), "view")?.active || "terminal";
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
    const r = await exec("open", ["-a", "Visual Studio Code", dir]).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) notify({ title: "VS Code didn't open", body: (r.stderr || "").trim(), level: "error" });
  });
}

// which project a tab belongs to: its panes' folders, or its Claude sessions' working folders
function tabProject(tabId, roots) {
  for (const x of liveSessions()) if (x.a.tab === tabId) { const r = projectOf(x.cwd, roots); if (r) return r; }
  for (const p of allPanes()) if (p.tab === tabId && p.cwd) { const r = projectOf(p.cwd, roots); if (r) return r; }
  // a tab just made here, its folder not reported yet: the project it was made for, or the selection
  // would drop to "no project" for a moment
  return expected().find((e) => e.root && (e.tab ? e.tab === tabId : isExpectedTab(e, tabId)))?.root || null;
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
  const rs = knownRoots([root]);
  const agentElsewhere = ltb && lv === "agent" && !tabPanes(ltb.id).agents.length
    && liveSessions().some((l) => projectOf(l.cwd, rs) === root);
  if (ltb && !agentElsewhere) {
    setShared("pqmux.ws", last);
    goTab(lsp, ltb, lv, last);
    return;
  }
  const now = Date.now() / 1000;
  const score = (l) => (l.status === "working" ? 3 : l.status === "blocked" ? 2 : 0)
    + (l.s?.last_api && now - l.s.last_api < (l.s.ttl || 300) ? 1 : 0);
  const x = liveSessions().filter((l) => projectOf(l.cwd, rs) === root).sort((a, b) => score(b) - score(a))[0];
  if (!x) {   // no Claude session open in the project: open its Overview
    const space = spaceFor(root);
    setShared("pqmux.view", "overview");
    selectChild(childFor("overview", NO_PANES));
    if (space) run("space.select", { id: space.id });
    return;
  }
  jumpTo(x);   // someone is busy: show that agent
}

function sessionsNow() {
  return shared("pqmux.sessions") || {};
}
// conversations a running Claude holds now, in Herdr or not (pqmultiplexer.py sessions -> _live,
// the same rule pqmux-history uses), plus conversations being resumed (the new agent takes a
// moment to show up). Never offered for resume.
function liveIds() {
  const ids = new Set(shared("pqmux.live") || []);
  for (const e of expected()) if (e.session) ids.add(e.session);
  return ids;
}

// ---------------------------------------------------------------- panes about to appear
// pqmux.expect: one entry per pane being started (splitIn, startTab), until 30 s old:
//   {id, kind: "agent" | "terminal", tab (null: a new tab, named name; filled in once its pane
//    shows), known (panes then), knownTabs, pane (once it shows), shown (its agent / shell is on
//    screen), session (a resumed conversation: hidden from History meanwhile), setup ({ws, cmd}: run
//    beside it), root (a new tab's project), start (argv still to be started in the new tab), starter
//    (the shell that tab opened with, see startTab), here (its tab has been on screen), at}
// syncView matches each to its pane and shows it; until then the agent block shows "Starting Claude"
// instead of the previously focused (old) session. An entry stays its full 30 s after it is shown,
// so a resumed conversation isn't offered again before Claude reports holding it.
const EXPECT_TTL = 30000;
function expected() {
  const now = Date.now();
  return (shared("pqmux.expect") || []).filter((e) => now - e.at < EXPECT_TTL);
}
let expectSeq = 0;
function expect(e) {
  const at = Date.now();
  setShared("pqmux.expect", [...expected(), { ...e, id: `${at}-${expectSeq++}`, at }].slice(-8));
}
function updateExpected(e, patch) {
  setShared("pqmux.expect", expected().map((x) => (x.id === e.id ? { ...x, ...patch } : x)));
}
// a tab that didn't exist when e was made and carries its name: the new tab it asked for
function isExpectedTab(e, tabId) {
  if ((e.knownTabs || []).includes(tabId)) return false;
  const tab = spaces().flatMap((sp) => sp.tabs).find((t) => t.id === tabId);
  return !e.name || tab?.name === e.name;
}

// the shells new tabs opened with, until what was asked for runs beside them (see startTab)
const starters = () => new Set(expected().filter((e) => e.starter).map((e) => e.starter));

// terminals of a project running a program (rsync, a dev server...): not idle shells, not agents
const WRAPPERS = new Set(["caffeinate", "nohup", "time", "sudo", "env", "npx", "uvx"]);
function busyTerminals(root) {
  const sp = spaceFor(root);
  if (!sp) return [];
  const tabs = new Set(sp.tabs.map((x) => x.id));
  const agentPanes = new Set(agents().map((a) => a.pane)), procs = shared("pqmux.procs") || {};
  return panes().filter((p) => p.terminal && tabs.has(p.tab) && !agentPanes.has(p.pane) && !p.status
    && p.program && p.program.key !== "shell").map((p) => {
      // "caffeinate -i rsync -rt ..." -> rsync
      const words = (p.title || "").split(/\s+/).filter((w) => w && !w.startsWith("-"));
      const name = WRAPPERS.has(p.program.name) && words.length > 1 ? words.find((w) => !WRAPPERS.has(w)) || p.program.name : p.program.name;
      return { p, name: procs[p.pane]?.exit == null && procs[p.pane]?.name || name };   // a script by its name, as in the tree
    });
}

// ---------------------------------------------------------------- the left column (nav)
// cmd-b (keys.json layout:pqmultiplexer) or the button in the brand / workstreams header
function navHidden() {
  const n = findNode(layout(), "nav");
  return Boolean(n?.hidden);
}
function toggleNav() { layoutDo("toggle", { id: "nav" }); }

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
    layoutDo("resize", { id: "nav", px: RAIL });
    layoutDo("resize", { id: "features-col", px: RAIL });
  } else {
    const w = railWidths();
    setShared("pqmux.collapsed", false);
    layoutDo("resize", { id: "nav", px: w.nav });
    layoutDo("resize", { id: "features-col", px: w.features });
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
// The terminals column gives way in a narrow window: the agents keep MIN_MAIN. A width the person
// dragged is what it goes back to. Acts only when the room changes, so a later drag stays.
// pqmux.sidew: its measured width; pqmux.sidefit {cap, want, px}
const MIN_MAIN = 640, MIN_SIDE = 240;
function fitSide(vw) {
  if (!vw || !sideOpen()) return;
  const w = railWidths();
  const cap = Math.max(MIN_SIDE, Math.round(vw / (settings().zoom || 1)) - (navHidden() ? 0 : collapsed() ? RAIL : w.nav) - (collapsed() ? RAIL : w.features) - MIN_MAIN);
  const fit = shared("pqmux.sidefit") || {};
  if (fit.cap === cap) return;
  const now = shared("pqmux.sidew") || colWidth("side");
  if (!now) return;
  const want = fit.px && Math.abs(now - fit.px) < 4 ? fit.want : now;
  const px = Math.max(MIN_SIDE, Math.min(want, cap));
  setShared("pqmux.sidefit", { cap, want, px });
  if (Math.abs(px - now) >= 4) layoutDo("resize", { id: "side", px });
}
function setRailMode(mode) {
  setShared("pqmux.rails", mode);
  if (mode === "closed") setCollapsed(true);
  if (mode === "open") setCollapsed(false);
}
// a rail's own panel as it is when open, beside the rail, above the content. The overlay repeats the
// rail as its left edge (same icons, same places), so an icon under the pointer stays clickable:
// "projects" (brand + Projects) at the left edge, "features" (Workstreams) right of the Projects rail
function openFlyout(kind) {
  const w = railWidths();
  const x0 = kind === "projects" || navHidden() ? 0 : RAIL + 2;   // + the column edge
  const width = RAIL + (kind === "projects" ? w.nav : w.features);
  const blk = (id, panel, px) => ({ id, type: "block", ...(px ? { size: { px } } : {}),
    content: { mod: "pqmultiplexer", props: { panel, flyout: true, x0, width, main: panel === kind } } });
  const rail = (id, panel, px) => ({ id, type: "block", ...(px ? { size: { px } } : {}), content: { mod: "pqmultiplexer", props: { panel, flyout: true, rail: true } } });
  const top = kind === "projects" ? "brand" : "spacer";
  const row = { id: "fly-row", type: "row", resizable: false, children: [
    { id: "fly-rail", type: "column", resizable: false, size: { px: RAIL }, children: [rail("fly-railtop", top, 44), rail("fly-rail-items", kind)] },
    { id: "fly-col", type: "column", resizable: false, children: [blk("fly-top", top, 44), blk(`fly-${kind}`, kind)] }] };
  return openOverlay({ layout: row, kind: "popup", at: { x: x0, y: 0 }, width, height: 1 });
}
const sidebarIcon = (t, id, tip) => iconBtn(t, id, tip, "◧", () => toggleNav());
const iconBtn = (t, id, tip, glyph, fn) => div().id(id).flex_none().w(26).h(26).flex().items_center().justify_center().rounded(6).cursor_pointer()
  .text_size(13).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .on_click(fn).child(glyph);

// a small text link on a row ("resume", "+ agent"); its click doesn't reach the row
// a process tab's mark: running (green, not the attention yellow), done (grey), or failed with its exit code
// (stopped by hand, Ctrl-C or kill: no failure)
const wasStopped = (e) => e.exit === 130 || e.exit === 143;
const procEnd = (e) => (e.exit === 0 ? "done" : wasStopped(e) ? "stopped" : `exit ${e.exit}`);
const procState = (t, e) => (e.exit == null ? ["▶", t.done] : e.exit === 0 ? ["✓", t.done] : wasStopped(e) ? ["■ stopped", t.dim] : [`✗ ${e.exit}`, red(t)]);
// terminals' names: a process its name, a shell its own title, else "shell", "shell 2", … in order
// Numbered across the workstream (no two terminals of one tab share a name, whoever owns them),
// the same in the tabs, the tree and the drawer bar.
// Terminal names stay put: a process keeps its name, a renamed pane its name, every other shell
// "shell", "shell 2"... by a number it gets once (pqmux.tname {pane: n}, the lowest free one in
// its workstream), so names don't change with the command that runs. That command shows beside the
// name, dim, while it runs (runningCmd).
function namesFor(tp, procs) {
  const shells = tp.allShells;
  const nums = shared("pqmux.tname") || {};
  let next = null;
  const used = new Set();
  const out = {};
  for (const p of shells) {
    if (procs[p.pane]) { out[p.pane] = procs[p.pane].name; continue; }
    if (p.name) { out[p.pane] = p.name; continue; }
    let n = (next || nums)[p.pane];
    if (!n || used.has(n)) {   // new, or moved to an owner where its number is taken
      const taken = new Set([...used, ...shells.map((x) => (next || nums)[x.pane]).filter((m) => m && m !== n)]);
      n = 1; while (taken.has(n)) n++;
      (next = next || { ...nums })[p.pane] = n;
    }
    used.add(n);
    out[p.pane] = n === 1 ? "shell" : `shell ${n}`;
  }
  if (next) setShared("pqmux.tname", next);
  return out;
}
// what a shell runs now, short, from its title (null when it sits at a prompt)
function runningCmd(p) {
  const tt = p.title || "";
  if (!tt || tt === p.terminal || /^[\w.-]+@[\w.-]+/.test(tt) || /^[~/]/.test(tt) || tt === base(p.cwd)) return null;
  return shortCmd(tt);
}
// a command line, short: its first real command, at most 32 chars
function shortCmd(title) {
  const segs = String(title).split(/;|&&|\|\||\|/).map((x) => x.trim()).filter(Boolean);
  // set-up steps (cd, export, mkdir, echo…) aren't what runs long: name the first real command
  const real = segs.find((x) => !/^(cd|export|source|\.|mkdir|echo|printf|touch|clear|set)(\s|$)|^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) || segs[0] || String(title);
  const words = real.split(/\s+/);
  while (words.length > 1 && (WRAPPERS.has(words[0]) || words[0] === "exec")) words.shift();
  const first = words.join(" ");
  return first.length > 32 ? first.slice(0, 31) + "…" : first;
}
const linkBtn = (t, id, label, tip, fn, size = 11.5) => div().id(id).flex_none().h(24).px(7).flex().items_center().cursor_pointer().rounded(5).text_size(size).text_color(t.dim)
  .hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(tip)
  .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }).child(label);
const span = (ms) => { const m = Math.floor(ms / 60000); return m < 1 ? `${Math.max(1, Math.round(ms / 1000))} s` : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} d`; };
const tilde = (p) => (p && p.startsWith(home()) ? "~" + p.slice(home().length) : p || "");
// a button, solid (filled) or outlined. o: {tip, h, px, size, dim (faded, e.g. while busy)}
function textBtn(t, id, label, solid, fn, o = {}) {
  return h_flex().id(id).h(o.h || 28).px(o.px || 12).flex_none().items_center().rounded(7).cursor_pointer()
    .text_size(o.size || 12.5).font_medium()
    .when(solid, (el) => el.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.9)))
    .when(!solid, (el) => el.border_1().border_color(t.border).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .when(Boolean(o.dim), (el) => el.opacity(0.6))
    .when(Boolean(o.tip), (el) => el.tooltip(o.tip)).on_click(fn).child(label);
}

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
  if (c === "fail") return [`#${pr.number} ✗ CI`, red(t), `Checks failed: ${(pr.checks.failed || []).join(", ")}`];
  if (pr.review === "CHANGES_REQUESTED") return [`#${pr.number} changes asked`, t.blocked, "A reviewer asked for changes"];
  if (c === "pending") return [`#${pr.number} …`, t.working, "Checks running"];
  if (pr.review === "APPROVED") return [`#${pr.number} ✓ approved`, t.done, `Approved${c === "pass" ? ", checks pass" : ""}`];
  if (c === "pass") return [`#${pr.number} ✓`, t.done, "Checks pass"];
  return [`#${pr.number}${pr.draft ? " draft" : ""}`, t.muted, pr.draft ? "Draft pull request" : "Open pull request, no checks"];
}
function ciChip(t, ci) {
  if (!ci) return null;
  const [sign, col] = { fail: ["✗", red(t)], pending: ["…", t.working], pass: ["✓", t.done] }[ci.state] || ["", t.muted];
  return [`CI ${sign}`, col, `${ci.branch} @ ${ci.sha}: ${ci.state === "fail" ? "failed: " + (ci.failed || []).join(", ") : ci.state}`];
}
// open PRs with failed checks or requested changes, and a red default branch: for "Needs you"
// merged here: nothing about it waits any more. The list knows some seconds after the merge ended
function isMerged(ws) {
  const fl = shared("pqmux.featlist"), f = fl?.root === ws.root ? fl.list.find((x) => x.path === ws.path) : null;
  return (f?.stage || ws.stage) === "merged"
    || Object.values(shared("pqmux.procs") || {}).some((e) => e.ws?.path === ws.path && e.name === "merge" && e.exit === 0 && Date.now() - (e.at || 0) < 60000);
}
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
      if (ws && isMerged(ws)) continue;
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
  if (tick?.live) return tick.live;
  const info = sessionsNow();
  const ps = allPanes();
  const rs = knownRoots();
  const live = agents().filter((a) => (a.app || "").startsWith("claude")).map((a) => {
    const p = ps.find((x) => x.pane === a.pane);
    const s = info[a.address];
    const cwd = sessionCwd(s, p, rs);
    const status = s?.proc === "shell" && (a.status === "idle" || a.status === "done") ? "shell" : a.status;
    return { a, pane: p, s, status, cwd };
  }).filter((x) => !ONLY_ROOTS || projectOf(x.cwd, rs));
  return tick ? (tick.live = live) : live;
}
// where Claude works now (from its transcript) when that is inside a project; else where it runs
function sessionCwd(info, pane, rs) {
  return (info?.work_cwds || []).find((c) => projectOf(c, rs)) || pane?.cwd || info?.cwd;
}


// ---------------------------------------------------------------- agent / terminal tabs
// A workstream (app tab) holds panes. Agent panes show in the "agent" block (one at a time,
// chosen with agent.focus); shell panes show in the "terminal" block (its content is set to
// the chosen terminal with layout.set). The strip draws the tabs for both.
function shownTab() {
  const sp = spaces().find((s) => s.active);
  return sp?.tabs.find((x) => x.active) || null;
}
// An agent is a pane where an agent runs now (Herdr reports it), or one started as an agent in
// the last 30 s that hasn't registered yet. Nothing sticks: a pane whose Claude quit is a shell.
function startingPanes() {
  return new Set(expected().filter((e) => e.kind === "agent" && e.pane).map((e) => e.pane));
}
// Terminals belong to an agent (pqmux.owner {shell pane: agent pane}, set when the terminal is
// started for it) or to the workstream ("detached": started from the workstream, a script, or
// whose agent is gone). The terminals column shows one owner's terminals at a time: the shown
// agent's, or the workstream's detached ones (pqmux.tscope {tabId: "detached"}). A terminal shows
// in one place only: the drawer's is not also a column tab.
// tp: {all, agents, allShells, shells (the shown owner's), detached, scope (owner key), keyOf,
// pinOwner (the shown agent's pane: the drawer is its, also while the column lists detached ones)}
function tabPanes(tabId) {
  const ag = agents();
  const byPane = new Set(ag.map((a) => a.pane)), byTerm = new Set(ag.map((a) => a.address));
  const starting = startingPanes();
  // a pane opened here as a terminal stays one, even while Claude runs in it (pqmux.kind)
  const kind = shared("pqmux.kind") || {};
  const hidden = starters();
  const ps = keepOrder(`tab:${tabId}`, allPanes().filter((p) => p.tab === tabId && p.terminal && !hidden.has(p.pane)), (p) => p.pane);
  const isAgent = (p) => kind[p.pane] !== "terminal" && (byPane.has(p.pane) || byTerm.has(p.terminal) || starting.has(p.pane)
    || Boolean(p.program?.agent) || (p.app || "").startsWith("claude"));
  const agentsL = ps.filter(isAgent), shellsL = ps.filter((p) => !isAgent(p));
  const ap = new Set(agentsL.map((p) => p.pane));
  const owner = shared("pqmux.owner") || {};
  const keyOf = (p) => (ap.has(owner[p.pane]) ? owner[p.pane] : `ws:${tabId}`);
  const tp = { all: ps, agents: agentsL, allShells: shellsL, keyOf };
  const scoped = (shared("pqmux.tscope") || {})[tabId] === "detached" || !agentsL.length;
  const a = scoped ? null : agentFor(tabId, tp) || agentsL[0].terminal;
  tp.scope = a ? agentsL.find((p) => p.terminal === a).pane : `ws:${tabId}`;
  const sa = a || (agentsL.length ? agentFor(tabId, tp) || agentsL[0].terminal : null);
  tp.pinOwner = sa ? agentsL.find((p) => p.terminal === sa).pane : null;
  tp.shells = shellsL.filter((p) => keyOf(p) === tp.scope);
  tp.detached = shellsL.filter((p) => keyOf(p) === `ws:${tabId}`);
  return tp;
}
const isDetachedKey = (key) => String(key).startsWith("ws:");
// the column's other list; the keyboard goes along when it was in the column
function switchScope(tabId, detached) {
  const had = keysIn(tabPanes(tabId)) === "terminals";
  setScope(tabId, detached);
  if (!had) return;
  const tp = tabPanes(tabId), list = laneList(tp, "terminals");
  const want = (shared("pqmux.term") || {})[tp.scope];
  const to = (list.find((p) => p.terminal === want) || list[0])?.terminal;
  if (to) { setTerminalBlock(to); focusTerm(to); }
  else { const a = agentFor(tabId, tp); if (a) showAgent(tabId, a); }
}
const isDetachedScope = (tp) => isDetachedKey(tp.scope);
function setScope(tabId, detached) {
  if (((shared("pqmux.tscope") || {})[tabId] === "detached") === detached) return;
  if (detached) setIn("pqmux.tscope", tabId, "detached"); else unsetIn("pqmux.tscope", tabId);
}
// the column of tabId to a terminal owner key: its agent (selected) or the detached ones; the agent or null
function scopeToOwner(tabId, tp, key) {
  if (isDetachedKey(key)) { setScope(tabId, true); return null; }
  const a = tp.agents.find((p) => p.pane === key);
  setScope(tabId, false);
  if (a) setIn("pqmux.agentsel", tabId, a.terminal);
  return a;
}
// the owner a new terminal in the shown tab gets: the shown agent, or none in the detached scope
function ownerFor(tp) { return isDetachedScope(tp) ? null : tp.scope; }
function findNode(n, id) {
  if (!n || typeof n !== "object") return null;
  if (n.id === id) return n;
  for (const c of n.children || []) { const r = findNode(c, id); if (r) return r; }
  return null;
}
// The layout tree as last set here: layout() shows a layout.set only a moment later, and a second
// change made from layout() before then (terminal block, then drawer) would undo the first.
let sentTree = null;   // {tree, at}
const treeNow = () => (sentTree && Date.now() - sentTree.at < 1000 ? sentTree.tree : layout());
function editTree(fn) {
  const tree = JSON.parse(JSON.stringify(treeNow()));
  if (fn(tree) === false) return;
  sentTree = { tree, at: Date.now() };
  run("layout.set", { layout: tree });
}
// select, toggle or resize a layout node; the tree last set here gets it too, or a change made from
// that tree within the second would undo it (a view picked right after a switch went back)
function layoutDo(what, args) {
  // right after a reload the tree may not have the child yet; the next sync asks again
  if (what === "select" && !hasChild(findNode(treeNow(), args.stack), args.child)) return;
  const n = sentTree && findNode(sentTree.tree, args.stack || args.id);
  if (n && what === "select") n.active = args.child;
  if (n && what === "toggle") n.hidden = !n.hidden;
  if (n && what === "resize") n.size = { px: args.px };
  run(`layout.${what}`, args);
}
function terminalBlock() {
  return findNode(treeNow(), "terminal")?.content?.terminal || null;
}
// NO_TERM: a terminal that never exists, for a block that has nothing to show
const NO_TERM = "t999";
function setTerminalBlock(addr) {
  editTree((tree) => {
    if (!layoutOk(tree)) shapeLayout(tree);
    const node = findNode(tree, "terminal");
    if (!node || node.content?.terminal === addr) return false;
    node.content = { terminal: addr };
  });
}

// ---------------------------------------------------------------- the work area
// Agents on the left, terminals on the right:
//   work: sessions (views + the agent tabs) / split row:
//     main column: view stack (the agent, overview, review…) / drawer (a terminal under the agent) / agentfoot (the agent's model)
//     side column: sidetabs (the terminal tabs) / sidestack: terminal block | sideempty card
// pqmux.side "closed" hides the side column (cmd-\); pqmux.drawer {tabId: {addr, open}} pins one of
// the workstream's terminals under the agent (ctrl-`). Layouts installed before this get reshaped.
const DRAWER_BORDER = { width: 1, color: "border" };
const hasChild = (n, id) => Boolean(n?.children?.some((c) => c.id === id));
// Only boundaries worth dragging can be dragged: the columns' widths, and the agent / drawer edge.
// Bars (view bar, tab lanes, the drawer's header) sit in columns with resizable: false.
//   main: agenttabs / body[ view / dgroup[ drawerbar / drawer ] ] / agentfoot   (dgroup: px = bar + drawer)
// No deeper: Herdr refuses a layout.set nested more than 16 levels, and the view's blocks are at the limit.
const FIXED = ["nav", "features-col", "work", "main", "side", "dgroup"];
const DBAR = 28, DRAWER_PX = 260, FOOT = 26;
const DRAWER_MIN = DBAR + 40;   // a drawer group shorter than this counts as dragged shut
function layoutOk(tree) {
  const main = findNode(tree, "main"), body = findNode(tree, "body"), dg = findNode(tree, "dgroup");
  return hasChild(main, "agenttabs") && hasChild(main, "body") && hasChild(main, "agentfoot") && hasChild(body, "view") && hasChild(body, "dgroup")
    && hasChild(dg, "drawerbar") && hasChild(dg, "drawer")
    && hasChild(findNode(tree, "side"), "sidetabs") && hasChild(findNode(tree, "sidestack"), "terminal")
    && FIXED.every((id) => !findNode(tree, id) || findNode(tree, id).resizable === false);
}
function shapeLayout(tree) {
  const col = findNode(tree, "work");
  const view = findNode(tree, "view");
  if (!col || !view) return false;
  const take = (id, make) => {
    const n = findNode(tree, id) || make();
    const cut = (p) => { if (p.children) { p.children = p.children.filter((c) => c.id !== id); p.children.forEach(cut); } };
    cut(tree);
    return n;
  };
  const term = take("terminal", () => ({ id: "terminal", type: "block", content: { terminal: NO_TERM } }));
  const drawer = take("drawer", () => ({ id: "drawer", type: "block", content: { terminal: NO_TERM } }));
  delete drawer.size; delete drawer.min; delete drawer.border; delete drawer.hidden;   // fills its group
  const lane = (id, panel) => take(id, () => ({ id, type: "block", content: { mod: "pqmultiplexer", props: { panel } } }));
  const tabs = lane("sidetabs", "sidetabs");
  const atabs = lane("agenttabs", "agenttabs");
  tabs.size = atabs.size = { px: 38 };
  const foot = lane("agentfoot", "agentfoot");
  foot.size = { px: FOOT };
  const dbar = lane("drawerbar", "drawerbar");
  Object.assign(dbar, { size: { px: DBAR }, border: DRAWER_BORDER });
  delete dbar.hidden;
  const bar = findNode(tree, "sessions");
  if (bar) bar.size = { px: 38 };
  const empty = take("sideempty", () => ({ id: "sideempty", type: "block", content: { mod: "pqmultiplexer", props: { panel: "empty-side" } } }));
  const side = take("side", () => ({ id: "side", type: "column", size: { px: 620 }, min: 240 }));
  take("view", () => view);
  const old = findNode(tree, "dgroup");
  for (const id of ["split", "main", "body", "dgroup", "sidestack"]) take(id, () => null);
  const dgroup = { id: "dgroup", type: "column", resizable: false, size: old?.size || { px: DBAR + DRAWER_PX }, min: DBAR, hidden: old ? Boolean(old.hidden) : true, children: [dbar, drawer] };
  side.children = [tabs, { id: "sidestack", type: "stack", active: "terminal", children: [term, empty] }];
  col.children.push({ id: "split", type: "row", children: [
    { id: "main", type: "column", children: [atabs, { id: "body", type: "column", children: [view, dgroup] }, foot] }, side] });
  for (const id of FIXED) { const n = findNode(tree, id); if (n) n.resizable = false; }
}
// the drawer's terminal (null: nothing pinned), whether it is collapsed (its bar stays, the terminal
// block hides) and whether the side column shows, in one layout change. The group's height is the
// bar plus the drawer; dragging its top edge sets it, kept in pqmux.drawerpx across collapses.
// barHidden: the agents bar hides while the tab has no agent at all (see agentBarHidden)
// footHidden: the model bar under the agent shows only with an agent in Work and nothing pinned under
// it (see agentFootHidden; the pinned terminal's header names the model then)
function setPanes(drawerAddr, sideOpen, collapsedDrawer = false, barHidden = false, footHidden = true) {
  const want = drawerAddr || NO_TERM;
  const pxNow = (tree) => findNode(tree, "dgroup")?.size?.px || 0;
  const wantPx = (tree) => (collapsedDrawer ? DBAR : pxNow(tree) > DRAWER_MIN ? pxNow(tree) : shared("pqmux.drawerpx") || DBAR + DRAWER_PX);
  const ok = (tree) => {
    const d = findNode(tree, "drawer"), g = findNode(tree, "dgroup"), s = findNode(tree, "side");
    return layoutOk(tree) && d.content?.terminal === want && Boolean(g.hidden) === !drawerAddr
      && Boolean(d.hidden) === Boolean(collapsedDrawer) && (!drawerAddr || pxNow(tree) === wantPx(tree)) && Boolean(s.hidden) === !sideOpen
      && Boolean(findNode(tree, "agenttabs")?.hidden) === barHidden && Boolean(findNode(tree, "agentfoot")?.hidden) === footHidden;
  };
  const cur = treeNow();
  if (pxNow(cur) > DRAWER_MIN && pxNow(cur) !== shared("pqmux.drawerpx")) setShared("pqmux.drawerpx", pxNow(cur));   // a drag
  if (ok(cur)) return;
  editTree((tree) => {
    if (!layoutOk(tree)) shapeLayout(tree);
    if (!layoutOk(tree)) return false;
    const d = findNode(tree, "drawer"), g = findNode(tree, "dgroup");
    d.content = { terminal: want };
    d.hidden = Boolean(collapsedDrawer);
    g.hidden = !drawerAddr;
    if (drawerAddr) g.size = { px: wantPx(tree) };
    findNode(tree, "side").hidden = !sideOpen;
    findNode(tree, "agenttabs").hidden = barHidden;
    findNode(tree, "agentfoot").hidden = footHidden;
  });
}
// the drawer of the shown tab as setPanes wants it
function applyPanes(tab, side = sideOpen()) {
  const tp = tab ? tabPanes(tab.id) : NO_PANES;
  const d = tab ? drawerFor(tp) : null;
  setPanes(d, side, Boolean(d) && drawerCollapsed(tp), agentBarHidden(tab, tp, side), agentFootHidden(tp, isAway(tab), d));
}
const agentFootHidden = (tp, away, drawer) => away || Boolean(drawer) || !tp.agents.length || !["agent", "terminal"].includes(wantedView());
// Review and Changes want the width: the column stays hidden there unless opened there
// (pqmux.sidewide "open"); the other views follow pqmux.side
const WIDE_VIEWS = ["review", "changes"];
const wideView = () => WIDE_VIEWS.includes(wantedView());
// The agents bar only when there is an agent to show: none in the tab (none starting, none of this
// workstream in another tab) and the terminals column open (the bar holds the way back to it
// otherwise) hides it. Another project's tab or a workstream with no tab keeps it: it names where
// you are.
function agentBarHidden(tab, tp, side) {
  if (!tab || !tp.all.length || tp.agents.length || !side || startingAgent(tab.id)) return false;
  const ws = shared("pqmux.ws");
  return !liveSessions().some((x) => x.a.tab !== tab.id && ws?.path && x.cwd && within(x.cwd, ws.path));
}
// "open": by hand, everywhere; a workstream's path: a merge or a script opened it there only
const sideOpen = () => (wideView() ? ["open", shared("pqmux.ws")?.path].includes(shared("pqmux.sidewide") || "") : shared("pqmux.side") !== "closed");
const setSide = (open) => (wideView() ? setShared("pqmux.sidewide", open ? "open" : "closed") : setShared("pqmux.side", open ? "open" : "closed"));
// Focus a terminal only once a visible block shows it (the drawer, or the side column's terminal
// block). Before that (layout.set lands a moment later; the side stack may still show its "no
// terminals" card) pane.focus takes the bare pane, and the agent block then shows that shell in
// place of the agent. pqmux.pfocus {addr, at}: waiting, up to 3 s; syncPass finishes it.
function shownInBlock(addr) {
  const tree = layout();
  const d = findNode(tree, "drawer"), tb = findNode(tree, "terminal");
  if (d && !d.hidden && !findNode(tree, "dgroup")?.hidden && d.content?.terminal === addr) return true;
  return Boolean(tb && tb.content?.terminal === addr && findNode(tree, "sidestack")?.active === "terminal" && !findNode(tree, "side")?.hidden);
}
function focusTerm(addr) {
  if (shownInBlock(addr)) { if (shared("pqmux.pfocus")) setShared("pqmux.pfocus", null); run("pane.focus", { terminal: addr }); return; }
  setShared("pqmux.pfocus", { addr, at: Date.now() });
}
function pendingFocus() {
  const f = shared("pqmux.pfocus");
  if (!f) return;
  if (Date.now() - f.at > 3000) { setShared("pqmux.pfocus", null); return; }
  if (shownInBlock(f.addr)) { setShared("pqmux.pfocus", null); run("pane.focus", { terminal: f.addr }); }
}
// the side column's card: the terminal block, or "no terminals" with a button
function selectSide(child) {
  if (findNode(treeNow(), "sidestack")?.active !== child) layoutDo("select", { stack: "sidestack", child });
}
// cmd-\: show or hide the terminals column
function toggleSide() {
  const open = !sideOpen();
  setSide(open);
  const tab = shownTab();
  applyPanes(tab, open);
  if (!open && tab) { const a = agentFor(tab.id, tabPanes(tab.id)); if (a) run("agent.focus", { terminal: a }); }
}

// ---------------------------------------------------------------- the drawer
// Every terminal has one home: the terminals column, or "below" its agent (the drawer: one pinned
// terminal per agent, a dev server or tests). It changes home only by an explicit move ("Pin under
// the agent" / "move to column"); hiding the drawer collapses it to its bar and the terminal stays
// below. pqmux.drawer {agent pane: {addr, collapsed}}; detached terminals are never pinned.
function drawerEntry(tp) {
  if (!tp.pinOwner) return null;
  const d = (shared("pqmux.drawer") || {})[tp.pinOwner];
  return d && d.open !== false && tp.allShells.some((p) => p.terminal === d.addr && tp.keyOf(p) === tp.pinOwner) ? d : null;   // open:false: old "unpinned"
}
// pinned under some agent (its home is "below")
const isPinned = (addr) => Object.values(shared("pqmux.drawer") || {}).some((d) => d && d.open !== false && d.addr === addr);
// the pinned terminal of the shown agent (collapsed or not), else null
function drawerFor(tp) { return drawerEntry(tp)?.addr || null; }
const drawerCollapsed = (tp) => Boolean(drawerEntry(tp)?.collapsed);
// the drawer's terminal when it shows (pinned and expanded)
function drawerOpen(tp) { const d = drawerEntry(tp); return d && !d.collapsed ? d.addr : null; }
const setDrawerCollapsed = (tp, on) => setIn("pqmux.drawer", tp.pinOwner, { ...drawerEntry(tp), collapsed: on });
function pinDrawer(tabId, addr) {
  const mp = allPanes().find((p) => p.terminal === addr);
  const tp = tabPanes(tabId);
  const key = mp ? tp.keyOf(mp) : tp.scope;
  if (isDetachedKey(key)) {
    notify({ title: "Detached terminals stay detached", body: "Only an agent's own terminals pin under it. Open one with + terminal in its terminals column.", level: "warning", timeout: 4000 });
    return;
  }
  setScope(tabId, false);
  setIn("pqmux.drawer", key, { addr, collapsed: false });   // another pinned one goes back to the column
  applyPanes(shownTab());
  focusTerm(addr);
}
// a pinned terminal back to its owner's column (key: the owner; default the shown agent)
function unpinDrawer(tabId, key) {
  const tp = tabPanes(tabId);
  const k = key || tp.pinOwner;
  const addr = (shared("pqmux.drawer") || {})[k]?.addr;
  if (!addr) return;
  unsetIn("pqmux.drawer", k);
  openSide();
  showShell(tabId, addr);
}
// ctrl-`: collapse / expand the pinned terminal; nothing pinned: a new shell pinned under the agent.
// It never moves a terminal out of the column. Without an agent it does nothing.
// a terminal to another agent (null: to none). What is shown stays, unless one types in that terminal
function moveTerm(mp, to) {
  const tp = tabPanes(mp.tab), key = tp.keyOf(mp), name = namesFor(tp, shared("pqmux.procs") || {})[mp.pane] || "Terminal";
  const had = focused()?.terminal === mp.terminal;
  if (!isDetachedKey(key) && (shared("pqmux.drawer") || {})[key]?.addr === mp.terminal) unsetIn("pqmux.drawer", key);
  if (to) setIn("pqmux.owner", mp.pane, to.pane); else unsetIn("pqmux.owner", mp.pane);
  if (had && mp.tab === shownTab()?.id) { showShell(mp.tab, mp.terminal); return; }
  if (mp.tab === shownTab()?.id) applyPanes(shownTab());
  notify({ title: `${name} moved`, body: to ? `It is with “${agentTitle(sessionsNow()[to.terminal], to).slice(0, 60)}” now.` : "It is under Detached now.", timeout: 3000 });
}
function toggleDrawer() {
  const tab = shownTab();
  if (!tab || shownTabPanes().away) return;
  const tp = tabPanes(tab.id), f = focused()?.terminal;
  if (!tp.pinOwner) return;
  const d = drawerEntry(tp);
  if (!["agent", "terminal"].includes(wantedView())) {   // it lives under the agent: go there first, never fold it unseen
    showView("agent");
    if (d) { setDrawerCollapsed(tp, false); applyPanes(tab); focusTerm(d.addr); return; }
  }
  if (d) {
    const collapse = !d.collapsed;
    setDrawerCollapsed(tp, collapse);
    applyPanes(tab);
    // folded: the keyboard must not stay in it
    if (collapse) { const a = agentFor(tab.id, tp); if (a && (f === d.addr || wantedView() === "agent")) pickAgent(tab.id, a); }
    else focusTerm(d.addr);
    return;
  }
  // the terminal one types in (the shown agent's own) is the one to pin; from the agent: a new one
  if (tp.shells.some((p) => p.terminal === f && tp.keyOf(p) === tp.pinOwner)) { pinDrawer(tab.id, f); return; }
  if (!tp.all.length) return;
  splitIn(tab.id, "terminal", termArgv(tabWs(tab.id)), { drawer: true, owner: tp.pinOwner });
}
// the selected workstream when the tab is its, for its ports and Compose name
function tabWs(tabId) {
  const ws = shared("pqmux.ws");
  return ws && wsTab(ws)[1]?.id === tabId ? ws : null;
}

// ---------------------------------------------------------------- processes
// Commands started from the panels (scripts, setup, merge, push) are processes: their tab stays
// when the command ends (a shell takes over), shows its exit code (the command writes it to a
// file) and the ports it listens on. pqmux.procs {pane: {id, name, cmd, at, exit?}}.
// a script that failed and hasn't been on screen since
const unseenFail = (e) => Boolean(e) && e.exit > 0 && !wasStopped(e) && Boolean(e.failed) && !(shared("pqmux.procseen") || []).includes(e.id);
const exitFile = (id) => `${home()}/.config/herdr-app/data/pqmux-exit/${id}`;
function procArgv(ws, cmd, id) {
  const f = exitFile(id);
  // the trap: Ctrl-C ends the command, not this shell (the terminal would close with its output)
  return ["/bin/zsh", "-lc", `trap ":" INT; ${wsEnv(ws)}${cmd}; s=$?; mkdir -p ${sq(f.replace(/\/[^/]*$/, ""))} && echo $s > ${sq(f)}; `
    + `echo; echo "[exited $s]"; ` + 'exec "${SHELL:-/bin/zsh}" -l'];
}
const newProc = (name, cmd, ws) => ({ ...(ws ? { ws } : {}), id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, cmd });
// pqmux.ports {pane: [port]}: read every few seconds while the window shows the process
async function pollProcs(tp, ports = true) {
  const procs = shared("pqmux.procs") || {};
  const ended = {};
  const mine = tp.allShells.filter((p) => procs[p.pane]);
  for (const p of allPanes().filter((x) => procs[x.pane])) {   // of every workstream: the tree shows them all
    const e = procs[p.pane];
    if (e.exit != null) continue;
    const text = await readTextFile(exitFile(e.id)).catch(() => null);
    if (text != null && /^\d+/.test(text.trim())) ended[p.pane] = { ...e, exit: +text.trim(), ...(+text.trim() > 0 ? { failed: true } : {}) };
  }
  // one write for all that ended (setIn per pane would each start from the same stale copy)
  if (Object.keys(ended).length) setShared("pqmux.procs", { ...procs, ...ended });
  const seen = Object.entries({ ...procs, ...ended }).filter(([pane, e]) => unseenFail(e) && allPanes().some((p) => p.pane === pane && shownInBlock(p.terminal))).map(([, e]) => e.id);
  if (seen.length) setShared("pqmux.procseen", [...(shared("pqmux.procseen") || []).slice(-40), ...seen]);
  for (const [pane, e] of Object.entries(ended)) {
    if (/^(merge|push)/.test(e.name)) setShared("pqmux.rvrev", Date.now());   // Review and the pull requests read again
    const p = allPanes().find((x) => x.pane === pane);
    if (e.exit === 0 || wasStopped(e) || !p || shownInBlock(p.terminal)) continue;
    notify({ title: `${e.ws?.name || base(p.cwd || "")}: ${e.name} failed`, body: `exit ${e.exit}`, level: "error", timeout: 10000,
      ...(e.ws ? { action: { name: `pqmultiplexer.show-proc-${pane}` } } : {}) });
  }
  if (!ports) return;
  const running = mine.filter((p) => procs[p.pane].exit == null && !ended[p.pane]);
  const pids = {};
  for (const x of terminals()) for (const p of running) if (x.address === p.terminal && x.pid) pids[x.pid] = p.pane;
  const got = Object.keys(pids).length ? await call("ports", ...Object.keys(pids)) : null;
  const next = {};
  for (const [pid, pane] of Object.entries(pids)) next[pane] = got?.[pid] || [];
  if (JSON.stringify(next) !== JSON.stringify(shared("pqmux.ports") || {})) setShared("pqmux.ports", next);
}
function wantedView() {
  return shared("pqmux.view") || "agent";
}
// Work (agents and terminals in one strip): the one of the two shown last in this workstream
function workView() {
  const v = wantedView();
  if (v === "agent" || v === "terminal") return v;
  return lastView(shared("pqmux.ws")) === "terminal" ? "terminal" : "agent";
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
  const sel = (shared("pqmux.agentsel") || {})[tb.id];   // (agentFor is null while a click elsewhere settles)
  const agent = agentFor(tb.id, tp) || (tp.agents.some((p) => p.terminal === sel) ? sel : tp.agents[0]?.terminal);
  const want = (shared("pqmux.term") || {})[tp.scope];
  const shell = tp.shells.find((p) => p.terminal === want)?.terminal || tp.shells[0]?.terminal;
  if (view === "agent" && agent) { showAgent(tb.id, agent); return; }
  // with nothing to focus there: a panel takes focus first (a placeholder child), then the tab switch
  const viaPanel = () => { selectChild(view === "terminal" ? "noterm" : childFor(view, tp)); run("space.select", { id: sp.id }); run("tab.select", { id: tb.id }); };
  if (view === "terminal" && shell) {
    // pane.focus does not change tabs: get there through its agent (or a panel), then the shell
    if (agent) run("agent.focus", { terminal: agent }); else viaPanel();
    pickShell(tb.id, shell);
    openSide();
    focusTerm(shell);
    return;
  }
  viaPanel();
}
// To a workstream's tab before something starts in it. Same rule: from another tab a panel takes focus
// first. Refused, the switch left the other project's agent on screen until the new one was up.
const startCard = (kind) => selectChild(kind === "terminal" ? "noterm" : "noagent");
function toTab(space, tab, kind, stay = false) {
  if (tab.id !== shownTab()?.id && !stay) startCard(kind);
  run("space.select", { id: space.id });
  run("tab.select", { id: tab.id });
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
// the agent clicked in the last 1.5 s (Herdr hasn't reported its focus yet), else null. A new
// agent still starting (Herdr can't focus it until Claude registers) stays the picked one until it
// registers, up to 20 s: syncPass then focuses it (see refocus). Without that the strip and the
// keys fell back to the old agent for the seconds Claude took to start.
function clickedAgent() {
  const f = shared("pqmux.focusing");
  if (!f) return null;
  const age = Date.now() - f.at;
  if (age < 1500) return f.addr;
  const starting = age < 20000 && !f.landed && allPanes().some((p) => p.terminal === f.addr)
    && !agents().some((a) => a.address === f.addr);
  return starting ? f.addr : null;
}
// a picked agent that has just registered: focus it now (agent.focus did nothing while it started)
function refocus() {
  const f = shared("pqmux.focusing");
  if (!f || f.landed || Date.now() - f.at > 20000) return;
  const a = agents().find((x) => x.address === f.addr);
  if (!a) return;
  // the person went to another tab while it started: focusing it would pull them back
  if (Date.now() - f.at > 1500 && a.tab !== shownTab()?.id) { setShared("pqmux.focusing", null); return; }
  setShared("pqmux.focusing", { addr: f.addr, at: Date.now(), landed: true });
  if (focused()?.agent !== f.addr) run("agent.focus", { terminal: f.addr });
}
function isFocused(a) {
  const c = clickedAgent();
  return c ? a.address === c : a.focused;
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
// a new agent started in this tab (or in a new tab) that Claude hasn't registered yet. The agent
// block shows Herdr's focused agent, which until then is still the old session, so show the
// "Starting Claude" card instead.
function startingAgent(tabId) {
  if (!tabId) return false;
  // started in a new tab whose pane isn't there yet: only a tab that didn't exist then is it
  return expected().some((e) => e.kind === "agent" && !e.shown && (e.tab ? e.tab === tabId : isExpectedTab(e, tabId)));
}
// The right-hand stack's child is chosen here, from the view and what the tab has. Nothing else
// picks one, except goTab moving focus onto a panel to change tabs (Herdr refuses tab switches
// while a terminal of the old tab has focus). Switches that change tabs only set the view
// (wantView); syncView (0.1 s) then picks the child for the new tab.
// stack children that stand in for a view (nothing to show): never taken as the wanted view
const PLACEHOLDERS = ["noagent", "noterm", "noproject", "waiting"];
// o: {away: the tab is another project's, agent: the one picked (shown even while another agent
// starts in its tab)}
// Work ("agent" or "terminal": which side has the keyboard) shows the agent here; terminals live in
// the side column.
function childFor(view, tp, o = {}) {
  if (o.away && (view === "agent" || view === "terminal")) return "noproject";
  const tabId = tp.all[0]?.tab || shownTab()?.id;
  if (view === "agent" || view === "terminal") {
    if (!o.agent && startingAgent(tabId)) return "noagent";
    if (!tp.agents.length) return "noagent";
    return waitingFor(o.agent || agentFor(tabId, tp)) ? "waiting" : "agent";
  }
  return view;
}
// shown: the current child when the caller has it already (saves walking the layout again). A
// child asked for in the last 0.5 s counts as current: layout() may not show it yet, and comparing
// with that would skip a switch back (goTab: "noterm" to leave the tab, then "terminal").
let asked = null;   // {child, at}
function selectChild(child, shown) {
  const cur = asked && Date.now() - asked.at < 500 ? asked.child : shown ?? activeView();
  if (cur !== child) { layoutDo("select", { stack: "view", child }); asked = { child, at: Date.now() }; }
  return child;
}
// an agent in the Agent view (its card while it works), focused; focusing it brings its tab
function showAgent(tabId, addr) {
  selectChild(childFor("agent", tabPanes(tabId), { agent: addr }));
  focusAgent(addr);
}
// what changed in the shown workstream, for the Review count and the empty terminals column
function shareChanges(ws, d) {
  const f = d.files || [], sum = (k) => f.reduce((a, x) => a + (x[k] || 0), 0);
  const c = { path: ws.path, error: d.error || null, n: f.length, add: sum("add"), del: sum("del"), files: f.slice(0, 12), commits: (d.commits || []).slice(0, 5), nc: (d.commits || []).length };
  if (shared("pqmux.ws")?.path === ws.path && JSON.stringify(c) !== JSON.stringify(shared("pqmux.changes"))) setShared("pqmux.changes", c);
}
// commits of the main checkout its remote doesn't have
const toPush = (root) => { const fl = shared("pqmux.featlist"); return (fl?.root === root && fl.list.find((f) => f.main)?.ahead) || 0; };
const pushText = (n) => (n ? ` · ${n} commit${n === 1 ? "" : "s"} to push` : "");
// a changed file, as Review lists it: its folder dim, so same-named files differ
function fileRow(t, f, id, on, fn, { commented = false, max = 99 } = {}) {
  const full = f.file.split("/").pop(), name = full.length > max ? `${full.slice(0, max - 13)}…${full.slice(-12)}` : full;
  return h_flex().id(id).h(26).px(8).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
    .when(on, (el) => el.bg(t.selected)).hover((st) => st.bg(on ? t.selected : t.hover)).tooltip(f.file).on_click(fn)
    .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(12)
      .when(f.file.includes("/"), (el) => el.child(div().flex_shrink(1).min_w(0).truncate().text_color(t.dim).child(f.file.slice(0, f.file.lastIndexOf("/") + 1))))
      .child(div().flex_none().text_color(t.foreground).child(name)))
    .when(Boolean(f.new), (el) => el.child(div().text_size(10.5).text_color(t.done).child("new")))
    .child(div().flex_none().text_size(11).text_color(t.done).child(f.add != null ? `+${f.add}` : "bin"))
    .child(div().flex_none().text_size(11).text_color(red(t)).child(f.del ? `−${f.del}` : ""))
    .when(commented, (el) => el.child(div().text_size(10.5).text_color(t.accent).child("●")));
}
// what ⌘/ shows (keys/pqmultiplexer.json binds them)
const KEYS = [
  ["Go to", [["⌘J", "who needs you next"], ["⇧⌘J", "back to where you were"], ["⌃1 – ⌃9", "project"], ["⌥⌘1 – ⌥⌘9", "workstream"], ["⌘[  ⌘]", "previous, next workstream"], ["⌥⌘[  ⌥⌘]", "previous, next project"],
    ["⌘P", "find anything open"], ["⇧⌘A  ⇧⌘T", "agent, terminal"], ["⇧⌘O  ⇧⌘R", "Overview, Review"], ["⇧⌘G  ⇧⌘E", "Changes, Files"], ["⌘B", "hide or show projects"]]],
  ["New", [["⌘N", "workstream"], ["⌘T", "agent or terminal, like the current tab"], ["⌘.", "menu: rename, pin, move, close…"]]],
  ["Tabs, where the keyboard is", [["⌘1 – ⌘9", "pick a tab"], ["⇧⌘[  ⇧⌘]", "previous, next tab (also ⌃⇥)"], ["⌥⇧⌘←  →", "move the tab"], ["⌘W", "close it"], ["⌘E", "agent, terminal, pinned one in turn"],
    ["⌃`", "pin this terminal; hide, show it"], ["⌘\\", "hide or show the terminals column"], ["⌥⌘↩", "terminal output to the agent"], ["⌘F", "find in it"], ["⌘G  ⌥⌘G", "next, previous match"]]],
  ["In Review", [["↑ ↓", "line"], ["← →", "file"], ["↩ or c", "comment"], ["⌘↩", "send the comments"], ["m  p", "merge, push (asks first)"], ["Esc", "back to Work"]]],
  ["In Overview", [["↑ ↓", "script or session"], ["↩", "its first button"], ["Esc", "back to Work"]]],
];
const openKeys = () => openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "keys" }, width: 760, height: 560 });
function openNewProject() {
  openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "newproject" }, width: 560, height: 640 });
}

// the shown tab, whether it belongs to another project than the selected one, and its panes
// (none when away)
const NO_PANES = { all: [], agents: [], shells: [], allShells: [], detached: [], scope: "ws:", keyOf: () => "ws:" };
// the selected workstream when nothing runs in it yet (no tab of its own) while another one's tab
// stays shown: that tab's agents, terminals and meters mustn't pass for the selected one's
// the tab shown before (was) is gone: its last agent was closed or quit, and Herdr picked another
// tab. The person stays in the workstream they were in, unless they went elsewhere themselves.
function lostTab(was, tab) {
  const ws = shared("pqmux.ws");
  return Boolean(was && tab && tab.id !== was && ws?.path && ws.root === shared("pqmux.project") && !wsTab(ws)[1]
    && (shared("pqmux.closedtab") === was || !spaces().some((s) => s.tabs.some((x) => x.id === was))));
}
function unopenedWs(tab) {
  const ws = shared("pqmux.ws");
  if (!ws?.path || !tab || wsTab(ws)[1]) return null;
  return ws;
}
// the tab belongs to another project than the selected one, or the selected workstream has no tab yet
function isAway(tab) {
  const sel = shared("pqmux.project");
  return (Boolean(sel) && Boolean(tab) && tabProject(tab.id, knownRoots()) !== sel) || Boolean(unopenedWs(tab));
}
function shownTabPanes() {
  const tab = shownTab();
  const away = isAway(tab);
  return { tab, away, tp: tab && !away ? tabPanes(tab.id) : NO_PANES };
}
function showView(view, ws) {
  setShared("pqmux.view", view);
  remember(view, ws);
  // the shown tab belongs to another project: agent / terminal show "nothing open here" at once
  const { tab, away, tp } = shownTabPanes();
  const child = selectChild(childFor(view, tp, { away }));
  if (view === "terminal" && !away && tab) {   // the side column's terminal, or a new one
    const a = terminalBlock();
    if (tp.shells.some((p) => p.terminal === a)) { openSide(); focusTerm(a); }
    else if (tp.shells.length) showShell(tab.id, tp.shells.find((p) => p.terminal !== drawerFor(tp))?.terminal || tp.shells[0].terminal);
    else newPane("terminal");
    return;
  }
  if (child === "agent") { const a = agentFor(tab.id, tp); if (a) run("agent.focus", { terminal: a }); }
}
// the agent to show in a workstream: the last one picked there, the focused one if it is
// here, else its first
function agentFor(tabId, tp) {
  const has = (a) => a && tp.agents.some((p) => p.terminal === a);
  // an agent clicked just now wins; if it isn't in this tab (the tab switch hasn't landed yet),
  // focus nothing rather than pull the person back to this tab's agent
  const c = clickedAgent();
  if (c) return has(c) ? c : null;
  const mine = (shared("pqmux.agentsel") || {})[tabId];
  if (has(mine)) return mine;
  const fa = focused()?.agent;
  return has(fa) ? fa : tp.agents[0]?.terminal || null;
}
function pickAgent(tabId, addr) {
  markAgent(tabId, addr);
  showAgent(tabId, addr);
}
// the picked agent of its tab, without showing it yet (it is still starting)
function markAgent(tabId, addr) {
  setIn("pqmux.agentsel", tabId, addr);
  setScope(tabId, false);   // the terminals column follows: this agent's terminals
  setShared("pqmux.view", "agent");
  remember("agent");
  setShared("pqmux.focusing", { addr, at: Date.now() });
}
// a shell of the shown tab in the side column, focused (the drawer's own: focus it there)
function showShell(tabId, addr) {
  setShared("pqmux.view", "terminal");
  // the column switches to the terminal's owner: its agent (shown too) or the detached ones
  let tp = tabPanes(tabId);
  const mp = tp.allShells.find((p) => p.terminal === addr);
  if (mp && addr !== drawerFor(tp) && tp.keyOf(mp) !== tp.scope) {
    const a = scopeToOwner(tabId, tp, tp.keyOf(mp));
    // the agent block shows Herdr's focused agent: focus the owner first, then its terminal
    if (a) { selectChild(childFor("agent", tp, { agent: a.terminal })); focusAgent(a.terminal); }
    tp = tabPanes(tabId);
  }
  if (addr === drawerFor(tp)) {   // its home is below the agent: expand it there
    if (drawerCollapsed(tp)) { setDrawerCollapsed(tp, false); applyPanes(shownTab()); }
    focusTerm(addr);
    return;
  }
  pickShell(tabId, addr);
  openSide();
  selectSide("terminal");   // the stack may show its "no terminals" card
  focusTerm(addr);
}
// a terminal in the column beside the shown view; the view and the keyboard stay where they are
function showBeside(tabId, addr) {
  const tp = tabPanes(tabId);
  const mp = tp.allShells.find((p) => p.terminal === addr);
  if (!mp) return;
  scopeToOwner(tabId, tp, tp.keyOf(mp));
  setIn("pqmux.term", tp.keyOf(mp), addr);
  setTerminalBlock(addr);
  if (wideView() && !sideOpen()) setShared("pqmux.sidewide", shared("pqmux.ws")?.path || "open");
  openSide();
  selectSide("terminal");
}
function openSide() {
  if (sideOpen()) return;
  setSide(true);
  const tab = shownTab();
  applyPanes(tab, true);
}
function pickShell(tabId, addr) {
  const tp = tabPanes(tabId);
  const mp = tp.allShells.find((p) => p.terminal === addr);
  setIn("pqmux.term", mp ? tp.keyOf(mp) : tp.scope, addr);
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
  const folder = tabFolder(tab.id);
  if (kind === "agent" && !agentFolderOk(folder)) {
    notify({ title: "No agent here", body: `${folder || "This folder"} is not a project. Pick a project or workstream on the left first.`, level: "warning" });
    return;
  }
  setShared("pqmux.view", kind);
  if (kind === "terminal") openSide();
  splitIn(tab.id, kind, kind === "agent" ? claudeArgv() : termArgv(tabWs(tab.id)), kind === "terminal" ? { owner: ownerFor(tp) } : {});
  if (kind === "agent") selectChild(childFor("agent", tp));   // "Starting Claude", not the old session
}
// A terminal not shown in a block keeps the size of its pane in the tab's own (hidden) split layout.
// Splitting the last pane every time halved it down to 1 row, and showing such a terminal later
// resized it at once to the block's size: the shell redrew its prompt at each size, and output
// printed meanwhile was wrapped for the wrong width. So split the tallest pane: pqmux.depth
// {pane: times halved}; panes from before it count as the old chain left them (pane i of n, from 0:
// i + 1 halvings, the last one as many as the one before it). A closed pane's neighbour keeps its
// count, so the pick can drift a little; it only has to avoid the 1-row chain.
function splitTarget(ps) {
  const depth = shared("pqmux.depth") || {};
  const d = (p, i) => depth[p.pane] ?? Math.min(i + 1, ps.length - 1);
  let best = null, bd = Infinity;
  ps.forEach((p, i) => { if (d(p, i) < bd) { best = p; bd = d(p, i); } });
  return best ? { pane: best.pane, depth: bd } : null;
}
// The folder something starts in is always the root of its worktree. An agent's sandbox (sclaude, nono)
// allows the folder it starts in and nothing else of the project, for as long as it runs: started in
// a subfolder, or in one an earlier turn had cd'd to, it is locked out of its own repo.
// the project's workstreams. A worktree removed outside this app keeps a row (gone: true) while
// something still runs in it, so its agents don't sit under "main" or nowhere.
async function listFeatures(root) {
  const list = await call("features", root);
  if (!Array.isArray(list)) return list;
  const pre = `${root}.worktrees/`, closed = shared("pqmux.closed") || [], lost = new Map();
  for (const p of allPanes()) {
    if (!p.terminal || !p.cwd?.startsWith(pre) || closed.includes(p.terminal)) continue;
    const name = p.cwd.slice(pre.length).split("/")[0];
    if (name && !list.some((f) => f.path === pre + name)) lost.set(name, { name, path: pre + name, branch: null, gone: true });
  }
  return [...list, ...lost.values()];
}
function wsRoot(path, root) {
  const fl = shared("pqmux.featlist");
  const f = featureOf(path, fl?.root === root ? fl.list : []);
  if (f || fl?.root === root) return f && !f.gone ? f.path : root;   // the list is known: a worktree not in it is gone
  const wt = `${root}.worktrees/`;
  return path.startsWith(wt) ? wt + path.slice(wt.length).split("/")[0] : root;
}
// an app tab's: its workstream's, else that of the first of its panes in a project
function tabFolder(tabId) {
  const ws = tabWs(tabId);
  if (ws) return ws.path;
  const roots = knownRoots(), ps = tabPanes(tabId).all;
  for (const p of ps) { const r = p.cwd && projectOf(p.cwd, roots); if (r) return wsRoot(p.cwd, r); }
  return ps[ps.length - 1]?.cwd || null;
}
// pane.split takes no folder (the new pane would start in the folder of the pane it splits), so go
// there first; the worktree is gone: its repo; that too: say so
function inFolder(folder, argv) {
  if (!folder || !argv) return argv;
  return ["/bin/sh", "-c", 'cd "$1" 2>/dev/null || cd "$2" 2>/dev/null || { echo "This folder is gone: $1"; exec "${SHELL:-/bin/zsh}"; }; shift 2; exec "$@"',
    "sh", folder, projectOf(folder, knownRoots()) || folder, ...argv];
}
// Every new pane starts through splitIn or startTab: they record an expectation (see expect).
// extra: {session, setup} for the expectation; folder: where it starts, when not the tab's own
function splitIn(tabId, kind, argv, { folder, ...extra } = {}) {
  const ps = tabPanes(tabId).all;
  const at = splitTarget(ps.length ? ps : allPanes().filter((p) => p.tab === tabId && p.terminal));   // only its starter shell so far
  expect({ kind, tab: tabId, known: ps.map((p) => p.pane), ...(at ? { depth: at.depth + 1 } : {}), ...extra });
  if (at) setIn("pqmux.depth", at.pane, at.depth + 1);
  run("pane.split", { direction: "down", pane: at?.pane, ...(argv ? { argv: inFolder(folder || tabFolder(tabId), argv) } : {}) });
}
// a pane in a new tab of the space, or in a new space (named after the root) when there is none.
// Herdr runs a new tab's argv through an interactive login shell, so anything ~/.zshrc asks ("[oh-my-zsh]
// Would you like to update?") holds it up and Claude never starts. pane.split runs argv itself: the
// tab opens with a plain shell (the starter, hidden from the lists), showExpected splits argv in
// beside it and closes the starter once that is up.
function startTab(kind, { root, space, name, folder, argv, ...extra }) {
  const ps = panes();
  expect({ kind, tab: null, name, root, known: ps.map((p) => p.pane), knownTabs: [...new Set(ps.map((p) => p.tab))],
    ...(argv ? { start: inFolder(folder, argv) } : {}), ...extra });
  if (!extra.stay) startCard(kind);   // not the last shown agent in the new tab
  if (space) { run("space.select", { id: space.id }); run("tab.new", { name, space: space.id, folder }); }
  else run("space.new", { name: base(root), folder, tab: name });
}
// a folder is the workstream's: inside it, and not in a worktree nested in it (main holds .worktrees/x)
function inWs(cwd, ws) {
  if (!cwd || !within(cwd, ws.path)) return false;
  const fl = shared("pqmux.featlist");
  return fl?.root !== ws.root || (featureOf(cwd, fl.list)?.path || ws.path) === ws.path;
}
// the app tab of a workstream: one named after it, else one whose panes work inside its folder
function wsTab(ws) {
  const space = spaceFor(ws.root);
  if (!space) return [null, null];
  const tab = space.tabs.find((t) => t.name === ws.name)
    || space.tabs.find((t) => allPanes().some((p) => p.tab === t.id && inWs(paneCwd(p), ws)));
  return [space, tab || null];
}
// a linked worktree's own ports and Compose name (sclaude sets the same for agents)
function wsEnv(ws) {
  if (!ws || ws.main || !ws.ports) return "";
  const name = `${base(ws.root)}-${base(ws.path)}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  return `export PQMUX_PORT_BASE=${ws.ports} PORT=${ws.ports} COMPOSE_PROJECT_NAME=${name}; `;
}
// A new shell waits for its first resize (its block taking it, about 1.5 s at most) before it starts: its
// pane begins at the size of its place in the tab's hidden split layout, and a prompt drawn at
// that size is redrawn, garbled, once the block resizes it (see splitTarget).
const SETTLE = 'S=$(stty size 2>/dev/null); i=0; while [ $i -lt 20 ] && [ "$(stty size 2>/dev/null)" = "$S" ]; do sleep 0.05; i=$((i+1)); done; ';
function termArgv(ws, cmd) {
  const env = wsEnv(ws);
  if (cmd) return ["/bin/zsh", "-lc", env + cmd];
  return ["/bin/sh", "-c", SETTLE + env + 'exec "${SHELL:-/bin/zsh}" -l'];
}
// start something in a workstream: kind "agent" (Claude, optionally with a first message), or
// "terminal" with an optional command (a process, named name); setup: a command to run in a terminal
// beside it once it is there
// stay: the shown view stays (Review), the terminal shows in the column beside it
function launchIn(ws, kind, cmd, prompt, setup, name, stay = false, more = {}) {
  if (ws.gone) { notify({ title: "Nothing to start here", body: `The folder of ${ws.name} is gone.`, level: "warning" }); return; }
  if (kind === "agent" && !agentFolderOk(ws.path)) {
    notify({ title: "No agent here", body: `${ws.path} is not a project folder.`, level: "warning" });
    return;
  }
  const proc = kind === "terminal" && cmd ? newProc(name || cmd.split(/\s+/).slice(0, 3).join(" "), cmd, ws) : null;
  const argv = kind === "agent" ? [...claudeArgv(), ...(prompt ? [prompt] : [])] : proc ? procArgv(ws, cmd, proc.id) : termArgv(ws);
  const [space, tab] = wsTab(ws);
  if (!stay) setShared("pqmux.view", kind);
  const extra = { ...(stay ? { stay } : {}), ...(setup ? { setup: { ws, cmd: setup } } : {}), ...(proc ? { proc } : {}), ...more };
  if (tab) {
    toTab(space, tab, kind, stay);
    splitIn(tab.id, kind, argv, { folder: ws.path, ...extra });
  } else startTab(kind, { root: ws.root, space, name: ws.name, folder: ws.path, argv, ...extra });
}
// a script, again and again in one place: its last finished run (a detached terminal, nothing running
// in it) gives way to the new one. The shown view stays; the terminal shows beside it.
// (started for it; an older record has no workstream: by its folder. A merge ends up in main's folder)
const isProcOf = (p, e, ws) => (e.ws ? e.ws.path === ws.path : inWs(p.cwd, ws));
function runScript(ws, name, cmd) {
  const procs = shared("pqmux.procs") || {};
  const free = (p) => { const r = runningCmd(p); return !r || r === shortCmd(cmd); };   // its own finished command may still be the title
  const old = allPanes().filter((p) => p.terminal && procs[p.pane]?.cmd === cmd && isProcOf(p, procs[p.pane], ws) && procs[p.pane].exit != null && free(p));
  const last = old.sort((a, b) => (procs[b.pane].at || 0) - (procs[a.pane].at || 0))[0];
  const key = last && tabPanes(last.tab).keyOf(last);
  // the new run takes the last one's agent, place and pin; the finished ones close once it is there
  launchIn(ws, "terminal", cmd, null, null, name, true, last ? { replaces: old.map((p) => p.pane),
    ...(isDetachedKey(key) ? {} : { owner: key, ...(isPinned(last.terminal) ? { pin: true } : {}) }) } : {});
}
// a terminal of any project's workstream (a notice about it was clicked)
function showPane(ws, p) {
  const sp = spaces().find((x) => x.tabs.some((y) => y.id === p.tab)), tb = sp?.tabs.find((x) => x.id === p.tab);
  if (!tb) return;
  setShared("pqmux.project", ws.root);
  setShared("pqmux.ws", ws);
  if (tb.id === shownTab()?.id) { showShell(tb.id, p.terminal); return; }
  const tp = tabPanes(tb.id);
  scopeToOwner(tb.id, tp, tp.keyOf(p));
  pickShell(tb.id, p.terminal);
  goTab(sp, tb, "terminal", ws);
}
const stopProc = (p) => sendKey(p.terminal, "ctrl-c");
// a terminal of the workstream that belongs to no agent ("detached"), shown in the terminals column
function newDetached(ws) {
  const [, tb] = wsTab(ws);
  setShared("pqmux.ws", ws);
  if (tb) setScope(tb.id, true);
  launchIn(ws, "terminal");
}
function wsOf(root, f) {
  return { root, name: f.name, path: f.path, branch: f.branch, main: !!f.main, ports: f.ports || null,
    base: f.base || null, task: f.task || null, stage: f.stage || null, ...(f.gone ? { gone: true } : {}) };
}
// a percentage clamped to 0-100 and its colour: green / yellow at 70% / red at 90%
const clampPct = (p) => Math.max(0, Math.min(100, p || 0));
const pctColor = (t, p) => (p >= 90 ? t.blocked : p >= 70 ? t.working : t.done);
const meter = (t, w, pct, col) => div().w(w).h(6).rounded(3).bg(t.raised)
  .when(col != null, (el) => el.child(div().h_full().rounded(3).bg(col).w(Math.max(2, Math.round(w * pct / 100)))));
// Claude names a session after its first exchange; before that every one is "Claude Code"
const agentTitle = (s, p) => { const n = s?.title || p?.name || p?.title || p?.terminal || p?.address || ""; return /^claude( code)?$/i.test(n) ? "new agent" : n; };
const modelName = (s) => s?.model?.replace(/^Claude /, "") || "";
// context used: a bar with the percentage
function ctxBar(t, s, w, id) {
  const pct = clampPct(s.ctx_pct);
  const col = pctColor(t, pct);
  return h_flex().id(id).flex_none().gap(5).items_center()
    .tooltip(`Context: ${Math.round((s.ctx_used || 0) / 1000)}k of ${Math.round((s.ctx_size || 0) / 1000)}k tokens (${Math.round(pct)}%)`)
    .child(meter(t, w, pct, col))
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
        .child(meter(t, 110, 0, null))
        .child(div().w(34).text_size(12).text_color(t.dim).child("—"))
        .child(div().w(52).text_size(11.5).text_color(t.dim).child(`reset ${at}`));
    }
    if (pct == null) return null;
    const p = clampPct(pct);
    const col = pctColor(t, p);
    return h_flex().id(id).h(22).px(8).gap(8).flex_none().items_center()
      .tooltip(`Claude ${name} limit: ${Math.round(p)}% used, resets in ${untilText(reset)}`)
      .child(div().w(18).text_size(12).font_medium().text_color(t.muted).child(label))
      .child(div().flex_1())
      .child(meter(t, 110, p, col))
      .child(div().w(34).text_size(12).font_medium().text_color(col).child(`${Math.round(p)}%`))
      .child(div().w(52).text_size(11.5).text_color(t.dim).child(untilText(reset)));
  };
  return [one("cp-u5", "5h", u.five_pct, u.five_reset, "5-hour", u.five_after), one("cp-u7", "7d", u.week_pct, u.week_reset, "weekly", u.week_after)].filter(Boolean);
}
// a workstream's name as the helper makes it (new_feature)
const wsSlug = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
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
  const root = projectOf(x.cwd, knownRoots()) || null, fl = shared("pqmux.featlist");
  setShared("pqmux.project", root);
  const f = root && fl?.root === root ? featureOf(x.cwd, fl.list) : null;
  if (f && shared("pqmux.ws")?.path !== f.path) setShared("pqmux.ws", wsOf(root, f));
  if (x.a.space) run("space.select", { id: x.a.space });
  if (x.a.tab) run("tab.select", { id: x.a.tab });
  setShared("pqmux.view", "agent");
  showAgent(x.a.tab, x.a.address);
}
// it waits for an answer: anything typed now would pick one of its options
function waitsForAnswer(addr) {
  const x = liveSessions().find((l) => l.a.address === addr);
  if (!x || !(x.status === "blocked" || (x.status !== "working" && x.s?.asks))) return false;
  jumpTo(x);
  notify({ title: "Answer the agent first", body: "It waits for your permission or answer. Nothing was sent.", level: "warning", timeout: 5000 });
  return true;
}
// type a message into the workstream's agent (hc send); none running: start one with it
async function sendToAgent(ws, text, startIfNone = true) {
  const x = wsAgent(ws);
  if (!x) {
    if (startIfNone) { launchIn(ws, "agent", null, text); return true; }
    notify({ title: "No agent in this workstream", body: "Start one first.", level: "warning" });
    return false;
  }
  if (waitsForAnswer(x.a.address)) return false;
  if (!(await hcSend(x.a.address, text))) return false;
  jumpTo(x);
  return true;
}

// A terminal's text for the agent: its selection, else its last lines (trailing blanks dropped).
// null without an attached view (a terminal not on screen).
const SEND_LINES = 60;
function terminalText(addr) {
  // screen rows; a row that wraps onto the next joins it (one line of output, not two)
  const rowsOf = (from, count) => {
    const out = [];
    let carry = null;
    for (let at = from; at < from + count; at += 128) {
      const r = terminalRows(addr, at, Math.min(128, from + count - at));
      if (!r) return null;
      for (const row of r.rows) {
        const text = row.cells.map((c) => c.text || " ").join("");
        if (row.wrapped) { carry = (carry || "") + text; continue; }
        out.push(((carry || "") + text).replace(/\s+$/, ""));
        carry = null;
      }
    }
    if (carry != null) out.push(carry.replace(/\s+$/, ""));
    return out;
  };
  const sel = terminals().find((x) => x.address === addr)?.selection;
  if (sel) {
    let [a, b] = [sel.start, sel.end];
    if (b.row < a.row || (b.row === a.row && b.col < a.col)) [a, b] = [b, a];
    // cut the selection's first and last screen rows at its columns, then join wrapped rows
    const parts = [];
    for (let at = a.row; at <= b.row; at += 128) {
      const r = terminalRows(addr, at, Math.min(128, b.row - at + 1));
      if (!r) return null;
      r.rows.forEach((row, k) => {
        let text = row.cells.map((c) => c.text || " ").join("");
        const n = at + k;
        if (n === b.row) text = text.slice(0, b.col + 1);
        if (n === a.row) text = text.slice(a.col);
        parts.push(row.wrapped && n !== b.row ? text : text.replace(/\s+$/, "") + "\n");
      });
    }
    return { text: parts.join("").trim(), what: "selection" };
  }
  const total = terminalRows(addr, 0, 0)?.total;
  if (total == null) return null;
  const want = Math.min(total, SEND_LINES + 40);   // a margin for the blank rows under the prompt
  const lines = rowsOf(total - want, want);
  if (!lines) return null;
  // the shell's prompt waiting under the output isn't output: drop blank rows and a prompt line
  // (powerline glyphs, or ending in $ % # ❯ >)
  const prompt = (l) => /[\uE0A0-\uE0D4]/.test(l) || /[$%#❯>]\s*$/.test(l);
  while (lines.length && (!lines[lines.length - 1].trim() || prompt(lines[lines.length - 1]))) lines.pop();
  const last = lines.slice(-SEND_LINES);
  return { text: last.join("\n"), what: `last ${last.length} lines` };
}
// Terminal → agent, like Cursor's "Add to chat": the terminal's selection (else its last lines),
// with a header naming it, pasted into the shown agent's prompt as a draft (not sent: the
// person adds the question). The clipboard carries it, so it holds the text afterwards.
async function sendTerminalToAgent(addr) {
  const mp = panes().find((p) => p.terminal === addr);
  const tab = mp ? spaces().flatMap((sp) => sp.tabs).find((x) => x.id === mp.tab) : shownTab();
  const tp = tab ? tabPanes(tab.id) : NO_PANES;
  // its own agent when it has one, else the shown one
  const ownerKey = mp && tab ? tp.keyOf(mp) : "";
  const agent = tp.agents.find((p) => p.pane === ownerKey)?.terminal || (tab ? agentFor(tab.id, tp) : null);
  if (!agent) { notify({ title: "No agent here", body: "Start an agent in this workstream first.", level: "warning" }); return; }
  if (waitsForAnswer(agent)) return;
  const got = terminalText(addr);
  if (!got) { notify({ title: "Nothing to send", body: "Show the terminal first: only a terminal on screen can be read.", level: "warning" }); return; }
  if (!got.text.trim()) { notify({ title: "Nothing to send", body: "The terminal is empty.", level: "warning" }); return; }
  const name = namesFor(tp, shared("pqmux.procs") || {})[mp?.pane] || "terminal";
  const fence = "`".repeat(3);
  const body = `Output of the "${name}" terminal (${got.what}):\n${fence}\n${got.text}\n${fence}\n`;
  try { await exec("/bin/sh", ["-c", 'printf %s "$1" | pbcopy', "_", body]); } catch (e) { return; }
  if (wantedView() !== "agent") { setShared("pqmux.view", "agent"); remember("agent"); }
  setIn("pqmux.agentsel", tab.id, agent);
  showAgent(tab.id, agent);
  run("pane.focus", { terminal: agent });
  run("terminal.paste", {});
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
    // Herdr reports a question (AskUserQuestion) as blocked too: the transcript tells them apart
    if ((x.status === "blocked" || hookWait) && !x.s?.asks) { why = "needs your permission"; rank = 0; }
    else if (x.status !== "working" && x.s?.asks) { why = "asks you a question"; rank = 1; }
    else if (x.status === "done") { why = "finished"; rank = 2; }
    else if (x.status !== "working" && k === "warning") { why = `cache expires in ${dur(rem)}`; rank = 3; }
    if (why) list.push({ x, why, rank, at: x.s?.last_api || 0 });
  }
  return list.sort((a, b) => a.rank - b.rank || a.at - b.at);
}

// Everything in "Needs you", most urgent first: agents (attention), then pull requests and red default
// branches (prAttention). Each has key, rank, root, cwd (where it is) and go() (what a click does).
// A pull request whose agent was asked for the fix (pqmux.fixing) isn't in it while that agent works.
function needsList(now) {
  const roots = knownRoots();
  const out = attention(now).map((q) => ({ ...q, key: `${q.x.a.address}:${q.why.split(" ")[0]}:${q.at}`, root: projectOf(q.x.cwd, roots), cwd: q.x.cwd, go: () => jumpTo(q.x) }));
  for (const q of prAttention(roots)) if (!isFixing(q)) out.push({ rank: 4, why: q.why, key: q.key, q, root: q.root, ws: q.ws?.path, go: () => openPrNeed(q) });
  for (const { e } of failedGits()) out.push({ rank: 1, why: `${e.name} failed (exit ${e.exit})`, short: `${e.name.split(" ")[0]} ✗`, key: `git:${e.id}`, git: e.ws, root: e.ws.root, ws: e.ws.path, go: () => openWsView(e.ws, "review") });
  return out.sort((a, b) => a.rank - b.rank);
}
// every workstream's newest merge or push, where it failed and wasn't dismissed
function failedGits() {
  const procs = shared("pqmux.procs") || {}, last = new Map();
  for (const p of allPanes()) {
    const e = procs[p.pane];
    if (!e?.ws || !/^(merge|push)/.test(e.name) || (last.get(e.ws.path)?.e.at || 0) > (e.at || 0)) continue;
    last.set(e.ws.path, { p, e });
  }
  return [...last.values()].filter(({ e }) => e.exit > 0 && !wasStopped(e) && !(shared("pqmux.failseen") || []).includes(e.id));
}
const dismissGit = (e) => setShared("pqmux.failseen", [...(shared("pqmux.failseen") || []).slice(-30), e.id]);
function goBack() {
  const b = shared("pqmux.backto");
  if (!b?.ws) { notify({ title: "Nowhere to go back to", body: "⌘J remembers the place it leaves.", timeout: 2500 }); return; }
  setShared("pqmux.backto", null);
  setShared("pqmux.nextseen", null);
  const p = b.terminal && ["agent", "terminal"].includes(b.view) ? allPanes().find((x) => x.terminal === b.terminal) : null;
  const live = p && liveSessions().find((x) => x.a.pane === p.pane);
  if (live) jumpTo(live); else if (p) showPane(b.ws, p); else openWsView(b.ws, b.view);
}
function openPrNeed(q) {
  if (!q.ws) { if (q.pr.url) openIn(null, q.pr.url); return; }
  openWsView(q.ws, q.ws.main ? "overview" : "review");
}
// a workstream of any project, in a view (selectProject would go to that project's last workstream)
function openWsView(ws, view) {
  setShared("pqmux.project", ws.root);
  setShared("pqmux.ws", ws);
  const [sp, tb] = wsTab(ws);
  if (tb) goTab(sp, tb, view, ws); else showView(view, ws);
}
// the fix was sent to the workstream's agent: at most 30 s for it to start, then as long as it works
function isFixing(q) {
  const f = (shared("pqmux.fixing") || {})[q.key];
  if (!f) return false;
  if (Date.now() - f.at < 30000) return true;
  return liveSessions().some((x) => x.status === "working" && q.ws && within(x.cwd, q.ws.path));
}
async function askFix(q) {
  if (await sendToAgent(q.ws, q.fix)) setIn("pqmux.fixing", q.key, { at: Date.now() });
}
// cmd-j: the next one that needs you, going through all of them before starting over. pqmux.nextseen
// {keys, at}: the ones shown in this round (a new round after 2 minutes without cmd-j).
function nextNeed() {
  const list = needsList(Date.now() / 1000);
  if (!list.length) { notify({ title: "Nobody needs you", body: "No agent is waiting.", timeout: 2500 }); return; }
  const s = shared("pqmux.nextseen");
  let seen = s && Date.now() - s.at < 120000 ? s.keys : [];
  const here = focused()?.agent, ws = shared("pqmux.ws")?.path;
  const shown = (q) => (q.x ? wantedView() === "agent" && q.x.a.address === here : q.ws === ws && ["review", "overview"].includes(wantedView()));
  let top = list.find((q) => !seen.includes(q.key) && !shown(q));
  if (!top) { seen = []; top = list.find((q) => !shown(q)); }
  if (!top) { notify({ title: "Only this one needs you", body: list[0].why, timeout: 2500 }); return; }
  // the first jump of a round remembers where the person was, for ⇧⌘J
  if (!s || Date.now() - s.at >= 120000 || !shared("pqmux.backto")) setShared("pqmux.backto", { ws: shared("pqmux.ws"), view: wantedView(), terminal: focused()?.terminal || null });
  setShared("pqmux.nextseen", { keys: [...seen, top.key].slice(-50), at: Date.now() });
  top.go();
}

// ---------------------------------------------------------------- workstream lifecycle
// what a workstream is compared with: main with its own last commit (its uncommitted changes)
const baseOf = (ws) => (ws.main ? "HEAD" : ws.base || "main");
const changesOf = (ws) => { const c = shared("pqmux.changes"); return ws && c?.path === ws.path ? c : null; };
const reviewPrompt = (ws) => ws.main ? "Review the uncommitted changes in this checkout: git status, git diff HEAD, and the untracked files. Look for bugs, missing or weak tests and risky changes. Report findings ranked by severity with file:line and a suggested fix. Do not edit files." : `Review the work on branch ${ws.branch} against ${ws.base || "main"}: run git diff $(git merge-base ${ws.base || "main"} HEAD) and include uncommitted changes. ${ws.task ? `The task was: "${ws.task}". ` : ""}Look for bugs, missing or weak tests, risky changes, and scope creep beyond the task. Report findings ranked by severity with file:line and a suggested fix. Do not edit files.`;
function askReviewer(ws) { launchIn(ws, "agent", null, reviewPrompt(ws)); }
// what a merge would leave behind: uncommitted changes, an agent still working. Then Review asks first
// (pqmux.mergeask {path, at}); clean and idle: it runs. It runs in the main checkout, but as a
// process of this workstream, beside what you look at.
function mergeRisk(ws, dirty) {
  const f = shared("pqmux.featlist")?.list?.find((x) => x.path === ws.path);
  return { dirty: dirty ?? Boolean(f?.dirty), busy: liveSessions().filter((x) => x.status === "working" && within(x.cwd, ws.path)).length };
}
function askMerge(ws) {
  askInReview(ws, "merge");
}
function askPr(ws) {
  askInReview(ws, "pr");
}
// the question shows under Review's buttons. what: "merge" | "pr" | "finish"
function askInReview(ws, what) {
  const here = wantedView() === "review" && shared("pqmux.ws")?.path === ws.path;
  setShared("pqmux.mergeask", { path: ws.path, what, at: Date.now() });
  if (!here) openWsView(ws, "review");
}
function mergeWs(ws) {
  const b = sq(ws.branch), into = ws.base || "main";
  setShared("pqmux.mergeask", null);
  runScript(ws, "merge", `cd ${sq(ws.root)} && git switch ${sq(into)} && git merge --no-edit ${b} && echo && echo ${sq(`Merged ${ws.branch} into ${into}. Push when ready: git push`)}`);
}
// this workstream's newest merge or push, when it failed and nobody dismissed it: {p, e}
const failedGit = (ws) => failedGits().find((x) => x.e.ws.path === ws.path) || null;
async function undoMerge(ws) {
  const r = await exec("git", ["-C", ws.root, "merge", "--abort"]).catch((e) => ({ code: 1, stderr: String(e) }));
  if (r.code !== 0) { notify({ title: "Merge not undone", body: (r.stderr || "").trim().slice(0, 200), level: "error", timeout: 8000 }); return false; }
  const f = failedGit(ws);
  if (f) dismissGit(f.e);
  setShared("pqmux.rvrev", Date.now());
  return true;
}
// an open pull request only gets the new commits
function prWs(ws) {
  const pr = prOf(ws.root, ws.branch), open = pr?.state === "OPEN";
  setShared("pqmux.mergeask", null);
  runScript(ws, open ? `push #${pr.number}` : "push + PR", `git push -u origin ${sq(ws.branch)}${open ? "" : ` && gh pr create --fill --base ${sq(ws.base || "main")} --head ${sq(ws.branch)}`}`);
}
// Removing a workstream's worktree (del: its merged branch too). Uncommitted changes: Review says so
// first. Agents and terminals still in it would live on in a folder that is gone, out of sight: ask,
// then close them once the worktree is removed (git refuses when something changed meanwhile).
function wsPanes(ws) {
  const tb = wsTab(ws)[1], own = tb?.name === ws.name;
  return allPanes().filter((p) => p.terminal && ((own && p.tab === tb.id) || inWs(paneCwd(p), ws)));
}
const pushMain = (ws) => { setShared("pqmux.mergeask", null); if (ws.main) runScript(ws, "push", "git push"); else runScript(ws, "push main", `git -C ${sq(ws.root)} push`); };
function askRemove(ws, del) {
  if (mergeRisk(ws).dirty) { askInReview(ws, "finish"); return; }
  const ps = wsPanes(ws), ag = new Set(agents().map((a) => a.pane));
  const n = ps.filter((p) => ag.has(p.pane)).length, m = ps.length - n;
  const what = [n ? `${n} agent${n > 1 ? "s" : ""}` : "", m ? `${m} terminal${m > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ");
  const busy = mergeRisk(ws).busy;
  post("pqmux.remove", { ws, del });
  askConfirm({ yes: del ? "Finish" : "Remove worktree", title: `${del ? "Finish" : "Remove"} ${ws.name}?`, command: "pqmultiplexer.remove-confirmed",
    detail: `${what ? `Closes ${what} in it${busy ? ` (${busy} still working)` : ""} and removes its worktree.` : "Removes its worktree."} ${del ? `Branch ${ws.branch} is merged and gets deleted.` : `Branch ${ws.branch} stays.`} Conversations stay under Ended sessions.` });
}
function closeAllIn(ws) {
  const ps = wsPanes(ws), t0 = wsTab(ws)[1];
  const tb = t0 && allPanes().every((p) => p.tab !== t0.id || ps.some((x) => x.pane === p.pane)) ? t0 : null;   // nothing else in it
  setShared("pqmux.closed", [...(shared("pqmux.closed") || []).slice(-30), ...ps.map((p) => p.terminal)]);
  unsetIn("pqmux.comments", ws.path);
  if (shared("pqmux.ws")?.path === ws.path) openWs(mainOf(ws));
  for (const p of ps) if (!tb || p.tab !== tb.id) run("pane.close", { pane: p.pane });
  if (tb) run("tab.close", { id: tb.id, confirmed: true });
  setShared("pqmux.histrev", Date.now());   // the lists read again
}
async function removeWs(ws, del) {
  const rm = await call("remove-feature", ws.root, ws.path);
  if (!rm || rm.error) { notify({ title: `Can't remove ${ws.name}`, body: rm?.error || "no answer", level: "warning" }); return; }
  closeAllIn(ws);
  // its pull request has no worktree any more: nothing offers a fix there until the next look at GitHub
  const prs = shared("pqmux.prs"), wts = prs?.[ws.root]?.worktrees;
  if (wts?.[ws.branch]) setShared("pqmux.prs", { ...prs, [ws.root]: { ...prs[ws.root], worktrees: Object.fromEntries(Object.entries(wts).filter(([k]) => k !== ws.branch)) } });
  if (!del) return;   // its row goes: that says it
  const d = await call("delete-branch", ws.root, ws.branch);
  if (!d || d.error) notify({ title: `Worktree removed, branch kept`, body: d?.error || "", level: "warning" });
}

// close a pane; the last pane of a tab closes the tab (the worktree and branch stay)
// asks before something that can't be undone. The button (yes) names the action; it runs the command,
// which the projects panel takes from nextCommand. {title, detail, yes, command, height}
function askConfirm({ height, ...p }) {
  openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, width: 460, height: height || 190, props: { panel: "confirm", ...p } });
}
// a working agent asks first (its turn would be lost); sure: already asked
function closePane(p, sure = false) {
  const x = sure ? null : liveSessions().find((l) => l.a.pane === p.pane && (["working", "blocked"].includes(l.status) || l.s?.asks));
  if (x) {
    post("pqmux.close", { pane: p.pane });
    askConfirm({ yes: "Stop and close",
      title: "Stop this agent and close it?", detail: `“${(x.s?.title || x.a.title || "Claude").slice(0, 80)}” ${x.status === "working" ? "is still working" : "is waiting for your answer"}. The conversation stays under Ended sessions and can be resumed.`,
      command: "pqmultiplexer.close-confirmed" });
    return;
  }
  const pe = (shared("pqmux.procs") || {})[p.pane], tp = tabPanes(p.tab);
  const prog = sure || tp.agents.some((a) => a.pane === p.pane) ? null : pe ? (pe.exit == null ? pe.name : null) : runningCmd(p);
  if (prog) {
    post("pqmux.close", { pane: p.pane });
    askConfirm({ yes: "Stop and close", title: `Stop ${prog.slice(0, 40)} and close it?`, detail: "It is still running in this terminal.", command: "pqmultiplexer.close-confirmed", height: 160 });
    return;
  }
  const left = tp.all.length;
  const own = tp.agents.some((x) => x.pane === p.pane) ? tp.allShells.filter((x) => tp.keyOf(x) === p.pane).length : 0;
  if (own && left > 1) notify({ title: "Agent closed", body: `Its ${own} terminal${own > 1 ? "s" : ""} moved to Detached.`, timeout: 4000 });
  setShared("pqmux.closed", [...(shared("pqmux.closed") || []).slice(-30), p.terminal]);   // on purpose: no "ended" notice
  // the keyboard stays in its lane: the tab to the right takes over, else the one to the left
  const tab = shownTab();
  if (left > 1 && tab?.id === p.tab && focused()?.terminal === p.terminal) {
    const lane = laneOf(tp), list = laneList(tp, lane), i = list.findIndex((x) => x.pane === p.pane);
    const next = i >= 0 ? list[i + 1] || list[i - 1] : null;
    if (next) showInLane(tab, lane, next.terminal);
  }
  if (left <= 1 && p.tab === tab?.id) setShared("pqmux.closedtab", p.tab);   // Herdr shows another tab next; the workstream stays (lostTab)
  if (left <= 1 && p.tab) run("tab.close", { id: p.tab, confirmed: true });
  else run("pane.close", { pane: p.pane });
}


// ---------------------------------------------------------------- keyboard
// keys.json "layout:pqmultiplexer" sends these (see install.sh). Numbers follow what the
// panels show: cmd-alt-N = Nth workstream in the middle, ctrl-N = Nth project on the left; cmd-N = Nth
// tab of the lane that has the keyboard (see laneTab).
// A number past the end does nothing (no "no such tab" toast).
// the workstreams as the middle column (open or folded) lists them, for the keys
function shareWsOrder(root, feats) {
  const wl = feats.map((f) => wsOf(root, f));
  const wo = shared("pqmux.worder");
  if (!wo || wo.root !== root || JSON.stringify(wo.list) !== JSON.stringify(wl)) setShared("pqmux.worder", { root, list: wl });
}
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
// ---------------------------------------------------------------- lanes
// The shown workstream's tabs in two lanes: "agents" (the strip over the agent) and "terminals"
// (the side column's tabs, the drawer's terminal included). Keys act on the lane that has the
// keyboard: a terminal focused = terminals, else agents.
// the pinned terminal has a lane of its own ("drawer"): ⌘1-9 pick agents there, ⇧⌘[ ] / moves do nothing
function laneOf(tp) { return keysIn(tp) || "agents"; }
// the lane whose terminal has the keyboard, else null (a panel, a text field, another tab)
function keysIn(tp) {
  const f = focused()?.terminal;
  if (!f) return null;
  if (f === drawerFor(tp)) return "drawer";
  if (tp.shells.some((p) => p.terminal === f)) return "terminals";
  return tp.agents.some((p) => p.terminal === f) ? "agents" : null;
}
// the terminals lane: the shown owner's terminals except the drawer's (it shows only there)
function laneList(tp, lane) {
  if (lane === "drawer") return [];
  if (lane !== "terminals") return tp.agents;
  const d = drawerFor(tp);
  return tp.shells.filter((p) => p.terminal !== d);
}
// the lane's tab that is current: the focused one, else the shown one
function laneCurrent(tab, tp, lane) {
  const f = focused()?.terminal;
  const list = laneList(tp, lane);
  if (list.some((p) => p.terminal === f)) return f;
  return lane === "terminals" ? terminalBlock() : agentFor(tab.id, tp);
}
function showInLane(tab, lane, addr) {
  if (lane === "terminals") showShell(tab.id, addr); else pickAgent(tab.id, addr);
}
// cmd-shift-] / [, ctrl-tab: the next or previous tab of the lane
function stepPane(d) {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const lane = laneOf(tp);
  const next = stepIn(laneList(tp, lane).map((p) => p.terminal), laneCurrent(tab, tp, lane), d);
  if (next) showInLane(tab, lane, next);
}
// cmd-1..9: the Nth tab of the lane
function laneTab(n) {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const lane = laneOf(tp) === "drawer" ? "agents" : laneOf(tp);   // from the pinned terminal: the agents
  const p = laneList(tp, lane)[n - 1];
  if (p) showInLane(tab, lane, p.terminal);
}
// cmd-alt-shift-right / left (or the tab's menu): move a tab within its lane. The order is only
// ever changed here (pqmux.order, see keepOrder).
function moveTab(d, addr) {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const lane = addr ? (tp.shells.some((p) => p.terminal === addr) ? "terminals" : "agents") : laneOf(tp);
  const list = laneList(tp, lane);
  const cur = addr || laneCurrent(tab, tp, lane);
  const i = list.findIndex((p) => p.terminal === cur), j = i + d;
  if (i < 0 || j < 0 || j >= list.length) return;
  const key = `tab:${tab.id}`;
  const all = shared("pqmux.order") || {};
  const order = [...(all[key] || [])];
  const a = order.indexOf(list[i].pane), b = order.indexOf(list[j].pane);
  if (a < 0 || b < 0) return;
  [order[a], order[b]] = [order[b], order[a]];
  setShared("pqmux.order", { ...all, [key]: order });
}
// cmd-e: the keyboard to the next of agent, side terminal, drawer
function cycleFocus() {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const d = drawerFor(tp);
  // the column hidden: it opens for its turn
  const col = laneList(tp, "terminals"), side = (col.find((p) => p.terminal === terminalBlock()) || col[0])?.terminal || null;
  const stops = [agentFor(tab.id, tp), side, drawerOpen(tp)].filter(Boolean);
  if (!stops.length) return;
  const next = stops[(stops.indexOf(focused()?.terminal) + 1) % stops.length];
  if (next === stops[0] && tp.agents.some((p) => p.terminal === next)) showView("agent");
  else if (next === side) showShell(tab.id, next);
  else focusTerm(next);
}
// cmd-w: close the tab that has the keyboard, whatever it is (agent, side terminal, drawer); in Work
// with nothing focused, the shown agent; never one that another view covers
function closeShown() {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const f = focused()?.terminal;
  if (!["agent", "terminal"].includes(wantedView()) && keysIn(tp) !== "terminals") {
    notify({ title: "Nothing to close here", body: "⌘W closes the agent or terminal you type in. Go to Work first (⇧⌘A).", timeout: 3000 });
    return;
  }
  const p = tp.all.find((x) => x.terminal === f) || tp.all.find((x) => x.terminal === agentFor(tab.id, tp));
  if (p) closePane(p);
}
// a field of the left panels has the keyboard: Overview / Review don't take it
const typing = (on) => setShared("pqmux.typing", on ? Date.now() : null);
// the keyboard back to what is shown (a form or a filter closed)
function giveKeysBack() {
  if (["agent", "terminal"].includes(wantedView())) showView(wantedView()); else setShared("pqmux.keysback", Date.now());
}
// ⌘.: the menu of what has the keyboard, at its lane: the agent or terminal, else the workstream
function openMenuHere() {
  const tab = shownTab(), tp = tab ? tabPanes(tab.id) : NO_PANES, lane = keysIn(tp);
  const w = railWidths(), left = (navHidden() ? 0 : collapsed() ? RAIL : w.nav) + (collapsed() ? RAIL : w.features);
  const vw = globalThis.window?.viewport_size?.()?.width || 1200, zoom = settings().zoom || 1;
  const ws = shared("pqmux.ws");
  if (!lane) { if (ws) openMenu({ menu: "workstream", ws }, 11, { x: left + 8, y: 44 }); return; }
  const f = focused().terminal, p = tp.all.find((x) => x.terminal === f);
  openMenu({ menu: lane === "agents" ? "agent" : "terminal", terminal: f, pane: p?.pane }, 20,
    { x: lane === "terminals" ? Math.round(vw / zoom) - (shared("pqmux.sidew") || 300) + 8 : left + 8, y: 80 });
}
function keyCommand(c) {
  const wo = shared("pqmux.worder");
  const wss = wo && wo.root === shared("pqmux.project") ? wo.list : [];
  const roots = shared("pqmux.porder") || [];
  let m;
  if ((m = /^ws([1-9])$/.exec(c))) { const ws = wss[+m[1] - 1]; if (ws) openWs(ws); return; }
  if ((m = /^tab([1-9])$/.exec(c))) { laneTab(+m[1]); return; }
  if (c === "move-next" || c === "move-prev") { moveTab(c === "move-next" ? 1 : -1); return; }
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
  if ((m = /^view-(overview|agent|terminal|review|changes|files)$/.exec(c))) {
    if (m[1] === "overview" || m[1] === "review") setShared("pqmux.keysback", Date.now()); showView(m[1]); return; }
  if (c === "find") { openFind(focused()?.terminal); return; }
  if (c === "find-next" || c === "find-prev") { findStep(focused()?.terminal, c === "find-next" ? 1 : -1); return; }
  if (c === "new-workstream") {   // the Workstreams panel (or its flyout) opens the form
    if (!shared("pqmux.project")) { openNewProject(); return; }
    post("pqmux.startadd", {});
    if (collapsed()) openFlyout("features");
    return;
  }
  if (c === "menu") { openMenuHere(); return; }
  if (c === "keys") { openKeys(); return; }
  if (c === "back") { goBack(); return; }
  if (c === "close") { closeShown(); return; }
  if (c === "drawer") { toggleDrawer(); return; }
  if (c === "side") { toggleSide(); return; }
  if (c === "view-work") { showView(workView()); return; }
  if (c === "view-toggle") { cycleFocus(); return; }
  if (c === "send-to-agent") {
    const { tab, tp } = shownTabPanes();
    const f = focused()?.terminal;
    const addr = tp.allShells.some((p) => p.terminal === f) ? f : tab ? drawerOpen(tp) || terminalBlock() : null;
    if (addr && tp.allShells.some((p) => p.terminal === addr)) sendTerminalToAgent(addr);
    else notify({ title: "No terminal to send", body: "Focus a terminal of this workstream, then ⌥⌘↩.", level: "warning" });
    return;
  }
  // cmd-t: a new tab in the lane that has the keyboard
  if (c === "new") { const tab = shownTab(); const lane = tab ? laneOf(tabPanes(tab.id)) : "agents"; newPane(lane === "agents" ? "agent" : "terminal"); return; }
}
// a small key hint on a row ("⌘1"), for the first nine
const keyHint = (t, prefix, i) => i < 9 ? div().flex_none().text_size(10.5).text_color(t.dim).child(`${prefix}${i + 1}`) : null;

// a pull request's workstream in the Review view (link.js posts {root, branch} to pqmux.open)
function openReview(req) {
  const wt = req && ((shared("pqmux.prs") || {})[req.root]?.worktrees || {})[req.branch];
  if (!wt || wt.main) return;
  openWsView(wsOf(req.root, wt), "review");
}

// ---------------------------------------------------------------- delete a conversation for good
// Asks first (the shipped confirm dialog runs "pqmultiplexer.delete-confirmed", which the projects
// panel takes from nextCommand). An open agent is closed first, then pqmux-history delete removes
// the transcript, file history, prompt history lines, background-job entry, log, registry entries
// and handoff notes. claude.ai copies (cloud / Remote Control) can't be reached from here.
// an ended conversation, readable, in a dialog with Resume (panel "past")
function openPast(root, h, canResume) {
  let vh = 900, vw = 1400;
  try { const v = globalThis.window?.viewport_size?.(); if (v) { vh = v.height; vw = v.width; } } catch (e) { /* no window */ }
  openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "past", root, h, canResume },
    width: Math.min(1000, Math.max(560, vw - 160)), height: Math.max(420, Math.min(1100, vh - 120)) });
}
function askDelete(req) {
  post("pqmux.delete", req);
  askConfirm({ yes: "Delete", height: 230,
    title: "Delete this conversation for good?",
    detail: `“${(req.title || req.id).slice(0, 80)}”${req.pane ? " will be closed and" : ""} deleted from this Mac: transcript, sub-agents, file history, prompt history, log, handoff notes and its History entry. It can't be resumed afterwards. Copies on claude.ai (cloud or Remote Control) stay; delete those at claude.ai/code.`,
    command: "pqmultiplexer.delete-confirmed",
  });
}
async function deleteConfirmed() {
  const req = take("pqmux.delete", 120000);
  if (!req?.id) return;
  const mp = req.pane && panes().find((x) => x.pane === req.pane);
  if (mp) closePane(mp, true);
  // a closed agent's process needs a moment to let go of the conversation: the CLI waits
  const res = await runJson(HIST(), ["delete", req.id, "--wait", mp ? "15" : "0"], 120000);
  if (!res || res.error) { notify({ title: "Not deleted", body: res?.error || "no answer", level: "error", timeout: 8000 }); return; }
  setShared("pqmux.histrev", Date.now());   // history panels read it again
  notify({ title: "Conversation deleted", body: `${(req.title || req.id).slice(0, 60)} · ${res.removed.length} items removed${res.notes.length > 1 ? " · " + res.notes.slice(0, -1).join("; ") : ""}`, level: "success", timeout: 6000 });
}

// ---------------------------------------------------------------- find in a conversation
// Claude Code draws on the alternate screen, so Herdr's Find only sees the visible rows. Claude has
// its own search over the conversation, which scrolls to each match: its transcript view (ctrl-o),
// then "/", Enter, n / N, and Esc to leave. Cmd+F types the first two; Cmd+G / Alt+Cmd+G go to the
// next / previous match (Enter first while its search field is still open). Other terminals:
// Herdr's Find, where Enter / Shift+Enter move through matches.
const TRANSCRIPT = "Showing detailed transcript";   // Claude's footer in its transcript view
const SEARCH_BAR = "⌕";                              // ... and while its search field is open
// a Claude agent's last screen rows, or null for a terminal Herdr's Find handles (no Claude, or
// a normal screen with scrollback)
async function claudeFooter(addr) {
  const scrolls = panes().find((p) => p.terminal === addr)?.scroll;   // null on the alternate screen
  if (!addr || !sessionsNow()[addr]?.id || scrolls) return null;
  try {
    const r = await exec(HC(), ["read", addr], { timeout: 5000 });
    return r.stdout.trimEnd().split("\n").slice(-3).join("\n");
  } catch (e) {
    return "";
  }
}
// wait until the agent's footer passes test (up to ~1.5 s): keys sent too early land elsewhere
async function waitFooter(addr, test) {
  for (let i = 0; i < 15; i++) {
    if (test((await claudeFooter(addr)) || "")) return true;
    await exec("sleep", ["0.1"]);
  }
  return false;
}
const sendKey = (addr, keys) => run("terminal.send_key", { terminal: addr, keys });
// footer: the agent's footer when the caller has just read it
async function openFind(addr, footer) {
  if (footer === undefined) footer = await claudeFooter(addr);
  if (footer == null) { run("terminal.search", {}); return; }
  if (footer.includes(SEARCH_BAR)) return;   // its search field is already open
  if (!footer.includes(TRANSCRIPT)) { sendKey(addr, "ctrl-o"); if (!(await waitFooter(addr, (f) => f.includes(TRANSCRIPT)))) return; }
  sendKey(addr, "/");
  notify({ title: "Search the conversation", body: "Type, Enter · ⌘G next, ⌥⌘G previous · Esc leaves", timeout: 4000 });
}
// d = 1 next match, -1 previous
async function findStep(addr, d) {
  const footer = await claudeFooter(addr);
  if (footer == null) { run("terminal.search", {}); return; }   // Herdr's bar: Enter / Shift+Enter
  if (footer.includes(SEARCH_BAR)) {   // still typing the query: Enter runs it and shows the first match
    sendKey(addr, "enter");
    if (d > 0) return;
    if (!(await waitFooter(addr, (f) => !f.includes(SEARCH_BAR)))) return;
  } else if (!footer.includes(TRANSCRIPT)) { openFind(addr, footer); return; }   // no search yet: start one
  sendKey(addr, d > 0 ? "n" : "shift-n");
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
    const r = await exec(PY, [HIST(), "--root", cwd, "path"], { timeout: 60000 });
    const dir = r.stdout.trim().replace(/sessions\.json$/, "sessions");
    openIn("Visual Studio Code", `${dir}/${id}.md`);
  } catch (e) {}
}
function openMenu(p, n, at) {
  const items = menuItems(p);
  const h = items.reduce((a, it) => a + (it.sep ? 9 : it.title ? 24 : 30), 12);
  openOverlay({ mod: "pqmultiplexer", kind: "popup", props: p, ...(at ? { at } : {}), width: 270, height: Math.min(620, items.length ? h : 14 + n * 31) });
}

function wsItems(ws) {
  if (!ws) return [];
  if (ws.gone) return [{ title: `${ws.name} · its folder is gone` }, { label: "Close its agents and terminals", icon: "x", danger: true, run: () => closeAllIn(ws) }];
  return [
    { title: `Workstream · ${ws.name}` },
    { label: "Overview", keys: "⇧⌘O", icon: "layers", run: () => openWsView(ws, "overview") },
    { label: "New agent", icon: "plus", run: () => launchIn(ws, "agent") },
    { label: "New detached terminal", icon: "terminal", run: () => newDetached(ws) },
    { label: "Open in VS Code", icon: "file-text", run: () => openIn("Visual Studio Code", ws.path) },
    { label: "Reveal in Finder", icon: "folder", run: () => openIn(null, ws.path) },
    { label: "Copy path", icon: "files", run: () => copyText(ws.path) },
    ...(ws.branch ? [{ label: `Copy branch (${ws.branch})`, icon: "git-branch", run: () => copyText(ws.branch) }] : []),
    ...(ws.main ? [{ sep: true }, { label: "Review uncommitted changes", keys: "⇧⌘R", icon: "git-compare", run: () => openWsView(ws, "review") }] : []),
    ...(!ws.main && ws.branch ? [
      { sep: true },
      { label: "Review changes", keys: "⇧⌘R", icon: "git-compare", run: () => openWsView(ws, "review") },
      { label: "Ask an agent to review", icon: "search", run: () => askReviewer(ws) },
      { label: `Merge into ${ws.base || "main"}`, icon: "git-branch", run: () => askMerge(ws) },
      { label: prOf(ws.root, ws.branch)?.state === "OPEN" ? `Push to #${prOf(ws.root, ws.branch).number}` : "Push + PR", icon: "git-compare", run: () => askPr(ws) },
      { label: "Ask agent for a handoff note", icon: "file-text", run: () => sendToAgent(ws, "/handoff", false) },
    ] : []),
  ];
}
// inside: right-clicked in the terminal itself (its text), not on its tab or tree row
function terminalItems(addr, paneId, inside) {
  const mp = panes().find((p) => p.terminal === addr) || panes().find((p) => p.pane === paneId);
  const ag = agents().find((a) => a.address === addr);
  const info = sessionsNow()[addr];
  const cwd = sessionCwd(info, mp, knownRoots());
  const siblings = mp ? tabPanes(mp.tab).all.length : 0;
  const sel = inside ? selectedPath(addr) : null;   // before the menu closes
  const what = ag ? "agent" : "terminal";
  const tp = mp ? tabPanes(mp.tab) : null;
  const own = (() => {   // a terminal and its agent
    if (!mp || ag) return [];
    const key = tp.keyOf(mp);
    const det = isDetachedKey(key);
    const pinned = !det && isPinned(addr);
    const e = (shared("pqmux.procs") || {})[mp.pane], pws = e?.ws || tabWs(mp.tab);
    return [
      ...(e && e.exit == null ? [{ label: "Stop", keys: "⌃C", icon: "square", run: () => stopProc(mp) }] : []),
      ...(e && e.exit != null && pws ? [{ label: "Run again", icon: "chevron-right", run: () => runScript(pws, e.name, e.cmd) }] : []),
      ...(tp.agents.length ? [{ label: "Send output to the agent", keys: "⌥⌘↩", icon: "file-text", run: () => sendTerminalToAgent(addr) }] : []),
      ...(pinned ? [{ label: "Unpin", icon: "panel-right", run: () => unpinDrawer(mp.tab, key) }]
        : !det ? [{ label: "Pin under its agent", keys: "⌃`", icon: "panel-bottom", run: () => pinDrawer(mp.tab, addr) }] : []),
      ...tp.agents.filter((p) => p.pane !== key).map((p) => ({ label: `Move to ${agentTitle(sessionsNow()[p.terminal], p)}`, icon: "chevron-right", run: () => moveTerm(mp, p) })),
      ...(!det ? [{ label: "Move to Detached (no agent)", icon: "pin-off", run: () => moveTerm(mp, null) }] : []),
    ];
  })();
  const lane = mp && mp.tab === shownTab()?.id ? laneList(tp, ag ? "agents" : "terminals").map((p) => p.terminal) : [];
  const at = lane.indexOf(addr);
  // of another workstream than the shown one: say which
  const fl = shared("pqmux.featlist"), fw = mp && mp.tab !== shownTab()?.id && fl ? featureOf(paneCwd(mp), fl.list) : null;
  const where = fw ? ` · ${fw.name}` : "";
  // groups, a line between them
  const groups = [
    inside ? [
      { label: "Copy", icon: "files", run: () => run("terminal.copy", {}) },
      { label: "Paste", icon: "file-text", run: () => run("terminal.paste", {}) },
      { label: "Select all", icon: "square", run: () => run("terminal.select_all", { terminal: addr }) },
      { label: "Find…", icon: "search", run: () => openFind(addr) },
    ] : [],
    own,
    [
      ...(mp ? [{ label: "Rename", icon: "square-pen", run: () => run("pane.rename", { pane: mp.pane }) }] : []),
      ...(at > 0 ? [{ label: "Move left", keys: "⌥⇧⌘←", icon: "chevron-left", run: () => moveTab(-1, addr) }] : []),
      ...(at >= 0 && at < lane.length - 1 ? [{ label: "Move right", keys: "⌥⇧⌘→", icon: "chevron-right", run: () => moveTab(1, addr) }] : []),
    ],
    [
      ...(cwd ? [{ label: "Copy folder path", icon: "folder", run: () => copyText(cwd) }] : []),
      ...(ag && info?.id ? [
        { label: "Copy session id", icon: "clock", run: () => copyText(info.id) },
        { label: "Open log", icon: "file-text", run: () => openLog(cwd || home(), info.id) },
        ...(mp && tp.agents.some((p) => p.pane === mp.pane) ? [{ label: "Restart with sandbox access…", icon: "panel-right", run: () => askGrant(addr, mp.pane, sel) }] : []),
      ] : []),
      ...(inside ? [{ label: "Send right-clicks to the program", icon: "monitor", run: () => run("terminal.right_click", { terminal: addr, to: "program" }) }] : []),
    ],
    [
      ...(mp ? [{ label: siblings > 1 ? `Close this ${what}` : `Close this ${what} (and its tab)`, keys: "⌘W", icon: "x", danger: true, run: () => closePane(mp) }] : []),
      ...(mp && ag && info?.id ? [{ label: "Close and delete conversation…", icon: "x", danger: true,
        run: () => askDelete({ id: info.id, title: info.title || mp.title, pane: mp.pane }) }] : []),
    ],
  ].filter((g) => g.length);
  return [
    { title: ag ? `Agent · ${info?.title || mp?.title || addr}` : `Terminal · ${mp ? namesFor(tp, shared("pqmux.procs") || {})[mp.pane] || base(mp.cwd) : addr}${where}` },
    ...groups.flatMap((g, i) => (i ? [{ sep: true }, ...g] : g)),
  ];
}
// ---------------------------------------------------------------- one-time sandbox access
// A sandbox can't be widened while it runs: the agent restarts in its place, same conversation, with the
// path added for that run only (sclaude --allow-read / --allow-write). Nothing is saved: resumed later, it
// has the usual sandbox again. The dialog itself starts it, not a command: an agent can run commands.
const askGrant = (addr, pane, sel) => openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "grant", addr, pane, sel }, width: 560, height: 420 });
// the path selected in a terminal (one that wraps too), else null
function selectedPath(addr) {
  const sel = terminals().find((x) => x.address === addr)?.selection;
  if (!sel) return null;
  const [a, b] = [sel.start, sel.end].sort((x, y) => x.row - y.row || x.col - y.col);
  const rows = b.row - a.row < 8 ? terminalRows(addr, a.row, b.row - a.row + 1)?.rows || [] : [];
  // columns, not cells: a wide character is one cell over two columns
  const text = rows.map((r, i) => {
    let col = 0, out = "";
    for (const c of r.cells) { if ((i || col >= a.col) && (i < rows.length - 1 || col <= b.col)) out += c.text || " "; col += c.wide ? 2 : 1; }
    return out.trim();
  }).join("").replace(/^['"`]|['"`.,:]+$/g, "");
  return /^(~\/|\/)[^\n]*$/.test(text) ? text : null;
}
// waits until the old Claude let go of the conversation: two of them would both write to it
const AFTER = 'p=$1; shift; i=0; while kill -0 "$p" 2>/dev/null; do i=$((i+1)); [ $i -gt 150 ] && { echo "The old agent is still running. Resume it from Ended sessions."; exec "${SHELL:-/bin/zsh}"; }; sleep 0.1; done; exec "$@"';
function restartWith(p, id, info, flags) {
  setShared("pqmux.closed", [...(shared("pqmux.closed") || []).slice(-30), p.terminal]);   // on purpose: no "ended" notice
  splitIn(p.tab, "agent", ["/bin/sh", "-c", AFTER, "sh", String(info.pid), ...claudeArgv(), ...flags, "--resume", id],
    { folder: info.cwd, session: id, replaces: [p.pane], heir: true });
}

// everything running in a project ends: say what, and ask
function spacePanes(space) { return allPanes().filter((p) => p.terminal && space.tabs.some((x) => x.id === p.tab)); }
function askCloseSpace(root, space) {
  const ps = spacePanes(space), ag = liveSessions().filter((x) => ps.some((p) => p.pane === x.a.pane));
  const busy = ag.filter((x) => x.status === "working").length, n = ps.length - ag.length;
  const many = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;
  post("pqmux.closespace", { id: space.id });
  askConfirm({ yes: "Close project", title: `Close ${base(root)}?`, command: "pqmultiplexer.closespace-confirmed",
    detail: `${[ag.length ? many(ag.length, "agent") + (busy ? ` (${busy} working)` : "") : "", n ? many(n, "terminal") : ""].filter(Boolean).join(" and ") || "Its tabs"} will end. The files stay, and conversations can be resumed from Ended sessions.` });
}
function projectItems(root) {
  const space = spaceFor(root);
  const main = { root, name: "main", path: root, branch: null, main: true };
  return [
    { title: `Project · ${base(root)}` },
    { label: "Show", icon: "layers", run: () => selectProject(root) },
    { label: "New agent in main", icon: "plus", run: () => { setShared("pqmux.project", root); setShared("pqmux.ws", main); launchIn(main, "agent"); } },
    { label: "New terminal in main", icon: "terminal", run: () => { setShared("pqmux.project", root); setShared("pqmux.ws", main); launchIn(main, "terminal"); } },
    { label: "Overview of main", icon: "file-text", run: () => openWsView(main, "overview") },
    { label: "Open in VS Code", icon: "file-text", run: () => openIn("Visual Studio Code", root) },
    { label: "Reveal in Finder", icon: "folder", run: () => openIn(null, root) },
    { label: "Copy path", icon: "files", run: () => copyText(root) },
    ...(space ? [{ sep: true }, { label: "Close project…", icon: "x", danger: true, run: () => askCloseSpace(root, space) }] : []),
  ];
}
function menuItems(p) {
  if (p?.tab === "pane") return terminalItems(p.target?.terminal, p.target?.pane, true);
  if (p?.menu === "project") return projectItems(p.root);
  if (p?.menu === "workstream") {
    const items = wsItems(p.ws);
    if (!p.ws.main && p.ws.stage === "merged") items.push({ sep: true }, { label: "Finish: remove worktree, delete branch", icon: "archive", danger: true, run: () => askRemove(p.ws, true) });
    if (!p.ws.main && !p.ws.gone) items.push({ sep: true }, { label: "Remove worktree (branch kept)", icon: "archive", danger: true, run: () => askRemove(p.ws, false) });
    return items;
  }
  if (p?.menu === "agent" || p?.menu === "terminal") return terminalItems(p.terminal, p.pane);
  return [];
}

// a project with agents, a space or terminals running something (r.busy: busyTerminals)
const isOpenProject = (r) => Boolean(r.ss.length || r.space || r.busy.length);
// up to two letters for a folded row: checkout-redesign -> CR, pqmultiplexer -> PQ
// a project's tile: its icon on a mid grey (black and white ones both show), else two letters on a hue of its name
const HUES = ["#38486b", "#4a3f70", "#2c5562", "#613f5e", "#4b4f5e", "#5b4a3f"];
function projTile(t, name, icon, size) {
  const h = [...String(name || "")].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return icon ? div().size(size).flex_none().rounded(Math.round(size / 5)).overflow_hidden().bg("#8a8a93").child(image(icon).size(size))
    : h_flex().size(size).flex_none().rounded(Math.round(size / 5)).items_center().justify_center().bg(HUES[h % HUES.length]).text_size(Math.max(9.5, size * 0.46)).font_semibold().text_color("#e6e6ea").child(initials(name));
}
function initials(name) {
  const w = String(name || "?").split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (w.length > 1 && /^\d{1,3}$/.test(w[1])) return w[1];   // task-10, task-11
  return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || "?").slice(0, 2)).toUpperCase();
}
// a rail item's badge, the shapes of mark(): "!" asks for an answer, an orange dot is a cache or CI,
// a spinner works, a green dot finished, ▶ only a program runs. null: nothing to say
// needs: its rows of "Needs you"; failed: a script of it failed and nobody looked yet
function railKind(needs, status, busy, failed) {
  if (needs.some((q) => q.x && q.rank <= 1) || status === "blocked") return "ask";
  if (failed || needs.some((q) => q.git || q.q?.key.endsWith("ci") || q.q?.key.endsWith("@main"))) return "fail";
  if (needs.some((q) => q.rank > 2)) return "warn";
  if (status === "working" || status === "shell" || status === "done") return status;
  return busy ? "run" : null;
}
const failedIn = (test) => Object.values(shared("pqmux.procs") || {}).some((e) => e.ws && test(e.ws) && unseenFail(e));
const railBadge = (t, kind) => (el) => el.when(Boolean(kind), (e) => e.child(h_flex().absolute().right(1).bottom(1).size(15).rounded(8).items_center().justify_center()
  .bg(kind === "ask" ? t.blocked : "#1c1c1f")
  .child(kind === "ask" ? div().text_size(11).font_semibold().text_color("#1c1c1f").child("!")
    : kind === "run" ? div().text_size(9).text_color(t.done).child("▶") : mark(t, kind))));

// ---------------------------------------------------------------- the view
// props.panel -> what draws it (anything else: Projects)
const RENDER = {
  brand: (v, t) => v.renderBrand(t),
  spacer: (v, t) => v.renderSpacer(t),
  projects: (v, t) => v.renderProjects(t),
  features: (v, t, cx) => v.renderFeatures(t, cx),
  sessions: (v, t) => v.renderSessions(t, "bar"),
  sidetabs: (v, t) => v.renderSessions(t, "terminals"),
  agenttabs: (v, t) => v.renderSessions(t, "agents"),
  drawerbar: (v, t) => v.renderDrawerBar(t),
  agentfoot: (v, t) => v.renderAgentFoot(t),
  "empty-side": (v, t) => v.renderEmptySide(t),
  "empty-agent": (v, t) => v.renderEmpty(t, "agent"),
  "empty-terminal": (v, t) => v.renderEmpty(t, "terminal"),
  "empty-project": (v, t) => v.renderEmptyProject(t),
  waiting: (v, t) => v.renderWaiting(t),
  overview: (v, t) => v.renderOverview(t),
  review: (v, t, cx) => v.renderReview(t, cx),
  menu: (v, t) => v.renderMenu(t),
  newproject: (v, t) => v.renderNewProject(t),
  past: (v, t) => v.renderPast(t),
  grant: (v, t) => v.renderGrant(t),
  confirm: (v, t) => v.renderConfirm(t),
  keys: (v, t) => v.renderKeys(t),
};
export default class PqMultiplexer extends View {
  init(_props, cx) {
    this.panel = props()?.overlay && !props()?.panel ? "menu" : props()?.panel || "projects";
    if (this.panel === "menu") { this.at = -1; this.handle = cx.focus_handle(); this.handle.focus(); return; }
    if (this.panel === "confirm" || this.panel === "keys") { this.handle = cx.focus_handle(); this.handle.focus(); return; }
    if (this.panel === "newproject") return this.initNewProject(cx);
    if (this.panel === "waiting") return this.initWaiting(cx);
    if (this.panel === "past") return this.initPast(cx);
    if (this.panel === "grant") return this.initGrant(cx);
    if (this.panel === "overview" || this.panel === "review") {
      this.handle = cx.focus_handle();
      this.kScroll = ScrollHandle.new();   // the diff / the Overview's page
      this.cur = {};   // workstream path -> the row the arrow keys are on
      if (!checking()) cx.timer.every(150, () => this.takeKeys());
    }
    if (["projects", "features", "sessions", "agenttabs", "sidetabs"].includes(this.panel)) this.listScroll = ScrollHandle.new();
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
    this.rail = Boolean(props()?.rail);   // the rail repeated inside its flyout
    if (this.flyout) this.initFlyout(cx);
    if (this.rail && this.panel === "projects") { this.filter = ""; this.projects = shared("pqmux.projlist") || []; return; }
    if (this.panel === "projects") {
      this.filter = "";
      this.moreOpen = false;
      this.filterInput = InputState.new({ value: "", placeholder: "Filter projects" });
      this.filterInput.on("change", (_e, cx) => { this.filter = this.filterInput.value().trim().toLowerCase(); cx.notify(); });
      this.filterInput.on("focus", () => typing(true)); this.filterInput.on("blur", () => typing(false));
      this.filterInput.on("submit", (_e, cx) => { const r = this.filter && this.firstMatch; if (r) { this.endFilter(cx); this.picked(); selectProject(r); } });
      if (this.flyout) this.projects = shared("pqmux.projlist") || [];
      this.refreshProjects(cx);
    }
    if (this.panel === "projects" && !this.flyout) {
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
          if (c === "close-confirmed") { const r = take("pqmux.close", 120000); const p = r && panes().find((x) => x.pane === r.pane); if (p) closePane(p, true); continue; }
          if (c === "closespace-confirmed") {
            const r = take("pqmux.closespace", 120000), sp = r && spaces().find((x) => x.id === r.id);
            if (sp) { setShared("pqmux.closed", [...(shared("pqmux.closed") || []).slice(-30), ...spacePanes(sp).map((p) => p.terminal)]); run("space.close", { id: sp.id }); }
            continue;
          }
          if (c === "remove-confirmed") { const r = take("pqmux.remove", 120000); if (r) removeWs(r.ws, r.del); continue; }
          const m = /^(show-proc|resume)-(.+)$/.exec(c);
          if (m?.[1] === "show-proc") { const p = allPanes().find((x) => x.pane === m[2]), e = (shared("pqmux.procs") || {})[m[2]]; if (p && e?.ws) showPane(e.ws, p); continue; }
          if (m) { const h = (shared("pqmux.ended") || []).find((x) => x.id === m[2]); if (h) { setShared("pqmux.project", h.root); this.resumeSession(h.root, h); } continue; }
          if (c === "next") nextNeed();
          else keyCommand(c);
        }
      });
    }
    if (this.panel === "review") {
      this.rv = {};            // path -> {data, at}
      this.diffs = {};         // path -> {file -> diff text}
      // path -> [{file, line, code, text, key, old (a removed line)}], kept over a reload
      this.comments = JSON.parse(JSON.stringify(shared("pqmux.comments") || {}));
      cx.timer.every(250, (cx) => {
        const ws = shared("pqmux.ws");
        if (!ws || ws.gone || activeView() !== "review" || window()?.visible === false) return;
        const wf = take("pqmux.rvfile", 10000);   // a file picked elsewhere
        if (wf) { (this.sel = this.sel || {})[wf.path] = wf.file; this.cur[wf.path] = null; if (this.rv[wf.path]?.data) cx.spawn(async (cx) => { await this.loadDiff(ws, wf.file); cx.notify(); }); }
        const rev = shared("pqmux.rvrev");   // a merge or push ended
        if (rev !== this.rvrev) { this.rvrev = rev; if (this.rv[ws.path]) this.rv[ws.path].at = 0; }
        const r = this.rv[ws.path];
        if (this.loadingReview !== ws.path && (!r || Date.now() - r.at > 12000)) this.loadReview(ws, cx);
      });
    }
    if (["agentfoot", "drawerbar"].includes(this.panel)) cx.timer.every(5000, (cx) => { if (window()?.visible !== false) cx.notify(); });
    if (this.panel === "features" && !this.flyout) {   // the flyout reads the docked panel's pqmux.featlist
      cx.timer.every(8000, (cx) => { if (window()?.visible !== false) this.loadFeatures(this.root(), cx, true); });
    }
    // react to a new project / workstream within 0.1 s (cheap checks; loads only on change)
    if (["features", "sessions", "overview"].includes(this.panel)) {
      cx.timer.every(100, (cx) => {
        if (this.panel === "features" && Boolean(this.flyout) === collapsed() && !this.rail && shared("pqmux.startadd")) {
          if (take("pqmux.startadd", 3000)) { if (this.adding) (this.addIn === "task" ? this.taskInput : this.input).focus(); else this.startAdding(cx); }
        }
        if (this.panel === "features") {
          const root = this.root();
          if (root !== this.seenRoot) {
            this.seenRoot = root;
            // back in a project already loaded: other panels read its list, not the last project's
            if (this.features[root] && shared("pqmux.featlist")?.root !== root) setShared("pqmux.featlist", { root, list: this.features[root] });
            // another project: the form goes; what was typed is there again at the next ⌘N in its project
            if (this.adding && !this.busy && this.addRoot !== root) { this.adding = false; this.inAdd = 0; typing(false); }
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
    if (this.panel === "sessions") {
      cx.timer.every(500, (cx) => this.pollChanges(cx));
      // processes in the shown workstream: exit codes and listening ports
      cx.timer.every(3000, (cx) => {
        const { tp } = shownTabPanes();
        const procs = shared("pqmux.procs") || {};
        if (!tp.allShells.some((p) => procs[p.pane]) && !allPanes().some((p) => procs[p.pane] && procs[p.pane].exit == null)) return;
        // exit codes even while the window is covered (a file read each); ports only when it shows
        cx.spawn(async (cx) => { await pollProcs(tp, window()?.visible !== false); cx.notify(); });
      });
    }
    if (["projects", "features", "sessions", "overview", "agenttabs", "sidetabs", "spacer"].includes(this.panel)) {
      // the clock: every second while a cache is about to expire, else on the 10 s mark (so every
      // panel shows the same minute)
      cx.timer.every(1000, (cx) => {
        const now = Date.now() / 1000;
        const rev = shared("pqmux.histrev");   // a conversation or a worktree was removed: read them again
        if (rev !== this.histrev) { if (this.histrev !== undefined) { this.historyAt = {}; this.loadFeatures(this.root(), cx, true); } this.histrev = rev; }
        if (this.panel === "projects" && !this.flyout) {   // the flyout may have read a newer list
          const pl = shared("pqmux.projlist");
          if (pl && pl.length !== this.projects.length) { this.projects = pl; cx.notify(); }
        }
        // retries a load that failed; the 0.1 s timer syncs the workstream and the view
        if (this.panel === "features") {
          const root = this.root();
          if (root && !this.features[root]) this.loadFeatures(root, cx);
          if (root && Date.now() - (this.historyAt[root] || 0) > 30000) this.loadHistory(root, cx);
        }
        if (this.panel === "overview") {
          const ws = shared("pqmux.ws");
          const shown = activeView() === "overview" && window()?.visible !== false;
          if (ws && shown && Date.now() - (this.ovAt[ws.path] || 0) > 15000) this.loadOverview(ws, cx);
          if (ws && Date.now() - (this.historyAt[ws.root] || 0) > 30000) this.loadHistory(ws.root, cx);
        }
        const urgent = Object.values(sessionsNow()).some((s) => s.last_api && s.last_api + s.ttl - now < 600 && s.last_api + s.ttl > now);
        const q = urgent ? now : Math.floor(now / 10) * 10;
        if (urgent || q !== this.now) { this.now = q; cx.notify(); }
      });
    }
  }

  // when each agent's turn began and ended, as seen from here ("took 8 min")
  trackRuns() {
    const old = shared("pqmux.runs") || {}, runs = {};
    for (const x of liveSessions()) {
      const k = x.a.address, r = old[k];
      if (x.status === "working") runs[k] = r && !r.end ? r : { start: x.a.since || Date.now() };
      else if (r) runs[k] = r.end || !["idle", "done", "shell"].includes(x.status) ? r : { ...r, end: Date.now() };
    }
    if (JSON.stringify(runs) !== JSON.stringify(old)) setShared("pqmux.runs", runs);
  }
  // Dock badge = agents blocked or asking; a toast when an idle agent's big cache is about to expire
  watchAttention() {
    const now = Date.now() / 1000;
    const q = attention(now);
    const n = q.filter((a) => a.rank <= 1).length;
    this.trackRuns();
    if (n !== this.badge) { this.badge = n; setBadge(n ? String(n) : null); }
    const rs = knownRoots();
    // a key leaves the warning window for good (its cache expires or gets refreshed): keep only current ones
    const nudged = {};
    for (const a of q) {
      if (a.rank !== 3 || !a.x.s?.last_api || (a.x.s.ctx || 0) < 20000) continue;
      const key = `${a.x.a.address}:${a.x.s.last_api}`;
      nudged[key] = true;
      if (this.nudged[key]) continue;
      if (!collapsed() && !navHidden()) continue;   // "Needs you" says it already
      const rem = a.x.s.last_api + a.x.s.ttl - now;
      notify({
        title: `${base(projectOf(a.x.cwd, rs) || a.x.cwd)}: cache expires in ${dur(rem)}`,
        body: `${agentTitle(a.x.s, a.x.a)} · ${Math.round(a.x.s.ctx / 1000)}k tokens`,
        // short: it covers the lane's buttons, and Needs you keeps showing it
        level: "warning", timeout: 6000,
        action: { name: "agent.focus", args: { terminal: a.x.a.address } },
      });
    }
    this.nudged = nudged;
    this.watchEnded(rs);
  }
  // an agent that quit without being closed here: say so, offer Resume, and keep the keyboard on an
  // agent. Gone for 3 s first (Herdr re-reads its list), and never when all go at once (a restart).
  watchEnded(rs) {
    this.seen = this.seen || new Map();
    const live = new Map(liveSessions().map((x) => [x.a.address, x]));
    for (const [addr, x] of live) this.seen.set(addr, { id: x.s?.id, title: agentTitle(x.s, x.a), cwd: x.cwd, root: projectOf(x.cwd, rs), tab: x.a.tab, gone: 0 });
    if (!live.size && this.seen.size > 1) return;
    const tab0 = shownTab(), tp0 = tab0 ? tabPanes(tab0.id) : NO_PANES, ft = focused()?.terminal, sh = tp0.allShells.find((p) => p.terminal === ft);
    if (sh && this.kbd?.term === ft && isDetachedKey(tp0.keyOf(sh)) && !tp0.agents.some((p) => p.pane === this.kbd.owner)) { this.kbd = null; showShell(tab0.id, ft); }
    else this.kbd = sh && !isDetachedKey(tp0.keyOf(sh)) ? { term: ft, owner: tp0.keyOf(sh) } : null;
    for (const [addr, x] of this.seen) {
      if (live.has(addr) || ++x.gone < 3) continue;
      this.seen.delete(addr);
      if ((shared("pqmux.closed") || []).includes(addr)) continue;
      const tab = shownTab(), tp = tab ? tabPanes(tab.id) : NO_PANES;
      if (tab && focused()?.terminal === addr && tp.agents.length) pickAgent(tab.id, agentFor(tab.id, tp) || tp.agents[0].terminal);
      if (!x.id || !x.root) continue;
      setShared("pqmux.ended", [...(shared("pqmux.ended") || []).filter((h) => h.id !== x.id).slice(-9), { id: x.id, title: x.title, root: x.root, cwds: [x.cwd], transcript_exists: true }]);
      notify({ title: `“${x.title.slice(0, 60)}” ended`, body: "Click to resume it. It is under Ended sessions too.", timeout: 8000, action: { name: `pqmultiplexer.resume-${x.id}` } });
    }
  }

  // read again on another workstream, when an agent in it starts or stops, after a merge, and every 12 s
  pollChanges(cx) {
    const ws = shared("pqmux.ws");
    if (!ws || ws.gone || this.chBusy || window()?.visible === false) return;
    const key = `${ws.path}|${shared("pqmux.rvrev") || 0}|${liveSessions().filter((x) => within(x.cwd, ws.path)).map((x) => x.status === "working").join()}`;
    if (key === this.chKey && Date.now() - this.chAt < 12000) return;
    this.chKey = key; this.chAt = Date.now(); this.chBusy = true;
    cx.spawn(async () => {
      const d = await call("review", ws.path, baseOf(ws));
      this.chBusy = false;
      if (!d) return;
      shareChanges(ws, d);
    });
  }
  loadReview(ws, cx) {
    this.rv[ws.path] = { ...(this.rv[ws.path] || {}), at: Date.now() };
    cx.spawn(async (cx) => {
      const d = await call("review", ws.path, baseOf(ws));
      if (!d) return;
      shareChanges(ws, d);
      const changed = JSON.stringify(this.rv[ws.path]?.data) !== JSON.stringify(d);
      this.rv[ws.path] = { data: d, at: Date.now() };
      // the changes moved: this workstream's cached diffs are stale
      if (changed) this.diffs[ws.path] = {};
      this.sel = this.sel || {};
      if (d.files?.length && !d.files.some((f) => f.file === this.sel[ws.path])) this.sel[ws.path] = d.files[0].file;   // open the first file
      const sel = this.sel[ws.path];
      if (sel && !this.diffs[ws.path]?.[sel]) await this.loadDiff(ws, sel);
      if (changed) cx.notify();
    });
  }

  async loadDiff(ws, file) {
    const d = await call("review-diff", ws.path, baseOf(ws), file);
    if (d) (this.diffs[ws.path] = this.diffs[ws.path] || {})[file] = d.diff + (d.cut ? "\n(diff cut at 300 KB)" : "");
  }

  refreshProjects(cx) {
    cx.spawn(async (cx) => {
      const list = await call("projects");
      if (Array.isArray(list)) {
        this.projects = list;
        if (JSON.stringify(list) !== JSON.stringify(shared("pqmux.projlist"))) setShared("pqmux.projlist", list);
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
      // typing in it (a new workstream, the project filter): it stays until that is done or Esc
      if (this.adding || this.busy || this.filter || this.histInput?.value()) { out = 0; return; }
      let m = null;
      try { m = globalThis.window?.mouse_position?.(); } catch (e) { m = null; }
      if (!m) return;
      const inside = m.x >= x0 && m.x <= x0 + width + 6;
      out = inside ? 0 : out + 1;
      if (out >= 3) { out = -1000; closeOverlay(props().overlay); }
    });
  }
  // something was picked in the flyout: it closes, so it doesn't cover what was picked, and the rail
  // under the pointer doesn't open it again until the pointer has left (see railHover)
  picked() {
    this.railIn = false; this.railOff = true;
    if (!this.flyout) return;
    setShared("pqmux.railoff", Date.now());
    closeOverlay(props().overlay);
  }
  // Overview and Review take the keyboard when they come up, so typing never reaches an agent or a
  // terminal they cover. Once per view, workstream and covered terminal: a text field keeps it.
  // the arrow keys on a list of rows: moves this.cur and scrolls to it. rows: [{at (child index of
  // the scroll area)}]
  stepRow(path, rows, d) {
    if (!rows.length) return;
    const c = this.cur[path], n = c == null ? (d > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, c + d));
    this.cur[path] = n;
    this.kScroll.scroll_to_item(rows[n].at);
  }
  panelKey(e, cx) {
    const ws = shared("pqmux.ws"), k = this.keys_, m = e.modifiers || {};
    if (!ws || !k || k.path !== ws.path) return;
    const send = e.key === "enter" && m.platform && this.panel === "review";
    if ((this.commenting && !send) || ((m.platform || m.control || m.alt) && !send)) return;
    const step = { down: 1, j: 1, up: -1, k: -1, pagedown: 20, pageup: -20 }[e.key];
    if (send) { if (!k.nCom) return; k.send(null, cx); }
    else if (k.asking && e.key === "enter") k.primary();
    else if (k.asking && e.key === "escape") setShared("pqmux.mergeask", null);
    else if (step) this.stepRow(ws.path, k.rows, step);
    else if (e.key === "escape") showView(workView());
    else if (e.key === "enter" || (e.key === "c" && this.panel === "review")) { const r = k.rows[this.cur[ws.path]]; if (!r) return; r.run(cx); }
    else if (this.panel === "review" && (e.key === "left" || e.key === "right")) {
      if (!k.files.length) return;
      const i = k.files.indexOf(k.sel);
      k.pick(k.files[Math.max(0, Math.min(k.files.length - 1, i < 0 ? 0 : i + (e.key === "right" ? 1 : -1)))])(null, cx);
    } else if (this.panel === "review" && k.canMerge && e.key === "m") post("pqmux.mergeask", { path: ws.path, what: "merge" });   // always asks: one stray letter never merges
    else if (this.panel === "review" && k.canPush && e.key === "p") post("pqmux.mergeask", { path: ws.path, what: "pr" });
    else return;
    cx.stop_propagation();
    cx.notify();
  }
  takeKeys() {
    const tab = shownTab(), f = focused()?.terminal || null;
    if (activeView() !== this.panel || wantedView() !== this.panel) { this.keysFor = null; return; }
    const tp = tab ? tabPanes(tab.id) : NO_PANES;
    const rev = shared("pqmux.keysback") || 0;   // asked for: its key pressed, a form closed
    if (f && rev === (this.keysRev || 0) && sideOpen() && f === terminalBlock() && tp.shells.some((p) => p.terminal === f)) return;   // seen beside the view
    const k = `${shared("pqmux.ws")?.path}|${f}|${rev}`;
    if (this.keysFor === k) return;
    this.keysFor = k;
    const asked_ = rev !== (this.keysRev || 0);
    this.keysRev = rev;
    // the terminal behind changed (its agent ended): a field someone types in keeps the keyboard
    if (this.commenting) { this.cinput.focus(); return; }
    if (!asked_ && shared("pqmux.typing")) return;
    this.handle.focus();
  }
  // a rail: hovering it a moment opens the flyout
  // the row under the mouse (this.hov), for buttons that show only there
  hoverRow(id) {
    return (h, cx) => { const v = h ? id : this.hov === id ? null : this.hov; if (v !== this.hov) { this.hov = v; cx.notify(); } };
  }
  railHover(h, cx) {
    if (this.rail) return;   // its flyout is open already
    this.railIn = h;
    if (!h) { this.railOff = false; return; }
    if (Date.now() - (shared("pqmux.railoff") || 0) < 500) this.railOff = true;   // the flyout just closed over it
    if (this.railOff) { this.railIn = false; return; }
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
    const rs = knownRoots();
    const rev = shared("pqmux.rvrev");
    if (rev !== this.prsRev) { this.prsRev = rev; delete this.prsAt[this.root()]; }   // just pushed
    const want = new Set([this.root(), ...liveSessions().map((x) => projectOf(x.cwd, rs))].filter(Boolean));
    const due = [...want].filter((r) => Date.now() - (this.prsAt[r] || 0) > 90000);
    if (!due.length) return;
    this.prsLoading = true;
    for (const r of due) this.prsAt[r] = Date.now();
    cx.spawn(async (cx) => {
      await Promise.all(due.map(async (r) => { const d = await call("prs", r); if (d) this.prs[r] = d.failed && this.prs[r] ? { ...this.prs[r], failed: d.failed } : { ...d, at: d.failed ? null : Date.now() }; }));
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
      const list = await listFeatures(root);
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
    if (this.flyout) return;   // short-lived: every tab looks newly shown to it
    if (root !== this.root()) return;   // features that arrived after the person went on to another project
    const feats = root && this.features[root];
    if (!feats || !feats.length) return;
    const ws = shared("pqmux.ws");
    const tab = shownTab();
    let f = null;
    const lost = lostTab(this.tabWas, tab);
    this.tabWas = tab?.id;
    if (lost) this.wsTab = tab.id;
    if (tab && tabProject(tab.id, knownRoots([root])) === root && (tab.id !== this.wsTab || ws?.root !== root)) {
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
      const list = await callHist("--root", root, "--json", "list");
      if (Array.isArray(list)) { this.history[root] = list; cx.notify(); }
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
    // where it started (cwds are in first-seen order), as its worktree's root: never a folder it only
    // went to later. --resume finds the conversation from any folder of the repo.
    const started = (h.cwds || []).find((c) => projectOf(c, [root]) === root);
    if (!started || !h.transcript_exists) return;
    const folder = wsRoot(started, root);
    if (folder === root && !within(started, root)) notify({ title: "Resumed in main", body: `Its worktree ${base(started)} is gone.`, timeout: 5000 });
    // into the workstream's tab, like "+ agent" (a tab per resume splits one workstream over tabs)
    const fl = shared("pqmux.featlist");   // the Overview panel loads no features of its own
    const f = featureOf(folder, this.features[root] || (fl?.root === root ? fl.list : []));
    const ws = f ? wsOf(root, f) : null;
    const [space, tab] = ws ? wsTab(ws) : [spaceFor(root), null];
    const argv = [...claudeArgv(), "--resume", h.id];
    setShared("pqmux.view", "agent");
    if (tab && tabPanes(tab.id).all.length) {
      toTab(space, tab, "agent");
      splitIn(tab.id, "agent", argv, { folder, session: h.id });
    } else startTab("agent", { root, space, name: ws?.name || (h.title || "resumed").slice(0, 24).trim(), folder, argv, session: h.id });
  }

  roots() {
    const known = knownRoots();
    return this.projects.length ? this.projects.map((p) => p.root) : known;
  }

  // selected project: what the person picked, else the shown space's project
  root() {
    const picked = shared("pqmux.project");
    if (picked) return picked;
    const active = spaces().find((s) => s.active);
    return active ? projectOf(active.folder, knownRoots()) : null;
  }

  // ---------------------------------------------------------------- actions
  addSession(root, f) {
    const ws = wsOf(root, f);
    setShared("pqmux.ws", ws);
    launchIn(ws, "agent");
  }

  // new workstream: a name, then the task (the agent's first message; may stay empty)
  startAdding(cx) {
    this.adding = true; this.addErr = null; this.addIn = "name";
    this.addRoot = this.root();   // stays this project's, whatever is selected meanwhile
    // what was typed before the form went away (a click outside the flyout), for this project
    const d = shared("pqmux.adddraft");
    const draft = d && d.root === this.root() && Date.now() - d.at < 1800000 ? d : {};
    this.input = InputState.new({ value: draft.name || "", placeholder: "fix-login" });
    this.taskInput = InputState.new({ value: draft.task || "", placeholder: "Optional" });
    for (const st of [this.input, this.taskInput]) st.on("change", (_e, cx) => {
      setShared("pqmux.adddraft", { root: this.root(), name: this.input.value(), task: this.taskInput.value(), at: Date.now() });
      this.addErr = null;
      cx.notify();
    });
    this.input.on("submit", () => this.taskInput.focus());
    this.taskInput.on("submit", (_e, cx) => this.createFeature(cx));
    // clicking elsewhere with nothing typed closes the form (moving between its two fields doesn't)
    this.inAdd = 0;
    for (const st of [this.input, this.taskInput]) {
      st.on("focus", (_e, cx) => { this.inAdd++; typing(true); this.addIn = st === this.input ? "name" : "task"; cx.notify(); });
      st.on("blur", (_e, cx) => {
        this.inAdd = Math.max(0, this.inAdd - 1);
        if (!this.inAdd) typing(false);
        cx.timer.after(200, (cx) => {
          if (this.adding && !this.inAdd && !this.busy && !this.input.value().trim() && !this.taskInput.value().trim()) this.cancelAdding(cx);
        });
      });
    }
    this.input.focus();
    cx.notify();
  }
  escAdding(cx) { this.cancelAdding(cx); this.picked(); giveKeysBack(); }
  cancelAdding(cx) {
    typing(false);
    setShared("pqmux.adddraft", null);
    this.adding = false;
    this.inAdd = 0;
    cx.notify();
  }

  createFeature(cx) {
    const name = wsSlug(this.input?.value());
    const task = (this.taskInput?.value() || "").trim();
    const root = this.addRoot;
    if (this.busy || !root) return;
    if (!name) { this.input?.focus(); return; }
    if ((this.features[root] || []).some((x) => x.name === name)) { this.addErr = `${name} already exists`; this.input.focus(); cx.notify(); return; }
    this.busy = true; this.addErr = null; cx.notify();
    cx.spawn(async (cx) => {
      const f = await call("new-feature", root, name, task);
      this.busy = false;
      if (!f || f.error) {
        const e = f?.error || "pqmultiplexer.py did not answer";   // the form stays, with the reason
        this.addErr = /already exists/.test(e) ? `A folder ${name} already exists beside the project` : e;
      } else {
        this.adding = false;
        typing(false);
        setShared("pqmux.adddraft", null);
        this.picked();
        const list = await listFeatures(root);
        if (Array.isArray(list)) this.features[root] = list;
        const ws = wsOf(root, (list || []).find((x) => x.path === f.path) || f);
        setShared("pqmux.ws", ws);
        launchIn(ws, "agent", null, task || null, f.setup || null);
      }
      cx.notify();
    });
  }


  // ---------------------------------------------------------------- render
  render(cx) {
    const t = theme();
    const draw = (panel) => (RENDER[panel] || RENDER.projects)(this, t, cx);
    if (this.rail) return div().id(`flr-${this.panel}`).size_full().bg(t.background).border_r_1().border_color(t.border)
      .child(this.panel === "projects" ? draw("projects") : this.panel === "features" ? this.renderFeatureRail(t) : this.renderRailTop(t));
    if (this.flyout) return div().id(`fly-${this.panel}`).size_full().bg(t.background).child(draw(this.panel));
    if (collapsed() && (this.panel === "brand" || this.panel === "spacer")) return this.renderRailTop(t);
    if (collapsed() && this.panel === "features") return this.renderFeatureRail(t);
    // open Projects / Workstreams report their width, which the rails restore
    if (!collapsed() && (this.panel === "projects" || this.panel === "features")) {
      const key = this.panel === "projects" ? "nav" : "features";
      return div().id(`cw-${key}`).size_full().on_size_change((size, cx) => {
        const w = Math.round(size.width / (settings().zoom || 1));
        const m = shared("pqmux.colw") || {};
        if (!collapsed() && w > RAIL + 20 && Math.abs((m[key] || 0) - w) >= 4) setShared("pqmux.colw", { ...m, [key]: w });
      }).child(draw(this.panel));
    }
    if (this.panel === "overview" || this.panel === "review") return div().id(`keys-${this.panel}`).size_full().track_focus(this.handle)
      .on_key_down((e, cx) => this.panelKey(e, cx))
      .on_size_change((size, cx) => {
        const w = Math.round(size.width / (settings().zoom || 1));
        if (Math.abs(w - (this.paneW || 0)) >= 4) { this.paneW = w; cx.notify(); }
      }).child(draw(this.panel));
    return draw(this.panel);
  }

  heading(t, title, extra) {
    return h_flex().h(30).flex_none().px(12).items_center().justify_between()
      .gap(6).text_size(11.5).font_medium().text_color(t.dim).child(div().flex_1().min_w(0).truncate().child(title)).when(Boolean(extra), (el) => el.child(div().flex_none().child(extra)));
  }

  renderBrand(t) {
    const railBtn = this.flyout
      ? iconBtn(t, "cp-rails-pin", "Show these columns all the time", "⇥", () => { setRailMode("open"); closeOverlay(props().overlay); })
      : iconBtn(t, "cp-rails-close", "Hide these columns: icons stay, hover shows the rest", "⇤", () => setRailMode("closed"));
    return h_flex().size_full().pl(this.flyout ? 24 : 84).pr(8).gap(2).items_center().text_size(12.5).font_semibold().text_color(t.muted)
      .child(div().flex_1().child("PqMultiplexer")).child(railBtn)
      .when(!this.flyout, (el) => el.child(sidebarIcon(t, "cp-nav-hide", "Hide projects (⌘B)")));
  }
  // over a rail: how many need you (right of the traffic lights), a click goes to the next one
  renderRailTop(t) {
    if (this.panel !== "spacer" || navHidden()) return div().size_full();
    const n = needsList(this.now).length;
    return h_flex().size_full().pt(6).items_center().justify_center()
      .when(n > 0, (el) => el.child(h_flex().id("rl-needs").min_w(26).h(24).px(7).items_center().justify_center().rounded(12).cursor_pointer()
        .bg(t.blocked).hover((s) => s.opacity(0.85)).text_size(12).font_semibold().text_color("#1c1c1f")
        .tooltip(`${n} need${n === 1 ? "s" : ""} you: go to the next one (⌘J)`).on_click(() => { this.picked(); nextNeed(); }).child(String(n))));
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
      return { ...p, space, ss, status, last, busy: busyTerminals(p.root) };
    }).sort((a, b) => b.last - a.last || a.name.localeCompare(b.name));
    // open projects first, where they first showed up (status and activity don't move them); the rest newest first
    const open = keepOrder("projects", rows.filter(isOpenProject), (r) => r.root);
    rows.splice(0, rows.length, ...open, ...rows.filter((r) => !isOpenProject(r)));
    if (this.rail || (collapsed() && !this.flyout)) return this.renderProjectRail(t, rows, selected, now);

    // Claude sessions outside every project (e.g. one started in ~): listed apart, never in a project
    const others = live.filter((x) => !projectOf(x.cwd, roots));
    const otherRows = others.map((x) => {
      const [k, r] = cacheKind(x.s, now, x.status);
      const on = isFocused(x.a) && ["agent", "terminal"].includes(wantedView());
      return h_flex().id(`cp-o-${x.a.address}`).h(28).px(6).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
        .when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(on ? t.selected : t.hover))
        .tooltip(`${x.cwd || ""} · not in a project`)
        .on_click(() => { this.picked(); jumpTo(x); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: x.a.address, pane: x.a.pane }, 12); })
        .child(mark(t, x.status))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
          .child(`${x.a.space_name} · ${agentTitle(x.s, x.a)}`))
        .child(div().flex_none().text_size(11.5).text_color(kindColor(t, k)).child(cacheText(k, r)));
    });

    // who waits, one line each: mark, project · what, the reason in a word (all of it in the tooltip).
    // Always there and three rows high at least: the projects below keep their place.
    const all = needsList(now), nNeeds = all.length;
    const ROW = 28;
    const needRow = (id, st, root, title, tip, right, fn) => h_flex().id(id).h(ROW).px(8).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
      .hover((x) => x.bg(t.hover)).tooltip(`${base(root || "")} · ${tip}`).on_click(() => { this.picked(); fn(); })
      .child(mark(t, st)).child(projMark(root)).child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(title)).children(right);
    // the project as its icon, or two letters (many projects share the first one)
    const projMark = (root) => projTile(t, base(root || ""), rows.find((x) => x.root === root)?.icon, 18);
    const reason = (text, col) => div().flex_none().text_size(11.5).text_color(col).child(text);
    // the clicked one stays, dim, until the pointer leaves: the next must not slide under a second click
    const h = this.needHold, held = h && Date.now() - h.at < 5000 && !all.some((q) => q.key === h.q.key) ? h : null;
    const list = held ? [...all.slice(0, held.i), held.q, ...all.slice(held.i)] : all;
    const needs = list.map((q, i) => {
      const row = this.needRowOf(q, needRow, reason, roots, now, t);
      return held?.q === q ? row.opacity(0.45) : row.on_mouse_down("left", () => { this.needHold = { q, i, at: Date.now() }; });
    });
    for (const p of prAttention(roots)) if (isFixing(p)) needs.push(needRow(`cp-npr-${p.key}`, "shell", p.root, p.ws ? p.ws.name : p.pr.title || "", `${p.why}\nIts agent is fixing it`, [reason("fixing", t.dim)], () => openPrNeed(p)));

    const usage = usageRows(t);
    return v_flex().size_full().min_h(0).text_size(13)
      .when(usage.length > 0, (el) => el
        .child(this.heading(t, "Claude plan", div().text_color(t.dim).child("usage · resets in")))
        .child(v_flex().px(6).pb(8).gap(2).children(usage)))
      .child(this.heading(t, "Needs you", div().text_color(t.dim).tooltip("⌘J goes to the next one, ⇧⌘J back to where you were").child(nNeeds ? `${nNeeds} · ⌘J` : "")))
      .child(v_flex().id("cp-needs").on_hover((on, cx) => { if (!on && this.needHold) { this.needHold = null; cx.notify(); } }).flex_none().h(needs.length > 6 ? 6 * ROW + 6 : Math.max(3, needs.length) * ROW).mx(6).mb(6).overflow_y_scrollbar()
        .when(!needs.length, (el) => el.child(div().h(ROW).px(8).pt(6).text_size(12).text_color(t.dim).child("Nobody waits for you")))
        .children(needs))
      .when(otherRows.length > 0, (el) => el
        .child(this.heading(t, "Other sessions", div().text_color(t.dim).child(String(otherRows.length))))
        .child(v_flex().px(6).pb(6).gap(1).children(otherRows)))
      .child(this.heading(t, "Projects", h_flex().gap(6).items_center()
        .child(div().text_color(t.dim).child(String(rows.length)))
        .child(div().id("cp-new-project").w(26).h(26).flex().items_center().justify_center().rounded(6).text_size(16).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("New project: folder, git, optional GitHub repo")
          .on_click(() => { this.picked(); openNewProject(); }).child("+"))))
      .when(rows.length > 8, (el) => el.child(div().px(10).pb(6).flex_none()
        .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.endFilter(cx); this.picked(); giveKeysBack(); } })
        .child(Input.new(this.filterInput).h(26).px(8).rounded(6).border_1().border_color(this.filter ? t.accent : t.border)
          .bg(t.background).text_size(12).text_color(t.foreground))))
      .child(v_flex().id("cp-projects").flex_1().min_h(0).px(6).pb(8).gap(1).track_scroll(this.listScroll).overflow_y_scrollbar()
        .children(this.projectList(t, rows, selected, now)));
  }

  // one line of "Needs you"
  needRowOf(q, needRow, reason, roots, now, t) {
    if (q.x) {
      const x = q.x, what = q.rank === 0 ? "permission" : q.rank === 1 ? "question" : q.rank === 2 ? `finished${now - (x.s?.last_api || now) >= 60 ? ` ${ago(x.s.last_api, now)}` : ""}` : `◷ ${q.why.split(" ").pop()}`;
      return needRow(`cp-n-${x.a.address}`, q.rank <= 1 ? "blocked" : q.rank === 2 ? "done" : "warn", projectOf(x.cwd, roots) || x.cwd, agentTitle(x.s, x.a),
        [agentTitle(x.s, x.a), q.why, x.s?.last_text ? `“…${x.s.last_text}”` : ""].filter(Boolean).join("\n"), [reason(what, q.rank === 2 ? t.done : t.blocked)], q.go);
    }
    if (q.git) return needRow(`cp-ng-${q.git.name}`, "fail", q.root, q.git.name, `${q.why}\nclick: Review says what to do`, [reason(q.short, red(t))], q.go);
    const p = q.q;   // red CI or requested changes: open it, or send the fix
    return needRow(`cp-npr-${p.key}`, p.key.endsWith("rv") ? "warn" : "fail", p.root, p.ws ? p.ws.name : p.pr.title || "", `${p.why}\n${p.pr.title || ""}\n${p.pr.url || ""}`, [
      p.key.endsWith("rv") ? reason("changes asked", t.blocked) : reason("CI ✗", red(t)),
      ...(p.ws ? [textBtn(t, `cp-nfix-${p.key}`, "Fix", false, (_e, cx) => { cx.stop_propagation(); this.picked(); askFix(p); }, { h: 24, px: 0, size: 11.5, tip: "Send the fix request to this workstream's agent (starts one if none)" }).w(40).mr(-4).justify_center()] : [])], q.go);
  }
  endFilter(cx) { this.filterInput.set_value(""); this.filter = ""; cx.notify(); }
  // the folded Projects: open projects as icons with a status badge; hover opens the full panels
  renderProjectRail(t, rows, selected, now) {
    this.projectList(t, rows, selected, now);   // keeps pqmux.porder (⌃1-9) current
    const open = rows.filter(isOpenProject);
    const needs = needsList(now);
    const item = (r) => {
      const kind = railKind(needs.filter((q) => q.root === r.root), r.status, r.busy.length > 0, failedIn((w) => w.root === r.root));
      return div().id(`rl-p-${r.name}`).relative().size(40).flex_none().rounded(8).cursor_pointer()
        .flex().items_center().justify_center()
        .when(r.root === selected, (el) => el.bg(t.selected)).hover((st) => st.bg(r.root === selected ? t.selected : t.hover))
        .when(!this.rail, (el) => el.tooltip(r.name)).on_click(() => { this.picked(); selectProject(r.root); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "project", root: r.root }, 11); })
        .child(projTile(t, r.name, r.icon, 24))
        .map(railBadge(t, kind));
    };
    return v_flex().id("rl-projects").size_full().pt(4).gap(4).items_center().overflow_y_scrollbar()
      .on_hover((h, cx) => this.railHover(h, cx))
      .children(open.map(item))
      .child(div().w(24).h(1).my(4).bg(t.border))
      .child(div().id("rl-more").size(40).flex().items_center().justify_center().rounded(8).text_size(15).text_color(t.dim)
        .cursor_pointer().on_click(() => { if (!this.rail) openFlyout("projects"); })
        .hover((st) => st.bg(t.hover)).when(!this.rail, (el) => el.tooltip("All projects")).child("⋯"));
  }

  // the folded Workstreams: one letter per workstream with its agents' state
  renderFeatureRail(t) {
    const root = this.root();
    const feats = (root && this.features[root]) || [];
    if (root && feats.length) shareWsOrder(root, feats);
    const live = liveSessions().filter((x) => projectOf(x.cwd, knownRoots([root])) === root);
    const cur = shared("pqmux.ws");
    const needs = needsList(this.now).filter((q) => q.root === root && (q.ws || q.cwd));
    const busy = root ? busyTerminals(root) : [];
    const item = (f) => {
      const st = worst(live.filter((x) => featureOf(x.cwd, feats) === f).map((x) => x.status));
      const kind = railKind(needs.filter((q) => featureOf(q.ws || q.cwd, feats) === f), st, busy.some((b) => b.p.cwd && featureOf(b.p.cwd, feats) === f), failedIn((w) => w.path === f.path));
      const on = cur?.path === f.path;
      return div().id(`rl-w-${f.name}`).relative().size(40).flex_none().rounded(8).cursor_pointer().flex().items_center().justify_center()
        .when(on, (el) => el.bg(t.selected)).hover((s2) => s2.bg(on ? t.selected : t.hover))
        .when(!this.rail, (el) => el.tooltip(`${f.name}${f.branch && f.branch !== f.name ? ` · ${f.branch}` : ""}`))
        .on_click(() => { this.picked(); openWs(wsOf(root, f)); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "workstream", ws: wsOf(root, f) }, f.main ? 9 : 11); })
        .child(div().text_size(12.5).font_semibold().text_color(on ? t.foreground : t.muted).child(f.main ? "main" : initials(f.name)))
        .map(railBadge(t, kind));
    };
    return v_flex().id("rl-features").size_full().pt(4).gap(4).items_center().overflow_y_scrollbar()
      .on_hover((h, cx) => this.railHover(h, cx))
      .children(feats.map(item));
  }

  // Projects: busy ones as cards (agents by state, cache), the rest as one-line rows, newest first.
  // ⌃1-9 follow this order (pqmux.porder).
  projectList(t, rows, selected, now) {
    const f = this.filter;
    const match = (r) => !f || r.name.toLowerCase().includes(f) || r.root.toLowerCase().includes(f);
    const active = rows.filter((r) => match(r) && isOpenProject(r));
    const rest = rows.filter((r) => match(r) && !isOpenProject(r));
    const LIMIT = 20;
    const restShown = f || this.moreOpen ? rest : rest.slice(0, LIMIT);
    const order = [...active, ...restShown].map((r) => r.root);
    this.firstMatch = order[0] || null;
    if (JSON.stringify(order) !== JSON.stringify(shared("pqmux.porder"))) setShared("pqmux.porder", order);
    const icon = (r, size) => projTile(t, r.name, r.icon, size);
    const base_ = (r, id, h) => (r.root === selected ? (el) => el.bg(t.selected) : (el) => el)(
      div().id(id).flex_none().rounded(8).cursor_pointer().when(h != null, (el) => el.h(h))
        .hover((s) => s.bg(r.root === selected ? t.selected : t.hover))
        .tooltip(tilde(r.root)).on_hover(this.hoverRow(`p-${r.root}`))
        // from the flyout: on to its workstreams, the usual next step
        .on_click(() => { selectProject(r.root); if (this.flyout) { this.picked(); openFlyout("features"); } })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "project", root: r.root }, 11); }));

    // "2 need you · 1 working · ▶ rsync": the first number is the Needs you list's for this project
    // (it holds the finished ones too), three parts at most, all of them in the tooltip
    const needs = needsList(now);
    const summary = (r) => {
      const mine = needs.filter((q) => q.root === r.root);
      const n = { working: 0, shell: 0, idle: 0 };
      for (const x of r.ss) if (!mine.some((q) => q.x?.a.address === x.a.address)) n[x.status in n ? x.status : "idle"]++;
      const names = [...new Set(r.busy.map((b) => b.name))];
      const all = [];   // [text, colour, dropped first when there are too many (highest)]
      if (mine.length) all.push([`${mine.length} need${mine.length === 1 ? "s" : ""} you`, mine.some((q) => q.rank !== 2) ? t.blocked : t.done, 0]);
      if (n.working) all.push([`${n.working} working`, t.working, 0]);
      if (n.shell) all.push([`${n.shell} shell running`, t.working, 1]);
      if (names.length) all.push([names.slice(0, 2).join(", ") + (names.length > 2 ? ", …" : ""), t.muted, 2, true]);
      if (n.idle) all.push([`${n.idle} idle`, t.dim, 3]);
      const most = all.length > 1 && n.idle ? all.slice(0, -1) : all;   // idle ones only when nothing else
      if (!all.length) return div().flex_1().min_w(0).truncate().text_color(t.dim).child(r.space ? "open · no agent" : "");
      const parts = [...most];
      while (parts.length > 3) parts.splice(parts.reduce((m, p, i) => (p[2] >= parts[m][2] ? i : m), 0), 1);
      return h_flex().id(`cp-ps-${r.name}`).flex_1().min_w(0).gap(4).overflow_hidden()
        .tooltip([...all.map((p) => (p[3] ? `${p[0]} running` : p[0])), ...mine.map((q) => `· ${q.why}`)].join("\n"))
        .children(parts.map(([label, col, , prog], i) => h_flex().flex_none().gap(4).items_center()
          .when(i > 0, (el) => el.child(div().text_color(t.dim).child("·")))
          .when(Boolean(prog), (el) => el.child(div().text_size(9.5).text_color(t.done).child("▶")))
          .child(div().text_color(col).child(label))));
    };

    const card = (r, i) => {
      const [kind, rem, top] = groupCache(r.ss, now);
      const showCache = kind === "warning";   // the workstreams beside it show the rest
      return base_(r, `cp-p-${r.name}`, null).px(8).py(7)
        .child(v_flex().gap(3)
          .child(h_flex().gap(8).items_center()
            .child(icon(r, 18))
            .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_medium().text_color(t.foreground).child(r.name))
            .when(Boolean(r.status) && r.status !== "idle", (el) => el.child(mark(t, r.status)))
            .when(i < 9 && (r.root === selected || this.hov === `p-${r.root}`), (el) => el.child(keyHint(t, "⌃", i))))
          .child(h_flex().pl(26).gap(4).items_center().text_size(11.5)
            .child(summary(r))
            .when(showCache, (el) => el.child(div().flex_none().text_size(11).text_color(kindColor(t, kind))
              .tooltip(cacheLong(kind, rem, top, now))
              .child(cacheText(kind, rem))))));
    };
    const line = (r, i) => base_(r, `cp-p-${r.name}`, 30).px(8)
      .child(h_flex().size_full().gap(8).items_center()
        .child(icon(r, 18))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(r.root === selected ? t.foreground : t.muted).child(r.name))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(r.last ? ago(r.last, now) : ""))
        .when(i < 9 && (r.root === selected || this.hov === `p-${r.root}`), (el) => el.child(keyHint(t, "⌃", i))));
    const label = (text, extra) => h_flex().h(24).px(8).pt(4).items_center().justify_between().flex_none()
      .text_size(10.5).font_medium().text_color(t.dim).child(text).when(extra != null, (el) => el.child(extra));

    const out = [];
    let at = -1;
    if (active.length) {
      out.push(label("ACTIVE"));
      active.forEach((r, i) => { if (r.root === selected) at = out.length; out.push(card(r, i)); });
    }
    if (restShown.length) {
      out.push(label(active.length ? "RECENT" : "ALL"));
      restShown.forEach((r, i) => { if (r.root === selected) at = out.length; out.push(line(r, active.length + i)); });
    }
    if (!f && rest.length > LIMIT) out.push(div().id("cp-p-more").px(8).py(4).flex_none().text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.moreOpen = !this.moreOpen; cx.notify(); })
      .child(this.moreOpen ? "show fewer" : `${rest.length - LIMIT} more`));
    if (at >= 0 && this.scrolledTo !== selected) { this.scrolledTo = selected; this.listScroll.scroll_to_item(at); }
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
    const live = liveSessions().filter((x) => projectOf(x.cwd, knownRoots([root])) === root);
    const activeTab = space?.tabs.find((x) => x.active)?.id;

    const plus = div().id("cp-add").w(26).h(26).flex().items_center().justify_center().rounded(6).text_size(16).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("New workstream: worktree + branch + agent  (⌘N)")
      // the press that closed the form (a click outside it) is this click: don't open it again
      .on_click((_e, cx) => (this.adding ? this.cancelAdding(cx) : Date.now() - (this.cancelledAt || 0) < 400 ? null : this.startAdding(cx))).child("+");

    shareWsOrder(root, feats);
    const rows = feats.map((f, fi) => {
      const tabs = tabsFor(space, f, feats);
      const kinds = shared("pqmux.kind") || {};
      const ss = live.filter((x) => featureOf(x.cwd, feats) === f && kinds[x.a.pane] !== "terminal");   // Claude in a terminal stays a terminal
      const status = worst(ss.map((x) => x.status));
      const [kind, rem, top] = groupCache(ss, now);
      const shown = shared("pqmux.ws")?.path === f.path;
      const git = f.gone ? "its folder is gone" : [f.dirty ? `±${f.dirty}` : "", f.ahead ? `↑${f.ahead}` : "", f.behind ? `↓${f.behind}` : ""].filter(Boolean).join("  ");
      const id = f.name.replace(/[^a-zA-Z0-9-]/g, "_");
      const own = f.gone || f.branch === f.name || (f.branch || "").endsWith(`/${f.name}`);   // feat/<name>: the name says it
      const stage = ["review", "merged"].includes(f.stage) ? f.stage : "";
      // a branch with a pull request (the main checkout too, when it is on one), else main's CI
      const pr = prOf(root, f.branch);
      const ci = !pr && f.main ? (shared("pqmux.prs") || {})[root]?.main : null;
      const chip = pr ? prChip(t, pr) : ciChip(t, ci);
      const prUrl = pr?.url || ci?.url;

      const hov = this.hov === `f-${id}`;
      const head = v_flex().id(`cp-f-${id}`).px(8).py(5).gap(2).rounded(8).cursor_pointer()
        .when(shown, (el) => el.bg(t.selected)).hover((s) => s.bg(shown ? t.selected : t.hover))
        .on_hover(this.hoverRow(`f-${id}`))
        .on_click(() => {
          this.picked();
          const ws = wsOf(root, f);
          setShared("pqmux.ws", ws);
          const [sp, tb] = wsTab(ws);
          if (tb) goTab(sp, tb, lastView(ws) || "agent", ws);
          else showView("overview", ws);
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "workstream", ws: wsOf(root, f) }, f.main ? 9 : 11); })
        .child(h_flex().h(24).gap(6).items_center()
          .child(mark(t, status))
          .child(div().flex_1().min_w(0).truncate().font_medium().text_color(f.gone ? t.dim : tabs.length ? t.foreground : t.muted).child(f.name))
          .when(Boolean(git) && !hov && !f.gone, (el) => el.child(div().id(`cp-g-${id}`).flex_none().text_size(11.5).text_color(t.dim)
            .tooltip([f.branch, f.dirty ? `±${f.dirty} uncommitted` : "", f.ahead ? `↑${f.ahead} ahead of ${f.base || "main"}` : "", f.behind ? `↓${f.behind} behind` : ""].filter(Boolean).join("\n")).child(git)))
          // on hover two small buttons take the place of the cache time and the key; the name stays
          .when(hov && !f.gone, (el) => el.child(h_flex().flex_none().gap(2)
            .child(linkBtn(t, `cp-s-${id}`, "+", "New agent in this workstream", () => { this.picked(); this.addSession(root, f); }, 15).w(24).px(0).justify_center())
            .child(linkBtn(t, `cp-t-${id}`, "❯", "New detached terminal in this workstream (it belongs to no agent)", () => { this.picked(); newDetached(wsOf(root, f)); }).w(24).px(0).justify_center())))
          // (one that expired or is about to shows on its agent's row)
          .when(!hov && kind === "warm", (el) => el.child(div().id(`cp-wc-${id}`).flex_none().text_size(11.5).text_color(kindColor(t, kind))
            .tooltip(cacheLong(kind, rem, top, now)).child(cacheText(kind, rem))))
          .when(!hov && fi < 9 && shown, (el) => el.child(keyHint(t, "⌥⌘", fi))))
        .when(Boolean(f.task), (el) => el.child(div().pl(20).truncate().text_size(11.5).text_color(t.muted).child(f.task)))
        .when(Boolean(stage || chip || !own || f.gone), (el) => el.child(h_flex().pl(20).gap(8).items_center().text_size(11.5)
          .when(Boolean(stage), (el) => el.child(div().flex_none().px(5).rounded(4).text_size(10.5)
            .bg(t.raised).text_color(f.stage === "merged" ? t.done : t.muted)
            .tooltip({ review: "Committed work not yet merged: review it", merged: "Merged: finish it from the right-click menu" }[f.stage])
            .child(f.stage)))
          .when(Boolean(chip), (el) => el.child(div().id(`cp-pr-${id}`).flex_none().h(24).px(4).mx(-4).flex().items_center()   // larger than the chip it shows
            .cursor_pointer().tooltip(`${chip[2]} · ${prUrl || ""}\nclick: open on GitHub`)
            .on_click((e, cx) => { cx.stop_propagation(); if (prUrl) openIn(null, prUrl); })
            .child(div().px(5).rounded(4).text_size(10.5).bg(t.raised).text_color(chip[1]).child(chip[0]))))
          .child(div().flex_1().min_w(0).truncate().text_color(shown ? t.muted : t.dim).child(f.gone ? git : own ? "" : f.branch || "no git"))));

      // everything running in the workstream, agents then terminals, in the strip's order: nothing
      // lives only behind a strip tab
      // the agents in their tabs' order (the strip's), then any outside those tabs
      const tps = new Map(tabs.map((tb) => [tb.id, tabPanes(tb.id)]));
      const inTabs = tabs.flatMap((tb) => tps.get(tb.id).agents.map((p) => ss.find((x) => x.a.pane === p.pane)).filter(Boolean));
      const ordered = [...inTabs, ...ss.filter((x) => !inTabs.includes(x))];
      const procs = shared("pqmux.procs") || {};
      // terminals under their owner: each agent's nested under it, the detached ones after the
      // agents (in the tabs' order, named as in the lanes). Every terminal is listed once.
      const shellsHere = tabs.flatMap((tb) => {
        const tp = tps.get(tb.id), nm = namesFor(tp, procs);
        return tp.allShells.map((p) => ({ p, tb, name: nm[p.pane], key: tp.keyOf(p) }));
      });
      const ownedBy = (pane) => shellsHere.filter((x) => x.key === pane);
      const detached = shellsHere.filter((x) => isDetachedKey(x.key));
      const shownShell = terminalBlock();
      const ft = focused()?.terminal;
      const ftHere = shellsHere.some((x) => x.p.terminal === ft);
      const shellRow = ({ p, tb, name }, last, nested) => {
        const e = procs[p.pane];
        const [mk, col] = e ? procState(t, e) : ["❯", t.dim];
        const on = shown && (ftHere ? p.terminal === ft : wantedView() === "terminal" && p.terminal === shownShell);
        const pinned = isPinned(p.terminal);
        return h_flex().id(`cp-sh-${p.pane}`).h(24).pl(nested ? 46 : 28).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
          .when(on, (el) => el.bg(t.raised)).hover((s) => s.bg(t.hover))
          .tooltip(`${(e ? e.cmd : tilde(p.cwd) || p.title) || name}\n${nested ? "This agent's terminal" : "Detached: belongs to no agent"}`)
          .on_click(() => {
            this.picked();
            const ws = wsOf(root, f);
            setShared("pqmux.ws", ws);
            if (tb.id === shownTab()?.id) showShell(tb.id, p.terminal);
            else {   // another tab: its owner (agent or detached) first, so the column lands on it
              const tp = tabPanes(tb.id);
              scopeToOwner(tb.id, tp, tp.keyOf(p));
              pickShell(tb.id, p.terminal);
              goTab(spaceFor(root), tb, "terminal", ws);
            }
          })
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
          .child(div().text_size(11).text_color(t.dim).child(last ? "└" : "├"))
          .child(h_flex().w(14).flex_none().items_center().justify_center().text_size(11).text_color(col).child(mk.slice(0, 1)))
          .child(div().flex_none().max_w(110).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(name))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(runningCmd(p) || ""))
          .when(e?.exit != null && e.exit !== 0, (el) => el.child(div().flex_none().text_size(11).text_color(col).child(procEnd(e))))
          .when(pinned, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.muted).tooltip("Pinned under its agent").child("⤓ pinned")));
      };
      const n = ordered.length;
      const branch = (i) => div().text_size(11).text_color(t.dim).child(i === n - 1 ? "└" : "├");
      const sessionRows = ordered.flatMap((x, i) => {
        const [k, r] = cacheKind(x.s, now, x.status);
        const own = ownedBy(x.a.pane);
        const row = h_flex().id(`cp-ss-${x.a.address}`).h(24).pl(28).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
          .when(shown && isFocused(x.a), (el) => el.bg(t.raised)).hover((s) => s.bg(t.hover))
          .on_click(() => {
            this.picked();
            const ws = wsOf(root, f);
            setShared("pqmux.ws", ws);
            focusAgent(x.a.address);
            if (x.a.tab) { setIn("pqmux.agentsel", x.a.tab, x.a.address); setScope(x.a.tab, false); }
            if (x.a.space) run("space.select", { id: x.a.space });
            if (x.a.tab) run("tab.select", { id: x.a.tab });
            wantView("agent", ws);
          })
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: x.a.address, pane: x.a.pane }, 20); })
          .child(branch(i))
          .child(mark(t, x.status))
          .child(div().flex_1().min_w(40).truncate().text_size(12).text_color(shown && isFocused(x.a) ? t.foreground : t.muted)
            .child(agentTitle(x.s, x.a)))
          // the workstream row shows the cache; a session row only when it's about to expire
          .when(k !== "warm" && k !== "live", (el) => el.child(div().flex_none().text_size(11.5).text_color(kindColor(t, k)).tooltip(cacheLong(k, r, x.s, now)).child(cacheText(k, r))));
        return [row, ...own.map((y, j) => shellRow(y, j === own.length - 1, true))];
      });
      const shellRows = detached.length ? [
        div().pl(28).pt(3).text_size(10.5).font_medium().text_color(t.dim).tooltip("Terminals of this workstream that belong to no agent").child("DETACHED"),
        ...detached.map((y, j) => shellRow(y, j === detached.length - 1, false))] : [];
      return v_flex().gap(1).child(head).children(sessionRows).children(shellRows);
    });

    const at = feats.findIndex((f) => f.path === shared("pqmux.ws")?.path);
    if (at >= 0 && this.scrolledTo !== feats[at].path) { this.scrolledTo = feats[at].path; this.listScroll.scroll_to_item(at); }
    const newName = this.adding ? wsSlug(this.input.value()) : "", dupe = !this.busy && feats.some((x) => x.name === newName);
    return v_flex().size_full().min_h(0).text_size(13)
      .child(this.heading(t, h_flex().min_w(0).gap(6).child(div().flex_none().child("Workstreams")).child(div().id("cp-ws-proj").min_w(0).truncate().text_color(t.muted).tooltip(base(root)).child(base(root))), plus))
      .when(this.adding, (el) => el.child(v_flex().id("cp-adding").px(10).pb(8).gap(4)
        .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.escAdding(cx); } })
        .on_mouse_down_out((_e, cx) => {   // a click outside with nothing typed closes it (also when focus never came)
          if (!this.busy && !this.input.value().trim() && !this.taskInput.value().trim()) { this.cancelAdding(cx); this.cancelledAt = Date.now(); }
        })
        .child(div().text_size(11).text_color(t.dim).child("Name"))
        .child(Input.new(this.input).h(30).px(8).rounded(7).border_1().border_color(this.addErr ? t.blocked : this.inAdd > 0 && this.addIn === "name" ? t.accent : t.border).bg(t.background).text_size(12.5).text_color(t.foreground))
        .when(Boolean(this.addErr || dupe), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.addErr || `${newName} already exists`)))
        .child(div().pt(2).text_size(11).text_color(t.dim).child("Task (the agent's first message)"))
        .child(Input.new(this.taskInput).h(30).px(8).rounded(7).border_1().border_color(this.inAdd > 0 && this.addIn === "task" ? t.accent : t.border).bg(t.background).text_size(12.5).text_color(t.foreground))
        .child(div().pt(2).text_size(11).text_color(t.dim).tooltip(`Worktree ${base(root)}.worktrees/<name>; copies .env and .worktreeinclude files`)
          .child(`Creates feat/${newName || "<name>"}, installs, starts an agent`))
        .child(h_flex().pt(4).gap(6)
          .child(textBtn(t, "cp-add-cancel", "Cancel", false, (_e, cx) => this.escAdding(cx), { h: 26, tip: "Esc" }))
          .child(textBtn(t, "cp-add-create", this.busy ? "Creating…" : "Create", true, (_e, cx) => this.createFeature(cx), { h: 26, dim: this.busy || !newName || dupe, tip: "Enter in the task field" })))))
      .child(v_flex().id("cp-features").flex_1().min_h(0).px(6).pb(8).gap(4).track_scroll(this.listScroll).overflow_y_scrollbar()
        .when(!feats.length, (el) => el.child(div().px(8).text_size(12).text_color(t.dim).child("loading…")))
        .children(rows)
        .child(this.renderHistory(t, root)));
  }

  renderHistory(t, root) {
    const now = this.now;
    const ids = liveIds();
    // live ones are open already; empty ones (no prompt, e.g. only a slash command) have nothing to resume
    const all = (this.history[root] || []).filter((h) => !ids.has(h.id) && (h.prompts || 0) > 0);
    // all of them: this workstream's first, with a filter
    const q = this.historyOpen ? (this.histInput?.value() || "").trim().toLowerCase() : "", mine = shared("pqmux.ws")?.name;
    const found = q ? all.filter((h) => `${histTitle(h)} ${h.workstream || ""} ${h.first_prompt || ""}`.toLowerCase().includes(q)) : all;
    const shown = this.historyOpen ? [...found.filter((h) => h.workstream === mine), ...found.filter((h) => h.workstream !== mine)].slice(0, 80) : all.slice(0, 5);
    const rows = shown.map((h) => {
      const id = h.id.slice(0, 8);
      const canResume = h.transcript_exists && (h.cwds || []).some((c) => projectOf(c, [root]) === root);
      const title = histTitle(h);
      const hov = this.hov === `h-${id}`;
      return v_flex().id(`cp-h-${id}`).px(8).py(4).gap(1).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_hover(this.hoverRow(`h-${id}`))
        .on_click(() => { this.picked(); openPast(root, h, canResume); })
        .tooltip(`${h.first_prompt || ""}\n\n${h.id}\nclick: read the conversation`.trim())
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(title))
          // one fixed slot: nothing appears on hover (Resume, Delete and the log are in the dialog)
          .child(div().w(12).flex_none().text_size(12).text_color(hov ? t.foreground : t.dim).child("›")))
        .child(div().truncate().text_size(11).text_color(t.dim)
          .child([h.workstream || "-", `${h.prompts || 0} prompt${h.prompts === 1 ? "" : "s"}`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "", h.last_active ? `${ago(h.last_active, now)} ago` : "", !h.transcript_exists ? "log only" : ""].filter(Boolean).join(" · ")));
    });
    const more = all.length > 5 ? div().id("cp-h-more").h(26).px(8).flex().items_center().rounded(6).text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        this.historyOpen = !this.historyOpen;
        this.histInput = InputState.new({ value: "", placeholder: "Filter ended sessions" });
        this.histInput.on("change", (_e, cx) => cx.notify());
        this.histInput.on("focus", () => typing(true)); this.histInput.on("blur", () => typing(false));
        if (this.historyOpen) this.histInput.focus();
        cx.notify();
      })
      .child(this.historyOpen ? "show fewer" : `show all ${all.length}`) : null;
    return v_flex().pt(10).gap(1)
      .child(h_flex().px(8).h(24).items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
        .child(Boolean(this.history[root]) && !all.length ? "Ended sessions · none" : "Ended sessions")
        .when(all.length > 0, (el) => el.child(div().opacity(0.8).child(String(all.length)))))
      .when(!this.history[root], (el) => el.child(div().px(8).text_size(11.5).text_color(t.dim).child("reading past sessions…")))
      .when(Boolean(this.historyOpen && this.histInput), (el) => el.child(Input.new(this.histInput).h(28).flex_none().mx(4).mb(4).px(8).rounded(7).border_1().border_color(t.border).bg(t.background).text_size(12.5).text_color(t.foreground)))
      .when(Boolean(q) && !shown.length, (el) => el.child(div().px(8).py(4).text_size(11.5).text_color(t.dim).child("nothing matches")))
      .children(rows)
      .when(Boolean(more), (el) => el.child(more));
  }

  // strip over the terminals: the shown tab's sessions with their cache timers
  // keep the right side on the shown workstream: its agent, its chosen shell, the right stack child
  syncView() {
    tick = {};
    try { this.syncPass(); } finally { tick = null; }
  }
  syncPass() {
    // after a reload the layout comes back at its saved widths: fold it again if it was folded
    if (!this.railsInit) {
      this.railsInit = true;
      if (collapsed()) { layoutDo("resize", { id: "nav", px: RAIL }); layoutDo("resize", { id: "features-col", px: RAIL }); }
    }
    autoRails(this.vw);
    fitSide(this.vw);
    const tab = shownTab();
    if (!tab) { selectChild(childFor(wantedView(), NO_PANES, { away: true })); if (noProjects()) setPanes(null, false, false, true, true); return; }   // nothing open at all
    const sel = shared("pqmux.project");
    const tabRoot = tabProject(tab.id, knownRoots());
    if (lostTab(this.syncedTab, tab)) {
      this.syncedTab = tab.id;
      if (["agent", "terminal"].includes(wantedView())) setShared("pqmux.view", "overview");
    }
    if (tab.id !== this.syncedTab && this.syncedTab && tabRoot !== sel) setShared("pqmux.project", tabRoot || null);  // switched elsewhere
    else if (!sel && tabRoot) setShared("pqmux.project", tabRoot);   // after a reload: the shown tab's project (keys need one)
    const away = isAway(tab);
    refocus();
    let tp = tabPanes(tab.id);
    for (const e of expected()) if (!e.shown && this.showExpected(e)) tp = tabPanes(tab.id);
    if (tab.id !== this.syncedTab) {   // a different workstream: show its first agent
      this.syncedTab = tab.id;
      const a = agentFor(tab.id, tp);
      if (a && a !== focused()?.agent) run("agent.focus", { terminal: a });
    } else {   // an agent focused some other way (Herdr's own picker, a notification): the tabs follow
      const fa = focused()?.agent;
      if (fa && !clickedAgent() && tp.agents.some((p) => p.terminal === fa) && (shared("pqmux.agentsel") || {})[tab.id] !== fa) setIn("pqmux.agentsel", tab.id, fa);
    }
    // the drawer and the side column follow the tab: its pinned terminal under the agent, its chosen
    // terminal on the right (another project's tab: neither)
    const de = away ? null : drawerEntry(tp), drawer = de?.addr || null;
    // its top edge dragged nearly down to the bar: fold it (a later unfold gets the last good height)
    const tn = treeNow(), g = findNode(tn, "dgroup");
    if (de && !de.collapsed && g && !g.hidden && !findNode(tn, "drawer")?.hidden && (g.size?.px || 999) < DRAWER_MIN)
      setDrawerCollapsed(tp, true);
    const inWork = ["agent", "terminal"].includes(wantedView());
    const side = sideOpen();
    setPanes(inWork ? drawer : null, !away && side, drawerCollapsed(tp), !away && agentBarHidden(tab, tp, side), agentFootHidden(tp, away, drawer));   // the drawer belongs to Work
    const shells = away ? [] : tp.shells.filter((p) => p.terminal !== drawer);
    const want = (shared("pqmux.term") || {})[tp.scope];
    const cur = terminalBlock();
    const target = shells.find((p) => p.terminal === want)?.terminal
      || (shells.some((p) => p.terminal === cur) ? cur : shells[0]?.terminal);
    if (target && target !== cur) setTerminalBlock(target);
    else if (!target && cur !== NO_TERM) setTerminalBlock(NO_TERM);   // one terminal, one block
    selectSide(target ? "terminal" : "sideempty");
    pendingFocus();
    // processes whose pane is gone
    const alive = new Set(allPanes().map((p) => p.pane));
    const procs = shared("pqmux.procs") || {};
    if (Object.keys(procs).some((k) => !alive.has(k)))
      setShared("pqmux.procs", Object.fromEntries(Object.entries(procs).filter(([k]) => alive.has(k))));
    if (shared("pqmux.agentlike")) setShared("pqmux.agentlike", null);   // old sticky list: agents are live now
    // an install that went well leaves the agent's column (to Detached), once nobody types in it
    const doneSetup = Object.entries(procs).find(([k, e]) => e.name === "setup" && e.exit === 0 && !e.filed && alive.has(k)
      && focused()?.terminal !== allPanes().find((p) => p.pane === k)?.terminal);
    if (doneSetup) {
      const [k, e] = doneSetup, own = (shared("pqmux.owner") || {})[k], term = allPanes().find((p) => p.pane === k).terminal;
      setIn("pqmux.procs", k, { ...e, filed: true });
      if (own && (shared("pqmux.drawer") || {})[own]?.addr !== term) unsetIn("pqmux.owner", k);
    }
    // drawers and owners of panes that are gone (a closed agent's terminals become detached)
    for (const key of ["pqmux.drawer", "pqmux.owner", "pqmux.tname", "pqmux.kind", "pqmux.depth"]) {
      const m = shared(key) || {};
      const keep = ([k, v]) => alive.has(k) && (key === "pqmux.owner" ? alive.has(v) : key !== "pqmux.drawer" || (v && v.open !== false));   // open:false: old "unpinned"
      if (alive.size && !Object.entries(m).every(keep)) setShared(key, Object.fromEntries(Object.entries(m).filter(keep)));
    }
    // pane orders: drop panes that are gone ("projects" stays: a project that opens again goes back to its place)
    let pruned = false;
    const ord = {};
    for (const [k, v] of Object.entries(shared("pqmux.order") || {})) {
      const keep = k === "projects" || !alive.size ? v : v.filter((x) => alive.has(x));
      if (keep.length !== v.length) pruned = true;
      if (keep.length) ord[k] = keep;
    }
    if (pruned) setShared("pqmux.order", ord);
    // a stack switch made outside the strip (palette, keys, CLI) becomes the wanted view
    const shown = activeView();
    let v = wantedView();
    if (this.lastChild && shown !== this.lastChild && !PLACEHOLDERS.includes(shown) && shown !== v) {
      setShared("pqmux.view", shown); remember(shown); v = shown;   // setShared lands later: use it in this pass too
    }
    const child = selectChild(childFor(v, tp, { away }), shown);
    if (child === "agent" && shown === "waiting") { const a = agentFor(tab.id, tp); if (a) run("agent.focus", { terminal: a }); }
    const watch = Object.keys(shared("pqmux.watch") || {});
    if (watch.length) {
      const busy = new Set(liveSessions().filter((l) => l.status === "working" || l.status === "shell").map((l) => l.a.address));
      for (const addr of watch) if (!busy.has(addr)) setWatch(addr, false);
    }
    this.lastChild = child;
    // settled on a workstream (its tab is the shown one): keep its view for the next visit
    const ws = shared("pqmux.ws");
    if (!away && ws && wsTab(ws)[1]?.id === tab.id) remember(v, ws);
  }

  // a pane being started (see expect): once it is there, show it (focusing it also brings its tab,
  // even if the tab switch before the split was refused). True when the shown tab's panes changed.
  showExpected(e) {
    // tab null: started in a new tab or space, so look in the new tab it asked for
    const pane = e.pane ? allPanes().find((p) => p.pane === e.pane)
      : (e.tab ? tabPanes(e.tab).all : allPanes().filter((p) => p.terminal && isExpectedTab(e, p.tab)))
        .find((p) => !e.known.includes(p.pane));
    if (!pane) {
      // it ended at once (Herdr says why in a toast): its tab's own shell takes over
      if (e.pane) updateExpected(e, { shown: true, starter: null });
      return false;
    }
    const tab = e.tab || pane.tab;
    this.started = this.started || new Set();   // once each, even if the expectation's update were lost
    if (e.start) {   // the new tab's own shell: what was asked for starts beside it
      if (this.started.has(e.id)) return false;
      this.started.add(e.id);
      updateExpected(e, { tab, starter: pane.pane, known: [...e.known, pane.pane], start: null, depth: 1 });
      run("pane.split", { direction: "down", pane: pane.pane, argv: e.start });
      return true;
    }
    // its own terminal beside it (a new workstream's install command). The Set makes sure it runs
    // once even if the expectation's update were lost: a repeat would open a terminal every 0.1 s.
    this.ranSetup = this.ranSetup || new Set();
    const up = e.kind !== "agent" || agents().some((a) => a.pane === pane.pane);   // Claude is up
    const here = shownTab()?.id === tab;
    // the agent block shows the agent Herdr has focused, else the first of any project: ask for this
    // one and keep the "Starting" card until Herdr has it (1 s at most)
    this.upAt = this.upAt || {};
    if (up && e.kind === "agent" && here && !this.upAt[e.id]) run("agent.focus", { terminal: pane.terminal });
    if (up) this.upAt[e.id] = this.upAt[e.id] || Date.now();
    const ready = up && (e.kind !== "agent" || !here || focused()?.agent === pane.terminal || Date.now() - this.upAt[e.id] > 1000);
    // not before: the split would leave the keyboard in a terminal while the person types to Claude
    const wait = Boolean(e.setup) && !up && Date.now() - e.at < 10000;
    if (e.setup && !wait && !this.ranSetup.has(e.id)) {
      this.ranSetup.add(e.id);
      const proc = newProc("setup", e.setup.cmd, e.setup.ws);
      // quiet: it runs beside the agent without taking the view
      const dp = ((shared("pqmux.depth") || {})[pane.pane] ?? e.depth ?? 0) + 1;   // both halves of the split
      setIn("pqmux.depth", pane.pane, dp);
      expect({ kind: "terminal", tab, known: tabPanes(tab).all.map((p) => p.pane).concat(pane.pane), quiet: true, proc, owner: pane.pane, depth: dp });
      run("pane.split", { direction: "down", pane: pane.pane, argv: inFolder(e.setup.ws.path, procArgv(e.setup.ws, e.setup.cmd, proc.id)) });
    }
    // lock the pane in: a later pane in the same tab (that setup terminal) is not it
    updateExpected(e, { pane: pane.pane, tab, setup: wait ? e.setup : null, shown: ready, here: e.here || here });
    // the tab's own shell has done its part (10 s: also when Claude doesn't get to register)
    if (e.starter && (ready || Date.now() - e.at > 10000) && allPanes().some((p) => p.pane === e.starter)) run("pane.close", { pane: e.starter });
    if (e.depth != null && (shared("pqmux.depth") || {})[pane.pane] == null) setIn("pqmux.depth", pane.pane, e.depth);
    const kind = e.kind === "agent" ? "agent" : "terminal";
    if ((shared("pqmux.kind") || {})[pane.pane] !== kind) setIn("pqmux.kind", pane.pane, kind);
    if (e.kind !== "agent") {
      if (e.owner) setIn("pqmux.owner", pane.pane, e.owner);
      if (e.proc) setIn("pqmux.procs", pane.pane, { ...e.proc, at: Date.now() });
      // the split focused the new shell's bare pane, and the agent block shows a focused pane: give
      // the block its agent back first; the shell gets the keyboard once its own block shows it
      const had = (e.replaces || []).some((x) => allPanes().some((p) => p.pane === x && p.terminal === focused()?.terminal));
      if (e.replaces) this.takePlace(e, tab, pane.pane);
      const ag = tabPanes(tab).agents.length ? agentFor(tab, tabPanes(tab)) : null;
      if (ag && tab === shownTab()?.id) run("agent.focus", { terminal: ag });
      if (e.pin) { setIn("pqmux.drawer", e.owner, { addr: pane.terminal, collapsed: false }); applyPanes(shownTab()); if (had) focusTerm(pane.terminal); }
      else if (had) showShell(tab, pane.terminal);
      else if (e.stay) showBeside(tab, pane.terminal);
      else if (e.drawer) pinDrawer(tab, pane.terminal);
      else if (!e.quiet) showShell(tab, pane.terminal);
      return false;
    }
    // picked at once, even before Claude registers: the strip marks it and the old agent isn't
    // taken as the shown one meanwhile (clickedAgent holds it until it registers). Only marked: the
    // agent block would show another project's agent until this one is up.
    if (e.replaces) this.takePlace(e, tab, pane.pane);   // restarted with more sandbox access
    if (!e.pane) markAgent(tab, pane.terminal);
    // up: show it, unless the person went elsewhere meanwhile (another tab, agent or view)
    const f = shared("pqmux.focusing");
    const left = e.here && (!here || (f && f.addr !== pane.terminal) || !["agent", "terminal"].includes(wantedView()));
    if (ready && !left) pickAgent(tab, pane.terminal);
    return true;
  }

  // a script's new run: where its last one was in the tabs, which closes
  takePlace(e, tab, pane) {
    this.replaced = this.replaced || new Set();
    if (this.replaced.has(e.id)) return;
    this.replaced.add(e.id);
    const all = shared("pqmux.order") || {}, k = `tab:${tab}`, cur = all[k] || [], i = cur.findIndex((x) => e.replaces.includes(x));
    if (i >= 0) { const o = cur.filter((x) => x !== pane); o.splice(o.indexOf(cur[i]), 0, pane); setShared("pqmux.order", { ...all, [k]: o }); }
    if (e.heir) {   // the agent restarted: its terminals, its pinned one and its name stay with it
      const [old] = e.replaces, own = shared("pqmux.owner") || {}, dr = shared("pqmux.drawer") || {};
      if (Object.values(own).includes(old)) setShared("pqmux.owner", Object.fromEntries(Object.entries(own).map(([k, v]) => [k, v === old ? pane : v])));
      if (dr[old]) setShared("pqmux.drawer", { ...Object.fromEntries(Object.entries(dr).filter(([k]) => k !== old)), [pane]: dr[old] });
      const name = allPanes().find((p) => p.pane === old)?.name;
      if (name) run("pane.rename", { pane, name });
    }
    for (const x of e.replaces) if (allPanes().some((p) => p.pane === x)) run("pane.close", { pane: x });
  }

  // ------------------------------------------------------------- New project dialog
  initNewProject(cx) {
    this.np = { parent: null, roots: [], gh: false, login: null, readme: true, claude_md: true, gitignore: ["macos"],
      remote: "none", visibility: "private", start: true, busy: false, error: null };
    this.npName = InputState.new({ value: "", placeholder: "my-project" });
    this.npDesc = InputState.new({ value: "", placeholder: "What it is (optional): README, CLAUDE.md, GitHub" });
    this.npUrl = InputState.new({ value: "", placeholder: "git@github.com:you/repo.git" });
    this.npTask = InputState.new({ value: "", placeholder: "First message for the agent (optional)" });
    this.npName.on("change", (_e, cx) => cx.notify());
    for (const st of [this.npName, this.npDesc, this.npUrl, this.npTask]) st.on("submit", (_e, cx) => this.createProject(cx));
    this.npName.focus();
    cx.spawn(async (cx) => {
      const g = await call("gh-user");
      if (g) {
        Object.assign(this.np, { gh: g.gh, login: g.login, roots: g.roots || [] });
        this.np.parent = this.np.parent || (g.roots || [])[0] || g.home;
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
    if (!/^[A-Za-z0-9._-]+$/.test(name)) { np.error = name ? "Name: letters, digits, dot, dash and underscore only" : "Give it a name"; np.badName = true; this.npName.focus(); cx.notify(); return; }
    if (!np.parent) { np.error = "Pick a location"; cx.notify(); return; }
    if (np.remote === "url" && !this.npUrl.value().trim()) { np.error = "Enter the remote's URL"; cx.notify(); return; }
    np.busy = true; np.error = null; np.badName = false; cx.notify();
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
    const label = (x) => div().pt(12).pb(5).text_size(11.5).font_medium().text_color(t.dim).child(x);
    const chip = (id, text, on, fn, tip) => h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(7).cursor_pointer()
      .border_1().border_color(on ? t.accent : t.border).when(on, (el) => el.bg(t.selected)).hover((s) => s.bg(on ? t.selected : t.hover))
      .text_size(12).text_color(on ? t.foreground : t.muted).when(Boolean(tip), (el) => el.tooltip(tip))
      .on_click((_e, cx) => { fn(cx); cx.notify(); }).child(text);
    const check = (id, text, key, tip) => chip(id, `${np[key] ? "✓ " : ""}${text}`, np[key], () => { np[key] = !np[key]; }, tip);
    const field = (state, bad) => Input.new(state).h(30).flex_none().px(8).rounded(7).border_1().border_color(bad ? t.blocked : t.border).bg(t.background).text_size(12.5).text_color(t.foreground);
    const name = this.npName.value().trim();
    const where = np.parent ? `${tilde(np.parent)}/${name || "…"}` : "…";
    const btn = (id, text, solid, fn) => textBtn(t, id, text, solid, fn, { h: 30, px: 14, dim: solid && np.busy });
    const roots = [...new Set([...(np.roots || []), ...(np.parent ? [np.parent] : [])])];
    return v_flex().size_full().bg(t.popover).text_size(12.5).text_color(t.foreground)
      .on_key_down((e) => { if (e.key === "escape") closeOverlay(props().overlay); })
      .child(v_flex().id("np").flex_1().min_h(0).px(20).pt(20).pb(12).overflow_y_scrollbar()
      .child(div().text_size(16).font_semibold().child("New project"))
      .child(label("Name")).child(field(this.npName, Boolean(np.badName)))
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
      .child(h_flex().gap(6).child(check("np-start", "Start an agent in it", "start")))
      .when(np.start, (el) => el.child(div().pt(6).child(field(this.npTask)))))
      // outside the scrolling part: the buttons and what is wrong are always in sight
      .child(h_flex().flex_none().px(20).py(12).gap(8).items_center().justify_end().border_t_1().border_color(t.border)
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.blocked).child(np.error || ""))
        .child(btn("np-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(btn("np-create", np.busy ? "Creating…" : "Create project", true, (_e, cx) => this.createProject(cx))));
  }

  // ------------------------------------------------------------- one-time sandbox access
  initGrant(cx) {
    const { addr, sel } = props();
    this.gr = { write: false, info: null, check: null, error: null };
    this.grId = sessionsNow()[addr]?.id;   // the conversation the person asked about
    this.grPath = InputState.new({ value: sel || "", placeholder: "~/folder or ~/folder/file" });
    this.grPath.on("change", (_e, cx) => this.checkGrant(cx));
    this.grPath.on("submit", (_e, cx) => this.doGrant(cx));
    this.grPath.focus();
    cx.spawn(async (cx) => {
      await detectTools();
      const i = this.grId ? await call("grant-info", addr, this.grId) : null;
      this.gr.info = i || { error: "Could not read this agent's session." };
      if (sel) this.checkGrant(cx);
      cx.notify();
    });
  }
  // what the typed path opens; only the answer for the text as it is now counts
  checkGrant(cx) {
    const text = this.grPath.value().trim();
    this.gr.check = null; this.gr.error = null;
    cx.notify();
    if (!text) return;
    cx.spawn(async (cx) => {
      const c = await call("grant-check", text);
      if (this.grPath.value().trim() !== text) return;
      this.gr.check = c || { error: "Could not check that path." };
      cx.notify();
    });
  }
  doGrant(cx) {
    const { addr, pane } = props(), g = this.gr, c = g.check;
    if (!g.info || g.info.error || !c?.path || g.done) return;
    const p = panes().find((x) => x.pane === pane && x.terminal === addr);
    if (!p || sessionsNow()[addr]?.id !== this.grId) { g.error = "This agent has changed meanwhile. Open the menu again."; cx.notify(); return; }
    g.done = true;
    restartWith(p, this.grId, g.info, [...g.info.flags, g.write ? "--allow-write" : "--allow-read", c.path]);
    closeOverlay(props().overlay);
  }
  renderGrant(t) {
    const g = this.gr, i = g.info, c = g.check, { addr } = props();
    const close = () => closeOverlay(props().overlay);
    const x = liveSessions().find((l) => l.a.address === addr);
    const busy = x?.status === "working" || x?.status === "shell";
    const had = (i?.flags || []).flatMap((f, n, all) => (/^--allow-(read|write)$/.test(f) ? [`${tilde(all[n + 1])}${f === "--allow-write" ? " (read and write)" : ""}`] : []));
    const ok = Boolean(i && !i.error && c?.path);
    const label = (s) => div().pt(6).text_size(11.5).text_color(t.dim).child(s);
    const pick = (id, text, on, fn) => h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(7).cursor_pointer().border_1()
      .border_color(on ? t.accent : t.border).text_size(12).text_color(on ? t.foreground : t.muted).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { fn(cx); cx.notify(); }).child(text);
    const blocked = i?.blocked || [];
    const says = c?.error || (c?.path ? `Opens ${c.dir ? "the folder and everything in it" : "this file"}: ${tilde(c.path)}` : "");
    return v_flex().size_full().bg(t.popover).p(20).gap(8).text_size(12.5).text_color(t.foreground)
      .on_key_down((e) => { if (e.key === "escape") close(); })
      .child(div().flex_none().text_size(15).font_semibold().child("Restart with sandbox access"))
      .child(div().flex_none().text_color(t.muted).child("The agent restarts here with the same conversation. The access ends when it does."))
      .child(v_flex().id("gr-body").flex_1().min_h(0).gap(6).overflow_y_scrollbar()
        .when(blocked.length > 0, (el) => el.child(label("Blocked lately"))
          .child(h_flex().gap(6).flex_wrap().children(blocked.map((b, n) => pick(`gr-b-${n}`, tilde(b), c?.path === b, (cx) => { this.grPath.set_value(b); this.checkGrant(cx); })))))
        .child(label("File or folder"))
        .child(Input.new(this.grPath).h(30).flex_none().px(8).rounded(7).border_1().border_color(c?.error ? t.blocked : t.border).bg(t.background).text_size(12.5).text_color(t.foreground))
        .when(Boolean(says), (el) => el.child(div().text_size(12).text_color(c?.error ? t.blocked : t.muted).child(says)))
        .when(Boolean(c?.note), (el) => el.child(div().text_size(12).text_color(t.blocked).child(c.note)))
        .child(h_flex().pt(4).gap(6)
          .child(pick("gr-r", "Read only", !g.write, () => { g.write = false; }))
          .child(pick("gr-w", "Read and write", g.write, () => { g.write = true; })))
        .when(had.length > 0, (el) => el.child(label(`Keeps from this run: ${had.join(", ")}`)))
        .when(busy, (el) => el.child(div().pt(4).text_size(12).text_color(t.blocked).child("It is still working: this stops its current turn."))))
      .child(h_flex().flex_none().gap(8).items_center().justify_end()
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.blocked).child(g.error || i?.error || ""))
        .child(textBtn(t, "gr-no", "Cancel", false, close, { h: 30, px: 14, tip: "Esc" }))
        .child(textBtn(t, "gr-yes", "Restart with access", true, (_e, cx) => this.doGrant(cx), { h: 30, px: 14, dim: !ok })));
  }

  // ------------------------------------------------------------- an ended conversation
  initPast(cx) {
    const { h } = props();
    this.features = {};   // resumeSession reads it (falls back to the shared feature list)
    this.pastText = null;
    this.pastErr = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      try {
        let text = await readTextFile(h.log);
        // a long conversation: its start (the task) and its last part (where it ended)
        const MAX = 160000, HEAD = 20000;
        if (text.length > MAX) {
          const cut = text.length - (MAX - HEAD);
          const tail = text.slice(cut);
          text = `${text.slice(0, HEAD)}\n\n---\n\n*… ${Math.round((cut - HEAD) / 1000)}k characters in the middle left out: "Log" opens all of it …*\n\n---\n\n${tail.slice(tail.indexOf("\n## ") + 1 || 0)}`;
        }
        this.pastText = text;
      } catch (e) {
        this.pastErr = "No readable log for this conversation.";
      }
      cx.notify();
    });
  }
  renderPast(t) {
    const { root, h, canResume } = props();
    const close = () => closeOverlay(props().overlay);
    const title = histTitle(h);
    const meta = [h.workstream || "", `${h.prompts || 0} prompt${h.prompts === 1 ? "" : "s"}`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "",
      h.last_active ? `ended ${ago(h.last_active, Date.now() / 1000)} ago` : "", h.id.slice(0, 8)].filter(Boolean).join(" · ");
    const body = this.pastText != null
      ? TextView.markdown(`past-${h.id}`, this.pastText).text_size(13)
      : div().text_size(12.5).text_color(t.dim).child(this.pastErr || "reading…");
    return v_flex().id("past").track_focus(this.handle).size_full().bg(t.background)
      .on_key_down((e) => { if (e.key === "escape") close(); else if (e.key === "enter" && canResume) { this.resumeSession(root, h); close(); } })
      .child(h_flex().flex_none().px(18).pt(14).pb(10).gap(10).items_center().border_b_1().border_color(t.border)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(15).font_semibold().text_color(t.foreground).child(title))
          .child(div().truncate().text_size(11.5).text_color(t.dim).child(meta)))
        .when(Boolean(canResume), (el) => el.child(textBtn(t, "past-resume", "Resume", true, () => { this.resumeSession(root, h); close(); },
          { tip: "Continue this conversation in a new agent of its workstream  ↩" })))
        .when(!canResume, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim)
          .tooltip(h.transcript_exists ? "It worked outside this project" : "Its transcript is gone: only this readable log is left").child("can't resume")))
        .child(textBtn(t, "past-del", "Delete…", false, () => { close(); askDelete({ id: h.id, title }); }, { tip: "Delete this conversation for good (asks first)" }))
        .child(textBtn(t, "past-log", "Log", false, () => openIn("Visual Studio Code", h.log), { tip: "Open the whole readable conversation in VS Code" }))
        .child(textBtn(t, "past-close", "Close", false, close, { tip: "Esc" })))
      .child(div().id("past-body").flex_1().min_h(0).px(22).py(14).overflow_y_scrollbar().child(body));
  }

  renderKeys(t) {
    const close = () => closeOverlay(props().overlay);
    const col = (groups) => v_flex().flex_1().min_w(0).gap(14).children(groups.map(([title, rows]) => v_flex().gap(1)
      .child(div().pb(4).text_size(11).font_medium().text_color(t.dim).child(title.toUpperCase()))
      .children(rows.map(([k, what]) => h_flex().h(22).gap(10).items_center()
        .child(div().w(92).flex_none().text_size(12).text_color(t.foreground).child(k))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(what))))));
    return v_flex().id("keys").track_focus(this.handle).size_full().p(20).gap(16).bg(t.popover)
      .on_key_down((e) => { if (e.key === "escape" || e.key === "enter") close(); })
      .child(h_flex().flex_none().items_center().child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Keys"))
        .child(textBtn(t, "keys-close", "Close", false, close, { h: 26, tip: "Esc" })))
      .child(h_flex().id("keys-body").flex_1().min_h(0).gap(28).items_start().overflow_y_scrollbar().child(col([KEYS[0], KEYS[1], KEYS[4]])).child(col(KEYS.slice(2, 4))));
  }
  // Enter does it, Esc doesn't
  renderConfirm(t) {
    const p = props() || {};
    const close = () => closeOverlay(props().overlay);
    const yes = () => { close(); run(p.command, {}); };
    return v_flex().id("ask").track_focus(this.handle).size_full().p(18).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => { if (e.key === "enter") yes(); else if (e.key === "escape") close(); else return; cx.stop_propagation(); })
      .child(div().flex_none().text_size(15).font_semibold().text_color(t.foreground).child(p.title || "Are you sure?"))
      .child(div().id("ask-detail").flex_1().min_h(0).overflow_y_scrollbar().text_color(t.muted).child(p.detail || ""))
      .child(h_flex().flex_none().justify_end().gap(8)
        .child(textBtn(t, "ask-no", "Cancel", false, close, { h: 30, px: 14, tip: "Esc" }))
        .child(h_flex().id("ask-yes").h(30).px(14).flex_none().items_center().rounded(7).cursor_pointer().text_size(12.5).font_medium()
          .bg(red(t)).text_color("#1c1c1f").hover((s) => s.opacity(0.9)).tooltip("Enter").on_click(yes).child(p.yes || "Confirm")));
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
          .text_color(it.danger ? red(t) : t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click(() => choose(it))
          .child(svg(ICON(it.icon || "terminal")).size(14).flex_none().text_color(it.danger ? red(t) : t.muted))
          .child(div().flex_1().truncate().child(it.label))
          .when(Boolean(it.keys), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(it.keys || "")));
      }));
  }

  renderOverview(t) {
    const ws = shared("pqmux.ws");
    if (!ws) return v_flex().size_full().items_center().justify_center().text_size(13).text_color(t.muted).child("Pick a workstream");
    const o = this.ov[ws.path];
    const now = this.now;
    if (o?.missing) {
      this.keys_ = null;
      return v_flex().size_full().items_center().justify_center().gap(8)
        .child(div().text_size(13).text_color(t.muted).child(`${ws.path.replace(home(), "~")} is gone`))
        .child(div().text_size(12).text_color(t.dim).child("Its folder was deleted or moved outside this app."))
        .when(wsPanes(ws).length > 0, (el) => el.child(textBtn(t, "ov-gone", "Close its agents and terminals", false, () => closeAllIn(ws))));
    }
    // pictures: shown at their size (retina screenshots at half), at most maxW wide; click opens the file
    const picture = (x, id, maxW) => {
      const w0 = x.w >= 1400 ? x.w / 2 : x.w;
      const w = Math.max(16, Math.min(maxW, w0)), h = Math.round(w * x.h / x.w);
      return div().id(id).flex_none().w(w).h(h).rounded(6).overflow_hidden().border_1().border_color(t.border).cursor_pointer()
        .tooltip(`${x.alt || x.name} · ${x.w}×${x.h} · click to open`)
        .on_click(() => openIn(null, `${home()}/.config/herdr-app/${x.src}`))
        .child(image(x.src).w(w).h(h));
    };
    const inReadme = new Set((o?.readme_parts || []).filter((p) => p.img).map((p) => p.img.src));
    const shots = (o?.shots || []).filter((x) => !inReadme.has(x.src));
    const section = (title, extra) => h_flex().pt(18).pb(6).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title).when(extra != null, (el) => el.child(extra));
    const btn = (id, label, solid, fn, tip) => textBtn(t, id, label, solid, fn, { tip });
    const short = tilde(ws.path);

    // scripts, grouped
    const groups = {};
    for (const sc of o?.scripts || []) (groups[sc.group] = groups[sc.group] || []).push(sc);
    // each script's latest run in this workstream: running (a click shows it) or how it ended
    const procs = shared("pqmux.procs") || {};
    const panesHere = allPanes().filter((p) => p.cwd && within(p.cwd, ws.path));
    const lastRun = (sc) => panesHere.map((p) => ({ p, e: procs[p.pane] })).filter((r) => r.e?.cmd === sc.cmd)
      .sort((a, b) => b.e.at - a.e.at)[0];
    const pinnedHere = (p) => isPinned(p.terminal);
    // rows the arrow keys walk (scripts, then sessions); Enter runs the first button
    const rows = [];
    const keyRow = (el, run_) => {
      const on = this.cur[ws.path] === rows.length;
      const r = el.flex_none().when(on, (e) => e.relative().bg(t.selected).child(div().absolute().left(0).top(5).w(3).h(18).rounded(2).bg(t.accent)));
      rows.push({ el: r, run: run_ });
      return r;
    };
    const sbtn = (id, label, fn, tip) => textBtn(t, id, label, false, fn, { tip, h: 24, px: 10, size: 12 });
    const tight = (this.paneW || 9999) < 760;   // no room for the command and whose terminal it is
    const scriptRow = (g, sc, i) => {
      const run_ = lastRun(sc);
      const going = Boolean(run_) && run_.e.exit == null;
      const [mk, col] = run_ ? procState(t, run_.e) : ["", t.dim];
      const show = () => {
        if (!pinnedHere(run_.p) && run_.p.tab === shownTab()?.id) { showBeside(run_.p.tab, run_.p.terminal); return; }
        setShared("pqmux.view", "terminal"); showShell(run_.p.tab, run_.p.terminal);
      };
      const runIt = () => runScript(ws, sc.name, sc.cmd);
      // the glyph is the state, as in the tree (▶ running, ✓ done, ✗ failed); Run is a button
      return keyRow(h_flex().id(`ov-s-${g}-${i}`).h(28).px(8).gap(10).items_center().rounded(6)
        .hover((s) => s.bg(t.hover)).tooltip(sc.cmd)
        .child(h_flex().w(14).flex_none().justify_center().text_size(11).text_color(col).child(mk.slice(0, 1)))
        .child(div().map((el) => (tight ? el.flex_1().min_w(60) : el.w(180).flex_none())).truncate().text_size(12.5).text_color(t.foreground).child(sc.name))
        .when(Boolean(run_) || !tight, (el) => el.child(div().w(64).flex_none().text_size(11.5).text_color(col)
          .child(!run_ ? "" : going ? "running" : procEnd(run_.e))))
        // fixed slots: the states and the times line up
        .when(!tight, (el) => el.child(div().w(130).flex_none().truncate().text_size(11.5).text_color(t.dim)
          .child(!run_ ? "" : [going ? "" : `${ago(run_.e.at / 1000, now)} ago`, pinnedHere(run_.p) ? "pinned" : "",
            (() => { const tp = tabPanes(run_.p.tab); return isDetachedKey(tp.keyOf(run_.p)) ? "detached" : "agent's"; })()].filter(Boolean).join(" · "))))
        // the buttons in a fixed slot so the status column lines up
        .child(h_flex().w(140).flex_none().gap(6).when(tight, (el) => el.justify_end())
          .when(!going, (el) => el.child(sbtn(`ov-sr-${g}-${i}`, run_ ? "Run again" : "Run", runIt, `Runs in the terminals column: ${sc.cmd}`)))
          .when(going, (el) => el.child(sbtn(`ov-sx-${g}-${i}`, "Stop", () => stopProc(run_.p), "Ctrl-C in its terminal")))
          .when(Boolean(run_), (el) => el.child(sbtn(`ov-ss-${g}-${i}`, "Show", show))))
        .when(!tight, (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).font_family("Menlo").child(sc.cmd))), going ? show : runIt);
    };
    const scriptRows = Object.entries(groups).flatMap(([g, list]) => [div().flex_none().pt(6).pb(2).text_size(11).text_color(t.dim).child(g),
      ...list.map((sc, i) => scriptRow(g, sc, i))]);

    // this workstream's past sessions
    const ids = liveIds();
    const hist = (this.history[ws.root] || []).filter((h) => (h.workstream || "main") === ws.name)
      .map((h) => ({ ...h, live: ids.has(h.id) }));
    const hereLive = liveSessions().filter((x) => within(x.cwd, ws.path));
    // an open session: where it is (its number in the AGENTS lane)
    const openWhere = (h) => {
      const x = hereLive.find((l) => l.s?.id === h.id);
      const i = x ? tabPanes(x.a.tab).agents.findIndex((p) => p.pane === x.a.pane) : -1;
      return i >= 0 ? `open · tab ${i + 1}` : "open";
    };
    const ended = hist.filter((h) => !h.live);   // the open ones are the tabs above
    const histRows = ended.slice(0, 12).map((h) => {
      const id = h.id.slice(0, 8);
      const canResume = h.transcript_exists && (h.cwds || []).some((c) => within(c, ws.path));
      const show = hereLive.find((l) => l.s?.id === h.id);
      return keyRow(h_flex().id(`ov-h-${id}`).px(8).py(5).gap(10).items_center().rounded(6).hover((s) => s.bg(t.hover))
        .tooltip(`${h.first_prompt || ""}`.slice(0, 400))
        .child(h.live ? mark(t, hereLive.find((x) => x.s?.id === h.id)?.status || "idle") : h_flex().w(14).flex_none().justify_center().child(div().size(7).rounded_full().bg(t.border)))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12.5).text_color(t.foreground).child(histTitle(h)))
          .child(div().truncate().text_size(11).text_color(t.dim)
            .child([h.last_active ? `${ago(h.last_active, now)} ago` : "", `${h.prompts || 0} prompt${h.prompts === 1 ? "" : "s"}`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "", (h.branches || []).filter((b) => b !== ws.branch).join(", "), h.live ? openWhere(h) : ""].filter(Boolean).join(" · "))))
        .when(canResume && !h.live, (el) => el.child(btn(`ov-hr-${id}`, "Resume", false, () => this.resumeSession(ws.root, h))))
        .when(h.live && hereLive.some((l) => l.s?.id === h.id), (el) => el.child(btn(`ov-ho-${id}`, "Show", false, () => jumpTo(hereLive.find((l) => l.s?.id === h.id)))))
        .child(btn(`ov-hl-${id}`, "Log", false, () => openIn("Visual Studio Code", h.log)))
        .child(h_flex().w(52).flex_none().when(!h.live, (el) => el.child(linkBtn(t, `ov-hd-${id}`, "Delete…", "Delete this conversation for good (asks first)", () => askDelete({ id: h.id, title: histTitle(h) }))))),
        () => (show ? jumpTo(show) : h.live ? null : canResume ? this.resumeSession(ws.root, h) : openIn("Visual Studio Code", h.log)));
    });

    // nobody worked on it yet: its saved task is the first message
    const firstTask = !hereLive.length && this.history[ws.root] && !hist.length && ws.task ? ws.task : null;
    const setupRun = o?.setup ? lastRun({ cmd: o.setup }) : null;
    // flat children of the scroll area: the arrow keys scroll to a row by its index
    const kids = [];
    const page = { child(c) { kids.push(c); return page; }, children(cs) { kids.push(...cs); return page; }, when(c, f) { if (c) f(page); return page; } };
    page
      .child(h_flex().pt(16).gap(10).items_center()
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child(ws.name))
        .child(div().text_size(12).text_color(t.dim).child(`${base(ws.root)} · ${ws.branch || ""}`)))
      .child(div().pt(2).text_size(11.5).text_color(t.dim).child(short))
      .when(Boolean(ws.task), (el) => el.child(div().pt(8).text_size(13).text_color(t.foreground).child(`Task: ${ws.task}`)))
      .when(Boolean(ws.ports), (el) => el.child(div().pt(4).text_size(11.5).text_color(t.dim)
        .child(`Ports ${ws.ports}–${ws.ports + 9}: PORT=${ws.ports} and its own COMPOSE_PROJECT_NAME in this workstream's agents and terminals`)))
      .child(h_flex().pt(12).gap(8).flex_wrap()
        .when(!hereLive.length, (el) => el.child(btn("ov-agent", firstTask ? "New agent with the task" : "New agent", true, () => launchIn(ws, "agent", null, firstTask), "A new Claude Code agent in this workstream"))
          .child(btn("ov-term", "+ terminal", false, () => newDetached(ws), "A new terminal in this workstream that belongs to no agent")))
        .when(Boolean(o?.setup), (el) => el.child(
          setupRun?.e.exit === 0 ? linkBtn(t, "ov-setup", "setup ✓ · run again", o.setup, () => runScript(ws, "setup", o.setup), 12).h(28)
            : setupRun && setupRun.e.exit == null ? div().h(28).px(7).flex().items_center().text_size(12).text_color(t.dim).child("setting up…")
              : btn("ov-setup", `Set up: ${o?.setup}`, false, () => runScript(ws, "setup", o.setup), "Install dependencies in a terminal")))
        .when(Boolean(o?.web?.url), (el) => el.child(btn("ov-web", `${o.web.host === "github.com" ? "GitHub" : o.web.host === "gitlab.com" ? "GitLab" : o.web.host} ↗`, false,
          () => openIn(null, ws.main ? o.web.url : `${o.web.url}/tree/${ws.branch}`),
          ws.main ? `Open ${o.web.url} in the browser` : `Open the ${ws.branch} branch on ${o.web.host} (once pushed)`))))
      .when(Boolean(o?.agent_docs?.length), (el) => el.child(div().pt(8).text_size(11.5).text_color(t.dim).child(`Agent instructions: ${o.agent_docs.join(", ")}`)))
      .child(section("Scripts", `${(o?.scripts || []).length} · ↑↓ ↩`))
      .when(!o, (el) => el.child(div().text_size(12).text_color(t.dim).child("looking…")))
      .when(Boolean(o) && !(o.scripts || []).length, (el) => el.child(div().text_size(12).text_color(t.dim)
        .child("No scripts found (package.json, Makefile, justfile, Taskfile, pyproject, deno, cargo, go, compose, scripts/).")))
      .children(scriptRows)
      .when(ended.length > 0, (el) => el.child(section("Ended sessions", String(ended.length))))
      .children(histRows)
      .when(Boolean(o?.handoff), (el) => el
        .child(section("Handoff", `${o.handoff.auto ? "automatic" : "by an agent"} · ${ago(o.handoff.mtime, now)} ago`))
        .child(h_flex().gap(8).pb(6)
          .child(btn("ov-ho-ask", "Ask agent for a new one", false, () => sendToAgent(ws, "/handoff", false), "Types /handoff into this workstream's agent: it writes decisions, failures and next steps"))
          .child(btn("ov-ho-open", "Open", false, () => openIn("Visual Studio Code", o.handoff.path))))
        .child(div().p(14).rounded(8).bg(t.surface).border_1().border_color(t.border)
          .child(TextView.markdown(`ov-ho-${o.handoff.path}`, o.handoff.text).text_size(12.5))))
      .when(Boolean(o && !o.handoff), (el) => el.child(h_flex().pt(14).gap(4).items_center().text_size(12).text_color(t.dim)
        .child(div().tooltip("What the next session here should know. One is written automatically when a session ends.").child("No handoff note yet"))
        .when(hereLive.length > 0, (e2) => e2.child(linkBtn(t, "ov-ho-ask", "Ask the agent for one", "Types /handoff into this workstream's agent", () => sendToAgent(ws, "/handoff", false), 12)))))
      .when(shots.length > 0, (el) => el.child(section("Screenshots", shots.map((x) => x.name).join(", ")))
        .child(v_flex().gap(10).pb(6).children(shots.map((x, i) => picture(x, `ov-shot-${i}`, 760)))))
      .child(section("README", o?.readme_path ? base(o.readme_path) : null))
      .when(Boolean(o?.readme), (el) => el.child(v_flex().p(16).gap(8).rounded(8).bg(t.surface).border_1().border_color(t.border)
        .children((o.readme_parts?.length ? o.readme_parts : [{ md: o.readme }]).map((part, i) => part.img
          ? picture(part.img, `ov-rimg-${i}`, 720)
          : TextView.markdown(`ov-readme-${ws.path}-${i}`, part.md).text_size(13)))))
      .when(Boolean(o) && !o.readme, (el) => el.child(div().text_size(12).text_color(t.dim).child("No README.")));
    this.keys_ = { path: ws.path, rows: rows.map((r) => ({ at: kids.indexOf(r.el), run: r.run })).filter((r) => r.at >= 0) };
    // one readable column, however wide the pane
    return v_flex().id("ov-scroll").size_full().pl(24).pr(Math.max(24, (this.paneW || 0) - 944)).pb(24).track_scroll(this.kScroll).overflow_y_scrollbar().children(kids);
  }

  // ---------------------------------------------------------------- review
  // The workstream's branch against its base: files, a file's diff, comments on lines, then one
  // message to the workstream's agent with all comments. Plus reviewer agent, merge, PR, finish.
  saveComments() { setShared("pqmux.comments", JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(this.comments).filter(([, l]) => l.length))))); }
  // the comment being written: kept when there is text (Enter, another line, another file)
  keepComment() {
    const c = this.commenting, text = this.cinput?.value().trim();
    this.commenting = null;
    if (!c || !text) return;
    const { path, ...rest } = c;
    (this.comments[path] = this.comments[path] || []).push({ ...rest, text });
    this.saveComments();
  }
  renderReview(t, cx) {
    const ws = shared("pqmux.ws");
    const center = (msg) => v_flex().size_full().items_center().justify_center().gap(6).text_size(13).text_color(t.muted).child(msg);
    if (!ws) return center("Pick a workstream");
    if (ws.gone) return center(`The folder of ${ws.name} is gone.`);
    if (this.commenting && this.commenting.path !== ws.path) this.keepComment();
    const r = this.rv[ws.path];
    const d = r?.data;
    if (!d) return center("reading changes…");
    if (d.error) return center(d.error);
    this.sel = this.sel || {};
    const files = d.files || [];
    const sel = this.sel[ws.path] && files.some((f) => f.file === this.sel[ws.path]) ? this.sel[ws.path] : null;
    const comments = (this.comments[ws.path] = this.comments[ws.path] || []);
    const btn = (id, label, solid, fn, tip) => textBtn(t, id, label, solid, fn, { tip, h: 26, px: 10, size: 12 });
    const pick = (file) => (_e, cx) => {
      this.keepComment(); this.sel[ws.path] = file; this.cur[ws.path] = null; cx.notify();
      cx.spawn(async (cx) => { await this.loadDiff(ws, file); cx.notify(); });
    };
    const send = (_e, cx) => {
      this.keepComment();
      const lines = comments.map((c, i) => `${i + 1}. ${c.old ? `${c.file}, line removed near ${c.line}` : `${c.file}:${c.line}`} \`${c.code.trim().slice(0, 120)}\`\n   ${c.text}`);
      const msg = `Review comments on ${ws.main ? "the uncommitted changes" : `${ws.branch} (against ${ws.base || "main"})`}:\n${lines.join("\n")}\nAddress each one, then say what you changed.`;
      cx.spawn(async (cx) => { if (await sendToAgent(ws, msg)) { this.comments[ws.path] = []; this.saveComments(); cx.notify(); } });
    };

    const fileRows = files.map((f) => fileRow(t, f, `rv-f-${f.file}`, f.file === sel, pick(f.file), { commented: comments.some((c) => c.file === f.file), max: 24 }));

    // the selected file's diff, line by line; click a line to comment on it
    const rows = [], lines = [];   // lines: those that take a comment, for the arrow keys
    const comment = (l) => {
      if (this.commenting?.key === l.key) return;
      this.keepComment();
      this.cur[ws.path] = l.n;
      this.commenting = { path: ws.path, file: sel, line: l.line, old: l.old, code: l.code, key: l.key };
      this.cinput = InputState.new({ value: "" });
      this.cinput.on("submit", (_e, cx) => { this.keepComment(); this.handle.focus(); cx.notify(); });
      this.cinput.on("change", (_e, cx) => cx.notify());
      this.cinput.focus();
    };
    const text = sel ? this.diffs[ws.path]?.[sel] : null;
    if (sel && text == null) rows.push(div().p(12).text_size(12).text_color(t.dim).child("loading diff…"));
    if (text != null) {
      let n = 0, count = 0, inHunk = false;
      for (const l of text.split("\n")) {
        if (count++ > 3000) { rows.push(div().p(8).text_size(11.5).text_color(t.dim).child("… diff cut at 3000 lines; open the file in VS Code for the rest")); break; }
        // file headers come before a file's first @@; inside a hunk "--- x" is a removed "-- x"
        if (l.startsWith("diff --git")) { inHunk = false; continue; }
        if (l.startsWith("@@")) inHunk = true;
        if (!inHunk && /^(index |--- |\+\+\+ |new file|deleted file|similarity|rename|old mode|new mode|Binary files)/.test(l)) continue;
        let kind = "ctx", line = null, body = l.slice(1);
        if (l.startsWith("@@")) { const m = /\+(\d+)/.exec(l); n = m ? +m[1] : n; kind = "hunk"; body = l; }
        else if (l.startsWith("+")) { kind = "add"; line = n++; }
        else if (l.startsWith("-")) { kind = "del"; }
        else if (l.startsWith(" ")) { line = n++; }
        else if (!l) continue;
        else { kind = "hunk"; body = l; }
        const bg = kind === "add" ? "#32d74b1f" : kind === "del" ? "#ff453a1f" : kind === "hunk" ? t.surface : null;
        const old = kind === "del", can = line != null || old;
        const key = old ? `${sel}:-${n}:${body}` : `${sel}:${line}`;
        const me = { n: lines.length, at: rows.length, line: old ? n : line, old, code: body, key, run: () => comment(me) };
        if (can) lines.push(me);
        const row = h_flex().id(`rv-l-${count}`).min_h(19).flex_none().items_start().when(Boolean(bg), (el) => el.bg(bg))
          .when(can, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click((_e, cx) => { comment(me); cx.notify(); }))
          .when(can && this.cur[ws.path] === me.n, (el) => el.relative().bg(t.selected).child(div().absolute().left(0).top(0).w(3).h_full().bg(t.accent)))
          .child(div().w(46).flex_none().pr(8).text_right().text_size(11).text_color(t.dim).font_family("Menlo").child(line != null ? String(line) : ""))
          .child(div().w(12).flex_none().text_size(12).font_family("Menlo").text_color(kind === "add" ? t.done : kind === "del" ? t.ansi1 || "#e5534b" : t.dim)
            .child(kind === "add" ? "+" : kind === "del" ? "−" : ""))
          .child(div().flex_1().min_w(0).text_size(12).font_family("Menlo").whitespace_normal()
            .text_color(kind === "hunk" ? t.dim : t.foreground).child(body.replace(/\t/g, "    ") || " "));
        rows.push(row);
        comments.forEach((c, i) => {
          if ((c.key || `${c.file}:${c.line}`) !== key) return;
          rows.push(h_flex().mx(58).my(3).px(10).py(6).gap(8).flex_none().items_start().rounded(7).bg(t.raised).border_1().border_color(t.accent)
            .child(div().flex_1().text_size(12).text_color(t.foreground).child(c.text))
            .child(div().id(`rv-cx-${i}`).w(24).h(24).flex_none().flex().items_center().justify_center().rounded(5).text_size(14).text_color(t.dim).cursor_pointer().hover((st) => st.text_color(t.foreground))
              .on_click((_e, cx) => { comments.splice(i, 1); this.saveComments(); cx.notify(); }).child("×")));
        });
        if (can && this.commenting?.key === key) {
          rows.push(v_flex().on_key_down((e, cx) => { if (e.key === "escape") { this.commenting = null; this.handle.focus(); cx.stop_propagation(); cx.notify(); } }).mx(58).my(3).gap(3).flex_none()
            .child(Input.new(this.cinput).h(30).px(8).rounded(7).border_1().border_color(t.accent).bg(t.background).text_size(12.5).text_color(t.foreground))
            .child(div().text_size(11).text_color(t.dim).child("Enter or another line keeps it · Esc discards it")));
        }
      }
    }

    const nCom = comments.length + (this.commenting && this.cinput?.value().trim() ? 1 : 0);   // the one being written goes along
    const ahead = (d.commits || []).length;
    const ask = shared("pqmux.mergeask");
    const risk = ask?.what === "pushmain" ? { dirty: false, busy: 0 } : mergeRisk(ws, d.dirty);
    const what = ask?.what || "merge";
    const asking = ask?.path === ws.path && Date.now() - ask.at < 600000 && (what === "finish" ? risk.dirty : what === "pushmain" || ahead > 0);
    const commitFirst = () => { setShared("pqmux.mergeask", null); sendToAgent(ws, "Commit your uncommitted changes on this branch with a clear message. Don't push or merge."); };
    const goOn = () => (what === "pushmain" ? pushMain(ws) : what === "pr" ? prWs(ws) : mergeWs(ws));
    const bar = () => h_flex().px(10).py(6).gap(8).items_center().flex_wrap().rounded(7).bg(t.raised).border_1().border_color(t.blocked);
    const pr = prOf(ws.root, ws.branch), prOpen = pr?.state === "OPEN", prc = pr ? prChip(t, pr) : null;
    const ghErr = (shared("pqmux.prs") || {})[ws.root]?.failed, ghAt = (shared("pqmux.prs") || {})[ws.root]?.at;
    const mg = d.merging, fail = mg ? null : failedGit(ws);
    const mgF = mg && !mg.mine && mg.branch && shared("pqmux.featlist")?.root === ws.root ? shared("pqmux.featlist").list.find((f) => f.branch === mg.branch) : null;
    const mgWs = mgF ? wsOf(ws.root, mgF) : null;
    const mgFiles = (mg?.files || []).map((f) => f.split("/").pop()), mgText = mgFiles.slice(0, 3).join(", ") + (mgFiles.length > 3 ? ` +${mgFiles.length - 3}` : "");
    // merged a moment ago: the workstream list learns it some seconds later
    const merged = ws.stage === "merged" || (!ahead && !d.dirty && Object.values(shared("pqmux.procs") || {}).some((e) => e.ws?.path === ws.path && e.name === "merge" && e.exit === 0));
    const need = prOpen && !merged ? prAttention([ws.root]).find((q) => q.pr.number === pr.number) : null;
    const anyway = risk.dirty || (what === "merge" && (risk.busy || need?.key.endsWith("ci")));
    const quiet = asking && !mg;   // a question shows: only its answer is blue
    const mainAhead = merged || ws.main ? toPush(ws.root) : 0;
    const canPush = ahead > 0 && ws.stage !== "merged";
    this.keys_ = { path: ws.path, rows: lines, files: files.map((f) => f.file), sel, pick, send, nCom, asking: asking && !mg, primary: risk.dirty ? commitFirst : goOn, canPush, canMerge: canPush && !mg };
    return v_flex().size_full().min_h(0).text_size(13)
      .child(v_flex().px(16).pt(12).pb(8).gap(6).flex_none()
        .child(h_flex().gap(10).items_center()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(ws.name))
          .child(div().text_size(12).text_color(t.dim).child(ws.main ? `uncommitted changes · ${files.length} file${files.length === 1 ? "" : "s"}${pushText(mainAhead)}` : `${ws.branch} vs ${ws.base || "main"} · ${ahead} commit${ahead === 1 ? "" : "s"} · ${files.length} file${files.length === 1 ? "" : "s"}${d.dirty ? " · uncommitted changes included" : ""}`))
          .when(Boolean(prc), (el) => el.child(div().id("rv-prchip").flex_none().h(22).px(7).flex().items_center().rounded(5).bg(t.raised).text_size(11.5).text_color(prc[1])
            .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(`${prc[2]}\nclick: open on GitHub`).on_click(() => { if (pr.url) openIn(null, pr.url); }).child(prc[0])))
          .when(Boolean(ghErr), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim)
            .child(ghErr === "login" ? "gh is not logged in: gh auth login" : `GitHub not reachable${ghAt ? ` · last checked ${ago(ghAt / 1000, Date.now() / 1000)} ago` : ""}`))))
        .when(Boolean(ws.task), (el) => el.child(div().truncate().text_size(12).text_color(t.muted).child(`Task: ${ws.task}`)))
        .child(h_flex().gap(6).flex_wrap()
          .when(nCom > 0, (el) => el.child(btn("rv-send", `Send ${nCom} comment${nCom === 1 ? "" : "s"} to agent  ⌘↩`, !quiet,
            send, "All comments as one message to this workstream's agent (starts one if none runs)  ⌘↩")))
          .when(merged, (el) => el.child(btn("rv-finish", "Finish: remove worktree", !comments.length && !quiet, () => (d.dirty ? askInReview(ws, "finish") : askRemove(ws, true)), "Remove the worktree and delete the merged branch")))
          .when(mainAhead > 0, (el) => el.child(btn("rv-pushmain", `Push ${ws.main ? ws.branch || "main" : ws.base || "main"} ↑${mainAhead}`, false, () => askInReview(ws, "pushmain"), "git push in the main checkout")))
          .child(btn("rv-ask", "Ask an agent to review", false, () => askReviewer(ws), "A new agent reads the diff and reports findings; it doesn't edit"))
          .when(ahead > 0 && ws.stage !== "merged", (el) => el
            .when(!mg, (e2) => e2.child(btn("rv-merge", `Merge into ${ws.base || "main"}`, false, () => askMerge(ws), "Runs git merge in the main checkout, in a terminal beside this view  (m)")))
            .child(btn("rv-pr", prOpen ? `Push to #${pr.number}` : "Push + PR", false, () => askPr(ws), prOpen ? "git push: the pull request gets the new commits  (p)" : "git push, then gh pr create --fill  (p)")))
          .when(Boolean(need), (el) => el.child(isFixing(need) ? div().h(26).px(6).flex().items_center().text_size(12).text_color(t.dim).child("agent is fixing")
            : btn("rv-fix", need.key.endsWith("ci") ? "Ask agent to fix CI" : "Ask agent to address the review", !comments.length && !quiet && !mg, () => askFix(need), need.why)))
          .when(!nCom && files.length > 0, (el) => el.child(div().h(28).px(4).flex().items_center().text_size(12).text_color(t.dim).child("Click a line to comment, or ↑↓ line · ←→ file · ↩ comment · ⌘↩ send"))))
        .when(Boolean(mg), (el) => el.child(bar()
          .child(div().text_size(12).text_color(t.foreground).child(!mg.mine ? `${ws.base || "main"} is in the middle of merging ${mg.branch || "another branch"}: finish or undo that first`
            : mg.files.length ? `Merge stopped: conflicts in ${mgText}. ${ws.base || "main"} is half merged.` : `Merge not finished: ${ws.base || "main"} waits for its commit.`))
          .when(Boolean(mgWs), (e2) => e2.child(btn("rv-mgother", `Show ${mgWs?.name}`, true, () => openWsView(mgWs, "review"))))
          // the agent resolves them on its own branch: it can't reach the main checkout (sandbox)
          .when(mg.mine, (e2) => e2
            .child(btn("rv-mgask", "Undo, ask agent to resolve", true, () => { undoMerge(ws).then((ok) => { if (ok) sendToAgent(ws, `Merging this branch into ${ws.base || "main"} conflicts in: ${mg.files.join(", ")}. Merge ${ws.base || "main"} into this branch, resolve the conflicts, check that it works and commit. Don't push.`); }); },
              `Undoes the merge in ${ws.base || "main"}; the agent merges ${ws.base || "main"} into this branch, then you merge again`))
            .child(btn("rv-mgundo", "Undo merge", false, () => { undoMerge(ws); }, "git merge --abort in the main checkout")))
          .when(Boolean(failedGit(ws)), (e2) => e2.child(btn("rv-mgshow", "Show output", false, () => { const f = failedGit(ws); if (f) showBeside(f.p.tab, f.p.terminal); })))))
        .when(Boolean(fail), (el) => el.child(bar()
          .child(div().text_size(12).text_color(t.foreground).child(`${fail.e.name[0].toUpperCase()}${fail.e.name.slice(1)} failed (exit ${fail.e.exit})`))
          .child(btn("rv-fagain", "Try again", true, () => runScript(ws, fail.e.name, fail.e.cmd)))
          .when(/^push/.test(fail.e.name) && fail.e.name !== "push main", (e2) => e2.child(btn("rv-fask", "Ask agent", false, () => { dismissGit(fail.e); sendToAgent(ws, "Pushing this branch failed. Find out why (try git push), fix it and push. Never force-push."); })))
          .child(btn("rv-fshow", "Show output", false, () => showBeside(fail.p.tab, fail.p.terminal)))
          .child(btn("rv-fx", "Dismiss", false, () => dismissGit(fail.e)))))
        .when(asking && !mg, (el) => el.child(bar()
          .child(div().text_size(12).text_color(t.foreground).child([risk.dirty ? { merge: "Uncommitted changes won't be merged", pr: "Uncommitted changes won't be pushed", finish: `Can't remove ${ws.name} yet: its uncommitted changes would be lost` }[what] : "",
            need?.key.endsWith("ci") && what === "merge" ? `CI is red on #${pr.number}` : "",
            risk.busy && what === "merge" ? `${risk.busy} agent${risk.busy > 1 ? "s are" : " is"} still working` : ""].filter(Boolean).join(" · ") || (what === "pushmain" ? `Push ${ws.main ? ws.branch || "main" : ws.base || "main"} to its remote? ${mainAhead} commit${mainAhead === 1 ? "" : "s"}` : what === "merge" ? `Merge ${ws.branch} into ${ws.base || "main"}?` : `Push ${ws.branch}?`)))
          .child(btn("rv-mcancel", what === "finish" ? "Keep worktree" : "Cancel", false, () => setShared("pqmux.mergeask", null)))
          .when(what !== "finish", (e2) => e2.child(btn("rv-manyway", `${what === "merge" ? "Merge" : "Push"}${anyway ? " anyway" : ""}`, !risk.dirty, goOn, "The commits only")))
          .when(risk.dirty, (e2) => e2.child(btn("rv-mcommit", what === "finish" ? "Ask agent to commit first" : "Ask agent to commit", true, commitFirst, "The workstream's agent commits what is left")))
          .child(div().text_size(11.5).text_color(t.dim).child(`↩ ${risk.dirty ? "Ask agent to commit" : what === "merge" ? "Merge" : "Push"} · Esc`)))))
      .child(h_flex().flex_1().min_h(0).border_t_1().border_color(t.border)
        .child(v_flex().id("rv-files").w(240).flex_none().p(6).gap(1).border_r_1().border_color(t.border).overflow_y_scrollbar()
          .when(!files.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(merged ? `Merged into ${ws.base || "main"}. Nothing left to review.` : ws.main ? "No uncommitted changes" : "No changes against the base yet.")))
          .children(fileRows)
          .when(ahead > 0, (el) => el.child(div().pt(12).px(8).pb(4).text_size(11).font_medium().text_color(t.dim).child("Commits"))
            .children((d.commits || []).map((c) => div().px(8).py(1).truncate().text_size(11.5).text_color(t.muted).child(`${c.sha} ${c.subject}`)))))
        .child(v_flex().id("rv-diff").flex_1().min_w(0).py(6).track_scroll(this.kScroll).overflow_y_scrollbar()
          .when(!sel, (el) => el.child(div().p(16).text_size(12.5).text_color(t.dim).child(files.length ? "Pick a file on the left." : "")))
          .children(rows)));
  }

  renderEmptyProject(t) {
    const root = shared("pqmux.project");
    if (noProjects()) return this.renderNoProjects(t);
    const uw = unopenedWs(shownTab());
    if (uw) {
      return v_flex().size_full().items_center().justify_center().gap(10)
        .child(div().text_size(13).text_color(t.muted).child(`No agent or terminal in ${uw.name} yet`))
        .child(h_flex().gap(8)
          .child(textBtn(t, "cp-uw-agent", uw.task && uw.stage === "new" ? "New agent with the task" : "New agent", true, () => launchIn(uw, "agent", null, uw.stage === "new" ? uw.task : null)))
          .child(textBtn(t, "cp-uw-term", "New terminal", false, () => { setShared("pqmux.view", "terminal"); launchIn(uw, "terminal"); })));
    }
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child(root ? `Nothing open in ${base(root)}` : "Pick a project"))
      .when(Boolean(root), (el) => el.child(h_flex().gap(8)
        .child(textBtn(t, "cp-ep-agent", "New agent in main", true, () => { setShared("pqmux.view", "agent"); startTab("agent", { root, name: "main", folder: root, argv: claudeArgv() }); }))
        .child(textBtn(t, "cp-ep-term", "New terminal", false, () => { setShared("pqmux.view", "terminal"); startTab("terminal", { root, name: "main", folder: root }); }))))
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
      if (await hcSend(x.a.address, text)) notify({ title: "Queued", body: text.slice(0, 120), timeout: 2500 });
    });
  }
  renderWaiting(t) {
    const x = this.waitingAgent();
    const s = x?.s || {};
    const a = x && s.id === this.actFor ? this.act : null;
    const now = Date.now() / 1000;
    const since = a?.prompt?.at ? dur(Math.max(0, now - a.prompt.at)) : null;
    const label = (txt) => div().text_size(11).font_medium().text_color(t.dim).child(txt);
    const btn = (id, txt, primary, fn, tip) => textBtn(t, id, txt, primary, fn, { tip, h: 26, px: 11, size: 12 });
    const live = () => {
      if (!x) return;
      setWatch(x.a.address, true);
      selectChild(childFor("agent", tabPanes(x.a.tab), { agent: x.a.address }));
      run("agent.focus", { terminal: x.a.address });
    };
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
          .child(label("ITS LATEST WORDS"))
          .child(div().text_size(12.5).text_color(t.muted).child(a.said))))
        // talk to it, or watch
        .child(v_flex().gap(10).pt(4)
          .child(h_flex().h(34).px(10).rounded(8).border_1().border_color(t.border).items_center()
            .child(Input.new(this.msg).flex_1().text_size(12.5).text_color(t.foreground)))
          .child(h_flex().gap(8).items_center()
            .child(btn("wt-live", "Show live", true, live, "Watch the transcript until it finishes"))
            .child(btn("wt-never", "Always show live", false, () => { setShared("pqmux.waitcard", false); live(); }, "Turn the waiting card off (back on from the agent bar)"))
            .child(div().flex_1())
            .child(div().text_size(11.5).text_color(t.dim).child("switches to the agent when it finishes or asks you")))));
  }

  renderNoProjects(t) {
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child("No git projects found"))
      .child(div().text_size(12).text_color(t.dim).child("A project is a git repo. Each workstream is a branch in its own folder (a worktree), with its own agents."))
      .child(textBtn(t, "cp-np-first", "New project", true, () => openNewProject()))
      .child(div().text_size(11.5).text_color(t.dim).child("Looks in ~/Dev, or in \"roots\" of ~/.config/herdr-app/pqmultiplexer.json"));
  }
  renderEmpty(t, kind) {
    if (noProjects()) return this.renderNoProjects(t);
    const agent = kind === "agent";
    if (agent && (startingAgent(shownTab()?.id) || expected().some((e) => e.kind === "agent" && !e.tab && !e.shown))) {
      return v_flex().size_full().items_center().justify_center().gap(10)
        .child(div().text_size(13).text_color(t.muted).child("Starting the agent…"));
    }
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child(agent ? "No agent in this workstream" : "No terminal in this workstream"))
      .child(h_flex().gap(8)
        .child(textBtn(t, `cp-empty-${kind}`, agent ? "New agent" : "New terminal", true, () => newPane(kind)))
        .child(textBtn(t, `cp-empty2-${kind}`, agent ? "New terminal" : "New agent", false, () => newPane(agent ? "terminal" : "agent"))));
  }

  // the terminals column with no terminal in the workstream
  renderEmptySide(t) {
    const { tab, away, tp } = shownTabPanes();
    const det = isDetachedScope(tp);
    if (away || !tab || det) return v_flex().size_full().items_center().pt(120).gap(10).px(16)
      .child(div().text_size(13).text_color(t.muted).child(det && tab && !away ? "No detached terminal in this workstream" : "Terminals of the selected workstream show here"));
    // the shown agent has none: what changed here, at the same width (the agent's never jumps)
    const ws = shared("pqmux.ws"), c = changesOf(ws), procs = shared("pqmux.procs") || {}, names = namesFor(tp, procs);
    const head = (text, right) => h_flex().h(28).gap(8).items_center().text_size(12).child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(text)).when(Boolean(right), (el) => el.child(right));
    return v_flex().id("cp-side-sum").size_full().p(16).gap(14).overflow_y_scrollbar()
      .child(v_flex().w_full().max_w(560).gap(1).flex_none()
        .child(head(!c ? "Reading changes…" : c.error || (c.n ? `Changed files ${c.n}  ·  +${c.add} −${c.del}` : ws.main ? `No uncommitted changes${pushText(toPush(ws.root))}` : "No changes yet"),
          c?.n ? textBtn(t, "cp-sum-rv", "Review", false, () => openWsView(ws, "review"), { h: 24, px: 10, size: 12, tip: "⇧⌘R" }) : null))
        .children((c?.files || []).map((f) => fileRow(t, f, `cp-sum-${f.file}`, false, () => { post("pqmux.rvfile", { path: ws.path, file: f.file }); openWsView(ws, "review"); })))
        .when(Boolean(c) && c.n > c.files.length, (el) => el.child(h_flex().child(linkBtn(t, "cp-sum-more", `${c.n - c.files.length} more in Review`, "Open Review", () => openWsView(ws, "review"))))))
      .when(Boolean(c?.commits?.length), (el) => el.child(v_flex().w_full().max_w(560).gap(2).flex_none()
        .child(head(`Commits ${c.nc}`))
        .children(c.commits.map((x) => div().px(8).truncate().text_size(11.5).text_color(t.dim).child(`${x.sha}  ${x.subject}`)))))
      .when(tp.detached.length > 0, (el) => el.child(v_flex().w_full().max_w(560).gap(4).flex_none()
        .child(head(`Detached terminals ${tp.detached.length}`))
        .child(h_flex().gap(6).flex_wrap().children(tp.detached.map((p) => textBtn(t, `cp-side-det-${p.pane}`, `${procs[p.pane] ? procState(t, procs[p.pane])[0].slice(0, 1) : "❯"} ${names[p.pane] || "shell"}`, false, () => showShell(tab.id, p.terminal), { h: 24, px: 9, size: 12 }))))));
  }

  // lane "agents": the views and the agent tabs over the agent (panel "sessions"); lane "terminals":
  // the terminal tabs at the top of the side column (panel "sidetabs")
  renderSessions(t, lane = "agents") {
    const now = this.now;
    if (noProjects()) return div().size_full();
    // the bar fits its width: full, compact (shorter labels), narrow (icons, no per-tab extras),
    // tiny (the agent lane's meters keep only their bars' short forms)
    const W = this.barW || 9999;
    try { this.vw = globalThis.window?.viewport_size?.()?.width || this.vw; } catch (e) { /* no window (check) */ }
    const tier = W >= 1080 ? 3 : W >= 820 ? 2 : W >= 620 ? 1 : 0;
    const { tab, tp } = shownTabPanes();
    const live = liveSessions();
    const view = wantedView();
    const shownShell = terminalBlock();
    const canClose = tp.all.length > 0;   // closing the last pane closes its tab, the worktree stays
    // Work: agents and terminals in one strip; the stack child says which one the view shows
    const child = activeView();
    const work = view === "agent" || view === "terminal";
    const drawer = tab ? drawerFor(tp) : null;
    const procs = shared("pqmux.procs") || {};

    // × always there in a fixed slot (tabs never change width): faint, full on the current tab or hover
    const closeX = (id, p, what, on) => div().id(id).w(24).h(24).flex_none().flex().items_center().justify_center().rounded(5).text_size(13)
      .text_color(on ? t.muted : t.dim).opacity(on ? 1 : 0.45)
      .hover((s) => s.bg(t.hover).text_color(t.foreground).opacity(1)).tooltip(`Close this ${what} (ends it) · middle-click the tab`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); closePane(p); })
      .child("×");
    // which lane has the keyboard: only its current tab gets the accent border, its label
    // lights up, a bar runs under it and its tabs show their numbers (cmd-1..9 pick them)
    const drawerKeys = Boolean(drawer) && focused()?.terminal === drawer;
    const keyLane = !tab ? null : drawerKeys ? (work ? "drawer" : null) : work ? laneOf(tp) : keysIn(tp) === "terminals" ? "terminals" : null;
    const tabEl = (id, on, color, l) => h_flex().id(id).h(26).pl(8).pr(2).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
      .border_1().border_color(on && keyLane === l ? color : t.border).when(on, (el) => el.bg(t.selected))
      .hover((s) => s.bg(on ? t.selected : t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    // the × slot: always 24 px; middle-click on the tab closes it too
    const xSlot = (p, what, on, id) => (el) => el
      .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); if (canClose) closePane(p); })
      .child(canClose ? closeX(id, p, what, on) : div().w(24).flex_none());

    // this workstream's agents in other app tabs (an older resume, another space): a click goes there
    const curWs = shared("pqmux.ws");
    const elsewhere = curWs && tab && tp.all.some((p) => inWs(paneCwd(p), curWs))
      ? keepOrder(`away:${tab.id}`, live.filter((x) => x.a.tab !== tab.id && x.pane && within(x.cwd, curWs.path)), (x) => x.a.pane) : [];
    const num = (i, l) => (el) => el.when(i != null && i < 9, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).opacity(keyLane === l ? 1 : 0).child(String(i + 1))));
    const laneLabel = (name, l, tip) => div().id(`cp-lane-${l}`).flex_none().pr(2).text_size(10.5).font_medium()
      .text_color(keyLane === l ? t.accent : t.dim).tooltip(tip).child(name.toUpperCase());
    const curAgent = tab ? (clickedAgent() || agentFor(tab.id, tp)) : null;
    // titles truncate only when the lane is short of room
    const mainW = W >= 9999 ? 900 : W;   // this lane's own width (the main column)
    // (label, + agent and the meters take their part); the current tab keeps its title, the others shrink
    const nTabs = tp.agents.length + elsewhere.length;
    const crowded = (nTabs >= 4 && mainW < 900) || mainW < 560;   // no label, short meters, "+": every tab shows some title
    const agentTitleW = crowded ? Math.max(68, mainW - 176 - (sideOpen() ? 0 : 130) - 62 - 110 * (nTabs - 1))
      : Math.max(66, Math.min(420, mainW - (nTabs >= 4 ? 370 : mainW >= 1080 ? 640 : mainW >= 820 ? 500 : 370) - (sideOpen() ? 0 : 130) - (mainW >= 900 ? 138 : 92) * Math.max(0, nTabs - 1)));
    const agentTab = (p, jump, i) => {
      const x = live.find((l) => l.a.pane === p.pane);
      const a = agents().find((g) => g.pane === p.pane);
      const st = x?.status ?? a?.status;
      const [k, r] = cacheKind(x?.s, now, st);
      const on = !jump && p.terminal === curAgent;
      const id = `cp-at-${p.pane}`;
      const s = x?.s || {};
      const tip = [s.title || p.title, [modelName(s), s.ctx_pct != null ? `context ${Math.round(s.ctx_pct)}%` : "", s.hit != null ? `cache hit ${Math.round(s.hit * 100)}%` : ""].filter(Boolean).join(" · "),
        cacheLong(k, r, s, now), jump ? "In another tab: click to go there" : ""].filter(Boolean).join("\n");
      return (on ? (el) => el : (el) => el.flex_shrink(1).min_w(crowded ? 116 : 96))(tabEl(id, on, t.accent, "agents")).tooltip(tip)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => (jump ? jumpTo(jump) : pickAgent(tab.id, p.terminal)))
        .when(Boolean(jump), (el) => el.opacity(0.7))
        .when(true, num(jump ? null : i, "agents"))
        .child(mark(t, st !== "working" && st !== "shell" && s.asks ? "blocked" : st))
        .child(div().flex_shrink(1).min_w(0).max_w(agentTitleW).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(agentTitle(s, p)))
        // the dot says it works; the timer only when the cache is about to expire (the current tab's
        // is in the meters of this lane)
        .when(k === "warning" && !on, (el) => el.child(div().flex_none().text_size(11).text_color(kindColor(t, k)).child(cacheText(k, r))))
        .when(!jump && tp.allShells.some((y) => tp.keyOf(y) === p.pane && unseenFail(procs[y.pane])), (el) => el.child(div().flex_none().text_size(11).text_color(red(t))
          .tooltip("One of its scripts failed").child("✗")))
        .when(!jump, xSlot(p, "agent", on, `cp-ax-${p.pane}`));
    };
    // a terminal tab; the drawer's one focuses the drawer
    const colShells = tp.shells.filter((p) => p.terminal !== drawer);   // the drawer's shows only there
    const openShell = (p) => showShell(tab.id, p.terminal);
    const names = namesFor(tp, procs);   // the same names as the tree and the drawer
    const ff = focused()?.terminal;
    const curTerm = ff !== drawer && tp.shells.some((p) => p.terminal === ff) ? ff : sideOpen() ? shownShell : null;
    // a crowded terminals lane: tabs not current show a short name (the + and ⇥ never move)
    // tabs that aren't current shrink (their names truncate) so the current one and + never clip
    // (down to 104 px, name and × readable: beyond that the lane scrolls)
    const shrinkable = (el, on) => (on ? el : el.flex_shrink(1).min_w(104).overflow_hidden());
    const nameW = () => 140;
    const shellTab = (p, i) => {
      const on = p.terminal === curTerm;
      const id = `cp-st-${p.pane}`;
      const rc = runningCmd(p);
      return shrinkable(tabEl(id, on, t.accent, "terminals"), on).tooltip(tilde(p.cwd) || p.title)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => openShell(p))
        .when(true, num(i, "terminals"))
        .child(div().text_size(11).text_color(t.dim).child("❯"))
        .child(div().min_w(24).flex_shrink(1).max_w(nameW(on)).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(names[p.pane]))
        .when(Boolean(rc), (el) => el.child(div().min_w(0).flex_shrink(1).max_w(120).truncate().text_size(11).text_color(t.dim).child(rc)))
        .when(true, xSlot(p, "terminal", on, `cp-sx-${p.pane}`));
    };
    // a process (a script, setup, merge): running with its ports, or how it ended
    const procTab = (p, i) => {
      const e = procs[p.pane];
      const on = p.terminal === curTerm;
      const id = `cp-pt-${p.pane}`;
      const [mk, col] = procState(t, e);
      const ports = ((shared("pqmux.ports") || {})[p.pane] || []).map((n) => `:${n}`).join(" ");
      return shrinkable(tabEl(id, on, t.accent, "terminals"), on).tooltip(`${e.cmd}${e.exit == null ? "" : `\nexited ${e.exit}; the tab is a shell now`}`)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => openShell(p))
        .when(true, num(i, "terminals"))
        .child(div().text_size(11).text_color(col).child(mk.slice(0, 1)))
        .child(div().min_w(24).flex_shrink(1).max_w(nameW(on)).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(e.name))
        .when(Boolean(ports), (el) => el.child(div().text_size(11).text_color(t.dim).child(ports)))
        .when(true, xSlot(p, "terminal", on, `cp-px-${p.pane}`));
    };
    const tightT = colShells.length >= 3 || W < 560;   // the terminals lane: its buttons go short, the room is the tabs'
    const noAgentHere = !agentFolderOk(tp.all[tp.all.length - 1]?.cwd);
    const plus = (kind) => h_flex().id(`cp-new-${kind}`).h(26).px(8).flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(kind === "agent" && noAgentHere, (el) => el.opacity(0.4))
      .tooltip(kind === "agent" ? (noAgentHere ? "Not a project folder: agents start only in a project" : "New agent in this workstream") : isDetachedScope(tp) ? "New detached terminal in this workstream" : "New terminal for the shown agent")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => newPane(kind)).child(kind !== "agent" ? (tightT ? "+" : "+ terminal") : crowded ? "+" : "+ agent");

    // cache summary for the agent being shown
    let summary = div();
    const mt = nTabs >= 4 ? Math.min(tier, 1) : tier;   // many tabs: the room goes to their titles
    const shownA = tab ? clickedAgent() || agentFor(tab.id, tp) : null;
    const act = live.find((x) => x.a.address === shownA && tp.agents.some((p) => p.pane === x.a.pane));
    if (act) {
      const [k, r] = cacheKind(act.s, now, act.status);
      const s = act.s || {};
      const ttl = s.ttl >= 3600 ? "1 h" : "5 min";
      const until = s.last_api ? new Date((s.last_api + s.ttl) * 1000).toTimeString().slice(0, 5) : "";
      const text = k === "live" ? (crowded ? "" : "working") : crowded && (k === "warm" || k === "warning") ? `◷ ${dur(r)}` : k === "warm" || k === "warning" ? (mt >= 3 && until ? `◷ ${dur(r)} left · until ${until}` : `◷ ${dur(r)} left`)
        : k === "cold" ? (mt >= 2 ? `cache expired ${ago(s.last_api + s.ttl, now)} ago` : "cache cold") : mt >= 2 ? "no cache yet" : "no cache";
      const tip = k === "live" ? "Working: each API call refreshes the prompt cache."
        : k === "warm" || k === "warning" ? `Prompt cache (${ttl}) stays warm until ${until}. Send before then to reuse it.`
        : k === "cold" ? "The cache expired: the next prompt writes it again (full price for the whole context)."
        : "No API call yet.";   // the bar: prompt cache time left
      const frac = k === "live" ? 1 : r != null && r > 0 ? r / s.ttl : 0;
      const ctx = s.ctx_pct != null && crowded ? div().id("cp-ctx-main").flex_none().text_size(11.5).font_medium().text_color(pctColor(t, clampPct(s.ctx_pct)))
          .tooltip(`Context ${Math.round(s.ctx_pct)}% used${s.cost != null ? ` · $${s.cost.toFixed(2)}` : ""}`).child(`${Math.round(clampPct(s.ctx_pct))}%`)
        : s.ctx_pct != null ? h_flex().flex_none().gap(7).items_center()
        .when(mt >= 3, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Context")))
        .child(ctxBar(t, s, mt >= 3 ? 120 : 60, "cp-ctx-main"))
        .when(mt >= 2, (el) => el.child(div().text_size(11.5).text_color(t.muted).child(`${Math.round(s.ctx_used / 1000)}k / ${s.ctx_size >= 1e6 ? `${s.ctx_size / 1e6}M` : `${Math.round(s.ctx_size / 1000)}k`}`))) : null;
      const cost = s.cost != null && !crowded ? div().flex_none().text_size(11.5).text_color(s.cost >= 5 ? t.foreground : t.muted).tooltip("This session's cost so far").child(`$${s.cost.toFixed(2)}`) : null;
      summary = h_flex().flex_none().gap(mt >= 2 ? 14 : 10).items_center()
        .when(Boolean(ctx), (el) => el.child(ctx)).when(Boolean(cost), (el) => el.child(cost))
        .child(h_flex().id("cp-cache").flex_none().gap(7).items_center().tooltip(tip)
        .when(mt >= 2 && k !== "live", (el) => el.child(div().w(44).h(4).rounded(2).bg(t.raised).child(div().h_full().rounded(2).bg(kindColor(t, k)).w(Math.round(44 * frac)))))
        .child(div().text_size(11.5).text_color(k === "live" ? t.dim : kindColor(t, k)).child(text)));
    }

    const VKEY = { overview: "⇧⌘O", work: "⇧⌘A agent · ⇧⌘T terminal · ⌃` pinned terminal · ⌘\\ terminals column", review: "⇧⌘R", changes: "⇧⌘G", files: "⇧⌘E" };
    // an agent here needs you (a permission, a question): the Work count says so from any view
    const needYou = attention(now).some((q) => q.rank <= 1 && tp.agents.some((p) => p.pane === q.x.a.pane));
    const seg = (id, label, n) => h_flex().id(`cp-view-${id}`).tooltip(`${label}  ${VKEY[id]}`).h(24).px(W >= 560 ? 10 : 6).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).font_medium()
      .when(id === "work" ? work : view === id, (el) => el.bg(t.selected).text_color(t.foreground))
      .when(!(id === "work" ? work : view === id), (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => showView(id === "work" ? workView() : id))
      .child(label)
      .when(n != null && n > 0, (el) => el.child(id === "work" && needYou
        ? div().id("cp-work-need").px(4).rounded(3).bg(t.blocked).tooltip(`${n} agent${n > 1 ? "s" : ""} here; the orange count needs you`).text_size(10.5).font_semibold().text_color(t.background).child(`${attention(now).filter((q) => q.rank <= 1 && tp.agents.some((p) => p.pane === q.x.a.pane)).length}`)
        : div().text_size(10.5).text_color(t.dim).child(String(n))));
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
        .on_click(() => { setShared("pqmux.waitcard", true); setWatch(act.a.address, false); selectChild(childFor("agent", tp, { agent: act.a.address })); })
        .child(tier >= 1 ? "Progress" : "▤") : null;
    // terminals in their order (cmd-N follows it): processes show their state, the drawer's is marked
    const termTabs = colShells.map((p, i) => (procs[p.pane] ? procTab(p, i) : shellTab(p, i)));
    const sizeWatch = (el) => el.on_size_change((size, cx) => {
      const w = Math.round(size.width / (settings().zoom || 1));
      if (Math.abs(w - (this.barW || 0)) >= 4) { this.barW = w; if (lane === "terminals") setShared("pqmux.sidew", w); cx.notify(); }
    });
    // a lane row: label, tabs (scrolling), then fixed buttons; a 2 px bar under it while it has the keyboard
    const laneRow = (id, l, kids) => sizeWatch(v_flex().id(id).size_full().text_size(12))
      .child(h_flex().flex_1().min_h(0).px(8).gap(6).items_center().children(kids))
      .child(div().flex_none().h(2).mx(8).rounded(1).bg(keyLane === l ? t.accent : "#00000000"));
    if (lane === "terminals") {
      const hide = div().id("cp-side-hide").flex_none().w(26).h(26).flex().items_center().justify_center().rounded(6).text_size(13).text_color(t.dim).cursor_pointer()
        .hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip("Hide the terminals column (⌘\\)")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => toggleSide()).child("⇥");
      // whose terminals these are, always named: the shown agent's, or the workstream's detached ones;
      // one button goes to the other list, there only when that list has something
      const det = isDetachedScope(tp);
      const ownerA = det ? null : tp.agents.find((p) => p.pane === tp.scope);
      const ownerName = ownerA ? (sessionsNow()[ownerA.terminal]?.title || ownerA.name || ownerA.title || ownerA.terminal) : (shared("pqmux.ws")?.name || "");
      // the detached ones by what runs there, else how many there are
      const detNames = det ? {} : namesFor(tp, procs);
      const detRuns = det ? [] : tp.detached.filter((p) => procs[p.pane] && procs[p.pane].exit == null);
      const detLabel = detRuns.length ? `▶ ${detNames[detRuns[0].pane]}${tp.detached.length > 1 ? ` +${tp.detached.length - 1}` : ""} ›`.replace("▶", tightT ? "▶" : "detached: ▶") : `${tp.detached.length} detached ›`;
      const detFail = det ? null : tp.detached.find((p) => unseenFail(procs[p.pane]));
      const scopeBtn = (label, detached, tip) => div().id("cp-scope").flex_none().px(8).h(24).flex().items_center().rounded(6)
        .border_1().border_color(t.border).text_size(11.5).text_color(detFail ? procState(t, procs[detFail.pane])[1] : t.muted).cursor_pointer()
        .hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => switchScope(tab.id, detached)).child(label);
      const scopeSwitch = tab && tp.agents.length
        ? det ? scopeBtn(tightT ? "‹ agent's" : "‹ agent's terminals", false, "Back to the shown agent's own terminals")
          : tp.detached.length && (colShells.length || detFail) ? scopeBtn(detFail ? `✗ ${detNames[detFail.pane]} ›` : detLabel, true, `Detached terminals (they belong to no agent): ${tp.detached.map((p) => detNames[p.pane]).join(", ")}`) : null : null;
      // the shown terminal's output into the agent's prompt
      const toAgent = tab && W >= 420 && tp.agents.length && colShells.some((p) => p.terminal === shownShell)
        ? h_flex().id("cp-to-agent").flex_none().h(26).px(8).items_center().rounded(6).text_size(12).text_color(t.dim).cursor_pointer()
          .hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip("Paste this terminal's selection, else its last lines, into the agent's prompt, not sent (⌥⌘↩)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => sendTerminalToAgent(shownShell)).child(tightT ? "↩" : "↩ to agent") : null;
      const at = colShells.findIndex((p) => p.terminal === curTerm), key = `${curTerm}|${colShells.length}|${W}`;
      if (at >= 0 && key !== this.tabAt) { this.tabAt = key; this.listScroll.scroll_to_item(at); }
      return laneRow("cp-sidebar", "terminals", [
        tightT && colShells.length && !(det && W >= 420) ? div().w(0) : laneLabel(det ? "Detached" : "Terminals", "terminals", det
          ? "Terminals of this workstream that belong to no agent. With one focused: ⌘1-9 pick, ⇧⌘[ ] step, ⌘T new, ⌘W close, ⌘. menu"
          : `Terminals of the agent "${ownerName}". With one focused: ⌘1-9 pick, ⇧⌘[ ] step, ⌥⇧⌘← → move, ⌘T new, ⌘W close, ⌘. menu`),
        h_flex().id("cp-ttabs").flex_1().min_w(0).gap(6).items_center().track_scroll(this.listScroll).overflow_x_scroll().children(tab ? termTabs : []),
        ...(toAgent ? [toAgent] : []), ...(tab && !shownTabPanes().away ? [plus("terminal")] : []), ...(scopeSwitch ? [scopeSwitch] : []), hide]);
    }
    if (lane === "agents") {
      const at = tp.agents.findIndex((p) => p.terminal === curAgent), key = `${curAgent}|${nTabs}|${mainW}|${act ? `${act.s?.ctx_pct != null}${act.status}${agentTitle(act.s, act.pane)}` : ""}`;
      if (at >= 0 && key !== this.tabAt) { this.tabAt = key; this.listScroll.scroll_to_item(at); }
      const nCol = colShells.length;   // what ⌘\\ will show
      // the column hidden: always a way back, with what it holds
      const sideTerms = !sideOpen() && tab
        ? div().id("cp-side-show").flex_none().px(8).h(24).flex().items_center().rounded(6).border_1().border_color(t.border)
          .text_size(12).text_color(t.muted).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground))
          .tooltip("Show the terminals column (⌘\\)").on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => { if (!nCol && tp.detached.length && !isDetachedScope(tp)) setScope(tab.id, true); openSide(); })
          .child(isDetachedScope(tp) ? `⇤ detached ${nCol || ""}`.trim()
            : nCol ? `⇤ terminals ${nCol}` : tp.detached.length ? `⇤ detached ${tp.detached.length}` : "⇤ terminals") : null;
      if (!tp.all.length) {
        const ws = shared("pqmux.ws");
        return h_flex().size_full().px(10).gap(8).items_center().text_size(12).text_color(t.dim)
          .children(!ws ? [div().child("Pick a project and a workstream on the left")]
            : !["agent", "terminal"].includes(view) ? [div().child("No agent yet"), ...(view !== "overview" ? [linkBtn(t, "cp-na-plus", "+ agent", `A new agent in ${ws.name}`, () => launchIn(ws, "agent"), 12)] : [])]   // the page below says the rest
            : [div().font_medium().text_color(t.muted).child(`${base(ws.root)} · ${ws.name}`), div().child(ws.branch || ""), div().flex_1().min_w(0).truncate().child(ws.task || ""),
              ...(unopenedWs(tab) ? [div().flex_none().child("no agent here yet"), linkBtn(t, "cp-uw-plus", "+ agent", `A new agent in ${ws.name}`, () => launchIn(ws, "agent"), 12)] : [])]);
      }
      return laneRow("cp-agentbar", "agents", [
        crowded ? div().w(0) : laneLabel("Agents", "agents", "This workstream's agents. With one focused: ⌘1-9 pick, ⇧⌘[ ] step, ⌥⇧⌘← → move, ⌘T new, ⌘W close, ⌘. menu"),
        h_flex().id("cp-atabs").flex_shrink(1).min_w(0).gap(6).items_center().track_scroll(this.listScroll).overflow_x_scroll()
          .children([...tp.agents.map((p, i) => agentTab(p, null, i)), ...elsewhere.map((x) => agentTab(x.pane, x))]),
        // right after the last tab; it stays in view when the tabs scroll
        plus("agent"), div().flex_1().min_w(0),
        // the shown agent's meters at the right end (dimmed while a terminal has the keyboard)
        div().flex_none().opacity(!keyLane || keyLane === "agents" ? 1 : 0.6).child(summary),
        ...(sideTerms ? [sideTerms] : [])]);
    }
    // the view bar: views, VS Code
    return sizeWatch(h_flex().id("cp-bar").size_full().px(10).gap(8).items_center().min_w(0).text_size(12))
      .child(h_flex().flex_none().p(2).gap(2).rounded(8).bg(t.raised)
        .child(seg("overview", "Overview")).child(seg("work", "Work", tp.agents.length + elsewhere.length))
        .child(seg("review", "Review", changesOf(curWs)?.n || 0)).child(seg("changes", "Changes")).child(seg("files", "Files")))
      // the folded columns name nothing: say where this is
      .when(collapsed() && Boolean(curWs), (el) => el.child(h_flex().id("cp-where").min_w(0).flex_shrink(1).pl(8).gap(6).items_center().text_size(12.5)
        .tooltip([curWs.branch, curWs.task].filter(Boolean).join("\n") || curWs.path)
        .child(div().flex_none().text_color(t.dim).child(`${base(curWs.root)} /`))
        .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(curWs.name))))
      .child(div().flex_1().min_w(0))
      .when(Boolean(cardBack), (el) => el.child(cardBack))
      .child(iconBtn(t, "cp-keys", "All keys  (⌘/)", "?", () => openKeys()))
      .child(vscode);
  }

  // what the shown agent does and since when: for whoever comes back after a while
  sinceText() {
    const { tab, tp } = shownTabPanes(), addr = tab ? clickedAgent() || agentFor(tab.id, tp) : null;
    const x = liveSessions().find((l) => l.a.address === addr);
    if (!x) return "";
    const now = Date.now(), r = (shared("pqmux.runs") || {})[addr], last = (x.s?.last_api || 0) * 1000;
    if (x.status === "working") return `working for ${span(now - (r?.start || x.a.since || now))}`;
    if (x.status === "blocked" || x.s?.asks) return `waiting for you for ${span(now - (x.status === "blocked" && x.a.since ? x.a.since : last || now))}`;
    const end = r?.end || last;
    if (!end) return "";
    return `${now - end < 60000 ? "finished just now" : `finished ${span(now - end)} ago`}${r?.end && r.end - r.start > 9000 ? ` · took ${span(r.end - r.start)}` : ""}`;
  }
  // the shown agent's model and effort level
  modelChip(t) {
    const { tab, tp } = shownTabPanes();
    const addr = tab ? clickedAgent() || agentFor(tab.id, tp) : null;
    const s = liveSessions().find((x) => x.a.address === addr)?.s;
    const model = modelName(s);
    return h_flex().id("cp-model").flex_none().gap(8).items_center().text_size(12)
      .tooltip("The model this agent runs on; /model in its prompt changes it")
      .child(div().flex_none().text_color(model ? t.accent : t.dim).child("◆"))
      .child(div().min_w(0).truncate().font_semibold().text_color(model ? t.foreground : t.dim).child(model || "model not reported yet"))
      .when(Boolean(model && s.effort), (el) => el.child(div().flex_none().text_color(t.muted).child(`${s.effort} effort`)));
  }
  // the bar right under the shown agent's prompt
  renderAgentFoot(t) {
    return h_flex().size_full().px(18).gap(16).items_center().child(this.modelChip(t)).child(div().flex_1())
      .child(div().id("cp-since").min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.sinceText()));
  }

  // the header over the terminal pinned under the agent: what it is, back to the column, unpin
  renderDrawerBar(t) {
    const tab = shownTab();
    const tp = tab ? tabPanes(tab.id) : NO_PANES;
    const d = tab ? drawerFor(tp) : null;
    const p = tp.allShells.find((x) => x.terminal === d);
    if (!p) return div();
    const procs = shared("pqmux.procs") || {};
    const e = procs[p.pane];
    const [mk, col] = e ? procState(t, e) : ["❯", t.dim];
    const lit = focused()?.terminal === d;
    const folded = drawerCollapsed(tp);
    const rc = runningCmd(p);
    const link = (id, label, tip, fn) => div().id(id).flex_none().h(24).px(8).flex().items_center().rounded(5).text_size(11.5).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); fn(); }).child(label);
    return v_flex().size_full()
      .child(div().flex_none().h(2).bg(lit ? t.accent : "#00000000"))
      .child(h_flex().id("cp-drawerbar").flex_1().pl(18).pr(10).gap(7).items_center().text_size(11.5)
        .tooltip(`${e ? e.cmd : p.title || p.cwd}\nRight-click: unpin, move, close…`)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => (folded ? toggleDrawer() : focusTerm(d)))
        // the agent's model stays where it is without a pinned terminal; then the terminal's own part
        .child(this.modelChip(t))
        .child(div().w(1).h(14).mx(6).flex_none().bg(t.border))
        .child(div().flex_none().text_size(10.5).font_medium().text_color(lit ? t.accent : t.dim).child("PINNED"))
        .child(div().flex_none().text_color(col).child(mk))
        .child(div().flex_none().max_w(200).truncate().text_color(t.foreground).child(namesFor(tp, procs)[p.pane]))
        .when(Boolean(rc), (el) => el.child(div().min_w(0).flex_shrink(1).max_w(260).truncate().text_color(t.dim).child(rc)))
        .child(div().flex_1())
        .child(div().min_w(0).truncate().text_color(t.dim).child(this.sinceText()))
        .child(link("cp-dr-send", "↩ to agent", "Paste its selection, else its last lines, into the agent's prompt, not sent (⌥⌘↩)", () => sendTerminalToAgent(d)))
        .child(link("cp-dr-unpin", "unpin", "Back to the terminals column", () => unpinDrawer(tab.id)))
        .child(link("cp-dr-x", folded ? "show" : "hide", folded ? "Show the pinned terminal (⌃`)" : "Hide it down to this bar (⌃`); it stays pinned and keeps running", () => toggleDrawer())));
  }
}
