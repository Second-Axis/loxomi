import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type PolicyMap, type ToolDef,
} from "@secondaxis/core";
import { permissions } from "../src/engines";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";

test("the orchestrator applies shell defaults without overriding role limits or explicit policy", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-native-policy-"));
  try {
    const root = join(home, "workspace");
    mkdirSync(root);
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(root, "README.md"), "sample");
    writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({
      permissions: { allow: ["Bash(dig:*)", "Write"], deny: ["Bash(blocked)"] },
    }));
    const owner = { kind: "user", id: "owner" } as const;
    const ledger = new Ledger(":memory:");
    const roles = new Roles(ledger, root, home);
    const sessionId = roles.sessions.get("orchestrator")!;
    const role = roles.forSession(sessionId)!;
    const broker = new CapabilityBroker();
    const executed: string[] = [];
    const approvedBy: string[] = [];
    const actions: [string, { command?: string; path?: string }][] = [
      ["list_agents", {}],
      ["bash", { command: "cat README.md | head -1" }],
      ["bash", { command: "dig example.test" }],
      ["bash", { command: "owner-approved" }],
      ["bash", { command: "git push" }],
      ["bash", { command: "git status" }],
      ["bash", { command: "blocked" }],
      ["bash", { command: "cat .env" }],
      ["bash", { command: "git push --force" }],
      ["write", { path: "src/file.ts" }],
      ["bash", { command: "cat README.md > out" }],
      ["bash", { command: "git diff" }],
    ];
    const provider = new FakeProvider(actions.flatMap(([tool, input], i) => [
      FakeProvider.toolCall(String(i), tool, input), FakeProvider.text("done"),
    ]));
    const tools = ["bash", "write", "list_agents"].map((name): ToolDef => ({
      spec: { name, description: "record only", inputSchema: { type: "object" } },
      grounded: false,
      capability: () => null,
      run: async (input) => {
        executed.push((input as { command?: string }).command ?? name);
        return "done";
      },
    }));
    const policy: PolicyMap = {
      bash: {
        "owner-approved": "allow", "git status": "ask", "git diff": "deny",
        "cat .env": "allow", "cat README.md > out": "allow", "git push --force": "allow",
      },
      write: { "*": "allow" },
    };
    const loop = new AgentLoop({
      ledger, sessionId, provider, tools, broker,
      agent: { kind: "agent", id: role.name },
      workspaces: new WorkspaceManager("none", async () => { throw Error(); }),
      ...permissions(owner.id, root, loadDeveloperPolicy(root, owner.id, home)),
      gate: role.gate, policy,
      onApprovalNeeded: async (id) => {
        const request = broker.getApproval(id)!;
        approvedBy.push(request.owner.id + "/" + request.toolCall.tool);
        broker.resolve(id, owner, "denied");
        return { resolution: "denied", resolvedBy: owner };
      },
    });
    for (const [tool] of actions) await loop.runTurn(owner, tool);
    expect(executed).toEqual(["list_agents", "cat README.md | head -1", "dig example.test", "owner-approved"]);
    expect(approvedBy).toEqual(["owner/bash", "owner/bash", "owner/write", "owner/bash"]);
    expect(role.gate("list_agents", {}, { kind: "agent", id: "worker" })).toBe("deny");
    expect(role.gate("bash", { command: "cat README.md" }, { kind: "agent", id: "report:ci-agent" })).toBe("deny");
    expect(roles.forSession(roles.sessions.get("pr-reviewer")!)!.gate("edit", {}, owner)).toBe("deny");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
