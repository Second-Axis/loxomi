// Real LM hosts in one throwaway HOME, for restart-run.ts and messages-run.ts. The caller brings the text of a stub
// `claude`. No provider, no real credential, no Keychain: a preload in each project keeps keys in files and refuses every
// address but this Mac's. Every process writes its number down as its first step, and endAll.ts ends those when the run
// ends, also if the run is killed. A stub must exit when its input ends without a message.
import { chmodSync, closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { Accounts } from "../src/accounts";
import { workspaceId } from "../src/agentStore";
import { factoryCommand } from "../src/factoryInit";
import { fileKeys } from "./fakeClaudeOAuth";

export const HERE = resolve(import.meta.dir, "../../..");
export const STOPS = ["SIGTERM", "SIGKILL", "crash", "agents"];
export const option = (name: string) => process.argv.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const until = async (what: string, ok: () => unknown, ms = 100_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await ok()) return true;
  if (what) throw new Error("timed out: " + what);
  return false;
};
export const rows = <T>(file: string, sql: string) => { const db = new Database(file, { readonly: true }); try { return db.query<T, []>(sql).all(); } finally { db.close(); } };
export const freePort = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), p = s.port!; s.stop(true); return p; };

/** claude: the stub's program, given the folder that it writes its notes to. It has `fs`, and `started(pid)` for a process
 *  that it starts. how: see restart-run.ts. */
