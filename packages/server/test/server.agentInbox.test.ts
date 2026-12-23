// The host side of keyed sends to an agent inbox (#648 follow-up). The inbox
// here is an isolated fake of the durable AgentStore contract: it persists
// key + digest on the job, delivers through submit(..., { requestKey }) or
// steerInput(), and reports a job that will never run via inputDropped().
import { expect, test } from "bun:test";
import {
  AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type ImageAttachment, type Principal, type ScriptedTurn,
} from "@secondaxis/core";
import { HarnessServer, type KeyedSend } from "../src/server";

const owner = { kind: "user", id: "aakash" } as const;
const guest = { kind: "user", id: "guest" } as const;

interface Job { id: number; principal: Principal; text: string; requestKey?: string; digest?: string; queuedAt: number }

/** Survives a host restart: it is handed to each new HarnessServer. */
class FakeInbox {
  jobs: Job[] = [];
  created = 0;
  server!: HarnessServer;
  session = "";
  ownerMessage = (_s: string, principal: Principal, text: string, _images?: ImageAttachment[], send?: KeyedSend) => {
    this.jobs.push({ id: ++this.created, principal, text, ...(send ? { requestKey: send.requestKey, digest: send.digest } : {}), queuedAt: Date.now() });
    return Response.json({ queued: true, position: this.jobs.length, task: 100 + this.created }, { status: 202 });
  };
  keyedInputs = {
    find: (_s: string, p: Principal, key: string) => {
      const i = this.jobs.findIndex((j) => j.requestKey === key && j.principal.id === p.id);
      return i < 0 ? undefined : { digest: this.jobs[i]!.digest!, position: i + 1 };
    },
    list: (_s: string, p: Principal) => this.jobs.flatMap((j, i) => j.requestKey && j.principal.id === p.id
      ? [{ requestKey: j.requestKey, text: j.text, position: i + 1, queuedAt: j.queuedAt }] : []),
    remove: (_s: string, p: Principal, key: string) => {
      const i = this.jobs.findIndex((j) => j.requestKey === key && j.principal.id === p.id);
      if (i < 0) return false;
      this.jobs.splice(i, 1);
      return true;
    },
  };
  control = async () => new Response(null);
  webhook = async () => new Response(null);
  stop() {}
  /** Run the oldest job as a turn, the way the inbox drain does. */
  async deliverNext() {
    const job = this.jobs.shift();
    if (!job) return;
    await this.server.submit(this.session, job.principal, job.text, "main", [], job.requestKey ? { requestKey: job.requestKey } : {}).done;
  }
  /** The job is refused at delivery (e.g. the requester left the Factory). */
  failNext() {
    const job = this.jobs.shift()!;
    if (job.requestKey) this.server.inputDropped(this.session, job.principal, job.requestKey, "failed");
  }
}

function host(ledger: Ledger, session: string, inbox: FakeInbox, turns: ScriptedTurn[]) {
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(), agents: inbox as never,
    makeLoop: (sessionId, l, broker, awaitApproval) => new AgentLoop({
      sessionId, ledger: l, broker, agent: { kind: "agent", id: "main" }, provider: new FakeProvider(turns),
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }), onApprovalNeeded: awaitApproval, tools: [],
    }),
  });
  server.adopt(session);
  (server as unknown as { tokens: Map<string, Principal> }).tokens.set("guest-token", guest);
  (server as unknown as { sessions: Map<string, { members: Map<string, string> }> }).sessions.get(session)!.members.set("user:guest", "driver");
  inbox.server = server;
  inbox.session = session;
  const call = async (method: string, route: string, body?: object, token = server.ownerToken) => {
    const r = await server["route"](new Request("http://localhost/session/" + session + route, {
      method, ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    }), { upgrade: () => false });
    return { status: r!.status, body: await r!.json() as Record<string, unknown> };
  };
  return { server, call, post: (body: object, token?: string) => call("POST", "/message", body, token) };
}

function setup(turns: ScriptedTurn[] = Array.from({ length: 6 }, () => FakeProvider.text("ok"))) {
  const ledger = new Ledger(":memory:");
  const session = ledger.createSession();
  const inbox = new FakeInbox();
  const users = () => ledger.events(session).filter((e) => e.kind === "message.user");
  const drops = () => ledger.events(session).filter((e) => e.kind === "message.dropped");
  return { ledger, session, inbox, users, drops, turns, h: host(ledger, session, inbox, turns) };
}

test("a keyed inbox ack advertises pickup; the job is listed, stamped once on delivery, and retries never add a job", async () => {
  const s = setup();
  const ack = await s.h.post({ text: "plan the release", requestKey: "a-1" });
  expect(ack).toEqual({ status: 202, body: { queued: true, position: 1, task: 101, requestKey: "a-1", pickup: "keyed" } });
  expect(await s.h.post({ text: "plan the release", requestKey: "a-1" })).toEqual(ack);
  expect(s.inbox.created).toBe(1);
  expect((await s.h.call("GET", "/queue")).body.inputs).toEqual([{ requestKey: "a-1", text: "plan the release", position: 1, queuedAt: expect.any(String), streamId: "main" }]);
  await s.inbox.deliverNext();
  expect(s.users().map((e) => [e.payload, e.requestKey])).toEqual([["plan the release", "a-1"]]);
  expect(await s.h.post({ text: "plan the release", requestKey: "a-1" })).toEqual(ack);
  expect(s.inbox.created).toBe(1);
  expect((await s.h.call("DELETE", "/queue/a-1")).body.code).toBe("not_queued");
  s.ledger.close();
});

