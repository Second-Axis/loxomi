// Shared fixture for webService tests: a temp project and LM state dir and a
// fake next (fakeNext.ts) on a random loopback port, never 3410. Real lsof
// reads cwd and listeners. ps is unavailable in agent shells, so start time,
// group and command come from a registry of the fakes started here. Agent
// shells cannot signal their own children, so the signaller delivers
// "signals" over the fake's /__signal and records every call. Each test file
// uses this file's test() and calls cleanupAfterEach(): every fake ends through
// stdin EOF and is asserted gone, and nothing is left listening on its ports.

import { afterEach, expect, test as bunTest } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import {
  WebService, fingerprint, systemInspector,
  type Inspector, type ProcessInfo, type SpawnPlan, type Spawned, type WebRecord, type WebServiceOptions,
} from "../../src/webService";
import { workspaceId } from "../../src/agentStore";

const FAKE = join(import.meta.dir, "fakeNext.ts");
export const fixtureDir = /\/loxomi-shell-[\w-]+$/.test(process.cwd()) ? process.cwd() : tmpdir();

export type Fake = { proc: Subprocess<"pipe", "ignore" | number, "ignore" | number>; pid: number; port: number; cwd: string };

// Bun's own timeout is off (0) for these tests and their cleanup. Bun 1.3.11 fires it even inside
// Bun.spawnSync, which every lsof here uses, and starts the next hook or test from inside that call.
// Their spawnSync then nests in the first one, on the one loop both share, and can poll it forever at
// full CPU. A plain timer never fires inside spawnSync, so these limits fail a slow test and move on.
const TEST_MS = Number(process.env.WEB_LAB_TEST_MS ?? 60_000), CLEANUP_MS = Number(process.env.WEB_LAB_CLEANUP_MS ?? 30_000);
async function within(ms: number, what: string, run: () => unknown) {
  let timer: Timer | undefined;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(what + " did not finish in " + ms + " ms")), ms); });
  try { await Promise.race([Promise.resolve().then(run), late]); } finally { clearTimeout(timer); }
}
export const test = (name: string, run: () => unknown) => bunTest(name, () => within(TEST_MS, "The test", run), 0);
export const cleanupAfterEach = () => afterEach(() => within(CLEANUP_MS, "Cleanup", cleanup), 0);

const live: Fake[] = [];
const homes: string[] = [];
const ports = new Set<number>();

export function freePort(): number {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  if (port === 3410) return freePort();
  ports.add(port);
  return port;
}
export const gone = (pid: number) => !systemInspector.alive(pid);
export async function until(check: () => boolean | Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await Bun.sleep(50);
  }
  return false;
}
export async function end(fake: Fake) {
  try { fake.proc.stdin.end(); } catch { /* already closed */ }
  await Promise.race([fake.proc.exited, Bun.sleep(5000)]);
}

async function cleanup() {
  const running = live.splice(0);
  await Promise.all(running.map(end));
  // Everything this test started is gone, and nothing listens on its ports.
  expect(running.filter((f) => !gone(f.pid)).map((f) => f.pid)).toEqual([]);
  for (const port of ports) expect(systemInspector.listeners(port)).toEqual([]);
  ports.clear();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
}

