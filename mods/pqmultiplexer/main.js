// PqMultiplexer: Projects | Features | Sessions (Terminal / Changes / Files) for Claude Code.
//   project = a git repo under ~/Dev            -> one space (named after the repo)
//   workstream = a worktree + branch (main = repo) -> one tab in that space, named after it
//   session = a Claude Code terminal            -> a pane in that tab (right side)
// props.panel: "brand" | "spacer" | "projects" | "features" | "sessions" | "overview" | "empty-*"
// Data: pqmultiplexer.py (beside this file). The projects copy polls Claude sessions and shares
// them as shared("pqmux.sessions"); the other panels read that.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextView } from "gpui-base";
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

function tabsFor(space, feat, feats) {
  if (!space) return [];
  const byName = space.tabs.filter((t) => t.name === feat.name);
  if (byName.length) return byName;
  const names = new Set(feats.map((f) => f.name));
  return space.tabs.filter((t) => !names.has(t.name) &&
    allPanes().some((p) => p.tab === t.id && p.terminal && featureOf(p.cwd, feats) === feat));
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
  return kind === "warm" || kind === "warning" ? `◷${dur(rem)}` : kind === "new" ? "" : kind;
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
//    beside it), at}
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
const sidebarIcon = (t, id, tip) => iconBtn(t, id, tip, "◧", () => toggleNav());
const iconBtn = (t, id, tip, glyph, fn) => div().id(id).flex_none().px(6).py(2).rounded(5).cursor_pointer()
  .text_size(13).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .on_click(fn).child(glyph);

// a small text link on a row ("resume", "+ agent"); its click doesn't reach the row
// a process tab's mark: running (green, not the attention yellow), done (grey), or failed with its exit code
const procState = (t, e) => (e.exit == null ? ["▶", t.done] : e.exit === 0 ? ["✓", t.dim] : [`✗ ${e.exit}`, t.ansi1 || "#e5534b"]);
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
const linkBtn = (t, id, label, tip, fn, size = 11.5) => div().id(id).flex_none().px(5).rounded(5).text_size(size).text_color(t.dim)
  .hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(tip)
  .on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }).child(label);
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
// tp: {all, agents, allShells, shells (the shown owner's), detached, scope (owner key), keyOf}
function tabPanes(tabId) {
  const ag = agents();
  const byPane = new Set(ag.map((a) => a.pane)), byTerm = new Set(ag.map((a) => a.address));
  const starting = startingPanes();
  // a pane opened here as a terminal stays one, even while Claude runs in it (pqmux.kind)
  const kind = shared("pqmux.kind") || {};
  const ps = keepOrder(`tab:${tabId}`, allPanes().filter((p) => p.tab === tabId && p.terminal), (p) => p.pane);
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
  tp.shells = shellsL.filter((p) => keyOf(p) === tp.scope);
  tp.detached = shellsL.filter((p) => keyOf(p) === `ws:${tabId}`);
  return tp;
}
const isDetachedKey = (key) => String(key).startsWith("ws:");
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
//     main column: view stack (the agent, overview, review…) / drawer (a terminal under the agent)
//     side column: sidetabs (the terminal tabs) / sidestack: terminal block | sideempty card
// pqmux.side "closed" hides the side column (cmd-\); pqmux.drawer {tabId: {addr, open}} pins one of
// the workstream's terminals under the agent (ctrl-`). Layouts installed before this get reshaped.
const DRAWER_BORDER = { width: 1, color: "border" };
const hasChild = (n, id) => Boolean(n?.children?.some((c) => c.id === id));
// Only boundaries worth dragging can be dragged: the columns' widths, and the agent / drawer edge.
// Bars (view bar, tab lanes, the drawer's header) sit in columns with resizable: false.
//   main: agenttabs / body[ view / dgroup[ drawerbar / drawer ] ]   (dgroup: px = bar + drawer)
const FIXED = ["nav", "features-col", "work", "main", "side", "dgroup"];
const DBAR = 28, DRAWER_PX = 260;
const DRAWER_MIN = DBAR + 40;   // a drawer group shorter than this counts as dragged shut
function layoutOk(tree) {
  const main = findNode(tree, "main"), body = findNode(tree, "body"), dg = findNode(tree, "dgroup");
  return hasChild(main, "agenttabs") && hasChild(main, "body") && hasChild(body, "view") && hasChild(body, "dgroup")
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
    { id: "main", type: "column", children: [atabs, { id: "body", type: "column", children: [view, dgroup] }] }, side] });
  for (const id of FIXED) { const n = findNode(tree, id); if (n) n.resizable = false; }
}
// the drawer's terminal (null: nothing pinned), whether it is collapsed (its bar stays, the terminal
// block hides) and whether the side column shows, in one layout change. The group's height is the
// bar plus the drawer; dragging its top edge sets it, kept in pqmux.drawerpx across collapses.
// barHidden: the agents bar hides while the tab has no agent at all (see agentBarHidden)
function setPanes(drawerAddr, sideOpen, collapsedDrawer = false, barHidden = false) {
  const want = drawerAddr || NO_TERM;
  const pxNow = (tree) => findNode(tree, "dgroup")?.size?.px || 0;
  const wantPx = (tree) => (collapsedDrawer ? DBAR : pxNow(tree) > DRAWER_MIN ? pxNow(tree) : shared("pqmux.drawerpx") || DBAR + DRAWER_PX);
  const ok = (tree) => {
    const d = findNode(tree, "drawer"), g = findNode(tree, "dgroup"), s = findNode(tree, "side");
    return layoutOk(tree) && d.content?.terminal === want && Boolean(g.hidden) === !drawerAddr
      && Boolean(d.hidden) === Boolean(collapsedDrawer) && (!drawerAddr || pxNow(tree) === wantPx(tree)) && Boolean(s.hidden) === !sideOpen
      && Boolean(findNode(tree, "agenttabs")?.hidden) === barHidden;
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
  });
}
// the drawer of the shown tab as setPanes wants it
function applyPanes(tab, side = sideOpen()) {
  const tp = tab ? tabPanes(tab.id) : NO_PANES;
  const d = tab ? drawerFor(tp) : null;
  setPanes(d, side, Boolean(d) && drawerCollapsed(tp), agentBarHidden(tab, tp, side));
}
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
const sideOpen = () => (wideView() ? shared("pqmux.sidewide") === "open" : shared("pqmux.side") !== "closed");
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
  if (findNode(treeNow(), "sidestack")?.active !== child) run("layout.select", { stack: "sidestack", child });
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
  if (isDetachedScope(tp)) return null;
  const d = (shared("pqmux.drawer") || {})[tp.scope];
  return d && d.open !== false && tp.shells.some((p) => p.terminal === d.addr) ? d : null;   // open:false: old "unpinned"
}
// pinned under some agent (its home is "below")
const isPinned = (addr) => Object.values(shared("pqmux.drawer") || {}).some((d) => d && d.open !== false && d.addr === addr);
// the pinned terminal of the shown agent (collapsed or not), else null
function drawerFor(tp) { return drawerEntry(tp)?.addr || null; }
const drawerCollapsed = (tp) => Boolean(drawerEntry(tp)?.collapsed);
// the drawer's terminal when it shows (pinned and expanded)
function drawerOpen(tp) { const d = drawerEntry(tp); return d && !d.collapsed ? d.addr : null; }
const setDrawerCollapsed = (tp, on) => setIn("pqmux.drawer", tp.scope, { ...drawerEntry(tp), collapsed: on });
function pinDrawer(tabId, addr) {
  const mp = allPanes().find((p) => p.terminal === addr);
  const tp = tabPanes(tabId);
  const key = mp ? tp.keyOf(mp) : tp.scope;
  if (isDetachedKey(key)) {
    notify({ title: "Detached terminals stay detached", body: "Only an agent's own terminals pin under it. Open one with + shell in its terminals column.", level: "warning", timeout: 4000 });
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
  const k = key || tp.scope;
  const addr = (shared("pqmux.drawer") || {})[k]?.addr;
  if (!addr) return;
  unsetIn("pqmux.drawer", k);
  openSide();
  showShell(tabId, addr);
}
// ctrl-`: collapse / expand the pinned terminal; nothing pinned: a new shell pinned under the agent.
// It never moves a terminal out of the column. In the detached scope it does nothing.
function toggleDrawer() {
  const tab = shownTab();
  if (!tab || shownTabPanes().away) return;
  const tp = tabPanes(tab.id);
  if (isDetachedScope(tp)) return;
  const d = drawerEntry(tp);
  if (d) {
    const collapse = !d.collapsed;
    setDrawerCollapsed(tp, collapse);
    applyPanes(tab);
    if (collapse) { const a = agentFor(tab.id, tp); if (a && wantedView() === "agent") run("agent.focus", { terminal: a }); }
    else focusTerm(d.addr);
    return;
  }
  if (!tp.all.length) return;
  splitIn(tab.id, "terminal", termArgv(tabWs(tab.id)), { drawer: true, owner: tp.scope });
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
const exitFile = (id) => `${home()}/.config/herdr-app/data/pqmux-exit/${id}`;
function procArgv(ws, cmd, id) {
  const f = exitFile(id);
  return ["/bin/zsh", "-lc", `${wsEnv(ws)}${cmd}; s=$?; mkdir -p ${sq(f.replace(/\/[^/]*$/, ""))} && echo $s > ${sq(f)}; `
    + `echo; echo "[exited $s]"; ` + 'exec "${SHELL:-/bin/zsh}" -l'];
}
const newProc = (name, cmd) => ({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, cmd });
// pqmux.ports {pane: [port]}: read every few seconds while the window shows the process
async function pollProcs(tp, ports = true) {
  const procs = shared("pqmux.procs") || {};
  const ended = {};
  const mine = tp.allShells.filter((p) => procs[p.pane]);
  for (const p of mine) {
    const e = procs[p.pane];
    if (e.exit != null) continue;
    const text = await readTextFile(exitFile(e.id)).catch(() => null);
    if (text != null && /^\d+/.test(text.trim())) ended[p.pane] = { ...e, exit: +text.trim() };
  }
  // one write for all that ended (setIn per pane would each start from the same stale copy)
  if (Object.keys(ended).length) setShared("pqmux.procs", { ...procs, ...ended });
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
  const agent = agentFor(tb.id, tp) || tp.agents[0]?.terminal;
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
  if (!agents().some((a) => a.address === f.addr)) return;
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
  if (cur !== child) { run("layout.select", { stack: "view", child }); asked = { child, at: Date.now() }; }
  return child;
}
// an agent in the Agent view (its card while it works), focused; focusing it brings its tab
function showAgent(tabId, addr) {
  selectChild(childFor("agent", tabPanes(tabId), { agent: addr }));
  focusAgent(addr);
}
function openNewProject() {
  openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "newproject" }, width: 560, height: 640 });
}

