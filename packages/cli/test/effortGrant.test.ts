// #852/#980: the grantable "manageEffort" permission through the real host:
// Roles (grant, verified origin, reporting tree), HarnessServer (the effort
// tool), AgentLoop with the production gate and policy, AutoEngine with a fake
// adapter that calls tools. No provider is contacted.
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager,
  type Adapter, type Attempt, type PolicyMap, type Pool, type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import { localPermissions } from "../src/engines";
import { loadDeveloperPolicy } from "../src/policyImport";
import { AgentStore } from "../src/agentStore";
import { opensWakes } from "./opensWakes";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const TEMPLATE = join(import.meta.dir, "../../core/test/fixtures/lead-team");
const ownerPool: Pool = {
  async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; },
  limits() { return undefined; },
  record() {},
};
type Call = (tool: string, input: object) => Promise<string>;
type Script = (name: string, t: Attempt, call: Call) => Promise<void>;

/** The shipped template with backend-lead also granted, for a non-root manager. */
function grantedTemplate(): string {
  const dir = mkdtempSync(join(tmpdir(), "lm-effort-template-"));
  cpSync(TEMPLATE, dir, { recursive: true, filter: (f) => !f.split("/").pop()!.startsWith(".") });
  const path = join(dir, "agents", "backend-lead", "agent.json");
  const agent = JSON.parse(readFileSync(path, "utf8"));
  agent.permissions = { ...agent.permissions, manageEffort: "reports" };
  writeFileSync(path, JSON.stringify(agent, null, 2) + "\n");
  return dir;
}

