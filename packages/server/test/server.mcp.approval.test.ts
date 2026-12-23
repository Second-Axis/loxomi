// The scenario the MCP connector exists to make testable: aakash mounts an
// integration (the mock Jira server, a real process over stdio), kabir joins
// the session and asks for something that needs it. The approval must route
// to aakash — kabir cannot self-approve — and after aakash approves, the tool
// executes against the real mock with the authorization on the record.
import { afterEach, describe, expect, test } from "bun:test";
import {
  AgentLoop,
  CapabilityBroker,
  ContractBook,
  contractTools,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  mountMcpServers,
  WorkspaceManager,
  type LedgerEvent,
  type MountedMcp,
  type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };
const JIRA = join(import.meta.dir, "../../mcp-mocks/src/jira.ts");

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

function collectEvents(url: string, sessionId: string, token: string) {
  const events: LedgerEvent[] = [];
  let liveResolve!: () => void;
  const live = new Promise<void>((r) => (liveResolve = r));
  const waiters: Array<{ pred: (e: LedgerEvent[]) => boolean; resolve: (e: LedgerEvent[]) => void }> = [];
  const ws = new WebSocket(`${url.replace("http", "ws")}/session/${sessionId}/events?token=${token}`);
  ws.onmessage = (msg) => {
    const data = JSON.parse(String(msg.data));
    if (data.type === "live") liveResolve();
    if (data.type === "event") {
      events.push(data.event);
      for (const w of [...waiters]) {
        if (w.pred(events)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(events);
        }
      }
    }
  };
  cleanup.push(() => ws.close());
  return {
    events,
    live,
    until: (pred: (e: LedgerEvent[]) => boolean, ms = 5000) =>
      new Promise<LedgerEvent[]>((resolve, reject) => {
        if (pred(events)) return resolve(events);
        waiters.push({ pred, resolve });
        setTimeout(() => reject(new Error(`timeout waiting for events (have ${events.length})`)), ms);
      }),
  };
}

const api = (url: string, token: string) => ({
  post: (path: string, body?: unknown) =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? "{}" : JSON.stringify(body),
    }),
});

