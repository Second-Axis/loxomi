// Send identity (#648/#811): an optional requestKey on a human send, carried
// through ack, queue, pickup (message.user), drop (message.dropped), the
// caller's own queue listing and removal. Fake engine only.
import { expect, test } from "bun:test";
import {
  AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type LedgerEvent, type Principal, type ScriptedTurn,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";

const owner = { kind: "user", id: "aakash" } as const;
const guest = { kind: "user", id: "guest" } as const;
const pause = () => FakeProvider.toolCall("first", "pause", {});
const jpeg = (hex: string) => ({ mediaType: "image/jpeg", data: Buffer.from(hex, "hex").toString("base64") });

type Reply = { status: number; body: Record<string, unknown> };

function fixture(turns: ScriptedTurn[], now?: () => number, agents?: unknown) {
  let server!: HarnessServer;
  const ledger = new Ledger(":memory:", { onAppend: (e) => server?.broadcast(e) });
  const session = ledger.createSession();
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const model = new FakeProvider(turns);
  let failNext = false;
  server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(), ...(now ? { now } : {}), ...(agents ? { agents: agents as never } : {}),
    makeLoop: (sessionId, l, broker, awaitApproval) => new AgentLoop({
      sessionId, ledger: l, broker, agent: { kind: "agent", id: "main" }, provider: model,
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
      onApprovalNeeded: awaitApproval,
      middleware: [{ name: "fail-once", beforeAgent: () => { if (failNext) { failNext = false; throw new Error("engine unavailable"); } } }],
      tools: [{
        spec: { name: "pause", description: "Wait for queued input", inputSchema: { type: "object" } },
        grounded: false, capability: () => null,
        run: async () => { started(); await blocked; return "tool finished"; },
      }],
    }),
  });
  server.adopt(session);
  // A second verified member of the same team session.
  (server as unknown as { tokens: Map<string, Principal> }).tokens.set("guest-token", guest);
  (server as unknown as { sessions: Map<string, { members: Map<string, string> }> }).sessions.get(session)!.members.set("user:guest", "driver");
  // Live sockets per principal, to observe addressed delivery.
  const seen = new Map<string, LedgerEvent[]>();
  const sockets = new Set<unknown>();
  for (const who of ["user:aakash", "user:guest"]) {
    seen.set(who, []);
    sockets.add({ send: (s: string) => { const m = JSON.parse(s); if (m.type === "event") seen.get(who)!.push(m.event); }, close() {}, data: { sessionId: session, principal: who } });
  }
  (server as unknown as { sockets: Map<string, Set<unknown>> }).sockets.set(session, sockets);

  const call = async (method: string, route: string, body?: object, token = server.ownerToken, sid = session): Promise<Reply> => {
    const request = new Request("http://localhost/session/" + sid + route, {
      method, ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
    const response = await server["route"](request, { upgrade: () => false });
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  };
  const users = () => ledger.events(session).filter((e) => e.kind === "message.user");
  const drops = () => ledger.events(session).filter((e) => e.kind === "message.dropped");
  const busy = async () => { const turn = server.submit(session, owner, "initial"); await ready; return turn; };
  return {
    server, ledger, session, model, call, users, drops, busy, release, seen,
    failNextTurn: () => { failNext = true; },
    post: (body: object, token?: string, route = "/message") => call("POST", route, body, token),
  };
}

test("identical text sent twice with two keys queues twice and delivers two message.user in FIFO, each with its own key", async () => {
  const f = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f.busy();
  const a = await f.post({ text: "same words", requestKey: "key-a" });
  const b = await f.post({ text: "same words", requestKey: "key-b" });
  expect(a).toEqual({ status: 202, body: { queued: true, position: 1, streamId: "main", requestKey: "key-a", pickup: "keyed" } });
  expect(b).toEqual({ status: 202, body: { queued: true, position: 2, streamId: "main", requestKey: "key-b", pickup: "keyed" } });
  f.release();
  await turn.done;
  expect(f.users().map((e) => [e.payload, e.requestKey])).toEqual([
    ["initial", undefined], ["same words", "key-a"], ["same words", "key-b"],
  ]);
  // The key is a field, never part of the text the model reads.
  expect(JSON.stringify(f.model.requests.at(-1)!.messages)).not.toContain("key-a");
  // users() reads stored rows back, so the key round-trips through the ledger columns.
  f.ledger.close();
});

test("a lost ack retried with the same key replays the original ack verbatim and runs exactly one turn", async () => {
  const f = fixture([FakeProvider.text("one"), FakeProvider.text("unexpected")]);
  const first = await f.post({ text: "do it", requestKey: "retry-1" });
  expect(first).toEqual({ status: 202, body: { accepted: true, streamId: "main", requestKey: "retry-1", pickup: "keyed" } });
  await f.server["sessions"].get(f.session)!.streams.get("main")!.idle;
  const eventsBefore = f.ledger.events(f.session).length;
  const again = await f.post({ text: "do it", requestKey: "retry-1" });
  expect(again).toEqual(first);
  expect(f.ledger.events(f.session)).toHaveLength(eventsBefore);
  expect(f.users().filter((e) => e.requestKey === "retry-1")).toHaveLength(1);
  expect(f.model.requests).toHaveLength(1);

  // A queued send replays its queued ack too, without a second queue entry or draft.
  const f2 = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f2.busy();
  const queued = await f2.post({ text: "later", requestKey: "q-1" });
  const drafts = () => f2.ledger.events(f2.session).filter((e) => e.kind === "draft.updated").length;
  const draftCount = drafts();
  expect(await f2.post({ text: "later", requestKey: "q-1" })).toEqual(queued);
  expect(drafts()).toBe(draftCount);
  expect((await f2.call("GET", "/queue")).body.inputs).toHaveLength(1);
  f2.release();
  await turn.done;
  expect(f2.users().filter((e) => e.requestKey === "q-1")).toHaveLength(1);
  f.ledger.close();
  f2.ledger.close();
});

test("the same key with a different body is a 409 request_key_conflict and queues nothing", async () => {
  const f = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f.busy();
  await f.post({ text: "first body", requestKey: "k" });
  const conflict = await f.post({ text: "other body", requestKey: "k" });
  expect(conflict.status).toBe(409);
  expect(conflict.body.code).toBe("request_key_conflict");
  expect((await f.call("GET", "/queue")).body.inputs).toHaveLength(1);
  f.release();
  await turn.done;
  expect(f.users().map((e) => e.payload)).toEqual(["initial", "first body"]);
  f.ledger.close();
});

test("malformed keys are rejected; a missing key keeps today's ack", async () => {
  const f = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f.busy();
  for (const requestKey of ["", "has space", "x".repeat(129), 7, null, "ü"])
    expect(await f.post({ text: "x", requestKey })).toMatchObject({ status: 400, body: { code: "invalid" } });
  expect(await f.post({ text: "plain" })).toEqual({ status: 202, body: { queued: true, position: 1, streamId: "main" } });
  expect((await f.call("GET", "/queue")).body.inputs).toEqual([]);
  f.release();
  await turn.done;
  expect(f.users().at(-1)).not.toHaveProperty("requestKey");
  expect(f.drops()).toEqual([]);
  f.ledger.close();
});

test("the images route has the same identity: replay, conflict on different image bytes, listing with type and size", async () => {
  const f = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f.busy();
  const body = { text: "look", images: [jpeg("ffd8ffd9")], requestKey: "img-1" };
  const first = await f.post(body, undefined, "/images");
  expect(first).toEqual({ status: 202, body: { queued: true, position: 1, streamId: "main", requestKey: "img-1", pickup: "keyed" } });
  expect(await f.post(body, undefined, "/images")).toEqual(first);
  const other = await f.post({ ...body, images: [jpeg("ffd8ff00d9")] }, undefined, "/images");
  expect([other.status, other.body.code]).toEqual([409, "request_key_conflict"]);
  // Text-only on /message with the same key is a different body.
  expect((await f.post({ text: "look", requestKey: "img-1" })).status).toBe(409);
  const listed = (await f.call("GET", "/queue")).body.inputs as Array<Record<string, unknown>>;
  expect(listed).toEqual([{ requestKey: "img-1", text: "look", images: [{ mediaType: "image/jpeg", size: 4 }], position: 1, queuedAt: expect.any(String), streamId: "main" }]);
  f.release();
  await turn.done;
  expect(f.users().filter((e) => e.requestKey === "img-1")).toHaveLength(1);
  f.ledger.close();
});

test("stopping the host drops each queued keyed input with message.dropped stopped, to its author only, and none run", async () => {
  const f = fixture([pause(), FakeProvider.text("unexpected"), FakeProvider.text("unexpected")]);
  const turn = await f.busy();
  await f.post({ text: "one", requestKey: "s-1" });
  await f.post({ text: "two", requestKey: "s-2" }, "guest-token");
  await f.post({ text: "unkeyed" });
  const stopping = f.server.shutdown();
  f.release();
  await Promise.all([stopping, turn.done]);
  expect(f.drops().map((e) => [e.payload, e.requestKey, e.audience, e.author.kind])).toEqual([
    [{ requestKey: "s-1", streamId: "main", reason: "stopped" }, "s-1", "user:aakash", "system"],
    [{ requestKey: "s-2", streamId: "main", reason: "stopped" }, "s-2", "user:guest", "system"],
  ]);
  expect(f.users().map((e) => e.payload)).toEqual(["initial"]);
  // Addressed delivery: each member's live feed carries only their own drop.
  expect(f.seen.get("user:aakash")!.filter((e) => e.kind === "message.dropped").map((e) => e.requestKey)).toEqual(["s-1"]);
  expect(f.seen.get("user:guest")!.filter((e) => e.kind === "message.dropped").map((e) => e.requestKey)).toEqual(["s-2"]);
  // Drops never join the conversation branch the model reads.
  expect(f.ledger.branch(f.session).some((e) => e.kind === "message.dropped")).toBe(false);
  f.ledger.close();
});

test("POST /stop keeps queued input (unchanged); a dropped key retried is 409 request_dropped and never delivered", async () => {
  const f = fixture([pause(), FakeProvider.text("ran queued")]);
  const turn = await f.busy();
  await f.post({ text: "keep me", requestKey: "keep" });
  await f.post({ text: "remove me", requestKey: "gone" });
  expect((await f.call("DELETE", "/queue/gone")).body).toEqual({ removed: true, requestKey: "gone", streamId: "main" });
  expect((await f.call("POST", "/stop", {})).body.interrupted).toBe(true);
  f.release();
  await turn.done;
  expect(f.users().map((e) => [e.payload, e.requestKey])).toEqual([["initial", undefined], ["keep me", "keep"]]);
  for (const text of ["remove me", "any other body"]) {
    const retry = await f.post({ text, requestKey: "gone" });
    expect(retry).toMatchObject({ status: 409, body: { code: "request_dropped", reason: "removed", requestKey: "gone" } });
  }
  await f.server["sessions"].get(f.session)!.streams.get("main")!.idle;
  expect(f.users().filter((e) => e.requestKey === "gone")).toEqual([]);
  expect(f.drops().map((e) => (e.payload as { reason: string }).reason)).toEqual(["removed"]);
  f.ledger.close();
});

test("a turn that fails before recording its input drops it as failed; a retry with that key is refused", async () => {
  const f = fixture([FakeProvider.text("unexpected")]);
  f.failNextTurn();
  const ack = await f.post({ text: "will fail", requestKey: "f-1" });
  expect(ack.body).toEqual({ accepted: true, streamId: "main", requestKey: "f-1", pickup: "keyed" });
  await f.server["sessions"].get(f.session)!.streams.get("main")!.idle;
  expect(f.users()).toEqual([]);
  expect(f.drops().map((e) => [e.payload, e.audience])).toEqual([[{ requestKey: "f-1", streamId: "main", reason: "failed" }, "user:aakash"]]);
  expect(await f.post({ text: "will fail", requestKey: "f-1" })).toMatchObject({ status: 409, body: { code: "request_dropped", reason: "failed" } });
  // An explicit resend uses a new key and runs once.
  expect((await f.post({ text: "will fail", requestKey: "f-2" })).body).toEqual({ accepted: true, streamId: "main", requestKey: "f-2", pickup: "keyed" });
  await f.server["sessions"].get(f.session)!.streams.get("main")!.idle;
  expect(f.users().map((e) => e.requestKey)).toEqual(["f-2"]);
  f.ledger.close();
});

test("GET /queue lists only the caller's own keyed inputs; DELETE removes only the caller's own", async () => {
  const f = fixture([pause(), FakeProvider.text("done"), FakeProvider.text("guest"), FakeProvider.text("agent")]);
  const turn = await f.busy();
  await f.post({ text: "mine 1", requestKey: "o-1" });
  await f.post({ text: "theirs", requestKey: "g-1" }, "guest-token");
  await f.post({ text: "mine unkeyed" });
  f.server.submit(f.session, { kind: "agent", id: "backend-lead" }, "agent input");
  f.server.submit(f.session, owner, "wake", "main", [], { internal: true });
  await f.post({ text: "mine 2", requestKey: "o-2" });
  const mine = (await f.call("GET", "/queue")).body.inputs as Array<{ requestKey: string; position: number }>;
  expect(mine.map((i) => [i.requestKey, i.position])).toEqual([["o-1", 1], ["o-2", 6]]);
  const theirs = (await f.call("GET", "/queue", undefined, "guest-token")).body.inputs as Array<{ requestKey: string; text: string }>;
  expect(theirs.map((i) => [i.requestKey, i.text])).toEqual([["g-1", "theirs"]]);
  // Another member's key looks exactly like an unknown one.
  expect(await f.call("DELETE", "/queue/g-1")).toEqual({ status: 404, body: { code: "not_queued", error: expect.any(String) } });
  expect(await f.call("DELETE", "/queue/nope")).toEqual({ status: 404, body: { code: "not_queued", error: expect.any(String) } });
  expect((await f.call("DELETE", "/queue/o-1")).status).toBe(200);
  expect((await f.call("DELETE", "/queue/o-1")).status).toBe(404);
  expect(f.seen.get("user:guest")!.some((e) => e.kind === "message.dropped")).toBe(false);
  // Non-members cannot read or remove anything.
  (f.server as unknown as { tokens: Map<string, Principal> }).tokens.set("stranger", { kind: "user", id: "stranger" });
  expect((await f.call("GET", "/queue", undefined, "stranger")).status).toBe(403);
  expect((await f.call("DELETE", "/queue/g-1", undefined, "stranger")).status).toBe(403);
  expect((await f.call("GET", "/queue?stream=missing")).status).toBe(404);
  f.release();
  await turn.done;
  expect(f.users().some((e) => e.requestKey === "o-1")).toBe(false);
  expect(f.users().filter((e) => e.requestKey === "g-1")).toHaveLength(1);
  f.ledger.close();
});

test("a started input cannot be removed, and keeps replaying its ack", async () => {
  const f = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f.busy();
  const ack = await f.post({ text: "follow", requestKey: "st-1" });
  f.release();
  await turn.done;
  expect(f.users().filter((e) => e.requestKey === "st-1")).toHaveLength(1);
  expect((await f.call("DELETE", "/queue/st-1")).body.code).toBe("not_queued");
  expect(await f.post({ text: "follow", requestKey: "st-1" })).toEqual(ack);
  f.ledger.close();
});

test("explicit steer is unaffected by keys", async () => {
  const f = fixture([pause(), FakeProvider.text("steered")]);
  const turn = await f.busy();
  expect(await f.call("POST", "/steer", { text: "adjust" })).toEqual({ status: 202, body: { steered: true, streamId: "main" } });
  f.release();
  await turn.done;
  expect(f.users().map((e) => [e.payload, e.requestKey])).toEqual([["initial", undefined], ["adjust", undefined]]);
  f.ledger.close();
});

test("keys are isolated per session, per principal and per stream", async () => {
  const a = fixture([FakeProvider.text("a")]);
  const b = fixture([FakeProvider.text("b")]);
  expect((await a.post({ text: "hello", requestKey: "shared" })).status).toBe(202);
  expect((await b.post({ text: "different", requestKey: "shared" })).status).toBe(202);
  await a.server["sessions"].get(a.session)!.streams.get("main")!.idle;
  await b.server["sessions"].get(b.session)!.streams.get("main")!.idle;
  expect(a.users().map((e) => e.payload)).toEqual(["hello"]);
  expect(b.users().map((e) => e.payload)).toEqual(["different"]);

  // Two members using the same key in one session never collide.
  const c = fixture([pause(), FakeProvider.text("done"), FakeProvider.text("guest")]);
  const turn = await c.busy();
  await c.post({ text: "owner text", requestKey: "same" });
  expect((await c.post({ text: "guest text", requestKey: "same" }, "guest-token")).body).toEqual({ queued: true, position: 2, streamId: "main", requestKey: "same", pickup: "keyed" });
  c.release();
  await turn.done;
  expect(c.users().filter((e) => e.requestKey === "same").map((e) => [e.author.id, e.payload])).toEqual([["aakash", "owner text"], ["guest", "guest text"]]);
  for (const f of [a, b, c]) f.ledger.close();
});

test("addressed events are filtered on reconnect catch-up as well as live", async () => {
  const f = fixture([pause(), FakeProvider.text("x")]);
  const turn = await f.busy();
  await f.post({ text: "drop me", requestKey: "rc-1" });
  await f.call("DELETE", "/queue/rc-1");
  f.release();
  await turn.done;
  const { url } = f.server.start();
  const catchUp = (token: string) => new Promise<LedgerEvent[]>((resolve, reject) => {
    const got: LedgerEvent[] = [];
    const ws = new WebSocket(url.replace("http", "ws") + "/session/" + f.session + "/events", { headers: { authorization: "Bearer " + token } } as never);
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.type === "event") got.push(msg.event);
      if (msg.type === "live") { ws.close(); resolve(got); }
    };
    ws.onerror = () => reject(new Error("socket failed"));
  });
  try {
    const mine = await catchUp(f.server.ownerToken);
    const theirs = await catchUp("guest-token");
    expect(mine.filter((e) => e.kind === "message.dropped").map((e) => e.requestKey)).toEqual(["rc-1"]);
    expect(theirs.some((e) => e.kind === "message.dropped")).toBe(false);
    // Everything else is shared: both see the same conversation.
    expect(theirs.filter((e) => e.kind === "message.user").length).toBe(mine.filter((e) => e.kind === "message.user").length);
  } finally {
    f.server.stop();
    f.ledger.close();
  }
});

