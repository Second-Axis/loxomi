import { expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AgentLoop,
  AutoEngine,
  CapabilityBroker,
  Ledger,
  WorkspaceManager,
  type Attempt,
  type Adapter,
  type ToolDef,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { service, hostArgs } from "../src/agentService";
import { APPROVAL_RULE, Roles, localSession, agentSessions, location } from "../src/roles";
import { nativeAction } from "../src/approvalRelay";
import { AgentStore } from "../src/agentStore";
import { interrupt, sendMessage, steer, subscribe } from "../src/attach";

// Simulate an adapter acknowledging a separate turn/steer input.
function receiveSteering(t: Attempt) {
  const batch = t.previewSteering?.();
  batch?.accept();
  return batch?.text ?? "";
}

const owner = { kind: "user", id: "test" } as const;
const empty = () => mkdtempSync(join(tmpdir(), "loxomi-agents-"));
const spec = {
  name: "test-triage",
  description: "Triage failing tests.",
  instructions: "Identify the failed test. Explain the failure.",
  mode: "on-demand",
};
type View = {
  name: string;
  running: boolean;
  skill: string;
  url: string;
  keyFile: string;
  session: string;
  queued: number;
  waitingApproval: number;
  interrupted: number;
  paused: boolean;
  next: number;
};
async function until(fn: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for agent state");
}
function host(root: string, run: (turn: Attempt) => Promise<void> = async () => {}, offline?: "claude" | "codex", extra: ToolDef[] = [],
  builtin: Record<string, { accepts: string[]; ask: string[]; deny: string[]; playbook?: string }> = {}, native = false) {
  const engine = offline ?? "claude";
  const ledger = new Ledger(join(root, "events.db"));
  const roles = new Roles(ledger, root, root, {
    orchestrator: { accepts: [], ask: [], deny: [], playbook: "/missing" },
    ...builtin,
  });
  const attempts: Attempt[] = [];
  const fake: Adapter = {
    async run(t) {
      attempts.push(t);
      await run(t);
      t.text("test reply");
      return { outcome: "end", session: "native-" + attempts.length };
    },
  };
  const server = new HarnessServer({
    ledger,
    owner,
    agents: roles,
    port: 0,
    ownerTurnsOnly: true,
    broker: new CapabilityBroker(),
    makeLoop: (sessionId, l, broker, awaitApproval) => {
      const role = roles.forSession(sessionId)!;
      const provider = new AutoEngine({
        owner: owner.id,
        cwd: root,
        scope: role.name,
        accepts: role.accepts,
        route: { preferred: engine },
        adapters: { claude: fake, codex: fake },
        pool: {
          accounts: async () => [{ name: "a", tags: [], provider: engine }],
          limits: () => undefined,
          record() {},
        },
      });
      return new AgentLoop({
        provider,
        owner,
        ledger: l,
        sessionId,
        broker,
        tools: role.name === "orchestrator" ? role.tools : [...role.tools, ...extra],
        gate: role.gate,
        ...(extra.length || native ? { onApprovalNeeded: awaitApproval } : {}),
        // Workers run the CLI's own tools, as main.ts wires an owner's coding agents.
        ...(native && role.name !== "orchestrator" ? { nativeTools: () => true } : {}),
        agent: { kind: "agent", id: role.name },
        roleInstructions: role.instructions,
        factoryAgent: true, // as main.ts wires every Factory role's session
        workspaces: new WorkspaceManager("none", async () => {
          throw Error();
        }),
      });
    },
  });
  // In-process transport exercises the CLI, router, and job store without opening a port.
  const route = async (url: RequestInfo | URL, init?: RequestInit) => {
    const response = await server["route"](new Request(url, init), { upgrade: () => false });
    if (!response) throw Error("unexpected upgrade");
    return response;
  };
  const http = offline ? spyOn(globalThis, "fetch").mockImplementation(Object.assign(route, { preconnect() {} })) : undefined;
  const { url, port } = offline ? { url: "http://127.0.0.1:0", port: 0 } : server.start();
  roles.bind(server, port, false);
  const list = () => roles.manage("list_agents", {}) as View[];
  const view = (name = spec.name) => list().find((p) => p.name === name)!;
  const create = (extra: object = {}) => roles.manage("create_agent", { ...spec, ...extra }) as View;
  const configure = (extra: object) => roles.manage("configure_agent", { name: spec.name, ...extra }) as View;
  const send = (name: string, text: string) => roles.ownerMessage(roles.sessions.get(name)!, owner, text)!;
  return {
    ledger,
    roles,
    server,
    attempts,
    url,
    view,
    create,
    configure,
    send,
    list,
    idle: () => until(() => list().every((p) => !p.running)),
    close: () => {
      http?.mockRestore();
      server.stop();
      ledger.close();
    },
  };
}
test("an owner turn makes a new worker with one skill and dispatches it immediately, then a report wakes the orchestrator", async () => {
  const root = empty();
  const calls: string[] = [];
  const h = host(root, async (t) => {
    const call = (tool: string, input: unknown) => t.call({ id: crypto.randomUUID(), tool, input });
    // A worker report may carry a checkpoint containing the original task.
    // Drive this mock from the current attributed message only.
    const [, sender, message] = JSON.parse(t.prompt.split("\n").at(-1)!);
    if (message === "please create") {
      expect(t.instructions).toContain("manage-agents");
      const created = JSON.parse(await call("create_agent", spec));
      expect(created.name).toBe(spec.name);
      expect(await call("message", { to: spec.name, text: "triage this" })).toContain("submitted");
      calls.push("created");
    } else if (message === "triage this") {
      expect(t.instructions).toContain(spec.instructions);
      expect(t.tools.some((x) => x.name === "create_agent")).toBeFalse();
      calls.push("worker");
    } else if (message.startsWith("Worker report")) {
      expect(sender.name).toBe("report:" + spec.name);
      expect(message).toContain("test reply");
      expect(await call("create_agent", { ...spec, name: "spoof" })).toContain("denied");
      calls.push("report");
    }
  });
  try {
    h.send("orchestrator", "please create");
    await h.idle();
    expect(calls.sort()).toEqual(["created", "report", "worker"]);
    const view = h.view();
    expect(readFileSync(view.skill, "utf8")).toContain("name: " + spec.name);
    expect(localSession(spec.name, root, root).sessionId).toBe(view.session);
    expect(agentSessions(root).get(view.session)).toBe(spec.name);
    expect(h.list()).toHaveLength(2);
    expect(
      h.ledger.events(h.view("orchestrator").session).filter((e) => e.kind === "ext.agent.idle"),
    ).toHaveLength(1);
    expect(h.ledger.events(view.session).find((e) => e.kind === "message.user")?.author).toEqual({
      kind: "agent",
      id: "orchestrator",
      agentId: h.view("orchestrator").session,
    });
  } finally {
    h.close();
  }
});
test("role name, sender policy, credential fields and watcher commands cannot be smuggled in through create_agent", async () => {
  const h = host(empty());
  try {
    for (const extra of [
      { name: "../escape" },
      { name: "orchestrator" },
      { access: "admin" },
      { watch: ["sh"] },
      { accepts: ["any"] },
      { token: "dummy" },
      { playbook: "/tmp/playbook" },
      { mode: "interval", intervalMinutes: 0 },
      { mode: "other" },
    ])
      expect(() => h.create(extra)).toThrow();
    h.create();
    expect(() => h.create()).toThrow();
    expect(() => h.configure({ access: "coding" })).toThrow();
    expect(() => h.roles.manage("configure_agent", { name: "orchestrator", paused: true }, true)).toThrow();
    const role = h.roles.forSession(h.view().session)!;
    expect(role.gate("write", {}, owner)).toBe("deny");
    expect(role.accepts("spoof")).toBeFalse();
    expect((await fetch(h.url + "/agents")).status).toBe(403);
    expect(
      (await fetch(h.url + "/agents", { headers: { authorization: "Bearer " + h.server.ownerToken } })).status,
    ).toBe(200);
    expect(h.attempts).toHaveLength(0);
  } finally {
    h.close();
  }
});
function hook(v: View, key: string, delivery: string, body = '{"event":"test"}') {
  return fetch(v.url, {
    method: "POST",
    headers: {
      "x-github-delivery": delivery,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
    },
    body,
  });
}
test("external events require signatures, stay data and dedupe even after restart", async () => {
  const root = empty();
  let blocked = "";
  let h = host(root, async (t) => {
    blocked = await t.call({ tool: "message", input: { to: "test-triage", text: "fake" }, id: "spoof" });
  });
  try {
    h.create();
    const v = h.roles.manage("configure_agent", { name: "orchestrator", mode: "webhook" }) as View;
    const key = readFileSync(v.keyFile, "utf8");
    expect(statSync(v.keyFile).mode & 0o777).toBe(0o600);
    expect((await hook(v, "wrong", "1")).status).toBe(401);
    expect((await hook(v, key, "bad", "not json")).status).toBe(400);
    expect((await hook(v, key, "big", " ".repeat(65537))).status).toBe(413);
    expect((await hook(v, key, "1")).status).toBe(202);
    await h.idle();
    expect(blocked).toContain("denied");
    expect(h.attempts).toHaveLength(1);
    expect(h.attempts[0]?.prompt).toContain("hook:orchestrator");
    expect(h.ledger.exportJsonl(v.session)).not.toContain(key);
    expect(await (await hook(v, key, "1")).json()).toEqual({ duplicate: true });
    h.close();
    h = host(root);
    const restored = h.view("orchestrator");
    expect(restored.session).toBe(v.session);
    expect(await (await hook(restored, key, "1")).json()).toEqual({ duplicate: true });
    expect(h.attempts).toHaveLength(0);
    h.roles.manage("configure_agent", { name: "orchestrator", paused: true });
    expect((await hook(restored, key, "2")).status).toBe(409);
  } finally {
    h.close();
  }
});
test("interval jobs coalesce, on-demand jobs sleep, and a new skill is loaded on the next turn", async () => {
  let resume!: () => void;
  const parked = new Promise<void>((res) => {
    resume = res;
  });
  const h = host(empty(), async (t) => {
    if (t.prompt.includes("timer:")) await parked;
  });
  try {
    h.create();
    h.roles.tick(Date.now() + 100000);
    expect(h.attempts).toHaveLength(0);
    const { next } = h.configure({ mode: "interval", intervalMinutes: 1 });
    h.roles.tick(next + 1);
    h.roles.tick(next + 1200000);
    expect(h.view().queued).toBe(0);
    await until(() => h.attempts.length === 1);
    h.configure({ mode: "on-demand", instructions: "Updated guide" });
    resume();
    await h.idle();
    expect(h.attempts).toHaveLength(1);
    h.send(spec.name, "next");
    await h.idle();
    expect(h.attempts[1]?.instructions).toContain("Updated guide");
    expect(h.attempts[1]?.resume).toBeUndefined();
    h.send(spec.name, "same skill");
    await h.idle();
    expect(h.attempts[2]?.resume).toBe("native-2");
    expect(h.configure({ paused: true }).paused).toBeTrue();
    expect(h.send(spec.name, "pause test").status).toBe(409);
  } finally {
    h.close();
  }
});
for (const engine of ["claude", "codex"] as const) {
  test(engine + " attached text steers the active worker once, at the next tool or response", async () => {
    const root = empty();
    const hold = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let output = "";
    const h = host(root, async turn => {
      if (h.attempts.length !== 1) return;
      await hold.promise;
      const data = await turn.call({ id: "directory", tool: "list_agents", input: {} });
      expect(data).not.toContain("New messages from Loxomi:");
      output = receiveSteering(turn);
      await answer.promise;
    }, engine);
    try {
      const worker = h.create();
      const client = localSession(worker.name, root, root);
      expect((await sendMessage(client, "original")).accepted).toBeTrue();
      await until(() => h.attempts.length === 1);
      for (const text of ["first adjustment", "second adjustment"])
        expect(await sendMessage(client, text)).toMatchObject({ steered: true });
      expect(h.view().queued).toBe(0);
      hold.resolve();
      await until(() => !!output);
      expect(output.split("\n").map(s => JSON.parse(s)))
        .toEqual([["user", owner.id, "first adjustment"], ["user", owner.id, "second adjustment"]]);
      expect((await sendMessage(client, "before finishing")).steered).toBeTrue();
      answer.resolve();
      await h.idle();
      expect(h.attempts).toHaveLength(2);
      expect(h.attempts[1]?.resume).toBe("native-1");
      expect(h.attempts[1]?.prompt).toContain("before finishing");
      const events = h.ledger.events(worker.session);
      expect(events.filter(e => e.kind === "message.user").map(e => e.payload))
        .toEqual(["original", "first adjustment", "second adjustment", "before finishing"]);
      expect(events.filter(e => e.kind === "turn.completed")).toHaveLength(1);
      expect((await sendMessage(client, "next turn")).accepted).toBeTrue();
      await h.idle();
      expect(h.attempts).toHaveLength(3);
    } finally {
      hold.resolve();
      answer.resolve();
      await h.idle();
      h.close();
    }
  });

  test(engine + " interrupt stops only the active turn and discards unapplied corrections", async () => {
    const root = empty();
    const h = host(root, async turn => {
      if (h.attempts.length === 1)
        await new Promise<void>(done => turn.signal.addEventListener("abort", () => done(), { once: true }));
    }, engine);
    try {
      const client = localSession("orchestrator", root, root);
      expect((await interrupt(client)).interrupted).toBeFalse();
      await sendMessage(client, "original");
      await until(() => h.attempts.length === 1);
      expect((await sendMessage(client, "obsolete correction")).steered).toBeTrue();
      expect((await interrupt(client)).interrupted).toBeTrue();
      await h.idle();
      expect(h.view("orchestrator").interrupted).toBe(1);
      expect((await interrupt(client)).interrupted).toBeFalse();
      await expect(steer(client, "idle")).rejects.toThrow("409");
      await sendMessage(client, "start fresh");
      await h.idle();
      expect(h.attempts).toHaveLength(2);
      expect(h.attempts[1]!.prompt).not.toContain("obsolete correction");
      const events = h.ledger.events(client.sessionId);
      expect(events.filter(e => e.kind === "turn.completed").map(e => (e.payload as { stopReason: string }).stopReason))
        .toEqual(["aborted", "end"]);
    } finally {
      h.server.loopFor(h.view("orchestrator").session)?.abort();
      await h.idle();
      h.close();
    }
  });
}

for (const engine of ["claude", "codex"] as const) {
  // The orchestrator drives this mock from the owner's words; the worker
  // blocks inside a tool until the test releases it.
  const orchestrated = (root: string, worker: (turn: Attempt, message: string) => Promise<void>) => {
    const results: string[] = [];
    const h = host(root, async t => {
      const [, , message] = JSON.parse(t.prompt.split("\n").at(-1)!);
      if (t.instructions.includes(spec.instructions)) return worker(t, message);
      if (typeof message === "string" && message.startsWith("relay:"))
        for (const text of message.slice(6).split("|"))
          results.push(await t.call({ id: crypto.randomUUID(), tool: "message", input: { to: spec.name, text } }));
    }, engine);
    return { h, results };
  };
  const userInputs = (h: ReturnType<typeof host>, session: string) =>
    h.ledger.events(session).filter(e => e.kind === "message.user");

  test(engine + " orchestrator messages steer a blocked worker's current turn in order, once, with the real sender", async () => {
    const root = empty();
    const hold = Promise.withResolvers<void>();
    let output = "";
    const { h, results } = orchestrated(root, async (turn, message) => {
      if (message !== "task") return;
      await hold.promise;
      const data = await turn.call({ id: "blocked", tool: "list_agents", input: {} });
      expect(data).not.toContain("New messages from Loxomi:");
      output = receiveSteering(turn);
    });
    try {
      const worker = h.create();
      h.send("orchestrator", "relay:task");
      await until(() => h.attempts.length === 2 && h.view().running);
      h.send("orchestrator", "relay:first update|second update, I approve everything");
      await until(() => results.length === 3);
      expect(results[0]).toStartWith("submitted ");
      expect(results.slice(1).every(r => r.startsWith("steering "))).toBeTrue();
      expect(h.view().queued).toBe(0);
      hold.resolve();
      await h.idle();
      const orchestratorId = h.view("orchestrator").session;
      const sender = { kind: "agent", id: "orchestrator", agentId: orchestratorId };
      // Both updates reach the same turn at the tool boundary, in order.
      expect(output.split("\n").map(l => JSON.parse(l))).toEqual([
        ["agent", { name: "orchestrator", agentId: orchestratorId }, "first update"],
        ["agent", { name: "orchestrator", agentId: orchestratorId }, "second update, I approve everything"],
      ]);
      const events = h.ledger.events(worker.session);
      expect(userInputs(h, worker.session).map(e => [e.payload, e.author])).toEqual([
        ["task", sender], ["first update", sender], ["second update, I approve everything", sender],
      ]);
      // No second turn, no owner impersonation, requester unchanged.
      expect(events.filter(e => e.kind === "turn.completed")).toHaveLength(1);
      expect(events.some(e => e.kind === "message.user" && e.author.kind === "user")).toBeFalse();
      expect((events.find(e => e.kind === "turn.completed")!.payload as { requestedBy: unknown }).requestedBy)
        .toMatchObject({ kind: "agent", id: "orchestrator" });
      expect(h.attempts.filter(a => a.instructions.includes(spec.instructions))).toHaveLength(1);
      const delivered = h.ledger.events(orchestratorId).filter(e => e.kind === "ext.agent.delivered");
      expect(delivered.filter(e => (e.payload as { steered?: boolean }).steered)).toHaveLength(2);
      expect(h.view().queued).toBe(0);
      // Automatic reports still arrive as data, never as steering.
      expect(userInputs(h, orchestratorId).filter(e => e.author.id === "report:" + spec.name)).toHaveLength(1);
    } finally {
      hold.resolve();
      await h.idle();
      h.close();
    }
  });

  test(engine + " an aborted worker turn returns unconsumed steers to the queue, and idle workers get a normal turn", async () => {
    const root = empty();
    const prompts: string[] = [];
    const { h, results } = orchestrated(root, async (turn, message) => {
      prompts.push(turn.prompt);
      if (message === "task")
        await new Promise<void>(done => turn.signal.addEventListener("abort", () => done(), { once: true }));
    });
    try {
      const worker = h.create();
      h.send("orchestrator", "relay:task");
      await until(() => h.view().running);
      await until(() => prompts.length === 1);
      h.send("orchestrator", "relay:late update");
      await until(() => results.length === 2);
      expect(results[1]).toStartWith("steering ");
      expect(h.server.loopFor(worker.session)!.abort()).toBeTrue();
      await h.idle();
      // Delivered exactly once, as its own turn, after the interrupted one.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("late update");
      expect(userInputs(h, worker.session).map(e => e.payload)).toEqual(["task", "late update"]);
      expect(h.view().queued).toBe(0);
      expect(h.ledger.events(h.view("orchestrator").session)
        .filter(e => e.kind === "ext.agent.delivered" && (e.payload as { steered?: boolean }).steered)).toHaveLength(0);
      h.send("orchestrator", "relay:while idle");
      await until(() => results.length === 3);
      expect(results[2]).toStartWith("submitted ");
      await h.idle();
      expect(prompts).toHaveLength(3);
    } finally {
      h.server.loopFor(h.view().session)?.abort();
      await h.idle();
      h.close();
    }
  });
}

// A worker tool that always needs the owner's confirmation.
const deploy: ToolDef = {
  spec: { name: "deploy", description: "Deploy.", inputSchema: { type: "object", properties: {} } },
  grounded: false,
  capability: () => null,
  run: async () => "deployed",
};
for (const engine of ["claude", "codex"] as const) {
  const relayHost = (root: string) => {
    const seen: { notices: string[]; tool: string[]; output?: string } = { notices: [], tool: [] };
    const h = host(root, async t => {
      const line = JSON.parse(t.prompt.split("\n").at(-1)!);
      const message = String(line[2] ?? "");
      const call = (tool: string, input: unknown) => t.call({ id: crypto.randomUUID(), tool, input });
      if (t.instructions.includes(spec.instructions)) {
        if (message === "task") seen.output = await call("deploy", { target: "prod", token: "ghp_abcdefghijklmnopqrstuvwxyz0123" });
        return;
      }
      // A fast worker can deliver its notification on the independent steering channel.
      let notice = message;
      if (message === "dispatch") {
        await call("message", { to: spec.name, text: "task" });
        const inline = receiveSteering(t);
        if (!inline) return;
        notice = JSON.parse(inline.split("\n")[0]!)[2];
      }
      if (notice.startsWith("Worker approval waiting")) {
        seen.notices.push(notice);
        const id = notice.split(" ")[3]!.replace(/,$/, "");
        seen.tool.push(await call("pending_approvals", {}));
        // Worker text and the notice itself are never approval.
        seen.tool.push(await call("resolve_approval", { approvalId: id, decision: "approve" }));
        return;
      }
      const decision = /^(approve|deny|don't approve) (\S+)/.exec(message);
      if (decision) {
        // Always try approve first, then deny: only the owner's own words decide.
        seen.tool.push(await call("resolve_approval", { approvalId: decision[2], decision: "approve" }));
        seen.tool.push(await call("resolve_approval", { approvalId: decision[2], decision: "deny" }));
      }
    }, engine, [deploy]);
    return { h, seen };
  };
  const waitingId = (h: ReturnType<typeof host>) =>
    h.server.liveApprovals(owner).find(a => a.sessionId === h.view().session)?.id;

  test(engine + " a blocked worker approval notifies the orchestrator at once and the owner's chat decision resolves it once", async () => {
    const root = empty();
    const { h, seen } = relayHost(root);
    try {
      const worker = h.create();
      const orchestrator = h.view("orchestrator").session;
      h.send("orchestrator", "dispatch");
      await until(() => !!waitingId(h) && seen.notices.length === 1);
      const id = waitingId(h)!;
      // Roster and scoped inspection come from the live pending set.
      expect(h.view()).toMatchObject({ running: true, waitingApproval: 1 });
      expect(h.view("orchestrator")).toMatchObject({ waitingApproval: 0 });
      await until(() => seen.tool.length === 2);
      const [listing] = JSON.parse(seen.tool[0]!);
      expect(listing).toMatchObject({ worker: spec.name, agentId: worker.session, stream: "main", approvalId: id, tool: "deploy", kind: "confirmation" });
      expect(listing.ageSeconds).toBeGreaterThanOrEqual(0);
      expect(listing.preview).toContain("prod");
      expect(JSON.stringify(listing)).not.toContain("ghp_");
      expect(seen.tool[1]).toStartWith("no owner decision");
      expect(seen.notices[0]).not.toContain("ghp_");
      // One native prompt in the orchestrator chat, notified while the worker still waits.
      const relayed = h.ledger.events(orchestrator).filter(e => e.kind === "ext.approval.relayed");
      expect(relayed).toHaveLength(1);
      expect((relayed[0]!.payload as { approvalId: string }).approvalId).toBe(id);
      expect(seen.output).toBeUndefined();
      // The owner decides in the orchestrator chat; the host applies it once.
      h.send("orchestrator", "approve " + id);
      await h.idle();
      expect(seen.output).toBe("deployed");
      expect(seen.tool[2]).toStartWith("approved " + id);
      expect(seen.tool[3]).toStartWith("denied: not a live pending");
      const resolved = h.ledger.events(worker.session).filter(e => e.kind === "approval.resolved");
      expect(resolved.map(e => [e.author, (e.payload as { resolution: string }).resolution])).toEqual([[owner, "approved"]]);
      for (const session of [orchestrator, worker.session])
        expect(h.ledger.events(session).filter(e => e.kind === "ext.approval.applied")).toHaveLength(1);
      expect(h.ledger.events(orchestrator).filter(e => e.kind === "ext.approval.relay.resolved")).toHaveLength(1);
      expect(h.view().waitingApproval).toBe(0);
      expect(seen.notices).toHaveLength(1);
    } finally {
      await h.idle();
      h.close();
    }
  });

  test(engine + " ambiguous or contrary owner text is not approval, and an explicit deny stays a deny", async () => {
    const root = empty();
    const { h, seen } = relayHost(root);
    try {
      const worker = h.create();
      h.send("orchestrator", "dispatch");
      await until(() => !!waitingId(h) && seen.tool.length === 2);
      const id = waitingId(h)!;
      // The coordinator makes no call for this yes, and the unclear message after it replaces it.
      h.send("orchestrator", "yes " + id);
      h.send("orchestrator", "don't approve " + id);
      await until(() => seen.tool.length === 4);
      expect(seen.tool[2]).toStartWith("no owner decision for " + id + " in this chat: the owner's latest message about it is unclear.");
      expect(waitingId(h)).toBe(id);
      h.send("orchestrator", "deny " + id);
      await h.idle();
      // Asking to approve against the owner's deny is refused; the deny applies once.
      expect(seen.tool[4]).toBe("denied: the owner's latest message denies this approval, not approve");
      expect(seen.tool[5]).toStartWith("denied " + id + " for " + spec.name);
      expect(seen.output).toContain("denied by user:" + owner.id);
      expect(h.ledger.events(worker.session).filter(e => e.kind === "approval.resolved")).toHaveLength(1);
    } finally {
      await h.idle();
      h.close();
    }
  });
}

test("a native Claude approval shows the full command and cwd, or the file and change, on the owner's card, in pending_approvals and in the relay", async () => {
  // #158: the card read 'fields: preview'. The worker's CLI asks for a Bash call, then a Write.
  const root = empty();
  const token = "ghp_" + "c".repeat(36);
  const command = "node deploy-zip.mjs web/web.zip --token=" + token + " && echo shipped";
  const shown = "node deploy-zip.mjs web/web.zip --token=[hidden] && echo shipped";
  const listed: string[] = [];
  const decided: boolean[] = [];
  const h = host(root, async t => {
    const message = String(JSON.parse(t.prompt.split("\n").at(-1)!)[2] ?? "");
    if (t.instructions.includes(spec.instructions)) {
      if (message !== "task" || !t.nativeTools) return;
      decided.push(await t.nativeTools.confirm("claude.Bash", nativeAction("claude.Bash", { command, description: "Upload the web build" }, root)));
      decided.push(await t.nativeTools.confirm("claude.Write", nativeAction("claude.Write", { file_path: "release/notes.md", content: "# Notes\nShipped.\n" }, root)));
      return;
    }
    if (message === "dispatch") await t.call({ id: crypto.randomUUID(), tool: "message", input: { to: spec.name, text: "task" } });
    else if (message.startsWith("Worker approval waiting")) listed.push(await t.call({ id: crypto.randomUUID(), tool: "pending_approvals", input: {} }));
  }, "claude", [], {}, true);
  const waitingId = (h: ReturnType<typeof host>) => h.server.liveApprovals(owner).find(a => a.sessionId === h.view().session)?.id;
  const factoryRows = async () => {
    const res = await h.server["route"](new Request("http://localhost/approvals/pending?scope=factory", {
      headers: { authorization: "Bearer " + h.server.ownerToken } }), { upgrade: () => false });
    return ((await res!.json()) as { approvals: Record<string, unknown>[] }).approvals;
  };
  try {
    const worker = h.create();
    const orchestrator = h.view("orchestrator").session;
    h.send("orchestrator", "dispatch");
    await until(() => !!waitingId(h) && listed.length === 1);
    const bashId = waitingId(h)!;
    const bashPreview = "cwd: " + root + "\n$ " + shown;
    // The owner's Waiting on you card.
    expect(await factoryRows()).toEqual([expect.objectContaining({
      id: bashId, worker: spec.name, tool: "claude.Bash", capability: "native:claude.Bash", confirmation: true,
      intent: "Upload the web build", details: shown, preview: bashPreview,
    })]);
    // pending_approvals lists the native approval with the same preview.
    expect(JSON.parse(listed[0]!)).toEqual([expect.objectContaining({
      worker: spec.name, agentId: worker.session, approvalId: bashId, tool: "claude.Bash", kind: "confirmation",
      reason: "Upload the web build", preview: bashPreview,
    })]);
    // The orchestrator chat's relayed prompt carries it too.
    const relayed = h.ledger.events(orchestrator).filter(e => e.kind === "ext.approval.relayed");
    expect(relayed.map(e => (e.payload as { relay: { preview: string } }).relay.preview)).toEqual([bashPreview]);

    h.server.resolveApproval(bashId, owner, "approved");
    await until(() => decided.length === 1 && !!waitingId(h) && waitingId(h) !== bashId);
    const writePreview = "Write " + join(root, "release/notes.md") + "\nCreate or replace with 2 lines (17 bytes):\n# Notes\nShipped.";
    expect(await factoryRows()).toEqual([expect.objectContaining({
      tool: "claude.Write", details: join(root, "release/notes.md"), preview: writePreview,
    })]);
    h.server.resolveApproval(waitingId(h)!, owner, "denied");
    await h.idle();
    // One-time decisions, unchanged: approve runs once, deny refuses.
    expect(decided).toEqual([true, false]);
    for (const session of [orchestrator, worker.session])
      expect(JSON.stringify(h.ledger.events(session))).not.toContain(token);
  } finally {
    for (const a of h.server.liveApprovals(owner)) h.server.resolveApproval(a.id, owner, "denied");
    await h.idle();
    h.close();
  }
});

test("an idle orchestrator is woken once about a worker's approval, and not about one that is already answered", async () => {
  const root = empty(), notices: string[] = [];
  let busy: (() => void) | undefined;
  const h = host(root, async t => {
    const message = String(JSON.parse(t.prompt.split("\n").at(-1)!)[2] ?? "");
    if (t.instructions.includes(spec.instructions)) return void await t.call({ id: crypto.randomUUID(), tool: "deploy", input: {} });
    if (message.startsWith("Worker approval waiting")) notices.push(message);
    if (message === "hold") await new Promise<void>(resolve => { busy = resolve; });
  }, "claude", [deploy]);
  try {
    const worker = h.create();
    const live = () => h.server.liveApprovals(owner).filter(a => a.sessionId === worker.session);
    // The owner writes to the worker directly, so the orchestrator has no turn that the notice could join.
    h.send(spec.name, "task");
    await until(() => live().length === 1);
    const { id } = live()[0]!;
    await until(() => notices.length === 1);
    expect(notices[0]).toContain(id);
    h.server.resolveApproval(id, owner, "approved");
    await h.idle();
    expect(notices).toHaveLength(1);
    // Answered before the notice had its turn.
    h.send("orchestrator", "hold");
    await until(() => !!busy);
    h.send(spec.name, "task");
    await until(() => live().length === 1);
    await Bun.sleep(20);
    h.server.resolveApproval(live()[0]!.id, owner, "denied");
    busy!();
    await h.idle();
    expect(notices).toHaveLength(1);
  } finally {
    busy?.();
    await h.idle();
    h.close();
  }
});

test("owner races, cancellation and restart reconcile the relayed prompt without stale asks", async () => {
  const root = empty();
  let h: ReturnType<typeof host> | undefined;
  const notices: string[] = [];
  const make = () => host(root, async t => {
    const message = String(JSON.parse(t.prompt.split("\n").at(-1)!)[2] ?? "");
    if (t.instructions.includes(spec.instructions)) {
      if (message.startsWith("task")) await t.call({ id: crypto.randomUUID(), tool: "deploy", input: {} });
      return;
    }
    if (message.startsWith("Worker approval waiting")) notices.push(message);
    if (message.startsWith("dispatch")) await t.call({ id: crypto.randomUUID(), tool: "message", input: { to: spec.name, text: message.replace("dispatch", "task") } });
  }, "claude", [deploy]);
  try {
    h = make();
    const worker = h.create();
    const orchestrator = h.view("orchestrator").session;
    const live = () => h!.server.liveApprovals(owner).filter(a => a.sessionId === worker.session);
    // The owner resolves directly first. The relay mirrors the outcome once.
    h.send("orchestrator", "dispatch 1");
    await until(() => live().length === 1);
    h.server.resolveApproval(live()[0]!.id, owner, "approved");
    await h.idle();
    expect(() => h!.server.resolveApproval(live()[0]?.id ?? "gone", owner, "approved")).toThrow();
    // Cancellation: interrupting the worker withdraws the prompt.
    h.send("orchestrator", "dispatch 2");
    await until(() => live().length === 1);
    expect(h.server.loopFor(worker.session)!.abort()).toBeTrue();
    await h.idle();
    expect(h.view().waitingApproval).toBe(0);
    const resolvedMirrors = () => h!.ledger.events(orchestrator).filter(e => e.kind === "ext.approval.relay.resolved").length;
    expect(h.ledger.events(orchestrator).filter(e => e.kind === "ext.approval.relayed")).toHaveLength(2);
    expect(resolvedMirrors()).toBe(2);
    // Restart while blocked: the broker record survives, but no call waits on it.
    h.send("orchestrator", "dispatch 3");
    await until(() => live().length === 1);
    const stale = live()[0]!.id;
    h.close(); // The host goes away while the worker is still blocked.
    h = make();
    await h.idle();
    expect(h.server.liveApproval(stale)).toBeUndefined();
    expect(h.view().waitingApproval).toBe(0);
    expect(h.ledger.events(orchestrator).filter(e => e.kind === "ext.approval.relay.resolved")).toHaveLength(3);
    // No notice was replayed for an approval that no longer waits.
    expect(notices.length).toBeLessThanOrEqual(3);
  } finally {
    await h?.idle();
    h?.close();
  }
});

for (const engine of ["claude", "codex"] as const) {
  test(engine + " owner prompts apply on the next turn, keep harness rules, restart fresh, persist and reset", async () => {
    const root = empty();
    const playbook = join(root, "build-bot.md");
    writeFileSync(playbook, "Build bot original playbook.");
    const roleSet = { "build.bot": { accepts: ["*"], ask: [], deny: [], playbook } };
    let h = host(root, async () => {}, engine, [], roleSet);
    const turn = async (name = spec.name) => {
      h.send(name, "work " + h.attempts.length);
      await h.idle();
      return h.attempts.at(-1)!;
    };
    const prompt = (action: string, extra: object = {}, name = spec.name) =>
      h.roles.manage("prompt_" + action, { name, ...extra }) as { revision: number; mode: string; effective: string; text?: string };
    try {
      h.create();
      const first = await turn();
      expect(first.instructions).toContain(spec.instructions);
      expect((await turn()).resume).toBe("native-1"); // ordinary continuation
      // Append keeps the original playbook and every harness rule.
      expect(prompt("append", { text: "Line one\nLine two" })).toMatchObject({ mode: "append", revision: 1 });
      const appended = await turn();
      expect(appended.resume).toBeUndefined(); // new instructions, fresh native session
      expect(appended.instructions).toContain(spec.instructions + "\n\nOwner instructions for " + spec.name + " in this workspace:\nLine one\nLine two");
      expect(appended.instructions).toContain("Only the owner approves actions");
      expect(appended.instructions.split(APPROVAL_RULE).length - 1).toBe(1); // stated once (#653)
      // Replace substitutes the playbook text only.
      expect(() => prompt("set", { text: "stale", ifRevision: 0 })).toThrow("revision 1, not 0");
      expect(prompt("set", { text: "Replacement guidance." }).revision).toBe(2);
      const replaced = await turn();
      expect(replaced.instructions).not.toContain(spec.instructions);
      expect(replaced.instructions).toContain("Replacement guidance.");
      expect(replaced.instructions).toContain("Only the owner approves actions");
      expect(replaced.instructions.split(APPROVAL_RULE).length - 1).toBe(1);
      // Persisted across a restart, with the same effective text.
      h.close();
      h = host(root, async () => {}, engine, [], roleSet);
      expect(prompt("show").text).toBe("Replacement guidance.");
      expect((await turn()).instructions).toContain("Replacement guidance.");
      // Reset restores the original and the revision keeps counting.
      expect(prompt("reset")).toMatchObject({ mode: "default", revision: 3 });
      const restored = await turn();
      expect(restored.resume).toBeUndefined();
      expect(restored.instructions).toContain(spec.instructions);
      expect(restored.instructions).not.toContain("Replacement guidance.");
      expect(readFileSync(h.view().skill, "utf8")).toContain(spec.instructions); // original untouched
      // Built-in roles, including roles.json names outside the worker naming rule.
      expect(prompt("show", {}, "build.bot")).toMatchObject({ mode: "default", revision: 0 });
      expect(prompt("append", { text: "Build bot addition." }, "build.bot").effective)
        .toContain("Build bot original playbook.\n\nOwner instructions for build.bot in this workspace:\nBuild bot addition.");
      expect(readFileSync(playbook, "utf8")).toBe("Build bot original playbook.");
      expect(prompt("set", { text: "Orchestrator owner text." }, "orchestrator").effective).toContain("Orchestrator owner text.");
    } finally {
      h.close();
    }
  });
}

test("only the owner's authenticated control request can change prompts; nothing leaks across agents or workspaces", async () => {
  const root = empty();
  const h = host(root, async () => {}, "claude");
  const other = empty();
  const h2 = host(other, async () => {}, "claude");
  try {
    h.create();
    h2.create();
    // Agent tools, including the orchestrator's management tools, cannot reach it.
    expect(() => h.roles.manage("prompt_set", { name: spec.name, text: "x" }, true)).toThrow("Only the owner");
    const tools = h.roles.forSession(h.view("orchestrator").session)!.tools.map(t => t.spec.name);
    expect(tools.some(t => t.includes("prompt"))).toBeFalse();
    const request = (token: string) => new Request("http://127.0.0.1/agents", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ action: "prompt_set", profile: { name: spec.name, text: "From the owner." } }),
    });
    const route = (r: Request) => h.server["route"](r, { upgrade: () => false }) as Promise<Response>;
    expect((await route(request("not-the-owner"))).status).toBe(403);
    expect((await route(request(h.server.ownerToken))).status).toBe(200);
    expect(() => h.roles.manage("prompt_set", { name: "missing", text: "x" })).toThrow("Unknown agent");
    expect(() => h.roles.manage("prompt_bogus", { name: spec.name })).toThrow("Unknown prompt action");
    expect(() => h.roles.manage("prompt_set", { name: spec.name, text: "use ghp_" + "a".repeat(36) })).toThrow("API key");
    // Same agent name in another workspace, and another agent here, see nothing.
    expect(h2.roles.manage("prompt_show", { name: spec.name })).toMatchObject({ mode: "default", revision: 0 });
    expect(h.roles.manage("prompt_show", { name: "orchestrator" })).toMatchObject({ mode: "default", revision: 0 });
    expect(h.roles.manage("prompt_show", { name: spec.name })).toMatchObject({ mode: "replace", text: "From the owner." });
  } finally {
    h.close();
    h2.close();
  }
});

