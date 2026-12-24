// Task 504, requirement 8: `kill`, `pkill` and `killall` in an agent's shell reach only what the agent's own job started.
// Real zsh and bash, opened as Claude Code and Codex open them. All of it runs in a sandbox in which macOS refuses every
// signal to a process outside it, so a fault in the guard can't stop anything else on this computer. That is checked first.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attempt } from "@secondaxis/core";
import { childEnv } from "../src/accounts";
import { shells, startedBy, type Row } from "../src/shell-guard/guard";
import { shellGuard } from "../src/shellGuard";
import { SEALED } from "./sealed";

const mac = process.platform === "darwin", sentinel = Number(process.env.LM_GUARD_SENTINEL);

if (mac && !sentinel) {
  test("the guard, in a sandbox that no signal leaves", async () => {
    const watch = Bun.spawn(["/bin/sleep", "600"], { stdin: "ignore" });
    try {
      const run = Bun.spawn(["/usr/bin/sandbox-exec", "-p", SEALED, process.execPath, "test", import.meta.path], {
        env: { ...process.env, LM_GUARD_SENTINEL: String(watch.pid) }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
      if (await run.exited !== 0) throw new Error(out + err);
      expect(err).toMatch(/\b7 pass\b/);
      expect(watch.exitCode).toBeNull();
    } finally { watch.kill(); }
  }, 180_000);
}

if (mac && sentinel) {
  // Before anything else: this sandbox does refuse a signal to a process outside it.
  const probe = Bun.spawnSync(["/bin/kill", String(sentinel)], { stderr: "pipe" });
  if (probe.exitCode === 0 || !/not permitted/.test(probe.stderr.toString())) { console.error("The sandbox let a signal out. Nothing was run."); process.exit(9); }

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-guard-"))), home = join(dir, "home"), work = join(dir, "work");
  const ours = new Set<number>();
  let secs = 3_000_000 + process.pid % 900_000;
  beforeAll(() => { for (const d of [home, work]) mkdirSync(d); });
  afterAll(() => {
    for (const pid of ours) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const engine = (job: string) => ({ HOME: home, PATH: process.env.PATH!, ...shellGuard({ nativeTools: { job } } as unknown as Attempt, dir, {}) });
  const SHELLS = [["/bin/zsh", "-c"], ["/bin/zsh", "-lc"], ["/bin/bash", "-c"], ["/bin/bash", "-lc"]];
  /** One command of an agent, in a session of its own. */
  const run = async (job: string, command: string, shell = SHELLS[0]!) => {
    const p = Bun.spawn([...shell, command], { cwd: work, env: engine(job), detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out.trim(), err: err.trim() };
  };
  /** Starts something in the background of a command that then ends, and returns its number. */
  const background = async (job: string, command: string, shell = SHELLS[0]!) => {
    const { out, err } = await run(job, `${command} >/dev/null 2>&1 & echo $!`, shell);
    const pid = Number(out);
    if (!pid) throw new Error(out + err);
    ours.add(pid);
    return pid;
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid: number) => { for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(20); return !alive(pid); };
  const outside = () => {
    const seconds = String(secs++), p = Bun.spawn(["/bin/sleep", seconds], { env: {}, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    ours.add(p.pid);
    return { pid: p.pid, seconds };
  };
  const NOT_OURS = "because this agent's job did not start it.";
  const left = (name: string, n: number) => `${name}: ${n} other matching ${n === 1 ? "process was" : "processes were"} left alone, because this agent's job did not start ${n === 1 ? "it" : "them"}.`;

  test("each kind of shell: a process outside the job is refused in one sentence, one from an earlier command stops", async () => {
    await Promise.all(SHELLS.map(async (shell, i) => {
      const job = "kinds-" + i, other = outside(), mine = await background(job, "sleep " + secs++, shell);
      const refused = { code: 1, out: "", err: `kill: no signal was sent to ${other.pid} (sleep), ${NOT_OURS}` };
      expect(await run(job, `kill ${other.pid}`, shell)).toEqual(refused);
      expect(await run(job, `kill -9 ${other.pid} ${mine}`, shell)).toEqual(refused);
      expect([alive(other.pid), await gone(mine)]).toEqual([true, true]);
    }));
  }, 30_000);

  test("pkill and killall take only the job's own matches and count the others", async () => {
    // A match that ends with the seconds, so the shell that names the pattern is no match itself.
    const other = outside(), peer = await background("peer", "sleep " + other.seconds), pattern = `"sleep ${other.seconds}$"`;
    expect(await run("pk", "pkill -f " + pattern)).toEqual({ code: 1, out: "", err: left("pkill", 2) });
    // Claude Code sets PATH in each command to its own one, and has its own function around pkill.
    expect(await run("pk", `export PATH='${engine("pk").PATH}'; function pkill { command pkill "$@"; }; pkill -f ${pattern}`)).toEqual({ code: 1, out: "", err: left("pkill", 2) });
    const first = await background("pk", "sleep " + other.seconds), second = await background("pk", "sleep " + other.seconds);
    expect(await run("pk", "pkill -n -f " + pattern)).toEqual({ code: 0, out: "", err: left("pkill", 2) });
    expect([await gone(second), alive(first), alive(other.pid), alive(peer)]).toEqual([true, true, true, true]);
    expect(await run("pk", "pkill -9 -lf " + pattern)).toEqual({ code: 0, out: "kill -9 " + first, err: left("pkill", 2) });
    expect([await gone(first), alive(other.pid), alive(peer)]).toEqual([true, true, true]);

    const name = "lmg" + process.pid.toString(36), program = join(dir, name), loop = `${program} -e 'setInterval(() => {}, 1e6)'`;
    copyFileSync(process.execPath, program);
    const theirs = await background("peer", loop), mine = await background("pk", loop, SHELLS[3]);
    expect(await run("pk", "killall " + name)).toEqual({ code: 0, out: "", err: left("killall", 1) });
    expect([await gone(mine), alive(theirs)]).toEqual([true, true]);
    expect((await run("pk", "killall " + name)).code).toBe(1);
    expect((await run("peer", "killall -KILL " + name)).code).toBe(0);
    expect(await gone(theirs)).toBe(true);
  }, 60_000);

  test("a server in a session of its own, scripts, other programs, and what the shell's own kill still does", async () => {
    const other = outside();
    // Node starts it apart from the shell, and then ends.
    const server = Number((await run("s", `node -e 'const p = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { detached: true, stdio: "ignore" }); p.unref(); console.log(p.pid)'`)).out);
    ours.add(server);
    writeFileSync(join(work, "stop.sh"), `kill ${other.pid}; echo ${other.pid} | xargs kill; node -e 'require("child_process").spawnSync("pkill", ["-f", "sleep ${other.seconds}$"], { stdio: "inherit" })'\n`);
    for (const shell of ["bash", "zsh"]) {
      const { err } = await run("s", shell + " stop.sh");
      expect(err.split("\n")).toEqual([...Array(2).fill(`kill: no signal was sent to ${other.pid} (sleep), ${NOT_OURS}`), left("pkill", 1)]);
    }
    expect(alive(other.pid)).toBe(true);
    expect(await run("s", "kill " + server)).toEqual({ code: 0, out: "", err: "" });
    expect(await gone(server)).toBe(true);

    // Its shell and its group have ended, and macOS doesn't show what `sleep` was started with: only the session is left.
    const apart = Number((await run("s", `perl -e 'setpgrp; print $$; close STDOUT; close STDERR; exec "sleep", "${secs++}"' & sleep 0.3`)).out);
    ours.add(apart);
    expect(await run("s", "kill " + apart)).toEqual({ code: 0, out: "", err: "" });
    expect(await gone(apart)).toBe(true);
    const member = await background("s", "sleep " + secs++), group = Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(member)]).stdout.toString().trim();
    expect((await run("s", `kill -TERM -- -${other.pid}`)).err).toBe(`kill: no signal was sent to group ${other.pid}, ${NOT_OURS}`);
    expect((await run("s", "kill -- -" + group)).code).toBe(0);
    expect(await gone(member)).toBe(true);
    for (const shell of [SHELLS[0]!, SHELLS[2]!]) {
      expect((await run("s", `sleep ${secs++} & kill -0 $! && kill %1 && wait $!; echo $?`, shell)).out).toBe("143");
      expect((await run("s", `kill -0 ${other.pid} && kill -l 15`, shell)).out).toMatch(/^(SIG)?TERM$/);
      expect((await run("s", "kill 0; echo no", shell)).out).toBe("");
    }
  }, 60_000);

  test("the person's own zsh files are still read, and a login shell keeps the guard first in PATH", async () => {
    mkdirSync(join(home, "z"));
    writeFileSync(join(home, ".zshenv"), "export ZDOTDIR=$HOME/z FROM_ENV=1\n");
    writeFileSync(join(home, "z", ".zprofile"), 'export FROM_PROFILE=$ZDOTDIR PATH="/usr/bin:$LOXOMI_GUARD/bin:/x/usr/bin:/bin"\n');
    const { out } = await run("z", "echo $FROM_ENV $FROM_PROFILE; whence -w kill; whence -p pkill; zsh -c 'whence -w kill'", SHELLS[1]);
    rmSync(join(home, ".zshenv"));
    expect(out.split("\n")).toEqual([`1 ${home}/z`, "kill: function", expect.stringMatching(/\/shell-guard\/bin\/pkill$/), "kill: function"]);
  }, 20_000);

  test("a noted shell counts until its number belongs to a newer process", () => {
    const noted = join(dir, "noted");
    mkdirSync(noted);
    for (const pid of [process.pid, 2 ** 22]) { writeFileSync(join(noted, String(pid)), ""); utimesSync(join(noted, String(pid)), 1000, 1000); }
    const me = (started: number) => new Map([[process.pid, { pid: process.pid, parent: 1, group: process.pid, started, name: "bun", env: "" }]]);
    const session = (pid: number) => pid;
    expect([...shells(noted, me(999_000), session)]).toEqual([process.pid]);
    expect(readdirSync(noted)).toEqual([String(process.pid)]);
    expect([...shells(noted, me(2_000_000), session)]).toEqual([]);
    expect(readdirSync(noted)).toEqual([]);
    // The shell and its group have ended, and something still runs in its session.
    writeFileSync(join(noted, "77"), "");
    utimesSync(join(noted, "77"), 1000, 1000);
    expect([...shells(noted, me(999_000), () => 77)]).toEqual([77]);
  });
}

if (!mac || sentinel) {
  test("who started a process", () => {
    const row = (pid: number, parent: number, group: number, env = ""): [number, Row] => [pid, { pid, parent, group, started: 0, name: "x", env }];
    const table = new Map([
      row(10, 1, 10, " HOME=/h PATH=/bin"), row(11, 10, 10, " LOXOMI_JOB=aa"), row(20, 11, 20), row(21, 20, 20), row(30, 1, 30, " A=1 LOXOMI_SHELL=aa B=2"),
      row(31, 30, 31), row(40, 1, 40, " LOXOMI_SHELL=aab"), row(41, 1, 41, " LOXOMI_SHELL=aa/bb"), row(42, 1, 42, " LOXOMI_SHELL=bb"), row(50, 1, 50),
    ]);
    const own = startedBy(table, "aa", new Set([20, 77]), pid => pid === 50 ? 77 : pid);
    // Neither LM's host (10) nor the engine (11) is the job's: they started its shells, not the other way round.
    expect([...table.keys()].filter(own)).toEqual([20, 21, 30, 31, 41, 50]);
    expect([...table.keys()].filter(startedBy(table, "aa/bb", new Set(), pid => pid))).toEqual([41]);
  });

  test("a host that an agent's shell started doesn't hand on the guard, and marks its own agents' jobs as part of that job", () => {
    const before = process.env.PATH, root = mkdtempSync(join(tmpdir(), "lm-guard-"));
    try {
      process.env.PATH = "/x/packages/cli/src/shell-guard/bin:/usr/bin:/bin";
      expect(childEnv().PATH).toBe("/usr/bin:/bin");
      const turn = { nativeTools: { job: "one" } } as unknown as Attempt;
      const alone = shellGuard(turn, root, {}), nested = shellGuard(turn, root, { LOXOMI_SHELL: "aa" });
      if (mac) expect([alone.LOXOMI_JOB, nested.LOXOMI_JOB]).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/), "aa/" + alone.LOXOMI_JOB]);
      expect(shellGuard({ nativeTools: { job: "one", benchmark: true } } as unknown as Attempt, root, {})).toEqual({});
      expect(shellGuard({}, root, {})).toEqual({});
    } finally { process.env.PATH = before; rmSync(root, { recursive: true, force: true }); }
  });
}
