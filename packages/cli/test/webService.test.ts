// webService: the supervisor for the Factory UI that all projects share.
// Isolated fixtures only: a temp project and LM state dir, and a fake next
// (fixtures/fakeNext.ts) on a random loopback port, never 3410. Real lsof
// reads cwd and listeners. ps is unavailable in agent shells, so start time,
// group and command come from a registry of the fakes this file started.
// Agent shells cannot signal their own children, so the injected signaller
// delivers "signals" over the fake's /__signal and records every call. Every
// fake ends through stdin EOF and is asserted gone after each test.

import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  listProject,
  checkApp, commandMatches, parseLsofListeners, parsePs, parseWebAction, systemInspector, webCommand, webEnv,
} from "../src/webService";
import { workspaceId } from "../src/agentStore";
import { help } from "../src/dashboard";
import { Lab, cleanupAfterEach, end, freePort, gone, makeApp, test, until } from "./fixtures/webLab";

cleanupAfterEach();

test("happy path: start, ready, status, idempotent start, stop, stopped with the record cleared", async () => {
  const lab = new Lab();
  const web = lab.service();
  expect(await web.status()).toMatchObject({ ok: true, state: "stopped", changed: false });

  const started = await web.start();
  expect(started).toMatchObject({
    ok: true, action: "start", state: "managed-running", changed: true,
    readiness: { http: 200, projects: 200, factories: 200 },
  });
  expect(started.code).toBeUndefined();
  const pid = started.pid!;
  expect(started.pgid).toBe(pid);
  // The fixed command, cwd and detached group; the only input was the action.
  expect(lab.spawns).toHaveLength(1);
  expect(lab.spawns[0]).toMatchObject({
    argv: [join(lab.app, "node_modules", ".bin", "next"), "dev", "--hostname", "127.0.0.1", "--port", String(lab.port)],
    cwd: lab.app, detached: true,
  });
  // A 0600 record and a 0600 log, both in the LM state dir, outside the project.
  const record = lab.record()!;
  expect(record).toMatchObject({ version: 1, pid, pgid: pid, cwd: lab.app, port: lab.port, state: "running", processStartTime: "start-" + pid });
  expect(statSync(web.recordPath).mode & 0o777).toBe(0o600);
  expect(statSync(web.logPath).mode & 0o777).toBe(0o600);
  expect(web.logPath.startsWith(lab.state)).toBe(true);

  expect(await web.status()).toMatchObject({ ok: true, state: "managed-running", pid, readiness: { http: 200, factories: 200 } });
  expect(await web.start()).toMatchObject({ ok: true, state: "managed-running", changed: false, pid });
  expect(lab.spawns).toHaveLength(1);

  const stopped = await web.stop();
  expect(stopped).toMatchObject({ ok: true, state: "stopped", changed: true });
  expect(lab.signals).toEqual([{ pgid: pid, signal: "SIGINT" }]);
  expect(lab.record()).toBeUndefined();
  expect(await until(() => gone(pid))).toBe(true);
  expect(systemInspector.listeners(lab.port)).toEqual([]);

  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped", changed: false });
  expect(lab.signals).toHaveLength(1);
});

test("restart stops the verified group, then starts a new one", async () => {
  const lab = new Lab();
  const web = lab.service();
  const first = await web.start();
  expect(first.state).toBe("managed-running");
  const restarted = await web.restart();
  expect(restarted).toMatchObject({ ok: true, action: "restart", state: "managed-running", changed: true });
  expect(restarted.pid).not.toBe(first.pid);
  expect(gone(first.pid!)).toBe(true);
  expect(lab.signals).toEqual([{ pgid: first.pid!, signal: "SIGINT" }]);
  expect(lab.record()?.pid).toBe(restarted.pid!);
  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped" });
  expect(lab.signals.map((s) => s.pgid)).toEqual([first.pid!, restarted.pid!]);
});

test("stop escalates SIGINT to SIGTERM only for the verified group", async () => {
  const lab = new Lab();
  lab.mode = "ignore-int";
  const web = lab.service({ stopInt: 400 });
  const started = await web.start();
  expect(started.state).toBe("managed-running");
  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped" });
  expect(lab.signals).toEqual([{ pgid: started.pid!, signal: "SIGINT" }, { pgid: started.pid!, signal: "SIGTERM" }]);
  expect(lab.record()).toBeUndefined();
});