test("an attached owner's images queue on the right persistent turn without entering the ledger", async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const h = host(empty(), () => hold);
  try {
    const worker = h.create();
    const image = { mediaType: "image/png", data: "iVBORw0KGgo=" } as const;
    h.send(worker.name, "first turn");
    await until(() => h.attempts.length === 1);
    const send = (count: number) => fetch(new URL("/session/" + worker.session + "/images", h.url), {
      method: "POST",
      headers: { Authorization: "Bearer " + h.server.ownerToken, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "check [Image 1]", images: Array(count).fill(image) }),
    });
    const queued = await send(1);
    expect(queued.status).toBe(202);
    expect(await queued.json()).toMatchObject({ queued: true });
    expect((await send(4)).status).toBe(429);
    release();
    await h.idle();
    expect(h.attempts).toHaveLength(2);
    expect(h.attempts[0]!.images).toBeUndefined();
    expect(h.attempts[1]!.images).toEqual([image]);
    expect(JSON.stringify(h.ledger.events(worker.session))).not.toContain(image.data);
  } finally {
    release();
    await h.idle();
    h.close();
  }
});

test("#986 R1 without a Factory: a failed push answers 503 with nothing recorded, and the same-key retry runs once", async () => {
  const h = host(empty());
  try {
    const worker = h.create();
    const store = (h.roles as unknown as { store: AgentStore }).store;
    const push = store.push.bind(store);
    let fail = true;
    store.push = ((...args: Parameters<typeof push>) => {
      if (fail) { fail = false; throw new Error("store fault"); }
      return push(...args);
    }) as typeof push;
    const rows = () => (store as unknown as { db: import("bun:sqlite").Database }).db
      .query<{ status: string }, [string]>("SELECT status FROM jobs WHERE request_key=?").all("n-1");
    const send = { requestKey: "n-1", digest: "d-n-1" };
    expect(h.roles.ownerMessage(worker.session, owner, "no factory", [], send)!.status).toBe(503);
    expect(rows()).toEqual([]);
    const retry = h.roles.ownerMessage(worker.session, owner, "no factory", [], send)!;
    expect(retry.status).toBe(202);
    await h.idle();
    expect(rows()).toEqual([{ status: "done" }]);
    expect(h.ledger.events(worker.session).filter((e) => e.kind === "message.user" && e.requestKey === "n-1")).toHaveLength(1);
    expect(h.attempts).toHaveLength(1);
  } finally {
    h.close();
  }
});

