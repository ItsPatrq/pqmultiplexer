// Cmd-click on a terminal link (mod.json link_handlers):
//   a source file, with :line[:col] when given -> VS Code at that line (vscode:// URL)
//   a GitHub pull request of a known workstream -> that workstream's Review view (main.js openReview)
// Anything else passes to Herdr's usual opener.
import { exec, run, setShared, shared } from "herdr";

export async function handleLink(click) {
  const l = click.link;
  if (l.kind === "file") {
    if (!l.path || click.source.machine) return "pass";   // remote or unresolved: Herdr's opener
    const at = l.line ? `:${l.line}${l.column ? `:${l.column}` : ""}` : "";
    try {
      return (await exec("open", [`vscode://file${encodeURI(l.path)}${at}`], { timeout: 15000 })).code === 0 ? "handled" : "pass";
    } catch (e) {
      return "pass";
    }
  }
  const PR = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;
  const m = l.kind === "url" && PR.exec(l.url);
  if (!m) return "pass";
  for (const [root, p] of Object.entries(shared("pqmux.prs") || {})) {
    // the whole PR URL (repo and number), not a prefix: ".../pull/12" is a prefix of ".../pull/123"
    const branch = Object.keys(p.branches || {}).find((b) => PR.exec(p.branches[b].url || "")?.[0] === m[0]);
    if (!branch || !(p.worktrees || {})[branch] || p.worktrees[branch].main) continue;
    setShared("pqmux.open", { root, branch, at: Date.now() });
    run("pqmultiplexer.open-review");
    return "handled";
  }
  return "pass";
}
