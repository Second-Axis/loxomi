// TESTING.md layer 4 (first cut): real server, real WebSockets, two humans,
// one agent — in-process, deterministic, no model (FakeProvider).
import { afterEach, describe, expect, test } from "bun:test";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type LedgerEvent,
  type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const alice: Principal = { kind: "user", id: "alice", name: "alice" };

interface TestRig {
  server: HarnessServer;
  url: string;
  ledger: Ledger;
  broker: CapabilityBroker;
  provider: FakeProvider;
}

let rigs: TestRig[] = [];
afterEach(() => {
  for (const r of rigs) r.server.stop();
  rigs = [];
});

async function makeRig(turns: Parameters<typeof FakeProvider.text>[0][][] | ReturnType<typeof FakeProvider.text>[]): Promise<TestRig> {
  let t = 1_700_000_000_000;
  const provider = new FakeProvider(turns as ReturnType<typeof FakeProvider.text>[]);
  const broker = new CapabilityBroker({ now: () => t++ });
  let serverRef: HarnessServer | null = null;
  const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
  const dir = await mkdtemp(join(tmpdir(), "sah-srv-"));
  const server = new HarnessServer({
    owner: alice,
    ledger,
    broker,
    makeLoop: (sessionId, l, b, awaitApproval) =>
      new AgentLoop({
        ledger: l,
        provider,
        tools: coreTools(),
        broker: b,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
        onApprovalNeeded: awaitApproval,
      }),
  });
  serverRef = server;
  const { url } = server.start();
  const rig = { server, url, ledger, broker, provider };
  rigs.push(rig);
  return rig;
}

const api = (url: string, token: string) => ({
  post: (path: string, body?: unknown) =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? "{}" : JSON.stringify(body),
    }),
  get: (path: string) =>
    fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } }),
});

/** Collects WS events until predicate satisfied or timeout. */
function collectEvents(url: string, sessionId: string, token: string, after?: string): {
  events: LedgerEvent[];
  live: Promise<void>;
  until: (pred: (evts: LedgerEvent[]) => boolean, ms?: number) => Promise<LedgerEvent[]>;
  close: () => void;
} {
  const wsUrl = `${url.replace("http", "ws")}/session/${sessionId}/events?token=${token}${after ? `&after=${after}` : ""}`;
  const events: LedgerEvent[] = [];
  let liveResolve!: () => void;
  const live = new Promise<void>((r) => (liveResolve = r));
  const waiters: Array<{ pred: (e: LedgerEvent[]) => boolean; resolve: (e: LedgerEvent[]) => void }> = [];
  const ws = new WebSocket(wsUrl);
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
  return {
    events,
    live,
    until: (pred, ms = 3000) =>
      new Promise((resolve, reject) => {
        if (pred(events)) return resolve(events);
        waiters.push({ pred, resolve });
        setTimeout(() => reject(new Error(`timeout waiting for events (have ${events.length})`)), ms);
      }),
    close: () => ws.close(),
  };
}