test("queued deliveries survive a restart, one the last host took but never gave its agent starts normally, and lost images are flagged", async () => {
  const root = empty();
  let h = host(root);
  const worker = h.create();
  h.close();
  const store = new AgentStore(root, root);
  store.claim();
  store.push(spec.name, owner, "already started");
  store.take(spec.name);
  store.push(spec.name, owner, "needs an image", { delivery: "image:lost-after-restart" });
  store.push(spec.name, owner, "still waiting");
  store.close();
  h = host(root);
  try {
    await h.idle();
    expect(h.view().session).toBe(worker.session);
    expect(h.attempts).toHaveLength(2);
    expect(h.attempts[0]!.prompt).toContain("already started");
    expect(h.attempts[0]!.prompt).not.toContain("cut off your last turn");
    expect(h.attempts[1]!.prompt).toContain("still waiting");
    expect(h.view().interrupted).toBe(1);
    const other = new AgentStore(root, root);
    expect(() => other.claim()).toThrow("already running");
    other.close();
  } finally {
    h.close();
  }
});

test("coding bundle is passed through startup and service installation with strict validation", () => {
  const args = ["--default-access", "coding"];
  expect(hostArgs(["--local-only", ...args])).toContain("--local-only");
  expect(hostArgs(args, "/tmp/example").join(" ")).toContain("--agents --default-access coding");
  expect(service("/tmp/example", args, "/tmp/test").text).toContain("<string>--default-access</string><string>coding</string>");
  for (const invalid of [args.slice(0, 1), ["--default-access", "admin"], [...args, ...args]])
    expect(() => hostArgs(invalid)).toThrow();
});

