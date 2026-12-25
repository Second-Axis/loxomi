// #1770 W-C: LM supervises the owner's remote connector. Fake child processes
// and timers for the lifecycle; one real spawn of the child entry for the env
// hand-off and the exit-on-LM-exit guarantee. No relay or Google is contacted.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunSpawn, COOLDOWN_MS, EXIT_REPLACED, EXIT_REPLACED_OLD_RELAY, RECONNECT_GRACE_MS, RemoteConnector, type ConnectorChild, type SpawnConnector } from "../src/remoteConnector";
import { hosted } from "../src/outside/ways";
import { applyChildEnv, CHILD_ENV_KEEP, connectorEnv, connectorStatusPath, disableConnector, enableConnector, parsePublicValues, readConnectorConfig, readConnectorStatus, setConnectorEnabled, startLocalRelay, stopLocalRelay, writeConnectorConfig, writeConnectorStatus, type PublicRemoteValues } from "../../remote/src/connectorConfig";

// Fixtures live in one OS temp dir per run, removed after the file's tests.
const scratchRoot = mkdtempSync(join(tmpdir(), "remote-connector-"));
afterAll(() => rmSync(scratchRoot, { recursive: true, force: true }));
const scratch = () => mkdtempSync(join(scratchRoot, "case-"));
const WS = "a".repeat(64);
const WS2 = "b".repeat(64);
const values: PublicRemoteValues = { relayUrl: "wss://relay.example.test/v1/connect", connectorId: "home", googleClientId: "123-abc.apps.googleusercontent.com", workspaceDomain: "example.test" };

function setup({ secret = true, enabled = true }: { secret?: boolean; enabled?: boolean } = {}) {
  const dir = scratch();
  if (secret) writeFileSync(join(dir, "connector.secret"), "s".repeat(40), { mode: 0o600 });
  if (enabled) enableConnector(WS, values, dir);
  return dir;
}

/** Fake children and a manual clock. */
function harness(dir: string, opts: { pid?: number; alive?: (pid: number) => boolean; born?: (pid: number) => number | null; spawn?: SpawnConnector; baseEnv?: NodeJS.ProcessEnv } = {}) {
  let clock = 1_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextId = 1;
  const spawned: { cmd: string[]; env: Record<string, string>; child: ConnectorChild & { signals: string[]; exit: (code: number) => void }; line: (l: string) => void }[] = [];
  const spawn: SpawnConnector = (cmd, env, onLine) => {
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => { exit = r; });
    const signals: string[] = [];
    const child = { pid: 5000 + spawned.length, exited, kill: (s?: NodeJS.Signals) => { signals.push(s ?? "SIGTERM"); }, signals, exit };
    spawned.push({ cmd, env, child, line: onLine });
    return child;
  };
  const logs: string[] = [];
  const sup = new RemoteConnector({
    dir, spawn: opts.spawn ?? spawn, entry: "/lm/remoteConnectorChild.ts", pid: opts.pid ?? 4242, alive: opts.alive ?? (() => false), born: opts.born ?? (() => null),
    now: () => clock, pollMs: 5000, log: (l) => logs.push(l),
    baseEnv: opts.baseEnv ?? { HOME: "/home/o", PATH: "/usr/bin", USER: "o", TMPDIR: "/t", ANTHROPIC_API_KEY: "[redacted]", LOXOMI_OWNER_TOKEN: "nope" },
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ at: clock + ms, fn, id }); return id; },
    clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
  });
  const advance = async (ms: number) => {
    const until = clock + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > until) break;
      timers.shift();
      clock = t.at;
      t.fn();
      await Bun.sleep(0);
    }
    clock = until;
    await Bun.sleep(0);
  };
  return { sup, spawned, logs, advance, lock: () => existsSync(join(dir, "connector.lock")) ? JSON.parse(readFileSync(join(dir, "connector.lock"), "utf8")) : null };
}

test("off by default: without connector.json nothing starts and no lock is taken", async () => {
  const dir = setup({ enabled: false });
  const h = harness(dir);
  h.sup.start();
  await h.advance(20_000);
  expect([h.spawned.length, h.sup.status().state, h.lock()]).toEqual([0, "off", null]);
});

test("enabled: one child with the connector settings and a minimal env (no provider keys or LM token), the lock names this LM, relay.open means connected", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  await h.advance(20_000);
  expect(h.spawned).toHaveLength(1);
  const [{ cmd, env, line }] = h.spawned as [typeof h.spawned[0]];
  expect(cmd).toEqual([process.execPath, "/lm/remoteConnectorChild.ts", dir]);
  expect(env).toEqual({ HOME: "/home/o", PATH: "/usr/bin", USER: "o", TMPDIR: "/t" });
  expect(h.lock()).toMatchObject({ pid: 4242 });
  expect(h.sup.status().state).toBe("starting");
  line(JSON.stringify({ ts: "x", event: "relay.open", connector: "home" }));
  expect(h.sup.status()).toMatchObject({ state: "connected", pid: 5000 });
});

