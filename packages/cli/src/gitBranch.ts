import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The branch checked out in `dir`'s git work tree, read from the repository's HEAD file without
 * starting git, so a chat's poll can ask every few seconds (#139). A detached HEAD gives its short
 * SHA. A directory outside any work tree, or one that no longer exists, gives null. A linked
 * worktree's `.git` file is followed to that worktree's own HEAD.
 */
export function gitBranch(dir: string): string | null {
  const start = resolve(dir);
  if (!existsSync(start)) return null;
  const gitDir = findGitDir(start);
  if (!gitDir) return null;
  let head: string;
  try { head = readFileSync(join(gitDir, "HEAD"), "utf8").trim(); } catch { return null; }
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (ref) return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) ? head.slice(0, 7) : null;
}

/**
 * The branch a chat's agent works on (#178): that of the latest directory it worked in that is still
 * inside a git work tree, such as a `.worktrees/<name>` it made itself (a removed worktree or a
 * scratch folder outside any repository is passed over), else that of `workspace`.
 */
export function chatBranch(worked: readonly string[], workspace: string): string | null {
  for (const dir of worked) {
    const branch = gitBranch(dir);
    if (branch !== null) return branch;
  }
  return gitBranch(workspace);
}

// Walks up from start the way git discovers a repository: the nearest `.git` directory, or a
// `.git` file naming the gitdir of a linked worktree or submodule.
function findGitDir(start: string): string | null {
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
        if (target) return resolve(dir, target);
      }
    } catch { /* no .git here */ }
    if (dirname(dir) === dir) return null;
  }
}
