// Task 702: when one more agent may start, decided from injected measurements on a fake clock. Nothing here loads the machine.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineReader, Room, whyText, type Reading } from "../src/room";

const GB = 1024 ** 3;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });

/** The owner's Mac: 14 cores, 36 GB. */
function machine(o: { used?: number; cpu?: number; load?: number; cores?: number; total?: number } = {}) {
  return { clock: 1_800_000_000_000, used: 14, cpu: 20, load: 4, cores: 14, total: 36, reads: 0, broken: {} as Partial<Reading>, ...o };
}
type Machine = ReturnType<typeof machine>;
/** One host with `jobs` waiting. step() is what the host does every 2 seconds. */
function host(m: Machine, shared?: string, per = { memory: 0, load: 0 }) {
  const room = new Room({ now: () => m.clock, machine: "this Mac", ...(shared ? { shared } : {}), measure: async () => {
    m.reads++;
    return { cpu: m.cpu, cores: m.cores, load: m.load, memory: { used: m.used * GB, total: m.total * GB }, ...m.broken };
  } });
  cleanup.push(() => room.close());
  const running: string[] = [];
  let next = 0;
  const h = {
    room, running, max: 999, asks: 0,
    counts: () => ({ working: running.length, busy: running.length - h.asks, max: h.max }),
    /** Start jobs until one has to wait. */
    async fill(jobs = 1000) {
      for (let i = 0; i < jobs; i++) {
        const name = "a" + next;
        const before = m.reads;
        if (room.start(name, h.counts())) {
          await new Promise((r) => setTimeout(r, 0));
          // A new measurement arrived: the host tries again at once.
          if (m.reads === before || room.start(name, h.counts())) return;
        }
        next++;
        running.push(name);
        m.used += per.memory; m.load += per.load;
      }
    },
    async run(seconds: number, jobs = 1000) {
      for (let s = 0; s < seconds && running.length < jobs; s += 2) { await h.fill(jobs - running.length); m.clock += 2000; }
    },
    end(name = running[0]!) { running.splice(running.indexOf(name), 1); room.ended(name); },
    get text() { return room.why ? whyText(room.why, room.machine) : "none"; },
  };
  return h;
}

test("60 light jobs on the owner's Mac: they start step by step, more than 20 work within minutes, and all in the end", async () => {
  const m = machine(), h = host(m, undefined, { memory: 0.2, load: 0.2 });
  await h.fill();
  expect(h.running).toHaveLength(1);
  // Nothing more in the same step, and each step has its own measurement.
  const reads = m.reads;
  await h.fill();
  expect([h.running.length, m.reads]).toEqual([1, reads]);
  m.clock += 2000;
  await h.fill();
  expect([h.running.length, m.reads]).toEqual([2, reads + 1]);
  const after: number[] = [];
  for (let minute = 1; minute <= 20; minute++) { await h.run(60, 60); after.push(h.running.length); }
  console.log("Agents working after each minute:", after.join(" "));
  expect(after[4]!).toBeGreaterThan(20);
  expect(after.at(-1)).toBe(60);
  expect((m.used / m.total) * 100).toBeLessThan(95);
});

test("a machine with much more room fills in steps that grow, so thousands of agents take minutes", async () => {
  const m = machine({ cores: 4000, total: 40_000, used: 100, load: 10 }), h = host(m, undefined, { memory: 0.3, load: 0.2 });
  h.max = 5000;
  await h.run(120, 5000);
  expect(h.running).toHaveLength(5000);
  expect(h.text === "none" || h.room.why?.kind === "max").toBe(true);
});

test("little memory: jobs wait and say so, one still works, nothing starts and stops in turn, and work goes on when room is back", async () => {
  const m = machine({ used: 33.5 }), h = host(m);
  await h.run(60);
  expect(h.running).toHaveLength(1);
  expect(h.text).toBe("Waiting for room on this Mac: memory 93% used.");
  // Just under the limit is not room yet. The jobs don't start one by one around it.
  for (const used of [30.4, 30.8, 29.2, 30.7]) { m.used = used; await h.run(10); }
  expect(h.running).toHaveLength(1);
  expect(h.text).toBe("Waiting for room on this Mac: memory 85% used.");
  // The only one ends: the next starts, whatever the memory says.
  m.used = 35;
  h.end();
  await h.fill();
  expect(h.running).toHaveLength(1);
  m.used = 20;
  await h.run(20);
  expect(h.running.length).toBeGreaterThan(3);
});