describe("multiplayer server", () => {
  test("unauthenticated requests are rejected; no anonymous write path", async () => {
    const rig = await makeRig([]);
    const res = await fetch(`${rig.url}/session`, { method: "POST" });
    expect(res.status).toBe(401);
  });

  test("the full join flow: invite → join → both clients see one identical live timeline", async () => {
    const rig = await makeRig([
      FakeProvider.text("Hello alice."),
      FakeProvider.text("Hello bob, I see you joined."),
    ]);
    const asAlice = api(rig.url, rig.server.ownerToken);

    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };

    // Alice invites; bob redeems the join token and gets his own identity.
    const invite = (await (await asAlice.post(`/session/${sessionId}/invite`, { role: "driver" })).json()) as {
      token: string;
    };
    const joinRes = await fetch(`${rig.url}/join/${invite.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bob" }),
    });
    expect(joinRes.status).toBe(200);
    const bob = (await joinRes.json()) as { token: string; role: string };
    expect(bob.role).toBe("driver");
    const asBob = api(rig.url, bob.token);

    // Both attach live streams.
    const aliceWs = collectEvents(rig.url, sessionId, rig.server.ownerToken);
    const bobWs = collectEvents(rig.url, sessionId, bob.token);
    await aliceWs.live;
    await bobWs.live;

    // Each speaks; the agent answers; everyone converges.
    expect((await asAlice.post(`/session/${sessionId}/message`, { text: "hi from alice" })).status).toBe(202);
    await aliceWs.until((e) => e.some((x) => x.kind === "turn.completed"));
    expect((await asBob.post(`/session/${sessionId}/message`, { text: "hi from bob" })).status).toBe(202);

    // turn.completed is the last event of a turn, so it — not message.agent —
    // is the signal that a turn has fully landed on a socket.
    const done = (e: LedgerEvent[]) => e.filter((x) => x.kind === "turn.completed").length >= 2;
    await aliceWs.until(done);
    await bobWs.until(done);

    // Convergence: identical timelines, and equal to a fresh ledger replay.
    const key = (e: LedgerEvent) => `${e.id}:${e.kind}`;
    expect(bobWs.events.map(key)).toEqual(aliceWs.events.map(key));
    expect(rig.ledger.events(sessionId).map(key)).toEqual(aliceWs.events.map(key));

    // Attribution survived end-to-end: bob's message is authored by bob.
    const bobMsg = aliceWs.events.find(
      (e) => e.kind === "message.user" && (e.payload as string) === "hi from bob",
    )!;
    expect(bobMsg.author).toEqual({ kind: "user", id: "bob" });

    aliceWs.close();
    bobWs.close();
  });

  test("reconnect with a cursor replays exactly the missed events", async () => {
    const rig = await makeRig([FakeProvider.text("first answer"), FakeProvider.text("second answer")]);
    const asAlice = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };

    const ws1 = collectEvents(rig.url, sessionId, rig.server.ownerToken);
    await ws1.live;
    await asAlice.post(`/session/${sessionId}/message`, { text: "one" });
    await ws1.until((e) => e.some((x) => x.kind === "message.agent"));
    const cursor = ws1.events[ws1.events.length - 1]!.id;
    ws1.close();

    // Events happen while disconnected.
    await asAlice.post(`/session/${sessionId}/message`, { text: "two" });
    await new Promise((r) => setTimeout(r, 50));

    // Reconnect from cursor: missed events only, no duplicates, then live.
    const ws2 = collectEvents(rig.url, sessionId, rig.server.ownerToken, cursor);
    await ws2.until((e) => e.some((x) => x.kind === "message.agent"));
    expect(ws2.events.every((e) => e.id > cursor)).toBe(true);
    expect(ws2.events.some((e) => e.kind === "message.user" && (e.payload as string) === "two")).toBe(true);
    expect(ws2.events.some((e) => (e.payload as string) === "one")).toBe(false);
    ws2.close();
  });

  test("viewers can watch but not chat, steer, or invite", async () => {
    const rig = await makeRig([]);
    const asAlice = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAlice.post(`/session/${sessionId}/invite`, { role: "viewer" })).json()) as {
      token: string;
    };
    const vera = (await (
      await fetch(`${rig.url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "vera" }),
      })
    ).json()) as { token: string };
    const asVera = api(rig.url, vera.token);

    expect((await asVera.get(`/session/${sessionId}`)).status).toBe(200);
    expect((await asVera.post(`/session/${sessionId}/message`, { text: "let me drive" })).status).toBe(403);
    expect((await asVera.post(`/session/${sessionId}/steer`, { text: "psst" })).status).toBe(403);
    expect((await asVera.post(`/session/${sessionId}/invite`)).status).toBe(403);
  });

  test("non-members cannot even view", async () => {
    const rig = await makeRig([]);
    const asAlice = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    // mallory has a valid token for the SERVER but no role in the session.
    const invite2 = (await (await asAlice.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    void invite2;
    const otherSession = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    const inv = (await (await asAlice.post(`/session/${otherSession.sessionId}/invite`)).json()) as { token: string };
    const mallory = (await (
      await fetch(`${rig.url}/join/${inv.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "mallory" }),
      })
    ).json()) as { token: string };
    expect((await api(rig.url, mallory.token).get(`/session/${sessionId}`)).status).toBe(403);
  });

  test("expired join tokens are refused", async () => {
    let t = 1_700_000_000_000;
    const provider = new FakeProvider([]);
    const broker = new CapabilityBroker({ now: () => t++ });
    let serverRef: HarnessServer | null = null;
    const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
    const server = new HarnessServer({
      owner: alice,
      ledger,
      broker,
      now: () => t,
      joinTokenTtlMs: 1000,
      makeLoop: (sessionId, l, b, awaitApproval) =>
        new AgentLoop({
          ledger: l,
          provider,
          tools: [],
          broker: b,
          workspaces: new WorkspaceManager("none", async () => {
            throw new Error("no ws");
          }),
          sessionId,
          agent: { kind: "agent", id: "main" },
          onApprovalNeeded: awaitApproval,
        }),
    });
    serverRef = server;
    const { url } = server.start();
    rigs.push({ server, url, ledger, broker, provider });

    const asAlice = api(url, server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAlice.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    t += 10_000; // time passes
    const res = await fetch(`${url}/join/${invite.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "late" }),
    });
    expect(res.status).toBe(410);
  });

  test("approval authz over HTTP: the owner resolves, everyone else gets 403", async () => {
    const rig = await makeRig([
      FakeProvider.toolCall("c1", "bash", { command: "echo hi" }),
      FakeProvider.text("ran it"),
    ]);
    // bash capability owned by alice → bob's ask must route to alice.
    rig.broker.registerCapability("bash:workspace", alice);

    const asAlice = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAlice.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    const bob = (await (
      await fetch(`${rig.url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "bob" }),
      })
    ).json()) as { token: string };
    const asBob = api(rig.url, bob.token);

    const ws = collectEvents(rig.url, sessionId, rig.server.ownerToken);
    await ws.live;
    await asBob.post(`/session/${sessionId}/message`, { text: "run echo please" });
    await ws.until((e) => e.some((x) => x.kind === "approval.requested"));
    const reqEvt = ws.events.find((e) => e.kind === "approval.requested")!;
    const approvalId = (reqEvt.payload as { approvalId: string }).approvalId;

    // Bob cannot approve his own request; alice can.
    expect((await asBob.post(`/approvals/${approvalId}/resolve`, { resolution: "approved" })).status).toBe(403);
    const pending = (await (await asAlice.get("/approvals/pending")).json()) as {
      approvals: Array<{ id: string }>;
    };
    expect(pending.approvals.map((a) => a.id)).toContain(approvalId);
    expect(
      (await asAlice.post(`/approvals/${approvalId}/resolve`, { resolution: "approved", scope: "session" })).status,
    ).toBe(200);

    await ws.until((e) => e.some((x) => x.kind === "message.agent"));
    const result = ws.events.find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).toContain("hi");
    ws.close();
  });

  test("the host resolves in-process (chat /approve, no HTTP): the parked call resumes", async () => {
    const rig = await makeRig([
      FakeProvider.toolCall("c1", "bash", { command: "echo resumed" }),
      FakeProvider.text("done"),
    ]);
    rig.broker.registerCapability("bash:workspace", alice);

    const asAlice = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    const invite = (await (await asAlice.post(`/session/${sessionId}/invite`)).json()) as { token: string };
    const bob = (await (
      await fetch(`${rig.url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "bob" }),
      })
    ).json()) as { token: string };

    const ws = collectEvents(rig.url, sessionId, rig.server.ownerToken);
    await ws.live;
    await api(rig.url, bob.token).post(`/session/${sessionId}/message`, { text: "run it" });
    await ws.until((e) => e.some((x) => x.kind === "approval.requested"));
    const approvalId = (ws.events.find((e) => e.kind === "approval.requested")!.payload as { approvalId: string })
      .approvalId;

    // The host's terminal shares the server's process: it must resolve through
    // the server so the parked waiter wakes — broker.resolve alone would leave
    // the turn hung, which is the bug this test pins down.
    rig.server.resolveApproval(approvalId, alice, "approved");

    await ws.until((e) => e.some((x) => x.kind === "message.agent"));
    const result = ws.events.find((e) => e.kind === "tool.result")!;
    expect((result.payload as { output: string }).output).toContain("resumed");
    ws.close();
  });

  test("messages during a running turn queue in order, attributed, and all execute", async () => {
    const rig = await makeRig([
      FakeProvider.text("answer one"),
      FakeProvider.text("answer two"),
      FakeProvider.text("answer three"),
    ]);
    const asAlice = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await asAlice.post("/session")).json()) as { sessionId: string };
    const ws = collectEvents(rig.url, sessionId, rig.server.ownerToken);
    await ws.live;
    // Fire three quickly; some will queue behind the running turn.
    await Promise.all([
      asAlice.post(`/session/${sessionId}/message`, { text: "m1" }),
      asAlice.post(`/session/${sessionId}/message`, { text: "m2" }),
      asAlice.post(`/session/${sessionId}/message`, { text: "m3" }),
    ]);
    await ws.until((e) => e.filter((x) => x.kind === "message.agent").length >= 3, 5000);
    const userMsgs = ws.events.filter((e) => e.kind === "message.user").map((e) => e.payload);
    expect(userMsgs).toEqual(["m1", "m2", "m3"]);
    ws.close();
  });
});
