// Project rules: AGENTS.md and CLAUDE.md, loaded from the outermost ancestor down to the working
// directory, with a global file first. Claude Code reads only CLAUDE.md by itself and Codex only
// AGENTS.md, so each file names the CLIs that already read it. The engine hands a CLI the rest, and
// every agent works under the same rules whichever CLI runs it.
//
// Scope note (DESIGN.md §9): these files are for PROJECT facts only. Personal and org standing
// instructions live in the memory identity card — project facts belong to the repo; preferences
// belong to the person.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { Engine } from "../engines/session";

export interface InstructionFile {
  path: string;
  content: string;
  /** The CLIs that load this file by themselves when they run in this directory. */
  readBy?: Engine[];
}

function read(path: string): string {
  try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
}

// A CLAUDE.md line that only pulls in the AGENTS.md beside it, the way to keep one file for both CLIs.
const IMPORT = /^[ \t]*@(?:\.\/)?AGENTS\.md[ \t]*$/gm;

/**
 * Collect the rules for `cwd`: global (`~/.secondaxis/AGENTS.md`) first, then AGENTS.md and CLAUDE.md in
 * each directory from the top of the walk down to cwd. Outer files come first so inner ones override by
 * proximity, matching how models weight later context. Text both files share by an import, a link or a
 * plain copy is listed once. Synchronous, so reading them never delays the start of a turn.
 * `projectOnly` leaves out what lies outside the project's repository: those are the owner's own (task 858).
 */
export function loadInstructions(
  cwd: string,
  opts: { globalDir?: string; stopAt?: string; projectOnly?: boolean } = {},
): InstructionFile[] {
  const out: InstructionFile[] = [];
  const globalFile = join(opts.globalDir ?? join(homedir(), ".secondaxis"), "AGENTS.md");
  const everywhere = read(globalFile);
  if (everywhere && !opts.projectOnly) out.push({ path: globalFile, content: everywhere });

  const stop = resolve(opts.stopAt ?? homedir());
  const chain: string[] = [];
  let dir = resolve(cwd);
  while (true) {
    chain.unshift(dir);
    const parent = dirname(dir);
    if (dir === stop || parent === dir) break;
    dir = parent;
  }
  // Codex starts at the repository root, or at cwd outside a repository.
  const repo = [...chain].reverse().find((d) => existsSync(join(d, ".git")));
  const codexFrom = repo ? chain.indexOf(repo) : chain.length - 1;
  for (const [i, d] of chain.entries()) {
    if (opts.projectOnly && i < codexFrom) continue;
    const agents = read(join(d, "AGENTS.md"));
    const claude = read(join(d, "CLAUDE.md"));
    const own = agents ? claude.replace(IMPORT, "").trim() : claude;
    const shared = !!agents && (own !== claude || claude === agents);
    if (agents) out.push({ path: join(d, "AGENTS.md"), content: agents,
      readBy: [...(i >= codexFrom ? ["codex" as const] : []), ...(shared ? ["claude" as const] : [])] });
    if (own && own !== agents) out.push({ path: join(d, "CLAUDE.md"), content: own, readBy: ["claude"] });
  }
  return out;
}

/** Render instruction files into the system-prompt block. */
export function instructionsBlock(files: InstructionFile[]): string {
  if (files.length === 0) return "";
  return files
    .map((f) => `<project-instructions source="${f.path}">\n${f.content}\n</project-instructions>`)
    .join("\n");
}
