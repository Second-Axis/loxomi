// A temporary host whose agents run through the real Claude and Codex adapters (task 668). The CLIs are fakes: they
// speak each engine's own protocol, list the tools they were given and do what the test's script says. No account,
// provider or Keychain is touched, and everything lives in one temporary folder.
import { CLAUDE_FOLDER } from "./claudeFolder";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, type Account, type Limits, type Pool, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { workspaceId } from "../src/agentStore";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import type { Usage } from "../src/dreaming";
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
  /** The plan is used up in the middle of the turn: the engine refuses to go on, as the real one does. */
  limit(plan?: Plan): never;
}
/** A used-up plan, and when the engine says that it has room again (epoch ms). figures: what it reports of the plan's windows, if not that. */
export type Plan = { resetsAt?: number; figures?: { usedPercent: number; resetsAt?: number }[] };
class Limit extends Error { constructor(readonly plan: Plan) { super("the plan is used up"); } }
export type Script = (t: Turn, hands: Hands) => Promise<string | void>;

const COMMON = CLAUDE_FOLDER + `
const send = (x) => console.log(JSON.stringify(x));
const lines = console[Symbol.asyncIterator]();
const read = async () => { const { value, done } = await lines.next(); if (done) process.exit(0); return JSON.parse(value); };
const id = crypto.randomUUID();
const step = async (body) => (await fetch(HOST, { method: "POST", body: JSON.stringify({ id, agent: AGENT, ...body }) })).json();
const write = (p, text) => require("node:fs").writeFileSync(p, text);
async function act(first, on) {
  let next = await step(first);
  while (next.text === undefined && !next.limit) next = await step({ output: await on(next) });
  return next.limit ? next : next.text;
}
const seconds = (ms) => ms && Math.round(ms / 1000);
const plan = async () => !PLANS ? {} : (await fetch(HOST, { method: "POST", body: JSON.stringify({ plan: AGENT }) })).json();`;
const CLAUDE = `
if (process.argv.includes("--version")) { console.log("2.1.400 (Claude Code)"); process.exit(0); }
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const session = process.argv.includes("--resume") ? arg("--resume") : crypto.randomUUID();
const m = await read();
const refuse = ({ resetsAt, figures }) => {
  if (resetsAt) send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: seconds(resetsAt) } });
  for (const f of figures ?? []) send({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: f.usedPercent / 100, resetsAt: seconds(f.resetsAt) } });
  send({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your limit" }] } });
  send({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit", session_id: session });
  process.exit(1);
};
const empty = await plan();
if (empty.limit) { send({ type: "system", subtype: "init", session_id: session, cwd: process.cwd() }); refuse(empty.limit); }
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
    folder(use);
    send({ type: "control_request", request_id: use, request: { subtype: "can_use_tool", tool_use_id: use, tool_name: "Bash", input: { command: n.ask } } });
    for (;;) { const r = await read(); if (r.type === "control_response") return r.response.response.behavior; }
  }
  send({ type: "assistant", message: { content: [{ type: "tool_use", id: use, name: "Write", input: { file_path: n.edit.path, content: n.edit.content } }] } });
  write(n.edit.path, n.edit.content);
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: use, content: "ok" }] } });
  return "ok";
});
if (text.limit) refuse(text.limit);
send({ type: "assistant", message: { content: [{ type: "text", text }] } });
send({ type: "result", subtype: "success", is_error: false, result: text, session_id: session });
process.exit(0);`;
const CODEX = `
let tools = [], instructions = "", calls = 900;
const windows = ({ resetsAt, figures }) => {
  const [primary, secondary] = figures ?? (resetsAt ? [{ usedPercent: 100, resetsAt }] : [{ usedPercent: 99 }]);
  const w = (f) => f && { usedPercent: f.usedPercent, ...(f.resetsAt ? { resetsAt: seconds(f.resetsAt) } : {}) };
  return { primary: w(primary), ...(secondary ? { secondary: w(secondary) } : {}) };
};
const file = AGENT_DIR + "/thread-tools.json";
for (;;) {
  const m = await read(), reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") reply({});
  if (m.method === "account/read") reply({ account: { type: "chatgpt" } });
  if (m.method === "account/rateLimits/read") { const p = await plan(); reply({ rateLimits: p.limit ? windows(p.limit) : { primary: { usedPercent: 1 } } }); }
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
  const refuse = (p) => {
    send({ method: "account/rateLimits/updated", params: { rateLimits: windows(p) } });
    send({ method: "turn/completed", params: { threadId: thread, turn: { id: "turn", status: "failed", error: { codexErrorInfo: "usageLimitExceeded", message: "You've hit your usage limit." } } } });
  };
  const empty = await plan();
  if (empty.limit) { refuse(empty.limit); continue; }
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
  if (text.limit) { refuse(text.limit); continue; }
  send({ method: "item/completed", params: { threadId: thread, item: { type: "agentMessage", text } } });
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: "turn", status: "completed" } } });
}`;