export function makeApp(root: string) {
  const app = join(root, "apps", "factory-ui");
  mkdirSync(join(app, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(app, "node_modules", "next"), { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({
    name: "loxomi-factory-ui", scripts: { dev: "next dev --hostname 127.0.0.1 --port 3410" }, dependencies: { next: "^16" },
  }));
  writeFileSync(join(app, "node_modules", "next", "package.json"), "{}");
  writeFileSync(join(app, "node_modules", ".bin", "next"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(app, "node_modules", ".bin", "next"), 0o755);
  return realpathSync(app);
}

export class Lab {
  readonly home = mkdtempSync(join(fixtureDir, "lm-web-"));
  readonly root = join(this.home, "project");
  readonly app: string;
  readonly state = join(this.home, "state");
  readonly project: string;
  readonly port = freePort();
  mode = "ok";
  readonly signals: { pgid: number; signal: NodeJS.Signals }[] = [];
  readonly spawns: SpawnPlan[] = [];
  readonly info = new Map<number, ProcessInfo>();
  readonly fakes = new Map<number, Fake>();

  constructor() {
    homes.push(this.home);
    this.app = makeApp(this.root);
    this.project = workspaceId(this.root);
  }

  /** Every inspector call the service made (its ps and lsof stand-ins), in order. */
  readonly inspected: string[] = [];
  readonly inspector: Inspector = {
    alive: (pid) => (this.inspected.push("alive"), systemInspector.alive(pid)),
    groupAlive: (pgid) => (this.inspected.push("groupAlive"), this.fakes.has(pgid) && systemInspector.alive(pgid)),
    info: (pid) => (this.inspected.push("info"), systemInspector.alive(pid) ? this.info.get(pid) : undefined),
    cwd: (pid) => (this.inspected.push("cwd"), systemInspector.cwd(pid)),
    listeners: (port) => (this.inspected.push("listeners"), systemInspector.listeners(port)),
  };

  /** Start a fake directly: an unmanaged, foreign or unrelated process. */
  launch(cwd: string, opts: { port?: number; mode?: string; env?: Record<string, string>; log?: number } = {}): Fake {
    const port = opts.port ?? this.port;
    const proc = Bun.spawn([process.execPath, FAKE, "--port", String(port), "--project", this.project, "--mode", opts.mode ?? "ok"], {
      cwd, env: opts.env ?? { PATH: process.env.PATH ?? "/usr/bin:/bin" }, stdin: "pipe",
      stdout: opts.log ?? "ignore", stderr: opts.log ?? "ignore",
    });
    const fake: Fake = { proc, pid: proc.pid, port, cwd };
    live.push(fake);
    this.fakes.set(proc.pid, fake);
    // Each fake stands in for a group leader, as a detached spawn is.
    this.info.set(proc.pid, { pgid: proc.pid, startTime: "start-" + proc.pid, command: "bun fakeNext.ts" });
    return fake;
  }

  readonly spawn = (plan: SpawnPlan, logFd: number): Spawned => {
    this.spawns.push(plan);
    const fake = this.launch(plan.cwd, { mode: this.mode, env: plan.env, log: logFd });
    this.info.set(fake.pid, { pgid: fake.pid, startTime: "start-" + fake.pid, command: "/opt/homebrew/bin/node " + plan.argv.join(" ") });
    return { pid: fake.pid, exited: () => fake.proc.exitCode !== null || fake.proc.signalCode !== null, exitCode: () => fake.proc.exitCode };
  };

  readonly signal = (pgid: number, signal: NodeJS.Signals) => {
    this.signals.push({ pgid, signal });
    const fake = this.fakes.get(pgid);
    if (!fake) throw Object.assign(new Error("no such group"), { code: "ESRCH" });
    void fetch("http://127.0.0.1:" + fake.port + "/__signal?signal=" + signal, { method: "POST" }).catch(() => {});
  };

  service(timeouts: WebServiceOptions["timeouts"] = {}, project: Partial<WebServiceOptions> = {}) {
    return new WebService({
      root: this.root, stateRoot: this.state, port: this.port, inspector: this.inspector, signal: this.signal, spawn: this.spawn,
      timeouts: { ready: 15_000, bridgeGrace: 1_000, probe: 2_000, poll: 100, stopInt: 3_000, stopTerm: 2_000, stopKill: 2_000, ...timeouts },
      ...project,
    });
  }
  /** Everything a refused or parked call must leave at zero: process effects and the files a run creates. */
  effects() {
    return {
      spawns: this.spawns.length, signals: this.signals.length, inspections: this.inspected.length,
      record: existsSync(join(this.state, "web", this.project + ".json")),
      lock: existsSync(join(this.state, "web", this.project + ".lock")),
      log: existsSync(join(this.state, "logs")),
    };
  }
  record(): WebRecord | undefined {
    const path = join(this.state, "web", this.project + ".json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  }
  writeRecord(record: Partial<WebRecord> & { pid: number }) {
    const argv = [join(this.app, "node_modules", ".bin", "next"), "dev", "--hostname", "127.0.0.1", "--port", String(this.port)];
    mkdirSync(join(this.state, "web"), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.state, "web", this.project + ".json"), JSON.stringify({
      version: 1, project: this.project, pgid: record.pid, startedAt: new Date().toISOString(), processStartTime: "start-" + record.pid,
      cwd: this.app, command: argv.join(" "), commandFingerprint: fingerprint(argv), port: this.port, state: "running", ...record,
    }), { mode: 0o600 });
  }
  page = async (port = this.port) => (await fetch("http://127.0.0.1:" + port + "/").catch(() => undefined))?.status ?? 0;
}

