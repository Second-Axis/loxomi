// Task 648: jobs go on by themselves after a restart. The finer cases are in taskQueue.host.test.ts.
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endLeftovers, processes, type Engine } from "../src/protocol";
import { running } from "./endAll";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid: number) => { for (let i = 0; i < 200 && alive(pid); i++) await Bun.sleep(10); return !alive(pid); };

/** A host that starts a CLI called `claude`, which runs a command. The command starts something in a session of its own, as
 *  `lm agents start` does with a host. Gives their process IDs and the record that the host would have made. */
async function host(dir: string) {
  const cli = join(dir, "claude");
  writeFileSync(cli, `#!${process.execPath}
const nap = ["/bin/sleep", "60"], io = { stdio: ["ignore", "ignore", "ignore"] };
if (process.argv[2] === "command") { console.log([process.pid, Bun.spawn(nap, io).pid, Bun.spawn(nap, { ...io, detached: true }).pid].join(" ")); await Bun.sleep(60_000); }
const command = Bun.spawn([process.execPath, import.meta.path, "command"], { detached: true, stdin: "ignore", stdout: "pipe" });
console.log(process.pid + " " + new TextDecoder().decode((await command.stdout.getReader().read()).value));
await Bun.sleep(60_000);
`);
  chmodSync(cli, 0o755);
  const parent = Bun.spawn(["/bin/sh", "-c", `"${cli}" -p --model x & wait`], { stdout: "pipe" });
  const [pid, command, child, apart] = new TextDecoder().decode((await parent.stdout.getReader().read()).value).trim().split(" ").map(Number) as [number, number, number, number];
  const engine: Engine = { pid, started: Date.now(), born: processes(pid).get(pid)!.born, host: parent.pid, agent: "backend-lead" };
  return { pid, all: [pid, command, child, apart], own: [pid, command, child], apart, engine,
    async kill() { parent.kill("SIGKILL"); await parent.exited; } };
}
/** Runs with a few such hosts and leaves nothing behind. */
async function hosts(count: number, run: (...h: Awaited<ReturnType<typeof host>>[]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "lm-left-")), all: Awaited<ReturnType<typeof host>>[] = [];
  try {
    for (let i = 0; i < count; i++) all.push(await host(dir));
    await run(...all);
  } finally {
    for (const h of all) { await h.kill(); for (const pid of h.all) if (alive(pid)) process.kill(pid, "SIGKILL"); }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a CLI that a killed host left running is ended with its command, but not what the command put in a session of its own", () => hosts(1, async (h) => {
  await h.kill();
  expect(h.all.every(alive)).toBe(true);
  expect(endLeftovers([h.engine])).toEqual({ ended: [h.engine], kept: [] });
  for (const pid of h.own) expect(await gone(pid)).toBe(true);
  expect(alive(h.apart)).toBe(true);
  // A second look finds nothing to do.
  expect(endLeftovers([h.engine])).toEqual({ ended: [], kept: [] });
}));

test("a number that another program has now, a CLI of another host and one started by hand are never ended", () => hosts(3, async (reused, other, byHand) => {
  await reused.kill();
  await byHand.kill(); // Its parent is gone too, and it has the same name and arguments. Only the record is missing.
  // The record is of a process with the same number that started one second earlier.
  const old = { ...reused.engine, born: reused.engine.born! - (process.platform === "linux" ? 2000 : 1000) };
  expect(endLeftovers([old, { ...old, pid: 99_999_999 }])).toEqual({ ended: [], kept: [] });
  // No start time on record, and the program with the number started at another time.
  expect(endLeftovers([{ ...reused.engine, born: null, started: Date.now() - 60_000 }])).toEqual({ ended: [], kept: [] });
  // The other host's own record, as in a copy of its data: it fits exactly, but that host is at work.
  const { ended, kept } = endLeftovers([other.engine]);
  expect([ended, kept.map((e) => [e.pid, e.why])]).toEqual([[], [[other.pid, "the LM host that started it is still running"]]]);
  expect([...reused.all, ...other.all, ...byHand.all].filter((pid) => !alive(pid))).toEqual([]);
}));

