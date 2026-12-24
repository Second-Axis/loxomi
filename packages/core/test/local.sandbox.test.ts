import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalWorkspace } from "../src/agent/workspace";
import { localSandbox } from "../src/agent/sandbox";

test.skipIf(process.platform !== "darwin")("macOS confines real interpreters, subprocesses and workspace effects", async () => {
  const base = mkdtempSync(join(tmpdir(), "shell-test-"));
  const root = join(base, 'project with "quotes"');
  const previous = process.env.LOXOMI_TEST_CREDENTIAL;
  try {
    process.env.LOXOMI_TEST_CREDENTIAL = "not-for-children";
    mkdirSync(root);
    mkdirSync(join(root, ".secondaxis"));
    for (const path of ["input", ".env", "private", "../outside"]) writeFileSync(join(root, path), "fixture");
    symlinkSync(join(base, "outside"), join(root, "link"));
    const sandbox = localSandbox("workspace-write", [{ path: "private", access: "read" }]);
    expect(sandbox).toBeDefined();
    const ws = new LocalWorkspace(root, "test", sandbox);
    const run = async (cmd: string, ok: boolean) => {
      const r = await ws.exec(cmd, { timeoutMs: 8000 });
      expect(r.code === 0, cmd + " " + r.stderr).toBe(ok);
      return r.stdout.trim();
    };
    expect(await run("python3 -c 'print(open(\"input\").read())'", true)).toBe("fixture");
    expect(await run("bun -e 'console.log(2+3)'", true)).toBe("5");
    await run('d=$(mktemp -d) && echo ok > "$d/test" && grep ok "$d/test"', true);
    await run("bash -c 'cat input > result'", true);
    await run('test -z "$LOXOMI_TEST_CREDENTIAL"', true);
    await run("test -w . && mkdir apps && echo test > apps/file", true);
    await run("touch .", false);
    await run("chmod 000 .", false);
    const temp = await run('touch "$TMPDIR/probe" && echo "$TMPDIR"', true);
    expect(temp).toBeTruthy();
    expect(existsSync(temp)).toBe(false);
    for (const command of [
      "cat ../outside", "cat link", "cat .env", "cat private", "echo x > ../escaped",
      "touch .secondaxis/policy.json", "bash -c 'echo x > link'",
      "python3 -c 'import socket;socket.socket().bind((\"127.0.0.1\", 0))'",
    ]) await run(command, false);
    expect(existsSync(join(base, "escaped"))).toBe(false);
    const ro = new LocalWorkspace(root, "test", localSandbox("read-only"));
    expect((await ro.exec("cat input")).code).toBe(0);
    expect((await ro.exec("test -w .")).code).not.toBe(0);
    expect((await ro.exec("touch forbidden")).code).not.toBe(0);
    const limited = new LocalWorkspace(root, "test", localSandbox("workspace-write", [{ path: ".", access: "write" }]));
    expect((await limited.exec("test -w .")).code).not.toBe(0);
    expect((await limited.exec("touch forbidden")).code).not.toBe(0);
    expect(existsSync(join(root, "forbidden"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.LOXOMI_TEST_CREDENTIAL;
    else process.env.LOXOMI_TEST_CREDENTIAL = previous;
    rmSync(base, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "darwin")("macOS allows local Git commits while protecting configuration and read-only sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-read-"));
  try {
    const git = Bun.spawnSync(["git", "init", "--quiet"], {
      cwd: root, env: { HOME: root, PATH: "/opt/homebrew/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(git.exitCode).toBe(0);
    writeFileSync(join(root, "test.txt"), "visible");
    const ws = new LocalWorkspace(root, "test", localSandbox("workspace-write"));
    const run = async (command: string) => {
      const result = await ws.exec(command);
      expect(result.code, command + " " + result.stderr).toBe(0);
      return result.stdout.trim();
    };
    expect(await run("git status --short")).toContain("test.txt");
    await run("git diff --stat");
    await run("git add -- test.txt");
    expect(await run("git diff --cached --name-only")).toBe("test.txt");
    await run("git -c user.name=Tester -c user.email=test@example.invalid commit -m initial");
    expect(await run("git log -1 --format=%s")).toBe("initial");
    expect(await run("git status --porcelain")).toBe("");
    await run("git branch local-test");
    for (const command of [
      "cat .git/config", "touch .git/config.lock", "touch .git/hooks/pre-commit",
      "touch .git/blocked", "touch .git/BLOCKED.lock", "touch .git/credentials",
    ]) expect((await ws.exec(command)).code, command).not.toBe(0);
    const ro = new LocalWorkspace(root, "test", localSandbox("read-only"));
    writeFileSync(join(root, "new.txt"), "change");
    expect((await ro.exec("git add -- new.txt")).code).not.toBe(0);
    expect(await run("git diff --cached --name-only")).toBe("");
    const limited = new LocalWorkspace(root, "test",
      localSandbox("workspace-write", [{ path: ".git", access: "write" }]));
    expect((await limited.exec("git add -- new.txt")).code).not.toBe(0);
    expect(await run("git diff --cached --name-only")).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Task 504: LM's own hosts and pages are closed to an agent's shell. The dev servers its job starts are not.
test.skipIf(process.platform !== "darwin")("macOS closes LM's ports to a shell, however the address is written, and leaves its own servers open", async () => {
  const root = mkdtempSync(join(tmpdir(), "ports-"));
  const answer = { hostname: "127.0.0.1", port: 0, fetch: () => new Response("reached") };
  const lm = Bun.serve(answer), other = Bun.serve(answer);
  // A port that nothing listens on yet: a host that starts after the shell did.
  const later = Bun.serve(answer), laterPort = later.port!;
  later.stop(true);
  let started: ReturnType<typeof Bun.serve> | undefined;
  try {
    const access = { owner: "user", restrictions: () => [], git: async () => undefined, worktreeState: async () => ({}), closedPorts: () => [lm.port!, laterPort, 0, -1, 1.5, 70000] } as unknown as Parameters<typeof localSandbox>[2];
    const ws = new LocalWorkspace(root, "test", localSandbox("workspace-write", [], access, "development"));
    const run = async (cmd: string) => { const r = await ws.exec(cmd, { timeoutMs: 15_000 }); return { code: r.code, out: (r.stdout + r.stderr).trim() }; };
    const get = (host: string, port: number) => `curl -s -m 3 http://${host}:${port}/`;
    expect(await run(get("127.0.0.1", other.port!))).toEqual({ code: 0, out: "reached" });
    for (const host of ["127.0.0.1", "localhost", "0.0.0.0", "127.1", "2130706433", "[::ffff:127.0.0.1]"])
      expect([host, (await run(get(host, lm.port!))).out]).toEqual([host, ""]);
    writeFileSync(join(root, "p.py"), `import socket\ntry:\n socket.create_connection(("127.0.0.1", ${lm.port}), 3); print("reached")\nexcept OSError as e: print(e.errno)\n`);
    writeFileSync(join(root, "p.mjs"), `fetch("http://127.0.0.1:${lm.port}/").then(async r => console.log(await r.text()), () => console.log("refused"));`);
    expect((await run("python3 p.py")).out).toBe("1"); // EPERM, not a refused connection
    expect((await run("node p.mjs")).out).toBe("refused");
    expect((await run("bun p.mjs")).out).toBe("refused");
    // The shell waits while the host comes up, then tries it.
    const waiting = run(`sleep 2; ${get("127.0.0.1", laterPort)}; ${get("127.0.0.1", other.port!)}`);
    started = Bun.serve({ ...answer, port: laterPort });
    expect((await waiting).out).toBe("reached");
    // Its own dev server, on a port of its choice.
    writeFileSync(join(root, "own.mjs"), `const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("mine") }); console.log(await (await fetch(s.url)).text()); s.stop(true);`);
    expect((await run("bun own.mjs")).out).toBe("mine");
  } finally {
    for (const server of [lm, other, started]) server?.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// Task 504, requirement 8. The process outside is one that this test started.
test.skipIf(process.platform !== "darwin")("a command stops what it started itself, and nothing outside its sandbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "signal-")), outside = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore" });
  try {
    const ws = new LocalWorkspace(root, "test", localSandbox("workspace-write"));
    const run = async (cmd: string) => { const r = await ws.exec(cmd, { timeoutMs: 15_000 }); return (r.stdout + r.stderr).trim(); };
    expect(await run("sleep 50 & kill $!; wait $! 2>/dev/null; echo $?")).toBe("143");
    // A grandchild, as when a script starts a server.
    expect(await run("bash -c 'sleep 50 >/dev/null 2>&1 & echo $!' > pid; kill $(cat pid) && echo stopped")).toBe("stopped");
    expect(await run(`python3 -c 'import os; os.kill(${outside.pid}, 15)' 2>&1 | tail -1`)).toContain("PermissionError");
    expect(await run(`kill ${outside.pid}`)).toContain("not permitted");
    expect(outside.exitCode).toBeNull();
  } finally { outside.kill(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