test("after a host restart the queued job survives but the ack cache does not: a retry still never adds work", async () => {
  const s = setup();
  await s.h.post({ text: "same words", requestKey: "r-1" });
  await s.h.post({ text: "same words", requestKey: "r-2" });
  expect(s.inbox.created).toBe(2);
  // New host process, same durable inbox and ledger.
  s.h.server.stop();
  const h2 = host(s.ledger, s.session, s.inbox, s.turns);
  expect(await h2.post({ text: "same words", requestKey: "r-1" })).toEqual({ status: 202, body: { queued: true, position: 1, streamId: "main", requestKey: "r-1", pickup: "keyed" } });
  expect((await h2.post({ text: "other words", requestKey: "r-1" })).body.code).toBe("request_key_conflict");
  expect(s.inbox.created).toBe(2);
  await s.inbox.deliverNext();
  await s.inbox.deliverNext();
  // Two identical texts, two keys: two messages, each with its own key, in order.
  expect(s.users().map((e) => [e.payload, e.requestKey])).toEqual([["same words", "r-1"], ["same words", "r-2"]]);
  // Delivered after the restart: the host learned the body at pickup, so a retry replays.
  const replay = await h2.post({ text: "same words", requestKey: "r-2" });
  expect(replay).toEqual({ status: 202, body: { accepted: true, streamId: "main", requestKey: "r-2", pickup: "keyed" } });
  expect((await h2.post({ text: "changed", requestKey: "r-2" })).body.code).toBe("request_key_conflict");
  expect(s.inbox.created).toBe(2);
  h2.server.stop();
  s.ledger.close();
});

test("Remove takes the job out of the inbox so it never runs, reports to the author only, and refuses the key afterwards", async () => {
  const s = setup();
  await s.h.post({ text: "mine", requestKey: "m-1" });
  await s.h.post({ text: "theirs", requestKey: "g-1" }, "guest-token");
  expect((await s.h.call("GET", "/queue", undefined, "guest-token")).body.inputs).toEqual([
    { requestKey: "g-1", text: "theirs", position: 2, queuedAt: expect.any(String), streamId: "main" },
  ]);
  expect((await s.h.call("DELETE", "/queue/g-1")).status).toBe(404);
  expect(await s.h.call("DELETE", "/queue/m-1")).toEqual({ status: 200, body: { removed: true, requestKey: "m-1", streamId: "main" } });
  expect(s.drops().map((e) => [e.payload, e.audience])).toEqual([[{ requestKey: "m-1", streamId: "main", reason: "removed" }, "user:aakash"]]);
  await s.inbox.deliverNext();
  expect(s.users().map((e) => e.requestKey)).toEqual(["g-1"]);
  for (const text of ["mine", "anything"])
    expect(await s.h.post({ text, requestKey: "m-1" })).toMatchObject({ status: 409, body: { code: "request_dropped", reason: "removed" } });
  expect(s.inbox.created).toBe(2);
  s.ledger.close();
});

test("delivery wins the race against Remove: a started input is not removable and runs once", async () => {
  const s = setup();
  await s.h.post({ text: "racing", requestKey: "race" });
  const delivering = s.inbox.deliverNext();
  expect((await s.h.call("DELETE", "/queue/race")).body.code).toBe("not_queued");
  await delivering;
  expect(s.users().filter((e) => e.requestKey === "race")).toHaveLength(1);
  expect(s.drops()).toEqual([]);
  s.ledger.close();
});

test("a job refused at delivery is dropped as failed; host shutdown alone drops nothing", async () => {
  const s = setup();
  await s.h.post({ text: "refused", requestKey: "f-1" });
  await s.h.post({ text: "durable", requestKey: "d-1" });
  s.inbox.failNext();
  expect(s.drops().map((e) => (e.payload as { reason: string }).reason)).toEqual(["failed"]);
  expect((await s.h.post({ text: "refused", requestKey: "f-1" })).body).toMatchObject({ code: "request_dropped", reason: "failed" });
  await s.h.server.shutdown();
  expect(s.drops()).toHaveLength(1);
  expect(s.inbox.jobs.map((j) => j.requestKey)).toEqual(["d-1"]);
  s.ledger.close();
});

test("an inbox steer is stamped when consumed, and refused when no turn can take it", async () => {
  let release!: () => void;
  let ready!: () => void;
  const blocked = new Promise<void>((r) => { release = r; });
  const started = new Promise<void>((r) => { ready = r; });
  const ledger = new Ledger(":memory:");
  const session = ledger.createSession();
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(),
    makeLoop: (sessionId, l, broker, awaitApproval) => new AgentLoop({
      sessionId, ledger: l, broker, agent: { kind: "agent", id: "main" },
      provider: new FakeProvider([FakeProvider.toolCall("c", "pause", {}), FakeProvider.text("done"), FakeProvider.toolCall("c2", "pause", {})]),
      workspaces: new WorkspaceManager("none", async () => { throw Error("x"); }), onApprovalNeeded: awaitApproval,
      tools: [{ spec: { name: "pause", description: "p", inputSchema: { type: "object" } }, grounded: false, capability: () => null,
        run: async () => { ready(); await blocked; return "ok"; } }],
    }),
  });
  server.adopt(session);
  const turn = server.submit(session, owner, "initial");
  await started;
  expect(server.steerInput(session, owner, "steer me", "sv-1")).toBe(true);
  release();
  await turn.done;
  expect(ledger.events(session).filter((e) => e.kind === "message.user").map((e) => [e.payload, e.requestKey]))
    .toEqual([["initial", undefined], ["steer me", "sv-1"]]);
  expect(server.steerInput(session, owner, "no turn", "sv-2")).toBe(false);
  ledger.close();
});
