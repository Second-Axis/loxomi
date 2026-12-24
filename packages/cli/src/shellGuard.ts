// What Claude Code and Codex get so that `kill`, `pkill` and `killall` in an agent's shell reach only what that agent's own
// job started (task 504, shell-guard/). This stops accidents. A program that sends a signal itself, or /bin/kill by its full
// path, is not stopped (docs/LOXOMI.md).
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Attempt } from "@secondaxis/core";
import { childEnv } from "./accounts";
import { processes, session as sessionOf, shells } from "./shell-guard/guard";

const GUARD = join(import.meta.dir, "shell-guard");

/** Environment for the engine's shells. zsh reads its startup files from ZDOTDIR and bash the file in BASH_ENV. Both run
 *  shell.sh, which marks what the shell starts and puts the three commands in place. */
export function shellGuard(turn: Pick<Attempt, "nativeTools">, root: string, env = process.env): Record<string, string> {
  const session = turn.nativeTools?.job;
  // The benchmark's shells run in the engine's own sandbox. macOS only: the guard reads its process list.
  if (!session || turn.nativeTools?.benchmark || process.platform !== "darwin") return {};
  const id = createHash("sha256").update(session).digest("hex").slice(0, 16), noted = join(root, "shells", id);
  mkdirSync(noted, { recursive: true, mode: 0o700 });
  // Each use of the guard removes the notes about shells that have ended. An agent that never uses it gathers one per command.
  if (readdirSync(noted).length > 500) void processes().then(table => shells(noted, table, sessionOf)).catch(() => {});
  return {
    // A host that an agent started for a test: what its agents start belongs to that agent's job too.
    LOXOMI_JOB: [env.LOXOMI_SHELL, id].filter(Boolean).join("/"),
    LOXOMI_SHELLS: noted, LOXOMI_GUARD: GUARD, LOXOMI_BUN: process.execPath,
    ZDOTDIR: GUARD, BASH_ENV: join(GUARD, "shell.sh"),
    // Claude Code sets PATH in each command to the one it was started with, after those files.
    PATH: join(GUARD, "bin") + ":" + (childEnv().PATH ?? "/usr/bin:/bin"),
  };
}
