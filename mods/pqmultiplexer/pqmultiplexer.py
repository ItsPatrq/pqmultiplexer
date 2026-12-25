#!/usr/bin/env python3
"""Data helper for the PqMultiplexer mod (Herdr app). Prints JSON.

  pqmultiplexer.py projects                 repos under the roots, newest Claude activity first
  pqmultiplexer.py features <root>          main checkout + worktrees, with git state
  pqmultiplexer.py sessions                 per herdr-core terminal running Claude: prompt-cache info
  pqmultiplexer.py new-feature <root> <name> [task]   worktree <root>.worktrees/<name> on feat/<name>;
                                                copies .worktreeinclude files (else .env files), returns
                                                the install command to run, stores the task
  pqmultiplexer.py remove-feature <root> <path>  git worktree remove (refuses if dirty; branch kept)
  pqmultiplexer.py delete-branch <root> <branch> git branch -d (only when merged)
  pqmultiplexer.py review <path> <base>          files changed since the fork from <base> (+ uncommitted)
  pqmultiplexer.py review-diff <path> <base> <file>  that file's diff
  pqmultiplexer.py prs <root>               pull requests by branch + default-branch CI (gh)
  pqmultiplexer.py grant-info <terminal> <session id>  how a sandboxed agent was started, and the paths its
                                                sandbox blocked lately (to restart it with access)
  pqmultiplexer.py grant-check <path>       the path as a sandbox grant would open it, or why not
  pqmultiplexer.py ports <pid>...           TCP ports listened on by each process or its descendants

Workstream notes (task, start commit) live in <repo>/.git/pqmux/workstreams.json.
Ports: a linked worktree gets a block of 10 ports (same formula as ~/.local/bin/sclaude).

Settings (optional): ~/.config/herdr-app/pqmultiplexer.json
  {"roots": ["~/Dev"], "scan_depth": 2, "branch_prefix": "feat/", "default_ttl": 300,
   "only_roots": false}   only_roots: hide Claude sessions outside the roots (for screenshots)

Cache timer: every API call re-arms the prompt cache for its TTL (5 min or 1 h; read from
usage.cache_creation in the session transcript). Expiry = last API response + TTL.
"""
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

HOME = str(Path.home())
CLAUDE = Path(HOME) / ".claude"
HC = os.path.join(HOME, ".local/bin/herdr-core")
CFG = {"roots": ["~/Dev"], "scan_depth": 2, "branch_prefix": "feat/", "default_ttl": 300}
try:
    CFG.update(json.loads((Path(HOME) / ".config/herdr-app/pqmultiplexer.json").read_text()))
except (OSError, ValueError):
    pass
ROOTS = [os.path.expanduser(r).rstrip("/") for r in CFG["roots"]]


def out(obj):
    print(json.dumps(obj))


def write_atomic(path, text):
    path = Path(path)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")   # its own: two writers at once don't collide
    tmp.write_text(text)
    tmp.replace(path)


def run(args, cwd=None, timeout=10):
    try:
        r = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r


def git(path, *args):
    r = run(["git", "-C", path, *args])
    return r.stdout if r and r.returncode == 0 else None


def git_error(r, fallback):
    """{"error": the last stderr line of a failed command (r may be None)}"""
    return {"error": ((r.stderr if r else "").strip().splitlines() or [fallback])[-1]}


def ts(s):
    """an ISO timestamp ("...Z") as epoch seconds, None when missing or bad (same as pqmux-history's ts;
    a copy, so hot paths don't load that module)"""
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def enc(path):
    return re.sub(r"[^A-Za-z0-9]", "-", path)


# ------------------------------------------------------------------ projects
def last_activity(root):
    best = 0
    for d in glob.glob(str(CLAUDE / "projects" / (enc(root) + "*"))):
        rest = Path(d).name[len(enc(root)):]
        if rest and not rest.startswith("-"):
            continue
        try:
            best = max(best, os.path.getmtime(d))
        except OSError:
            pass
    return best


def projects():
    repos = set()
    for root in ROOTS:
        frontier = [Path(root)]
        for _ in range(CFG["scan_depth"]):
            nxt = []
            for d in frontier:
                try:
                    kids = [c for c in d.iterdir() if c.is_dir() and not c.name.startswith(".")]
                except OSError:
                    continue
                for c in kids:
                    if c.name == "node_modules" or c.name.endswith(".worktrees"):
                        continue
                    (repos.add(str(c)) if (c / ".git").is_dir() else nxt.append(c))
            frontier = nxt
    rows = [{"root": r, "name": Path(r).name, "last": last_activity(r), "icon": project_icon(r)} for r in repos]
    rows.sort(key=lambda x: (-x["last"], x["name"].lower()))
    out(rows)


# ------------------------------------------------------------------ project icons
APP = Path.home() / ".config" / "herdr-app"
ICONS = APP / "cache" / "pqmux-icons"      # the app shows images by path relative to APP
SKIP = {"node_modules", ".git", ".venv", "venv", "dist", "build", ".next", "target", "__pycache__", "vendor", "Pods", "coverage"}


def icon_rank(name):
    n = name.lower()
    ext = n.rsplit(".", 1)[-1] if "." in n else ""
    if ext not in ("svg", "png", "ico", "jpg", "jpeg", "webp"):
        return None
    base = n.rsplit(".", 1)[0]
    order = [("favicon", "svg"), ("apple-touch-icon", "png"), ("icon", "svg"), ("logo", "svg"), ("icon", "png"),
             ("favicon", "png"), ("app-icon", "png"), ("logo", "png"), ("favicon", "ico")]
    for i, (stem, e) in enumerate(order):
        if ext == e and (base == stem or base.startswith(stem + "-") or base.startswith(stem + "_") or base.startswith(stem + "@")):
            # bigger pngs first: favicon-16x16 loses to favicon-32x32
            m = re.search(r"(\d+)x\d+", base)
            return (i, -(int(m.group(1)) if m else 64))
    return None


def find_icon(root, depth=4):
    best = None
    frontier = [(Path(root), 0)]
    while frontier:
        d, lvl = frontier.pop()
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for e in entries:
            if e.is_dir(follow_symlinks=False):
                if lvl < depth and e.name not in SKIP and not e.name.startswith((".", "_site")):
                    frontier.append((Path(e.path), lvl + 1))
            elif e.is_file():
                r = icon_rank(e.name)
                if r is not None:
                    key = (r, lvl, len(e.path))
                    if best is None or key < best[0]:
                        best = (key, e.path)
    return best[1] if best else None


def project_icon(root):
    """Path (relative to the app config) of a cached copy of the repo's favicon/logo, or None."""
    ICONS.mkdir(parents=True, exist_ok=True)
    index_path = ICONS / "index.json"
    try:
        index = json.loads(index_path.read_text())
    except (OSError, ValueError):
        index = {}
    hit = index.get(root)
    if hit and time.time() - hit.get("at", 0) < 6 * 3600 and (hit.get("icon") is None or (APP / hit["icon"]).exists()):
        return hit.get("icon")
    src = find_icon(root)
    rel = None
    if src:
        # the folder name plus a hash of the full root: two projects named "app" don't share one icon
        name = re.sub(r"[^A-Za-z0-9]", "-", Path(root).name) + "-" + hashlib.sha1(root.encode()).hexdigest()[:8]
        ext = src.rsplit(".", 1)[-1].lower()
        if ext == "ico":
            dst = ICONS / f"{name}.png"
            r = run(["sips", "-s", "format", "png", src, "--out", str(dst)], timeout=20)
            rel = str(dst.relative_to(APP)) if r and r.returncode == 0 and dst.exists() else None
        else:
            dst = ICONS / f"{name}.{ext}"
            try:
                dst.write_bytes(Path(src).read_bytes())
                rel = str(dst.relative_to(APP))
            except OSError:
                rel = None
    index[root] = {"icon": rel, "source": src, "at": time.time()}
    write_atomic(index_path, json.dumps(index, indent=1))
    return rel


