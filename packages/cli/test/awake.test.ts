// Task 1242: the Mac stays awake while agents work, if the owner wants that, and a sleep that paused jobs is noted once.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeepAwake, PAUSE, Pauses, type Pause } from "../src/awake";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const SEC = 1000, MIN = 60 * SEC;

/** A stand-in for caffeinate that only waits. */
function awake(adapter: () => boolean | undefined = () => true, argv = ["/bin/sleep", "60"]) {
  const dir = mkdtempSync(join(tmpdir(), "lm-awake-")), file = join(dir, "keep-awake.json");
  const make = () => { const k = new KeepAwake(file, async () => adapter(), argv); cleanup.push(() => k.close()); return k; };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { file, make };
}

test("it is off until the owner turns it on, and a broken file counts as off", () => {
  const { file, make } = awake(), k = make();
  k.look(true, 0);
  expect([k.view(), existsSync(file)]).toEqual([{ on: false, battery: false, holding: false }, false]);
  for (const bad of ["", "{", "null", "[]", '{"on":"yes","battery":1}']) {
    writeFileSync(file, bad);
    k.look(true, 0);
    expect(k.view()).toEqual({ on: false, battery: false, holding: false });
  }
});

test("on battery too: it holds while an agent works, over a short break, and lets go within a minute", () => {
  const { make } = awake(() => false), k = make();
  k.choose({ on: true, battery: true });
  k.look(false, 0);
  expect(k.view().holding).toBe(false);
  k.look(true, 5 * SEC);
  expect(k.view()).toEqual({ on: true, battery: true, holding: true });
  k.look(false, 10 * SEC);
  expect(k.view().holding).toBe(true);
  k.look(false, 30 * SEC);
  expect(k.view().holding).toBe(false);
  k.look(true, 35 * SEC);
  k.choose({ on: false });
  k.look(true, 40 * SEC);
  expect(k.view()).toEqual({ on: false, battery: true, holding: false });
});

test("on the adapter only: it follows the plug, and no answer from macOS counts as battery", async () => {
  let plugged: boolean | undefined = true;
  const { make } = awake(() => plugged), k = make();
  k.choose({ on: true });
  const at = async (now: number) => { k.look(true, now); await Bun.sleep(5); return k.view(); };
  expect((await at(0)).holding).toBe(true);
  for (const [i, power] of [false, undefined].entries()) {
    plugged = power;
    expect(await at((2 * i + 1) * MIN)).toEqual({ on: true, battery: false, holding: false, waits: "This Mac runs on battery now, so it may go to sleep." });
    plugged = true;
    expect((await at((2 * i + 2) * MIN)).holding).toBe(true);
  }
  // Nobody works: there is nothing to explain.
  plugged = false;
  await at(10 * MIN);
  k.look(false, 12 * MIN);
  expect(k.view()).toEqual({ on: true, battery: false, holding: false });
});

test("one choice for every host on the computer, and it stays after a restart", () => {
  const { file, make } = awake(), a = make(), b = make();
  a.choose({ on: true });
  b.choose({ battery: true });
  expect([a.choice, b.choice, make().choice]).toEqual(Array(3).fill({ on: true, battery: true }));
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ on: true, battery: true });
});

test("if the program that holds off sleep ends or can't start, the page says so and the next look tries again", async () => {
  const { make } = awake(() => true, ["/usr/bin/false"]), k = make();
  k.choose({ on: true, battery: true });
  k.look(true, 0);
  for (let i = 0; i < 200 && k.view().holding; i++) await Bun.sleep(5);
  expect(k.view().waits).toBe("macOS refused to keep this Mac awake.");
  k.look(true, 5 * SEC);
  expect(k.view().holding).toBe(true);
  const none = awake(() => true, ["/no/such/program"]).make();
  none.choose({ on: true, battery: true });
  none.look(true, 0);
  expect(none.view()).toEqual({ on: true, battery: true, holding: false, waits: "macOS refused to keep this Mac awake." });
});

/** A host that ticks every 5 seconds while the Mac is awake. */
function sleeper(open = true) {
  let saved: Pause[] = [], now = 1_000_000_000_000, slept = 0;
  const pauses = new Pauses({ load: () => structuredClone(saved), save: (p) => { saved = structuredClone(p); } }, async () => slept);
  const s = {
    open, get now() { return now; }, get saved() { return saved; }, pauses,
    async awake(ms: number) { for (const end = now + ms; now < end; now += 5 * SEC) { pauses.look(now, () => s.open); await pauses.settled(); } },
    /** real: whether macOS really slept, or the host was only held up. */
    async asleep(ms: number, real = true) { if (real) slept = now; now += ms; },
  };
  return s;
}

test("a sleep with short wake-ups in between is one pause, as on the owner's Mac on 24 December", async () => {
  const s = sleeper();
  await s.awake(MIN);
  const from = s.now - 5 * SEC;
  for (const [asleep, awake] of [[200, 9], [378, 10], [949, 2], [1046, 2], [712, 60]] as const) { await s.asleep(asleep * SEC); await s.awake(awake * SEC); }
  expect(s.saved).toHaveLength(1);
  expect(s.saved[0]!.from).toBe(from);
  expect(Math.round((s.saved[0]!.to - from) / MIN)).toBe(55);
  // A second one later on is a line of its own, and after a day a line goes away.
  await s.awake(10 * MIN);
  await s.asleep(20 * MIN);
  await s.awake(MIN);
  expect(s.pauses.recent(s.now)).toHaveLength(2);
  expect(s.pauses.recent(s.saved[0]!.to + PAUSE.keepMs)).toEqual([s.saved[1]!]);
});

test("no line for a short sleep, a sleep without open jobs, a held-up host or a changed clock", async () => {
  for (const run of [
    async (s: ReturnType<typeof sleeper>) => { await s.asleep(2 * MIN); },
    async (s: ReturnType<typeof sleeper>) => { s.open = false; await s.asleep(60 * MIN); },
    async (s: ReturnType<typeof sleeper>) => { await s.asleep(60 * MIN, false); },
    async (s: ReturnType<typeof sleeper>) => { await s.asleep(-60 * MIN, false); },
  ]) {
    const s = sleeper();
    await s.awake(MIN);
    await run(s);
    await s.awake(5 * MIN);
    expect(s.saved).toEqual([]);
  }
});

test.skipIf(process.platform !== "darwin")("real hosts of two projects: macOS lists them while their agents work, and no longer after the work or a crash", async () => {
  const run = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "awake-run.ts")], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  expect(code, out + err).toBe(0);
  expect(out).toContain("all passed");
}, 150_000);
