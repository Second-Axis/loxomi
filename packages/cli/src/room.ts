// When one more agent may start its turn (task 702). There is no fixed number of agents: this machine's memory and
// CPU decide, and the owner's "Maximum agents" is the only count. Nothing here ever stops running work.
//
// A job starts when all of this holds. Each figure is measured just before the start.
//   Memory   used memory, plus what agents that just started will still need, stays under 85%. "Used" is the same
//            figure as in the page's footer. Measured on a 36 GB Mac: macOS reports memory pressure from about 81% on.
//   CPU now  under 90% busy over the last seconds.
//   CPU, 5 minutes  the load average, plus one for each agent that just started, stays under 2 per core. An agent that
//            thinks costs almost nothing and its test run fills every core, so a quiet moment says little. On that Mac
//            the CPU was 75% idle while the 5-minute load still said 48 on 14 cores, minutes after tests timed out.
//            It counts only as far as the last minute and the agents that work now explain it, at 2 for each agent: those
//            48 came from 22 agents. So after a restart, or once the work is done, an old burst holds nothing back.
//   Pace     at most a quarter more agents than now work, or one, every 2 seconds, and each step has its own measurement.
// Once memory is over 85%, CPU over 90% or the load over 2, jobs wait until it is back under 80%, 75% or 1.5, so a
// value near the limit does not start and hold jobs in turn.
//
// What an agent that just started will need: 0.5 GB and one core. 22 agents, with everything they had started, used
// 0.3 GB on average and 1.2 GB at most, and between 0.1 and 1.5 cores each. That fades over 5 minutes, at the pace at
// which the 5-minute load takes in the real cost. The 15% of memory above the limit is for peaks.
//
// Always: one agent may work, whatever the machine says. If something can't be measured, only two may.
import { Database } from "bun:sqlite";
import { cpus, loadavg, platform } from "node:os";
import { cpuSample, readMemory, type CpuSample } from "./hostStats";

export const DEFAULT_MAX_AGENTS = 999;
export const MEMORY = { stop: 85, go: 80, agent: 0.5 * 1024 ** 3 };
export const CPU = { stop: 90, go: 75 };
/** Threads that run or want to run, per core, on average over 5 minutes. */
export const LOAD = { stop: 2, go: 1.5, agent: 1, working: 2 };
export const STEP_MS = 2000;
const FADE_MS = 5 * 60_000;
/** Agents at once while a measurement fails. */
export const UNMEASURED_AGENTS = 2;
/** A failed measurement may lean on the last good one for this long. */
const KEEP_MS = 30_000;

/** One measurement. A part is null when it couldn't be read. */
export type Reading = {
  /** Percent of all cores in use over the last seconds. */
  cpu: number | null;
  cores: number | null;
  /** 5-minute load average. */
  load: number | null;
  /** 1-minute load average. Without it, the 5-minute one counts in full. */
  load1?: number | null;
  memory: { used: number; total: number } | null;
};
/** Why the next job has to wait. */
export type Why =
  | { kind: "max"; working: number; max: number }
  | { kind: "memory"; percent: number; fresh: number }
  | { kind: "cpu"; percent: number }
  | { kind: "load"; times: number; cores: number; fresh: number }
  | { kind: "unmeasured"; what: string }
  | { kind: "next" };
/** This host's agents, the coordinator not counted. busy: those that don't wait for a person. */
export type Agents = { working: number; busy: number; max: number };

const agents = (n: number) => n + (n === 1 ? " agent" : " agents");
/** The reason as one sentence. Without `numbers` it says nothing about the machine's load, for people who may not see that. */
export function whyText(why: Why, machine = platform() === "darwin" ? "this Mac" : "this computer", numbers = true): string {
  if (why.kind === "max") return why.working === why.max && why.max > 1
    ? `Waiting: ${why.working} of ${why.max} agents are working.`
    : `Waiting: ${agents(why.working)} ${why.working === 1 ? "is" : "are"} working, and the maximum is ${why.max}.`;
  if (why.kind === "next") return "Starting soon: agents start one after another.";
  if (!numbers) return "Waiting for room on the project's computer.";
  const waiting = `Waiting for room on ${machine}: `;
  switch (why.kind) {
    case "memory": return waiting + `memory ${Math.round(why.percent)}% used` +
      (why.fresh ? `, and ${agents(why.fresh)} that just started will need more.` : ".");
    case "cpu": return waiting + `CPU ${Math.round(why.percent)}% used.`;
    case "load": return waiting + (why.fresh ? `${agents(why.fresh)} just started, and LM first sees how much CPU they need.`
      : `in the last minutes its ${why.cores} cores had ${why.times.toFixed(1)} times the work they can do.`);
    case "unmeasured": return `Waiting: ${unmeasuredText(why.what, machine)}`;
  }
}
/** `what` is missing: memory, CPU, or what the other hosts on this machine started. */
const unmeasuredText = (what: string, machine: string) =>
  (what === OTHERS ? `LM can't see what other projects on ${machine} started` : `LM can't measure ${machine}'s ${what}`) +
  `, so a job starts only while fewer than ${UNMEASURED_AGENTS} agents work.`;