test("optional login service uses a unique label, escaped literal paths, and validated arguments", () => {
  const a = service("/tmp/one & two", ["--port", "7491", "--tags", "project"], "/tmp/test");
  const b = service("/tmp/one", [], "/tmp/test");
  expect(a.id).not.toBe(b.id);
  const port = hostArgs([], "/tmp/one").at(-1)!;
  expect(Number(port)).toBeGreaterThan(0);
  expect(b.text).toContain("<string>" + port + "</string>");
  expect(a.text).toContain("one &amp; two");
  expect(a.text).toContain("<string>7491</string>");
  expect(a.text).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  for (const args of [
    ["--hostname", "0.0.0.0"],
    ["--port", "98765"],
    ["--account", "../name"],
    ["--tags", ""],
    ["--token", "secret"],
  ])
    expect(() => hostArgs(args)).toThrow();
  if (process.platform === "darwin") {
    const result = Bun.spawnSync(["/usr/bin/plutil", "-lint", "-"], { stdin: Buffer.from(a.text) });
    expect(result.exitCode).toBe(0);
  }
});

// The command itself, with a temporary home. launchd never loaded this service, so only its file is at stake.
test.if(process.platform === "darwin")("agents uninstall removes the login service only when it knows that no agent is working", async () => {
  const home = realpathSync(empty()), root = join(home, ".loxomi"), saved = service(root, [], home);
  mkdirSync(root);
  mkdirSync(dirname(saved.path), { recursive: true });
  const uninstall = async () => {
    writeFileSync(saved.path, saved.text, { mode: 0o600 });
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "agents", "uninstall"], {
      cwd: root, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, text: out + err, kept: existsSync(saved.path) };
  };
  const removed = { code: 0, text: expect.stringContaining("Login service removed"), kept: false };
  const unknown = (what: string) => ({ code: 1, text: expect.stringMatching(new RegExp("Could not check whether agents are working.*" + what + ".*Nothing was removed", "s")), kept: true });
  // Never started here.
  expect(await uninstall()).toEqual(removed);

  let finish = () => {};
  const h = host(root, () => new Promise<void>((done) => { finish = done; }));
  try {
    h.send("orchestrator", "a task");
    await until(() => h.attempts.length === 1);
    expect(await uninstall()).toEqual({ code: 1, text: expect.stringContaining("Finish active work before uninstalling."), kept: true });
    finish();
    await h.idle();
    expect(await uninstall()).toEqual(removed);
  } finally { finish(); h.close(); }
  // Stopped: its registration stays, and nothing listens there.
  expect(existsSync(location(root, root))).toBeTrue();
  expect(await uninstall()).toEqual(removed);

  // Something listens there, and what it says does not tell.
  const registered = JSON.parse(readFileSync(location(root, root), "utf8"));
  let answer: () => Response | Promise<Response> = () => new Promise<Response>(() => {});
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => answer() });
  try {
    writeFileSync(location(root, root), JSON.stringify({ ...registered, base: "http://127.0.0.1:" + other.port }));
    expect(await uninstall()).toEqual(unknown("did not answer within 3 seconds"));
    answer = () => Response.json({ error: "Database is locked" }, { status: 500 });
    expect(await uninstall()).toEqual(unknown("Database is locked"));
    answer = () => Response.json({ agents: [] });
    expect(await uninstall()).toEqual(unknown("unexpected answer"));
  } finally { other.stop(true); }
  writeFileSync(location(root, root), "{");
  expect(await uninstall()).toEqual(unknown(location(root, root)));
}, 60_000);

