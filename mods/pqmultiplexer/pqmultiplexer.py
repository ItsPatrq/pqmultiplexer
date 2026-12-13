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

Workstream notes (task, start commit) live in <repo>/.git/pqmux/workstreams.json.
Ports: a linked worktree gets a block of 10 ports (same formula as ~/.local/bin/sclaude).

Settings (optional): ~/.config/herdr-app/pqmultiplexer.json
  {"roots": ["~/Dev"], "scan_depth": 2, "branch_prefix": "feat/", "default_ttl": 300,
   "only_roots": false}   only_roots: hide Claude sessions outside the roots (for screenshots)

Cache timer: every API call re-arms the prompt cache for its TTL (5 min or 1 h; read from
usage.cache_creation in the session transcript). Expiry = last API response + TTL.
"""
import glob
import json
import os
import re
import subprocess
import sys
import time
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


def run(args, cwd=None, timeout=10):
    try:
        r = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r


def git(path, *args):
    r = run(["git", "-C", path, *args])
    return r.stdout if r and r.returncode == 0 else None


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
        name = re.sub(r"[^A-Za-z0-9]", "-", Path(root).name)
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
    index_path.write_text(json.dumps(index, indent=1))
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
    (d / "workstreams.json").write_text(json.dumps(meta, indent=1))


def port_base(path):
    """Same as sclaude: 4100 + (cksum(path) % 490) * 10."""
    r = subprocess.run(["cksum"], input=path, capture_output=True, text=True)
    try:
        return 4100 + int(r.stdout.split()[0]) % 490 * 10
    except (ValueError, IndexError):
        return None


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
    for f in fs:
        f.update(git_state(f["path"]))
        if f["main"]:
            continue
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
    out(fs)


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
        return out({"error": ((r.stderr if r else "").strip().splitlines() or ["git worktree add failed"])[-1]})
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
        return out({"error": ((r.stderr if r else "").strip().splitlines() or ["git branch -d failed"])[-1]})
    meta = ws_meta(root)
    meta.pop(branch, None)
    save_ws_meta(root, meta)
    out({"ok": True})


# ------------------------------------------------------------------ review
def fork_point(path, base):
    mb = git(path, "merge-base", base, "HEAD")
    return mb.strip() if mb else None


def review(path, base):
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
    out({"base": base, "fork": fp[:9], "commits": [{"sha": c[0], "subject": c[1] if len(c) > 1 else ""} for c in commits],
         "files": sorted(files.values(), key=lambda f: f["file"]), "dirty": dirty})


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
        return out({"error": ((r.stderr if r else "").strip().splitlines() or ["git worktree remove failed"])[-1]})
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
    r = run([sys.executable, os.path.join(HOME, ".local/bin/pqmux-history"), "--root", path, "--json", "handoffs"], timeout=60)
    try:
        hs = json.loads(r.stdout) if r and r.returncode == 0 else []
    except ValueError:
        return None
    top = (git(path, "rev-parse", "--show-toplevel") or path).strip()
    main = list_features(path)[0]["path"] if hs else None
    ws = "main" if top == main else Path(top).name
    hs = [h for h in hs if h["workstream"] == ws]
    if not hs:
        return None
    manual = next((h for h in hs if not h["auto"]), None)
    h = manual if manual and manual["mtime"] >= hs[0]["mtime"] - 600 else hs[0]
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
                try:
                    info["last_api"] = datetime.fromisoformat(d["timestamp"].replace("Z", "+00:00")).timestamp()
                except (KeyError, ValueError):
                    pass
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


# Claude Code's status line (~/.claude/statusline.sh) saves its input here when it runs in Herdr
STATUS = CLAUDE / "pqmux-status"


def status_of(sid):
    """model and context use from the session's last status-line update"""
    try:
        d = json.loads((STATUS / f"{sid}.json").read_text()) if sid else {}
    except (OSError, ValueError):
        d = {}
    cw = d.get("context_window") or {}
    used, size = cw.get("total_input_tokens"), cw.get("context_window_size")
    pct = cw.get("used_percentage")
    if used and size:
        pct = min(100, used * 100 / size)
    return {"model": (d.get("model") or {}).get("display_name"), "ctx_pct": pct, "ctx_used": used,
            "ctx_size": size, "cost": (d.get("cost") or {}).get("total_cost_usd")}