const OTHERS = "projects";

/** Reads this machine. CPU use is the average since a reading about 10 seconds ago, so one short peak decides nothing. */
export function machineReader(o: { cpus?: typeof cpus; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): () => Promise<Reading> {
  const list = o.cpus ?? cpus, now = o.now ?? Date.now, sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  let samples: CpuSample[] = [];
  const cpu = async () => {
    samples = samples.filter((s) => now() - s.at <= KEEP_MS);
    if (!samples.length) {
      const first = cpuSample(list(), now());
      if (first) samples.push(first);
      await sleep(250);
    }
    const to = cpuSample(list(), now());
    if (!to) return null;
    const from = [...samples].reverse().find((s) => to.at - s.at >= 10_000) ?? samples[0];
    samples.push(to);
    if (!from || from.cores !== to.cores || to.total <= from.total) return null;
    return Math.min(100, Math.max(0, (1 - (to.idle - from.idle) / (to.total - from.total)) * 100));
  };
  return async () => {
    const [busy, memory] = await Promise.all([cpu().catch(() => null), readMemory().catch(() => null)]);
    // Windows has no load average and answers 0.
    return { cpu: busy, cores: list().length || null, load: platform() === "win32" ? null : loadavg()[1] ?? null, load1: loadavg()[0] ?? null,
      memory: memory && { used: memory.used, total: memory.total } };
  };
}

export interface RoomOptions {
  measure?: () => Promise<Reading>;
  now?: () => number;
  /** The file in which all hosts of this user on this machine note their starts. Default: this host alone. */
  shared?: string;
  machine?: string;
  stepMs?: number;
}

/** Decides whether one more agent may start, for one host. */
export class Room {
  private readonly db: Database;
  private readonly host = crypto.randomUUID();
  private readonly measure: () => Promise<Reading>;
  private readonly now: () => number;
  private readonly step: number;
  readonly machine: string;
  private reading?: { value: Reading; at: number };
  /** The last time each part was read. */
  private readonly good: { [K in keyof Reading]?: { value: NonNullable<Reading[K]>; at: number } } = {};
  private measuring = false;
  private readonly over = new Set<"memory" | "cpu" | "load">();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listener: () => void = () => {};
  private last: Why | undefined;
  private closed = false;
  /** The shared file can't be used, so the starts of other hosts are unknown. */
  private alone = false;
  /** The last count of all agents. A step can start hundreds, and each start needs it. */
  private count?: { at: number; version: number; all: ReturnType<Room["counted"]> } | undefined;
  constructor(o: RoomOptions = {}) {
    this.measure = o.measure ?? machineReader();
    this.now = o.now ?? Date.now;
    this.step = o.stepMs ?? STEP_MS;
    this.machine = o.machine ?? (platform() === "darwin" ? "this Mac" : "this computer");
    const open = (path: string) => {
      const db = new Database(path, { create: true });
      try {
        // Nothing here outlives its host, so nothing has to survive a power cut.
        db.exec(`PRAGMA busy_timeout=250; PRAGMA synchronous=OFF;
          CREATE TABLE IF NOT EXISTS agents(host TEXT, agent TEXT, pid INTEGER NOT NULL,
            first INTEGER NOT NULL, started INTEGER NOT NULL, ended INTEGER, PRIMARY KEY(host, agent));`);
        return db;
      } catch (error) { db.close(); throw error; }
    };
    let db: Database | undefined;
    if (o.shared) try { db = open(o.shared); } catch { this.alone = true; }
    this.db = db ?? open(":memory:");
  }
  /** Called when a waiting job should be tried again. */
  listen(listener: () => void) { this.listener = listener; }
  /** Why the last job that asked has to wait. Undefined once one could start. */
  get why() { return this.last; }
  /** What the page says while something can't be measured. */
  get problem() {
    const what = this.missing();
    return what ? unmeasuredText(what, this.machine) : undefined;
  }
  /** How many more agents may start now. 0 sets `why`. */
  slots(a: Agents): number {
    let n = 0;
    try {
      const all = this.others();
      while (n < 1000 && !(this.last = this.refusal({ working: a.working + n, busy: a.busy + n, max: a.max }, all, n))) n++;
    } catch (error) {
      this.last = this.unread(error, a);
      return this.last ? 0 : 1;
    }
    if (n) this.last = undefined;
    return n;
  }
  /** Start this agent if there is room, and note it for the other hosts in the same step. */
  start(agent: string, a: Agents): Why | undefined {
    try {
      return this.last = this.db.transaction(() => {
        const why = this.refusal(a, this.others(), 0);
        if (!why) this.note(agent);
        return why;
      }).immediate();
    } catch (error) { return this.last = this.unread(error, a); }
  }
  /** The shared file didn't answer. When another host just holds it, try again. */
  private unread(error: unknown, a: Agents): Why | undefined {
    if (a.working >= a.max) return { kind: "max", working: a.working, max: a.max };
    if (a.busy === 0) return;
    if (/^SQLITE_BUSY/.test((error as { code?: string }).code ?? "")) {
      this.again(this.step);
      return this.held() ?? { kind: "next" };
    }
    return a.working < UNMEASURED_AGENTS ? undefined : { kind: "unmeasured", what: OTHERS };
  }
  /** An agent that starts without asking, because a person waits for its answer. */
  began(agent: string) { try { this.note(agent); } catch { /* Its load is measured anyway. */ } }
  ended(agent: string) {
    this.count = undefined;
    try { this.db.run("UPDATE agents SET ended=? WHERE host=? AND agent=?", [this.now(), this.host, agent]); } catch { /* It fades. */ }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    try { this.db.run("DELETE FROM agents WHERE host=?", [this.host]); } catch { /* Its process ends, so the others drop it. */ }
    this.db.close();
  }

  private note(agent: string) {
    const now = this.now();
    // Back at work within minutes: the averages still hold what it costs, so it isn't new.
    const row = this.db.query<{ first: number }, [string, string, number, number]>(`INSERT INTO agents VALUES (?1,?2,?3,?4,?4,NULL)
      ON CONFLICT(host,agent) DO UPDATE SET first=CASE WHEN ended IS NULL OR ended>?4-${FADE_MS} THEN first ELSE ?4 END, started=?4, ended=NULL
      RETURNING first`).get(this.host, agent, process.pid, now);
    const all = this.count?.all;
    if (all && row?.first === now) { all.working++; all.stepped++; all.weight++; all.fresh++; all.last = now; }
    else this.count = undefined;
  }
  /** The agents of every host on this machine. Counted again when another host wrote, or after a moment. */
  private others() {
    const now = this.now(), version = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
    if (!this.count || this.count.version !== version || now < this.count.at || now - this.count.at > this.step / 20)
      this.count = { at: now, version, all: this.counted(now) };
    return this.count.all;
  }
  private counted(now: number) {
    const rows = this.db.query<{ host: string; pid: number; first: number; started: number; ended: number | null }, []>(
      "SELECT host,pid,first,started,ended FROM agents").all();
    const dead = new Set<string>();
    for (const [host, pid] of new Map(rows.map((r) => [r.host, r.pid])))
      if (host !== this.host) try { process.kill(pid, 0); } catch (e) { if ((e as { code?: string }).code === "ESRCH") dead.add(host); }
    for (const host of dead) this.db.run("DELETE FROM agents WHERE host=?", [host]);
    const live = rows.filter((r) => !dead.has(r.host)), working = live.filter((r) => r.ended === null);
    const weights = working.map((r) => Math.exp(-Math.max(0, now - r.first) / FADE_MS));
    const step = live.filter((r) => now - r.started < this.step), before = live.filter((r) => now - r.started >= this.step);
    return { working: working.length, stepped: step.length, last: Math.max(0, ...step.map((r) => r.started)),
      before: Math.max(0, ...before.map((r) => r.started)),
      weight: weights.reduce((a, b) => a + b, 0), fresh: weights.filter((w) => w > 0.5).length };
  }
  /** `more`: starts already granted in this answer. */
  private refusal(a: Agents, all: ReturnType<Room["others"]>, more: number): Why | undefined {
    if (a.working >= a.max) return { kind: "max", working: a.working, max: a.max };
    if (a.busy === 0) return;
    const now = this.now();
    // What a start costs shows only after it. So each step waits for a measurement of its own.
    if (all.stepped + more >= Math.max(1, Math.floor((all.working - all.stepped) / 4))) {
      this.again(more || !all.last ? this.step : all.last + this.step - now);
      return this.held() ?? { kind: "next" };
    }
    if (!this.reading || now - this.reading.at >= this.step || this.reading.at < all.before + this.step) {
      this.read();
      return this.held() ?? { kind: "next" };
    }
    const why = this.full(all, more);
    // While a job waits for the machine, every step looks again.
    if (why) this.again(this.step);
    return why;
  }
  /** What of this machine is too full for one more agent, by the last measurement. */
  private full(all: ReturnType<Room["others"]>, more: number): Why | undefined {
    const what = this.missing();
    if (what) return all.working + more < UNMEASURED_AGENTS ? undefined : { kind: "unmeasured", what };
    const cpu = this.good.cpu!.value, cores = this.good.cores!.value, load1 = this.good.load1;
    const recent = load1?.at === this.good.load!.at ? load1.value + LOAD.working * (all.working + more) : Infinity;
    const load = Math.min(this.good.load!.value, recent) / cores;
    const { used, total } = this.good.memory!.value, percent = used / total * 100;
    const over = (part: "memory" | "cpu" | "load", value: number, limit: { stop: number; go: number }) => {
      if (value > limit.stop) this.over.add(part);
      else if (value <= limit.go) this.over.delete(part);
      return this.over.has(part);
    };
    // Every part is looked at, so each one's own wait can end.
    const parts = [over("memory", percent, MEMORY), over("cpu", cpu, CPU), over("load", load, LOAD)];
    if (parts[0]) return { kind: "memory", percent, fresh: 0 };
    if (parts[1]) return { kind: "cpu", percent: cpu };
    if (parts[2]) return { kind: "load", times: load, cores, fresh: 0 };
    const coming = all.weight + more + 1, fresh = all.fresh + more;
    if ((used + coming * MEMORY.agent) / total * 100 > MEMORY.stop) return { kind: "memory", percent, fresh };
    if (load + coming * LOAD.agent / cores > LOAD.stop) return { kind: "load", times: load, cores, fresh };
    return undefined;
  }
  /** The reason so far, while a new measurement is on its way: the text on a card must not flicker. */
  private held() { return this.last && this.last.kind !== "max" ? this.last : undefined; }
  private missing(): string | undefined {
    if (this.alone) return OTHERS;
    if (!this.reading) return;
    const since = this.reading.at - KEEP_MS, ok = (part: keyof Reading) => (this.good[part]?.at ?? -1) >= since;
    const parts = [ok("memory") ? "" : "memory", ok("cpu") && ok("cores") && ok("load") ? "" : "CPU"].filter(Boolean);
    return parts.length ? parts.join(" and ") : undefined;
  }
  private again(ms: number) {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => { this.timer = undefined; if (!this.closed) this.listener(); }, Math.max(1, Math.min(ms, this.step)));
    this.timer.unref?.();
  }
  private read() {
    if (this.measuring || this.closed) return;
    this.measuring = true;
    const none: Reading = { cpu: null, cores: null, load: null, memory: null };
    let late: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([Promise.resolve().then(this.measure).catch(() => none),
      new Promise<Reading>((done) => { late = setTimeout(() => done(none), 5000); })]).then((value) => {
      clearTimeout(late);
      this.measuring = false;
      if (this.closed) return;
      const at = this.now(), number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
      this.reading = { value, at };
      if (number(value.cpu)) this.good.cpu = { value: value.cpu!, at };
      if (number(value.cores) && value.cores! > 0) this.good.cores = { value: value.cores!, at };
      if (number(value.load)) this.good.load = { value: value.load!, at };
      if (number(value.load1)) this.good.load1 = { value: value.load1!, at };
      if (value.memory && number(value.memory.used) && value.memory.total > 0) this.good.memory = { value: value.memory, at };
      this.listener();
    });
  }
}