test("stale pid: a reused pid with a different start time is cleared and never signalled", async () => {
  const lab = new Lab();
  const other = lab.launch(lab.home, { port: freePort() });
  expect(await until(async () => (await lab.page(other.port)) === 200)).toBe(true);
  // The record names that live pid, but its OS start time differs.
  lab.writeRecord({ pid: other.pid, processStartTime: "an-earlier-process" });
  const web = lab.service();
  const status = await web.status();
  expect(status).toMatchObject({ ok: true, state: "stale-record", changed: true });
  expect(status.detail).toContain("start time differs");
  expect(lab.record()).toBeUndefined();

  // Start again over a stale record: cleared, then a fresh managed start.
  lab.writeRecord({ pid: other.pid, processStartTime: "an-earlier-process" });
  const started = await web.start();
  expect(started).toMatchObject({ ok: true, state: "managed-running" });
  expect(started.pid).not.toBe(other.pid);
  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped" });
  expect(lab.signals.map((s) => s.pgid)).toEqual([started.pid!]);
  expect(gone(other.pid)).toBe(false);
  expect(await lab.page(other.port)).toBe(200);
});

test("wrong repo: a listener in another checkout's app is foreign and refused", async () => {
  const lab = new Lab();
  const otherApp = makeApp(join(lab.home, "other-checkout"));
  const fake = lab.launch(otherApp);
  expect(await until(async () => (await lab.page()) === 200)).toBe(true);
  const web = lab.service();
  const status = await web.status();
  expect(status).toMatchObject({ state: "foreign-listener", code: "port_in_use", listener: { pid: fake.pid } });
  expect(status.listener?.cwd).toBeUndefined();
  expect(await web.start()).toMatchObject({ ok: false, state: "foreign-listener", code: "port_in_use", changed: false });
  expect(await web.stop()).toMatchObject({ ok: false, state: "foreign-listener", code: "port_in_use" });
  expect(await web.restart()).toMatchObject({ ok: false, state: "foreign-listener" });
  expect(lab.spawns).toHaveLength(0);
  expect(lab.signals).toEqual([]);
  expect(await lab.page()).toBe(200);
});

test("foreign listener on the port: refused and untouched", async () => {
  const lab = new Lab();
  const elsewhere = join(lab.home, "elsewhere");
  mkdirSync(elsewhere);
  const fake = lab.launch(elsewhere);
  expect(await until(async () => (await lab.page()) === 200)).toBe(true);
  const web = lab.service();
  expect(await web.start()).toMatchObject({ ok: false, state: "foreign-listener", code: "port_in_use" });
  expect(await web.stop()).toMatchObject({ ok: false, state: "foreign-listener" });
  expect(lab.spawns).toHaveLength(0);
  expect(lab.signals).toEqual([]);
  expect(gone(fake.pid)).toBe(false);
  expect(await lab.page()).toBe(200);
});

test("unmanaged same-project listener: start, stop and restart refuse; never adopted or signalled", async () => {
  const lab = new Lab();
  const fake = lab.launch(lab.app);
  expect(await until(async () => (await lab.page()) === 200)).toBe(true);
  const web = lab.service();
  const status = await web.status();
  expect(status).toMatchObject({
    ok: true, state: "unmanaged-running", listener: { pid: fake.pid, cwd: lab.app },
    readiness: { http: 200, projects: 200, factories: 200 },
  });
  for (const result of [await web.start(), await web.stop(), await web.restart()]) {
    expect(result).toMatchObject({ ok: false, state: "unmanaged-running", code: "unmanaged_running", changed: false });
    expect(result.detail).toContain("Ctrl-C");
  }
  expect(lab.record()).toBeUndefined();
  expect(lab.spawns).toHaveLength(0);
  expect(lab.signals).toEqual([]);
  expect(await lab.page()).toBe(200);
});

test("bridge failure: HTTP 200 with bridge 503 is degraded, not success", async () => {
  const lab = new Lab();
  lab.mode = "bridge503";
  const web = lab.service({ bridgeGrace: 300 });
  const started = await web.start();
  expect(started).toMatchObject({
    ok: false, state: "degraded", code: "bridge_unavailable",
    readiness: { http: 200, projects: 200, factories: 503, bridgeCode: "bridge_503" },
  });
  expect(started.readiness?.bridgeError).toContain("No private lm registration");
  expect(lab.record()?.state).toBe("running");
  expect(await web.status()).toMatchObject({ ok: false, state: "degraded", code: "bridge_unavailable" });
  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped" });
});