test("a process whose identity can't be read is left alone and named", () => hosts(1, async (h) => {
  await h.kill();
  const why = "LM can't confirm that it is still the process which that host started", none = () => new Map();
  // ps gives no list now, gave no start time when the CLI started, or an older host kept less.
  for (const [record, list] of [[h.engine, none], [{ ...h.engine, born: null }, undefined], [{ ...h.engine, host: null }, undefined]] as const)
    expect(endLeftovers([record], list)).toEqual({ ended: [], kept: [{ ...record, why }] });
  expect(h.all.every(alive)).toBe(true);
  // Without a list, one that is gone is still known to be gone.
  expect(endLeftovers([{ ...h.engine, pid: 99_999_999 }], none)).toEqual({ ended: [], kept: [] });
}));

test("a start time that got lost on the way from ps is asked for again", () => {
  const born = processes(process.pid).get(process.pid)!.born, real = Bun.spawnSync;
  for (const [lost, expected] of [[1, born], [Infinity, undefined]] as const) {
    let asked = 0;
    const ps = spyOn(Bun, "spawnSync").mockImplementation(((...a: Parameters<typeof real>) => {
      const answer = real(...a);
      return asked++ < lost ? { ...answer, exitCode: 0, stdout: Buffer.alloc(0) } : answer;
    }) as typeof real);
    try { expect(processes(process.pid).get(process.pid)?.born).toBe(expected!); } finally { ps.mockRestore(); }
    expect(asked).toBe(lost === 1 ? 2 : 6);
  }
});

// Both scripts start real hosts with a stub CLI. restart-run.ts: two busy workers, one of them with two tasks and a command
// that runs, a task held on purpose, two messages of the owner and a scheduled check. messages-run.ts: five busy agents
// that have not read one, two or three messages yet, one with an image, one withdrawn and one of a teammate.
/** Only a real hang reaches it: on a busy Mac these runs take many times longer (task 1239). */
const HANGS_MS = 400_000;
const JOBS = "restart-run.ts", MESSAGES = "messages-run.ts";
for (const [script, name, args] of [
  [JOBS, "lm agents stop and start", ["--stop=agents"]],
  [JOBS, "a kill that leaves the CLIs running", ["--stop=SIGKILL"]],
  [JOBS, "a kill, and two CLIs whose start time can't be read", ["--unknown"]],
  [JOBS, "a host that goes down again and again", ["--stop=SIGTERM", "--times=4"]],
  [MESSAGES, "lm agents stop and start, and hosts that take 11 seconds to start", ["--stop=agents", "--slow-start"]],
  [MESSAGES, "a kill", ["--stop=SIGKILL"]],
  [MESSAGES, "a kill, and CLIs that still read what they were given", ["--late"]],
] as const)
  test.concurrent("real hosts, " + name + (script === JOBS ? ": every job goes on once" : ": every waiting message is read once"), async () => {
    const run = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, script), ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(code, out + err).toBe(0);
    expect(out).toContain("all passed");
  }, HANGS_MS);

test.concurrent("real hosts, a run that is killed half-way: it leaves no process and no folder behind", async () => {
  const run = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "restart-run.ts"), "--stop=SIGKILL"], { stdout: "pipe", stderr: "ignore" });
  const home = new TextDecoder().decode((await run.stdout.getReader().read()).value).split("\n")[0]!;
  // Two hosts, some of their CLIs, a command and the `claude` started by hand.
  let had: number[] = [];
  while (had.length < 5 && run.exitCode === null) {
    await Bun.sleep(50);
    try { had = running(home); } catch { /* ps did not answer in time. */ }
  }
  expect(had.length).toBeGreaterThan(4);
  const born = new Map(had.map((pid) => [pid, processes(pid).get(pid)?.born]));
  run.kill("SIGKILL");
  while (existsSync(home)) await Bun.sleep(50);
  expect(had.filter((pid) => { const row = processes(pid).get(pid); return row && row.born === born.get(pid); })).toEqual([]);
}, HANGS_MS);