def usage():
    """account-wide 5 h / 7 d limits: each from the newest status-line update that has it
    (Claude Code leaves a window out of some updates)"""
    files = sorted(STATUS.glob("*.json"), key=lambda f: f.stat().st_mtime, reverse=True) if STATUS.is_dir() else []
    now, out = time.time(), {}
    for f in files[:20]:
        try:
            rl = json.loads(f.read_text()).get("rate_limits") or {}
        except (OSError, ValueError):
            continue
        for key, name in (("five", "five_hour"), ("week", "seven_day")):
            w = rl.get(name) or {}
            if f"{key}_pct" not in out and w.get("used_percentage") is not None and (w.get("resets_at") or now + 1) > now:
                out[f"{key}_pct"], out[f"{key}_reset"] = w["used_percentage"], w.get("resets_at")
        out.setdefault("at", f.stat().st_mtime)
        if "five_pct" in out and "week_pct" in out:
            break
    return out if ("five_pct" in out or "week_pct" in out) else None


def sessions():
    r = run([HC, "ls", "--json"])
    try:
        terms = json.loads(r.stdout) if r and r.returncode == 0 else []
    except ValueError:
        terms = []
    if isinstance(terms, dict):
        terms = terms.get("terminals") or []
    terms = [t for t in terms if (t.get("agent") or "").startswith("claude") and t.get("state") == "live"]
    ps = run(["ps", "-axo", "pid=,ppid="])
    kids = {}
    for line in (ps.stdout if ps else "").splitlines():
        p = line.split()
        if len(p) == 2:
            kids.setdefault(int(p[1]), []).append(int(p[0]))
    claimed = set()  # transcripts named by live Claude processes
    for f in glob.glob(str(CLAUDE / "sessions" / "*.json")):
        try:
            sid = json.loads(Path(f).read_text()).get("sessionId")
        except (OSError, ValueError):
            continue
        if sid:
            claimed.add(sid)
    result = {}
    for t in terms:
        g = run([HC, "get", t["address"], "--json"])
        try:
            info = json.loads(g.stdout) if g and g.returncode == 0 else {}
        except ValueError:
            info = {}
        fg = (info.get("foreground") or {}).get("pid") or info.get("pid")
        # the Claude process: the foreground pid or one of its descendants (sclaude wraps it)
        stack, sess = [fg] if fg else [], None
        while stack and not sess:
            pid = stack.pop()
            f = CLAUDE / "sessions" / f"{pid}.json"
            if f.exists():
                try:
                    sess = json.loads(f.read_text())
                except ValueError:
                    pass
            stack.extend(kids.get(pid, []))
        cwd = (info.get("foreground") or {}).get("cwd") or t.get("cwd")
        # The pid file keeps the id the process started with; a resumed or compacted
        # conversation continues in a new transcript. Take the newest of: the named one,
        # and unclaimed transcripts in the session's folder written since it started.
        cands = []
        own = (sess or {}).get("sessionId")
        parked = (sess or {}).get("parkedJobId")  # conversation moved to a background process
        if parked:
            own = next((c for c in claimed if c.startswith(parked)), own)
        if own:
            cands += glob.glob(str(CLAUDE / "projects" / "*" / f"{own}.jsonl"))
        started = ((sess or {}).get("startedAt") or 0) / 1000
        for folder in {c for c in ((sess or {}).get("cwd"), cwd) if c}:
            for f in glob.glob(str(CLAUDE / "projects" / enc(folder) / "*.jsonl")):
                if (Path(f).stem not in claimed or Path(f).stem == own) and os.path.getmtime(f) >= started:
                    cands.append(f)
        tx = max(cands, key=os.path.getmtime) if cands else None
        ti = read_transcript(tx) if tx else {}
        result[t["address"]] = {
            "id": Path(tx).stem if tx else None,
            "name": (sess or {}).get("name") or t["address"], "cwd": cwd, "work_cwds": ti.get("work_cwds") or [],
            "title": info.get("title") or ti.get("title") or "",
            "last_api": ti.get("last_api"), "ttl": ti.get("ttl") or CFG["default_ttl"],
            "ttl_known": bool(ti.get("ttl")), "hit": ti.get("hit"), "ctx": ti.get("ctx"),
            "asks": bool(ti.get("asks")), "last_text": ti.get("last_text"),
            **status_of(Path(tx).stem if tx else None),
            "status": (info.get("status") or {}).get("state") or t.get("status"),
        }
    result["_usage"] = usage()
    if CFG.get("only_roots"):  # hide Claude sessions outside the project roots (screenshots, demos)
        inside = lambda c: any(c == r or c.startswith(r + "/") for r in ROOTS)
        result = {k: v for k, v in result.items() if k == "_usage" or any(inside(c) for c in [v["cwd"] or ""] + v["work_cwds"])}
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
    elif cmd == "sessions":
        sessions()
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
