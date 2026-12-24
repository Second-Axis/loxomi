// A temporary host whose agents run through the real Claude and Codex adapters (task 668). The CLIs are fakes: they
// speak each engine's own protocol, list the tools they were given and do what the test's script says. No account,
// provider or Keychain is touched, and everything lives in one temporary folder.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, type Pool, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { workspaceId } from "../src/agentStore";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import type { NextTurn, Usage } from "../src/dreaming";
import { localPermissions, planUsage } from "../src/engines";
import { factoryCommand } from "../src/factoryInit";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";
import type { Room } from "../src/room";
import { Subscriptions } from "../src/subscriptions";

export const owner: Principal & { kind: "user" } = { kind: "user", id: "owner" };
export type Engine = "claude" | "codex";
/** typed: the part of the prompt that the engine takes for the person's own words. */
export interface Turn { agent: string; prompt: string; typed?: string | undefined; tools: string[]; synthetic: boolean; instructions: string }
export interface Hands {
  /** Calls one of LM's tools as the model would. Throws when it is refused. */
  call(tool: string, input?: object): Promise<any>;
  /** Asks the engine's own permission question for a command, and answers what LM decided. */
  ask(command: string): Promise<"allow" | "deny">;
  /** Changes a file with the engine's own editing tool. */
  edit(path: string, content: string): Promise<void>;
  /** Sends this message to LM as the engine would, such as one about a limit. */
  send(message: object): Promise<void>;
}
export type Script = (t: Turn, hands: Hands) => Promise<string | void>;

const COMMON = `
const send = (x) => console.log(JSON.stringify(x));
const lines = console[Symbol.asyncIterator]();
const read = async () => { const { value, done } = await lines.next(); if (done) process.exit(0); return JSON.parse(value); };
const id = crypto.randomUUID();
const step = async (body) => (await fetch(HOST, { method: "POST", body: JSON.stringify({ id, agent: AGENT, ...body }) })).json();
const write = (p, text) => require("node:fs").writeFileSync(p, text);
async function act(first, on) {
  let next = await step(first);
  while (next.text === undefined) next = await step({ output: await on(next) });
  return next.text;
}`;
const CLAUDE = `
if (process.argv.includes("--version")) { console.log("2.1.400 (Claude Code)"); process.exit(0); }
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const session = process.argv.includes("--resume") ? arg("--resume") : crypto.randomUUID();
const m = await read();
const mcp = (await Bun.file(arg("--mcp-config")).json()).mcpServers.loxomi;
const post = async (body) => (await (await fetch(mcp.url, { method: "POST", headers: mcp.headers, body: JSON.stringify({ id: 1, ...body }) })).json()).result;
send({ type: "system", subtype: "init", session_id: session, cwd: process.cwd() });
const tools = (await post({ method: "tools/list" })).tools.map((t) => t.name);
const parts = [m.message.content].flat().map((b) => b.text ?? b);
const text = await act({ prompt: parts.join("\\n"), typed: parts.at(-1), tools, synthetic: m.isSynthetic === true, instructions: arg("--append-system-prompt") }, async (n) => {
  if (n.call) return (await post({ method: "tools/call", params: { name: n.call.tool, arguments: n.call.input } })).content[0].text;
  if (n.send) { send(n.send); return "ok"; }
  const use = crypto.randomUUID();
  if (n.ask) {
    send({ type: "control_request", request_id: use, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: n.ask } } });
    for (;;) { const r = await read(); if (r.type === "control_response") return r.response.response.behavior; }
  }
  send({ type: "assistant", message: { content: [{ type: "tool_use", id: use, name: "Write", input: { file_path: n.edit.path, content: n.edit.content } }] } });
  write(n.edit.path, n.edit.content);
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: use, content: "ok" }] } });
  return "ok";
});
send({ type: "assistant", message: { content: [{ type: "text", text }] } });
send({ type: "result", subtype: "success", is_error: false, result: text, session_id: session });
process.exit(0);`;
const CODEX = `
let tools = [], instructions = "", calls = 900;
const file = AGENT_DIR + "/thread-tools.json";
for (;;) {
  const m = await read(), reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") reply({});
  if (m.method === "account/read") reply({ account: { type: "chatgpt" } });
  if (m.method === "account/rateLimits/read") reply({ rateLimits: { primary: { usedPercent: 1 } } });
  if (m.method === "model/list") reply({ data: [{ model: "supported", isDefault: true }] });
  if (m.method === "thread/start" || m.method === "thread/resume") {
    instructions = m.params.developerInstructions;
    // A thread keeps the tools it was started with, as in the real CLI.
    const thread = m.params.threadId ?? crypto.randomUUID();
    const kept = await Bun.file(file).json().catch(() => ({}));
    if (m.params.dynamicTools) { kept[thread] = m.params.dynamicTools.map((t) => t.name); write(file, JSON.stringify(kept)); }
    tools = kept[thread];
    reply({ model: "supported", thread: { id: globalThis.thread = thread } });
  }
  if (m.method !== "turn/start") continue;
  reply({ turn: { id: "turn" } });
  const answer = async (want) => { for (;;) { const r = await read(); if (r.id === want && !r.method) return r.result; } };
  const parts = m.params.input.filter((i) => i.type === "text").map((i) => i.text);
  const text = await act({ prompt: parts.join("\\n"), typed: parts.at(-1), tools: tools.map((t) => t.replace(/^loxomi_/, "")), synthetic: false, instructions }, async (n) => {
    const rid = ++calls;
    if (n.send) { send(n.send); return "ok"; }
    if (n.call) {
      send({ method: "item/tool/call", id: rid, params: { threadId: thread, tool: "loxomi_" + n.call.tool, arguments: n.call.input, callId: "c" + rid + id } });
      return (await answer(rid)).contentItems[0].text;
    }
    if (n.ask) {
      send({ method: "item/commandExecution/requestApproval", id: rid, params: { threadId: thread, turnId: "turn", command: n.ask, cwd: process.cwd() } });
      return (await answer(rid)).decision === "accept" ? "allow" : "deny";
    }
    const item = { type: "fileChange", id: "f" + rid, changes: [{ path: n.edit.path }], status: "completed" };
    send({ method: "item/started", params: { threadId: thread, item } });
    write(n.edit.path, n.edit.content);
    send({ method: "item/completed", params: { threadId: thread, item } });
    return "ok";
  });
  send({ method: "item/completed", params: { threadId: thread, item: { type: "agentMessage", text } } });
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: "turn", status: "completed" } } });
}`;