test("the dedupe window is 10 minutes and the last 256 keys per session; a still-queued input is never forgotten", async () => {
  let t = Date.parse("2026-12-14T00:00:00Z");
  const f = fixture([pause(), ...Array.from({ length: 300 }, () => FakeProvider.text("ok"))], () => t);
  const turn = await f.busy();
  const queued = await f.post({ text: "waiting", requestKey: "held" });
  t += 11 * 60_000;
  // Still queued after the window: the retry replays instead of queueing twice.
  expect(await f.post({ text: "waiting", requestKey: "held" })).toEqual(queued);
  f.release();
  await turn.done;
  const idle = () => f.server["sessions"].get(f.session)!.streams.get("main")!.idle;
  expect((await f.post({ text: "a", requestKey: "old" })).status).toBe(202);
  await idle();
  t += 9 * 60_000;
  expect((await f.post({ text: "b", requestKey: "old" })).status).toBe(409);
  t += 2 * 60_000;
  // Past the window the key is free again (documented limit).
  expect((await f.post({ text: "b", requestKey: "old" })).body).toEqual({ accepted: true, streamId: "main", requestKey: "old", pickup: "keyed" });
  await idle();
  for (let i = 0; i < 256; i++) { await f.post({ text: "n" + i, requestKey: "n" + i }); await idle(); }
  expect(f.server["sessions"].get(f.session)!.sends.size).toBe(256);
  // n0..n255 are the newest 256; one more send evicts n0 only.
  await f.post({ text: "n256", requestKey: "n256" });
  await idle();
  expect(f.server["sessions"].get(f.session)!.sends.size).toBe(256);
  expect((await f.post({ text: "different", requestKey: "n0" })).status).toBe(202);
  await idle();
  expect((await f.post({ text: "different", requestKey: "n2" })).status).toBe(409);
  await idle();
  f.ledger.close();
});

