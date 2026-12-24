// Whether this process was started by an LM agent: in LM's sandbox, or in the shell of the Claude Code or Codex that LM
// runs for one. The mark comes with the environment. The parents are looked at too, for a command that cleared it.
import { spawnSync } from "node:child_process";

/** Set for everything an agent's shell starts (sandbox.ts, claude.ts, codex.ts). */
export const AGENT_MARK = "LOXOMI_AGENT";
/** LM itself, from a checkout, an npm install or LM.app: a host (serve) or a chat. */
export const LM = /\/packages\/cli\/src\/main\.ts(?:\s|$)/;

export function parents(pid = process.ppid): string[] {
  const out = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  // Without a process list nobody can be ruled out. In LM's sandbox there is none, and Bun sees no environment there.
  if (out.status !== 0 || !out.stdout) throw new Error("The process list is not available.");
  return ancestry(out.stdout, pid);
}
/** The commands of a process and everything above it, from the list `ps -axo pid=,ppid=,command=` prints. */
export function ancestry(list: string, pid: number): string[] {
  const rows = new Map(list.split("\n").flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [[Number(m[1]), { parent: Number(m[2]), command: m[3]! }] as const] : [];
  }));
  const found: string[] = [];
  for (let at = pid, n = 0; at > 1 && n < 64; n++) {
    const row = rows.get(at);
    if (!row) break;
    found.push(row.command);
    at = row.parent;
  }
  return found;
}

export function underAgent(env: Record<string, string | undefined> = process.env, up = parents): boolean {
  if (env[AGENT_MARK]) return true;
  try { return up().some(command => LM.test(command)); } catch { return true; }
}