# ------------------------------------------------------------------ workstream notes
def common_dir(root):
    c = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    return c.strip() if c else None


def ws_meta(root):
    c = common_dir(root)
    try:
        return json.loads((Path(c) / "pqmux" / "workstreams.json").read_text()) if c else {}
    except (OSError, ValueError):
        return {}


def save_ws_meta(root, meta):
    c = common_dir(root)
    if not c:
        return
    d = Path(c) / "pqmux"
    d.mkdir(parents=True, exist_ok=True)
    write_atomic(d / "workstreams.json", json.dumps(meta, indent=1))


def _crc_table():
    t = []
    for i in range(256):
        c = i << 24
        for _ in range(8):
            c = ((c << 1) ^ 0x04C11DB7 if c & 0x80000000 else c << 1) & 0xFFFFFFFF
        t.append(c)
    return t


_CRC = _crc_table()


def cksum(data):
    """POSIX cksum's CRC of bytes (what `cksum` prints first), without starting it"""
    c = 0
    for b in data:
        c = ((c << 8) & 0xFFFFFFFF) ^ _CRC[(c >> 24) ^ b]
    n = len(data)
    while n:
        c = ((c << 8) & 0xFFFFFFFF) ^ _CRC[(c >> 24) ^ (n & 0xFF)]
        n >>= 8
    return ~c & 0xFFFFFFFF


def port_base(path):
    """Same as sclaude: 4100 + (cksum(path) % 490) * 10."""
    return 4100 + cksum(path.encode()) % 490 * 10


def install_cmd(path):
    P = Path(path)
    for lock, cmd in (("pnpm-lock.yaml", "pnpm install --frozen-lockfile"), ("bun.lockb", "bun install"),
                      ("bun.lock", "bun install"), ("yarn.lock", "yarn install --frozen-lockfile"),
                      ("package-lock.json", "npm ci"), ("uv.lock", "uv sync"), ("poetry.lock", "poetry install"),
                      ("Pipfile.lock", "pipenv install"), ("Gemfile.lock", "bundle install"), ("go.sum", "go mod download")):
        if (P / lock).exists():
            return cmd
    if (P / "package.json").exists():
        return "npm install"
    return None


def copy_untracked(root, path):
    """Files git ignores that a worktree needs: .worktreeinclude patterns (Claude Code's convention),
    else the usual .env files."""
    inc = Path(root) / ".worktreeinclude"
    if inc.exists():
        r = run(["git", "-C", root, "ls-files", "--others", "--ignored", f"--exclude-from={inc}"], timeout=30)
        names = [n for n in (r.stdout.splitlines() if r and r.returncode == 0 else []) if n]
    else:
        names = [n for n in (".env", ".env.local", ".env.development.local", ".envrc") if (Path(root) / n).is_file()]
        names = [n for n in names if not git(root, "ls-files", "--error-unmatch", n)]
    copied = []
    for n in names[:200]:
        src, dst = Path(root) / n, Path(path) / n
        if src.is_file() and not dst.exists():
            dst.parent.mkdir(parents=True, exist_ok=True)
            try:
                dst.write_bytes(src.read_bytes())
                copied.append(n)
            except OSError:
                pass
    return copied


# ------------------------------------------------------------------ features
def git_state(path):
    s = git(path, "status", "--porcelain=v1", "-b")
    if s is None:
        return {}
    lines = s.splitlines()
    head = lines[0] if lines else ""
    a = re.search(r"ahead (\d+)", head)
    b = re.search(r"behind (\d+)", head)
    return {"dirty": len(lines) - 1, "ahead": int(a.group(1)) if a else 0, "behind": int(b.group(1)) if b else 0}


def list_features(root):
    s = git(root, "worktree", "list", "--porcelain")
    if s is None:
        return [{"name": "main", "path": root, "branch": None, "main": True}]
    feats, cur = [], {}
    for line in s.splitlines() + [""]:
        if not line:
            if cur.get("path") and not cur.get("prunable"):
                feats.append(cur)
            cur = {}
        elif line.startswith("worktree "):
            cur = {"path": line[9:], "branch": None}
        elif line.startswith("branch "):
            cur["branch"] = line[7:].removeprefix("refs/heads/")
        elif line == "detached":
            cur["branch"] = "(detached)"
        elif line.startswith("prunable"):
            cur["prunable"] = True
    return [{"name": "main" if i == 0 else Path(f["path"]).name, "path": f["path"], "branch": f["branch"],
             "main": i == 0} for i, f in enumerate(feats)]


def features(root):
    fs = list_features(root)
    meta = ws_meta(root)
    base = fs[0]["branch"] if fs and fs[0]["branch"] not in (None, "(detached)") else None
    with ThreadPoolExecutor(min(8, len(fs) or 1)) as pool:   # each worktree's git calls run side by side
        list(pool.map(lambda f: feature_state(root, f, meta, base), fs))
    out(fs)


def feature_state(root, f, meta, base):
    f.update(git_state(f["path"]))
    if f["main"]:
        return
    m = meta.get(f["branch"] or "", {})
    f["task"] = m.get("task")
    f["created"] = m.get("created")
    f["base"] = m.get("base") or base
    f["ports"] = port_base(f["path"])
    if f["base"] and f["branch"] and f["branch"] != "(detached)":
        n = git(root, "rev-list", "--count", f"{f['base']}..{f['branch']}")
        f["ahead_base"] = int(n.strip()) if n else None
        tip = (git(root, "rev-parse", f["branch"]) or "").strip()
        # merged: nothing left to merge, and the branch moved since it was created (else it's just new)
        f["merged"] = f["ahead_base"] == 0 and bool(m.get("start")) and tip != m.get("start")
        f["stage"] = "merged" if f["merged"] else "review" if f["ahead_base"] and not f.get("dirty") else \
            "new" if not f["ahead_base"] and not f.get("dirty") else "active"


def new_feature(root, name, task=None):
    name = re.sub(r"[^a-z0-9-]+", "-", name.lower()).strip("-")[:40]
    if not name:
        return out({"error": "empty name"})
    if git(root, "rev-parse", "--git-dir") is None:
        return out({"error": f"{Path(root).name} is not a git repo"})
    path = f"{root}.worktrees/{name}"
    branch = CFG["branch_prefix"] + name
    if os.path.exists(path):
        return out({"error": f"{path} already exists"})
    exists = git(root, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}") is not None
    args = ["worktree", "add", path, branch] if exists else ["worktree", "add", "-b", branch, path]
    r = run(["git", "-C", root, *args], timeout=60)
    if not r or r.returncode != 0:
        return out(git_error(r, "git worktree add failed"))
    meta = ws_meta(root)
    base = (git(root, "branch", "--show-current") or "").strip() or None
    meta[branch] = {**meta.get(branch, {}), "task": (task or "").strip() or meta.get(branch, {}).get("task"),
                    "created": time.time(), "base": base, "start": (git(path, "rev-parse", "HEAD") or "").strip()}
    save_ws_meta(root, meta)
    out({"name": name, "path": path, "branch": branch, "main": False, "copied": copy_untracked(root, path),
         "setup": install_cmd(path), "ports": port_base(path)})


def delete_branch(root, branch):
    r = run(["git", "-C", root, "branch", "-d", branch], timeout=30)
    if not r or r.returncode != 0:
        return out(git_error(r, "git branch -d failed"))
    meta = ws_meta(root)
    meta.pop(branch, None)
    save_ws_meta(root, meta)
    out({"ok": True})


