import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, checkpoint, contextProjection, coreTools, FakeProvider, hasLocalSandbox, Ledger,
  type Adapter, type Attempt, type PolicyMap,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { localPermissions } from "../src/engines";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";
import { modelRoute, switchable } from "../src/models";
import { AgentStore, workspaceId } from "../src/agentStore";
import type { MonitorStore } from "../src/monitors";
import { factoryCommand } from "../src/factoryInit";
import { opensWakes } from "./opensWakes";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const owner = { kind: "user", id: "owner" } as const;
const spec = { name: "builder", description: "Build features", instructions: "Run checks", access: "coding" };

// When launched from the shell sandbox's private temporary directory, keep
// the disposable worker database there even if Bun reports /tmp.
const fixtureDir = /\/loxomi-shell-[\w-]+$/.test(process.cwd()) ? process.cwd() : tmpdir();

// Use the host's durable inbox and full local permission path. No live
// subscriptions or listener. Shell calls are mocked unless explicitly enabled.
function host(
  engine: "claude" | "codex", run: (name: string, t: Attempt) => Promise<void>,
  home = mkdtempSync(join(fixtureDir, "lm-delegation-")),
  defaultAccess: "review" | "coding" = "review",
  realShell = false,
) {
  const root = join(home, "project");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({
    permissions: { ...(engine === "claude" ? { defaultMode: "auto" } : {}),
      ask: ["Read(ask.txt)"], deny: ["Read(private.txt)"] },
  }));
  if (engine === "codex") {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"),
      'sandbox_mode="workspace-write"\napproval_policy="on-request"\napprovals_reviewer="auto_review"');
  }
  writeFileSync(join(root, "sample.txt"), "before");
  const prefs = loadDeveloperPolicy(root, owner.id, home, false);
  const ledger = new Ledger(join(home, "ledger.db"));
  const broker = new CapabilityBroker();
  const roles = new Roles(ledger, root, home, undefined, { defaultAccess, policy: prefs });
  const policy: PolicyMap = {};
  const approvals: string[] = [];
  const reviewer = new FakeProvider([FakeProvider.text("ALLOW"), FakeProvider.text("ALLOW")]);
  const server = new HarnessServer({
    ledger, owner, broker, agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      const fake: Adapter = { async run(t) {
        await run(role.name, t);
        t.text("done");
        return { outcome: "end" };
      } };
      const provider = switchable(owner.id, choice => new AutoEngine({
        owner: owner.id, cwd: root, scope: role.name, accepts: role.accepts,
        route: modelRoute({ preferred: engine }, choice), adapters: { claude: opensWakes(fake), codex: opensWakes(fake) },
        pool: { accounts: async () => [{ name: "fake", provider: choice.provider ?? engine, tags: [] }],
          limits: () => undefined, record() {} },
      }), role.model);
      const tools = coreTools().map(tool => !realShell && tool.spec.name === "bash"
        ? { ...tool, run: async () => "shell allowed" } : tool);
      return new AgentLoop({
        ledger: l, sessionId, provider, broker, policy, agent: { kind: "agent", id: role.name }, factoryAgent: true,
        tools: [...role.tools, ...tools], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
        ...localPermissions(owner.id, root, prefs, l, sessionId, () => reviewer, role),
        onApprovalNeeded: async id => {
          approvals.push(broker.getApproval(id)!.toolCall.tool);
          broker.resolve(id, owner, "denied");
          return { resolution: "denied", resolvedBy: owner };
        },
      });
    },
  });
  roles.bind(server, 0, false);
  const manager = roles.sessions.get("orchestrator")!;
  const idle = async () => {
    for (let i = 0; i < (realShell ? 2000 : 200); i++) {
      const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number }[];
      if (jobs.every(j => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw Error("worker did not finish");
  };
  return {
    home, root, ledger, roles, server, broker, policy, reviewer, approvals, manager, idle,
    async send(text: string) {
      roles.ownerMessage(manager, owner, text);
      await idle();
    },
    close(preserve = false) {
      server.stop();
      ledger.close();
      if (!preserve) rmSync(home, { recursive: true, force: true });
    },
  };
}

test.skipIf(!hasLocalSandbox || !Bun.which("aws"))("a local AWS assignment, a separate queue reply and an owner monitor use the same CLI after restart", async () => {
  const home = mkdtempSync(join(fixtureDir, "lm-aws-delivery-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const config = join(home, "agents", workspaceId(cwd), "factory", "factory.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), aws: "local-cli" }));
  const probes: string[] = [];
  const idleAlerts: string[] = [];
  let task = 0;
  const start = () => host("claude", async (name, t) => {
    const call = (tool: string, input: object) => t.call({ tool, id: crypto.randomUUID(), input });
    // Neither simulated worker posts a result. Advancing a full hour
    // reports both open assignments back to their requesters. Do not
    // mistake a status notification for a request to run AWS again.
    if (t.wake && t.prompt.includes('"reason":"blocked"')) {
      idleAlerts.push(name);
      return;
    }
    if (name === "orchestrator") {
      if (!task) {
        task = JSON.parse(await call("factory_send", {
          to: "backend-lead", kind: "assign", text: "Check CLI", request: "assign",
        })).task;
      } else await call("factory_send", {
        to: "backend-lead", kind: "message", task, text: "Check again", request: "reply",
      });
    } else {
      await call("factory_inbox", {});
      // Use the actual CLI and sandbox. The environment marker tests profile
      // selection without opening credentials or requesting anything from AWS.
      probes.push(await call("bash", { command: 'aws --version && echo "cli-mode=$AWS_CLI_AUTO_PROMPT"' }));
      if (name === "backend-lead" && probes.length === 2) {
        // A new assignment from a reply has no direct requestEventId either.
        await call("factory_send", { to: "frontend-lead", kind: "assign", text: "Verify CLI", request: "verify" });
      }
    }
  }, home, "review", true);
  let h = start();
  try {
    await h.send("Check the local AWS CLI");
    expect(task).toBeGreaterThan(0);
    expect(h.approvals).toEqual([]);
    const now = Date.now();
    (h.roles as unknown as { monitors: MonitorStore }).monitors.create("backend-lead", owner,
      { reason: "Check CLI", every: "1h" }, now, owner);
    h.close(true);
    h = start();
    await h.send("Continue the same task");
    h.roles.tick(now + 3600000);
    await h.idle();
    expect(probes).toHaveLength(4);
    expect(idleAlerts.sort()).toEqual(["backend-lead", "orchestrator"]);
    for (const output of probes) {
      expect(output).toContain("aws-cli/");
      expect(output).toContain("cli-mode=off");
    }
    const id = h.roles.sessions.get("backend-lead")!;
    const role = h.roles.forSession(id)!;
    // Neither a copied sender identity nor a previous job remains authorized.
    for (const { author } of h.ledger.events(id).filter(e => e.kind === "message.user")) {
      expect(role.ownerContinuation(author)).toBe(false);
      expect(role.ownerContinuation({ ...author })).toBe(false);
    }
    expect(h.approvals).toEqual([]);
  } finally { h.close(); }
}, 30000);