test("readiness timeout: the started process is stopped and the redacted log tail is returned", async () => {
  const lab = new Lab();
  lab.mode = "never-ready";
  const web = lab.service({ ready: 1_200 });
  const result = await web.start();
  expect(result).toMatchObject({ ok: false, state: "stopped", code: "not_ready", changed: true, readiness: { http: 503 } });
  const pid = lab.spawns.length ? [...lab.fakes.keys()][0]! : -1;
  expect(lab.signals).toEqual([{ pgid: pid, signal: "SIGINT" }]);
  expect(await until(() => gone(pid))).toBe(true);
  expect(lab.record()).toBeUndefined();
  expect(result.logTail).toContain("fake next dev ready");
  expect(result.logTail).toContain("[hidden]");
  expect(result.logTail).not.toContain("fixture-token-0123456789abcdef");
});

test("concurrent lifecycle operations: the second caller gets busy, across instances too", async () => {
  const lab = new Lab();
  lab.mode = "never-ready";
  const web = lab.service({ ready: 1_500 });
  const first = web.start();
  expect(await until(() => lab.spawns.length === 1)).toBe(true);
  expect(await web.stop()).toMatchObject({ ok: false, code: "busy" });
  expect(await lab.service().start()).toMatchObject({ ok: false, code: "busy" });
  expect(await web.status()).toMatchObject({ ok: true, inProgress: true });
  expect(await first).toMatchObject({ code: "not_ready" });
  expect(lab.spawns).toHaveLength(1);
  expect(existsSync(web.lockPath)).toBe(false);
});

test("LM restart reconcile: a verified record stays managed; a dead pid is marked stale", async () => {
  const lab = new Lab();
  const started = await lab.service().start();
  expect(started.state).toBe("managed-running");
  const afterRestart = lab.service();
  expect(afterRestart.reconcile()).toMatchObject({ state: "managed" });
  expect(await afterRestart.status()).toMatchObject({ state: "managed-running", pid: started.pid });
  expect(await afterRestart.stop()).toMatchObject({ ok: true, state: "stopped" });

  const dead = lab.launch(lab.home, { port: freePort() });
  await end(dead);
  expect(gone(dead.pid)).toBe(true);
  lab.writeRecord({ pid: dead.pid });
  const next = lab.service();
  expect(next.reconcile()).toMatchObject({ state: "stale" });
  expect(lab.record()?.state).toBe("stale");
  expect(await next.status()).toMatchObject({ state: "stale-record", changed: true });
  expect(lab.record()).toBeUndefined();
  expect(lab.signals.map((s) => s.pgid)).toEqual([started.pid!]);
});