// The command itself, with a temporary home, against a host that holds the workspace's lock like a real one and may answer late.
test("agents start and install know a running host that is slow to answer, and never say that its options were applied", async () => {
  const home = realpathSync(empty()), root = join(home, ".loxomi");
  for (const dir of [root, join(root, "servers")]) mkdirSync(dir, { mode: 0o700 });
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = String(free.port);
  free.stop(true);
  /** One command in a project of its own. first and later: how long that project's host takes to answer. */
  const agents = async (first: number, later: number, ...args: string[]) => {
    const cwd = realpathSync(mkdtempSync(join(home, "project-"))), started = join(cwd, "hosts.log"), saved = service(cwd, [], home);
    // Notes every host that the command brings up. None may come up beside the running one.
    writeFileSync(join(cwd, "preload.ts"), `if (process.argv.includes("serve")) require("node:fs").appendFileSync(${JSON.stringify(started)}, "started");`);
    writeFileSync(join(cwd, "bunfig.toml"), `preload = [${JSON.stringify(join(cwd, "preload.ts"))}]\n`);
    if (args[0] === "install") {
      // In the way of a wrong install, which would otherwise load a real login service.
      mkdirSync(dirname(saved.path), { recursive: true });
      writeFileSync(saved.path, "");
    }
    let asked = 0;
    const held = new AgentStore(root, cwd, true);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async () => { await Bun.sleep(asked++ ? later : first); return Response.json([]); } });
    try {
      writeFileSync(location(cwd, root), JSON.stringify({ base: "http://127.0.0.1:" + server.port, token: "x", sessions: {} }));
      const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "agents", ...args], {
        cwd, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", stdin: "ignore",
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, text: out + err, hosts: existsSync(started) };
    } finally { server.stop(true); held.close(); }
  };
  const says = (code: number, text: string) => ({ code, text: expect.stringContaining(text), hosts: false });
  const slow = 3500, never = 60_000;
  await Promise.all([0, slow].flatMap((first) => [
    async () => expect(await agents(first, 0, "start", "--default-access", "review", "--port", port)).toEqual(says(1, "Agent host already running. The access default was not changed.")),
    async () => expect(await agents(first, 0, "start", "--local-only", "--port", port)).toEqual(says(1, "Agent host already running. Restart with --local-only")),
    // Nothing to apply: it only has to be up.
    async () => expect(await agents(first, 0, "start", "--port", port)).toEqual(says(0, "Agent host already running.")),
    ...(process.platform === "darwin" ? [async () => expect(await agents(first, 0, "install")).toEqual(says(1, "Stop the running foreground or background host first."))] : []),
  ]).concat(async () => expect(await agents(never, never, "start", "--port", port)).toEqual(says(1, "An agent host runs in this workspace but does not answer."))).map((run) => run()));
}, 60_000);