// the shown tab, whether it belongs to another project than the selected one, and its panes
// (none when away)
const NO_PANES = { all: [], agents: [], shells: [], allShells: [], detached: [], scope: "ws:", keyOf: () => "ws:" };
// the selected workstream when nothing runs in it yet (no tab of its own) while another one's tab
// stays shown: that tab's agents, terminals and meters mustn't pass for the selected one's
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
  setIn("pqmux.agentsel", tabId, addr);
  setScope(tabId, false);   // the terminals column follows: this agent's terminals
  setShared("pqmux.view", "agent");
  remember("agent");
  showAgent(tabId, addr);
}
// a shell of the shown tab in the side column, focused (the drawer's own: focus it there)
function showShell(tabId, addr) {
  setShared("pqmux.view", "terminal");
  // the column switches to the terminal's owner: its agent (shown too) or the detached ones
  let tp = tabPanes(tabId);
  const mp = tp.allShells.find((p) => p.terminal === addr);
  if (mp && tp.keyOf(mp) !== tp.scope) {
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
  if (kind === "agent" && !agentFolderOk(last.cwd)) {
    notify({ title: "No agent here", body: `${last.cwd || "This folder"} is not a project. Pick a project or workstream on the left first.`, level: "warning" });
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
// Every new pane starts through splitIn or startTab: they record an expectation (see expect).
// extra: {session, setup} for the expectation
function splitIn(tabId, kind, argv, extra = {}) {
  const ps = tabPanes(tabId).all;
  const at = splitTarget(ps);
  expect({ kind, tab: tabId, known: ps.map((p) => p.pane), ...(at ? { depth: at.depth + 1 } : {}), ...extra });
  if (at) setIn("pqmux.depth", at.pane, at.depth + 1);
  run("pane.split", { direction: "down", pane: at?.pane, ...(argv ? { argv } : {}) });
}
// a pane in a new tab of the space, or in a new space (named after the root) when there is none
function startTab(kind, { root, space, name, folder, argv, ...extra }) {
  const ps = panes();
  expect({ kind, tab: null, name, known: ps.map((p) => p.pane), knownTabs: [...new Set(ps.map((p) => p.tab))], ...extra });
  const a = argv ? { argv } : {};
  if (space) { run("space.select", { id: space.id }); run("tab.new", { name, space: space.id, folder, ...a }); }
  else run("space.new", { name: base(root), folder, tab: name, ...a });
}
// the app tab of a workstream: one named after it, else one whose panes work inside its folder
function wsTab(ws) {
  const space = spaceFor(ws.root);
  if (!space) return [null, null];
  const tab = space.tabs.find((t) => t.name === ws.name)
    || space.tabs.find((t) => allPanes().some((p) => p.tab === t.id && p.cwd && within(p.cwd, ws.path)));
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
function launchIn(ws, kind, cmd, prompt, setup, name) {
  if (kind === "agent" && !agentFolderOk(ws.path)) {
    notify({ title: "No agent here", body: `${ws.path} is not a project folder.`, level: "warning" });
    return;
  }
  const proc = kind === "terminal" && cmd ? newProc(name || cmd.split(/\s+/).slice(0, 3).join(" "), cmd) : null;
  const argv = kind === "agent" ? [...claudeArgv(), ...(prompt ? [prompt] : [])] : proc ? procArgv(ws, cmd, proc.id) : termArgv(ws);
  const [space, tab] = wsTab(ws);
  setShared("pqmux.view", kind);
  const extra = { ...(setup ? { setup: { ws, cmd: setup } } : {}), ...(proc ? { proc } : {}) };
  if (tab) {
    run("space.select", { id: space.id });
    run("tab.select", { id: tab.id });
    splitIn(tab.id, kind, argv, extra);
  } else startTab(kind, { root: ws.root, space, name: ws.name, folder: ws.path, argv, ...extra });
}
// a terminal of the workstream that belongs to no agent ("detached"), shown in the terminals column
function newDetached(ws) {
  const [, tb] = wsTab(ws);
  setShared("pqmux.ws", ws);
  if (tb) setScope(tb.id, true);
  launchIn(ws, "terminal");
}
function wsOf(root, f) {
  return { root, name: f.name, path: f.path, branch: f.branch, main: !!f.main, ports: f.ports || null,
    base: f.base || null, task: f.task || null, stage: f.stage || null };
}
// a percentage clamped to 0-100 and its colour: green / yellow at 70% / red at 90%
const clampPct = (p) => Math.max(0, Math.min(100, p || 0));
const pctColor = (t, p) => (p >= 90 ? t.blocked : p >= 70 ? t.working : t.done);
const meter = (t, w, pct, col) => div().w(w).h(6).rounded(3).bg(t.raised)
  .when(col != null, (el) => el.child(div().h_full().rounded(3).bg(col).w(Math.max(2, Math.round(w * pct / 100)))));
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
  setShared("pqmux.project", projectOf(x.cwd, knownRoots()) || null);
  if (x.a.space) run("space.select", { id: x.a.space });
  if (x.a.tab) run("tab.select", { id: x.a.tab });
  setShared("pqmux.view", "agent");
  showAgent(x.a.tab, x.a.address);
}
// type a message into the workstream's agent (hc send); none running: start one with it
async function sendToAgent(ws, text, startIfNone = true) {
  const x = wsAgent(ws);
  if (!x) {
    if (startIfNone) { launchIn(ws, "agent", null, text); return true; }
    notify({ title: "No agent in this workstream", body: "Start one first.", level: "warning" });
    return false;
  }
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
  notify({ title: "Added to the agent's prompt", body: `${name}: ${got.what}. Add your question and press Enter.`, timeout: 3000 });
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

// ---------------------------------------------------------------- workstream lifecycle
const reviewPrompt = (ws) => `Review the work on branch ${ws.branch} against ${ws.base || "main"}: run git diff $(git merge-base ${ws.base || "main"} HEAD) and include uncommitted changes. ${ws.task ? `The task was: "${ws.task}". ` : ""}Look for bugs, missing or weak tests, risky changes, and scope creep beyond the task. Report findings ranked by severity with file:line and a suggested fix. Do not edit files.`;
function askReviewer(ws) { launchIn(ws, "agent", null, reviewPrompt(ws)); }
function mergeWs(ws) {
  const b = sq(ws.branch), into = ws.base || "main";
  launchIn(mainOf(ws), "terminal", `git switch ${sq(into)} && git merge --no-edit ${b} && echo && echo ${sq(`Merged ${ws.branch} into ${into}. Push when ready: git push`)}`, null, null, "merge");
}
function prWs(ws) {
  launchIn(ws, "terminal", `git push -u origin ${sq(ws.branch)} && gh pr create --fill --base ${sq(ws.base || "main")} --head ${sq(ws.branch)}`, null, null, "push + PR");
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
  const tp = tabPanes(p.tab);
  const left = tp.all.length;
  const own = tp.agents.some((x) => x.pane === p.pane) ? tp.allShells.filter((x) => tp.keyOf(x) === p.pane).length : 0;
  if (own && left > 1) notify({ title: "Agent closed", body: `Its ${own} terminal${own > 1 ? "s" : ""} moved to Detached (still running).`, timeout: 4000 });
  if (left <= 1 && p.tab) run("tab.close", { id: p.tab, confirmed: true });
  else run("pane.close", { pane: p.pane });
}


// ---------------------------------------------------------------- keyboard
// keys.json "layout:pqmultiplexer" sends these (see install.sh). Numbers follow what the
// panels show: cmd-alt-N = Nth workstream in the middle, ctrl-N = Nth project on the left; cmd-N = Nth
// tab of the lane that has the keyboard (see laneTab).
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
// ---------------------------------------------------------------- lanes
// The shown workstream's tabs in two lanes: "agents" (the strip over the agent) and "terminals"
// (the side column's tabs, the drawer's terminal included). Keys act on the lane that has the
// keyboard: a terminal focused = terminals, else agents.
// the pinned terminal has a lane of its own ("drawer"): ⌘1-9 pick agents there, ⇧⌘[ ] / moves do nothing
function laneOf(tp) {
  const f = focused()?.terminal;
  if (f && f === drawerFor(tp)) return "drawer";
  return tp.shells.some((p) => p.terminal === f) ? "terminals" : "agents";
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
  const side = sideOpen() && tp.shells.some((p) => p.terminal === terminalBlock() && p.terminal !== d) ? terminalBlock() : null;
  const stops = [agentFor(tab.id, tp), side, drawerOpen(tp)].filter(Boolean);
  if (!stops.length) return;
  const next = stops[(stops.indexOf(focused()?.terminal) + 1) % stops.length];
  if (next === stops[0] && tp.agents.some((p) => p.terminal === next)) showView("agent");
  else focusTerm(next);
}
// cmd-w: close the tab that has the keyboard, whatever it is (agent, side terminal, drawer); with
// a panel focused, the agent the view shows
function closeShown() {
  const tab = shownTab();
  if (!tab) return;
  const tp = tabPanes(tab.id);
  const f = focused()?.terminal;
  const p = tp.all.find((x) => x.terminal === f) || tp.all.find((x) => x.terminal === agentFor(tab.id, tp));
  if (p) closePane(p);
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
  if ((m = /^view-(overview|agent|terminal|review|changes|files)$/.exec(c))) { showView(m[1]); return; }
  if (c === "find") { openFind(focused()?.terminal); return; }
  if (c === "find-next" || c === "find-prev") { findStep(focused()?.terminal, c === "find-next" ? 1 : -1); return; }
  if (c === "close") { closeShown(); return; }
  if (c === "drawer") { toggleDrawer(); return; }
  if (c === "side") { toggleSide(); return; }
  if (c === "view-work") { showView(workView()); return; }
  if (c === "view-toggle") { cycleFocus(); return; }
  if (c === "send-to-agent") {
    const { tab, tp } = shownTabPanes();
    const f = focused()?.terminal;
    const addr = tp.shells.some((p) => p.terminal === f) ? f : tab ? drawerOpen(tp) || terminalBlock() : null;
    if (addr && tp.shells.some((p) => p.terminal === addr)) sendTerminalToAgent(addr);
    else notify({ title: "No terminal to send", body: "Focus a terminal of this workstream, then ⌥⌘↩.", level: "warning" });
    return;
  }
  // cmd-t: a new tab in the lane that has the keyboard
  if (c === "new") { const tab = shownTab(); const lane = tab ? laneOf(tabPanes(tab.id)) : "agents"; newPane(lane === "agents" ? "agent" : "terminal"); return; }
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
// an ended conversation, readable, in a dialog with Resume (panel "past")
function openPast(root, h, canResume) {
  let vh = 900, vw = 1400;
  try { const v = globalThis.window?.viewport_size?.(); if (v) { vh = v.height; vw = v.width; } } catch (e) { /* no window */ }
  openOverlay({ mod: "pqmultiplexer", kind: "dialog", modal: true, props: { panel: "past", root, h, canResume },
    width: Math.min(1000, Math.max(560, vw - 160)), height: Math.max(420, Math.min(1100, vh - 120)) });
}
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
function openMenu(p, n) {
  const items = menuItems(p);
  const h = items.reduce((a, it) => a + (it.sep ? 9 : it.title ? 24 : 30), 12);
  openOverlay({ mod: "pqmultiplexer", kind: "popup", props: p, width: 270, height: Math.min(620, items.length ? h : 14 + n * 31) });
}

function wsItems(ws) {
  if (!ws) return [];
  return [
    { title: `Workstream · ${ws.name}` },
    { label: "Overview", icon: "layers", run: () => { setShared("pqmux.ws", ws); showView("overview"); } },
    { label: "New Claude agent", icon: "plus", run: () => launchIn(ws, "agent") },
    { label: "New detached terminal", icon: "terminal", run: () => newDetached(ws) },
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
  const cwd = sessionCwd(info, mp, knownRoots());
  const siblings = mp ? tabPanes(mp.tab).all.length : 0;
  const what = ag ? "agent" : "terminal";
  const ws = shared("pqmux.ws");
  const wsHere = ws && cwd && within(cwd, ws.path) ? ws : null;
  return [
    { title: ag ? `Agent · ${info?.title || mp?.title || addr}` : `Terminal · ${base(mp?.cwd) || mp?.title || addr}` },
    { label: "Copy", icon: "files", run: () => run("terminal.copy", {}) },
    { label: "Paste", icon: "file-text", run: () => run("terminal.paste", {}) },
    { label: "Select all", icon: "square", run: () => run("terminal.select_all", { terminal: addr }) },
    { label: "Find…", icon: "search", run: () => openFind(addr) },
    ...(mp ? [{ label: "Rename", icon: "square-pen", run: () => run("pane.rename", { pane: mp.pane }) }] : []),
    ...(ag && info?.id ? [
      { label: "Copy session id", icon: "clock", run: () => copyText(info.id) },
      { label: "Open conversation log", icon: "file-text", run: () => openLog(cwd || home(), info.id) },
    ] : []),
    ...(cwd ? [{ label: "Copy folder path", icon: "folder", run: () => copyText(cwd) }] : []),
    ...(mp && !ag ? (() => {
      const tp = tabPanes(mp.tab);
      const key = tp.keyOf(mp);
      const det = isDetachedKey(key);
      const shown = tp.agents.find((p) => p.terminal === agentFor(mp.tab, tp));
      const pinned = !det && isPinned(addr);
      return [
        { label: "Send to the agent  ⌥⌘↩", icon: "file-text", run: () => sendTerminalToAgent(addr) },
        ...(pinned ? [{ label: "Move to the terminals column", icon: "terminal", run: () => unpinDrawer(mp.tab, key) }]
          : !det ? [{ label: (shared("pqmux.drawer") || {})[key]?.addr ? "Pin under its agent (the pinned one goes to the column)" : "Pin under its agent", icon: "terminal", run: () => pinDrawer(mp.tab, addr) }] : []),
        ...(det && shown ? [{ label: "Give to the shown agent", icon: "terminal", run: () => { setIn("pqmux.owner", mp.pane, shown.pane); showShell(mp.tab, addr); } }] : []),
        ...(!det ? [{ label: "Detach from its agent", icon: "terminal", run: () => {
          unsetIn("pqmux.owner", mp.pane);
          if (pinned) unsetIn("pqmux.drawer", key);
          showShell(mp.tab, addr);
        } }] : []),
      ];
    })() : []),
    ...(mp && mp.tab === shownTab()?.id ? [
      { label: "Move left", icon: "square", run: () => moveTab(-1, addr) },
      { label: "Move right", icon: "square", run: () => moveTab(1, addr) },
    ] : []),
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
      const o = await call("remove-feature", p.ws.root, p.ws.path);
      notify(!o || o.error ? { title: "Not removed", body: o?.error || "no answer", level: "error" } : { title: "Worktree removed", body: p.ws.name, level: "success" });
    } });
    return items;
  }
  if (p?.menu === "agent" || p?.menu === "terminal") return terminalItems(p.terminal, p.pane);
  return [];
}

// a project with agents, a space or terminals running something (r.busy: busyTerminals)
const isOpenProject = (r) => Boolean(r.ss.length || r.space || r.busy.length);
const statusColor = (t, st) => st === "blocked" ? t.blocked : st === "working" || st === "shell" ? t.working : st === "done" ? t.done : null;
const railDot = (t, col) => (el) => el.when(Boolean(col), (e) => e.child(div().absolute().right(5).bottom(5).size(8).rounded(4).bg(col).border_1().border_color(t.surface || t.background)));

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
};
export default class PqMultiplexer extends View {
  init(_props, cx) {
    this.panel = props()?.overlay && !props()?.panel ? "menu" : props()?.panel || "projects";
    if (this.panel === "menu") { this.at = -1; this.handle = cx.focus_handle(); this.handle.focus(); return; }
    if (this.panel === "newproject") return this.initNewProject(cx);
    if (this.panel === "waiting") return this.initWaiting(cx);
    if (this.panel === "past") return this.initPast(cx);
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
    if (this.panel === "projects") {
      this.filter = "";
      this.moreOpen = false;
      this.filterInput = InputState.new({ value: "", placeholder: "Filter projects" });
      this.filterInput.on("change", (_e, cx) => { this.filter = this.filterInput.value().trim().toLowerCase(); cx.notify(); });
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
          if (c === "next") { const top = attention(Date.now() / 1000)[0]; if (top) jumpTo(top.x); else notify({ title: "Nobody needs you", body: "No agent is waiting.", timeout: 2500 }); }
          else keyCommand(c);
        }
      });
    }
    if (this.panel === "review") {
      this.rv = {};            // path -> {data, at}
      this.diffs = {};         // path -> {file -> diff text}
      this.comments = {};      // path -> [{file, line, code, text}]
      cx.timer.every(250, (cx) => {
        const ws = shared("pqmux.ws");
        if (!ws || ws.main || !ws.branch || activeView() !== "review" || window()?.visible === false) return;
        const r = this.rv[ws.path];
        if (this.loadingReview !== ws.path && (!r || Date.now() - r.at > 12000)) this.loadReview(ws, cx);
      });
    }
    if (this.panel === "features" && !this.flyout) {   // the flyout reads the docked panel's pqmux.featlist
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
    if (this.panel === "sessions") {
      // processes in the shown workstream: exit codes and listening ports
      cx.timer.every(3000, (cx) => {
        const { tab, tp } = shownTabPanes();
        const procs = shared("pqmux.procs") || {};
        if (!tab || !tp.allShells.some((p) => procs[p.pane])) return;
        // exit codes even while the window is covered (a file read each); ports only when it shows
        cx.spawn(async (cx) => { await pollProcs(tp, window()?.visible !== false); cx.notify(); });
      });
    }
    if (["projects", "features", "sessions", "overview", "agenttabs", "sidetabs"].includes(this.panel)) {
      // the clock: every second while a cache is about to expire, else on the 10 s mark (so every
      // panel shows the same minute)
      cx.timer.every(1000, (cx) => {
        const now = Date.now() / 1000;
        const rev = shared("pqmux.histrev");   // a conversation was deleted: read history again
        if (rev !== this.histrev) { if (this.histrev !== undefined) this.historyAt = {}; this.histrev = rev; }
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

  // Dock badge = agents blocked or asking; a toast when an idle agent's big cache is about to expire
  watchAttention() {
    const now = Date.now() / 1000;
    const q = attention(now);
    const n = q.filter((a) => a.rank <= 1).length;
    if (n !== this.badge) { this.badge = n; setBadge(n ? String(n) : null); }
    const rs = knownRoots();
    // a key leaves the warning window for good (its cache expires or gets refreshed): keep only current ones
    const nudged = {};
    for (const a of q) {
      if (a.rank !== 3 || !a.x.s?.last_api || (a.x.s.ctx || 0) < 20000) continue;
      const key = `${a.x.a.address}:${a.x.s.last_api}`;
      nudged[key] = true;
      if (this.nudged[key]) continue;
      const rem = a.x.s.last_api + a.x.s.ttl - now;
      notify({
        title: `Cache expires in ${dur(rem)}`,
        body: `${base(projectOf(a.x.cwd, rs) || a.x.cwd)} · ${a.x.s.title || a.x.a.title || a.x.a.address}: reply now to keep ${Math.round(a.x.s.ctx / 1000)}k tokens cached, or let it go.`,
        level: "warning", timeout: 20000, action: { name: "agent.focus", args: { terminal: a.x.a.address } },
      });
    }
    this.nudged = nudged;
  }

  loadReview(ws, cx) {
    this.rv[ws.path] = { ...(this.rv[ws.path] || {}), at: Date.now() };
    cx.spawn(async (cx) => {
      const d = await call("review", ws.path, ws.base || "main");
      if (!d) return;
      const changed = JSON.stringify(this.rv[ws.path]?.data) !== JSON.stringify(d);
      this.rv[ws.path] = { data: d, at: Date.now() };
      // the changes moved: this workstream's cached diffs are stale
      if (changed) this.diffs[ws.path] = {};
      this.sel = this.sel || {};
      if (!this.sel[ws.path] && d.files?.length) this.sel[ws.path] = d.files[0].file;   // open the first file
      const sel = this.sel[ws.path];
      if (sel && !this.diffs[ws.path]?.[sel]) await this.loadDiff(ws, sel);
      if (changed) cx.notify();
    });
  }

  async loadDiff(ws, file) {
    const d = await call("review-diff", ws.path, ws.base || "main", file);
    if (d) (this.diffs[ws.path] = this.diffs[ws.path] || {})[file] = d.diff + (d.cut ? "\n(diff cut at 300 KB)" : "");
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
  // the row under the mouse (this.hov), for buttons that show only there
  hoverRow(id) {
    return (h, cx) => { const v = h ? id : this.hov === id ? null : this.hov; if (v !== this.hov) { this.hov = v; cx.notify(); } };
  }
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
    const rs = knownRoots();
    const want = new Set([this.root(), ...liveSessions().map((x) => projectOf(x.cwd, rs))].filter(Boolean));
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
    if (tab && tabProject(tab.id, knownRoots([root])) === root && tab.id !== this.wsTab) {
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
    // the folder it worked in last inside the project (cwds are in first-seen order)
    const folder = [...(h.cwds || [])].reverse().find((c) => projectOf(c, [root]) === root);
    if (!folder || !h.transcript_exists) return;
    // into the workstream's tab, like "+ agent" (a tab per resume splits one workstream over tabs)
    const fl = shared("pqmux.featlist");   // the Overview panel loads no features of its own
    const f = featureOf(folder, this.features[root] || (fl?.root === root ? fl.list : []));
    const ws = f ? wsOf(root, f) : null;
    const [space, tab] = ws ? wsTab(ws) : [spaceFor(root), null];
    const argv = [...claudeArgv(), "--resume", h.id];
    setShared("pqmux.view", "agent");
    if (tab && tabPanes(tab.id).all.length) {
      run("space.select", { id: space.id });
      run("tab.select", { id: tab.id });
      // pane.split takes no folder, and --resume finds the transcript by the folder it starts in
      splitIn(tab.id, "agent", ["/bin/sh", "-c", 'cd "$1" && shift && exec "$@"', "sh", folder, ...argv], { session: h.id });
    } else startTab("agent", { root, space, name: ws?.name || (h.title || "resumed").slice(0, 24), folder, argv, session: h.id });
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
  openFeature(root, f, feats) {
    const space = spaceFor(root);
    const tabs = tabsFor(space, f, feats);
    if (tabs.length) {
      run("space.select", { id: space.id });
      run("tab.select", { id: tabs[0].id });
    } else startTab("agent", { root, space, name: f.name, folder: f.path, argv: claudeArgv() });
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
    // clicking elsewhere with nothing typed closes the form (moving between its two fields doesn't)
    this.inAdd = 0;
    for (const st of [this.input, this.taskInput]) {
      st.on("focus", () => { this.inAdd++; });
      st.on("blur", (_e, cx) => {
        this.inAdd = Math.max(0, this.inAdd - 1);
        cx.timer.after(200, (cx) => {
          if (this.adding && !this.inAdd && !this.busy && !this.input.value().trim() && !this.taskInput.value().trim()) this.cancelAdding(cx);
        });
      });
    }
    this.input.focus();
    cx.notify();
  }
  cancelAdding(cx) {
    this.adding = false;
    this.inAdd = 0;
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
        launchIn(ws, "agent", null, task || null, f.setup || null);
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
    const draw = (panel) => (RENDER[panel] || RENDER.projects)(this, t, cx);
    if (this.flyout) return div().id(`fly-${this.panel}`).size_full().bg(t.background).child(draw(this.panel));
    if (collapsed() && (this.panel === "brand" || this.panel === "spacer")) return div().size_full();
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
    return draw(this.panel);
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
      return { ...p, space, ss, status, last, busy: busyTerminals(p.root) };
    }).sort((a, b) => b.last - a.last || a.name.localeCompare(b.name));
    // open projects first, where they first showed up (status and activity don't move them); the rest newest first
    const open = keepOrder("projects", rows.filter(isOpenProject), (r) => r.root);
    rows.splice(0, rows.length, ...open, ...rows.filter((r) => !isOpenProject(r)));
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
      needs.push(v_flex().id(`cp-npr-${q.key}`).px(8).py(4).flex_none().rounded(7).cursor_pointer()
        .hover((st) => st.bg(t.hover)).tooltip(`${q.pr.title || ""}\n${q.pr.url || ""}`)
        .on_click(() => { if (q.ws) { selectProject(q.root); setShared("pqmux.ws", q.ws); wantView(q.ws.main ? "overview" : "review", q.ws); } else if (q.pr.url) openIn(null, q.pr.url); })
        .child(h_flex().gap(6).items_center()
          .child(mark(t, "blocked"))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground)
            .child(`${base(q.root)} · ${q.ws ? q.ws.name : q.pr.title || ""}`))
          .when(Boolean(q.ws), (el) => el.child(linkBtn(t, `cp-nfix-${q.key}`, "fix", "Send the fix request to this workstream's agent (starts one if none)", () => sendToAgent(q.ws, q.fix), 11)))
          .when(Boolean(q.pr.url), (el) => el.child(linkBtn(t, `cp-nweb-${q.key}`, "web", "Open on GitHub", () => openIn(null, q.pr.url), 11))))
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

  // a rail item's status dot colour (null: no dot) and the dot itself
// the folded Projects: open projects as icons with a status dot; hover opens the full panels
  renderProjectRail(t, rows, selected, now) {
    this.projectList(t, rows, selected, now);   // keeps pqmux.porder (⌃1-9) current
    const open = rows.filter(isOpenProject);
    const item = (r) => {
      const col = statusColor(t, r.status);
      return div().id(`rl-p-${r.name}`).relative().size(40).flex_none().rounded(8).cursor_pointer()
        .flex().items_center().justify_center()
        .when(r.root === selected, (el) => el.bg(t.selected)).hover((st) => st.bg(r.root === selected ? t.selected : t.hover))
        .tooltip(r.name).on_click(() => selectProject(r.root))
        .child(r.icon ? div().size(24).rounded(5).overflow_hidden().child(image(r.icon).size(24))
          : h_flex().size(24).rounded(5).items_center().justify_center().bg(t.raised).text_size(13).font_semibold().text_color(t.muted).child((r.name[0] || "?").toUpperCase()))
        .map(railDot(t, col));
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
    const live = liveSessions().filter((x) => projectOf(x.cwd, knownRoots([root])) === root);
    const cur = shared("pqmux.ws");
    const item = (f) => {
      const st = worst(live.filter((x) => featureOf(x.cwd, feats) === f).map((x) => x.status));
      const col = statusColor(t, st);
      const on = cur?.path === f.path;
      return div().id(`rl-w-${f.name}`).relative().size(40).flex_none().rounded(8).cursor_pointer().flex().items_center().justify_center()
        .when(on, (el) => el.bg(t.selected)).hover((s2) => s2.bg(on ? t.selected : t.hover))
        .tooltip(`${f.name}${f.branch && f.branch !== f.name ? ` · ${f.branch}` : ""}`)
        .on_click(() => openWs(wsOf(root, f)))
        .child(div().text_size(13).font_semibold().text_color(on ? t.foreground : t.muted).child(f.main ? "m" : (f.name[0] || "?").toUpperCase()))
        .map(railDot(t, col));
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
    const active = rows.filter((r) => match(r) && isOpenProject(r));
    const rest = rows.filter((r) => match(r) && !isOpenProject(r));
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
        .tooltip(short(r.root)).on_hover(this.hoverRow(`p-${r.root}`))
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
      const [kind, rem, top] = groupCache(r.ss, now);
      const showCache = Boolean(kind) && kind !== "new" && kind !== "live" && kind !== "shell";
      return base_(r, `cp-p-${r.name}`, null).px(8).py(7)
        .child(v_flex().gap(3)
          .child(h_flex().gap(8).items_center()
            .child(icon(r, 18))
            .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_medium().text_color(t.foreground).child(r.name))
            .when(r.status && r.status !== "idle", (el) => el.child(mark(t, r.status)))
            .when(i < 9 && (r.root === selected || this.hov === `p-${r.root}`), (el) => el.child(keyHint(t, "⌃", i))))
          .child(h_flex().pl(26).gap(4).items_center().text_size(11.5).children(summary(r))
            .child(div().flex_1())
            .when(showCache, (el) => el.child(div().flex_none().text_size(11).text_color(kindColor(t, kind))
              .tooltip(cacheLong(kind, rem, top, now))
              .child(kind === "cold" ? "cache cold" : cacheText(kind, rem))))));
    };
    const line = (r, i) => base_(r, `cp-p-${r.name}`, 30).px(8)
      .child(h_flex().size_full().gap(8).items_center()
        .child(icon(r, 16))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(r.root === selected ? t.foreground : t.muted).child(r.name))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(r.last ? ago(r.last, now) : ""))
        .when(i < 9 && (r.root === selected || this.hov === `p-${r.root}`), (el) => el.child(keyHint(t, "⌃", i))));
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
    const live = liveSessions().filter((x) => projectOf(x.cwd, knownRoots([root])) === root);
    const activeTab = space?.tabs.find((x) => x.active)?.id;

    const plus = div().id("cp-add").px(6).rounded(5).text_size(15).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("New workstream: worktree + branch + Claude")
      // the press that closed the form (a click outside it) is this click: don't open it again
      .on_click((_e, cx) => (this.adding ? this.cancelAdding(cx) : Date.now() - (this.cancelledAt || 0) < 400 ? null : this.startAdding(cx))).child("+");

    const wl = feats.map((f) => wsOf(root, f));
    const wo = shared("pqmux.worder");
    if (!wo || wo.root !== root || JSON.stringify(wo.list) !== JSON.stringify(wl)) setShared("pqmux.worder", { root, list: wl });
    const rows = feats.map((f, fi) => {
      const tabs = tabsFor(space, f, feats);
      const kinds = shared("pqmux.kind") || {};
      const ss = live.filter((x) => featureOf(x.cwd, feats) === f && kinds[x.a.pane] !== "terminal");   // Claude in a terminal stays a terminal
      const status = worst(ss.map((x) => x.status));
      const [kind, rem, top] = groupCache(ss, now);
      const shown = shared("pqmux.ws")?.path === f.path;
      const git = [f.branch === f.name ? "" : f.branch || "no git", f.dirty ? `±${f.dirty}` : "", f.ahead ? `↑${f.ahead}` : "", f.behind ? `↓${f.behind}` : ""].filter(Boolean).join("  ");
      const id = f.name.replace(/[^a-zA-Z0-9-]/g, "_");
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
          .when(hov, (el) => el.child(linkBtn(t, `cp-s-${id}`, "+ agent", "Another Claude agent in this workstream", () => this.addSession(root, f, feats))))
          .when(hov, (el) => el.child(linkBtn(t, `cp-t-${id}`, "+ terminal", "A detached terminal in this workstream: it belongs to no agent", () => newDetached(wsOf(root, f)))))
          .when(hov && !f.main && !tabs.length, (el) => el.child(linkBtn(t, `cp-rm-${id}`, "remove", "Remove the worktree (branch kept)", (cx) => this.removeFeature(root, f, cx))))
          .when(Boolean(kind) && kind !== "live", (el) => el.child(div().id(`cp-wc-${id}`).flex_none().text_size(11.5).text_color(kindColor(t, kind))
            .tooltip(kind === "new" ? "no cache yet" : cacheLong(kind, rem, top, now)).child(cacheText(kind, rem))))
          .when(fi < 9 && (shown || hov), (el) => el.child(keyHint(t, "⌥⌘", fi))))
        .when(Boolean(f.task), (el) => el.child(div().pl(20).truncate().text_size(11.5).text_color(t.muted).child(f.task)))
        .when(Boolean(f.stage || chip || git), (el) => el.child(h_flex().pl(20).gap(8).items_center().text_size(11.5)
          .when(Boolean(f.stage), (el) => el.child(div().flex_none().px(5).rounded(4).text_size(10.5)
            .bg(t.raised).text_color(f.stage === "merged" ? t.done : f.stage === "review" ? t.accent : t.muted)
            .tooltip({ new: "No commits yet", active: "Work in progress (uncommitted changes)", review: "Committed work not yet merged: review it", merged: "Merged: finish it from the right-click menu" }[f.stage])
            .child(f.stage)))
          .when(Boolean(chip), (el) => el.child(div().id(`cp-pr-${id}`).flex_none().px(5).rounded(4).text_size(10.5).bg(t.raised)
            .text_color(chip[1]).cursor_pointer().tooltip(`${chip[2]} · ${prUrl || ""}\nclick: open on GitHub`)
            .on_click((e, cx) => { cx.stop_propagation(); if (prUrl) openIn(null, prUrl); }).child(chip[0])))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(git))));

      // everything running in the workstream, agents then terminals, in the strip's order: nothing
      // lives only behind a strip tab
      // the agents in their tabs' order (the strip's), then any outside those tabs
      const tps = new Map(tabs.map((tb) => [tb.id, tabPanes(tb.id)]));
      const inTabs = tabs.flatMap((tb) => tps.get(tb.id).agents.map((p) => ss.find((x) => x.a.pane === p.pane)).filter(Boolean));
      const ordered = [...inTabs, ...ss.filter((x) => !inTabs.includes(x))];
      const procs = shared("pqmux.procs") || {};
      // terminals under their owner: each agent's nested under it, the detached ones after the
      // agents (shells, then processes, named as in the lanes). Every terminal is listed once.
      const shellsHere = tabs.flatMap((tb) => {
        const tp = tps.get(tb.id), nm = namesFor(tp, procs);
        return [...tp.allShells.filter((p) => !procs[p.pane]), ...tp.allShells.filter((p) => procs[p.pane])]
          .map((p) => ({ p, tb, name: nm[p.pane], key: tp.keyOf(p) }));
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
          .tooltip(`${e ? e.cmd : p.cwd || p.title}\n${nested ? "This agent's terminal" : "Detached: belongs to no agent"}`)
          .on_click(() => {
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
          .when(e?.exit != null && e.exit !== 0, (el) => el.child(div().flex_none().text_size(11).text_color(col).child(`exit ${e.exit}`)))
          .when(pinned, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.muted).tooltip("Pinned under its agent (the drawer)").child("⤓ pinned")));
      };
      const n = ordered.length;
      const branch = (i) => div().text_size(11).text_color(t.dim).child(i === n - 1 ? "└" : "├");
      const sessionRows = ordered.flatMap((x, i) => {
        const [k, r] = cacheKind(x.s, now, x.status);
        const own = ownedBy(x.a.pane);
        const row = h_flex().id(`cp-ss-${x.a.address}`).h(24).pl(28).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
          .when(isFocused(x.a), (el) => el.bg(t.raised)).hover((s) => s.bg(t.hover))
          .on_click(() => {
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
          .child(div().flex_1().min_w(40).truncate().text_size(12).text_color(isFocused(x.a) ? t.foreground : t.muted)
            .child(x.s?.title || x.a.title || x.a.address))
          // the workstream row shows the cache; a session row only when it's about to expire
          .when(k !== "warm" && k !== "live", (el) => el.child(div().flex_none().text_size(11.5).text_color(kindColor(t, k)).tooltip(cacheLong(k, r, x.s, now)).child(cacheText(k, r))));
        return [row, ...own.map((y, j) => shellRow(y, j === own.length - 1, true))];
      });
      const shellRows = detached.length ? [
        div().pl(28).pt(3).text_size(10.5).font_medium().text_color(t.dim).tooltip("Terminals of this workstream that belong to no agent").child("DETACHED"),
        ...detached.map((y, j) => shellRow(y, j === detached.length - 1, false))] : [];
      return v_flex().gap(1).child(head).children(sessionRows).children(shellRows);
    });

    return v_flex().size_full().min_h(0).text_size(13)
      .child(this.heading(t, h_flex().gap(6).child("Workstreams").child(div().text_color(t.muted).child(base(root))), plus))
      .when(this.adding, (el) => el.child(v_flex().id("cp-adding").px(10).pb(8).gap(4)
        .on_key_down((e, cx) => { if (e.key === "escape") this.cancelAdding(cx); })
        .on_mouse_down_out((_e, cx) => {   // a click outside with nothing typed closes it (also when focus never came)
          if (!this.busy && !this.input.value().trim() && !this.taskInput.value().trim()) { this.cancelAdding(cx); this.cancelledAt = Date.now(); }
        })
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
    const rows = shown.map((h) => {
      const id = h.id.slice(0, 8);
      const canResume = h.transcript_exists && (h.cwds || []).some((c) => projectOf(c, [root]) === root);
      const title = histTitle(h);
      const hov = this.hov === `h-${id}`;
      return v_flex().id(`cp-h-${id}`).px(8).py(4).gap(1).rounded(7).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_hover(this.hoverRow(`h-${id}`))
        .on_click(() => openPast(root, h, canResume))
        .tooltip(`${h.first_prompt || ""}\n\n${h.id}\nclick: read the conversation`.trim())
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(title))
          // one fixed slot: nothing appears on hover (Resume, Delete and the log are in the dialog)
          .child(div().w(12).flex_none().text_size(12).text_color(hov ? t.foreground : t.dim).child("›")))
        .child(div().truncate().text_size(11).text_color(t.dim)
          .child([h.workstream || "-", `${h.prompts || 0} prompt${h.prompts === 1 ? "" : "s"}`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "", h.last_active ? `${ago(h.last_active, now)} ago` : "", !h.transcript_exists ? "log only" : ""].filter(Boolean).join(" · ")));
    });
    const more = all.length > 5 ? div().id("cp-h-more").px(8).py(2).text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.historyOpen = !this.historyOpen; cx.notify(); })
      .child(this.historyOpen ? "show fewer" : `show all ${all.length}`) : null;
    return v_flex().pt(10).gap(1)
      .child(h_flex().px(8).h(24).items_center().justify_between().text_size(11.5).font_medium().text_color(t.dim)
        .child(Boolean(this.history[root]) && !all.length ? "Ended sessions · none" : "Ended sessions")
        .when(all.length > 0, (el) => el.child(div().opacity(0.8).child(String(all.length)))))
      .when(!this.history[root], (el) => el.child(div().px(8).text_size(11.5).text_color(t.dim).child("reading past sessions…")))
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
      if (collapsed()) { run("layout.resize", { id: "nav", px: RAIL }); run("layout.resize", { id: "features-col", px: RAIL }); }
    }
    autoRails(this.vw);
    const tab = shownTab();
    if (!tab) return;
    const sel = shared("pqmux.project");
    const tabRoot = tabProject(tab.id, knownRoots());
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
    setPanes(inWork ? drawer : null, !away && side, drawerCollapsed(tp), !away && agentBarHidden(tab, tp, side));   // the drawer belongs to Work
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
    if (!pane) return false;
    const tab = e.tab || pane.tab;
    // its own terminal beside it (a new workstream's install command). The Set makes sure it runs
    // once even if the expectation's update were lost: a repeat would open a terminal every 0.1 s.
    this.ranSetup = this.ranSetup || new Set();
    if (e.setup && !this.ranSetup.has(e.id)) {
      this.ranSetup.add(e.id);
      const proc = newProc("setup", e.setup.cmd);
      // quiet: it runs beside the agent without taking the view
      const dp = ((shared("pqmux.depth") || {})[pane.pane] ?? e.depth ?? 0) + 1;   // both halves of the split
      setIn("pqmux.depth", pane.pane, dp);
      expect({ kind: "terminal", tab, known: tabPanes(tab).all.map((p) => p.pane).concat(pane.pane), quiet: true, proc, owner: pane.pane, depth: dp });
      run("pane.split", { direction: "down", pane: pane.pane, argv: procArgv(e.setup.ws, e.setup.cmd, proc.id) });
    }
    const up = e.kind !== "agent" || agents().some((a) => a.pane === pane.pane);   // Claude is up
    // lock the pane in: a later pane in the same tab (that setup terminal) is not it
    updateExpected(e, { pane: pane.pane, tab, setup: null, shown: up });
    if (e.depth != null && (shared("pqmux.depth") || {})[pane.pane] == null) setIn("pqmux.depth", pane.pane, e.depth);
    const kind = e.kind === "agent" ? "agent" : "terminal";
    if ((shared("pqmux.kind") || {})[pane.pane] !== kind) setIn("pqmux.kind", pane.pane, kind);
    if (e.kind !== "agent") {
      if (e.owner) setIn("pqmux.owner", pane.pane, e.owner);
      if (e.proc) setIn("pqmux.procs", pane.pane, { ...e.proc, at: Date.now() });
      // the split focused the new shell's bare pane, and the agent block shows a focused pane: give
      // the block its agent back first; the shell gets the keyboard once its own block shows it
      const ag = tabPanes(tab).agents.length ? agentFor(tab, tabPanes(tab)) : null;
      if (ag && tab === shownTab()?.id) run("agent.focus", { terminal: ag });
      if (e.drawer) pinDrawer(tab, pane.terminal);
      else if (!e.quiet) showShell(tab, pane.terminal);
      return false;
    }
    // picked at once, even before Claude registers: the strip marks it and the old agent isn't
    // taken as the shown one meanwhile (clickedAgent holds it until it registers)
    if (up || !e.pane) pickAgent(tab, pane.terminal);
    return true;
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
    const btn = (id, text, solid, fn) => textBtn(t, id, text, solid, fn, { h: 30, px: 14, dim: solid && np.busy });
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
          text = `${text.slice(0, HEAD)}\n\n---\n\n*… ${Math.round((cut - HEAD) / 1000)}k characters in the middle left out: "Full log" opens all of it …*\n\n---\n\n${tail.slice(tail.indexOf("\n## ") + 1 || 0)}`;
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
      .on_key_down((e) => { if (e.key === "escape") close(); })
      .child(h_flex().flex_none().px(18).pt(14).pb(10).gap(10).items_center().border_b_1().border_color(t.border)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(15).font_semibold().text_color(t.foreground).child(title))
          .child(div().truncate().text_size(11.5).text_color(t.dim).child(meta)))
        .when(Boolean(canResume), (el) => el.child(textBtn(t, "past-resume", "Resume", true, () => { this.resumeSession(root, h); close(); },
          { tip: "Continue this conversation in a new agent of its workstream" })))
        .when(!canResume, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim)
          .tooltip(h.transcript_exists ? "It worked outside this project" : "Its transcript is gone: only this readable log is left").child("can't resume")))
        .child(textBtn(t, "past-del", "Delete…", false, () => { close(); askDelete({ id: h.id, title }); }, { tip: "Delete this conversation for good (asks first)" }))
        .child(textBtn(t, "past-log", "Full log", false, () => openIn("Visual Studio Code", h.log), { tip: "Open the whole readable conversation in VS Code" }))
        .child(textBtn(t, "past-close", "Close", false, close, { tip: "Esc" })))
      .child(div().id("past-body").flex_1().min_h(0).px(22).py(14).overflow_y_scrollbar().child(body));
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
        .on_click(() => openIn(null, `${home()}/.config/herdr-app/${x.src}`))
        .child(image(x.src).w(w).h(h));
    };
    const inReadme = new Set((o?.readme_parts || []).filter((p) => p.img).map((p) => p.img.src));
    const shots = (o?.shots || []).filter((x) => !inReadme.has(x.src));
    const section = (title, extra) => h_flex().pt(18).pb(6).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title).when(extra != null, (el) => el.child(extra));
    const btn = (id, label, solid, fn, tip) => textBtn(t, id, label, solid, fn, { tip });
    const short = ws.path.startsWith(home()) ? "~" + ws.path.slice(home().length) : ws.path;

    // scripts, grouped
    const groups = {};
    for (const sc of o?.scripts || []) (groups[sc.group] = groups[sc.group] || []).push(sc);
    // each script's latest run in this workstream: running (a click shows it) or how it ended
    const procs = shared("pqmux.procs") || {};
    const panesHere = allPanes().filter((p) => p.cwd && within(p.cwd, ws.path));
    const lastRun = (sc) => panesHere.map((p) => ({ p, e: procs[p.pane] })).filter((r) => r.e?.cmd === sc.cmd)
      .sort((a, b) => b.e.at - a.e.at)[0];
    const pinnedHere = (p) => isPinned(p.terminal);
    const scriptRow = (g, sc, i) => {
      const run_ = lastRun(sc);
      const going = run_ && run_.e.exit == null;
      const [mk, col] = run_ ? procState(t, run_.e) : ["", t.dim];
      const show = () => { setShared("pqmux.view", "terminal"); showShell(run_.p.tab, run_.p.terminal); };
      const runIt = () => launchIn(ws, "terminal", sc.cmd, null, null, sc.name);
      // the glyph is the state, as in the tree (▶ running, ✓ done, ✗ failed); Run is a button
      return h_flex().id(`ov-s-${g}-${i}`).h(28).px(8).gap(10).items_center().rounded(6)
        .hover((s) => s.bg(t.hover)).tooltip(sc.cmd)
        .child(h_flex().w(14).flex_none().justify_center().text_size(11).text_color(col).child(mk.slice(0, 1)))
        .child(div().w(180).flex_none().truncate().text_size(12.5).text_color(t.foreground).child(sc.name))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).font_family("Menlo").child(sc.cmd))
        .when(Boolean(run_), (el) => el.child(div().w(64).flex_none().text_size(11.5).text_color(col)
          .child(going ? "running" : run_.e.exit === 0 ? "done" : `exit ${run_.e.exit}`)))
        .when(Boolean(run_), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim)
          .child([going ? "" : `${ago(run_.e.at / 1000, now)} ago`, pinnedHere(run_.p) ? "pinned" : "",
            (() => { const tp = tabPanes(run_.p.tab); return isDetachedKey(tp.keyOf(run_.p)) ? "detached" : "agent's"; })()].filter(Boolean).join(" · "))))
        // the buttons in a fixed slot so the status column lines up
        .child(h_flex().w(120).flex_none().gap(6).justify_end()
          .when(!going, (el) => el.child(btn(`ov-sr-${g}-${i}`, "Run", false, runIt, `Run in a new terminal: ${sc.cmd}`)))
          .when(Boolean(run_), (el) => el.child(btn(`ov-ss-${g}-${i}`, "Show", false, show))));
    };
    const scriptRows = Object.entries(groups).map(([g, list]) => v_flex().gap(1)
      .child(div().pt(6).pb(2).text_size(11).text_color(t.dim).child(g))
      .children(list.map((sc, i) => scriptRow(g, sc, i))));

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
    const histRows = hist.slice(0, 12).map((h) => {
      const id = h.id.slice(0, 8);
      const canResume = h.transcript_exists && (h.cwds || []).some((c) => within(c, ws.path));
      return h_flex().id(`ov-h-${id}`).px(8).py(5).gap(10).items_center().rounded(6).hover((s) => s.bg(t.hover))
        .tooltip(`${h.first_prompt || ""}`.slice(0, 400))
        .child(h.live ? mark(t, hereLive.find((x) => x.s?.id === h.id)?.status || "idle") : div().flex_none().w(8).h(8).rounded(4).bg(t.border))
        .child(v_flex().flex_1().min_w(0)
          .child(div().truncate().text_size(12.5).text_color(t.foreground).child(histTitle(h)))
          .child(div().truncate().text_size(11).text_color(t.dim)
            .child([h.last_active ? `${ago(h.last_active, now)} ago` : "", `${h.prompts || 0} prompt${h.prompts === 1 ? "" : "s"}`, h.cost_usd ? `$${h.cost_usd.toFixed(2)}` : "", (h.branches || []).filter((b) => b !== ws.branch).join(", "), h.live ? openWhere(h) : ""].filter(Boolean).join(" · "))))
        .when(canResume && !h.live, (el) => el.child(btn(`ov-hr-${id}`, "Resume", false, () => this.resumeSession(ws.root, h))))
        .when(!h.live, (el) => el.child(btn(`ov-hd-${id}`, "Delete", false, () => askDelete({ id: h.id, title: histTitle(h) }), "Delete this conversation for good (asks first)")))
        .when(h.live && hereLive.some((l) => l.s?.id === h.id), (el) => el.child(btn(`ov-ho-${id}`, "Show", false, () => jumpTo(hereLive.find((l) => l.s?.id === h.id)))))
        .child(btn(`ov-hl-${id}`, "Log", false, () => openIn("Visual Studio Code", h.log)));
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
        .child(btn("ov-agent", hereLive.length ? "+ agent" : "Start Claude", !hereLive.length, () => launchIn(ws, "agent"), "A new Claude Code agent in this workstream"))
        .child(btn("ov-term", "+ detached shell", false, () => newDetached(ws), "A new terminal in this workstream that belongs to no agent"))
        .when(!ws.main, (el) => el.child(btn("ov-review", "Review", false, () => showView("review"), "Diff against the base branch, comment on lines, send to the agent")))
        .when(Boolean(o?.setup), (el) => el.child(btn("ov-setup", `Set up: ${o?.setup}`, false, () => launchIn(ws, "terminal", o.setup, null, null, "setup"), "Install dependencies in a terminal")))
        .when(Boolean(o?.web?.url), (el) => el.child(btn("ov-web", `${o.web.host === "github.com" ? "GitHub" : o.web.host === "gitlab.com" ? "GitLab" : o.web.host} ↗`, false,
          () => openIn(null, ws.main ? o.web.url : `${o.web.url}/tree/${ws.branch}`),
          ws.main ? `Open ${o.web.url} in the browser` : `Open the ${ws.branch} branch on ${o.web.host} (once pushed)`)))
        .child(btn("ov-code", "VS Code ↗", false, () => openIn("Visual Studio Code", ws.path))))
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
      .child(section("Sessions", String(hist.length)))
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
    const btn = (id, label, solid, fn, tip) => textBtn(t, id, label, solid, fn, { tip, h: 26, px: 10, size: 12 });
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
      .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(12)   // its folder dim, so same-named files differ
        .when(f.file.includes("/"), (el) => el.child(div().flex_shrink(1).min_w(0).truncate().text_color(t.dim).child(f.file.slice(0, f.file.lastIndexOf("/") + 1))))
        .child(div().flex_none().text_color(t.foreground).child(f.file.split("/").pop())))
      .when(f.new, (el) => el.child(div().text_size(10.5).text_color(t.done).child("new")))
      .child(div().flex_none().text_size(11).text_color(t.done).child(f.add != null ? `+${f.add}` : "bin"))
      .child(div().flex_none().text_size(11).text_color(t.blocked).child(f.del ? `−${f.del}` : ""))
      .when(comments.some((c) => c.file === f.file), (el) => el.child(div().text_size(10.5).text_color(t.accent).child("●"))));

    // the selected file's diff, line by line; click a line to comment on it
    const rows = [];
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
    const uw = unopenedWs(shownTab());
    if (uw) {
      return v_flex().size_full().items_center().justify_center().gap(10)
        .child(div().text_size(13).text_color(t.muted).child(`No agent or terminal in ${uw.name} yet`))
        .child(h_flex().gap(8)
          .child(textBtn(t, "cp-uw-agent", "Start Claude", true, () => launchIn(uw, "agent")))
          .child(textBtn(t, "cp-uw-term", "Open a terminal", false, () => { setShared("pqmux.view", "terminal"); launchIn(uw, "terminal"); })));
    }
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child(root ? `Nothing open in ${base(root)}` : "Pick a project"))
      .when(Boolean(root), (el) => el.child(h_flex().gap(8)
        .child(textBtn(t, "cp-ep-agent", "Start Claude in main", true, () => startTab("agent", { root, name: "main", folder: root, argv: claudeArgv() })))
        .child(textBtn(t, "cp-ep-term", "Open a terminal", false, () => { setShared("pqmux.view", "terminal"); startTab("terminal", { root, name: "main", folder: root }); }))))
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
          .child(label("LATEST FROM CLAUDE"))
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

  renderEmpty(t, kind) {
    const agent = kind === "agent";
    if (agent && startingAgent(shownTab()?.id)) {
      return v_flex().size_full().items_center().justify_center().gap(10)
        .child(div().text_size(13).text_color(t.muted).child("Starting Claude…"));
    }
    return v_flex().size_full().items_center().justify_center().gap(10)
      .child(div().text_size(13).text_color(t.muted).child(agent ? "No Claude session in this workstream" : "No terminal in this workstream"))
      .child(h_flex().gap(8)
        .child(textBtn(t, `cp-empty-${kind}`, agent ? "New Claude agent" : "New terminal", true, () => newPane(kind)))
        .child(textBtn(t, `cp-empty2-${kind}`, agent ? "New terminal" : "New Claude agent", false, () => newPane(agent ? "terminal" : "agent"))));
  }

  // the terminals column with no terminal in the workstream
  renderEmptySide(t) {
    const { tab, away, tp } = shownTabPanes();
    const det = isDetachedScope(tp);
    const msg = away || !tab ? "Terminals of the selected workstream show here"
      : det ? "No detached terminal in this workstream" : "This agent has no terminals";
    // the agent has none but the workstream has detached ones: name them, one click away
    const others = tab && !away && !det ? tp.detached : [];
    const names = others.length ? namesFor(tp, shared("pqmux.procs") || {}) : {};
    return v_flex().size_full().items_center().pt(120).gap(10).px(16)
      .child(div().text_size(13).text_color(t.muted).child(msg))
      .when(Boolean(tab) && !away, (el) => el.child(textBtn(t, "cp-side-new", det ? "+ detached shell" : "+ shell for this agent", false, () => newPane("terminal"))))
      .when(others.length > 0, (el) => el.child(v_flex().pt(14).gap(6).items_center()
        .child(div().text_size(11.5).text_color(t.dim).child(`Detached in this workstream (${others.length})`))
        .child(h_flex().gap(6).flex_wrap().justify_center().children(others.map((p) => textBtn(t, `cp-side-det-${p.pane}`, `❯ ${names[p.pane] || "shell"}`, false, () => showShell(tab.id, p.terminal), { h: 24, px: 9, size: 12, tip: "Show it (the column switches to Detached)" }))))))
      .child(div().text_size(11.5).text_color(t.dim).child("⌘T new shell · ⌘\\ hide"));
  }

  // lane "agents": the views and the agent tabs over the agent (panel "sessions"); lane "terminals":
  // the terminal tabs at the top of the side column (panel "sidetabs")
  renderSessions(t, lane = "agents") {
    const now = this.now;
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
    const closeX = (id, p, what, on) => div().id(id).w(14).flex_none().flex().justify_center().rounded(4).text_size(12)
      .text_color(on ? t.muted : t.dim).opacity(on ? 1 : 0.45)
      .hover((s) => s.bg(t.hover).text_color(t.foreground).opacity(1)).tooltip(`Close this ${what} (ends it) · middle-click the tab`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); closePane(p); })
      .child("×");
    // which lane has the keyboard: only its current tab gets the accent border (the other lane's
    // current tab a neutral one), its label lights up and a bar runs under it; cmd-1..9 pick its tabs
    const drawerKeys = Boolean(drawer) && focused()?.terminal === drawer;
    const keyLane = !tab || !work ? null : drawerKeys ? "drawer" : laneOf(tp);
    const tabEl = (id, on, color, l) => h_flex().id(id).h(26).pl(8).pr(4).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
      .border_1().border_color(on ? (keyLane === l ? color : keyLane === "drawer" ? t.border : t.muted) : t.border).when(on && !(l === "terminals" && keyLane === "drawer"), (el) => el.bg(t.selected))
      .hover((s) => s.bg(on ? t.selected : t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    // the × slot: always 14 px; middle-click on the tab closes it too
    const xSlot = (p, what, on, id) => (el) => el
      .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); if (canClose) closePane(p); })
      .child(canClose ? closeX(id, p, what, on) : div().w(14).flex_none());

    // this workstream's agents in other app tabs (an older resume, another space): a click goes there
    const curWs = shared("pqmux.ws");
    const elsewhere = curWs && tab && tp.all.some((p) => p.cwd && within(p.cwd, curWs.path))
      ? keepOrder(`away:${tab.id}`, live.filter((x) => x.a.tab !== tab.id && x.pane && within(x.cwd, curWs.path)), (x) => x.a.pane) : [];
    const num = (i) => (el) => el.when(i != null && i < 9, (e) => e.child(div().flex_none().text_size(10).text_color(t.dim).child(String(i + 1))));
    const laneLabel = (name, l, tip) => div().id(`cp-lane-${l}`).flex_none().pr(2).text_size(10.5).font_medium()
      .text_color(keyLane === l ? t.accent : t.dim).tooltip(tip).child(name.toUpperCase());
    const curAgent = tab ? (clickedAgent() || agentFor(tab.id, tp)) : null;
    // titles truncate only when the lane is short of room
    const mainW = W >= 9999 ? 900 : W;   // this lane's own width (the main column)
    const agentTitleW = Math.max(120, Math.min(420, Math.floor((mainW - 220 - (sideOpen() ? 0 : 160)) / Math.max(1, tp.agents.length + elsewhere.length)) - 90));
    const agentTab = (p, jump, i) => {
      const x = live.find((l) => l.a.pane === p.pane);
      const a = agents().find((g) => g.pane === p.pane);
      const st = x?.status ?? a?.status;
      const [k, r] = cacheKind(x?.s, now, st);
      const on = !jump && p.terminal === curAgent;
      const id = `cp-at-${p.pane}`;
      const s = x?.s || {};
      const tip = [s.title || p.title, [s.model?.replace(/^Claude /, ""), s.ctx_pct != null ? `context ${Math.round(s.ctx_pct)}%` : "", s.hit != null ? `cache hit ${Math.round(s.hit * 100)}%` : ""].filter(Boolean).join(" · "),
        cacheLong(k, r, s, now), jump ? "In another tab: click to go there" : ""].filter(Boolean).join("\n");
      return tabEl(id, on, t.accent, "agents").tooltip(tip)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "agent", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => (jump ? jumpTo(jump) : pickAgent(tab.id, p.terminal)))
        .when(Boolean(jump), (el) => el.opacity(0.7))
        .when(true, num(jump ? null : i))
        .child(mark(t, st !== "working" && st !== "shell" && s.asks ? "blocked" : st))
        .child(div().max_w(agentTitleW).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(s.title || p.name || p.title || p.terminal))
        // the dot says it works; the timer only when the cache is about to expire (the bar and the
        // left column show it otherwise)
        .when(k === "warning", (el) => el.child(div().flex_none().text_size(11).text_color(kindColor(t, k)).child(cacheText(k, r))))
        .when(!jump, xSlot(p, "agent", on, `cp-ax-${p.pane}`));
    };
    // a terminal tab; the drawer's one focuses the drawer
    const openShell = (p) => showShell(tab.id, p.terminal);
    const names = namesFor(tp, procs);   // the same names as the tree and the drawer
    const ff = focused()?.terminal;
    const curTerm = ff !== drawer && tp.shells.some((p) => p.terminal === ff) ? ff : sideOpen() ? shownShell : null;
    // a crowded terminals lane: tabs not current show a short name (the + and ⇥ never move)
    // tabs that aren't current shrink (their names truncate) so the current one and + never clip
    const shrinkable = (el, on) => (on ? el : el.flex_shrink(1).min_w(48).overflow_hidden());
    const nameW = () => 140;
    const shellTab = (p, i) => {
      const on = p.terminal === curTerm;
      const id = `cp-st-${p.pane}`;
      const rc = runningCmd(p);
      return shrinkable(tabEl(id, on, t.accent, "terminals"), on).tooltip(p.cwd || p.title)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => openShell(p))
        .when(true, num(i))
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
        .when(true, num(i))
        .child(div().text_size(11).text_color(col).child(mk.slice(0, 1)))
        .child(div().min_w(24).flex_shrink(1).max_w(nameW(on)).truncate().text_size(12).text_color(on ? t.foreground : t.muted).child(e.name))
        .when(Boolean(ports), (el) => el.child(div().text_size(11).text_color(t.dim).child(ports)))
        .when(true, xSlot(p, "process", on, `cp-px-${p.pane}`));
    };
    const noAgentHere = !agentFolderOk(tp.all[tp.all.length - 1]?.cwd);
    const plus = (kind) => h_flex().id(`cp-new-${kind}`).h(26).px(8).flex_none().items_center().rounded(6).cursor_pointer()
      .text_size(12).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(kind === "agent" && noAgentHere, (el) => el.opacity(0.4))
      .tooltip(kind === "agent" ? (noAgentHere ? "Not a project folder: agents start only in a project" : "New Claude agent in this workstream") : isDetachedScope(tp) ? "New detached terminal in this workstream" : "New terminal for the shown agent")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => newPane(kind)).child(kind === "agent" ? "+ agent" : "+ shell");

    // cache summary for the agent being shown
    let summary = div();
    const shownA = tab ? clickedAgent() || agentFor(tab.id, tp) : null;
    const act = live.find((x) => x.a.address === shownA && tp.agents.some((p) => p.pane === x.a.pane));
    if (act) {
      const [k, r] = cacheKind(act.s, now, act.status);
      const s = act.s || {};
      const ttl = s.ttl >= 3600 ? "1 h" : "5 min";
      const until = s.last_api ? new Date((s.last_api + s.ttl) * 1000).toTimeString().slice(0, 5) : "";
      const text = k === "live" ? "working" : k === "warm" || k === "warning" ? (tier >= 3 && until ? `◷ ${dur(r)} left · until ${until}` : `◷ ${dur(r)} left`)
        : k === "cold" ? (tier >= 2 ? `cache expired ${ago(s.last_api + s.ttl, now)} ago` : "cache cold") : tier >= 2 ? "no cache yet" : "no cache";
      const tip = k === "live" ? "Working: each API call refreshes the prompt cache."
        : k === "warm" || k === "warning" ? `Prompt cache (${ttl}) stays warm until ${until}. Send before then to reuse it.`
        : k === "cold" ? "The cache expired: the next prompt writes it again (full price for the whole context)."
        : "No API call yet.";   // the bar: prompt cache time left
      const frac = k === "live" ? 1 : r != null && r > 0 ? r / s.ttl : 0;
      const ctx = s.ctx_pct != null ? h_flex().flex_none().gap(7).items_center()
        .when(tier >= 3, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Context")))
        .child(ctxBar(t, s, tier >= 3 ? 120 : 60, "cp-ctx-main"))
        .when(tier >= 2, (el) => el.child(div().text_size(11.5).text_color(t.muted).child(`${Math.round(s.ctx_used / 1000)}k / ${s.ctx_size >= 1e6 ? `${s.ctx_size / 1e6}M` : `${Math.round(s.ctx_size / 1000)}k`}`))) : null;
      const cost = s.cost != null ? div().flex_none().text_size(11.5).text_color(s.cost >= 5 ? t.working : t.muted).tooltip("This session's cost so far").child(`$${s.cost.toFixed(2)}`) : null;
      summary = h_flex().flex_none().gap(tier >= 2 ? 14 : 10).items_center()
        .when(Boolean(ctx), (el) => el.child(ctx)).when(Boolean(cost), (el) => el.child(cost))
        .child(h_flex().id("cp-cache").flex_none().gap(7).items_center().tooltip(tip)
        .when(tier >= 2, (el) => el.child(div().w(44).h(4).rounded(2).bg(t.raised).child(div().h_full().rounded(2).bg(kindColor(t, k)).w(Math.round(44 * frac)))))
        .child(div().text_size(11.5).text_color(kindColor(t, k)).child(text)));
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
        ? div().id("cp-work-need").px(4).rounded(3).bg(t.blocked).tooltip(`${n} agent${n > 1 ? "s" : ""} here; the orange count needs you`).text_size(10.5).font_semibold().text_color(t.background).child(`!${attention(now).filter((q) => q.rank <= 1 && tp.agents.some((p) => p.pane === q.x.a.pane)).length}`)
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
        .child(tier >= 1 ? "Card" : "▤") : null;
    // terminals in their order (cmd-N follows it): processes show their state, the drawer's is marked
    const colShells = tp.shells.filter((p) => p.terminal !== drawer);   // the drawer's shows only there
    const termTabs = colShells.map((p, i) => (procs[p.pane] ? procTab(p, i) : shellTab(p, i)));
    const sizeWatch = (el) => el.on_size_change((size, cx) => {
      const w = Math.round(size.width / (settings().zoom || 1));
      if (Math.abs(w - (this.barW || 0)) >= 4) { this.barW = w; cx.notify(); }
    });
    // a lane row: label, tabs (scrolling), then fixed buttons; a 2 px bar under it while it has the keyboard
    const laneRow = (id, l, kids) => sizeWatch(v_flex().id(id).size_full().text_size(12))
      .child(h_flex().flex_1().min_h(0).px(8).gap(6).items_center().children(kids))
      .child(div().flex_none().h(2).mx(8).rounded(1).bg(keyLane === l ? t.accent : "#00000000"));
    if (lane === "terminals") {
      const hide = div().id("cp-side-hide").flex_none().px(6).rounded(5).text_size(12).text_color(t.dim).cursor_pointer()
        .hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip("Hide the terminals column (⌘\\)")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => toggleSide()).child("⇥");
      // whose terminals these are, always named: the shown agent's, or the workstream's detached ones;
      // a two-way switch [Agent | Detached n] picks which
      const det = isDetachedScope(tp);
      const ownerA = det ? null : tp.agents.find((p) => p.pane === tp.scope);
      const ownerName = ownerA ? (sessionsNow()[ownerA.terminal]?.title || ownerA.name || ownerA.title || ownerA.terminal) : (shared("pqmux.ws")?.name || "");
      const segBtn = (id, label, on, fn, tip) => div().id(id).flex_none().px(7).h(20).flex().items_center().rounded(5).text_size(11.5).cursor_pointer()
        .when(on, (el) => el.bg(t.selected).text_color(t.foreground)).when(!on, (el) => el.text_color(t.dim).hover((st) => st.bg(t.hover).text_color(t.foreground)))
        .tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(fn).child(label);
      const scopeSwitch = tab && tp.agents.length
        ? h_flex().flex_none().p(2).gap(2).rounded(7).bg(t.raised)
          .child(segBtn("cp-scope-a", "Agent", !det, () => setScope(tab.id, false), "The shown agent's own terminals"))
          .child(segBtn("cp-scope-d", `Detached ${tp.detached.length}`, det, () => setScope(tab.id, true), "Terminals of this workstream that belong to no agent")) : null;
      return laneRow("cp-sidebar", "terminals", [
        laneLabel(det ? "Detached" : "Terminals", "terminals", det
          ? "Terminals of this workstream that belong to no agent. With one focused: ⌘1-9 pick, ⇧⌘[ ] step, ⌘T new, ⌘W close"
          : `Terminals of the agent "${ownerName}". With one focused: ⌘1-9 pick, ⇧⌘[ ] step, ⌥⇧⌘← → move, ⌘T new, ⌘W close`),
        h_flex().id("cp-ttabs").flex_1().min_w(0).gap(6).items_center().overflow_hidden().children(tab ? termTabs : []),
        ...(tab && colShells.length ? [plus("terminal")] : []), ...(scopeSwitch ? [scopeSwitch] : []), hide]);
    }
    if (lane === "agents") {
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
            : [div().font_medium().text_color(t.muted).child(`${base(ws.root)} · ${ws.name}`), div().child(ws.branch || ""), div().flex_1().min_w(0).truncate().child(ws.task || ""),
              ...(unopenedWs(tab) ? [div().flex_none().child("no agent here yet"), linkBtn(t, "cp-uw-plus", "+ agent", `A new Claude agent in ${ws.name}`, () => launchIn(ws, "agent"), 12)] : [])]);
      }
      return laneRow("cp-agentbar", "agents", [
        laneLabel("Agents", "agents", "This workstream's Claude sessions. With one focused: ⌘1-9 pick, ⇧⌘[ ] step, ⌥⇧⌘← → move, ⌘T new, ⌘W close"),
        h_flex().id("cp-atabs").flex_1().min_w(0).gap(6).items_center().overflow_x_scrollbar()
          .children([...tp.agents.map((p, i) => agentTab(p, null, i)), ...elsewhere.map((x) => agentTab(x.pane, x))]),
        // the shown agent's meters beside its tabs (dimmed while a terminal has the keyboard)
        div().flex_none().opacity(!keyLane || keyLane === "agents" ? 1 : 0.6).child(summary),
        plus("agent"), ...(sideTerms ? [sideTerms] : [])]);
    }
    // the view bar: views, VS Code
    return sizeWatch(h_flex().id("cp-bar").size_full().px(10).gap(8).items_center().min_w(0).text_size(12))
      .child(h_flex().flex_none().p(2).gap(2).rounded(8).bg(t.raised)
        .child(seg("overview", "Overview")).child(seg("work", "Work", tp.agents.length + elsewhere.length))
        .child(seg("review", "Review")).child(seg("changes", "Changes")).child(seg("files", "Files")))
      .child(div().flex_1().min_w(0))
      .when(Boolean(cardBack), (el) => el.child(cardBack))
      .child(vscode);
  }

  // the header over the terminal pinned under the agent: what it is, back to the column, unpin
  renderDrawerBar(t) {
    const tab = shownTab();
    const tp = tab ? tabPanes(tab.id) : NO_PANES;
    const d = tab ? drawerFor(tp) : null;
    const p = tp.shells.find((x) => x.terminal === d);
    if (!p) return div();
    const procs = shared("pqmux.procs") || {};
    const e = procs[p.pane];
    const [mk, col] = e ? procState(t, e) : ["❯", t.dim];
    const lit = focused()?.terminal === d;
    const folded = drawerCollapsed(tp);
    const rc = runningCmd(p);
    const link = (id, label, tip, fn) => div().id(id).flex_none().px(6).rounded(5).text_size(11.5).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); fn(); }).child(label);
    return v_flex().size_full()
      .child(div().flex_none().h(2).bg(lit ? t.accent : "#00000000"))
      .child(h_flex().id("cp-drawerbar").flex_1().px(10).gap(7).items_center().text_size(11.5)
        .tooltip(`${e ? e.cmd : p.title || p.cwd}\nRight-click: move to the column, close…`)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openMenu({ menu: "terminal", terminal: p.terminal, pane: p.pane }, 20); })
        .on_click(() => (folded ? toggleDrawer() : focusTerm(d)))
        .child(div().flex_none().text_size(10.5).font_medium().text_color(lit ? t.accent : t.dim).child("PINNED"))
        .child(div().flex_none().text_color(col).child(mk))
        .child(div().flex_none().max_w(200).truncate().text_color(t.foreground).child(namesFor(tp, procs)[p.pane]))
        .when(Boolean(rc), (el) => el.child(div().min_w(0).flex_shrink(1).max_w(260).truncate().text_color(t.dim).child(rc)))
        .child(div().flex_1())
        .child(link("cp-dr-send", "⌥⌘↩ send to agent", "Paste its selection, else its last lines, into the agent's prompt (not sent)", () => sendTerminalToAgent(d)))
        .child(link("cp-dr-x", folded ? "▸ show" : "▾ hide", folded ? "Show the pinned terminal (⌃`)" : "Fold it to this bar (⌃`); it stays pinned and keeps running", () => toggleDrawer())));
  }
}
