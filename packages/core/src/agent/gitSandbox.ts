import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface GitLayout {
  /** Main repository metadata, never the enclosing working directory. */
  common: string;
  /** The current checkout's index, HEAD and operation state. */
  admin: string;
}

function directory(path: string) {
  try {
    return lstatSync(path).isDirectory() && realpathSync(path) === path;
  } catch {
    return false;
  }
}

// Git paths in a checkout are untrusted. Check both registrations and reject
// links, stale worktrees and redirects before granting any out-of-root access.
function pointer(path: string, prefix = "") {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 8192) return;
  const text = readFileSync(path, "utf8").replace(/\r?\n$/, "");
  if (!text.startsWith(prefix) || text.length === prefix.length || /[\r\n\0]/.test(text)) return;
  return resolve(dirname(path), text.slice(prefix.length));
}

export function gitLayout(root: string): GitLayout | undefined {
  const marker = join(root, ".git");
  try {
    if (directory(marker)) {
      if (!directory(join(marker, "objects")) || !lstatSync(join(marker, "HEAD")).isFile()) return;
      return { common: marker, admin: marker };
    }
    const admin = pointer(marker, "gitdir: ");
    if (!admin || !directory(admin) || basename(dirname(admin)) !== "worktrees") return;
    const common = dirname(dirname(admin));
    if (basename(common) !== ".git" || !directory(join(common, "objects")) ||
        pointer(join(admin, "commondir")) !== common || pointer(join(admin, "gitdir")) !== marker) return;
    return { common, admin };
  } catch {
    return;
  }
}

/** Existing registrations include a separate index and HEAD for each
 * checkout. Their contents are not part of a primary checkout commit. */
export function registeredAdmins(repo: GitLayout): string[] {
  if (repo.admin !== repo.common) return [];
  const registrations = join(repo.common, "worktrees");
  if (!directory(registrations)) return [];
  try {
    return readdirSync(registrations).map(name => join(registrations, name));
  } catch {
    // If the inventory is unreadable, keep the entire registration area private.
    return [registrations];
  }
}

/** Only the primary local owner can inspect sibling sources. A linked stream
 * gets its Git metadata, never a grant over the primary working directory. */
export function linkedCheckouts(repo: GitLayout, admins = registeredAdmins(repo)): string[] {
  if (repo.admin !== repo.common) return [];
  const roots: string[] = [];
  for (const admin of admins) {
    try {
      if (!directory(admin)) continue;
      const marker = pointer(join(admin, "gitdir"));
      if (!marker || basename(marker) !== ".git") continue;
      const root = dirname(marker);
      if (root === sep || root === homedir() || homedir().startsWith(root + sep) || !directory(root)) continue;
      if (gitLayout(root)?.admin === admin) roots.push(root);
    } catch {
      // A worktree may be removed while its registration is being read.
    }
  }
  return roots;
}

/** Keep the temporary HOME. Only copy configured Git identity into Git's
 * defaults, so per-command -c settings and explicit authors still work. */
export function gitIdentity(root: string, home = homedir()): Record<string, string> {
  let result;
  try {
    result = Bun.spawnSync(["git", "config", "--null", "--get-regexp", "^user\\.(name|email)$"], {
      cwd: root, stdin: "ignore", stderr: "ignore", stdout: "pipe",
      env: { HOME: home, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
      timeout: 2000,
    });
  } catch {
    // A missing Git executable must not prevent other shell commands.
    return {};
  }
  if (result.exitCode !== 0) return {};
  const identity = new Map<string, string>();
  for (const record of result.stdout.toString().split("\0")) {
    const pair = /^(user\.(?:name|email))\n([^\r\n\0]+)$/.exec(record);
    if (pair) identity.set(pair[1]!, pair[2]!);
  }
  const env: Record<string, string> = {};
  for (const [i, [key, value]] of [...identity].entries()) {
    env["GIT_CONFIG_KEY_" + i] = key;
    env["GIT_CONFIG_VALUE_" + i] = value;
  }
  if (identity.size) env.GIT_CONFIG_COUNT = String(identity.size);
  return env;
}