test("memory that agents need later is kept free: a quiet start doesn't let in too many", async () => {
  const m = machine({ used: 26 }), h = host(m);
  await h.run(20);
  // 85% is 30.6 GB. The nine that started have not used their 0.5 GB yet.
  expect(h.running).toHaveLength(9);
  expect(h.text).toBe("Waiting for room on this Mac: memory 72% used, and 9 agents that just started will need more.");
  // They turned out light. Room for more comes back as that becomes clear, not all at once.
  await h.run(120);
  expect(h.running.length).toBeGreaterThan(9);
  expect(h.running.length).toBeLessThan(16);
});

test("a busy CPU makes jobs wait, and so does one that was overloaded minutes ago but looks free now", async () => {
  const m = machine({ cpu: 97 }), h = host(m);
  await h.run(20);
  expect([h.running.length, h.text]).toEqual([1, "Waiting for room on this Mac: CPU 97% used."]);
  m.cpu = 82;
  await h.run(20);
  expect([h.running.length, h.text]).toEqual([1, "Waiting for room on this Mac: CPU 82% used."]);
  // Measured on the owner's Mac on 2026-12-23: 25% busy now, but a 5-minute load of 48.
  Object.assign(m, { cpu: 25, load: 48 });
  await h.run(20);
  expect([h.running.length, h.text]).toEqual([1, "Waiting for room on this Mac: in the last minutes its 14 cores had 3.4 times the work they can do."]);
  m.load = 24;
  await h.run(20);
  expect(h.running).toHaveLength(1);
  m.load = 12;
  await h.run(20);
  expect(h.running.length).toBeGreaterThan(3);
});

test("a burst that is over holds nothing back once its agents are gone, but it does while they work", async () => {
  // Five seconds after a restart: the 5-minute load is still what 22 agents caused, the last minute is quiet.
  const after = machine({ load: 48 }), h = host(after);
  after.broken = { load1: 5 };
  await h.run(30);
  expect(h.running.length).toBeGreaterThan(3);
  // They count as the work they may bring, so not all 22 come back before the average has seen them.
  expect(h.running.length).toBeLessThan(12);
  // The same figures between two test runs of 22 agents that still work are no sign of room.
  const during = machine({ load: 48 }), busy = host(during);
  during.broken = { load1: 5 };
  for (let i = 0; i < 22; i++) { busy.running.push("b" + i); busy.room.began("b" + i); }
  during.clock += 20 * 60_000;
  await busy.run(30);
  expect(busy.running).toHaveLength(22);
  expect(busy.text).toBe("Waiting for room on this Mac: in the last minutes its 14 cores had 3.4 times the work they can do.");
});

test("the maximum holds whatever the machine has free, and an agent that waits for a person leaves its place", async () => {
  const m = machine(), h = host(m);
  h.max = 3;
  await h.run(60);
  expect([h.running.length, h.text]).toEqual([3, "Waiting: 3 of 3 agents are working."]);
  h.max = 2;
  await h.run(4);
  expect([h.running.length, h.text]).toEqual([3, "Waiting: 3 agents are working, and the maximum is 2."]);
  h.max = 999;
  m.used = 35;
  // All three wait for the owner. Work would stand still, so one other starts even without room.
  h.asks = 3;
  await h.run(10);
  expect(h.running).toHaveLength(4);
});