test("one connector per machine: a second LM finds a live lock and doesn't start; a dead holder's lock is retaken", async () => {
  const dir = setup();
  const a = harness(dir, { pid: 4242 });
  a.sup.start();
  const b = harness(dir, { pid: 4343, alive: (pid) => pid === 4242 });
  b.sup.start();
  await b.advance(20_000);
  expect([a.spawned.length, b.spawned.length, b.sup.status().state]).toEqual([1, 0, "locked"]);
  // The first LM died without cleanup: its pid is no longer alive.
  const c = harness(dir, { pid: 4444, alive: () => false });
  c.sup.start();
  expect([c.spawned.length, c.lock()?.pid]).toEqual([1, 4444]);
});

test("disable stops the child within one poll and releases the lock; enable again starts a fresh one", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  disableConnector(dir);
  await h.advance(5000);
  expect([h.spawned[0]!.child.signals, h.sup.status().state, h.lock()]).toEqual([["SIGTERM"], "off", null]);
  enableConnector(WS, values, dir);
  await h.advance(5000);
  expect(h.spawned).toHaveLength(2);
});

test("a crash restarts with backoff 1 s, 2 s, 4 s; a run that lasted a minute resets it", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  h.spawned[0]!.child.exit(1);
  await h.advance(0);
  expect(h.sup.status().state).toBe("restarting");
  await h.advance(999);
  expect(h.spawned).toHaveLength(1);
  await h.advance(1);
  expect(h.spawned).toHaveLength(2);
  h.spawned[1]!.child.exit(1);
  await h.advance(0);
  await h.advance(1999);
  expect(h.spawned).toHaveLength(2);
  await h.advance(1);
  expect(h.spawned).toHaveLength(3);
  h.spawned[2]!.child.exit(1);
  await h.advance(0);
  await h.advance(3999);
  expect(h.spawned).toHaveLength(3);
  await h.advance(1);
  expect(h.spawned).toHaveLength(4);
  await h.advance(61_000);
  h.spawned[3]!.child.exit(1);
  await h.advance(0);
  await h.advance(1000);
  expect(h.spawned).toHaveLength(5);
});

test("replaced by a current connector (exit 3): stays stopped through polls; changed settings start it again", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  h.spawned[0]!.child.exit(EXIT_REPLACED);
  await h.advance(60_000);
  expect([h.spawned.length, h.sup.status().state, h.lock()]).toEqual([1, "replaced", null]);
  enableConnector(WS2, values, dir);
  await h.advance(5000);
  expect(h.spawned).toHaveLength(2);
  expect(readConnectorConfig(dir)!.workspaces).toEqual([WS, WS2]);
});

test("replaced under an older relay (exit 4): cools down 5 minutes, then retries", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  h.spawned[0]!.child.exit(EXIT_REPLACED_OLD_RELAY);
  await h.advance(0);
  await h.advance(COOLDOWN_MS - 1);
  expect([h.spawned.length, h.sup.status().state]).toEqual([1, "cooldown"]);
  await h.advance(1);
  expect(h.spawned).toHaveLength(2);
});

test("unsafe or invalid settings and a missing secret refuse to start, with a plain reason", async () => {
  const writable = setup();
  chmodSync(join(writable, "connector.json"), 0o666);
  const a = harness(writable);
  a.sup.start();
  expect([a.spawned.length, a.sup.status()]).toEqual([0, expect.objectContaining({ state: "error", detail: expect.stringContaining("not writable by others") })]);
  const bad = setup({ enabled: false });
  writeFileSync(join(bad, "connector.json"), JSON.stringify({ version: 1, enabled: true, ...values, relayUrl: "ws://relay.example.test", workspaces: [WS] }), { mode: 0o600 });
  const b = harness(bad);
  b.sup.start();
  expect([b.spawned.length, b.sup.status().detail]).toEqual([0, "connector.json: relayUrl must be wss://"]);
  const noSecret = setup({ secret: false });
  const c = harness(noSecret);
  c.sup.start();
  expect([c.spawned.length, c.sup.status().state, c.lock()]).toEqual([0, "error", null]);
});

test("changed settings while running restart the child with the new ones", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  enableConnector(WS2, values, dir);
  await h.advance(5000);
  expect(h.spawned[0]!.child.signals).toEqual(["SIGTERM"]);
  expect(h.spawned).toHaveLength(1);
  h.spawned[0]!.child.exit(0);
  await h.advance(0);
  expect(h.spawned).toHaveLength(2);
});

test("LM stop: SIGTERM, SIGKILL after 3 s if the child lingers, lock released, no restart", async () => {
  const dir = setup();
  const h = harness(dir);
  h.sup.start();
  const stopped = h.sup.stop();
  await h.advance(3000);
  await stopped;
  expect([h.spawned[0]!.child.signals, h.lock(), h.sup.status().state]).toEqual([["SIGTERM", "SIGKILL"], null, "off"]);
  h.spawned[0]!.child.exit(137);
  await h.advance(60_000);
  expect(h.spawned).toHaveLength(1);
});

