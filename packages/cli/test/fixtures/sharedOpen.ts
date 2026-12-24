// One of two processes that open the same new file at the same moment, again and again.
// Usage: bun sharedOpen.ts <store> <folder> <first round, epoch ms> <rounds> <ms between rounds>
import { DEFAULT_SUBJECTS, HashEmbedder, Ledger, MemoryStore } from "@secondaxis/core";
import { join } from "node:path";
import { MonitorStore } from "../../src/monitors";

const [store, dir, start, rounds, gap] = process.argv.slice(2) as [string, string, string, string, string];
const open: Record<string, (path: string) => unknown> = {
  ledger: (path) => new Ledger(path),
  memory: (path) => new MemoryStore(path, { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS }),
  monitors: (path) => new MonitorStore(path),
};
const errors: string[] = [];
for (let i = 0; i < Number(rounds); i++) {
  const at = Number(start) + i * Number(gap);
  await Bun.sleep(Math.max(0, at - Date.now() - 2));
  while (Date.now() < at);
  try {
    open[store]!(join(dir, i + ".db"));
  } catch (error) {
    errors.push((error as Error).message);
  }
}
console.log(JSON.stringify(errors));
process.exit(0);
