// Ends every process of a test with real hosts, and removes its folder: bun endAll.ts <folder> [--keep]
//
// It runs beside the test and waits for it to end, so a test that was killed leaves nothing behind either. realHosts.ts
// starts it without a parent, so it also outlives a stop that ends a test with everything below it. Each process of
// the test writes its number and the time into <folder>/pids.log as its first step. Only those are ended, and only while
// the number belongs to a process that had begun by then. Another program that has the number now began later.
import { existsSync, readFileSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { processes } from "../src/protocol";

/** The processes of this folder that still run. */
export function running(folder: string) {
  const rows = processes(), log = join(folder, "pids.log");
  if (!rows.has(process.pid)) throw new Error("ps gave no list");
  const noted = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ").map(Number) as [number, number]) : [];
  return [...new Set(noted.filter(([pid, at]) => (rows.get(pid)?.born ?? Infinity) <= at).map(([pid]) => pid))];
}
if (import.meta.main) {
  const folder = process.argv[2]!;
  // Nobody writes: this waits for the end of the test. Bun.stdin.stream() doesn't see the end of a named pipe.
  readSync(0, Buffer.alloc(1));
  let quiet = 0;
  // A host may have started one more just before it ended, so it looks until nothing new comes.
  for (const end = Date.now() + 20_000; quiet < 3 && Date.now() < end; await Bun.sleep(150)) {
    let left: number[];
    try { left = running(folder); } catch { continue; }
    quiet = left.length ? 0 : quiet + 1;
    for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch { /* It ended by itself. */ }
  }
  if (!process.argv.includes("--keep")) rmSync(folder, { recursive: true, force: true });
  console.log(quiet < 3 ? "some are left" : "all ended");
}
