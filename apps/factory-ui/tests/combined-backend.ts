// The backend tree the combined tests import the real host from, and its commit for the log.
//
// Default: this repo itself, so `bun run test:<name>` works in a plain clone. Pass --backend=<tree>
// (or set BACKEND_TREE) to check this UI against another checkout, such as a candidate host worktree.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const REPO = resolve(import.meta.dir, "../../..");
const flag = process.argv.find(a => a.startsWith("--backend="))?.slice("--backend=".length);
export const BACKEND = resolve(flag || process.env.BACKEND_TREE || REPO);

/** Exits with a clear message when BACKEND lacks `file`, the module this test needs from the host. */
export function requireBackend(file: string, what = "a host tree") {
  if (existsSync(resolve(BACKEND, file))) return BACKEND;
  console.error(`FAIL: ${BACKEND} has no ${file}. Pass --backend=<${what}>, or omit it to use this repo.`);
  process.exit(2);
}

/** The tree's checked-out commit. Works for a normal clone (.git directory) and a linked worktree (.git file). */
export function headOf(tree: string) {
  const r = Bun.spawnSync(["git", "-C", tree, "rev-parse", "--short=7", "HEAD"], { stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : "unknown (not a git checkout)";
}