test("agent sessions (owner inbox) get ack replay and the echoed key; error answers are never recorded", async () => {
  const delivered: string[] = [];
  let paused = true;
  const agents = {
    control: async () => new Response(null), webhook: async () => new Response(null), stop() {},
    ownerMessage: (_s: string, _p: Principal, text: string) => {
      if (paused) return Response.json({ error: "Agent paused" }, { status: 409 });
      delivered.push(text);
      return Response.json({ queued: true, position: delivered.length }, { status: 202 });
    },
  };
  const f = fixture([], undefined, agents);
  expect(await f.post({ text: "hi", requestKey: "ag-1" })).toEqual({ status: 409, body: { error: "Agent paused" } });
  paused = false;
  const ack = await f.post({ text: "hi", requestKey: "ag-1" });
  expect(ack).toEqual({ status: 202, body: { queued: true, position: 1, requestKey: "ag-1" } });
  expect(await f.post({ text: "hi", requestKey: "ag-1" })).toEqual(ack);
  expect((await f.post({ text: "changed", requestKey: "ag-1" })).body.code).toBe("request_key_conflict");
  expect(delivered).toEqual(["hi"]);
  // Without a key the inbox answer passes through untouched.
  expect(await f.post({ text: "plain" })).toEqual({ status: 202, body: { queued: true, position: 2 } });
  f.ledger.close();
});