test("connector.json helpers: 0600 atomic write, workspaces merged for the same connector id, values kept on disable, env as connector-main reads it", () => {
  const dir = scratch();
  const first = enableConnector(WS, values, dir);
  expect(statSync(join(dir, "connector.json")).mode & 0o777).toBe(0o600);
  expect(first.workspaces).toEqual([WS]);
  expect(enableConnector(WS2, values, dir).workspaces).toEqual([WS, WS2]);
  expect(enableConnector(WS2, { ...values, connectorId: "laptop" }, dir).workspaces).toEqual([WS2]);
  expect(disableConnector(dir)).toMatchObject({ enabled: false, connectorId: "laptop", workspaces: [WS2] });
  expect(() => enableConnector("not-a-workspace", values, dir)).toThrow("bad workspace id");
  expect(() => writeConnectorConfig({ version: 1, enabled: true, ...values, workspaces: [] }, dir)).toThrow("workspaces");
  expect(readConnectorConfig(dir)).toMatchObject({ enabled: false });
  expect(JSON.stringify(connectorEnv(readConnectorConfig(dir)!, dir))).not.toContain("s".repeat(40));
});

test("real child: it reads connector.json from the directory LM names (connector-main then refuses a relay that isn't there), and it exits when LM's end of stdin closes", async () => {
  const dir = setup();
  const entry = join(import.meta.dir, "../src/remoteConnectorChild.ts");
  const spawnAt = (relay: string) => {
    enableConnector(WS, { ...values, relayUrl: relay }, dir);
    return Bun.spawn([process.execPath, entry, dir], { env: { PATH: process.env.PATH ?? "" }, stdin: "pipe", stderr: "pipe", stdout: "pipe" });
  };
  // 1. Nothing listens: the settings reach connector-main, which refuses to start.
  const port = (() => { const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); const p = s.port; s.stop(true); return p; })();
  const refused = spawnAt("wss://127.0.0.1:" + port + "/v1/connect");
  expect(await refused.exited).toBe(1);
  expect(await new Response(refused.stderr).text()).toContain("connector: refusing to start: connector: relay refused the connection");
  // The child reports the real connector's socket close, so LM can't show a stale "connected".
  expect(await new Response(refused.stdout).text()).toContain('"event":"relay.closed"');
  // 2. A relay that never answers: the connector waits; closing stdin (LM gone) ends it.
  const hang = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    const child = spawnAt("wss://127.0.0.1:" + hang.port + "/v1/connect");
    await Bun.sleep(300);
    expect(child.exitCode).toBeNull();
    child.stdin.end();
    expect(await Promise.race([child.exited, Bun.sleep(5000).then(() => "timeout")])).toBe(0);
  } finally {
    hang.stop(true);
  }
  // 3. Disabled settings: it exits at once without contacting anything.
  disableConnector(dir);
  const off = Bun.spawn([process.execPath, entry, dir], { env: { PATH: process.env.PATH ?? "" }, stdin: "pipe", stderr: "pipe" });
  expect(await off.exited).toBe(0);
});

test("a lost relay connection is never reported as connected; a relay unreachable for 90 s gets the connector restarted with backoff", async () => {
  const dir = setup();
  const h = harness(dir, { alive: (pid) => pid === 4242 });
  h.sup.start();
  await h.advance(0);
  const first = h.spawned[0]!;
  first.line(JSON.stringify({ event: "relay.open" }));
  expect(readConnectorStatus(dir, { alive: (pid) => pid === 4242 }).state).toBe("connected");
  first.line(JSON.stringify({ event: "relay.closed", code: 1006 }));
  expect(h.sup.status().state).toBe("restarting");
  expect(readConnectorStatus(dir, { alive: (pid) => pid === 4242 })).toMatchObject({ enabled: true, state: "restarting", detail: "Lost the relay connection. Reconnecting." });
  // The connector's own reconnect works within the grace: connected again, no restart.
  await h.advance(RECONNECT_GRACE_MS - 1000);
  first.line(JSON.stringify({ event: "relay.open" }));
  await h.advance(RECONNECT_GRACE_MS);
  expect([first.child.signals, h.sup.status().state]).toEqual([[], "connected"]);
  // It closes again and never reopens (today's connector gives up after one failed retry).
  first.line(JSON.stringify({ event: "relay.closed", code: 1006 }));
  first.line(JSON.stringify({ event: "relay.closed", code: 1006 }));
  await h.advance(RECONNECT_GRACE_MS - 1);
  expect(first.child.signals).toEqual([]);
  await h.advance(1);
  expect(first.child.signals).toEqual(["SIGTERM"]);
  expect(h.sup.status().detail).toContain("unreachable for 90 seconds");
  first.child.exit(143);
  await h.advance(0);
  expect(h.sup.status().state).toBe("restarting");
  await h.advance(1000);
  expect(h.spawned).toHaveLength(2);
  // A fresh connector that never reaches the relay is restarted too, never shown connected.
  await h.advance(RECONNECT_GRACE_MS);
  expect([h.spawned[1]!.child.signals, h.sup.status().state]).toEqual([["SIGTERM"], "restarting"]);
});