test("two hosts on one machine share its room instead of both filling it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-room-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const alone = machine({ used: 20 }), one = host(alone);
  await one.run(60);
  const m = machine({ used: 20 }), a = host(m, join(dir, "room.db")), b = host(m, join(dir, "room.db"));
  for (let s = 0; s < 60; s += 2) {
    const before = a.running.length + b.running.length;
    await Promise.all([a.fill(), b.fill()]);
    // One step for both together. Only the very first agent of each host may always start.
    expect(a.running.length + b.running.length - before).toBeLessThanOrEqual(Math.max(2, Math.floor(before / 4)));
    m.clock += 2000;
  }
  console.log("One host alone:", one.running.length, "two hosts together:", a.running.length + b.running.length, [a.running.length, b.running.length]);
  expect(a.running.length + b.running.length).toBeLessThanOrEqual(one.running.length + 1);
  expect(Math.min(a.running.length, b.running.length)).toBeGreaterThan(0);
  // A host that ends gives its part back.
  a.room.close();
  m.clock += 2000;
  const had = b.running.length;
  await b.run(10);
  expect(b.running.length).toBeGreaterThan(had);
});

test("a host that crashed keeps no room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-room-")), file = join(dir, "room.db");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const m = machine({ used: 26 }), h = host(m, file);
  const gone = Bun.spawnSync(["/usr/bin/true"]).pid, db = new Database(file);
  for (let i = 0; i < 20; i++) db.run("INSERT INTO agents VALUES ('dead',?,?,?,?,NULL)", ["x" + i, gone, m.clock, m.clock]);
  await h.run(20);
  expect(h.running).toHaveLength(9);
  expect(db.query("SELECT count(*) AS n FROM agents WHERE host='dead'").get()).toEqual({ n: 0 });
  db.close();
});

test("a failed measurement is no room: two agents at most, the page says it, and a short failure changes nothing", async () => {
  const m = machine(), h = host(m);
  m.broken = { memory: null };
  await h.run(30);
  const said = "LM can't measure this Mac's memory, so a job starts only while fewer than 2 agents work.";
  expect([h.running.length, h.text, h.room.problem]).toEqual([2, "Waiting: " + said, said]);
  m.broken = {};
  await h.run(10);
  expect(h.running.length).toBeGreaterThan(3);
  expect(h.room.problem).toBeUndefined();
  const had = h.running.length;
  m.broken = { cpu: null, load: Number.NaN };
  await h.run(10);
  expect(h.running.length).toBeGreaterThan(had);
  await h.run(60);
  const stopped = h.running.length;
  await h.run(60);
  expect(h.running).toHaveLength(stopped);
  expect(h.room.problem).toBe("LM can't measure this Mac's CPU, so a job starts only while fewer than 2 agents work.");
});

test("a measurement that throws or a shared file that can't be opened is no room either", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-room-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // A folder where the file should be.
  const h = host(machine(), dir);
  await h.run(30);
  expect(h.running).toHaveLength(2);
  expect(h.room.problem).toBe("LM can't see what other projects on this Mac started, so a job starts only while fewer than 2 agents work.");
  const room = new Room({ measure: () => { throw new Error("no"); }, machine: "this computer" });
  cleanup.push(() => room.close());
  expect(room.slots({ working: 1, busy: 1, max: 999 })).toBe(0);
  await Bun.sleep(1);
  expect(room.problem).toContain("LM can't measure this computer's memory and CPU");
});

test("people who may not see the machine's load get the reason without figures", () => {
  expect(whyText({ kind: "memory", percent: 93, fresh: 0 }, "this Mac", false)).toBe("Waiting for room on the project's computer.");
  expect(whyText({ kind: "unmeasured", what: "memory" }, "this Mac", false)).toBe("Waiting for room on the project's computer.");
  expect(whyText({ kind: "max", working: 12, max: 12 }, "this Mac", false)).toBe("Waiting: 12 of 12 agents are working.");
});

test("this machine can be read", async () => {
  const r = await machineReader()();
  expect(r.cores).toBeGreaterThan(0);
  expect(r.cpu).toBeGreaterThanOrEqual(0);
  expect(r.load).toBeGreaterThanOrEqual(0);
  expect(r.memory!.used).toBeLessThanOrEqual(r.memory!.total);
});