test("a keyed steer is stamped when consumed, advertises pickup, and replays", async () => {
  const f = fixture([pause(), FakeProvider.text("done")]);
  const turn = await f.busy();
  const ack = await f.post({ text: "nudge", steer: true, requestKey: "st-flag" });
  expect(ack).toEqual({ status: 202, body: { steered: true, streamId: "main", requestKey: "st-flag", pickup: "keyed" } });
  expect(await f.post({ text: "nudge", steer: true, requestKey: "st-flag" })).toEqual(ack);
  expect((await f.post({ text: "unkeyed" })).body).not.toHaveProperty("pickup");
  f.release();
  await turn.done;
  expect(f.users().filter((e) => e.requestKey === "st-flag").map((e) => e.payload)).toEqual(["nudge"]);
  expect(await f.post({ text: "nudge", steer: true, requestKey: "st-flag" })).toEqual(ack);
  f.ledger.close();
});

test("a keyed steer the stopped turn never consumed is dropped as stopped, to its author", async () => {
  const f = fixture([pause(), FakeProvider.text("unexpected")]);
  const turn = await f.busy();
  await f.post({ text: "too late", steer: true, requestKey: "st-stop" });
  await f.call("POST", "/stop", {});
  f.release();
  await turn.done;
  expect(f.users().some((e) => e.requestKey === "st-stop")).toBe(false);
  expect(f.drops().map((e) => [e.payload, e.audience])).toEqual([[{ requestKey: "st-stop", streamId: "main", reason: "stopped" }, "user:aakash"]]);
  expect(await f.post({ text: "too late", steer: true, requestKey: "st-stop" })).toMatchObject({ status: 409, body: { code: "request_dropped", reason: "stopped" } });
  f.ledger.close();
});