test("status for local Settings: connector-status.json (0600, no secret or ids) is reported only while the LM that wrote it runs", async () => {
  const dir = setup();
  expect(readConnectorStatus(dir, { alive: () => true })).toEqual({ enabled: true, state: "off", detail: "This LM doesn't run the connector yet. Restart LM once to turn it on.", since: null });
  const h = harness(dir, { alive: (pid) => pid === 4242 });
  h.sup.start();
  await h.advance(0);
  h.spawned[0]!.line(JSON.stringify({ event: "relay.open" }));
  const live = readConnectorStatus(dir, { alive: (pid) => pid === 4242 });
  expect([live.enabled, live.state, typeof live.since]).toEqual([true, "connected", "string"]);
  expect(statSync(connectorStatusPath(dir)).mode & 0o777).toBe(0o600);
  const raw = readFileSync(connectorStatusPath(dir), "utf8");
  for (const hidden of ["s".repeat(40), WS, values.relayUrl, values.googleClientId]) expect(raw).not.toContain(hidden);
  // That LM is gone: never a stale "connected".
  expect(readConnectorStatus(dir, { alive: () => false })).toEqual({ enabled: true, state: "off", detail: "LM isn't running. The connector starts with LM.", since: null });
  // Off through the Settings switch: LM stops within one poll and reports off.
  setConnectorEnabled(false, { workspace: WS, values }, dir);
  await h.advance(5000);
  expect(readConnectorStatus(dir, { alive: (pid) => pid === 4242 })).toMatchObject({ enabled: false, state: "off" });
  // Unsafe settings are reported, not trusted.
  chmodSync(join(dir, "connector.json"), 0o666);
  expect(readConnectorStatus(dir, { alive: () => true })).toMatchObject({ enabled: false, state: "error" });
});

test("the address for agents elsewhere: known while a relay that has one runs, also when another LM holds the connector", async () => {
  const dir = setup(), up = (pid: number) => pid === 4242 || pid === 4343, url = "https://relay.example.com/mcp";
  const shown = () => readConnectorStatus(dir, { alive: up }).mcpUrl;
  const h = harness(dir, { alive: up });
  h.sup.start();
  await h.advance(0);
  const child = h.spawned[0]!;
  child.line(JSON.stringify({ event: "relay.open" }));
  expect(shown()).toBeUndefined();
  child.line(JSON.stringify({ event: "mcp.address", url }));
  expect(shown()).toBe(url);
  // A second LM on this machine reads the same file.
  const other = harness(dir, { pid: 4343, alive: up });
  other.sup.start();
  await other.advance(0);
  expect([readConnectorStatus(dir, { alive: up }).state, shown()]).toEqual(["connected", url]);
  // A short loss keeps it. A relay without the address, such as an older one, ends it.
  child.line(JSON.stringify({ event: "relay.closed", code: 1006 }));
  expect(shown()).toBe(url);
  child.line(JSON.stringify({ event: "relay.open" }));
  expect(shown()).toBeUndefined();
});

test("only the LM that runs the connector writes the status: others that start, wait, find a problem or stop leave the file alone", async () => {
  const dir = setup(), url = "https://relay.example.com/mcp", living = new Set([4242, 4343, 4444]), alive = (pid: number) => living.has(pid);
  const file = () => readFileSync(connectorStatusPath(dir), "utf8"), shown = () => { const s = readConnectorStatus(dir, { alive }); return [s.state, s.mcpUrl]; };
  const connect = (h: ReturnType<typeof harness>) => { const c = h.spawned.at(-1)!; c.line(JSON.stringify({ event: "relay.open" })); c.line(JSON.stringify({ event: "mcp.address", url })); };
  const first = harness(dir, { alive });
  first.sup.start();
  await first.advance(0);
  connect(first);
  const was = file();
  expect(JSON.parse(was)).toMatchObject({ state: "connected", host: 4242, mcpUrl: url });

  const second = harness(dir, { pid: 4343, alive }), third = harness(dir, { pid: 4444, alive });
  for (const h of [second, third]) { h.sup.start(); await h.advance(10_000); }
  expect([second.sup.status().state, third.sup.status().state, file()]).toEqual(["locked", "locked", was]);
  // The secret goes away while the connector runs. Only a new start needs it.
  rmSync(join(dir, "connector.secret"));
  await second.advance(5000);
  await third.sup.stop();
  living.delete(4444);
  expect(file()).toBe(was);

  // The one with the connector dies and cleans nothing up. The waiting LM says what keeps it from taking over, then takes over.
  living.delete(4242);
  expect(shown()).toEqual(["off", undefined]);
  await second.advance(5000);
  expect([shown()[0], second.spawned.length]).toEqual(["error", 0]);
  writeFileSync(join(dir, "connector.secret"), "s".repeat(40), { mode: 0o600 });
  await second.advance(5000);
  expect([JSON.parse(file()).host, second.lock().pid, ...shown()]).toEqual([4343, 4343, "starting", undefined]);
  connect(second);
  expect(shown()).toEqual(["connected", url]);
});