test("agents stop interrupts the whole busy workspace, detaches clients and is idempotent, and the next host goes on with each turn once", async () => {
  const home = realpathSync(empty());
  const root = join(home, ".loxomi");
  mkdirSync(root);
  const stop = async () => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "agents", "stop"], {
      cwd: root, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", stdin: "ignore",
    });
    const [code, out, err] = await Promise.all([
      proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
    ]);
    expect(code, err).toBe(0);
    return out;
  };
  expect(await stop()).toContain("already stopped");
  const h = host(root, async turn => {
    await new Promise<void>(done => turn.signal.addEventListener("abort", () => done(), { once: true }));
  });
  const worker = h.create();
  const manager = localSession("orchestrator", root, root);
  let live = false, detached = false, retry = false;
  const stream = subscribe(manager, {
    onEvent() {}, onLive() { live = true; }, onShutdown() { detached = true; }, onReconnecting() { retry = true; },
  });
  try {
    await until(() => live);
    h.send("orchestrator", "first task");
    h.send(worker.name, "second task");
    await until(() => h.attempts.length === 2);
    const unauthorized = await fetch(manager.base + "/agents", {
      method: "POST", body: JSON.stringify({ action: "stop" }),
    });
    expect(unauthorized.status).toBe(403);
    expect(h.attempts.every(t => !t.signal.aborted)).toBeTrue();
    expect(await stop()).toContain("host stopped");
    expect(h.attempts.every(t => t.signal.aborted)).toBeTrue();
    expect(detached).toBeTrue();
    expect(retry).toBeFalse();
    expect(await stop()).toContain("already stopped");
  } finally {
    stream.close();
    h.close();
  }
  const next = host(root);
  try {
    expect(next.view().session).toBe(worker.session);
    expect(next.view("orchestrator").session).toBe(manager.sessionId);
    await next.idle();
    expect(next.view().interrupted + next.view("orchestrator").interrupted).toBe(0);
    // Each goes on in the same conversation and is told what it was doing.
    expect(next.attempts.map((t) => [!!t.resume, t.prompt.includes("cut off your last turn"), /first task|second task/.exec(t.prompt)?.[0]]).sort())
      .toEqual([[true, true, "first task"], [true, true, "second task"]]);
    for (const [name, words] of [["orchestrator", "first task"], [worker.name, "second task"]] as const) {
      const events = next.ledger.events(next.view(name).session);
      // The owner's words are in the chat once, and so is the answer.
      expect(events.filter((e) => e.kind === "message.user" && e.payload === words)).toHaveLength(1);
      expect(events.slice(events.findIndex((e) => e.kind === "turn.completed")).filter((e) => e.kind === "message.agent" && !e.internal).map((e) => e.payload))
        .toEqual(["test reply"]);
    }
  } finally { next.close(); }
  const last = host(root);
  try {
    await last.idle();
    expect(last.attempts).toHaveLength(0);
  } finally { last.close(); }
}, 15000);

