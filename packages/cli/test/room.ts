// Has this Mac room for a heavy test run? Runs that an agent starts ask here first, so that they don't slow down the
// person's own work or empty the battery.
import { cpus, loadavg } from "node:os";

/** load: programs that want a processor, per processor, over the last minute. memory: percent free. charge: percent, only on battery. */
export type Readings = { load: number; memory: number; charge?: number };
export function readings(): Readings {
  const out = (...cmd: string[]) => Bun.spawnSync(cmd, { stderr: "ignore" }).stdout.toString();
  const charge = /(\d+)%; discharging/.exec(out("/usr/bin/pmset", "-g", "batt"))?.[1];
  return { load: loadavg()[0]! / cpus().length, memory: Number(/free percentage: (\d+)%/.exec(out("/usr/bin/memory_pressure", "-Q"))?.[1] ?? 100),
    ...(charge ? { charge: Number(charge) } : {}) };
}
/** Why a run may not start now, in one sentence. limit: the highest load, and the lowest memory and battery charge. */
export function busy(limit: Required<Readings>, now = readings()): string | undefined {
  if (now.load > limit.load) return `The Mac is busy: ${now.load.toFixed(1)} programs want each processor. The limit is ${limit.load}.`;
  if (now.memory < limit.memory) return `Only ${now.memory}% of the memory is free. It takes ${limit.memory}%.`;
  if (now.charge !== undefined && now.charge < limit.charge) return `The Mac runs on its battery, which is at ${now.charge}%. It takes ${limit.charge}%.`;
}