test("workspace factory delivers real queued assignments and reports across three native sessions", async () => {
  const home = mkdtempSync(join(fixtureDir, "lm-factory-host-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const setup = () => factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, {root: home, cwd});
  await setup();
  const visits: string[] = [];
  const errors: string[] = [];
  let childTask = 0;
  let task = 0;
  let guide = "";
  let resumed = false;
  const h = host("codex", async (name, t) => {
    visits.push(name + "/" + t.account.provider);
    const call = async (tool: string, input: object) => {
      const output = await t.call({ id: crypto.randomUUID(), tool: "factory_" + tool, input });
      if (output.startsWith("denied") || output.startsWith("error")) errors.push(output);
      return output;
    };
    if (name === "orchestrator" && visits.length === 1) {
      await call("send", { to:"frontend-lead", kind:"assign", text:"Protect drafts", request:"one" });
    } else if (name === "frontend-lead" && !task) {
      task = JSON.parse(await call("inbox", {})).open[0].id;
      await call("update", { task, state:"accepted", text:"Taking this" });
      await call("spawn", { id:"draft-worker", name:"Drafts", instructions:"Preserve input" });
      await call("send", { to:"draft-worker", kind:"assign", text:"Check replay", request:"two" });
    } else if (name === "draft-worker") {
      childTask = JSON.parse(await call("inbox", {})).open[0].id;
      guide = await call("file", {name:"design-guide.md"});
      await call("update", { task: childTask, state:"accepted", text:"Checking" });
      await call("update", { task: childTask, state:"completed", text:"Tested" });
    } else if (name === "frontend-lead") {
      await call("update", {task, state:"completed", text:"Verified"});
    } else if (name === "orchestrator") {
      resumed = t.prompt.includes('"queueWake":{"task":' + task + ',"revision":') && !t.prompt.includes("Verified") &&
        (await call("task", { task })).includes("Verified");
      // The owner ordered this in chat, so they hear the end there, and LM doesn't have to ask for it (task 1433).
      await t.call({ id: crypto.randomUUID(), tool: "chat_tell", input: { text: "The draft is protected." } });
    }
  }, home);
  try {
    await h.send("Fix the draft");
    expect(errors).toEqual([]);
    expect(h.approvals).toEqual([]);
    expect(visits).toEqual(["orchestrator/codex","frontend-lead/claude","draft-worker/claude","frontend-lead/claude","orchestrator/codex"]);
    expect(guide).toContain("Keep unfinished input");
    expect(resumed).toBe(true);
    expect(h.ledger.events(h.roles.sessions.get("orchestrator")!).filter((e) => e.kind === "message.agent" && !e.internal).at(-1)?.payload).toBe("The draft is protected.");
    expect(h.roles.sessions.size).toBe(6);
    const prompt = h.roles.manage("prompt_append", {name:"frontend-lead",text:"Prefer concise labels"}) as {effective:string};
    expect(prompt.effective).toContain("Prefer concise labels");
    expect(prompt.effective).toContain("Own the experience that ships");
  } finally { h.close(); }
});

for (const engine of ["claude", "codex"] as const) {
  test(engine + " orchestrator inspects ordinary project files on a verified worker report", async () => {
    const results: Record<string, string> = {};
    const h = host(engine, async (name, t) => {
      if (name !== "orchestrator") return;
      const [kind, sender] = JSON.parse(t.prompt.split("\n").at(-1)!);
      const call = (tool: string, input: unknown) => t.call({ tool, input, id: crypto.randomUUID() });
      if (kind === "user") {
        await call("message", { to: spec.name, text: "Check the sample" });
        return;
      }
      results.sender = sender.name;
      results.read = await call("read", { path: "sample.txt" });
      results.again = await call("read", { path: "sample.txt" });
      results.list = await call("ls", { path: "." });
      results.ask = await call("read", { path: "ask.txt" });
      results.private = await call("read", { path: "private.txt" });
      results.secret = await call("read", { path: ".env" });
      results.external = await call("ls", { path: h.home });
      results.write = await call("write", { path: "sample.txt", content: "changed" });
      results.shell = await call("bash", { command: "pwd" });
    });
    try {
      h.roles.manage("create_agent", spec);
      const manager = h.roles.forSession(h.manager)!;
      const worker = h.roles.forSession(h.roles.sessions.get(spec.name)!)!;
      const access: boolean[] = [];
      let afterTurn: (() => boolean) | undefined;
      const unsubscribe = h.ledger.subscribe(e => {
        if (e.kind !== "message.user" || e.author.id !== "report:builder") return;
        access.push(manager.canInspectWorkspace(e.author), manager.canInspectWorkspace({ ...e.author }),
          worker.canInspectWorkspace(e.author));
        afterTurn = () => manager.canInspectWorkspace(e.author);
      });
      try { await h.send("Delegate the check"); } finally { unsubscribe(); }
      expect(access).toEqual([true, false, false]);
      expect(afterTurn?.()).toBe(false);
      expect(results).toMatchObject({ sender: "report:builder", read: "before", again: "before" });
      expect(results.list).toContain("sample.txt");
      for (const key of ["ask", "private", "secret", "external", "write", "shell"])
        expect(results[key], key).toContain("denied");
      expect(readFileSync(join(h.root, "sample.txt"), "utf8")).toBe("before");
      expect(h.approvals).toEqual(["read"]);
      expect(h.reviewer.requests).toHaveLength(0);
      const events = h.ledger.events(h.manager);
      const report = events.find(e => e.kind === "message.user" && e.author.id === "report:builder")!;
      expect(report.author).toMatchObject({ kind: "agent", agentId: h.roles.sessions.get(spec.name) });
      expect(events.find(e => e.kind === "approval.requested")?.payload).toMatchObject({ capability: "policy:read" });
    } finally { h.close(); }
  });

  test(engine + " owner creation and delegated work use the same local policy", async () => {
    const results: Record<string, string> = {};
    let sent = false;
    const h = host(engine, async (name, turn) => {
      const call = (tool: string, input: unknown) => turn.call({ tool, input, id: crypto.randomUUID() });
      if (name === "orchestrator") {
        if (sent) {
          results.report = await call("create_agent", { ...spec, name: "spoof" });
          return;
        }
        sent = true;
        results.created = await call("create_agent", spec);
        results.review = await call("create_agent", { ...spec, name: "reader", access: "review" });
        for (const to of ["builder", "reader"]) await call("message", { to, text: "Worker instructions" });
      } else if (name === "builder") {
        results.list = await call("ls", { path: "." });
        results.read = await call("read", { path: "sample.txt" });
        results.edit = await call("edit", { path: "sample.txt", oldText: "before", newText: "after" });
        results.shell = await call("bash", { command: "python3 -c 'print(42)'" });
        results.denied = await call("read", { path: "private.txt" });
        results.external = await call("ls", { path: join(h.root, "..") });
        results.history = await call("approval_history", {});
      } else if (name === "reader") {
        results.blocked = await call("write", { path: "blocked", content: "no" });
      }
    });
    try {
      const original = "Build the sample and check it";
      await h.send(original);
      expect(JSON.parse(results.created!).name).toBe("builder");
      expect(JSON.parse(results.review!).name).toBe("reader");
      expect(results.list).toContain("sample.txt");
      expect(results.read).toBe("before");
      expect(readFileSync(join(h.root, "sample.txt"), "utf8")).toBe("after");
      for (const key of ["denied", "external", "history", "blocked", "report"])
        expect(results[key], key).toContain("denied");
      expect(h.approvals).toEqual(hasLocalSandbox ? [] : ["bash"]);
      expect(results.shell).toContain(hasLocalSandbox ? "shell allowed" : "denied");
      const events = h.ledger.events(h.manager);
      expect(events.some(e => e.kind === "approval.requested" || e.kind === "ext.permission.review")).toBeFalse();
      // Codex workspace-write already allows the edit. Claude auto reviews it.
      expect(h.reviewer.requests).toHaveLength(Number(engine === "claude"));
      for (const request of h.reviewer.requests)
        expect(JSON.parse(request.messages[0]!.text).request).toBe(original);
      const worker = h.roles.sessions.get("builder")!;
      expect(h.ledger.events(worker).find(e => e.kind === "message.user")?.author)
        .toEqual({ kind: "agent", id: "orchestrator", agentId: h.manager });
    } finally { h.close(); }
  });
}

for (const engine of ["claude", "codex"] as const) {
  test(engine + " coding bundle defaults apply to verified assignments and preserve explicit review access", async () => {
    const outputs: string[] = [];
    let dispatched = false;
    const h = host(engine, async (name, turn) => {
      const call = (tool: string, input: unknown) => turn.call({ tool, input, id: crypto.randomUUID() });
      if (name === "orchestrator") {
        if (dispatched) return;
        dispatched = true;
        const { description, instructions } = spec;
        outputs.push(await call("create_agent", { name: "writer", description, instructions }));
        outputs.push(await call("create_agent", { name: "reader", description, instructions, access: "review" }));
        await call("message", { to: "writer", text: "Save a project file" });
      } else {
        outputs.push(turn.instructions);
        await call("write", { path: "result.txt", content: "stored" });
        outputs.push(await call("read", { path: "result.txt" }));
        outputs.push(await call("bash", { command: "git status --short" }));
        outputs.push(await call("bash", { command: "git add -- result.txt" }));
        outputs.push(await call("write", { path: ".git/config", content: "forbidden" }));
      }
    }, undefined, "coding");
    try {
      await h.send("Create two workers and have the writer save a file, check local Git status and stage the file");
      expect(JSON.parse(outputs[0]!)).toMatchObject({
        access: "coding", permissions: { git: hasLocalSandbox ? "local" : "ask" },
      });
      expect(JSON.parse(outputs[1]!)).toMatchObject({ access: "review", permissions: { files: "read-only" } });
      expect(outputs[2]).toContain("Loxomi access coding");
      expect(outputs[3]).toBe("stored");
      expect(outputs[4]).toContain(hasLocalSandbox ? "shell allowed" : "denied");
      expect(outputs[5]).toContain(hasLocalSandbox ? "shell allowed" : "denied");
      expect(outputs[6]).toContain("denied");
      expect(h.approvals).toEqual(hasLocalSandbox ? [] : ["bash", "bash"]);
      h.roles.manage("configure_agent", { name: "reader", paused: true });
      const profiles = h.roles.manage("list_agents", {}) as { name: string; access: string }[];
      expect(profiles.find(p => p.name === "reader")?.access).toBe("review");
      expect(() => h.roles.manage("create_agent", { ...spec, access: null })).toThrow();
    } finally { h.close(); }
  });
}

test("changing the coding bundle default on restart preserves existing worker access", () => {
  const first = host("codex", async () => {});
  first.roles.manage("create_agent", { ...spec, name: "reviewer", access: undefined });
  first.close(true);
  const second = host("codex", async () => {}, first.home, "coding");
  try {
    const list = second.roles.manage("list_agents", {}) as { name: string; access: string }[];
    expect(list.find(p => p.name === "orchestrator")).toMatchObject({ defaultAccess: "coding" });
    expect(list.find(p => p.name === "reviewer")).toMatchObject({ access: "review" });
    expect(second.roles.manage("create_agent", { ...spec, access: undefined })).toMatchObject({ access: "coding" });
    expect(second.roles.manage("create_agent", { ...spec, name: "inspector", access: "review" }))
      .toMatchObject({ access: "review" });
  } finally { second.close(); }
});

test("role and policy confirmations survive composition, and agent names do not confer delegation", async () => {
  const answers: string[] = [];
  let send = false;
  const h = host("codex", async (name, t) => {
    if (name === "orchestrator" && t.prompt.includes("Worker report")) return;
    const call = (tool: string, input: unknown) => t.call({ tool, input, id: crypto.randomUUID() });
    if (name === "orchestrator") {
      if (send) {
        await call("message", { to: spec.name, text: "Check a restricted file" });
        answers.push(await call("configure_agent", { name: spec.name, paused: true }));
      } else answers.push(await call("create_agent", spec));
    } else {
      answers.push(await call("read", { path: t.prompt.includes("unverified") ? "sample.txt" : "ask.txt" }));
    }
  });
  try {
    const manager = h.roles.roles.orchestrator!;
    const role = h.roles.forSession(h.manager)!;
    expect(role.gate("create_agent", spec, { kind: "user", id: "guest" })).toBe("deny");
    manager.ask.push("create_agent");
    await h.send("role confirmation");
    manager.ask.pop();
    h.policy.create_agent = { "*": "deny" };
    await h.send("explicit denial");
    h.policy.create_agent = { "*": "ask" };
    await h.send("explicit confirmation");
    expect(h.approvals).toEqual(["create_agent", "create_agent"]);
    expect(h.roles.sessions.has(spec.name)).toBeFalse();
    delete h.policy.create_agent;
    h.roles.manage("create_agent", spec);
    send = true;
    await h.send("owner job");
    expect(h.approvals.slice(2).sort()).toEqual(["configure_agent", "read"]);
    const worker = h.roles.sessions.get(spec.name)!;
    for (const id of ["orchestrator", h.manager]) {
      const before = h.ledger.events(worker).filter(e => e.kind === "message.user").length;
      await h.server.submit(worker, { kind: "agent", id }, "unverified").done;
      expect(h.ledger.events(worker).filter(e => e.kind === "message.user")).toHaveLength(before);
      expect(h.ledger.events(worker).at(-1)?.payload).toMatchObject({ stopReason: "error" });
    }
    for (const id of ["hook:builder", "timer:builder", "watch:builder"])
      await h.server.submit(worker, { kind: "agent", id }, "unverified").done;
    expect(h.approvals.slice(4)).toEqual(["read", "read", "read"]);
    expect(answers).toHaveLength(8);
    for (const answer of answers) expect(answer).toContain("denied");
    expect(h.reviewer.requests).toHaveLength(0);
  } finally { h.close(); }
});

test("a message is bound to the live dispatching session, even when the input claims another ID", async () => {
  const h = host("claude", async () => {});
  try {
    h.roles.manage("create_agent", spec);
    const worker = h.roles.sessions.get(spec.name)!;
    const dispatch = h.roles.forSession(h.manager)!.tools.find(t => t.spec.name === "message")!;
    const ctx = { author: owner, sessionId: worker, subjects: [], workspace: async () => { throw Error(); } };
    const input = { to: spec.name, text: "Inspect sample", from: "orchestrator", agentId: h.manager };
    expect(await dispatch.run(input, ctx)).toContain("denied");
    expect(await dispatch.run(input, { ...ctx, sessionId: h.manager, author: { kind: "agent", id: "orchestrator" } }))
      .toContain("denied");
    expect(h.ledger.events(h.manager).some(e => e.kind === "ext.agent.sent")).toBeFalse();
    expect(await dispatch.run({ ...input, agentId: worker }, { ...ctx, sessionId: h.manager })).toContain("submitted");
    await h.idle();
    const sent = h.ledger.events(h.manager).find(e => e.kind === "ext.agent.sent");
    expect(sent).toMatchObject({ sessionId: h.manager, author: { kind: "agent", id: "orchestrator" },
      payload: { target: spec.name, targetId: worker, text: input.text } });
    expect(h.ledger.events(worker).filter(e => e.kind === "message.user")).toHaveLength(1);
    expect(h.approvals).toEqual([]);
  } finally { h.close(); }
});

test("a restart preserves agent IDs and only authentic queued messages reach the worker", async () => {
  const first = host("codex", async () => {});
  const { manager, home, root, ledger } = first;
  first.roles.manage("create_agent", spec);
  const worker = first.roles.sessions.get(spec.name)!;
  const sender = { kind: "agent", id: "orchestrator" } as const;
  const receipt = (from: string, to: string, text: string) => ledger.append(from, {
    kind: "ext.agent.sent", author: sender, payload: { target: spec.name, targetId: to, text },
  }).id;
  const valid = receipt(manager, worker, "valid");
  const wrongId = receipt(worker, worker, "wrong sender");
  const wrongTarget = receipt(manager, manager, "wrong recipient");
  const changed = receipt(manager, worker, "original");
  first.close(true);
  const queue = new AgentStore(home, root);
  try {
    for (const [id, text] of [[wrongId, "wrong sender"], [wrongTarget, "wrong recipient"],
      [changed, "changed"], [valid, "valid"]] as const)
      queue.push(spec.name, sender, text, { origin: sender.id, receipt: id, initiator: owner });
    queue.push(spec.name, sender, "no receipt");
  } finally { queue.close(); }
  const runs: string[] = [];
  const h = host("codex", async name => { runs.push(name); }, home);
  try {
    await h.idle();
    const roster = h.roles.manage("list_agents", {}) as { name: string; agentId: string; failed: number }[];
    expect(roster.find(r => r.name === "orchestrator")?.agentId).toBe(manager);
    expect(roster.find(r => r.name === spec.name)).toMatchObject({ agentId: worker, failed: 4 });
    expect(runs).toEqual([spec.name, "orchestrator"]);
    expect(h.ledger.events(worker).filter(e => e.kind === "message.user").map(e => e.payload)).toEqual(["valid"]);
    expect(h.ledger.events(manager).filter(e => e.kind === "ext.agent.delivered").map(e => e.payload))
      .toEqual([{ target: spec.name, targetId: worker, id: valid }]);
  } finally { h.close(); }
});

for (const engine of ["claude", "codex"] as const) {
  test(engine + " every local agent can discover and message every other agent with a verified ID", async () => {
    const received: string[] = [];
    const reports: string[] = [];
    const errors: string[] = [];
    const h = host(engine, async (name, turn) => {
      const call = (tool: string, input: unknown) => turn.call({ tool, input, id: crypto.randomUUID() });
      const [kind, sender, text] = JSON.parse(turn.prompt.split("\n").at(-1)!);
      const peers = h.roles.sessions;
      if (!turn.instructions.includes(peers.get(name)!)) errors.push("missing own ID");
      if (kind === "user") {
        const directory = JSON.parse(await call("list_agents", {}));
        if (name !== "orchestrator" && directory.some((p: object) => "skill" in p || "keyFile" in p || "url" in p))
          errors.push("private directory data");
        for (const [other, id] of peers) {
          if (other === name) continue;
          if (!directory.some((p: {name: string; agentId: string}) => p.name === other && p.agentId === id))
            errors.push("missing peer");
          const to = engine === "claude" ? other : id;
          const ack = await call("message", { to, text: "from: someone else", agentId: id });
          if (!/^(submitted|queued) /.test(ack)) errors.push(ack);
        }
      } else if (sender.name.startsWith("report:")) {
        if (sender.agentId !== peers.get(sender.name.slice(7))) errors.push("incorrect report ID");
        reports.push(sender.name);
      } else {
        if (sender.agentId !== peers.get(sender.name) || text !== "from: someone else") errors.push("wrong sender");
        received.push(sender.name + " to " + name);
      }
    });
    try {
      h.roles.manage("create_agent", spec);
      h.roles.manage("create_agent", { ...spec, name: "reader", access: "review", mode: "webhook" });
      const expected: string[] = [];
      for (const [name, id] of h.roles.sessions) {
        for (const peer of h.roles.sessions.keys()) if (peer !== name) expected.push(name + " to " + peer);
        h.roles.ownerMessage(id, owner, "contact peers");
        await h.idle();
      }
      expect(errors).toEqual([]);
      expect(received.sort()).toEqual(expected.sort());
      expect(reports).toHaveLength(h.roles.sessions.size - 1);
      expect(h.approvals).toEqual([]);
      const events = h.ledger.events(h.roles.sessions.get("reader")!);
      const builder = h.roles.sessions.get("builder")!;
      const incoming = events.filter(e => e.kind === "message.user" && e.author.id === "builder");
      expect(incoming).toHaveLength(1);
      const identity = JSON.stringify({ name: "builder", agentId: builder });
      expect(checkpoint(incoming)).toContain(identity);
      expect(contextProjection(incoming)[0]?.text).toContain("builder (" + builder + ")");
      // A later turn may have compacted this message into the checkpoint.
      expect(contextProjection(events).some(m => m.text.includes(identity) ||
        m.text.includes("builder (" + builder + ")"))).toBeTrue();
    } finally { h.close(); }
  });
}

test("a peer can reply by verified ID, but cannot forward workspace authority or manage agents", async () => {
  const outcomes: string[] = [];
  const h = host("codex", async (name, turn) => {
    const call = (tool: string, input: unknown) => turn.call({ tool, input, id: crypto.randomUUID() });
    const [kind, sender, text] = JSON.parse(turn.prompt.split("\n").at(-1)!);
    if (kind === "user") {
      await call("message", { to: "builder", text: "coordinate" });
    } else if (name === "builder" && text === "coordinate") {
      await call("message", { to: "pr-reviewer", text: "question" });
    } else if (name === "pr-reviewer") {
      const peers = JSON.parse(await call("list_agents", {}));
      const from = peers.find((p: {agentId: string}) => p.agentId === sender.agentId);
      outcomes.push(from.name, await call("read", { path: "sample.txt" }));
      outcomes.push(String(turn.tools.some(tool => tool.name === "create_agent" || tool.name === "configure_agent")));
      await call("message", { to: sender.agentId, text: "answer" });
    } else if (name === "builder" && text === "answer") {
      outcomes.push(sender.name);
    }
  });
  try {
    h.roles.manage("create_agent", spec);
    await h.send("ask a peer");
    expect(h.approvals).toEqual(["read"]);
    expect(outcomes).toEqual(["builder", expect.stringContaining("denied"), "false", "pr-reviewer"]);
  } finally { h.close(); }
});

test("a verified job has no capability grant, even for capabilities owned by the dispatcher", async () => {
  let result = "";
  let sent = false;
  const h = host("claude", async (name, t) => {
    if (name === "builder") {
      result = await t.call({ tool: "read", input: { path: "sample.txt" }, id: "read" });
    } else if (!sent) {
      sent = true;
      await t.call({ tool: "message", input: { to: spec.name, text: "Inspect sample" }, id: "send" });
    }
  });
  try {
    h.roles.manage("create_agent", spec);
    h.broker.registerCapability("fs:workspace#read", owner);
    await h.send("Check sample");
    expect(result).toContain("denied");
    const events = h.ledger.events(h.roles.sessions.get(spec.name)!);
    expect(events.find(e => e.kind === "approval.requested")?.payload)
      .toMatchObject({ capability: "fs:workspace#read", owner });
    expect(h.approvals).toEqual(["read"]);
  } finally { h.close(); }
});

test("the owner can select and verify a worker model and effort before dispatch without extra approvals", async () => {
  const outputs: string[] = [];
  const h = host("claude", async (name, t) => {
    const call = (tool: string, input: unknown) => t.call({ tool, input, id: crypto.randomUUID() });
    if (name === "builder") {
      outputs.push(t.account.provider + " " + t.effort);
      outputs.push(String(t.tools.some(tool => tool.name === "worker_model" || tool.name === "effort")));
    } else if (t.prompt.includes("Worker report")) {
      outputs.push(await call("worker_model", { worker: "builder", model: "opus" }));
    } else {
      const worker = JSON.parse(await call("create_agent", spec));
      outputs.push(await call("worker_model", { worker: worker.agentId, model: "astra-6.3" }));
      outputs.push(await call("effort", { command: "/effort @builder high" }));
      outputs.push(await call("worker_model", { worker: "builder" }));
      await call("message", { to: "builder", text: "Work on it" });
    }
  });
  try {
    await h.send("Use Astra 6.3 high for builder");
    expect(h.approvals).toEqual([]);
    expect(JSON.parse(outputs[0]!)).toMatchObject({
      worker: "builder", agentId: h.roles.sessions.get("builder"), model: "astra-6.3",
    });
    expect(outputs[1]).toContain("Codex high");
    expect(outputs[2]).toBe(outputs[0]!);
    expect(outputs.slice(3, 5)).toEqual(["codex high", "false"]);
    expect(outputs[5]).toContain("denied");
    expect(h.server.loopFor(h.manager)!.sessionModel(owner)).toBe("auto");
    expect(h.server.loopFor(h.roles.sessions.get("builder")!)!.sessionModel(owner)).toBe("astra-6.3");
  } finally { h.close(); }
});

test("unknown targets, guest requests, role asks and explicit policy still protect worker models", async () => {
  const results: string[] = [];
  const h = host("codex", async (_, turn) => {
    for (const [worker, model] of [["unknown", "opus"], ["orchestrator", "opus"], ["builder", "invalid"], ["builder", "opus"]])
      results.push(await turn.call({ id: crypto.randomUUID(), tool: "worker_model", input: { worker, model } }));
  });
  try {
    h.roles.manage("create_agent", spec);
    const loop = h.server.loopFor(h.roles.sessions.get("builder")!)!;
    const role = h.roles.forSession(h.manager)!;
    expect(role.gate("worker_model", {}, { kind: "user", id: "guest" })).toBe("deny");
    expect(role.gate("effort", {}, { kind: "agent", id: "orchestrator" })).toBe("deny");
    h.policy.worker_model = { "*": "deny" };
    await h.send("denied");
    expect(results.every(x => x.includes("denied"))).toBeTrue();
    delete h.policy.worker_model;
    h.roles.roles.orchestrator!.ask.push("worker_model");
    await h.send("confirm first");
    expect(h.approvals).toHaveLength(4);
    expect(loop.sessionModel(owner)).toBe("auto");
    h.roles.roles.orchestrator!.ask.pop();
    await h.send("invalid inputs and one valid worker");
    expect(results.slice(-4, -1).every(x => x.includes("error"))).toBeTrue();
    expect(loop.sessionModel(owner)).toBe("claude-opus-5-6");
  } finally { h.close(); }
});

test("delegated automatic review sees the owner's steering without adding the worker brief", async () => {
  let sent = false;
  const h = host("claude", async (name, turn) => {
    if (name === "orchestrator" && !sent) {
      sent = true;
      h.roles.ownerMessage(h.manager, owner, "Also update the sample");
      const data = await turn.call({ id: "boundary", tool: "list_agents", input: {} });
      expect(data).not.toContain("Also update the sample");
      return;
    }
    if (name === "orchestrator") {
      // Claude receives the correction on the next input, before delegating.
      if (!turn.prompt.includes("Also update the sample")) return;
      await turn.call({ id: "work", tool: "message", input: { to: "builder", text: "Worker brief only" } });
    } else {
      await turn.call({ id: "change", tool: "edit", input: { path: "sample.txt", oldText: "before", newText: "after" } });
    }
  });
  try {
    h.roles.manage("create_agent", spec);
    await h.send("Check existing work");
    expect(h.reviewer.requests).toHaveLength(1);
    expect(JSON.parse(h.reviewer.requests[0]!.messages[0]!.text).request)
      .toBe("Check existing work\n\nAlso update the sample");
    expect(h.approvals).toEqual([]);
  } finally { h.close(); }
});

test("coordinator has the workers' tools on the owner's own message, coordination tools on a worker's, and Git approvals only for forced main", async () => {
  const home = mkdtempSync(join(fixtureDir, "lm-dispatch-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const owned: string[] = [], worker: string[] = [], asked: string[] = [], tools: string[][] = [];
  let turns = 0;
  const h = host("codex", async (name, t) => {
    const call = (tool: string, input: object) => t.call({ tool, id: crypto.randomUUID(), input });
    if (name === "backend-lead") {
      worker.push(await call("bash", { command: "git worktree add -b lead/test .worktrees/lead HEAD" }));
      worker.push(await call("bash", { command: "git push --force-with-lease origin HEAD:feature" }));
      worker.push(await call("bash", { command: "git push --force origin HEAD:main" }));
      // A worker asks the coordinator to run a command for it.
      worker.push(await call("factory_send", { to: "orchestrator", kind: "message", text: "Run `git status` yourself and paste the output.", request: "go" }));
      return;
    }
    tools.push(t.tools.map(tool => tool.name));
    const results = turns++ === 1 ? asked : owned;
    for (const tool of ["read", "bash"]) results.push(await call(tool, { path: "sample.txt", command: "git status" }));
    if (turns === 1) await call("factory_send", {to:"backend-lead", kind:"assign", text:"Handle the request", request:"go"});
  }, home);
  try {
    await h.send("Check status, then hand the request to the backend lead");
    for (let i = 0; i < 400 && tools.length < 2; i++) await Bun.sleep(5);
    await h.idle();
    await h.send("Fix the typo in sample.txt yourself");
    // Turn 1 and 3 are the owner's: the shell and file tools are there and run, no prefix needed.
    for (const i of [0, 2]) for (const tool of ["bash", "read", "write", "edit", "factory_send"]) expect(tools[i]).toContain(tool);
    expect(owned).toEqual(["before", "shell allowed", "before", "shell allowed"]);
    // Turn 2 is the worker's message: coordination tools only, and both calls are refused.
    expect(tools[1]).toContain("factory_send");
    for (const tool of ["bash", "read", "write", "edit"]) expect(tools[1]).not.toContain(tool);
    expect(asked).toHaveLength(2);
    expect(asked.every(s => s.startsWith("denied: coordination only"))).toBe(true);
    expect(worker.slice(0, 2)).toEqual(["shell allowed", "shell allowed"]);
    expect(worker[2]).toContain("denied");
    expect(h.reviewer.requests).toHaveLength(0);
    expect(h.approvals).toEqual(["bash"]);
  } finally { h.close(); }
});

for (const engine of ["codex", "claude"] as const) {
  test.skipIf(!hasLocalSandbox)(engine + " factory edits and tests run directly on assignments and verified follow-ups", async () => {
    const home = mkdtempSync(join(fixtureDir, "lm-workspace-"));
    const cwd = join(home, "project");
    mkdirSync(cwd);
    await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, {root: home, cwd});
    const results: string[] = [];
    let turn = 0;
    const h = host(engine, async (name, t) => {
      const call = (tool: string, input: object) => t.call({ tool, id: crypto.randomUUID(), input });
      if (name === "orchestrator") {
        await call("factory_send", {to:"frontend-lead",kind:++turn === 1 ? "assign" : "message",text:"Run tests",request:String(turn)});
        return;
      }
      results.push(await call("bash", {command: "cd .worktrees/frontend && sed -i '' 's/x/y/' bridge.ts && bun test 2>&1 | grep -c PASS"}));
      results.push(await call("bash", {command: "cd .worktrees/backend && python3 - <<'EOF'\nprint(42)\nEOF"}));
      results.push(await call("bash", {command: "git add sample.txt && git commit -m 'test'"}));
      await call("write", {path:"result.txt",content:"ok"});
    }, home);
    try {
      await h.send("Run a check");
      await h.send("Follow up");
      expect(results).toEqual(Array(6).fill("shell allowed"));
      expect(readFileSync(join(cwd, "result.txt"), "utf8")).toBe("ok");
      expect(h.reviewer.requests).toHaveLength(0);
      expect(h.approvals).toEqual([]);
    } finally { h.close(); }
  });
}

test("a factory reply waits out the coordinator's owner turn and arrives once in its own coordination turn", async () => {
  const home = mkdtempSync(join(fixtureDir, "lm-live-reply-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, {root: home, cwd});
  const visits: string[] = [], tools: string[][] = [];
  let notify!: () => void;
  const sent = new Promise<void>(resolve => { notify = resolve; });
  let observed: string | undefined = "unset";
  const h = host("codex", async (name, t) => {
    visits.push(name);
    const call = (tool: string, input: object) => t.call({tool, id:crypto.randomUUID(), input});
    if (name === "orchestrator") tools.push(t.tools.map(tool => tool.name));
    if (name === "orchestrator" && visits.length === 1) {
      const reply = await call("factory_send",{to:"backend-lead",kind:"assign",text:"Verify",request:"job"});
      await sent;
      JSON.parse(reply);
      await call("list_agents",{});
      // The owner's turn has the shell, so the worker's reply does not join it.
      observed = t.previewSteering?.()?.text;
    } else if (name === "backend-lead") {
      await call("factory_send",{to:"orchestrator",kind:"message",text:"Verified reply",request:"proof"});
      notify();
    }
  }, home);
  try {
    await h.send("Verify the fix");
    await h.idle();
    expect(visits).toEqual(["orchestrator","backend-lead","orchestrator"]);
    expect(observed).toBeUndefined();
    // The reply's own turn has coordination tools only.
    expect(tools[0]).toContain("bash");
    expect(tools[1]).not.toContain("bash");
    expect(tools[1]).toContain("factory_task");
    const events = h.ledger.events(h.manager);
    expect(events.filter(e => e.kind === "message.user" && e.author.kind === "agent")).toHaveLength(0);
    const wakes = events.filter(e => e.kind === "ext.queue.wake");
    expect(wakes.filter(e => (e.payload as {channel?:string}).channel === "steer")).toHaveLength(0);
    // Exactly one typed wake for the reply; the full text stays on the task.
    const replies = wakes.filter(e => JSON.stringify(e.payload).includes('"from":"backend-lead"'));
    expect(replies).toHaveLength(1);
    expect(JSON.stringify(replies[0]!.payload)).toContain('"reason":"message"');
    expect(JSON.stringify(replies[0]!.payload)).not.toContain("Verified reply");
    // A machine input: kept in the audit ledger, filtered from human surfaces.
    expect(replies[0]!.internal).toBe(true);
  } finally { h.close(); }
});

test("queued peer replies join an active job in order without consuming the next assignment", async () => {
  const home = mkdtempSync(join(fixtureDir, "lm-queued-replies-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, {root: home, cwd});
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const prompts: string[] = [];
  const sent: {task: number; revision?: number}[] = [];
  const h = host("codex", async (name, t) => {
    const call = (tool: string, input: object) => t.call({tool, id:crypto.randomUUID(), input});
    if (name === "orchestrator") {
      try {
        for (const text of ["First job", "Second job", "Reply one", "Reply two", "Last job"]) {
          sent.push(JSON.parse(await call("factory_send", {to:"frontend-lead",kind:text.startsWith("Reply") ? "message" : "assign",text,request:text})));
        }
      } finally { release(); }
    } else {
      if (!prompts.length) await waiting;
      await call("list_agents", {});
      const batch = t.previewSteering?.();
      prompts.push(t.prompt + "\n" + (batch?.text ?? ""));
      batch?.accept();
    }
  }, home);
  try {
    await h.send("Dispatch");
    expect(prompts).toHaveLength(3);
    // Every delivery is a notice: task id, revision and reason. Bodies stay on the Queue.
    const assigned = (i: number) => '"task":' + sent[i]!.task + ',"revision":1,"reason":"assigned"';
    const reply = (i: number) => '"task":' + sent[i]!.task + ',"revision":' + sent[i]!.revision + ',"reason":"message"';
    expect(prompts[0]).toContain(assigned(0));
    const order = [assigned(1), reply(2), reply(3)].map(n => prompts[1]!.indexOf(n));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(prompts[2]).toContain(assigned(4));
    expect(prompts[1]).not.toContain(assigned(4));
    for (const p of prompts) expect(p).not.toMatch(/First job|Second job|Reply one|Reply two|Last job/);
    const events = h.ledger.events(h.roles.sessions.get("frontend-lead")!);
    expect(events.filter(e => e.kind === "message.user")).toHaveLength(0);
    const inbox = events.filter(e => e.kind === "ext.queue.wake");
    expect(inbox).toHaveLength(5);
    expect(inbox.every(e => e.internal === true)).toBe(true);
  } finally { h.close(); }
});
