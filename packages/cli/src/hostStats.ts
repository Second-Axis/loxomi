// The host machine's live CPU and memory use, for the owner's sidebar footer (task 180). System-wide
// numbers only: nothing about which processes run, no names, paths or user data.
//
//   CPU     total utilization across all cores: 1 − Δidle / Δtotal over os.cpus() times, from the previous
//           read to this one (so a footer polling every few seconds sees the average since its last poll).
//           The first read, or one after a long gap, measures a short window instead.
//   Memory  macOS: Activity Monitor's "Memory Used" = App Memory + Wired Memory + Compressed, from vm_stat:
//             (Anonymous pages − Pages purgeable) + Pages wired down + Pages occupied by compressor, × page size.
//           totalmem − freemem would count the file cache (and purgeable memory) as used.
//           Linux: MemTotal − MemAvailable from /proc/meminfo, what free(1) and htop count as used.
//           Anywhere else: totalmem − freemem.
import { readFile } from "node:fs/promises";
import { cpus, freemem, platform, totalmem, type CpuInfo } from "node:os";

/** Which formula `memory.used` came from. */
export type MemoryMethod = "app-wired-compressed" | "total-minus-available" | "total-minus-free";
export type HostMemory = { used: number; total: number; method: MemoryMethod };
/** GET /host/stats. Either part is null when it couldn't be read; the route itself never fails. */
export type HostStats = {
  cpu: { percent: number; cores: number } | null;
  memory: { used: number; total: number; percent: number; method: MemoryMethod } | null;
  /** When this was measured, epoch ms. */
  at: number;
};

const page = /page size of (\d+) bytes/;
const count = (text: string, label: string) => {
  const m = text.match(new RegExp("^" + label + ":\\s+(\\d+)\\.?\\s*$", "m"));
  return m ? Number(m[1]) : undefined;
};

/** Activity Monitor's Memory Used from vm_stat's output, in bytes. Undefined when a field is missing. */
export function vmStatUsed(text: string): number | undefined {
  const size = Number(text.match(page)?.[1]);
  const anonymous = count(text, "Anonymous pages"), purgeable = count(text, "Pages purgeable");
  const wired = count(text, "Pages wired down"), compressed = count(text, "Pages occupied by compressor");
  if (!size || anonymous === undefined || purgeable === undefined || wired === undefined || compressed === undefined) return;
  return (Math.max(0, anonymous - purgeable) + wired + compressed) * size;
}

/** Used memory from /proc/meminfo (kB fields), in bytes. */
export function meminfoUsed(text: string): { used: number; total: number } | undefined {
  const kb = (label: string) => { const m = text.match(new RegExp("^" + label + ":\\s+(\\d+) kB", "m")); return m ? Number(m[1]) * 1024 : undefined; };
  const total = kb("MemTotal"), available = kb("MemAvailable");
  if (!total || available === undefined) return;
  return { used: Math.max(0, total - available), total };
}

async function vmStat(): Promise<string> {
  const child = Bun.spawn(["/usr/bin/vm_stat"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: {} });
  const timer = setTimeout(() => child.kill(), 2000);
  try {
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) throw new Error("vm_stat failed");
    return text;
  } finally { clearTimeout(timer); }
}

/** This machine's used and total memory, by the formula for its platform. */
export async function readMemory(os = platform()): Promise<HostMemory | null> {
  if (os === "darwin") {
    const used = vmStatUsed(await vmStat()), total = totalmem();
    return used === undefined || !total ? null : { used: Math.min(used, total), total, method: "app-wired-compressed" };
  }
  if (os === "linux") {
    const r = meminfoUsed(await readFile("/proc/meminfo", "utf8"));
    return r ? { ...r, method: "total-minus-available" } : null;
  }
  const total = totalmem();
  return total ? { used: Math.max(0, total - freemem()), total, method: "total-minus-free" } : null;
}

export type CpuSample = { idle: number; total: number; cores: number; at: number };
export function cpuSample(list: CpuInfo[], at: number): CpuSample | undefined {
  if (!list.length) return;
  let idle = 0, total = 0;
  for (const { times: t } of list) { idle += t.idle; total += t.user + t.nice + t.sys + t.idle + t.irq; }
  return { idle, total, cores: list.length, at };
}
const one = (n: number) => Math.round(n * 10) / 10;

export interface HostStatsOptions {
  cpus?: () => CpuInfo[];
  memory?: () => Promise<HostMemory | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The reader behind GET /host/stats. Reads within FRESH_MS of the last one share its answer, and concurrent
 * reads share one measurement, so several open footers cost one vm_stat per second at most.
 */
export function hostStatsReader(o: HostStatsOptions = {}) {
  const FRESH_MS = 1000, STALE_MS = 30_000, WINDOW_MS = 250;
  const list = o.cpus ?? cpus, memory = o.memory ?? (() => readMemory()), now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  let last: CpuSample | undefined, answer: HostStats | undefined, pending: Promise<HostStats> | undefined;

  async function measure(): Promise<HostStats> {
    let from = last && now() - last.at <= STALE_MS ? last : undefined;
    const [cpu, mem] = await Promise.all([
      (async () => {
        if (!from) { from = cpuSample(list(), now()); await sleep(WINDOW_MS); }
        const to = cpuSample(list(), now());
        if (to) last = to;
        const total = to && from ? to.total - from.total : 0;
        if (!to || !from || to.cores !== from.cores || total <= 0) return null;
        return { percent: one(Math.min(100, Math.max(0, (1 - (to.idle - from.idle) / total) * 100))), cores: to.cores };
      })().catch(() => null),
      memory().catch(() => null),
    ]);
    return {
      cpu,
      memory: mem && mem.total > 0 ? { used: Math.round(mem.used), total: Math.round(mem.total), percent: one(mem.used / mem.total * 100), method: mem.method } : null,
      at: now(),
    };
  }

  return function read(): Promise<HostStats> {
    if (answer && now() - answer.at < FRESH_MS) return Promise.resolve(answer);
    return pending ??= measure().then(r => (answer = r)).finally(() => { pending = undefined; });
  };
}