/** A fake CLI for this agent. It reports what it was given to `host`, and does what comes back. */
export function fakeCli(engine: Engine, agent: string, dir: string, host: string) {
  const bin = join(dir, engine);
  mkdirSync(dir, { recursive: true });
  writeFileSync(bin, "#!/usr/bin/env bun\nconst AGENT = " + JSON.stringify(agent) + ", AGENT_DIR = " + JSON.stringify(dir) +
    ", HOST = " + JSON.stringify(host) + ";" + COMMON + (engine === "claude" ? CLAUDE : CODEX), { mode: 0o700 });
  return bin;
}

export async function ownWorkHost(engine: Engine, script: Script, o: { clock?: { now: number }; setup?: boolean; aws?: boolean;
  /** What is known about the account, for dreams (task 704). */
  usage?: (next: NextTurn) => Promise<Usage | undefined>; unattended?: boolean;
  /** These accounts run the turns and decide about dreams, as in main.ts. Without them there is one that is never full. */
  accounts?: Accounts;
  /** The program to start for every agent, instead of a fake one, and the model it runs. */
  cli?: string; model?: string;
  /** The machine decides how many work at once, not a fixed number. */
  room?: Room;
  /** For a run that also starts the page: its temporary HOME, and what the page needs from the host. */
  home?: string; server?: (roles: Roles) => Pick<ConstructorParameters<typeof HarnessServer>[0], "port" | "factories" | "factoryId" | "identity" | "grants"> } = {}) {
  const home = o.home ?? realpathSync(mkdtempSync(join(tmpdir(), "lm-own-work-"))), cwd = join(home, "project"), root = join(home, ".loxomi");
  mkdirSync(cwd);
  mkdirSync(root, { mode: 0o700 });
  await factoryCommand(["init", "--all", o.model ?? "opus"], undefined, () => {}, { root, cwd });
  if (o.aws) {
    const config = join(root, "agents", workspaceId(cwd), "factory", "factory.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), aws: "local-cli" }));
  }
  const clock = o.clock ?? { now: Date.now() };
  const ledger = new Ledger(join(home, "ledger.db")), broker = new CapabilityBroker();
  const roles = new Roles(ledger, cwd, root, undefined, { now: () => clock.now, setup: o.setup ?? false, nativeTools: true, ...(o.room ? { room: o.room } : { parallelWorkers: 8 }),
    ...(o.usage ? { usage: o.usage } : o.accounts ? { usage: (next: NextTurn) => planUsage(owner, next, undefined, o.accounts) } : {}), ...(o.unattended ? { unattended: true } : {}) });
  const store = o.accounts ?? new Accounts(home);
  if (!o.accounts) store.token = async () => "fake-oauth";
  const turns: Turn[] = [], asked: { agent: string; tool: string }[] = [], failures: string[] = [];

  // Each fake CLI reports to this loopback address and gets its next step back.
  const open = new Map<string, { output(v: string): void; next(): Promise<object> }>();
  const start = (t: Turn) => {
    const steps: object[] = [], waiting: ((v: object) => void)[] = [];
    let output: (v: string) => void = () => {};
    const give = (step: object) => { const w = waiting.shift(); if (w) w(step); else steps.push(step); };
    const run = (step: object) => new Promise<string>((r) => { output = r; give(step); });
    const hands: Hands = {
      async call(tool, input = {}) {
        const out = await run({ call: { tool, input } });
        if (/^(denied|error)/i.test(out)) throw new Error(out);
        try { return JSON.parse(out); } catch { return out; }
      },
      ask: (command) => run({ ask: command }) as Promise<"allow" | "deny">,
      edit: async (path, content) => { await run({ edit: { path, content } }); },
      send: async (message) => { await run({ send: message }); },
    };
    script(t, hands).then((text) => give({ text: text || "done" }),
      (e) => { failures.push(t.agent + ": " + (e as Error).message); give({ text: "failed" }); });
    return { output: (v: string) => output(v), next: () => new Promise<object>((r) => { const s = steps.shift(); if (s) r(s); else waiting.push(r); }) };
  };
  const wire = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req) {
    const b = await req.json() as Turn & { id: string; output?: string };
    let s = open.get(b.id);
    if (!s) {
      const t = { agent: b.agent, prompt: b.prompt, typed: b.typed, tools: b.tools, synthetic: b.synthetic, instructions: b.instructions };
      turns.push(t);
      open.set(b.id, s = start(t));
    } else s.output(b.output!);
    return Response.json(await s.next());
  } });

  const pool: Pool = o.accounts ? new Subscriptions(o.accounts, false) : { async accounts() { return [{ provider: engine, name: "mine", tags: [] }]; }, limits() { return undefined; }, record() {} };
  const server = new HarnessServer({
    ledger, owner, broker, agents: roles, ownerTurnsOnly: true, ...o.server?.(roles),
    makeLoop(sessionId, l, b, awaitApproval) {
      const role = roles.forSession(sessionId)!, bin = o.cli ?? fakeCli(engine, role.name, join(home, "cli", role.name), "http://127.0.0.1:" + wire.port);
      const provider = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: engine },
        adapters: { claude: new Claude(store, bin), codex: new Codex(store, bin) }, pool });
      return new AgentLoop({ ledger: l, sessionId, provider, broker: b, agent: { kind: "agent", id: role.name },
        tools: role.tools, roleInstructions: role.instructions, turnPolicy: role.turnPolicy, factoryAgent: true,
        // As main.ts wires it.
        nativeTools: (who) => who.kind === "user" || role.delegatedRequest(who) !== undefined || !!role.factoryPeer?.(who),
        ...(role.watches ? { nativeNoEdits: true } : {}),
        ...localPermissions(owner.id, cwd, loadDeveloperPolicy(cwd, owner.id, home), l, sessionId, undefined, role),
        onApprovalNeeded: (id) => { asked.push({ agent: role.name, tool: b.getApproval(id)!.toolCall.tool }); return awaitApproval(id); } });
    },
  });
  const { url } = server.start(), ownerToken = server.ownerToken;
  roles.bind(server, Number(new URL(url).port), false);
  clearInterval((roles as unknown as { timer: Timer }).timer); // Only the test's clock ticks.
  const settled = () => (roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every((j) => !j.running && !j.queued);
  const until = async (what: string, ready: () => boolean) => {
    for (let i = 0; i < 1500; i++) { if (ready()) return; await Bun.sleep(5); }
    throw new Error("Waited too long for " + what + (failures.length ? ": " + failures.join("; ") : ""));
  };
  const idle = () => until("the agents to finish", settled);
  return {
    home, cwd, roles, server, broker, turns, asked, failures, clock, url, ownerToken, idle, until,
    queue: () => roles.taskHost()!.queue,
    session: (name: string) => roles.sessions.get(name)!,
    async tick(ms = 0) { clock.now += ms; roles.tick(clock.now); await idle(); },
    async say(name: string, text: string) { roles.ownerMessage(roles.sessions.get(name)!, owner, text); await idle(); },
    async api(path: string, init: { method?: string; body?: object; token?: string } = {}) {
      const r = await fetch(url + path, { method: init.method ?? "GET", headers: { authorization: "Bearer " + (init.token ?? ownerToken), "content-type": "application/json" },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
      return { status: r.status, json: await r.json().catch(() => null) as any };
    },
    close() { roles.stop(); server.stop(); wire.stop(true); ledger.close(); rmSync(home, { recursive: true, force: true }); },
  };
}
