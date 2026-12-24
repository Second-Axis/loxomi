// Which repository a folder is a checkout of, read from its files. Git isn't run: on a Mac without the command line tools,
// macOS answers that with an install dialog. The owner's host uses this too (packages/cli/src/main.ts), so both ends write
// a remote the same way: host/path in lowercase, without a login, the default port or ".git".
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** github.com/acme/atlas for https, ssh, git and scp-like addresses. Nothing for a folder on a disk. */
export function normalizeRemote(address: string): string | undefined {
  const text = address.trim();
  if (!text || text.length > 2048 || /[\s\u0000-\u001f]/.test(text)) return;
  let host: string, path: string;
  const url = /^(https?|ssh|git|git\+ssh):\/\//i.exec(text);
  if (url) {
    try {
      const u = new URL(text.replace(/^[a-z+]+:/i, "http:")), scheme = url[1]!.toLowerCase();
      const standard = scheme === "https" ? "443" : scheme === "git" ? "9418" : scheme === "http" ? "80" : "22";
      const port = /^[a-z+]+:\/\/[^/]*:(\d+)(?:\/|$)/i.exec(text)?.[1];
      host = u.hostname + (port && port !== standard ? ":" + port : "");
      path = decodeURIComponent(u.pathname);
    } catch { return; }
  } else {
    const scp = /^(?:[^@/:]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(text);
    if (!scp || isAbsolute(text)) return;
    [, host, path] = scp as unknown as [string, string, string];
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return host && path ? (host + "/" + path).toLowerCase() : undefined;
}

/** The shared .git folder of the checkout that holds this folder. A linked worktree points to it. */
function gitDir(folder: string): string | undefined {
  for (let at = resolve(folder); ; at = dirname(at)) {
    const git = join(at, ".git"), info = statSync(git, { throwIfNoEntry: false });
    if (info?.isDirectory()) return git;
    if (info?.isFile()) {
      const to = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"))?.[1]?.trim();
      if (!to) return;
      const own = resolve(at, to);
      try { return resolve(own, readFileSync(join(own, "commondir"), "utf8").trim()); } catch { return own; }
    }
    if (dirname(at) === at) return;
  }
}

/** The folder's Git remotes, sorted. [] when it is no checkout or has none. */
export function remotesOf(folder: string): string[] {
  try {
    const dir = gitDir(folder);
    if (!dir) return [];
    const found = new Set<string>();
    let remote = false;
    for (const line of readFileSync(join(dir, "config"), "utf8").split("\n")) {
      const section = /^\s*\[\s*([^\]\s"]+)/.exec(line);
      if (section) { remote = section[1]!.toLowerCase() === "remote"; continue; }
      const value = remote ? /^\s*url\s*=\s*(.+?)\s*$/i.exec(line)?.[1] : undefined;
      const name = value && normalizeRemote(value.replace(/^"(.*)"$/, "$1"));
      if (name) found.add(name);
    }
    return [...found].sort().slice(0, 20);
  } catch { return []; }
}

/** Two checkouts of one project: they have a remote in common. */
export const sameProject = (a: readonly string[], b: readonly string[]) => a.some(remote => b.includes(remote));
