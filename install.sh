#!/usr/bin/env bash
# Install PqMultiplexer into Herdr.app (macOS).
#   ./install.sh            layout, mod, theme, pqmux-history, keys
#   ./install.sh --claude   also the Claude Code skills and hooks (session history, handoffs)
#   ./install.sh --link     symlink the mod instead of copying (for hacking on it)
# Never overwrites an existing file of yours: rerun with --force to replace this project's files.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
H="$HOME/.config/herdr-app"
claude=0 link=0 force=0
for a in "$@"; do
  case "$a" in
    --claude) claude=1 ;; --link) link=1 ;; --force) force=1 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done
command -v herdr-app >/dev/null || { echo "herdr-app not found: install Herdr.app first (herdr.dev)" >&2; exit 1; }
[[ -d $H ]] || { echo "$H missing: start Herdr.app once first" >&2; exit 1; }

put() {  # put SRC DST
  if [[ -e $2 || -L $2 ]] && ((!force)); then echo "skip   $2 (exists; --force replaces it)"; return; fi
  rm -rf "$2"; mkdir -p "$(dirname "$2")"
  if ((link)) && [[ -d $1 ]]; then ln -s "$1" "$2"; else cp -R "$1" "$2"; fi
  echo "added  $2"
}
put "$here/mods/pqmultiplexer" "$H/mods/pqmultiplexer"
put "$here/layouts/pqmultiplexer.json" "$H/layouts/pqmultiplexer.json"
put "$here/themes/pqglass.json" "$H/themes/pqglass.json"
mkdir -p "$HOME/.local/bin"
# a copy, not a link: sandboxed agents may not be able to read this folder
cp "$here/bin/pqmux-history" "$HOME/.local/bin/pqmux-history"; chmod +x "$HOME/.local/bin/pqmux-history"
echo "added  ~/.local/bin/pqmux-history"

# Files and Changes that follow the selected workstream: clones of Herdr's own panels with one
# change (their folder comes from shared("pqmux.ws") when set).
for m in files changes; do
  dst="$H/mods/pq-$m"
  if [[ -e $dst ]] && ((!force)); then echo "skip   $dst (exists)"; continue; fi
  rm -rf "$dst"
  herdr-app do mod.clone --name "$m" --as "pq-$m" >/dev/null
  for _ in 1 2 3 4 5; do [[ -f $dst/main.js ]] && break; sleep 1; done
  python3 - "$dst/main.js" <<'PY' || echo "warn   pq-$m: Herdr's $m panel changed; it shows the focused folder instead" >&2
import re, sys
p = sys.argv[1]; s = open(p).read()
s, n1 = re.subn(r'(import \{[^}]*\bprops)( \} from "herdr";)', r'\1, shared\2', s, count=1)
old = "function location() {"
if n1 != 1 or old not in s:
    sys.exit(1)
s = s.replace(old, '''// PqMultiplexer: the selected workstream's folder (shared "pqmux.ws"), else Herdr's rule
function location() {
  const ws = shared("pqmux.ws");
  if (ws?.path) return { cwd: ws.path, on: null, space: spaces().find(s => s.active)?.id };
  return herdrLocation();
}
function herdrLocation() {''', 1)
open(p, "w").write(s)
PY
  echo "added  $dst"
done

# Go to… (cmd-p) with cmd-1..9 jumping to the Nth tab it lists: a clone of Herdr's picker
# (shipped mods can't be edited: Herdr restores them), patched to take "pq-picker.goN".
dst="$H/mods/pq-picker"
if [[ -e $dst ]] && ((!force)); then echo "skip   $dst (exists)"; else
  rm -rf "$dst"
  herdr-app do mod.clone --name picker --as pq-picker >/dev/null
  for _ in 1 2 3 4 5; do [[ -f $dst/main.js ]] && break; sleep 1; done
  python3 - "$dst/main.js" <<'PY' && echo "added  $dst" || echo "warn   pq-picker: Herdr's picker changed; cmd-1..9 do nothing in it" >&2
import re, sys
p = sys.argv[1]; s = open(p).read()
s, n1 = re.subn(r'(import \{[^}]*\bsetShared)( \} from "herdr";)', r'\1, nextCommand\2', s, count=1)
init = "    this.handle = cx.focus_handle();\n"
who = '.child(div().text_size(11).text_color(t.dim).child(who + (r.team ? `  +${r.team}` : "")));'
if n1 != 1 or s.count(init) != 1 or s.count(who) != 1:
    sys.exit(1)