# ------------------------------------------------------------------ review
def fork_point(path, base):
    mb = git(path, "merge-base", base, "HEAD")
    return mb.strip() if mb else None


def review(path, base):
    if git(path, "rev-parse", "--verify", "--quiet", "HEAD") is None:
        return out({"error": "No commits yet"})
    fp = fork_point(path, base)
    if not fp:
        return out({"error": f"no common history with {base}"})
    commits = [l.split(" ", 1) for l in (git(path, "log", "--format=%h %s", f"{fp}..HEAD", "-50") or "").splitlines() if l]
    files = {}
    for l in (git(path, "diff", "--numstat", fp) or "").splitlines():
        p = l.split("\t")
        if len(p) == 3:
            files[p[2]] = {"file": p[2], "add": None if p[0] == "-" else int(p[0]), "del": None if p[1] == "-" else int(p[1]), "new": False}
    for n in (git(path, "ls-files", "--others", "--exclude-standard") or "").splitlines()[:200]:
        try:
            k = sum(1 for _ in open(Path(path) / n, errors="ignore"))
        except OSError:
            k = None
        files[n] = {"file": n, "add": k, "del": 0, "new": True}
    dirty = bool((git(path, "status", "--porcelain") or "").strip())
    # a merge that stopped in the main checkout: its conflicts, and whether it is this branch's
    merging, c = None, common_dir(path)
    if c and Path(c).name == ".git" and (Path(c) / "MERGE_HEAD").exists():
        main = str(Path(c).parent)
        try:   # "Merge branch 'feat/x'" (git's own message)
            m = re.search(r"'([^']+)'", (Path(c) / "MERGE_MSG").read_text())
        except OSError:
            m = None
        merging = {"branch": m.group(1) if m else None, "files": (git(main, "diff", "--name-only", "--diff-filter=U") or "").splitlines(),
                   "mine": (Path(c) / "MERGE_HEAD").read_text().split()[:1] == (git(path, "rev-parse", "HEAD") or "").split()}
    out({"base": base, "fork": fp[:9], "commits": [{"sha": c[0], "subject": c[1] if len(c) > 1 else ""} for c in commits],
         "files": sorted(files.values(), key=lambda f: f["file"]), "dirty": dirty, "merging": merging})


def review_diff(path, base, file):
    fp = fork_point(path, base)
    tracked = git(path, "ls-files", "--error-unmatch", file) is not None or \
        git(path, "cat-file", "-e", f"{fp}:{file}") is not None
    if tracked:
        r = run(["git", "-C", path, "diff", "--no-color", "-U4", fp, "--", file], timeout=20)
    else:
        r = run(["git", "-C", path, "diff", "--no-color", "--no-index", "/dev/null", file], cwd=path, timeout=20)
    text = r.stdout if r else ""
    out({"file": file, "diff": text[:300000], "cut": len(text) > 300000})


def remove_feature(root, path):
    r = run(["git", "-C", root, "worktree", "remove", path], timeout=60)
    if not r or r.returncode != 0:
        return out(git_error(r, "git worktree remove failed"))
    out({"ok": True})


# ------------------------------------------------------------------ overview
def discover_scripts(path):
    """Runnable things in a folder: [{group, name, cmd}]. Commands run from that folder."""
    P = Path(path)
    found = []
    add = lambda group, name, cmd: found.append({"group": group, "name": name, "cmd": cmd})
    pkg = P / "package.json"
    if pkg.exists():
        try:
            scripts = (json.loads(pkg.read_text()).get("scripts") or {})
        except ValueError:
            scripts = {}
        pm = "pnpm" if (P / "pnpm-lock.yaml").exists() else "yarn" if (P / "yarn.lock").exists() \
            else "bun" if (P / "bun.lockb").exists() or (P / "bun.lock").exists() else "npm"
        for k, v in scripts.items():
            if not k.strip():
                continue
            add("package.json", k, f"{pm} run {k}" if pm != "yarn" else f"yarn {k}")
    for mk in ("Makefile", "makefile", "GNUmakefile"):
        f = P / mk
        if f.exists():
            seen = set()
            for line in f.read_text(errors="replace").splitlines():
                m = re.match(r"^([A-Za-z0-9][A-Za-z0-9_.\-/]*)\s*:(?!=)", line)
                if m and m.group(1) not in seen and not m.group(1).startswith(".") and "%" not in m.group(1):
                    seen.add(m.group(1)); add("make", m.group(1), f"make {m.group(1)}")
            break
    for jf in ("justfile", "Justfile", ".justfile"):
        f = P / jf
        if f.exists():
            for line in f.read_text(errors="replace").splitlines():
                m = re.match(r"^@?([A-Za-z0-9_\-]+)(\s+[^:=]*)?:(?!=)", line)
                if m:
                    add("just", m.group(1), f"just {m.group(1)}")
            break
    for tf in ("Taskfile.yml", "Taskfile.yaml"):
        f = P / tf
        if f.exists():
            inside = False
            for line in f.read_text(errors="replace").splitlines():
                if re.match(r"^tasks:\s*$", line):
                    inside = True; continue
                if inside and re.match(r"^\S", line):
                    inside = False
                m = re.match(r"^  ([A-Za-z0-9_\-:]+):\s*$", line) if inside else None
                if m:
                    add("task", m.group(1), f"task {m.group(1)}")
            break
    py = P / "pyproject.toml"
    if py.exists():
        try:
            import tomllib
            data = tomllib.loads(py.read_text())
        except Exception:
            data = {}
        run_py = "uv run " if (P / "uv.lock").exists() else "poetry run " if (P / "poetry.lock").exists() else ""
        for k in (data.get("project", {}).get("scripts") or {}):
            add("pyproject", k, f"{run_py}{k}")
        for k in (data.get("tool", {}).get("poetry", {}).get("scripts") or {}):
            add("pyproject", k, f"{run_py}{k}")
        for k in (data.get("tool", {}).get("taskipy", {}).get("tasks") or {}):
            add("taskipy", k, f"{run_py}task {k}")
        for k in (data.get("tool", {}).get("poe", {}).get("tasks") or {}):
            add("poe", k, f"{run_py}poe {k}")
        if (P / "tests").is_dir() or "pytest" in py.read_text():
            add("python", "pytest", f"{run_py}pytest")
        if "ruff" in py.read_text():
            add("python", "ruff check", f"{run_py}ruff check .")
    for dj in ("deno.json", "deno.jsonc"):
        f = P / dj
        if f.exists():
            try:
                for k in (json.loads(f.read_text()).get("tasks") or {}):
                    add("deno", k, f"deno task {k}")
            except ValueError:
                pass
    if (P / "Cargo.toml").exists():
        for k in ("build", "test", "run", "clippy"):
            add("cargo", k, f"cargo {k}")
    if (P / "go.mod").exists():
        add("go", "test", "go test ./..."); add("go", "build", "go build ./..."); add("go", "run", "go run .")
    for dc in ("docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"):
        if (P / dc).exists():
            add("docker", "up", "docker compose up"); add("docker", "down", "docker compose down")
            break
    for d in ("scripts", "bin"):
        for f in sorted((P / d).glob("*")) if (P / d).is_dir() else []:
            if f.is_file() and (os.access(f, os.X_OK) or f.suffix in (".sh", ".py")):
                cmd = f"./{d}/{f.name}" if os.access(f, os.X_OK) else (f"bash {d}/{f.name}" if f.suffix == ".sh" else f"python3 {d}/{f.name}")
                add(d, f.name, cmd)
    return found


