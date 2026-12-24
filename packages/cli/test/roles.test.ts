import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles, localSession } from "../src/roles";

test("role delivery is stamped by the harness and produces an idle receipt, even after a queued turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-roles-"));
  const ledger = new Ledger(),
    owner = { kind: "user", id: "u" } as const;
  const roles = new Roles(ledger, root, root, {
    manager: { accepts: [], deny: [], ask: ["write"], playbook: "/missing" },
    worker: { accepts: ["manager"], deny: ["edit"], ask: [], playbook: "/missing" },
  });
  const server = new HarnessServer({
    ledger,
    owner,
    broker: new CapabilityBroker(),
    agents: roles,
    ownerTurnsOnly: true,
    port: 0,
    makeLoop: (sessionId, l, broker) => {
      const role = roles.forSession(sessionId)!;
      const provider = new FakeProvider([
        [
          { type: "text", delta: "done" },
          { type: "done", stopReason: "end", usage: { inputTokens: 1, outputTokens: 1 } },
        ],
      ]);
      return new AgentLoop({
        ledger: l,
        broker,
        sessionId,
        tools: role.tools,
        agent: { kind: "agent", id: role.name },
        provider,
        workspaces: new WorkspaceManager("none", async () => {
          throw Error();
        }),
      });
    },
  });
  const { port } = server.start();
  try {
    roles.bind(server, port, false);
    const manager = roles.sessions.get("manager")!,
      worker = roles.sessions.get("worker")!;
    const role = roles.forSession(manager)!;
    expect(role.gate("write", {})).toBe("ask");
    expect(roles.forSession(worker)!.gate("edit", {})).toBe("deny");
    const peer = roles.forSession(worker)!;
    expect(peer.tools.map(t => t.spec.name)).toEqual(["message", "list_agents", "chat_link", "monitors"]);
    expect(localSession("manager", root, root).sessionId).toBe(manager);
    const tool = role.tools[0]!;
    const ctx = {
      workspace: async () => {
        throw Error();
      },
      author: owner,
      sessionId: manager,
      subjects: [],
    };
    expect(await tool.run({ to: "manager", text: "spoof" }, ctx)).toContain("denied");
    expect(await peer.tools[0]!.run({ to: "manager", text: "blocked by accepts" }, { ...ctx, sessionId: worker }))
      .toContain("denied");
    const answer = await tool.run({ to: "worker", from: "someone-else", text: "do task" }, ctx);
    expect(answer).toContain("submitted");
    for (let i = 0; i < 20 && !ledger.events(manager).some((e) => e.kind === "ext.agent.idle"); i++)
      await Bun.sleep(5);
    expect(ledger.events(worker).find((e) => e.kind === "message.user")?.author).toEqual({
      kind: "agent",
      id: "manager",
      agentId: manager,
    });
    expect(ledger.events(manager).map((e) => e.kind)).toEqual([
      "ext.agent.sent",
      "ext.agent.delivered",
      "ext.agent.idle",
    ]);
    expect(ledger.events(manager).at(-1)?.payload).toMatchObject({ reply: "done" });
    expect(() => new Roles(ledger, root, root, roles.roles)).toThrow("already running");
    const invite = await fetch("http://127.0.0.1:" + port + "/session/" + manager + "/invite", {
      method: "POST",
      headers: { Authorization: "Bearer " + server.ownerToken },
      body: "{}",
    });
    const path = ((await invite.json()) as { joinPath: string }).joinPath;
    const joined = await fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      body: JSON.stringify({ name: "guest" }),
    });
    const token = ((await joined.json()) as { token: string }).token;
    for (const suffix of ["message", "steer", "branch", "stop"]) {
      const result = await fetch("http://127.0.0.1:" + port + "/session/" + manager + "/" + suffix, {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: JSON.stringify({ text: "hello" }),
      });
      expect(result.status).toBe(403);
    }
    server.stop();
    const restarted = new Roles(ledger, root, root, roles.roles);
    try {
      expect(restarted.sessions.get("manager")).toBe(manager);
    } finally {
      restarted.stop();
    }
  } finally {
    server.stop();
    ledger.close();
  }
});
