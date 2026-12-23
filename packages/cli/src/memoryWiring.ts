// Whose memories an agent sees and where the ones it saves go.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { MemoryStore } from "@secondaxis/core";

/** One project for a repository and all its worktrees. A folder without a repository is its own project. */
export function projectOf(dir: string): string {
  try {
    const common = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (common) return realpathSync(basename(common) === ".git" ? dirname(common) : common);
  } catch { /* Not a repository. */ }
  return realpathSync(dir);
}

/** Serve-mode wiring: every participant gets their OWN memory lane — their
 *  card from their pins, their retrieval, their saves in their namespace.
 *  `org` is "local" on a laptop serve; the org name on a hosted org server,
 *  where the lane is finally backed by verified identity. With a `project`,
 *  what agents save there stays out of other projects. */
export function multiplayerMemoryWiring(memory: MemoryStore, hostName: string, org = "local", project?: string) {
  const scope = project === undefined ? {} : { project };
  const viewerOf = (id: string) => ({ principal: { kind: "user" as const, id }, org, namespaces: [], ...scope });
  return {
    store: memory,
    viewer: viewerOf(hostName),
    namespace: { org, user: hostName, ...scope },
    viewerFor: (author: { kind: string; id: string }) => viewerOf(author.kind === "user" ? author.id : hostName),
    namespaceFor: (author: { kind: string; id: string }) => ({
      org,
      user: author.kind === "user" ? author.id : hostName,
      ...scope,
    }),
  };
}