def overview(path):
    P = Path(path)
    if not P.is_dir():
        return out({"path": path, "missing": True})
    readme = next((P / n for n in ("README.md", "readme.md", "Readme.md", "README.markdown", "README.rst", "README.txt", "README")
                   if (P / n).exists()), None)
    text = ""
    if readme:
        try:
            text = readme.read_text(errors="replace")[:60000]
        except OSError:
            pass
    agents_md = [n for n in ("CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md") if (P / n).exists()]
    out({"path": path, "readme": text, "readme_path": str(readme) if readme else None,
         "scripts": discover_scripts(path), "agent_docs": agents_md, "setup": install_cmd(path),
         "handoff": newest_handoff(path), "web": web_url(path),
         "shots": [x for x in (cache_image(f, path) for f in root_shots(path)) if x],
         "readme_parts": readme_parts(text, readme.parent if readme else P, path)})


# ------------------------------------------------------------------ images (screenshots, README pictures)
# The app only shows images from its config folder, so they are copied to cache/pqmux-images.
IMAGES = APP / "cache" / "pqmux-images"
IMG_EXT = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico")
SHOT_RE = re.compile(r"^(screenshot|screen-?shot|preview|demo|screen)[\w .-]*\.(png|jpe?g|gif|webp)$", re.I)
BADGE_RE = re.compile(r"shields\.io|badge|badgen\.net|travis-ci|codecov|circleci|/actions/workflows/|img\.buymeacoffee|ko-fi", re.I)


def root_shots(path):
    """screenshots in the project root (screenshot*.png, preview.png, demo.gif ...), also in screenshots/"""
    P, out = Path(path), []
    for d in (P, P / "screenshots", P / "screenshot"):
        try:
            out += sorted(str(f) for f in d.iterdir() if f.is_file() and (d != P or SHOT_RE.match(f.name))
                          and f.suffix.lower() in IMG_EXT)
        except OSError:
            pass
    return out[:12]


def image_size(f):
    if f.suffix.lower() == ".svg":
        try:
            head = f.read_text(errors="replace")[:4000]
        except OSError:
            return None
        w, h = re.search(r'\bwidth="([\d.]+)', head), re.search(r'\bheight="([\d.]+)', head)
        if w and h:
            return [float(w.group(1)), float(h.group(1))]
        vb = re.search(r'viewBox="[\d.\s-]*?([\d.]+)\s+([\d.]+)"', head)
        return [float(vb.group(1)), float(vb.group(2))] if vb else None
    r = run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", str(f)], timeout=20)
    m = re.findall(r"pixel(?:Width|Height): (\d+)", r.stdout if r else "")
    return [int(m[0]), int(m[1])] if len(m) == 2 else None


def cache_image(src, root, alt=""):
    """copy a local file or download a URL into the app's cache: {src, alt, w, h} (src relative to the app)"""
    IMAGES.mkdir(parents=True, exist_ok=True)
    remote = src.startswith(("http://", "https://"))
    try:
        if remote:
            key = src
        else:
            st = Path(src).stat()
            key = f"{src}|{st.st_mtime_ns}|{st.st_size}"
    except OSError:
        return None
    import hashlib
    ext = Path(src.split("?")[0]).suffix.lower()
    ico = ext == ".ico"
    ext = ext if ext in IMG_EXT and not ico else ".png"
    dst = IMAGES / (hashlib.sha1(key.encode()).hexdigest()[:16] + ext)
    meta = dst.with_suffix(dst.suffix + ".json")
    if not dst.exists():
        if remote:
            r = run(["curl", "-sfL", "--max-time", "10", "--max-filesize", "8000000", "-o", str(dst), src], timeout=20)
            if not r or r.returncode != 0 or not dst.exists():
                dst.unlink(missing_ok=True)
                return None
        else:
            try:
                if Path(src).stat().st_size > 15_000_000:
                    return None
                dst.write_bytes(Path(src).read_bytes())
            except OSError:
                return None
        if ico:   # the app can't show .ico: convert in place
            r = run(["sips", "-s", "format", "png", str(dst), "--out", str(dst)], timeout=20)
            if not r or r.returncode != 0:
                dst.unlink(missing_ok=True)
                return None
    try:
        size = json.loads(meta.read_text())
    except (OSError, ValueError):
        size = image_size(dst)
        meta.write_text(json.dumps(size))
    if not size:
        return None
    return {"src": str(dst.relative_to(APP)), "alt": alt or Path(src.split("?")[0]).name, "w": size[0], "h": size[1],
            "name": os.path.relpath(src, root) if not remote else src}


IMG_MD = re.compile(r"\[!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)\]\([^)]*\)"   # [![alt](img)](link)
                    r"|!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)"               # ![alt](img)
                    r"|<img\b[^>]*?\bsrc=[\"']([^\"']+)[\"'][^>]*>", re.I)                         # <img src=...>


def readme_parts(text, base_dir, root):
    """the README split at its pictures: [{md}, {img: {...}}, ...]; badges stay out"""
    parts, pos, found = [], 0, 0
    for m in IMG_MD.finditer(text or ""):
        alt = m.group(1) if m.group(2) else m.group(3) or ""
        src = m.group(2) or m.group(4) or m.group(5)
        if not src or BADGE_RE.search(src) or src.startswith("data:") or found >= 20:
            img = None
        else:
            if not src.startswith(("http://", "https://")):
                src = str((base_dir / src.split("#")[0].split("?")[0]).resolve())
            img = cache_image(src, root, alt)
        before = text[pos:m.start()]
        if img:
            found += 1
            if before.strip():
                parts.append({"md": before})
            parts.append({"img": img})
        elif before:
            parts.append({"md": before})
        pos = m.end()
    if (text or "")[pos:].strip():
        parts.append({"md": text[pos:]})
    # merge neighbouring text parts (badges removed between them)
    out = []
    for x in parts:
        if "md" in x and out and "md" in out[-1]:
            out[-1]["md"] += x["md"]
        else:
            out.append(x)
    return out


def web_url(path):
    """the remote (origin, else the first) as a browser link: git@host:o/r.git -> https://host/o/r"""
    remotes = (git(path, "remote") or "").split()
    if not remotes:
        return None
    name = "origin" if "origin" in remotes else remotes[0]
    u = (git(path, "remote", "get-url", name) or "").strip()
    m = re.match(r"^(?:ssh://)?(?:[\w.-]+@)?([\w.-]+)[:/](?:\d+/)?(.+?)(?:\.git)?/?$", u) if not u.startswith("http") else None
    if m:
        u = f"https://{m.group(1)}/{m.group(2)}"
    u = re.sub(r"^(https?://)[^@/]+@", r"\1", u)   # drop credentials in https remotes
    if u.endswith(".git"):
        u = u[:-4]
    if not u.startswith("http"):
        return None
    host = u.split("/")[2]
    return {"url": u, "host": host, "name": name}


def newest_handoff(path):
    """This workstream's newest handoff note (agent-written wins unless an automatic one is 10+ min newer)."""
    H = history_module()   # pqmux-history owns the handoff rules
    common = H.repo_of(path)[1] if H else None
    fs = list_features(path) if common else []   # the real main worktree, also with a bare repo
    h = H.best_handoff(common, H.ws_of(path, fs[0]["path"])) if fs else None
    if not h:
        return None
    try:
        h["text"] = Path(h["path"]).read_text(errors="replace")[:20000]
    except OSError:
        return None
    return h