test("env allowlist: the service gets no token-like variables (names only)", async () => {
  const planted = {
    LOXOMI_HOST_TOKEN: "x", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", GITHUB_TOKEN: "x",
    AWS_SECRET_ACCESS_KEY: "x", SAH_OWNER_TOKEN: "x", NODE_ENV: "production", FACTORY_PROJECTS: "{}",
  };
  const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
  Object.assign(process.env, planted);
  const allowed = ["HOME", "PATH", "USER", "LANG", "TMPDIR", "TERM", "SHELL", "LOGNAME", "NEXT_TELEMETRY_DISABLED", "LM_PROJECTS_FILE",
    "FACTORY_PORT"]; // this page isn't on 3410
  const tokenLike = /token|key|secret|pass|auth|cred|aws|anthropic|openai|github|loxomi|sah|factory_projects/i;
  try {
    expect(process.env.ANTHROPIC_API_KEY).toBe("x");
    const lab = new Lab();
    const web = lab.service();
    expect((await web.start()).state).toBe("managed-running");
    // Exactly the env the supervisor hands to the spawn.
    const env = lab.spawns[0]!.env;
    const names = Object.keys(env);
    expect(names.filter((n) => !allowed.includes(n))).toEqual([]);
    expect(names.filter((n) => tokenLike.test(n))).toEqual([]);
    expect(names).not.toContain("NODE_ENV");
    expect(env.NEXT_TELEMETRY_DISABLED).toBe("1");
    // What an OS child given that env actually receives: names only, values never printed.
    const probe = Bun.spawn(["/usr/bin/env"], { env, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const childNames = (await new Response(probe.stdout).text()).split("\n").filter(Boolean).map((l) => l.slice(0, l.indexOf("=")));
    await probe.exited;
    expect(childNames.sort()).toEqual([...names].sort());
    expect(childNames.filter((n) => tokenLike.test(n) || n === "NODE_ENV")).toEqual([]);
    expect(await web.stop()).toMatchObject({ state: "stopped" });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("no caller-controlled command: only {action} is accepted by the route, the tool and the parser", async () => {
  for (const extra of [{ command: "rm -rf ~" }, { args: ["--port", "1"] }, { cwd: "/" }, { port: 1 }, { env: { A: "1" } }, { project: "x" }])
    expect(parseWebAction({ action: "start", ...extra })).toBeUndefined();
  expect(parseWebAction({ action: "nuke" })).toBeUndefined();
  expect(parseWebAction("start")).toBeUndefined();
  expect(parseWebAction(["start"])).toBeUndefined();
  expect(parseWebAction({ action: "restart" })).toBe("restart");

  const lab = new Lab();
  const web = lab.service();
  const post = (body: unknown) => web.route(new Request("http://127.0.0.1/web", { method: "POST", body: JSON.stringify(body) }));
  const bad = await post({ action: "start", command: "/bin/sh -c id" });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ code: "invalid_request" });
  expect((await post({ action: "start", port: 1 })).status).toBe(400);
  expect((await web.route(new Request("http://127.0.0.1/web", { method: "DELETE" }))).status).toBe(405);
  const ok = await web.route(new Request("http://127.0.0.1/web"));
  expect(await ok.json()).toMatchObject({ ok: true, state: "stopped" });

  const tool = web.tool("session-a");
  expect(tool.spec.inputSchema).toEqual({
    type: "object", properties: { action: { type: "string", enum: ["status", "start", "stop", "restart"] } },
    required: ["action"], additionalProperties: false,
  });
  expect(tool.intentExempt).toBe(true);
  const ctx = { sessionId: "session-a" } as Parameters<typeof tool.run>[1];
  await expect(tool.run({ action: "start", command: "id" }, ctx)).rejects.toThrow("Expected exactly");
  expect(await tool.run({ action: "start" }, { ...ctx, sessionId: "session-b" })).toContain("denied");
  expect(lab.spawns).toHaveLength(0);
});

test("the launcher's app check: missing deps and a changed dev script fail typed, never install", async () => {
  const lab = new Lab();
  rmSync(join(lab.app, "node_modules", "next", "package.json"));
  expect(await lab.service().start()).toMatchObject({ ok: false, state: "stopped", code: "deps_missing" });
  writeFileSync(join(lab.app, "node_modules", "next", "package.json"), "{}");
  writeFileSync(join(lab.app, "package.json"), JSON.stringify({ name: "loxomi-factory-ui", scripts: { dev: "next dev --port 4000" } }));
  expect(checkApp(lab.app)).toMatchObject({ ok: false, code: "app_invalid" });
  expect(await lab.service().start()).toMatchObject({ ok: false, code: "app_invalid" });
  expect(lab.spawns).toHaveLength(0);
  expect(existsSync(join(lab.app, "node_modules", ".package-lock.json"))).toBe(false);
});

test("production inspector parsing: ps, lsof and the command fingerprint", () => {
  expect(parsePs("12617 Sun Dec 14 02:55:53 2026     node /x/apps/factory-ui/node_modules/.bin/next dev --hostname 127.0.0.1 --port 3410\n"))
    .toEqual({ pgid: 12617, startTime: "Sun Dec 14 02:55:53 2026", command: "node /x/apps/factory-ui/node_modules/.bin/next dev --hostname 127.0.0.1 --port 3410" });
  expect(parsePs("  77 Mon Dec  7 09:01:02 2026 /usr/bin/env node a b\n")?.startTime).toBe("Mon Dec 7 09:01:02 2026");
  expect(parsePs("")).toBeUndefined();
  expect(() => parsePs("garbage")).toThrow();
  expect(parseLsofListeners("p12703\nf13\nn127.0.0.1:3410\np9\nf4\nn[::1]:3410\n"))
    .toEqual([{ pid: 12703, address: "127.0.0.1:3410" }, { pid: 9, address: "[::1]:3410" }]);
  const expected = "/p/apps/factory-ui/node_modules/.bin/next dev --hostname 127.0.0.1 --port 3410";
  expect(commandMatches("node " + expected, expected)).toBe(true);
  expect(commandMatches("/opt/homebrew/bin/node " + expected, expected)).toBe(true);
  expect(commandMatches("/usr/bin/env node " + expected, expected)).toBe(true);
  expect(commandMatches("next-server (v16.5.1)", expected)).toBe(false);
  expect(commandMatches("python3 -m http.server " + expected, expected)).toBe(false);
  expect(commandMatches("node /other/apps/factory-ui/node_modules/.bin/next dev --hostname 127.0.0.1 --port 3410", expected)).toBe(false);
});

// ---- lm web: local only when no host is registered or it cannot be reached.

function fakeHost(answer: (n: number) => Promise<Response> | Response) {
  let n = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answer(n++) });
  return { server, base: "http://127.0.0.1:" + server.port, requests: () => n };
}
function cli(lab: Lab, directory: { base: string; token: string } | undefined, timeoutMs?: number) {
  const lines: string[] = [];
  let local = 0;
  const run = (args: string[]) => webCommand(args, lab.root, {
    directory: async () => directory,
    local: () => { local++; return lab.service(); },
    print: (line) => lines.push(line),
    ...(timeoutMs ? { timeoutMs: () => timeoutMs } : {}),
  });
  return { run, lines, locals: () => local };
}

test("once the host answers non-2xx, the CLI reports it with the status and exits 1, never running locally", async () => {
  const lab = new Lab();
  const host = fakeHost((n) => n === 0
    ? Response.json({ error: "Owner required" }, { status: 403 })
    : Response.json({ error: "boom", code: "internal" }, { status: 500 }));
  try {
    const c = cli(lab, { base: host.base, token: "test-only" });
    expect(await c.run(["start"])).toBe(1);
    expect(c.lines[0]).toContain("answered 403: Owner required");
    expect(await c.run(["restart", "--json"])).toBe(1);
    expect(JSON.parse(c.lines[1]!)).toEqual({ ok: false, action: "restart", error: "The LM host answered 500: boom", httpStatus: 500, code: "internal" });
    expect(host.requests()).toBe(2);
    expect(c.locals()).toBe(0);
    expect(lab.spawns).toHaveLength(0);
  } finally {
    host.server.stop(true);
  }
});

test("a host that does not answer in time is reported, never followed by a local run", async () => {
  const lab = new Lab();
  const host = fakeHost(async () => {
    await Bun.sleep(1_500);
    return Response.json({ ok: true, action: "start", state: "managed-running", detail: "", changed: true });
  });
  try {
    const c = cli(lab, { base: host.base, token: "test-only" }, 200);
    expect(await c.run(["start"])).toBe(1);
    expect(c.lines[0]).toContain("did not answer in time; check lm web status");
    expect(c.locals()).toBe(0);
    expect(lab.spawns).toHaveLength(0);
  } finally {
    host.server.stop(true);
  }
});

test("a 2xx host result is printed as is; a malformed one fails without a local run", async () => {
  const lab = new Lab();
  const host = fakeHost((n) => n === 0
    ? Response.json({ ok: true, action: "status", state: "stopped", detail: "Nothing listens.", changed: false })
    : new Response("<html>not a result</html>"));
  try {
    const c = cli(lab, { base: host.base, token: "test-only" });
    expect(await c.run(["status", "--json"])).toBe(0);
    expect(JSON.parse(c.lines[0]!)).toMatchObject({ ok: true, state: "stopped" });
    expect(await c.run(["status"])).toBe(1);
    expect(c.lines[1]).toContain("without a Factory UI result");
    expect(c.locals()).toBe(0);
  } finally {
    host.server.stop(true);
  }
});

test("no registered host, or a refused connection, acts locally under the same supervisor and lock", async () => {
  const lab = new Lab();
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const refused = "http://127.0.0.1:" + closed.port;
  closed.stop(true);
  const viaRefused = cli(lab, { base: refused, token: "test-only" });
  expect(await viaRefused.run(["status", "--json"])).toBe(0);
  expect(JSON.parse(viaRefused.lines[0]!)).toMatchObject({ ok: true, action: "status", state: "stopped" });
  expect(viaRefused.locals()).toBe(1);
  const unregistered = cli(lab, undefined);
  expect(await unregistered.run(["start"])).toBe(0);
  expect(unregistered.lines[0]).toContain("managed-running");
  expect(unregistered.locals()).toBe(1);
  const started = [...lab.fakes.values()];
  expect(started).toHaveLength(1);
  expect(await unregistered.run(["stop"])).toBe(0);
  expect(await until(() => started.every((f) => gone(f.pid)))).toBe(true);
  expect(lab.spawns).toHaveLength(1);
  await expect(unregistered.run(["nuke"])).rejects.toThrow("Usage: lm web");
});

test("a project without its own app uses LM's, and a second project joins the running app", async () => {
  const lab = new Lab();
  const at = (name: string) => {
    const root = join(lab.home, name);
    mkdirSync(root, { recursive: true });
    return { root, web: lab.service({}, { root, install: lab.root }) };
  };
  const register = (root: string) => {
    mkdirSync(join(lab.state, "servers"), { recursive: true });
    writeFileSync(join(lab.state, "servers", workspaceId(root) + ".json"), "{}");
  };
  const list = () => JSON.parse(readFileSync(at("alpha").web.projectsPath, "utf8"));
  const alpha = at("alpha"), beta = at("beta"), twin = at("nested/alpha"), closed = at("closed");
  lab.mode = "listed";
  for (const project of [alpha, beta, twin]) register(project.root);

  // The host is never asked: one started by an older LM would look inside the project.
  let asked = 0;
  const lines: string[] = [];
  const cli = (project: typeof alpha, action: string) => webCommand([action], project.root, {
    directory: async () => { asked++; return undefined; }, local: () => project.web, print: (line) => lines.push(line),
  });
  expect(await cli(alpha, "start")).toBe(0);
  expect(lines[0]).toContain("managed-running");
  expect(asked).toBe(0);
  expect(lab.spawns).toHaveLength(1);
  expect(lab.spawns[0]).toMatchObject({ cwd: lab.app, env: { LM_PROJECTS_FILE: alpha.web.projectsPath } });
  expect(list()).toEqual({ alpha: alpha.root });
  expect(statSync(alpha.web.projectsPath).mode & 0o777).toBe(0o600);

  // Nothing restarts. The project you started from comes first, and equal folder names stay apart.
  expect(await beta.web.start()).toMatchObject({ ok: true, state: "managed-running", changed: false });
  expect(await twin.web.start()).toMatchObject({ ok: true, state: "managed-running", changed: false });
  expect(lab.spawns).toHaveLength(1);
  expect(Object.entries(list())).toEqual([["alpha", twin.root], ["beta", beta.root], [alpha.root, alpha.root]]);

  // A project whose host is gone leaves the list at the next start.
  rmSync(join(lab.state, "servers", workspaceId(beta.root) + ".json"));
  await closed.web.start();
  expect(Object.values(list())).toEqual([closed.root, twin.root, alpha.root]);

  // Starting agents adds a project after the others, so what the app opens on stays the same. Again changes nothing.
  register(beta.root);
  for (let i = 0; i < 2; i++) {
    listProject(beta.root, false, lab.state);
    expect(Object.values(list())).toEqual([twin.root, alpha.root, beta.root]);
  }
  // A deleted folder leaves too, although its host registration is still there.
  rmSync(twin.root, { recursive: true });
  listProject(beta.root, false, lab.state);
  expect(list()).toEqual({ alpha: alpha.root, beta: beta.root });

  // Any of them can stop it.
  expect(await beta.web.stop()).toMatchObject({ ok: true, state: "stopped", changed: true });
  expect(await alpha.web.status()).toMatchObject({ state: "stopped" });
});

test("a project list that can't be read stops start and restart with the file's name, and the running page stays up", async () => {
  const lab = new Lab(), web = lab.service(), lines: string[] = [];
  const cli = (action: string, ...flags: string[]) => webCommand([action, ...flags], lab.root,
    { directory: async () => undefined, local: () => web, print: (line) => lines.push(line) });
  mkdirSync(join(lab.state, "web"), { recursive: true });
  writeFileSync(web.projectsPath, "{\"one\":");
  expect(await cli("start", "--json")).toBe(1);
  expect(JSON.parse(lines.pop()!)).toMatchObject({ ok: false, action: "start", state: "stopped", code: "projects_unreadable", changed: false });
  expect(await cli("start")).toBe(1);
  expect(lines.pop()).toContain(web.projectsPath);
  expect(lab.spawns).toHaveLength(0);

  rmSync(web.projectsPath);
  const pid = (await web.start()).pid!;
  writeFileSync(web.projectsPath, "{\"one\":");
  for (const action of ["start", "restart"] as const) {
    const result = await web.run(action);
    expect(result).toMatchObject({ ok: false, action, state: "managed-running", code: "projects_unreadable", changed: false, pid });
    expect(result.detail).toContain(web.projectsPath);
  }
  expect(lab.signals).toEqual([]);
  expect(await lab.page()).toBe(200);
  expect(readFileSync(web.projectsPath, "utf8")).toBe("{\"one\":");
  // Status and stop don't need the list.
  expect(await web.status()).toMatchObject({ ok: true, state: "managed-running", pid });
  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped" });
});

test("lm web open signs one browser in, says nothing of the code unless asked to print it, and refuses an agent", async () => {
  const lab = new Lab(), service = lab.service(), lines: string[] = [], opened: string[] = [];
  const run = (args: string[], agent = false) => webCommand(args, lab.root, { directory: async () => undefined, local: () => service,
    print: (line) => lines.push(line), open: (url) => { opened.push(url); return true; }, agent: () => agent });
  const code = new RegExp("^http://127\\.0\\.0\\.1:" + service.port + "/#open=([A-Za-z0-9_-]{43})$");
  const files = () => { try { return readdirSync(service.keys.dir); } catch { return []; } };
  for (const args of [["open"], ["open", "--print"], ["open", "--json"], ["open", "--print", "--json"]]) {
    expect(await run(args, true)).toBe(1);
    expect(lines.pop()).toContain("Only you can open LM's page as the owner.");
  }
  expect([opened, files(), lab.spawns.length]).toEqual([[], [], 0]);
  // The page is started first.
  expect(await run(["open"])).toBe(0);
  expect(lab.spawns).toHaveLength(1);
  const first = code.exec(opened[0]!)![1]!;
  expect(lines.join("\n")).not.toContain(first);
  expect(service.keys.redeem(first, service.port)).toBeDefined();
  expect(await run(["open", "--json"])).toBe(0);
  expect(JSON.parse(lines.at(-1)!)).toEqual({ ok: true, action: "open" });
  expect(await run(["open", "--print"])).toBe(0);
  expect(lines.at(-1)!).toMatch(code);
  expect(await run(["open", "--print", "--json"])).toBe(0);
  expect(JSON.parse(lines.at(-1)!).url).toMatch(code);
  expect(opened).toHaveLength(2);
  expect(await run(["sign-out"])).toBe(0);
  expect(lines.at(-1)).toStartWith("Signed out 1 browser.");
  expect(files()).toEqual([]);
  await expect(run(["start", "--print"])).rejects.toThrow("Usage: lm web");
});

test("lm help lists lm web", () => {
  expect(help()).toContain("lm web open [--print] [--json]");
  expect(help()).toContain("lm web status|start|stop|restart|sign-out [--json]");
});

test("tests and cleanups that run out of time fail, and the run ends by itself", async () => {
  // This file again, with limits too short for any of these tests. --timeout is the limit that made Bun spin.
  const slow = "restart stops|stop escalates|stale pid|wrong repo|foreign listener|unmanaged same-project";
  const run = Bun.spawn([process.execPath, "test", "--timeout", "300", "-t", slow, import.meta.path], {
    env: { ...process.env, WEB_LAB_TEST_MS: "300", WEB_LAB_CLEANUP_MS: "1" },
    stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 45_000, killSignal: "SIGKILL",
  });
  const out = await new Response(run.stderr).text();
  expect({ exit: await run.exited, signal: run.signalCode }).toEqual({ exit: 1, signal: null });
  expect(out).toContain("The test did not finish in 300 ms");
  expect(out).toContain("Cleanup did not finish in 1 ms");
  expect(out).toMatch(/Ran 6 tests/);
});