test("an older LM that writes its own state over the connector's is corrected at the next look", async () => {
  const dir = setup(), alive = (pid: number) => pid === 4242 || pid === 4343, url = "https://relay.example.com/mcp";
  const h = harness(dir, { alive });
  h.sup.start();
  await h.advance(0);
  h.spawned[0]!.line(JSON.stringify({ event: "relay.open" }));
  h.spawned[0]!.line(JSON.stringify({ event: "mcp.address", url }));
  const was = readFileSync(connectorStatusPath(dir), "utf8");
  for (const state of ["locked", "off"] as const) {
    writeConnectorStatus({ version: 1, state, detail: "Older.", since: new Date().toISOString(), host: 4343 }, dir);
    await h.advance(5000);
    expect(readFileSync(connectorStatusPath(dir), "utf8")).toBe(was);
  }
});

test("the address for agents elsewhere is not offered once the LM that connected is gone, or remote access is off", async () => {
  const root = scratch(), dir = join(root, "remote"), url = "https://relay.example.com/mcp";
  mkdirSync(dir, { mode: 0o700 });
  enableConnector(WS, values, dir);
  const gone = Bun.spawn(["/usr/bin/true"]);
  await gone.exited;
  const says = (host: number) => writeConnectorStatus({ version: 1, state: "connected", detail: "Connected to the relay.", since: new Date().toISOString(), host, mcpUrl: url }, dir);
  expect(hosted(root)).toBeUndefined();
  says(process.pid);
  expect(hosted(root)).toBe(url);
  says(gone.pid);
  expect(hosted(root)).toBeUndefined();
  says(process.pid);
  setConnectorEnabled(false, { workspace: WS, values }, dir);
  expect(hosted(root)).toBeUndefined();
});