# ------------------------------------------------------------------ sessions
def read_transcript(path):
    info = {"last_api": None, "ttl": None, "hit": None, "ctx": None, "title": None, "work_cwds": [],
            "asks": None, "last_text": None}
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            f.seek(max(0, size - 1_500_000))
            lines = f.read().split(b"\n")
    except OSError:
        return info
    for raw in reversed(lines):
        if not raw.strip():
            continue
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        t = d.get("type")
        # the folder Claude works in now (it follows `cd`), not the one it started in
        # newest first, a few distinct ones: the panel takes the newest inside a project
        if len(info["work_cwds"]) < 15 and t in ("user", "assistant") and not d.get("isSidechain") and d.get("cwd") \
                and d["cwd"] not in info["work_cwds"]:
            info["work_cwds"].append(d["cwd"])
        # the newest exchange: does Claude's last message wait on the person (a question)?
        if info["asks"] is None and t in ("user", "assistant") and not d.get("isSidechain") and not d.get("isMeta"):
            c = (d.get("message") or {}).get("content")
            blocks = c if isinstance(c, list) else [{"type": "text", "text": c or ""}]
            if t == "user":
                if not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in blocks):
                    info["asks"] = False
            else:
                txt = " ".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text").strip()
                tool = next((b.get("name") for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use"), None)
                if tool == "AskUserQuestion":
                    info["asks"], info["last_text"] = True, "asks you a question"
                elif tool:
                    info["asks"] = False
                elif txt:
                    tail = txt.rstrip("*_` \n")
                    info["asks"] = tail.endswith("?")
                    info["last_text"] = " ".join(txt.split())[-200:]
        if info["title"] is None and t in ("custom-title", "ai-title"):
            info["title"] = d.get("customTitle") or d.get("aiTitle")
        if t == "assistant" and not d.get("isSidechain"):
            m = d.get("message") or {}
            u = m.get("usage") if isinstance(m, dict) else None
            if not u or m.get("model") == "<synthetic>":
                continue
            if info["last_api"] is None:
                info["last_api"] = ts(d.get("timestamp"))
                i, rd, cr = u.get("input_tokens", 0), u.get("cache_read_input_tokens", 0), u.get("cache_creation_input_tokens", 0)
                tot = i + rd + cr
                info["hit"] = rd / tot if tot else None
                info["ctx"] = tot + u.get("output_tokens", 0)
            if info["ttl"] is None:
                cc = u.get("cache_creation") or {}
                info["ttl"] = 3600 if cc.get("ephemeral_1h_input_tokens") else 300 if cc.get("ephemeral_5m_input_tokens") else None
        if info["last_api"] and info["ttl"] and info["title"] and info["asks"] is not None and len(info["work_cwds"]) >= 15:
            break
    return info


def step_of(b):
    """A tool call as one short line: Bash `npm test`, Edit main.js, Grep "foo"..."""
    name, i = b.get("name") or "tool", b.get("input") or {}
    arg = i.get("description") or i.get("command") or i.get("file_path") or i.get("path") or i.get("pattern") \
        or i.get("url") or i.get("query") or i.get("prompt") or i.get("skill") or ""
    if isinstance(arg, str) and arg.startswith(str(HOME) + "/"):
        arg = "~/" + arg[len(str(HOME)) + 1:]
    if name in ("Edit", "Write", "Read", "MultiEdit", "NotebookEdit") and isinstance(arg, str):
        arg = arg.rsplit("/", 1)[-1]
    return {"tool": name, "arg": " ".join(str(arg).split())[:160]}


def activity(sid):
    """The current turn of a conversation: the prompt, its steps so far, Claude's latest words, todos."""
    files = glob.glob(str(CLAUDE / "projects" / "*" / f"{sid}.jsonl"))
    if not files:
        return None
    try:
        size = os.path.getsize(files[0])
        with open(files[0], "rb") as f:
            f.seek(max(0, size - 3_000_000))
            lines = f.read().split(b"\n")
    except OSError:
        return None
    turn, todos = [], None
    prompt = None
    for raw in reversed(lines):
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        t = d.get("type")
        if t not in ("user", "assistant") or d.get("isMeta"):
            continue
        c = (d.get("message") or {}).get("content")
        blocks = c if isinstance(c, list) else [{"type": "text", "text": c or ""}]
        blocks = [b for b in blocks if isinstance(b, dict)]
        if todos is None and t == "assistant":
            for b in blocks:
                if b.get("type") == "tool_use" and b.get("name") == "TodoWrite":
                    todos = [{"text": x.get("content") or "", "state": x.get("status") or "pending"}
                             for x in (b.get("input") or {}).get("todos") or []]
        if prompt is None:
            if t == "user" and not d.get("isSidechain") and not any(b.get("type") == "tool_result" for b in blocks):
                text = " ".join(b.get("text", "") for b in blocks if b.get("type") == "text").strip()
                if text and not text.startswith("<"):   # skip command / hook wrappers
                    prompt = {"text": text[:1500], "at": ts(d.get("timestamp"))}
            elif t == "assistant" and not d.get("isSidechain"):
                turn.append(blocks)
        if prompt is not None and todos is not None:
            break
    steps, said = [], None
    for blocks in reversed(turn):   # oldest first
        for b in blocks:
            if b.get("type") == "tool_use" and b.get("name") != "TodoWrite":
                steps.append(step_of(b))
            elif b.get("type") == "text" and b.get("text", "").strip():
                said = " ".join(b["text"].split())[-400:]
    return {"prompt": prompt, "steps": steps[-8:], "count": len(steps), "said": said, "todos": todos or []}


# Claude Code's status line (~/.claude/statusline.sh) saves its input here when it runs in Herdr
STATUS = CLAUDE / "pqmux-status"


def status_of(sid):
    """model, effort and context use from the session's last status-line update"""
    try:
        d = json.loads((STATUS / f"{sid}.json").read_text()) if sid else {}
    except (OSError, ValueError):
        d = {}
    cw = d.get("context_window") or {}
    used, size = cw.get("total_input_tokens"), cw.get("context_window_size")
    pct = cw.get("used_percentage")
    if used and size:
        pct = min(100, used * 100 / size)
    return {"model": (d.get("model") or {}).get("display_name"), "effort": (d.get("effort") or {}).get("level"), "ctx_pct": pct, "ctx_used": used,
            "ctx_size": size, "cost": (d.get("cost") or {}).get("total_cost_usd")}


def usage():
    """account-wide 5 h / 7 d limits from every session's last status-line update. Each session's
    file is a snapshot from its own last reply, so they disagree; within one window (same reset
    time) usage only grows, so the highest percentage of the newest window is the current one.
    A window whose reset passed with no newer report: {key}_after = that reset time (the row stays,
    marked as reset, instead of disappearing)."""
    now, best, newest = time.time(), {}, None
    for f in STATUS.glob("*.json") if STATUS.is_dir() else []:
        try:
            rl = json.loads(f.read_text()).get("rate_limits") or {}
            newest = max(newest or 0, f.stat().st_mtime)
        except (OSError, ValueError):
            continue
        for key, name in (("five", "five_hour"), ("week", "seven_day")):
            w = rl.get(name) or {}
            if w.get("used_percentage") is None or not w.get("resets_at"):
                continue
            cur = best.get(key)
            cand = (w["resets_at"], w["used_percentage"])
            if not cur or cand > cur:   # later window first, then higher usage in the same window
                best[key] = cand
    out = {"at": newest} if newest else {}
    for key, (reset, pct) in best.items():
        if reset > now:
            out[f"{key}_pct"], out[f"{key}_reset"] = pct, reset
        else:
            out[f"{key}_after"] = reset
    return out if len(out) > 1 else None


# ------------------------------------------------------------------ which conversation a Claude process holds
TXCACHE = Path(HOME) / ".config/herdr-app/cache/pqmux-tx.json"


def history_module():
    """pqmux-history (installed copy, else this repo's): it owns the rule for which conversation a
    running Claude process holds (hook reports, pid files), so the panel and History agree"""
    import importlib.machinery
    import importlib.util
    for f in (Path(HOME) / ".local/bin/pqmux-history", Path(__file__).resolve().parents[2] / "bin/pqmux-history"):
        if f.exists():
            loader = importlib.machinery.SourceFileLoader("pqmux_history", str(f))
            spec = importlib.util.spec_from_loader("pqmux_history", loader)
            mod = importlib.util.module_from_spec(spec)
            loader.exec_module(mod)
            return mod
    return None


def first_stamp(path):
    """time of a transcript's first entry (when its conversation began)"""
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for _, raw in zip(range(40), fh):
                try:
                    stamp = json.loads(raw).get("timestamp")
                except ValueError:
                    continue
                if stamp:
                    return ts(stamp)
    except OSError:
        pass
    return None


RESUME = re.compile(r"(?:--resume|-r|--session-id)(?:=|\s+)([0-9a-f]{8}-[0-9a-f-]{27})")


def session_of(sess, hook, argline, cwd, claimed, tx):
    """(session id, how it was found) for one Claude process, most reliable first:
    1. its own hook report (it fires on start, /clear, /resume, every prompt);
    2. the pid file's sessionId when that transcript exists (a parked job: the job's pid file);
    3. the id passed with --resume / --session-id on its command line;
    4. an unclaimed transcript in its folder that this process began (first entry after it
       started). Never an older transcript that was merely written to later (a session that
       exited after this one started, a summary line): that showed a fresh agent as an old
       conversation, and offered the live one for resume again.
    None: a new agent with no conversation yet. tx: session id -> transcript path."""
    for sid, how in ((hook.get("session"), "hook"), (sess.get("sessionId"), "pidfile")):
        if sid in tx:
            return sid, how
    m = RESUME.search(argline or "")
    if m and m.group(1) in tx:
        return m.group(1), "argv"
    started = (sess.get("startedAt") or 0) / 1000
    folders = {enc(c) for c in (sess.get("cwd"), cwd) if c}
    cands = [f for sid, f in tx.items() if started and sid not in claimed and Path(f).parent.name in folders
             and os.path.getmtime(f) >= started and (first_stamp(f) or 0) >= started - 5]
    return (Path(max(cands, key=os.path.getmtime)).stem, "folder") if cands else (None, None)


class TxCache:
    """read_transcript results by path, re-read only when a transcript changed (up to 1.5 MB each)"""

    def __init__(self):
        try:
            self.data = json.loads(TXCACHE.read_text())
        except (OSError, ValueError):
            self.data = {}
        self.dirty = False

    def info(self, path):
        try:
            st = os.stat(path)
        except OSError:
            return {}
        hit = self.data.get(path)
        if hit and hit[0] == st.st_mtime and hit[1] == st.st_size:
            return hit[2]
        info = read_transcript(path)
        self.data[path] = [st.st_mtime, st.st_size, info]
        self.dirty = True
        return info

    def save(self):
        if not self.dirty:
            return
        try:
            TXCACHE.parent.mkdir(parents=True, exist_ok=True)
            write_atomic(TXCACHE, json.dumps(dict(sorted(self.data.items(), key=lambda kv: -kv[1][0])[:60])))
        except OSError:
            pass


def sessions():
    r = run([HC, "ls", "--json"])
    try:
        terms = json.loads(r.stdout) if r and r.returncode == 0 else []
    except ValueError:
        terms = []
    if isinstance(terms, dict):
        terms = terms.get("terminals") or []
    terms = [t for t in terms if (t.get("agent") or "").startswith("claude") and t.get("state") == "live"]
    ps = run(["ps", "-axo", "pid=,ppid=,args="])
    kids, args = {}, {}
    for line in (ps.stdout if ps else "").splitlines():
        p = line.split(None, 2)
        if len(p) >= 2 and p[0].isdigit() and p[1].isdigit():
            kids.setdefault(int(p[1]), []).append(int(p[0]))
            args[int(p[0])] = p[2] if len(p) > 2 else ""
    H = history_module()
    pidfiles = H.pid_files() if H else {}
    hooks = H.hook_records() if H else {}
    live = H.live_ids() if H else set()
    jobs = {d["jobId"]: d for d in pidfiles.values() if d.get("jobId")}  # where a parked conversation went on
    tx = {Path(f).stem: f for f in sorted(glob.glob(str(CLAUDE / "projects" / "*" / "*.jsonl")), key=os.path.getmtime)}
    cache = TxCache()
    result = {}

    def get(t):
        g = run([HC, "get", t["address"], "--json"])
        try:
            return json.loads(g.stdout) if g and g.returncode == 0 else {}
        except ValueError:
            return {}
    with ThreadPoolExecutor(min(8, len(terms) or 1)) as pool:   # one round-trip, not one per terminal
        infos = list(pool.map(get, terms))
    for t, info in zip(terms, infos):
        fg = (info.get("foreground") or {}).get("pid") or info.get("pid")
        # the Claude process: the foreground pid or one of its descendants (sclaude wraps it)
        stack, cpid = [fg] if fg else [], None
        while stack and not cpid:
            pid = stack.pop()
            cpid = pid if pid in pidfiles else None
            stack.extend(kids.get(pid, []))
        sess = pidfiles.get(cpid) or {}
        if sess.get("parkedJobId") in jobs:  # the conversation moved to a background process
            sess = jobs[sess["parkedJobId"]]
            cpid = sess.get("pid")
        cwd = (info.get("foreground") or {}).get("cwd") or t.get("cwd")
        hook = hooks.get(cpid) or {}
        sid, how = session_of(sess, hook, args.get(cpid, ""), cwd, live, tx)
        ti = cache.info(tx[sid]) if sid else {}
        hook = hook if hook.get("session") == sid else {}
        result[t["address"]] = {
            "id": sid, "id_from": how, "hook": hook.get("state"), "hook_at": hook.get("at"),
            # Claude's own process state: busy / idle / shell (waits for a background shell command)
            "proc": sess.get("status"),
            "name": sess.get("name") or t["address"], "cwd": cwd, "work_cwds": ti.get("work_cwds") or [],
            "title": info.get("title") or ti.get("title") or "",
            "last_api": ti.get("last_api"), "ttl": ti.get("ttl") or CFG["default_ttl"],
            "ttl_known": bool(ti.get("ttl")), "hit": ti.get("hit"), "ctx": ti.get("ctx"),
            # a pending AskUserQuestion isn't in the transcript yet: the PreToolUse hook says so
            "asks": bool(ti.get("asks")) or hook.get("state") == "question",
            "last_text": "asks you a question" if hook.get("state") == "question" else ti.get("last_text"),
            **status_of(sid),
            "status": (info.get("status") or {}).get("state") or t.get("status"),
        }
    cache.save()
    result["_usage"] = usage()
    result["_live"] = sorted(live)  # every conversation a running Claude holds (in Herdr or not)
    if CFG.get("only_roots"):  # hide Claude sessions outside the project roots (screenshots, demos)
        inside = lambda c: any(c == r or c.startswith(r + "/") for r in ROOTS)
        result = {k: v for k, v in result.items() if k.startswith("_") or any(inside(c) for c in [v["cwd"] or ""] + v["work_cwds"])}
    out(result)


# ------------------------------------------------------------------ new project
GITIGNORE = {
        "macos": ".DS_Store\n",
    "node": ".DS_Store\nnode_modules/\ndist/\nbuild/\n.env\n.env.*\n!.env.example\n*.log\ncoverage/\n",
    "python": ".DS_Store\n__pycache__/\n*.py[cod]\n.venv/\nvenv/\n.env\n.env.*\n!.env.example\n"
              "dist/\nbuild/\n*.egg-info/\n.pytest_cache/\n.ruff_cache/\n.mypy_cache/\n",
    "go": ".DS_Store\n/bin/\n*.test\n*.out\n.env\n",
    "rust": ".DS_Store\n/target/\n.env\n",
}


def tool(name):
    """a CLI from the usual places (the app's PATH is short)"""
    import shutil
    return shutil.which(name, path=os.pathsep.join([os.environ.get("PATH", ""), "/opt/homebrew/bin", "/usr/local/bin",
                                                     os.path.join(HOME, ".local/bin"), "/usr/bin", "/bin"]))


def gh_user():
    gh = tool("gh")
    r = run([gh, "api", "user", "--jq", ".login"], timeout=15) if gh else None
    out({"gh": bool(gh), "login": (r.stdout.strip() if r and r.returncode == 0 else None), "roots": ROOTS,
         "home": HOME})


def add_root(parent):
    """make sure the panel lists projects in parent: add it to the settings' roots"""
    parent = parent.rstrip("/")
    if any(parent == r or parent.startswith(r + "/") and parent.count("/") - r.count("/") < int(CFG.get("scan_depth", 2))
           for r in ROOTS):
        return False
    f = Path(HOME) / ".config/herdr-app/pqmultiplexer.json"
    try:
        cfg = json.loads(f.read_text())
    except (OSError, ValueError):
        cfg = {}
    roots = cfg.get("roots") or list(CFG["roots"])
    roots.append(parent.replace(HOME, "~", 1) if parent.startswith(HOME + "/") else parent)
    cfg["roots"] = roots
    f.write_text(json.dumps(cfg, indent=1) + "\n")
    return True


def new_project(spec):
    """spec: {parent, name, readme, claude_md, gitignore: [macos|node|python|go|rust], remote: none|github|url, visibility, url, description}"""
    o = json.loads(spec)
    name, parent = (o.get("name") or "").strip(), os.path.expanduser((o.get("parent") or "").strip()).rstrip("/")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", name) or name in (".", ".."):
        return out({"error": "Name: letters, digits, dot, dash and underscore only"})
    if not os.path.isdir(parent):
        return out({"error": f"No folder {parent}"})
    path = os.path.join(parent, name)
    if os.path.exists(path):
        return out({"error": f"{path} already exists"})
    notes = []
    os.makedirs(path)
    r = run(["git", "init", "-q", "-b", "main", path])
    if not r or r.returncode != 0:
        return out({"error": "git init failed: " + (r.stderr.strip() if r else "git missing")})
    P = Path(path)
    if o.get("readme"):
        desc = (o.get("description") or "").strip()
        P.joinpath("README.md").write_text(f"# {name}\n" + (f"\n{desc}\n" if desc else ""))
    picks = o.get("gitignore", ["macos"])
    picks = [picks] if isinstance(picks, str) else picks or []
    lines, seen = [], set()
    for k in picks:   # merged, each line once
        for line in GITIGNORE.get(k, "").splitlines():
            if line not in seen:
                seen.add(line)
                lines.append(line)
    gi = "\n".join(lines) + "\n" if lines else ""
    if gi:
        P.joinpath(".gitignore").write_text(gi)
    if o.get("claude_md"):
        P.joinpath("CLAUDE.md").write_text(f"# {name}\n\n" + ((o.get("description") or "").strip() + "\n\n" if o.get("description") else "")
                                           + "## Commands\n\n(how to run, test and lint this project)\n")
    if any(f.name != ".git" for f in P.iterdir()):
        git(path, "add", "-A")
        r = run(["git", "-C", path, "commit", "-q", "-m", "Initial commit"])
        if not r or r.returncode != 0:
            notes.append("first commit failed: " + (r.stderr.strip()[:200] if r else "?"))
    remote, web = o.get("remote") or "none", None
    if remote == "github":
        gh = tool("gh")
        if not gh:
            notes.append("gh not found: no GitHub repo made")
        else:
            args = [gh, "repo", "create", name, "--" + (o.get("visibility") or "private"), "--source", path, "--remote", "origin"]
            if (o.get("description") or "").strip():
                args += ["--description", o["description"].strip()]
            if git(path, "rev-parse", "HEAD"):
                args.append("--push")
            r = run(args, cwd=path, timeout=90)
            if r and r.returncode == 0:
                web = (r.stdout.strip().splitlines() or [None])[0]
            else:
                notes.append("GitHub repo not made: " + ((r.stderr or r.stdout).strip()[:300] if r else "gh timed out"))
    elif remote == "url" and (o.get("url") or "").strip():
        url = o["url"].strip()
        git(path, "remote", "add", "origin", url)
        if git(path, "rev-parse", "HEAD"):
            r = run(["git", "-C", path, "push", "-u", "origin", "main"], timeout=90)
            if not r or r.returncode != 0:
                notes.append("push to origin failed (the remote is set; push later): " + ((r.stderr.strip()[:200]) if r else "timed out"))
    added = add_root(parent)
    if added:
        notes.append(f"added {parent} to the project folders")
    out({"path": path, "name": name, "web": web, "notes": notes})


# ------------------------------------------------------------------ pull requests and CI (gh)
FAILED = {"FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"}


def ci_state(failed, pending, total):
    return "fail" if failed else "pending" if pending else "pass" if total else "none"


def checks_of(rollup):
    """a PR's checks: {state: pass|fail|pending|none, failed: [names], total}"""
    failed, pending = [], 0
    for c in rollup or []:
        name = c.get("name") or c.get("context") or c.get("workflowName") or "check"
        if c.get("__typename") == "StatusContext":
            st = (c.get("state") or "").upper()
            failed += [name] if st in FAILED else []
            pending += st in ("PENDING", "EXPECTED")
        elif (c.get("status") or "").upper() != "COMPLETED":
            pending += 1
        elif (c.get("conclusion") or "").upper() in FAILED:
            failed.append(name)
    return {"state": ci_state(failed, pending, len(rollup or [])), "failed": failed[:6], "total": len(rollup or [])}


def gh_json(gh, root, *args, timeout=25):
    r = run([gh, *args], cwd=root, timeout=timeout)
    try:
        return json.loads(r.stdout) if r and r.returncode == 0 else None
    except ValueError:
        return None


def prs(root):
    """pull requests of the repo by branch, the default branch's newest CI run, and the worktree
    each branch is checked out in. {"error": ...} without gh or a GitHub remote. Not cached here:
    the panel asks at most every 90 s."""
    gh = tool("gh")
    remote = (git(root, "remote", "get-url", "origin") or "").strip()
    if not gh or "github.com" not in remote:
        return out({"error": "no gh" if not gh else "no GitHub remote", "branches": {}})
    dflt = (git(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD") or "origin/main").strip().split("/", 1)[-1]
    with ThreadPoolExecutor(2) as pool:  # the two gh calls don't wait on each other
        items_f = pool.submit(gh_json, gh, root, "pr", "list", "--state", "all", "--limit", "40", "--json",
                              "number,title,state,headRefName,url,isDraft,reviewDecision,statusCheckRollup,updatedAt")
        runs_f = pool.submit(gh_json, gh, root, "run", "list", "--branch", dflt, "--limit", "5", "--json",
                             "status,conclusion,url,workflowName,headSha", timeout=20)
        items, runs = items_f.result(), runs_f.result() or []
    res = {"branches": {}, "main": None, "worktrees": {f["branch"]: f for f in list_features(root) if f.get("branch")}}
    if items is None:
        res["error"] = "gh pr list failed"
        a = run([gh, "auth", "status"], cwd=root, timeout=10)   # "failed": the panel keeps what it knew
        res["failed"] = "login" if a and "not logged in" in f"{a.stdout}{a.stderr}".lower() else "network"
    for pr in sorted(items or [], key=lambda x: x.get("updatedAt") or ""):
        prev = res["branches"].get(pr.get("headRefName"))
        if prev and prev["state"] == "OPEN" and pr.get("state") != "OPEN":
            continue  # an open PR wins over older closed ones
        res["branches"][pr.get("headRefName")] = {
            "number": pr["number"], "title": pr.get("title"), "state": pr.get("state"), "url": pr.get("url"),
            "draft": pr.get("isDraft"), "review": pr.get("reviewDecision") or None, "checks": checks_of(pr.get("statusCheckRollup"))}
    if runs:
        same = [x for x in runs if x.get("headSha") == runs[0].get("headSha")]
        failed = [x.get("workflowName") or "workflow" for x in same if (x.get("conclusion") or "").upper() in FAILED]
        pending = sum((x.get("status") or "").lower() != "completed" for x in same)
        res["main"] = {"branch": dflt, "state": ci_state(failed, pending, len(same)), "failed": failed,
                       "url": same[0].get("url"), "sha": (same[0].get("headSha") or "")[:7]}
    out(res)

def ports(pids):
    """{pid: [port]}: the TCP ports each process tree listens on (a terminal's shell -> npm -> node)"""
    r = run(["ps", "-axo", "pid=,ppid="])
    kids = {}
    for line in (r.stdout if r and r.returncode == 0 else "").splitlines():
        f = line.split()
        if len(f) == 2:
            kids.setdefault(f[1], []).append(f[0])
    owner = {}   # every pid in a tree -> the tree's root
    for root in pids:
        todo = [root]
        while todo:
            p = todo.pop()
            if p not in owner:
                owner[p] = root
                todo += kids.get(p, [])
    res = {p: [] for p in pids}
    r = run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"])
    pid = None
    for line in (r.stdout if r else "").splitlines():
        if line.startswith("p"):
            pid = line[1:]
        elif line.startswith("n") and pid in owner:
            port = line.rsplit(":", 1)[-1]
            if port.isdigit() and int(port) not in res[owner[pid]]:
                res[owner[pid]].append(int(port))
    out({p: sorted(v) for p, v in res.items()})


# ------------------------------------------------------- one-time sandbox access
SCLAUDE = Path(HOME) / ".local/bin/sclaude"
GRANTS = ("--allow-read", "--allow-write")   # sclaude flags that take a path
SECRETS = [os.path.join(HOME, x) for x in (".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".npmrc", ".config/gh", "Library/Keychains",
                                           "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox")]
BLOCKED = [re.compile(x) for x in (
    r"covered by \S+ rule: (/[^\n\"]+)",
    r"(?:EPERM|EACCES)[^\n']*'(/[^'\n]+)'",
    r"['\"]?(/[^\s:'\"]+)['\"]?: Operation not permitted")]


def sclaude_flags(argv):
    """the sandbox flags sclaude was started with; None: not started through it"""
    at = next((i for i, x in enumerate(argv) if os.path.basename(x) == "sclaude"), None)
    if at is None:
        return None
    flags, rest = [], argv[at + 1:]
    while rest:
        if rest[0] in GRANTS and len(rest) > 1:
            flags += rest[:2]
            rest = rest[2:]
        elif rest[0] in ("--strict-net", "--allow-env", "--no-push"):
            flags.append(rest.pop(0))
        else:
            break
    return flags


def blocked_paths(sid, most=4):
    """paths in the newest tool results that say the sandbox refused them, newest first"""
    files = glob.glob(str(CLAUDE / "projects" / "*" / f"{sid}.jsonl"))
    if not files:
        return []
    with open(files[0], "rb") as f:
        f.seek(max(0, os.path.getsize(files[0]) - 2_000_000))
        lines = f.read().split(b"\n")
    found = []
    for raw in reversed(lines):
        if b"tool_result" not in raw:
            continue
        try:
            c = (json.loads(raw).get("message") or {}).get("content")
        except ValueError:
            continue
        for b in c if isinstance(c, list) else []:
            if not isinstance(b, dict) or b.get("type") != "tool_result":
                continue
            t = b.get("content")
            t = t if isinstance(t, str) else "\n".join(x.get("text") or "" for x in t or [] if isinstance(x, dict))
            for rx in BLOCKED:
                for x in rx.findall(t):
                    x = x.strip().rstrip(".,)")
                    if x not in found and os.path.lexists(x):
                        found.append(x)
        if len(found) >= most:
            break
    return found[:most]


def grant_info(addr, sid):
    r = run([HC, "get", addr, "--json"])
    try:
        info = json.loads(r.stdout) if r and r.returncode == 0 else {}
    except ValueError:
        info = {}
    fg = info.get("foreground") or {}
    flags = sclaude_flags(fg.get("argv") or [])
    if flags is None:
        flags = sclaude_flags(info.get("argv") or [])
    if flags is None:
        return {"error": "This agent does not run in the sclaude sandbox."}
    try:
        if not all(g in SCLAUDE.read_text() for g in GRANTS):
            return {"error": "Your sclaude has no --allow-read / --allow-write yet. Update ~/.local/bin/sclaude first."}
    except OSError:
        return {"error": "~/.local/bin/sclaude is missing."}
    H = history_module()
    held = {d["sessionId"]: pid for pid, d in (H.pid_files() if H else {}).items()}
    held.update({d["session"]: pid for pid, d in (H.hook_records() if H else {}).items()})
    # the process holding the conversation: the new one must not open it before that is gone
    return {"flags": flags, "blocked": blocked_paths(sid), "pid": held.get(sid) or fg.get("pid") or info.get("pid"),
            "cwd": fg.get("cwd") or info.get("cwd")}


def grant_check(path):
    path = path.strip().strip("'\"")
    full = os.path.expanduser(path)
    if not os.path.isabs(full):
        return {"error": "Give the full path, from / or ~/."}
    real = os.path.realpath(full)   # what the sandbox opens: a link's target
    if not os.path.exists(real):
        return {"error": "Nothing there."}
    if real == "/" or HOME == real or HOME.startswith(real + "/"):
        return {"error": "Too much: that opens your whole home folder. Pick something inside it."}
    note = ""
    if any(real == x or real.startswith(x + "/") or x.startswith(real + "/") for x in SECRETS) or os.path.basename(real).startswith(".env"):
        note = "Holds passwords or keys. The agent will be able to read them, and it has network access."
    return {"path": real, "dir": os.path.isdir(real), "note": note}


def main():
    a = sys.argv[1:]
    cmd = a[0] if a else ""
    if cmd == "new-project" and len(a) == 2:
        new_project(a[1])
    elif cmd == "gh-user":
        gh_user()
    elif cmd == "projects":
        projects()
    elif cmd == "features" and len(a) == 2:
        features(a[1])
    elif cmd == "overview" and len(a) == 2:
        overview(a[1])
    elif cmd == "activity" and len(a) == 2:
        out(activity(a[1]))
    elif cmd == "sessions":
        sessions()
    elif cmd == "grant-info" and len(a) == 3:
        out(grant_info(a[1], a[2]))
    elif cmd == "grant-check" and len(a) == 2:
        out(grant_check(a[1]))
    elif cmd == "ports" and len(a) >= 2:
        ports(a[1:])
    elif cmd == "prs" and len(a) == 2:
        prs(a[1])
    elif cmd == "new-feature" and len(a) in (3, 4):
        new_feature(a[1], a[2], a[3] if len(a) == 4 else None)
    elif cmd == "delete-branch" and len(a) == 3:
        delete_branch(a[1], a[2])
    elif cmd == "review" and len(a) == 3:
        review(a[1], a[2])
    elif cmd == "review-diff" and len(a) == 4:
        review_diff(a[1], a[2], a[3])
    elif cmd == "remove-feature" and len(a) == 3:
        remove_feature(a[1], a[2])
    else:
        print(__doc__, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
