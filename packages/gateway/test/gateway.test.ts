// The gateway, end to end: real HTTP, real MCP mock servers over stdio, and
// finally a real agent loop calling through the whole plane — kabir's
// approval scenario with the tool traffic proxied and audited at the gateway.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Principal,
} from "@secondaxis/core";
import { GatewayServer } from "../src/server";
import { GatewayClient, mountViaGateway } from "../src/client";

const JIRA = join(import.meta.dir, "../../mcp-mocks/src/jira.ts");
const GMAIL = join(import.meta.dir, "../../mcp-mocks/src/gmail.ts");

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

function startGateway(opts: ConstructorParameters<typeof GatewayServer>[0] = {}): { gw: GatewayServer; url: string } {
  const gw = new GatewayServer({ port: 0, ...opts });
  const { url } = gw.start();
  cleanup.push(() => gw.stop());
  return { gw, url };
}

describe("gateway server", () => {
  test("health is open; everything else needs the token", async () => {
    const { url } = startGateway();
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/mounts`)).status).toBe(401);
    expect(
      (await fetch(`${url}/mounts`, { headers: { authorization: "Bearer wrong" } })).status,
    ).toBe(401);
  });

  test("mount answers instantly, connects in background, and the manifest awaits readiness", async () => {
    const { gw, url } = startGateway();
    const client = new GatewayClient(url, gw.token);
    const before = performance.now();
    await client.mount("jira", { command: "bun", args: [JIRA] }, "aakash");
    expect(performance.now() - before).toBeLessThan(150); // registration ≠ connection

    const tools = await client.tools("jira"); // await-on-use
    expect(tools.map((t) => t.name)).toContain("create_issue");
  });

  test("re-mounting the same config is idempotent; a changed config replaces the connection", async () => {
    const { gw, url } = startGateway();
    const client = new GatewayClient(url, gw.token);
    await client.mount("jira", { command: "bun", args: [JIRA] }, "aakash");
    await client.tools("jira");
    // Mutate state, re-mount same spec: state must survive (same process).
    await client.call("jira", "create_issue", { summary: "persist me" }, { principal: "aakash" });
    await client.mount("jira", { command: "bun", args: [JIRA] }, "aakash");
    const out = await client.call("jira", "list_issues", {}, { principal: "aakash" });
    expect(out).toContain("persist me");
    // Changed spec (gmail binary under the same name) → fresh connection.
    await client.mount("jira", { command: "bun", args: [GMAIL] }, "aakash");
    const tools = await client.tools("jira");
    expect(tools.map((t) => t.name)).toContain("send_email");
  });

  test("a dead server is a failed mount, not a dead gateway; others keep serving", async () => {
    const { gw, url } = startGateway({ connectTimeoutMs: 1500 });
    const client = new GatewayClient(url, gw.token);
    await client.mount("dead", { command: "bun", args: ["/nonexistent.ts"] }, "aakash");
    await client.mount("jira", { command: "bun", args: [JIRA] }, "aakash");
    await expect(client.tools("dead")).rejects.toThrow(/mount failed/);
    expect((await client.tools("jira")).length).toBeGreaterThan(0);
    const health = (await (await fetch(`${url}/health`)).json()) as { ok: boolean };
    expect(health.ok).toBe(true);
  });

  test("ownership: a non-owner call without authorizedBy is 403 and audited; with a grant it proceeds", async () => {
    const { gw, url } = startGateway();
    const client = new GatewayClient(url, gw.token);
    await client.mount("jira", { command: "bun", args: [JIRA] }, "aakash");

    const denied = await client.call("jira", "list_issues", {}, { principal: "kabir" });
    expect(denied).toContain("error:");
    expect(denied).toContain("owned by aakash");

    const granted = await client.call("jira", "list_issues", {}, { principal: "kabir", authorizedBy: "grant-123" });
    expect(granted).toContain("LOX-1");

    const audit = (await (
      await fetch(`${url}/audit`, { headers: { authorization: `Bearer ${gw.token}` } })
    ).json()) as { entries: Array<{ kind: string; principal?: string; authorizedBy?: string }> };
    const kinds = audit.entries.map((e) => e.kind);
    expect(kinds).toContain("denied");
    const call = audit.entries.find((e) => e.kind === "call" && e.principal === "kabir")!;
    expect(call.authorizedBy).toBe("grant-123");
  });

  test("mountViaGateway yields the standard MountedMcp shape, failures included", async () => {
    const { gw, url } = startGateway({ connectTimeoutMs: 1500 });
    const client = new GatewayClient(url, gw.token);
    const mounted = await mountViaGateway(
      client,
      { jira: { command: "bun", args: [JIRA] }, broken: { command: "bun", args: ["/nope.ts"] } },
      "aakash",
    );
    expect(mounted.capabilities).toEqual(["mcp:jira"]);
    expect(mounted.failures.map((f) => f.server)).toEqual(["broken"]);
    expect(mounted.tools.map((t) => t.spec.name)).toContain("mcp__jira__list_issues");
  });
});

describe("the agent loop through the gateway", () => {
  const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };
  const kabir: Principal = { kind: "user", id: "kabir", name: "kabir" };

  test("kabir's approved call arrives at the gateway as kabir-acting-under-a-grant; aakash's as self", async () => {
    const { gw, url } = startGateway();
    const client = new GatewayClient(url, gw.token);
    const mounted = await mountViaGateway(client, { jira: { command: "bun", args: [JIRA] } }, "aakash");

    let t = 1_700_000_000_000;
    const broker = new CapabilityBroker({ now: () => t++ });
    for (const cap of mounted.capabilities) broker.registerCapability(cap, aakash);
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const sessionId = ledger.createSession();
    const dir = await mkdtemp(join(tmpdir(), "sah-gw-"));
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "mcp__jira__create_issue", { summary: "from kabir", _intent: "file kabir's bug" }),
      FakeProvider.text("filed"),
      FakeProvider.toolCall("c2", "mcp__jira__list_issues", { _intent: "check the board" }),
      FakeProvider.text("listed"),
    ]);
    const loop = new AgentLoop({
      ledger,
      provider,
      tools: [...coreTools(), ...mounted.tools],
      broker,
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
      sessionId,
      agent: { kind: "agent", id: "main" },
      onApprovalNeeded: async (approvalId) => {
        broker.resolve(approvalId, aakash, "approved", "session");
        return { resolution: "approved", resolvedBy: aakash };
      },
    });

    // kabir asks → approval resolves → the call reaches the gateway carrying
    // executedAs=aakash and the grant id.
    await loop.runTurn(kabir, "file my bug");
    // aakash asks → self-use, no grant, still authorized at the gateway.
    await loop.runTurn(aakash, "what's on the board");

    const results = ledger
      .events(sessionId)
      .filter((e) => e.kind === "tool.result")
      .map((e) => (e.payload as { output: string }).output);
    expect(results[0]).toContain("created LOX-5");
    expect(results[1]).toContain("from kabir");

    const audit = (await (
      await fetch(`${url}/audit`, { headers: { authorization: `Bearer ${gw.token}` } })
    ).json()) as { entries: Array<{ kind: string; tool?: string; principal?: string; authorizedBy?: string }> };
    const kabirCall = audit.entries.find((e) => e.kind === "call" && e.tool === "create_issue")!;
    // The authority chain crossed the process boundary intact: the grant was
    // consumed harness-side and its id landed in the gateway's own audit.
    expect(kabirCall.principal).toBe("aakash"); // executedAs — whose power
    expect(kabirCall.authorizedBy).toBeDefined(); // via which grant
    const selfCall = audit.entries.find((e) => e.kind === "call" && e.tool === "list_issues")!;
    expect(selfCall.principal).toBe("aakash");
    expect(selfCall.authorizedBy).toBeUndefined(); // self-use carries no grant
  });
});