async function host(script: Script, opts: { home?: string; template?: string; policy?: PolicyMap } = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "lm-effort-grant-"));
  const cwd = join(home, "project");
  if (!opts.home) {
    mkdirSync(cwd, { recursive: true });
    await factoryCommand(["init", "--defaults", "--template", opts.template ?? LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  }
  const ledger = new Ledger(join(home, "ledger.db"));
  const prefs = loadDeveloperPolicy(cwd, owner.id, home, false);
  const roles = new Roles(ledger, cwd, home, undefined, { policy: prefs });
  const policy: PolicyMap = opts.policy ?? {};
  const sent: { agent: string; effort: unknown; author: string }[] = [];
  // Plain owner sessions (not Factory agents), by session id, with the agent
  // name their loop reports.
  const plainNames = new Map<string, string>();
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles,
    makeLoop(sessionId, l, broker) {
      const plainName = plainNames.get(sessionId);
      if (plainName) return new AgentLoop({
        ledger: l, sessionId, broker, policy, agent: { kind: "agent", id: plainName }, tools: [],
        provider: new FakeProvider([]), workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected attach"); }),
      });
      const role = roles.forSession(sessionId)!;
      const effortDefault = roles.effortDefault();
      let author = "";
      const adapter: Adapter = { async run(t) {
        sent.push({ agent: role.name, effort: t.effort, author });
        await script(role.name, t, (tool, input) => t.call({ id: crypto.randomUUID(), tool, input }));
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({
        owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
        route: { preferred: "claude" }, adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) }, pool: ownerPool,
      });
      const provider = { id: engine.id, authorize: (a: Principal) => engine.authorize(a),
        run: (req: Parameters<AutoEngine["run"]>[0]) => { author = req.author.id; return engine.run(req); } };
      return new AgentLoop({
        ledger: l, sessionId, provider, broker, policy, agent: { kind: "agent", id: role.name },
        factoryAgent: true, // as main.ts wires every Factory role's session
        tools: [...role.tools], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
        ...(effortDefault ? { effortDefault } : {}),
        ...localPermissions(owner.id, cwd, prefs, l, sessionId, () => new FakeProvider([]), role),
      });
    },
  });
  roles.bind(server, 0, false);
  const idle = async () => {
    for (let i = 0; i < 800; i++) {
      const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number }[];
      if (jobs.every((j) => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw new Error("agents did not go idle");
  };
  const session = (name: string) => roles.sessions.get(name)!;
  /** The owner's own chat to an agent (Factory: a queue task delivered to it). */
  const ownerSays = async (agent: string, text: string) => {
    const r = roles.ownerMessage(session(agent), owner, text);
    expect(r?.status).toBe(202);
    await idle();
  };
  /** A verified peer delivery, through the real receipt check. With ownerWords,
   *  the sender's turn carried the owner's own request (a delegation). */
  const peerSays = async (from: string, to: string, text: string, ownerWords?: string) => {
    const origin = session(from);
    const request = ownerWords
      ? ledger.append(origin, { kind: "message.user", author: owner, payload: ownerWords }) : undefined;
    const sender: Principal = { kind: "agent", id: from, agentId: origin };
    const receipt = ledger.append(origin, { kind: "ext.agent.sent", author: sender,
      payload: { target: to, targetId: session(to), text, ...(request ? { requestEventId: request.id } : {}) } });
    // Through Roles' own push, as a factory send stamps it: the job runs for the
    // initiator of the sending turn, here the owner (#489/#615).
    (roles as unknown as { push(n: string, s: Principal, t: string, o: object): number | null })
      .push(to, sender, text, { origin: from, receipt: receipt.id, initiator: { kind: "user", id: owner.id } });
    (roles as unknown as { drain(name: string): void }).drain(to);
    await idle();
  };
  /** Provision a durable worker under a manager through the real factory_spawn tool. */
  const spawn = async (parent: string, id: string) => {
    spawning.set(parent, id);
    await ownerSays(parent, "Provision worker " + id);
    spawning.delete(parent);
    expect(roles.sessions.has(id)).toBe(true);
  };
  const preferences = (agent: string) => ledger.events(session(agent))
    .filter((e) => e.kind === "ext.effort.preference").map((e) => e.payload as Record<string, unknown>);
  /** An owner chat session that is not a Factory agent, whose loop reports `name`. */
  const plain = (name: string) => {
    const id = ledger.createSession();
    plainNames.set(id, name);
    server.adopt(id);
    return id;
  };
  return {
    home, cwd, ledger, roles, server, sent, idle, session, ownerSays, peerSays, spawn, preferences, plain,
    selection: (agent: string) => server.loopFor(session(agent))!.effortSelection,
    close(keep = false) {
      server.stop();
      roles.stop();
      ledger.close();
      if (!keep) rmSync(home, { recursive: true, force: true });
    },
  };
}
// The spawn helper's request, read by every script before its own logic.
const spawning = new Map<string, string>();
async function provision(name: string, call: Call) {
  const id = spawning.get(name);
  if (!id) return false;
  const out = await call("factory_spawn", { id, name: "Worker " + id, instructions: "Implement assigned work." });
  if (!out.includes(id)) throw new Error("spawn failed: " + out);
  return true;
}
const effort = (call: Call, command: string) =>
  call("effort", { command }).catch((e: unknown) => "threw: " + (e instanceof Error ? e.message : String(e)));

test("owner-direct orchestrator: @worker and @* (nested spawned worker, new-worker default) persist across a restart and reach the next turn", async () => {
  const out: string[] = [];
  const script: Script = async (name, t, call) => {
    if (await provision(name, call)) return;
    if (name === "orchestrator" && t.prompt.includes("Factory effort")) {
      out.push(await effort(call, "/effort @* high"));
      out.push(await effort(call, "/effort @backend-lead max"));
      out.push(await effort(call, "/effort @*"));
    }
  };
  let h = await host(script);
  const ids = () => Object.fromEntries([...h.roles.sessions.entries()].sort());
  try {
    await h.spawn("backend-lead", "api-worker");
    await h.spawn("api-worker", "api-sub");
    await h.ownerSays("orchestrator", "Set the Factory effort to high, and backend-lead to max");
    expect(out[0]).toContain("Factory default for agents: high · new workers start with it");
    expect(out[0]).toContain("@api-sub · high · from the next turn");
    expect(out[1]).toContain("@backend-lead · ");
    expect(out[1]).toContain("max");
    expect(out[1]).toContain('replaced {"shared":"high"}');
    expect(out[2]).toContain("@backend-lead · max");
    expect(h.selection("api-sub")).toEqual({ value: "high", source: "agent" });
    expect(h.selection("backend-lead")).toEqual({ value: "max", source: "agent" });
    // The stored record is the owner's, not the orchestrator's; no relay on a direct turn.
    expect(h.preferences("backend-lead").at(-1)).toMatchObject({ settings: { shared: "max" }, changedBy: "owner" });
    expect(h.preferences("backend-lead").at(-1)).not.toHaveProperty("via");
    // A worker provisioned afterwards starts with the Factory default.
    await h.spawn("backend-lead", "late-worker");
    expect(h.selection("late-worker")).toMatchObject({ value: "high" });
  } catch (e) { h.close(); throw e; }
  const before = ids();
  h.close(true);
  h = await host(script, { home: h.home });
  try {
    expect(ids()).toEqual(before);
    expect(h.selection("backend-lead")).toEqual({ value: "max", source: "agent" });
    expect(h.selection("api-sub")).toEqual({ value: "high", source: "agent" });
    await h.ownerSays("backend-lead", "next turn");
    await h.ownerSays("api-sub", "next turn");
    expect(h.sent.filter((s) => s.agent === "backend-lead").at(-1)!.effort).toBe("max");
    expect(h.sent.filter((s) => s.agent === "api-sub").at(-1)!.effort).toBe("high");
  } finally { h.close(); }
}, 30000);

test("orchestrator on a verified owner-delegated assignment: same changes, recorded as the owner's via the orchestrator", async () => {
  const out: string[] = [];
  const h = await host(async (name, t, call) => {
    if (await provision(name, call)) return;
    if (name === "orchestrator" && t.prompt.includes("Raise effort")) {
      out.push(await effort(call, "/effort @* ultra"));
      out.push(await effort(call, "/effort @frontend-lead max"));
    }
  });
  try {
    await h.spawn("backend-lead", "api-worker");
    await h.peerSays("backend-lead", "orchestrator", "Raise effort as the owner asked", "Please raise effort: Factory ultra, frontend-lead max");
    expect(out[0]).toContain("Factory default for agents: ultra");
    expect(out[0]).toContain("@api-worker · ultra");
    expect(out[1]).toContain("@frontend-lead · ");
    expect(h.selection("frontend-lead")).toEqual({ value: "max", source: "agent" });
    expect(h.preferences("frontend-lead").at(-1)).toMatchObject({ changedBy: "owner", via: "orchestrator", replaced: { shared: "ultra" } });
    expect(h.preferences("api-worker").at(-1)).toMatchObject({ changedBy: "owner", via: "orchestrator", source: "factory-default" });
  } finally { h.close(); }
}, 30000);

test("a granted non-root manager sets its direct and nested reports, and nothing else", async () => {
  const template = grantedTemplate();
  const out: string[] = [];
  const h = await host(async (name, t, call) => {
    if (await provision(name, call)) return;
    if (name === "orchestrator" && t.prompt.includes("Tune your team")) {
      await call("factory_send", { to: "backend-lead", kind: "assign", text: "Tune your team's effort as the owner asked", request: "tune" });
    }
    // The assignment arrives as a typed Queue wake reference (#656); its brief stays on the queue.
    if (name === "backend-lead" && /\{"queueWake":\{[^{}]*"reason":"assign/.test(t.prompt)) {
      for (const command of ["@api-worker max", "@api-sub ultra", "@api-worker",
        "@frontend-lead high", "@orchestrator high", "@backend-lead high", "@* high", "@*", "@ghost high"])
        out.push(await effort(call, "/effort " + command));
    }
  }, { template });
  try {
    await h.spawn("backend-lead", "api-worker");
    await h.spawn("api-worker", "api-sub");
    await h.ownerSays("orchestrator", "Tune your team: api-worker max, api-sub ultra");
    expect(out).toHaveLength(9);
    expect(out[0]).toStartWith("@api-worker · ");
    expect(out[1]).toStartWith("@api-sub · ");
    expect(out[2]).toContain("max");
    expect(out[3]).toContain("not in @backend-lead's reporting tree");
    expect(out[4]).toContain("error");
    expect(out[5]).toContain("error");
    for (const refused of out.slice(6, 8)) expect(refused).toContain("Only the root coordinator holding the effort grant");
    expect(out[8]).toContain("not in @backend-lead's reporting tree");
    expect(h.selection("api-worker")).toEqual({ value: "max", source: "agent" });
    expect(h.selection("api-sub")).toEqual({ value: "ultra", source: "agent" });
    expect(h.selection("frontend-lead").source).toBe("default");
    expect(h.selection("orchestrator").source).toBe("default");
    expect(h.preferences("api-sub").at(-1)).toMatchObject({ changedBy: "owner", via: "backend-lead" });
    expect(h.roles.effortDefault()).toBeUndefined();
  } finally { h.close(); rmSync(template, { recursive: true, force: true }); }
}, 30000);

test("refusals: no grant, a revoked grant, peer-only and wake turns, guests, forged targets, explicit policy deny", async () => {
  // No grant: the shipped template grants only the orchestrator.
  const plain: string[] = [];
  let h = await host(async (name, t, call) => {
    if (name === "backend-lead") plain.push(await effort(call, "/effort @frontend-lead high"));
  });
  try {
    await h.ownerSays("backend-lead", "change effort");
    expect(plain[0]).toContain("unknown tool effort");
    expect(h.roles.effortAuthority(h.session("backend-lead"), owner)).toEqual({ refused: "@backend-lead has no effort grant" });
    expect(h.roles.effortManager(h.session("backend-lead"))).toBe(false);
    // The orchestrator: wakes, guests, peers without an owner request and spawned workers never qualify.
    const orch = h.session("orchestrator");
    for (const id of ["report:backend-lead", "timer:orchestrator", "hook:orchestrator", "watch:orchestrator", "approval:backend-lead"])
      expect(h.roles.effortAuthority(orch, { kind: "agent", id })).toMatchObject({ refused: expect.stringContaining("wake") });
    expect(h.roles.effortAuthority(orch, { kind: "user", id: "guest" })).toMatchObject({ refused: expect.any(String) });
    expect(h.roles.effortAuthority(orch, { kind: "agent", id: "backend-lead", agentId: h.session("backend-lead") }))
      .toMatchObject({ refused: "Effort changes need the owner's request" });
    const role = h.roles.forSession(orch)!;
    expect(role.gate("effort", {}, { kind: "user", id: "guest" })).toBe("deny");
    expect(role.gate("effort", {}, { kind: "agent", id: "timer:orchestrator" })).toBe("deny");
    expect(role.gate("effort", {}, owner)).toBe("allow");
    // Unrelated coordination rules still apply.
    expect(role.gate("worker_model", {}, { kind: "agent", id: "backend-lead" })).toBe("deny");
    expect(role.gate("create_agent", {}, { kind: "user", id: "guest" })).toBe("deny");
  } finally { h.close(); }

  // Granted backend-lead: peer-only and timer turns are refused; then the grant is revoked.
  const template = grantedTemplate();
  const seen: string[] = [];
  const script: Script = async (name, t, call) => {
    if (await provision(name, call)) return;
    if (name === "backend-lead") seen.push(await effort(call, "/effort @api-worker max"));
  };
  h = await host(script, { template });
  const home = h.home;
  try {
    await h.spawn("backend-lead", "api-worker");
    await h.peerSays("frontend-lead", "backend-lead", "Please set api-worker to max");
    expect(seen.at(-1)).toContain("denied");
    const timer = { kind: "agent", id: "timer:backend-lead" } as const;
    expect(h.roles.effortAuthority(h.session("backend-lead"), timer)).toMatchObject({ refused: expect.stringContaining("wake") });
    // A forged target or another identity format never resolves outside the tree.
    expect(h.roles.effortAuthority(h.session("backend-lead"), owner)).toMatchObject({ actor: "backend-lead", scope: ["api-worker"], wildcard: false });
    expect(h.selection("api-worker").source).toBe("default");
  } finally { h.close(true); }
  // Revoke: the owner sets the grant to "none" (kept by lm factory upgrade); after a restart the tool and the authority are gone.
  const instance = join(new AgentStore(home, join(home, "project")).dir, "factory", "agents", "backend-lead", "agent.json");
  const agent = JSON.parse(readFileSync(instance, "utf8"));
  agent.permissions.manageEffort = "none";
  writeFileSync(instance, JSON.stringify(agent, null, 2) + "\n");
  h = await host(script, { home });
  try {
    await h.ownerSays("backend-lead", "set api-worker to max");
    expect(seen.at(-1)).toContain("unknown tool effort");
    expect(h.roles.effortAuthority(h.session("backend-lead"), owner)).toEqual({ refused: "@backend-lead has no effort grant" });
    expect(h.selection("api-worker").source).toBe("default");
  } finally { h.close(); rmSync(template, { recursive: true, force: true }); }

  // The owner's explicit policy still decides: effort denied for everyone.
  const denied: string[] = [];
  h = await host(async (name, t, call) => {
    if (name === "orchestrator") {
      denied.push(await effort(call, "/effort @backend-lead max"));
      denied.push(await effort(call, "/effort @orchestrator high"));
      denied.push(await effort(call, "/effort @01M9RFVA3DAVVY2SM7KP2CQR10 high"));
    }
  }, { policy: { effort: { "*": "deny" } } });
  try {
    await h.ownerSays("orchestrator", "set backend-lead to max");
    for (const d of denied) expect(d).toContain("denied");
    expect(h.selection("backend-lead").source).toBe("default");
  } finally { h.close(); }

  // Without the policy, the injected and forged targets are still refused.
  const forged: string[] = [];
  h = await host(async (name, t, call) => {
    if (name === "orchestrator")
      for (const c of ["@orchestrator high", "@01M9RFVA3DAVVY2SM7KP2CQR10 high", "@ghost high", "@backend-lead high please"])
        forged.push(await effort(call, "/effort " + c));
  });
  try {
    await h.ownerSays("orchestrator", "try odd targets");
    expect(forged[0]).toContain("Specify a worker");
    expect(forged[1]).toContain("Unknown or ambiguous worker");
    expect(forged[2]).toContain("Unknown or ambiguous worker");
    expect(forged[3]).toContain("/effort");
    for (const name of ["orchestrator", "backend-lead"]) expect(h.selection(name).source).toBe("default");
  } finally { h.close(); }
}, 60000);

test("a session that is not a Factory agent is never an effort target: not written, not listed under @*", async () => {
  const out: string[] = [];
  const h = await host(async (name, t, call) => {
    if (name === "orchestrator") {
      out.push(await effort(call, "/effort @notes max"));
      out.push(await effort(call, "/effort @* high"));
    }
  });
  try {
    // An owner chat whose loop reports the name "notes", beside the Factory agents.
    const notes = h.plain("notes");
    const before = h.server.loopFor(notes)!.effortSelection;
    await h.ownerSays("orchestrator", "Set notes to max and the Factory to high");
    expect(out[0]).toContain("Unknown or ambiguous worker @notes");
    expect(out[1]).toContain("Factory default for agents: high");
    expect(out[1]).toContain("@backend-lead · high");
    expect(out[1]).not.toContain("@notes");
    expect(h.server.loopFor(notes)!.effortSelection).toEqual(before);
    expect(h.ledger.events(notes).filter((e) => e.kind === "ext.effort.preference")).toEqual([]);
  } finally { h.close(); }
});

test("after lm factory upgrade on a customized old install: delegated effort works, frontend-lead still has no prompt authority, coordination unchanged (#1432)", async () => {
  // An install from before the grant, customized by its owner: frontend-lead's editPrompts deleted.
  const home = mkdtempSync(join(tmpdir(), "lm-effort-upgrade-"));
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const instance = join(new AgentStore(home, cwd).dir, "factory");
  const file = (id: string) => join(instance, "agents", id, "agent.json");
  const edit = (id: string, change: (a: { permissions: Record<string, unknown> }) => void) => {
    const a = JSON.parse(readFileSync(file(id), "utf8"));
    change(a);
    writeFileSync(file(id), JSON.stringify(a, null, 2) + "\n");
  };
  edit("orchestrator", (a) => { delete a.permissions.manageEffort; });
  edit("frontend-lead", (a) => { delete a.permissions.editPrompts; });
  const out: string[] = [];
  const script: Script = async (name, t, call) => {
    if (name === "orchestrator") out.push(await effort(call, "/effort @frontend-lead max"));
  };
  const delegate = (h: Awaited<ReturnType<typeof host>>) =>
    h.peerSays("backend-lead", "orchestrator", "Raise frontend-lead's effort as the owner asked", "Please set frontend-lead to max");

  // Before the upgrade: an owner-delegated request cannot change effort.
  let h = await host(script, { home });
  try {
    await delegate(h);
    expect(out.at(-1)).toContain("denied");
    expect(h.selection("frontend-lead").source).toBe("default");
  } finally { h.close(true); }

  const printed: string[] = [];
  await factoryCommand(["upgrade"], undefined, (t) => printed.push(t), { root: home, cwd });
  expect(printed).toEqual(['Added orchestrator · permissions.manageEffort = "reports"', "Upgraded " + instance + ". It applies at the next lm agents start."]);
  expect(JSON.parse(readFileSync(file("frontend-lead"), "utf8")).permissions).toEqual({});

  // After a reload: the same delegated request works and is recorded as the owner's via the orchestrator.
  h = await host(script, { home });
  try {
    await delegate(h);
    expect(out.at(-1)).toContain("@frontend-lead · ");
    expect(h.selection("frontend-lead")).toEqual({ value: "max", source: "agent" });
    expect(h.preferences("frontend-lead").at(-1)).toMatchObject({ changedBy: "owner", via: "orchestrator" });
    // frontend-lead's deleted prompt grant stayed deleted: no prompt tools.
    const front = h.roles.forSession(h.session("frontend-lead"))!.tools.map((t) => t.spec.name);
    expect(front).not.toContain("factory_prompt");
    expect(front).not.toContain("factory_revise");
    // Coordination is unchanged: dispatch is there, hands-on tools are not, on a peer's turn.
    const role = h.roles.forSession(h.session("orchestrator"))!;
    expect(role.tools.map((t) => t.spec.name)).toEqual(expect.arrayContaining(["factory_send", "factory_task_create", "factory_revise"]));
    const allowed = role.turnPolicy!({ kind: "agent", id: "backend-lead", agentId: h.session("backend-lead") }, "Please run the tests", owner)!.allowed!;
    expect(["factory_send", "factory_task_create", "effort"].every((n) => allowed.has(n))).toBe(true);
    expect(["bash", "write", "edit"].some((n) => allowed.has(n))).toBe(false);
  } finally { h.close(); }
}, 30000);
