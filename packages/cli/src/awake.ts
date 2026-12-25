// Keeping this Mac awake while agents work, and noticing when it slept (task 1242).
//
// Each host holds off sleep for its own agents, with macOS's own `caffeinate`. macOS adds the hosts up: the Mac may sleep
// once none of them holds it. So no host has to know what another project does. `-w` ties it to this host's process: when
// the host ends, also by a crash, macOS lets the Mac sleep again. No system setting changes.
//
// It holds off only the sleep that comes by itself after a while without use (Apple's PreventUserIdleSystemSleep). A closed
// lid, Sleep in the Apple menu and an empty battery still put the Mac to sleep, and the display may turn off.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The owner's choice, one for every project on this computer. battery: also while it runs on battery. */
export type AwakeChoice = { on: boolean; battery: boolean };
/** holding: this host keeps the Mac awake now. waits: why it doesn't, although agents work. */
export type AwakeView = AwakeChoice & { holding: boolean; waits?: string };

/** After the last agent stopped, so that the moment between two turns doesn't let go. */
const LINGER_MS = 20_000;
const POWER_MS = 15_000;

/** Output of a system program, or undefined when it failed or took too long. */
async function output(argv: string[]): Promise<string | undefined> {
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: {} });
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? text : undefined;
    } finally { clearTimeout(timer); }
  } catch { return undefined; }
}
/** Whether this Mac runs on its power adapter. Undefined when macOS doesn't say. */
export async function onAdapter(): Promise<boolean | undefined> {
  const from = (await output(["/usr/bin/pmset", "-g", "batt"]))?.match(/drawing from '([^']+)'/)?.[1];
  return from === undefined ? undefined : from !== "Battery Power";
}
/** When this Mac last went to sleep, in ms. 0 when it hasn't since it started. */
export async function lastSleep(): Promise<number | undefined> {
  const at = (await output(["/usr/sbin/sysctl", "-n", "kern.sleeptime"]))?.match(/sec = (\d+)/)?.[1];
  return at === undefined ? undefined : Number(at) * 1000;
}

export class KeepAwake {
  private child: Bun.Subprocess | undefined;
  private worked = -Infinity;
  private wanted = false;
  private power?: { at: number; adapter: boolean | undefined };
  private asking = false;
  private failed = false;
  private closed = false;
  constructor(private file: string, private adapter: () => Promise<boolean | undefined> = onAdapter,
    private argv = ["/usr/bin/caffeinate", "-i", "-w", String(process.pid)]) {}

  /** Read each time: another project's host may have changed it. Off unless the file clearly says otherwise. */
  get choice(): AwakeChoice {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as Partial<AwakeChoice> | null;
      return { on: saved?.on === true, battery: saved?.battery === true };
    } catch { return { on: false, battery: false }; }
  }
  choose(change: Partial<AwakeChoice>) {
    const next = `${this.file}.${process.pid}`;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(next, JSON.stringify({ ...this.choice, ...change }), { mode: 0o600 });
    renameSync(next, this.file);
  }
  /** Called at every tick of the host, with whether one of its agents works. */
  look(working: boolean, now: number) {
    if (this.closed) return;
    if (working) this.worked = now;
    const { on, battery } = this.choice;
    this.wanted = on && now - this.worked <= LINGER_MS;
    if (!this.wanted) return this.release();
    if (battery) return this.hold();
    if (!this.asking && (!this.power || Math.abs(now - this.power.at) >= POWER_MS)) {
      this.asking = true;
      void this.adapter().catch(() => undefined).then((adapter) => {
        this.asking = false;
        this.power = { at: now, adapter };
        this.look(false, now);
      });
    }
    // Without an answer from macOS it counts as battery: the owner chose the adapter only.
    if (this.power?.adapter) this.hold(); else this.release();
  }
  view(): AwakeView {
    const choice = this.choice, waits = !choice.on || !this.wanted || this.child ? undefined : this.failed ? "macOS refused to keep this Mac awake."
      : !choice.battery && this.power && !this.power.adapter ? "This Mac runs on battery now, so it may go to sleep." : undefined;
    return { ...choice, holding: !!this.child, ...(waits ? { waits } : {}) };
  }
  close() { this.closed = true; this.release(); }

  private hold() {
    if (this.child) return;
    try {
      const child = this.child = Bun.spawn(this.argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: {} });
      child.unref();
      this.failed = false;
      // If it ends by itself, the next tick starts it again.
      void child.exited.then(() => { if (this.child === child) { this.child = undefined; this.failed = true; } });
    } catch { this.failed = true; }
  }
  private release() {
    const child = this.child;
    this.child = undefined;
    this.failed = false;
    child?.kill();
  }
}

/** One time in which this Mac slept while jobs were open, in ms. */
export type Pause = { from: number; to: number };
export const PAUSE = {
  /** The host looks every 5 seconds. A longer silence than this may be sleep. */
  gapMs: 30_000,
  /** While it sleeps, a Mac wakes for some seconds now and then. Such moments don't end a pause. */
  joinMs: 2 * 60_000,
  /** What is worth a line: more than a few minutes. */
  leastMs: 3 * 60_000,
  keepMs: 24 * 60 * 60_000,
  most: 5,
};
/** Finds the pauses from the host's own ticks: none came while the Mac slept. macOS confirms that it did, so a busy
 *  computer or a changed clock is no pause. */
export class Pauses {
  private last?: number;
  private current?: Pause;
  private checks = Promise.resolve();
  constructor(private store: { load(): unknown; save(pauses: Pause[]): void }, private slept: () => Promise<number | undefined> = lastSleep) {}

  /** `open`: whether jobs are open. Asked only after a gap. */
  look(now: number, open: () => boolean) {
    const from = this.last;
    this.last = now;
    if (from === undefined || now - from < PAUSE.gapMs) return;
    const jobs = open();
    this.checks = this.checks.then(async () => {
      const slept = await this.slept();
      // kern.sleeptime has whole seconds here. A later sleep than this gap is fine: the Mac may have gone back to sleep.
      if (slept === undefined || slept < from - 10_000) return;
      const joins = this.current && from - this.current.to <= PAUSE.joinMs;
      if (!joins && !jobs) return;
      const before = this.current;
      this.current = joins ? { from: before!.from, to: now } : { from, to: now };
      if (this.current.to - this.current.from < PAUSE.leastMs) return;
      const kept = this.all().filter((p) => p.from !== this.current!.from);
      this.store.save([...kept, this.current].slice(-PAUSE.most));
    }).catch(() => console.error("LM couldn't note that this Mac was asleep."));
  }
  /** The pauses of the last day, the newest last. */
  recent(now: number) { return this.all().filter((p) => now - p.to < PAUSE.keepMs); }
  /** Until what the last look found is noted. */
  settled() { return this.checks; }
  private all(): Pause[] {
    const saved = this.store.load();
    return Array.isArray(saved) ? saved.filter((p): p is Pause => Number.isFinite(p?.from) && Number.isFinite(p?.to)) : [];
  }
}