s = s.replace(init, init + """    // PqMultiplexer: cmd-1..9 (keys.json "mod:pq-picker") go to the Nth tab listed
    cx.spawn(async (cx) => {
      for (;;) {
        const m = /^go([1-9])$/.exec(await nextCommand());
        const r = m && this.rows().filter((x) => x.kind === "ctx")[+m[1] - 1];
        if (r) this.go(r, cx);
      }
    });
""", 1)
s = s.replace(who, who[:-1] + """
        .child(div().w(18).text_size(10.5).text_color(t.dim).opacity(0.7).child(n >= 0 && n < 9 ? `⌘${n + 1}` : ""));""", 1)
s = s.replace("      const who = r.mine.map", '      const n = rows.filter((x) => x.kind === "ctx").indexOf(r);\n      const who = r.mine.map', 1)
open(p, "w").write(s)
PY
fi

# keys: cmd-j (jump to the agent that needs you), cmd-f on an agent (Claude's transcript search,
# cmd-g / cmd-alt-g its next / previous match; cmd-shift-g stays the Changes view;
# plain terminals still get Herdr's Find; it has to be in "terminal": that section wins over the
# layout's keys) and the layout keys (only while the PqMultiplexer layout shows). Yours stay.
python3 - "$H/keys.json" "$here/keys/pqmultiplexer.json" <<'PY'
import json, sys
p, src = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(p))
except (OSError, ValueError):
    d = {}
# (section, key, command, Herdr's default it may replace)
for sec, key, cmd, default in (("global", "cmd-j", "pqmultiplexer.next", None),
                               ("terminal", "cmd-f", "pqmultiplexer.find", "terminal.search"),
                               ("terminal", "cmd-g", "pqmultiplexer.find-next", None),
                               ("terminal", "cmd-alt-g", "pqmultiplexer.find-prev", None)):
    s = d.setdefault(sec, {})
    if s.get(key, default) not in (default, cmd):
        print(f"skip   {key} (yours: {s[key]}); bind another key to {cmd}")
    else:
        s[key] = cmd; print(f"added  {key} -> {cmd}")
added, updated, kept = [], [], []
ours = lambda v: isinstance(v, str) and v.split(".")[0] in ("pqmultiplexer", "pq-picker")
for name, want in json.load(open(src)).items():   # layout:pqmultiplexer, mod:pq-picker
    sec = d.setdefault(name, {})
    for k in want:
        if k not in sec: sec[k] = want[k]; added.append(k)
        elif sec[k] == want[k]: pass
        elif ours(sec[k]): sec[k] = want[k]; updated.append(k)   # an older binding of ours: the new one
        else: kept.append(f"{name} {k}")
    for k in [k for k, v in sec.items() if ours(v) and k not in want and v not in want.values()]:
        del sec[k]; updated.append(f"-{k}")   # a binding of ours that is gone
json.dump(d, open(p, "w"), indent=2)
print(f"added  {len(added)}, updated {len(updated)} layout / picker keys" + (f"; kept yours for {', '.join(kept)}" if kept else ""))
PY

if ((claude)); then
  for s in project-history handoff; do put "$here/claude/skills/$s" "$HOME/.claude/skills/$s"; done
  python3 - "$HOME/.claude/settings.json" <<'PY'
import json, os, shutil, sys, time
p = sys.argv[1]
d = {}
if os.path.exists(p):
    shutil.copy(p, f"{p}.bak-{int(time.time())}")
    d = json.load(open(p))
h = d.setdefault("hooks", {})
def add(ev, cmd, matcher=None):
    lst = h.setdefault(ev, [])
    if any(cmd in x.get("command", "") for e in lst for x in e.get("hooks", [])):
        return
    e = {"hooks": [{"type": "command", "command": cmd, "timeout": 30}]}
    if matcher:
        e["matcher"] = matcher
    lst.append(e)
add("SessionStart", 'python3 "$HOME/.local/bin/pqmux-history" hook 2>/dev/null || true', "startup|resume|clear|compact")
add("SessionEnd", 'python3 "$HOME/.local/bin/pqmux-history" handoff 2>/dev/null || true')
add("PreCompact", 'python3 "$HOME/.local/bin/pqmux-history" handoff 2>/dev/null || true')
# state hooks: which Claude process holds which conversation, and when it waits (the panel reacts at once)
for ev in ("UserPromptSubmit", "Notification", "Stop"):
    add(ev, 'python3 "$HOME/.local/bin/pqmux-history" state 2>/dev/null || true')
# a question (AskUserQuestion) apart from a permission prompt: both notify "needs your permission"
add("PreToolUse", 'python3 "$HOME/.local/bin/pqmux-history" state 2>/dev/null || true', "AskUserQuestion")
json.dump(d, open(p, "w"), indent=2)
print(f"added  hooks in {p} (backup beside it)")
PY
fi

herdr-app check "$H/mods/pqmultiplexer" >/dev/null && echo "ok     mod check passed"
echo
echo "Switch to it: herdr-app do layout.switch --name pqmultiplexer   (ctrl-shift-l to go back)"