/** LMs as real processes on one folder, with stand-in connectors. Ends them all. */
async function realLMs(run: (lms: { dir: string; read: (name: string) => string; start: (name: string, ...more: string[]) => Bun.Subprocess; starts: () => string[]; holder: () => number; until: (ok: () => unknown) => Promise<void> }) => Promise<void>) {
  const dir = setup(), all: Bun.Subprocess[] = [];
  const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  try {
    await run({ dir, read,
      start: (name, ...more) => { const p = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/connectorHost.ts"), dir, name, ...more], { stdin: "ignore", stdout: "ignore", stderr: "inherit" }); all.push(p); return p; },
      starts: () => read("starts.log").split("\n").filter(Boolean),
      holder: () => { try { return Number(JSON.parse(read("connector.lock")).pid); } catch { return 0; } },
      until: async (ok) => { while (!ok()) await Bun.sleep(5); } });
  } finally { for (const p of all) { p.kill("SIGKILL"); await p.exited; } }
}
/** The process number of a program that has ended. */
const ended = async () => { const p = Bun.spawn(["/usr/bin/true"]); await p.exited; return p.pid; };

test("real processes: after a restart of the Mac another program has the dead LM's number, and an LM takes over at once", () => realLMs(async ({ dir, read, start, starts, holder, until }) => {
  const other = Bun.spawn(["/bin/sleep", "60"]);
  try {
    // As an LM before task 1361 wrote it, and as one writes it now.
    for (const [name, more] of [["today", {}], ["new", { born: Date.now() - 3_600_000 }]] as const) {
      writeFileSync(join(dir, "connector.lock"), JSON.stringify({ pid: other.pid, at: new Date(Date.now() - 3_600_000).toISOString(), ...more }), { mode: 0o600 });
      const lm = start(name);
      await until(() => read(name + ".looked"));
      expect([read(name + ".looked"), holder()]).toEqual(["starting\n", lm.pid]);
      await until(() => starts().includes(name));
      lm.kill("SIGTERM");
      await lm.exited;
    }
  } finally { other.kill("SIGKILL"); }
}), 60_000);

test("real processes: two LMs find a dead LM's lock at the same moment, and exactly one starts the connector", () => realLMs(async ({ dir, read, start, starts, holder, until }) => {
  writeFileSync(join(dir, "connector.lock"), JSON.stringify({ pid: await ended(), at: new Date().toISOString() }), { mode: 0o600 });
  // The first one has seen that the holder is dead when the second one comes.
  const first = start("first", "pause");
  await until(() => existsSync(join(dir, "first.paused")));
  const second = start("second");
  await until(() => read("second.looked"));
  writeFileSync(join(dir, "first.go"), "");
  await until(() => read("first.looked") && starts().length);
  await Bun.sleep(500);
  expect(starts()).toHaveLength(1);
  expect(holder()).toBe(starts()[0] === "first" ? first.pid : second.pid);
}), 60_000);

test("real processes: a holder that is at work keeps the connector, also while it can't run at all, and with a lock as an older LM writes it", () => realLMs(async ({ dir, read, start, starts, holder, until }) => {
  const first = start("holder");
  await until(() => starts().length);
  const lock = JSON.parse(read("connector.lock"));
  expect(lock).toEqual({ pid: first.pid, at: expect.any(String), born: expect.any(Number) });
  // A busy Mac at its worst: the holder gets no time for seconds, and five others look 20 times a second.
  first.kill("SIGSTOP");
  const others = ["b", "c", "d", "e", "f"];
  for (const name of others) start(name);
  await until(() => others.every((name) => read(name + ".looked")));
  await Bun.sleep(1500);
  const { born: _, ...older } = lock;
  writeFileSync(join(dir, "connector.lock"), JSON.stringify(older));
  await Bun.sleep(1500);
  expect([starts(), holder()]).toEqual([["holder"], first.pid]);
  // Killed, it cleans nothing up. One of the five takes over.
  first.kill("SIGKILL");
  await first.exited;
  await until(() => starts().length > 1);
  await Bun.sleep(1500);
  expect(starts()).toHaveLength(2);
}), 60_000);

test("who holds the lock: only a start time that is known and differs shows that the number is another program's; a confirmed holder is not looked up again", async () => {
  const MIN = 60_000, at = 1_000_000, lock = (more: object) => JSON.stringify({ pid: 4242, at: new Date(at).toISOString(), ...more });
  for (const [what, text, began, taken] of [
    ["the same process", lock({ born: at - MIN }), at - MIN, false],
    ["the same process, and the clock was set back before it took the lock", lock({ born: at + 60 * MIN }), at + 60 * MIN, false],
    ["another program", lock({ born: at - MIN }), at + MIN, true],
    ["another program, and the clock was wrong after the restart", lock({ born: at - MIN }), at - 60 * MIN, true],
    ["ps gave no answer", lock({ born: at - MIN }), null, false],
    ["an older LM", lock({}), at - MIN, false],
    ["an older LM, with a clock that was corrected by some seconds", lock({}), at + 9_000, false],
    ["an older LM's number, now another program's", lock({}), at + MIN, true],
    ["an older LM, and ps gave no answer", lock({}), null, false],
    ["a lock without a time", JSON.stringify({ pid: 4242 }), at + MIN, false],
  ] as const) {
    const dir = setup(), asked: number[] = [];
    writeFileSync(join(dir, "connector.lock"), text, { mode: 0o600 });
    const h = harness(dir, { pid: 4343, alive: (pid) => pid === 4242, born: (pid) => { asked.push(pid); return pid === 4343 ? at : began; } });
    h.sup.start();
    await h.advance(20_000);
    expect([what, h.spawned.length, h.lock().pid]).toEqual([what, taken ? 1 : 0, taken ? 4343 : 4242]);
    if (began !== null) expect([what, asked]).toEqual([what, [4343, 4242]]);
  }
});

test("Settings switch: public values are validated (wss, Google client id, the same rules as connector.json); on writes this workspace in", () => {
  const dir = scratch();
  const published = { version: 1, ...values };
  expect(parsePublicValues(published)).toEqual(values);
  expect(() => parsePublicValues({ ...published, relayUrl: "ws://relay.example.test/v1/connect" })).toThrow("wss://");
  expect(() => parsePublicValues({ ...published, googleClientId: "not-google" })).toThrow("Google OAuth client id");
  expect(() => parsePublicValues({ ...published, connectorId: "Home!" })).toThrow("connectorId");
  expect(setConnectorEnabled(true, { workspace: WS, values: published as unknown as PublicRemoteValues }, dir)).toMatchObject({ enabled: true, connectorId: "home", workspaces: [WS] });
  expect(setConnectorEnabled(false, { workspace: WS, values }, dir)).toMatchObject({ enabled: false, workspaces: [WS] });
  expect(statSync(join(dir, "connector.json")).mode & 0o777).toBe(0o600);
});

test("the secret is checked by stat only: a write-only secret (0200) still starts the connector, so LM never reads it; 0644, a link or a missing secret refuse", async () => {
  const writeOnly = setup({ secret: false });
  writeFileSync(join(writeOnly, "connector.secret"), "s".repeat(40), { mode: 0o600 });
  chmodSync(join(writeOnly, "connector.secret"), 0o200);
  const a = harness(writeOnly);
  a.sup.start();
  await a.advance(0);
  expect([a.spawned.length, a.sup.status().state]).toEqual([1, "starting"]);
  expect(() => readFileSync(join(writeOnly, "connector.secret"))).toThrow();
  const cases: [string, (d: string) => void, string][] = [
    ["0644", (d) => { writeFileSync(join(d, "connector.secret"), "s".repeat(40)); chmodSync(join(d, "connector.secret"), 0o644); }, "private to you"],
    ["link", (d) => { writeFileSync(join(d, "real.secret"), "s".repeat(40), { mode: 0o600 }); symlinkSync(join(d, "real.secret"), join(d, "connector.secret")); }, "regular file"],
    ["missing", () => {}, "missing"],
  ];
  for (const [, make, reason] of cases) {
    const d = setup({ secret: false });
    make(d);
    const h = harness(d);
    h.sup.start();
    await h.advance(0);
    expect([h.spawned.length, h.sup.status().state, h.lock()]).toEqual([0, "error", null]);
    expect(h.sup.status().detail).toContain(reason);
  }
});

test("minimal env through the real Bun.spawn path: sentinel provider keys, the LM token and REMOTE_* in LM's env never reach the process", async () => {
  const dir = setup();
  const children: ConnectorChild[] = [];
  // The real bunSpawn with the env the supervisor built. The process is /usr/bin/env because,
  // in this sandbox, a Bun child's process.env is empty; env prints exactly what exec received.
  const spawn: SpawnConnector = (_cmd, env, onLine) => { const c = bunSpawn(["/usr/bin/env"], env, onLine); children.push(c); return c; };
  const sentinels = { ANTHROPIC_API_KEY: "sentinel-provider-1", OPENAI_API_KEY: "sentinel-provider-2", LOXOMI_OWNER_TOKEN: "sentinel-lm-token",
    REMOTE_CONNECTOR_SECRET_FILE: "/sentinel/remote-secret", REMOTE_RELAY_URL: "wss://sentinel.example.test/v1/connect", AWS_PROFILE: "sentinel-aws" };
  const h = harness(dir, { spawn, baseEnv: { HOME: "/home/sentinel-ok", PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", ...sentinels } });
  h.sup.start();
  await h.advance(0);
  expect(children).toHaveLength(1);
  await children[0]!.exited;
  await Bun.sleep(50);
  const printed = h.logs.filter((l) => l.startsWith("remote connector · ")).map((l) => l.slice("remote connector · ".length));
  expect(printed.map((l) => l.split("=")[0]).sort()).toEqual(["HOME", "LANG", "PATH"]);
  expect(printed).toContain("HOME=/home/sentinel-ok");
  const all = h.logs.join("\n");
  for (const v of Object.values(sentinels)) expect(all).not.toContain(v);
});

test("the child scrubs its own env before loading the connector: only the allowlist and connector.json's REMOTE_* survive, planted keys included", () => {
  const dir = setup();
  const config = readConnectorConfig(dir)!;
  const env: Record<string, string | undefined> = { HOME: "/home/o", PATH: "/usr/bin", LANG: "C", ANTHROPIC_API_KEY: "sentinel-provider-1",
    LOXOMI_OWNER_TOKEN: "sentinel-lm-token", REMOTE_RELAY_URL: "wss://sentinel.example.test/v1/connect", REMOTE_EXTRA: "sentinel-remote", NODE_OPTIONS: "--require=/sentinel.js" };
  applyChildEnv(env, config, dir);
  const allowed = new Set([...CHILD_ENV_KEEP, ...Object.keys(connectorEnv(config, dir))]);
  expect(Object.keys(env).every((k) => allowed.has(k))).toBe(true);
  expect(env).toEqual({ HOME: "/home/o", PATH: "/usr/bin", LANG: "C", ...connectorEnv(config, dir) });
  expect(JSON.stringify(env)).not.toContain("sentinel");
  // The child entry applies exactly this to process.env before importing connector-main.
  const child = readFileSync(join(import.meta.dir, "../src/remoteConnectorChild.ts"), "utf8");
  expect(child.indexOf("applyChildEnv(process.env, config, dir)")).toBeGreaterThan(-1);
  expect(child.indexOf("applyChildEnv(process.env, config, dir)")).toBeLessThan(child.indexOf('await import("../../remote/src/connector-main")'));
});

// Task 332: with a local relay in the settings, LM runs the relay too.
const local = { publicUrl: "https://lm.example.test", googleClientId: values.googleClientId, ownerEmail: "o@example.com" };
const entries = (h: ReturnType<typeof harness>) => h.spawned.map((s) => s.cmd[1]!.split("/").pop());
const up = JSON.stringify({ event: "relay.start" }), open = JSON.stringify({ event: "relay.open" });

test("local relay: the relay starts first, the connector only once it listens; both have the minimal env and one lock", async () => {
  const dir = setup({ enabled: false });
  startLocalRelay(WS, local, dir);
  const h = harness(dir);
  h.sup.start();
  await h.advance(20_000);
  expect(entries(h)).toEqual(["remoteRelayChild.ts"]);
  expect(h.sup.status()).toMatchObject({ state: "starting", detail: "Building the page and starting the relay on this machine." });
  h.spawned[0]!.line(up);
  h.spawned[0]!.line(up);
  expect(entries(h)).toEqual(["remoteRelayChild.ts", "remoteConnectorChild.ts"]);
  for (const s of h.spawned) { expect(s.cmd[2]).toBe(dir); expect(s.env).toEqual({ HOME: "/home/o", PATH: "/usr/bin", USER: "o", TMPDIR: "/t" }); }
  h.spawned[1]!.line(open);
  expect([h.sup.status().state, h.lock()?.pid]).toEqual(["connected", 4242]);
  // Another LM on this machine starts neither.
  const other = harness(dir, { pid: 4343, alive: (pid) => pid === 4242 });
  other.sup.start();
  await other.advance(20_000);
  expect([other.spawned.length, other.sup.status().state]).toEqual([0, "locked"]);
});

test("local relay: a relay that can't start says why and is retried with backoff; one that dies later is restarted without touching the connector", async () => {
  const dir = setup({ enabled: false });
  startLocalRelay(WS, local, dir);
  const h = harness(dir);
  h.sup.start();
  h.spawned[0]!.line("relay: refusing to start: port 8787 is already in use");
  h.spawned[0]!.child.exit(1);
  await h.advance(0);
  expect(h.sup.status()).toMatchObject({ state: "restarting", detail: "The relay on this machine stopped: port 8787 is already in use. Restarting it." });
  await h.advance(999);
  expect(h.spawned).toHaveLength(1);
  await h.advance(1);
  h.spawned[1]!.child.exit(1);
  await h.advance(0);
  await h.advance(1999);
  expect(h.spawned).toHaveLength(2);
  await h.advance(1);
  h.spawned[2]!.line(up);
  h.spawned[3]!.line(open);
  expect(entries(h)).toEqual(["remoteRelayChild.ts", "remoteRelayChild.ts", "remoteRelayChild.ts", "remoteConnectorChild.ts"]);
  await h.advance(61_000);
  h.spawned[2]!.child.exit(137);
  h.spawned[3]!.line(JSON.stringify({ event: "relay.closed" }));
  await h.advance(0);
  expect(h.sup.status().state).toBe("restarting");
  await h.advance(1000);
  expect(entries(h).slice(4)).toEqual(["remoteRelayChild.ts"]);
  h.spawned[4]!.line(up);
  h.spawned[3]!.line(open);
  expect([h.spawned.length, h.spawned[3]!.child.signals, h.sup.status().state]).toEqual([5, [], "connected"]);
  // Only the connector crashes: the relay stays.
  h.spawned[3]!.child.exit(1);
  await h.advance(0);
  await h.advance(1000);
  expect([entries(h).at(-1), h.spawned[4]!.child.signals]).toEqual(["remoteConnectorChild.ts", []]);
});

test("local relay: stop, off, a settings change and LM stopping end both; stop goes back to the hosted connector alone", async () => {
  const dir = setup();
  startLocalRelay(WS, local, dir);
  const h = harness(dir);
  h.sup.start();
  h.spawned[0]!.line(up);
  h.spawned[1]!.line(open);
  // A new port: both end, and the new relay waits for the old one to let go of its port.
  startLocalRelay(WS, { ...local, port: 9001 }, dir);
  await h.advance(5000);
  expect(h.spawned.map((s) => s.child.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
  h.spawned[1]!.child.exit(0);
  await h.advance(1);
  expect(h.spawned).toHaveLength(2);
  h.spawned[0]!.child.exit(0);
  await h.advance(1);
  expect(entries(h).slice(2)).toEqual(["remoteRelayChild.ts"]);
  h.spawned[2]!.line(up);
  h.spawned[3]!.line(open);
  // `lm remote local stop`: the hosted settings from before, so one connector and no relay.
  stopLocalRelay(dir);
  await h.advance(5000);
  for (const s of h.spawned.slice(2)) { expect(s.child.signals).toEqual(["SIGTERM"]); s.child.exit(0); }
  await h.advance(1);
  expect(entries(h).slice(4)).toEqual(["remoteConnectorChild.ts"]);
  h.spawned[4]!.line(open);
  // On again, then off: neither runs and the lock is free.
  startLocalRelay(WS, local, dir);
  await h.advance(5000);
  h.spawned[4]!.child.exit(0);
  await h.advance(1);
  h.spawned[5]!.line(up);
  disableConnector(dir);
  await h.advance(5000);
  expect([h.spawned[5]!.child.signals, h.spawned[6]!.child.signals, h.sup.status().state, h.lock()]).toEqual([["SIGTERM"], ["SIGTERM"], "off", null]);
  // LM stops while the relay is still building the page.
  const dir2 = setup({ enabled: false });
  startLocalRelay(WS, local, dir2);
  const g = harness(dir2);
  g.sup.start();
  const stopped = g.sup.stop();
  expect(g.spawned[0]!.child.signals).toEqual(["SIGTERM"]);
  g.spawned[0]!.child.exit(0);
  await stopped;
  await g.advance(120_000);
  expect([g.spawned.length, g.lock()]).toEqual([1, null]);
});
