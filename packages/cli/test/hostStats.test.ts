// Task 180: the host machine's CPU and memory behind GET /host/stats. CPU is total utilization across all cores
// from time deltas; macOS memory is Activity Monitor's Memory Used (app + wired + compressed) from vm_stat, not
// totalmem − freemem; Linux memory is MemTotal − MemAvailable.
import { expect, test } from "bun:test";
import type { CpuInfo } from "node:os";
import { totalmem, platform } from "node:os";
import { hostStatsReader, meminfoUsed, readMemory, vmStatUsed } from "../src/hostStats";

// vm_stat from a 36 GB Mac (Activity Monitor: 24.6 GB used, 4.58 GB wired, 6.03 GB compressed).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    53710.
Pages active:                                 776377.
Pages inactive:                               775094.
Pages speculative:                              1044.
Pages throttled:                                   0.
Pages wired down:                             299856.
Pages purgeable:                               93616.
"Translation faults":                     4497532244.
Pages copy-on-write:                       481249887.
File-backed pages:                            541577.
Anonymous pages:                             1010938.
Pages stored in compressor:                   771491.
Pages occupied by compressor:                 394919.
Decompressions:                            130012293.
`;

test("macOS memory is app memory + wired + compressed, as Activity Monitor counts it", () => {
  const used = vmStatUsed(VM_STAT)!;
  expect(used).toBe((1010938 - 93616 + 299856 + 394919) * 16384);
  expect(+(used / 1024 ** 3).toFixed(1)).toBe(24.6);
  // The same total by Activity Monitor's other route: active + inactive + speculative + wired + compressed − purgeable − file-backed.
  expect(used).toBe((776377 + 775094 + 1044 + 299856 + 394919 - 93616 - 541577) * 16384);
  // totalmem − freemem would say 35.2 GB: the file cache counted as used.
  expect(vmStatUsed(VM_STAT.replace(/^Anonymous pages.*$/m, ""))).toBeUndefined();
});

test("Linux memory is MemTotal − MemAvailable", () => {
  expect(meminfoUsed("MemTotal:       8000000 kB\nMemFree:         500000 kB\nMemAvailable:   5000000 kB\n"))
    .toEqual({ used: 3000000 * 1024, total: 8000000 * 1024 });
  expect(meminfoUsed("MemTotal: 8000000 kB\n")).toBeUndefined();
});

const core = (busy: number, idle: number): CpuInfo => ({ model: "x", speed: 1, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });

test("CPU is total utilization across all cores from deltas, the first read measuring a short window", async () => {
  let t = 0, cores = [core(0, 0), core(0, 0)];
  const slept: number[] = [];
  const read = hostStatsReader({
    cpus: () => cores, now: () => t,
    sleep: async ms => { slept.push(ms); t += ms; cores = [core(100, 150), core(50, 200)]; },
    memory: async () => ({ used: 9, total: 36, method: "app-wired-compressed" }),
  });
  const first = await read();
  // 150 busy of 500 across both cores in the window.
  expect(first.cpu).toEqual({ percent: 30, cores: 2 });
  expect(first.memory).toEqual({ used: 9, total: 36, percent: 25, method: "app-wired-compressed" });
  expect(slept).toEqual([250]);
  // A read within a second shares the last answer.
  t += 500;
  expect(await read()).toBe(first);
  // The next poll measures from the previous read, with no extra wait.
  t += 2500; cores = [core(1100, 150), core(50, 1200)];
  expect((await read()).cpu).toEqual({ percent: 50, cores: 2 });
  expect(slept).toEqual([250]);
  // After a long gap the old sample is stale, so it measures a fresh window.
  t += 60_000;
  await read();
  expect(slept).toEqual([250, 250]);
});

test("concurrent reads share one measurement, and a failed part is null without failing the read", async () => {
  let reads = 0;
  const read = hostStatsReader({
    cpus: () => { throw new Error("no cpus"); }, sleep: async () => {},
    memory: async () => { reads++; throw new Error("vm_stat failed"); },
  });
  const [a, b] = await Promise.all([read(), read()]);
  expect(a).toBe(b);
  expect(reads).toBe(1);
  expect(a.cpu).toBeNull();
  expect(a.memory).toBeNull();
});

test.if(platform() === "darwin")("on this Mac the reading matches vm_stat's Activity Monitor numbers", async () => {
  const [mine, text] = await Promise.all([readMemory(), Bun.$`/usr/bin/vm_stat`.text()]);
  expect(mine?.method).toBe("app-wired-compressed");
  expect(mine?.total).toBe(totalmem());
  // Both read moments apart; memory moves a little in between.
  expect(Math.abs(mine!.used - vmStatUsed(text)!) / mine!.total).toBeLessThan(0.03);
  const stats = await hostStatsReader()();
  expect(stats.cpu!.percent).toBeGreaterThanOrEqual(0);
  expect(stats.cpu!.percent).toBeLessThanOrEqual(100);
  expect(Object.keys(stats).sort()).toEqual(["at", "cpu", "memory"]);
});
