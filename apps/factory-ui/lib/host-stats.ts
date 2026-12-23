// The host machine's CPU and memory for the owner's sidebar footer (task 180). The bridge's `host-stats` op
// reads the LM host's GET /host/stats and keeps only these fields; the footer formats them.
//
// Reply of `host-stats` (stable): { status:"ok", cpu, memory } or { status:"unsupported" } (a host without the route).
//   cpu      { percent: 0–100, one decimal; cores } | null: total utilization across all cores, from time deltas.
//   memory   { used, total: bytes; percent: 0–100; method } | null. method names the formula the host used:
//            "app-wired-compressed" (macOS, Activity Monitor's Memory Used), "total-minus-available" (Linux),
//            "total-minus-free" (elsewhere).
export const memoryMethods = ["app-wired-compressed", "total-minus-available", "total-minus-free"] as const;
export type MemoryMethod = typeof memoryMethods[number];
export type HostStats = {
  status: "ok";
  cpu: { percent: number; cores: number } | null;
  memory: { used: number; total: number; percent: number; method: MemoryMethod } | null;
};
export type HostStatsReply = HostStats | { status: "unsupported" };

const object = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const percent = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v * 10) / 10 : undefined;
const bytes = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/** The host's answer reduced to the fields above. Anything malformed becomes null, never an error. */
export function hostStatsView(raw: unknown): HostStats {
  const r = object(raw) ?? {}, c = object(r.cpu), m = object(r.memory);
  const load = percent(c?.percent), cores = c && Number.isSafeInteger(c.cores) && (c.cores as number) > 0 ? c.cores as number : undefined;
  const used = bytes(m?.used), total = bytes(m?.total), method = memoryMethods.find(x => x === m?.method);
  return {
    status: "ok",
    cpu: load === undefined || !cores ? null : { percent: load, cores },
    memory: used === undefined || !total || used > total || !method ? null
      : { used, total, percent: Math.round(used / total * 1000) / 10, method },
  };
}

// Activity Monitor's units: "36 GB" is 36 GiB of physical memory.
const GB = 1024 ** 3;
export function gigabytes(n: number) {
  const v = n / GB;
  return v >= 100 || Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1);
}
/** "23%" and "18.2/36 GB", as the footer shows them. */
export const cpuText = (cpu: NonNullable<HostStats["cpu"]>) => Math.round(cpu.percent) + "%";
export const memoryText = (m: NonNullable<HostStats["memory"]>) => {
  const used = m.used / GB;
  return (used >= 100 ? String(Math.round(used)) : used.toFixed(1)) + "/" + gigabytes(m.total) + " GB";
};