export async function realHosts(how: string, projects: string[], claude: (notes: string) => string) {
  if (!STOPS.includes(how)) throw new Error("Unknown --stop");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-restart-"))), root = join(home, ".loxomi"), dirs = projects.map((p) => join(home, p)), cwd = dirs[0]!;
  const bin = join(home, "bin"), stub = join(home, "stub"), keyDir = join(home, "keys");
  for (const dir of [root, ...dirs, bin, stub, keyDir]) mkdirSync(dir, { mode: 0o700 });
  const pids = join(home, "pids.log");
  // The shell ends at once, so endAll.ts has no parent. It reads the pipe, which closes when this run ends in any way.
  const pipe = join(home, "run.pipe");
  if (Bun.spawnSync(["/usr/bin/mkfifo", pipe]).exitCode) throw new Error("mkfifo failed");
  const running = openSync(pipe, constants.O_RDWR);
  const cleanup = Bun.spawn(["/bin/sh", "-c", 'pipe=$1; shift; "$@" < "$pipe" &', "sh", pipe, process.execPath, join(import.meta.dir, "endAll.ts"), home, ...(process.argv.includes("--keep") ? ["--keep"] : [])],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true });
  console.log(home);
  const env = { HOME: home, PATH: bin + ":/usr/bin:/bin", USER: "aakash", TMPDIR: tmpdir() };
  // Bun loads this into every host started in the project, also one that `lm agents start` gives a clean environment.
  // --slow-start: each host needs 11 seconds before it does anything, as on a very busy computer.
  writeFileSync(join(home, "preload.ts"), `${process.argv.includes("--slow-start") ? 'if (process.argv.includes("serve")) Bun.sleepSync(11_000);\n' : ""}require("node:fs").appendFileSync(${JSON.stringify(pids)}, process.pid + " " + Date.now() + "\\n");
import { fileKeys } from ${JSON.stringify(join(import.meta.dir, "fakeClaudeOAuth.ts"))};
Bun.secrets = fileKeys(${JSON.stringify(keyDir)});
const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (input, init) => {
  if (new URL(input instanceof Request ? input.url : String(input)).hostname !== "127.0.0.1") throw new Error("blocked in tests");
  return real(input, init);
}, { preconnect: real.preconnect });
`);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
const fs = require("fs"), started = (pid) => fs.appendFileSync(${JSON.stringify(pids)}, pid + " " + Date.now() + "\\n");
started(process.pid);
if (process.argv.includes("--version")) { console.log("2.1.357 (Claude Code)"); process.exit(0); }
` + claude(stub));
  chmodSync(join(bin, "claude"), 0o755);
  await new Accounts(root, fileKeys(keyDir)).add({ provider: "claude", name: "stub", tags: [] }, "sk-ant-oat01-stub"); // gitleaks:allow (fake)
  // The team of the fixtures, all on Claude.
  const team = join(home, "team"), lead = join(team, "agents/orchestrator/agent.json");
  cpSync(join(HERE, "packages/core/test/fixtures/lead-team"), team, { recursive: true });
  writeFileSync(lead, JSON.stringify({ ...JSON.parse(readFileSync(lead, "utf8")), model: "claude-opus-5-5" }));
  for (const dir of dirs) {
    writeFileSync(join(dir, "bunfig.toml"), `preload = [${JSON.stringify(join(home, "preload.ts"))}]\n`);
    const git = (...a: string[]) => { if (Bun.spawnSync(["git", ...a], { cwd: dir }).exitCode) throw new Error("git " + a[0]); };
    git("init", "-q", "-b", "main");
    git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "base");
    await factoryCommand(["init", "--defaults", "--template", team], undefined, () => {}, { root, cwd: dir });
  }

  const port = freePort();
  const lm = (checkout: string, args: string[], dir = cwd) => Bun.spawn([process.execPath, "--no-env-file", join(checkout, "packages/cli/src/main.ts"), ...args],
    { cwd: dir, env, stdin: "ignore", stdout: "ignore", stderr: "pipe", detached: true });
  /** The local owner's address and sessions, as the CLI reads them. */
  const local = (dir = cwd) => JSON.parse(readFileSync(join(root, "servers", workspaceId(dir) + ".json"), "utf8")) as { base: string; token: string; sessions: Record<string, string> };
  const http = async (method: string, path: string, body?: unknown, dir = cwd, token = local(dir).token) => {
    const res = await fetch(local(dir).base + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  const h = {
    home, root, cwd, dirs, bin, stub, keyDir, env, lm, local, http,
    agentsDb: join(root, "agents", workspaceId(cwd), "agents.db"), ledgerDb: join(root, "sessions.db"),
    pid: 0,
    /** What the host wrote to its log. */
    said: () => "",
    lines: (file: string) => existsSync(join(stub, file)) ? readFileSync(join(stub, file), "utf8").trim().split("\n").filter(Boolean) : [],
    async start(checkout: string) {
      // The jobs have to be at work together, however busy the machine is that runs this test.
      const args = ["--mode", "claude", "--local-only", "--parallel-workers", "20", "--port", String(port)];
      const proc = how === "agents" ? lm(checkout, ["agents", "start", ...args]) : lm(checkout, ["serve", "--agents", ...args]);
      let errors = "";
      h.said = () => errors;
      void (async () => { const text = new TextDecoder(); for await (const chunk of proc.stderr) errors += text.decode(chunk); })();
      if (how === "agents" && await proc.exited) throw new Error("lm agents start failed: " + errors);
      await until("the host to start", async () => {
        if (how !== "agents" && proc.exitCode !== null) throw new Error("the host ended: " + errors);
        return (await http("GET", "/agents").catch(() => null))?.status === 200;
      });
      h.pid = how === "agents" ? Number(Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-t", "-iTCP:" + port, "-sTCP:LISTEN"]).stdout.toString().trim()) : proc.pid;
    },
    /** children: the stub's processes, which a crash takes with it. */
    async stop(checkout: string, children: number[]) {
      if (how === "agents") { if (await lm(checkout, ["agents", "stop"]).exited) throw new Error("lm agents stop failed"); }
      else if (how === "crash") { for (const pid of [h.pid, ...children]) if (alive(pid)) process.kill(pid, "SIGKILL"); }
      else process.kill(h.pid, how as "SIGTERM");
      await until("the host to end", () => !alive(h.pid));
    },
    async say(agent: string, body: string | Record<string, unknown>, requestKey?: string, dir = cwd, token?: string) {
      const message: Record<string, unknown> = typeof body === "string" ? { text: body } : body;
      const res = await http("POST", "/session/" + local(dir).sessions[agent] + (message.images ? "/images" : "/message"), { ...message, ...(requestKey ? { requestKey } : {}) }, dir, token);
      if (res.status >= 300) throw new Error("message: " + res.status + " " + JSON.stringify(res.json));
      return res.json;
    },
    /** False if a process of this run is still running. */
    async end() {
      closeSync(running);
      return (await new Response(cleanup.stdout).text()).trim() === "all ended";
    },
  };
  return h;
}
/** Prints PASS or FAIL lines. */
export function checks() {
  let failures = 0;
  return {
    check(name: string, ok: unknown, detail?: unknown) {
      if (!ok) failures++;
      console.log((ok ? "PASS " : "FAIL ") + name + (ok || detail === undefined ? "" : "\n     " + JSON.stringify(detail)));
    },
    finish() {
      console.log(failures ? failures + " failed" : "all passed");
      process.exit(failures ? 1 : 0);
    },
  };
}