/** A fake CLI for this agent. It reports what it was given to `host`, and does what comes back. */
/** plans: the host answers whether the plan is used up, at the start of every turn. */
export function fakeCli(engine: Engine, agent: string, dir: string, host: string, plans = false) {
  const bin = join(dir, engine);
  mkdirSync(dir, { recursive: true });
  writeFileSync(bin, "#!/usr/bin/env bun\nconst AGENT = " + JSON.stringify(agent) + ", AGENT_DIR = " + JSON.stringify(dir) +
    ", HOST = " + JSON.stringify(host) + ", PLANS = " + plans + ";" + COMMON + (engine === "claude" ? CLAUDE : CODEX), { mode: 0o700 });
  return bin;
}

export async function ownWorkHost(engine: Engine, script: Script, o: { clock?: { now: number }; setup?: boolean; aws?: boolean;
  /** What is known about the owner's accounts, for dreams (task 704). */
  usage?: (model: string) => Promise<Usage[]>; unattended?: boolean;
  /** These accounts run the turns and decide about dreams, as in main.ts. Without them there is one that is never full. */
  accounts?: Accounts;
  /** The program to start for every agent, or for those that it names, instead of a fake one, and the model it runs. */
  cli?: string | ((agent: string) => string | undefined); model?: string;
  /** The machine decides how many work at once, not a fixed number. */
  room?: Room;
  /** Whether the plan is used up now. Asked at the start of every turn. */
  plan?: (agent: string) => Plan | undefined;
  /** What a Codex account answers about its use without a model. */
  probe?: (account: Account) => Promise<Limits | undefined>;
  /** Go on in the home of a host that ended (stop). */
  again?: string;
  /** For a run that also starts the page: its temporary HOME, and what the page needs from the host. */
  home?: string; server?: (roles: Roles) => Pick<ConstructorParameters<typeof HarnessServer>[0], "port" | "factories" | "factoryId" | "identity" | "grants"> } = {}) {
  const home = o.again ?? o.home ?? realpathSync(mkdtempSync(join(tmpdir(), "lm-own-work-"))), cwd = join(home, "project"), root = join(home, ".loxomi");
  if (!o.again) {
    mkdirSync(cwd);
    mkdirSync(root, { mode: 0o700 });
    await factoryCommand(["init", "--all", o.model ?? "opus"], undefined, () => {}, { root, cwd });
  }
  if (o.aws) {
    const config = join(root, "agents", workspaceId(cwd), "factory", "factory.json");
    writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), aws: "local-cli" }));
  }
  const clock = o.clock ?? { now: Date.now() };
  const ledger = new Ledger(join(home, "ledger.db")), broker = new CapabilityBroker();
  const roles = new Roles(ledger, cwd, root, undefined, { now: () => clock.now, setup: o.setup ?? false, nativeTools: true, ...(o.room ? { room: o.room } : { parallelWorkers: 8 }),
    ...(o.usage ? { usage: o.usage } : o.accounts ? { usage: (model: string) => planUsage(owner, model, undefined, o.accounts) } : {}), ...(o.unattended ? { unattended: true } : {}) });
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
    const opened = new Set<unknown>();
    const hands: Hands = {
      async call(tool, input = {}) {
        if (tool === "factory_task") opened.add((input as { task?: number }).task);
        const out = await run({ call: { tool, input } });
        if (/^(denied|error)/i.test(out)) throw new Error(out);
        try { return JSON.parse(out); } catch { return out; }
      },
      ask: (command) => run({ ask: command }) as Promise<"allow" | "deny">,
      edit: async (path, content) => { await run({ edit: { path, content } }); },
      send: async (message) => { await run({ send: message }); },
      limit(plan = {}) { throw new Limit(plan); },
    };
    // Like a real agent, the fake one opens the task it was woken for, unless its script did.
    const wake = /\nfactory_task works in this turn, [^\n]+$/.test(t.prompt) ? Number([...t.prompt.matchAll(/\{"queueWake":\{"task":(\d+)/g)].at(-1)![1]) : 0;
    script(t, hands).then(async (text) => {
      if (wake && !opened.has(wake)) await hands.call("factory_task", { task: wake });
      give({ text: text || "done" });
    }).catch((e) => { if (e instanceof Limit) return give({ limit: e.plan }); failures.push(t.agent + ": " + (e as Error).message); give({ text: "failed" }); });
    return { output: (v: string) => output(v), next: () => new Promise<object>((r) => { const s = steps.shift(); if (s) r(s); else waiting.push(r); }) };
  };
  const wire = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, async fetch(req) {
    const b = await req.json() as Turn & { id: string; output?: string; plan?: string };
    if (b.plan) { const limit = o.plan?.(b.plan); return Response.json(limit ? { limit } : {}); }
    let s = open.get(b.id);
    // A program of another test may still call a port that this host got since. It starts no turn.
    if (!s && b.prompt === undefined) return new Response(null, { status: 410 });
    if (!s) {
      const t = { agent: b.agent, prompt: b.prompt, typed: b.typed, tools: b.tools, synthetic: b.synthetic, instructions: b.instructions };
      turns.push(t);
      open.set(b.id, s = start(t));
    } else s.output(b.output!);
    return Response.json(await s.next());
  } });

  const pool: Pool = o.accounts ? new Subscriptions(o.accounts, false, Date.now, o.probe) : { async accounts() { return [{ provider: engine, name: "mine", tags: [] }]; }, limits() { return undefined; }, record() {} };
  const server = new HarnessServer({
    ledger, owner, broker, agents: roles, ownerTurnsOnly: true, ...o.server?.(roles),
    makeLoop(sessionId, l, b, awaitApproval) {
      const role = roles.forSession(sessionId)!, bin = (typeof o.cli === "function" ? o.cli(role.name) : o.cli) ?? fakeCli(engine, role.name, join(home, "cli", role.name), "http://127.0.0.1:" + wire.port, !!o.plan);
      const provider = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: engine },
        adapters: { claude: new Claude(store, bin), codex: new Codex(store, bin) }, pool });
      return new AgentLoop({ ledger: l, sessionId, provider, broker: b, agent: { kind: "agent", id: role.name },
        tools: role.tools, roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, factoryAgent: true,
        // As main.ts wires it.
        ...(role.checked ? { nativeChecked: role.checked } : {}),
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
  /** No agent works. Something may still wait. */
  const still = async () => {
    for (let quiet = 0; quiet < 6; quiet++) {
      await until("the agents to stand still", () => (roles.manage("list_agents", {}) as { running: boolean }[]).every((j) => !j.running));
      await Bun.sleep(5);
    }
  };
  return {
    home, cwd, roles, server, broker, turns, asked, failures, clock, url, ownerToken, idle, still, until,
    queue: () => roles.taskHost()!.queue,
    session: (name: string) => roles.sessions.get(name)!,
    async tick(ms = 0) { clock.now += ms; roles.tick(clock.now); await idle(); },
    async say(name: string, text: string) { roles.ownerMessage(roles.sessions.get(name)!, owner, text); await idle(); },
    async api(path: string, init: { method?: string; body?: object; token?: string } = {}) {
      const r = await fetch(url + path, { method: init.method ?? "GET", headers: { authorization: "Bearer " + (init.token ?? ownerToken), "content-type": "application/json" },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}) });
      return { status: r.status, json: await r.json().catch(() => null) as any };
    },
    /** The host ends as at a restart. Its home stays. */
    stop() { roles.stop(); server.stop(); wire.stop(true); ledger.close(); },
    close() { roles.stop(); server.stop(); wire.stop(true); ledger.close(); rmSync(home, { recursive: true, force: true }); },
  };
}