describe("mcp + approval, end to end", () => {
  test("kabir asks for a jira ticket; the approval routes to aakash, who owns the integration", async () => {
    // aakash's side: mount the integration, own its capability.
    const mcp: MountedMcp = await mountMcpServers({ jira: { command: "bun", args: [JIRA] } });
    cleanup.push(() => mcp.close());
    expect(mcp.failures).toEqual([]);

    let t = 1_700_000_000_000;
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "mcp__jira__create_issue", {
        summary: "Invite flow: surface link expiry",
        assignee: "kabir",
      }),
      FakeProvider.text("Created the ticket."),
    ]);
    const broker = new CapabilityBroker({ now: () => t++ });
    for (const cap of mcp.capabilities) broker.registerCapability(cap, aakash);

    let serverRef: HarnessServer | null = null;
    const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
    const dir = await mkdtemp(join(tmpdir(), "sah-mcp-"));
    const server = new HarnessServer({
      owner: aakash,
      ledger,
      broker,
      makeLoop: (sessionId, l, b, awaitApproval) =>
        new AgentLoop({
          ledger: l,
          provider,
          tools: [...coreTools(), ...mcp.tools],
          broker: b,
          workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
          sessionId,
          agent: { kind: "agent", id: "main" },
          onApprovalNeeded: awaitApproval,
        }),
    });
    serverRef = server;
    const { url } = server.start();
    cleanup.push(() => server.stop());

    const asAakash = api(url, server.ownerToken);
    const { sessionId } = (await (await asAakash.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAakash.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    const kabir = (await (
      await fetch(`${url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "kabir" }),
      })
    ).json()) as { token: string };
    const asKabir = api(url, kabir.token);

    const ws = collectEvents(url, sessionId, server.ownerToken);
    await ws.live;

    // kabir asks; the model reaches for aakash's integration.
    await asKabir.post(`/session/${sessionId}/message`, { text: "file a jira ticket for the invite expiry issue" });
    await ws.until((e) => e.some((x) => x.kind === "approval.requested"));
    const reqEvt = ws.events.find((e) => e.kind === "approval.requested")!;
    const payload = reqEvt.payload as { approvalId: string; capability: string; owner: Principal };
    expect(payload.capability).toBe("mcp:jira");
    expect(payload.owner.id).toBe("aakash");

    // kabir cannot approve his own request.
    expect((await asKabir.post(`/approvals/${payload.approvalId}/resolve`, { resolution: "approved" })).status).toBe(403);

    // aakash approves; the tool then runs against the real mock server.
    expect(
      (await asAakash.post(`/approvals/${payload.approvalId}/resolve`, { resolution: "approved" })).status,
    ).toBe(200);
    await ws.until((e) => e.some((x) => x.kind === "message.agent"));

    const result = ws.events.find((e) => e.kind === "tool.result")!;
    const res = result.payload as { output: string; executedAs: Principal; authorizedBy: string };
    expect(res.output).toContain("created LOX-5");
    expect(res.output).toContain("Invite flow: surface link expiry");
    expect(res.executedAs.id).toBe("aakash"); // executed under the owner's authority…
    expect(res.authorizedBy).not.toBe("self"); // …via a grant, not as himself
  });

  test("scenario: kabir sends via aakash's contract-bound gmail — sign first, ONE approval with intent, then send", async () => {
    const GMAIL = join(import.meta.dir, "../../mcp-mocks/src/gmail.ts");
    const mcp = await mountMcpServers({ gmail: { command: "bun", args: [GMAIL] } });
    cleanup.push(() => mcp.close());
    expect(mcp.failures).toEqual([]);

    const send = { to: "shekhar@client.example", subject: "Intro", body: "Short and human." };
    const intent = "introduce kabir to the client";
    let t = 1_700_000_000_000;
    const provider = new FakeProvider([
      // One turn: sign the contract, then call the tool. The signature settles
      // BEFORE the capability gate parks the send on aakash.
      [
        ...FakeProvider.toolCall("s1", "contract_sign", {
          contract: "human-voice",
          restatement: "I'll keep it human and brief.",
        }).slice(0, 1),
        ...FakeProvider.toolCall("c2", "mcp__gmail__send_email", { ...send, _intent: intent }),
      ],
      FakeProvider.text("Sent the intro."),
    ]);
    const broker = new CapabilityBroker({ now: () => t++ });
    for (const cap of mcp.capabilities) broker.registerCapability(cap, aakash);
    const contracts = new ContractBook([
      {
        id: "human-voice",
        tools: "mcp__gmail__send_email",
        mode: "sign",
        terms: "Emails read like a person wrote them.",
        owner: "aakash",
      },
    ]);

    let serverRef: HarnessServer | null = null;
    const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
    const dir = await mkdtemp(join(tmpdir(), "sah-mcp-"));
    const server = new HarnessServer({
      owner: aakash,
      ledger,
      broker,
      makeLoop: (sessionId, l, b, awaitApproval) =>
        new AgentLoop({
          ledger: l,
          provider,
          tools: [...coreTools(), ...mcp.tools, ...contractTools(contracts)],
          broker: b,
          workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
          sessionId,
          agent: { kind: "agent", id: "main" },
          onApprovalNeeded: awaitApproval,
          contracts,
        }),
    });
    serverRef = server;
    const { url } = server.start();
    cleanup.push(() => server.stop());

    const asAakash = api(url, server.ownerToken);
    const { sessionId } = (await (await asAakash.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAakash.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    const kabir = (await (
      await fetch(`${url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "kabir" }),
      })
    ).json()) as { token: string };

    const ws = collectEvents(url, sessionId, server.ownerToken);
    await ws.live;
    await api(url, kabir.token).post(`/session/${sessionId}/message`, { text: "intro me to shekhar" });

    await ws.until((e) => e.some((x) => x.kind === "approval.requested"));
    // Ordering: the signature settled BEFORE the approval fired — so aakash is
    // asked exactly once, with the contract already on the record.
    const seq = ws.events.map((e) => e.kind);
    expect(seq.indexOf("contract.signed")).toBeLessThan(seq.indexOf("approval.requested"));
    const reqEvt = ws.events.find((e) => e.kind === "approval.requested")!;
    // The owner sees WHY, not just which capability — on the live event…
    expect((reqEvt.payload as { intent?: string }).intent).toBe(intent);
    // …and on the pending list any client polls.
    const pendingRes = await fetch(`${url}/approvals/pending`, {
      headers: { authorization: `Bearer ${server.ownerToken}` },
    });
    const pending = (await pendingRes.json()) as { approvals: Array<{ intent?: string }> };
    expect(pending.approvals[0]?.intent).toBe(intent);

    const approvalId = (reqEvt.payload as { approvalId: string }).approvalId;
    expect((await asAakash.post(`/approvals/${approvalId}/resolve`, { resolution: "approved" })).status).toBe(200);
    await ws.until((e) => e.some((x) => x.kind === "message.agent"));

    expect(ws.events.filter((e) => e.kind === "approval.requested").length).toBe(1); // one approval total
    const sent = ws.events
      .filter((e) => e.kind === "tool.result")
      .map((e) => (e.payload as { output: string }).output)
      .find((o) => o.includes("sent #"));
    expect(sent).toContain("shekhar@client.example");
  });

  test("a denied approval blocks the tool and the mock never executes it", async () => {
    const mcp = await mountMcpServers({ jira: { command: "bun", args: [JIRA] } });
    cleanup.push(() => mcp.close());

    let t = 1_700_000_000_000;
    const provider = new FakeProvider([
      FakeProvider.toolCall("c1", "mcp__jira__create_issue", { summary: "should never exist" }),
      FakeProvider.text("Could not create it."),
    ]);
    const broker = new CapabilityBroker({ now: () => t++ });
    for (const cap of mcp.capabilities) broker.registerCapability(cap, aakash);

    let serverRef: HarnessServer | null = null;
    const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
    const dir = await mkdtemp(join(tmpdir(), "sah-mcp-"));
    const server = new HarnessServer({
      owner: aakash,
      ledger,
      broker,
      makeLoop: (sessionId, l, b, awaitApproval) =>
        new AgentLoop({
          ledger: l,
          provider,
          tools: [...coreTools(), ...mcp.tools],
          broker: b,
          workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
          sessionId,
          agent: { kind: "agent", id: "main" },
          onApprovalNeeded: awaitApproval,
        }),
    });
    serverRef = server;
    const { url } = server.start();
    cleanup.push(() => server.stop());

    const asAakash = api(url, server.ownerToken);
    const { sessionId } = (await (await asAakash.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAakash.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    const kabir = (await (
      await fetch(`${url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "kabir" }),
      })
    ).json()) as { token: string };

    const ws = collectEvents(url, sessionId, server.ownerToken);
    await ws.live;
    await api(url, kabir.token).post(`/session/${sessionId}/message`, { text: "file that ticket" });
    await ws.until((e) => e.some((x) => x.kind === "approval.requested"));
    const approvalId = (ws.events.find((e) => e.kind === "approval.requested")!.payload as { approvalId: string })
      .approvalId;

    expect((await asAakash.post(`/approvals/${approvalId}/resolve`, { resolution: "denied" })).status).toBe(200);
    await ws.until((e) => e.some((x) => x.kind === "message.agent"));

    const result = ws.events.find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).toContain("denied");

    // The mock's state is untouched: list_issues shows no such ticket.
    const list = mcp.tools.find((tl) => tl.spec.name === "mcp__jira__list_issues")!;
    expect(await list.run({}, null as never)).not.toContain("should never exist");
  });
});
