import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, coreTools, hasLocalSandbox, Ledger,
  type Adapter, type Attempt, type Pool,
} from "@secondaxis/core";
import { localPermissions } from "../src/engines";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";
import { subscriptionReviewer } from "../src/subscriptionReviewer";

for (const engine of ["claude", "codex"] as const) {
  test.skipIf(!hasLocalSandbox)(engine + " orchestrator runs export and Python in one session, retaining mandatory asks", async () => {
    const home = mkdtempSync(join(tmpdir(), "native-policy-"));
    try {
      const root = join(home, "repo");
      mkdirSync(root);
      mkdirSync(join(home, ".codex"));
      writeFileSync(join(home, ".codex/config.toml"),
        'approval_policy="on-request"\nsandbox_mode="workspace-write"\napprovals_reviewer="auto_review"');
      mkdirSync(join(home, ".claude"));
      writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({
        permissions: { ask: ["Edit(must-ask)"], deny: ["Edit(forbidden)"] },
      }));
      const ledger = new Ledger(":memory:");
      const roles = new Roles(ledger, root, home);
      const sid = roles.sessions.get("orchestrator")!;
      const role = roles.forSession(sid, root)!;
      const owner = { kind: "user", id: "owner" } as const;
      const broker = new CapabilityBroker();
      const prefs = loadDeveloperPolicy(root, owner.id, home);
      const pool: Pool = {
        accounts: async () => [
          { name: "other", provider: engine, tags: [] },
          { name: "selected", provider: engine, tags: [] },
        ],
        record() {}, limits() { return undefined; },
      };
      const reviews: Attempt[] = [];
      const review: Adapter = { async run(turn) {
        reviews.push(turn);
        turn.text("ALLOW");
        return { outcome: "end", session: "isolated" };
      } };
      const command = 'export EXAMPLE=42; python3 -c \'import os; print(os.environ["EXAMPLE"])\'';
      const answers: string[] = [];
      const active: Adapter = {
        async run(turn) {
          answers.push(await turn.call({ id: "a", tool: "bash", input: { command, _intent: "Check environment" } }));
          answers.push(await turn.call({ id: "b", tool: "approval_history", input: {} }));
          answers.push(await turn.call({ id: "c", tool: "write", input: { path: "must-ask", content: "blocked" } }));
          answers.push(await turn.call({ id: "d", tool: "bash", input: { command: "touch must-ask" } }));
          answers.push(await turn.call({ id: "e", tool: "write", input: { path: "src/file.ts", content: "first" } }));
          answers.push(await turn.call({ id: "f", tool: "edit", input: {
            path: "src/file.ts", oldText: "first", newText: "second",
          } }));
          answers.push(await turn.call({ id: "g", tool: "write", input: { path: "forbidden", content: "blocked" } }));
          answers.push(await turn.call({ id: "h", tool: "write", input: { path: ".env", content: "blocked" } }));
          answers.push(await turn.call({ id: "i", tool: "bash", input: {
            command: "sed -n '1,3p;6,8p' src/file.ts\ncat src/file.ts | head -2",
          } }));
          roles.roles.orchestrator!.ask.push("edit");
          answers.push(await turn.call({ id: "j", tool: "edit", input: {
            path: "src/file.ts", oldText: "second", newText: "denied",
          } }));
          turn.text("done");
          return { outcome: "end", session: "main" };
        },
      };
      const provider = new AutoEngine({
        pool, route: { preferred: engine, pin: "selected" }, owner: owner.id, cwd: root,
        adapters: { claude: active, codex: active },
      });
      const loop = new AgentLoop({
        ledger, sessionId: sid, broker, provider, agent: { kind: "agent", id: "orchestrator" },
        tools: coreTools(), policy: { bash: { "touch *": "ask" } },
        ...localPermissions(owner.id, root, prefs, ledger, sid, () =>
          subscriptionReviewer(ledger, sid, pool, { preferred: engine }, () => review), role),
        onApprovalNeeded: async (id) => {
          broker.resolve(id, owner, "denied");
          return { resolution: "denied", resolvedBy: owner };
        },
      });
      await loop.runTurn(owner, "Check the test variable");
      expect(answers[0]?.trim()).toBe("42");
      expect(answers[1]).not.toContain("ext.permission.review");
      expect(answers[1]).not.toContain("approval.requested");
      expect(answers[2]).toContain("denied");
      expect(answers[3]).toContain("denied");
      expect(readFileSync(join(root, "src/file.ts"), "utf8")).toBe("second");
      expect(answers[6]).toContain("denied");
      expect(answers[7]).toContain("denied");
      expect(answers[8]).toContain("second");
      expect(answers[9]).toContain("denied");
      // The sandboxed command needs no review. Test reviewer isolation
      // independently using an explicit review request on this active account.
      expect(reviews).toHaveLength(0);
      const reviewer = subscriptionReviewer(ledger, sid, pool, { preferred: engine }, () => review);
      const request = { system: "Review this action", tools: [],
        messages: [{ role: "user" as const, text: JSON.stringify({ input: { command } }) }] };
      const parts: string[] = [];
      for await (const event of reviewer.stream(request)) if (event.type === "text") parts.push(event.delta);
      expect(parts).toEqual(["ALLOW"]);
      expect(reviews).toHaveLength(1);
      const r = reviews[0]!;
      expect(r.account.name).toBe("selected");
      expect(r.tools).toEqual([]);
      expect(r.resume).toBeUndefined();
      expect(r.cwd).not.toBe(root);
      expect(existsSync(r.cwd)).toBe(false);
      expect(JSON.parse(r.prompt).input.command).toBe(command);
      expect(existsSync(join(root, "must-ask"))).toBe(false);
      const events = ledger.branch(sid);
      expect(events.filter((e) => e.kind === "approval.requested").map(e =>
        (e.payload as { callId: string }).callId)).toEqual(["c", "d", "j"]);
      expect(events.filter((e) => e.kind === "ext.engine.started")).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('"session":"isolated"');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