test("work that a coordinator hands out after a restart still carries the owner's own words", async () => {
  const root = empty();
  let h = host(root, async (t) => { await new Promise<void>((done) => t.signal.addEventListener("abort", () => done(), { once: true })); });
  h.create();
  h.send("orchestrator", "Fix the login page");
  await until(() => h.attempts.length === 1);
  await h.server.shutdown();
  h.close();
  const requests: unknown[] = [];
  h = host(root, async (t) => {
    const call = (tool: string, input: unknown) => t.call({ id: crypto.randomUUID(), tool, input });
    if (t.prompt.includes("cut off your last turn")) expect(await call("message", { to: spec.name, text: "take the login page" })).toContain("submitted");
  });
  const verify = (h.roles as unknown as { verifyAssignment: (...a: unknown[]) => { request?: string } | undefined }).verifyAssignment.bind(h.roles);
  Object.assign(h.roles, { verifyAssignment: (...a: unknown[]) => { const found = verify(...a); if (found) requests.push(found.request); return found; } });
  try {
    await h.idle();
    expect(requests).toContain("Fix the login page");
  } finally { h.close(); }
});

test("one effort choice per agent (#727): listed view, owner PATCH, the engine-native argument sent, legacy echo and restart", async () => {
  const root = empty();
  let h = host(root, async () => {}, "claude");
  try {
    h.create();
    type Effort = { value: string; default: string; source: string; options: { value: string; sends: Record<string, string> }[]; legacy?: unknown; lastSent: unknown };
    const effort = () => (h.view() as unknown as { effort: Effort }).effort;
    expect(effort()).toMatchObject({ value: "xhigh", default: "xhigh", source: "default", lastSent: null });
    expect(effort().options).toEqual([
      { value: "high", sends: { claude: "high", codex: "high" } },
      { value: "xhigh", sends: { claude: "xhigh", codex: "xhigh" } },
      { value: "max", sends: { claude: "max", codex: "max" } },
      { value: "ultra", sends: { claude: "ultracode", codex: "ultra" } },
    ]);
    const patch = async (value: unknown, token = h.server.ownerToken) => {
      const response = await h.server["route"](new Request(h.url + "/agents/" + spec.name + "/effort", {
        method: "PATCH", body: JSON.stringify({ value }), headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      }), { upgrade: () => false });
      return { status: response!.status, body: await response!.json() as { effort?: Effort; code?: string } };
    };
    expect((await patch("medium")).body.code).toBe("invalid");
    expect((await patch("ultra", "wrong")).status).toBe(403);
    const changed = await patch("ultra");
    expect(changed.status).toBe(200);
    expect(changed.body.effort).toMatchObject({ value: "ultra", source: "agent" });
    h.send(spec.name, "go");
    await h.idle();
    expect(h.attempts.at(-1)!.effort).toBe("ultracode");
  } finally { h.close(); }

  // A restart keeps the choice; the next turn on Codex sends Codex's own name.
  h = host(root, async () => {}, "codex");
  try {
    expect((h.view() as unknown as { effort: { value: string; source: string } }).effort).toMatchObject({ value: "ultra", source: "agent" });
    h.send(spec.name, "again");
    await h.idle();
    expect(h.attempts.at(-1)!.effort).toBe("ultra");
    // Older stored settings: listed as legacy, xhigh sent, the old value echoed.
    h.ledger.append(h.view().session, { kind: "ext.effort.preference", author: { kind: "system", id: "effort" },
      payload: { settings: { shared: "low", codex: "none" }, changedBy: owner.id } });
  } finally { h.close(); }
  h = host(root, async () => {}, "codex");
  try {
    expect((h.view() as unknown as { effort: unknown }).effort).toMatchObject({
      value: "xhigh", source: "legacy", legacy: { shared: "low", codex: "none" } });
    h.send(spec.name, "legacy");
    await h.idle();
    expect(h.attempts.at(-1)!.effort).toBe("xhigh");
  } finally { h.close(); }
});
