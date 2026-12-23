// #1030: send identity (#648) on top of initiator threading (#615/#801).
// Every queued input runs with its own initiator, never inherited from the
// turn before it; runTurn receives the initiator and requestKey/onInput
// together; a keyed steer passes the same initiator check as an unkeyed one;
// and a host shutdown never reports a durable inbox job dropped. Fakes only.
import { expect, test } from "bun:test";
import {
  AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager,
  type Principal, type ScriptedTurn, type UserPrincipal,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";

const owner = { kind: "user", id: "aakash" } as const;
const guest = { kind: "user", id: "guest" } as const;
const member = { kind: "agent", id: "backend-lead" } as const;
const pause = () => FakeProvider.toolCall("first", "pause", {});

type Run = { author: string; initiator?: string; requestKey?: string; onInput: boolean };

function fixture(turns: ScriptedTurn[]) {
  let server!: HarnessServer;
  const ledger = new Ledger(":memory:", { onAppend: (e) => server?.broadcast(e) });
  const session = ledger.createSession();
  const runs: Run[] = [];
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const model = new FakeProvider(turns);
  // The real loop, observed at the scheduler boundary.
  class Observed extends AgentLoop {
    override runTurn(author: Principal, text: string, opts: Parameters<AgentLoop["runTurn"]>[2] = {}) {
      runs.push({
        author: author.kind + ":" + author.id,
        ...(opts.initiator ? { initiator: opts.initiator.id } : {}),
        ...(opts.requestKey ? { requestKey: opts.requestKey } : {}),
        onInput: typeof opts.onInput === "function",
      });
      return super.runTurn(author, text, opts);
    }
  }
  server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(),
    makeLoop: (sessionId, l, broker, awaitApproval) => new Observed({
      sessionId, ledger: l, broker, owner, agent: { kind: "agent", id: "main" }, provider: model,
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
      onApprovalNeeded: awaitApproval,
      tools: [{
        spec: { name: "pause", description: "Wait for queued input", inputSchema: { type: "object" } },
        grounded: false, capability: () => null,
        run: async () => { started(); await blocked; return "tool finished"; },
      }],
    }),
  });
  server.adopt(session);
  const post = async (body: object) => {
    const request = new Request("http://localhost/session/" + session + "/message", {
      method: "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + server.ownerToken, "content-type": "application/json" },
    });
    const response = await server["route"](request, { upgrade: () => false });
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  };
  /** A member's turn working for `initiator`, held at its first tool call. */
  const memberBusy = async (initiator: UserPrincipal) => {
    const turn = server.submit(session, member, "member work", "main", [], { initiator });
    await ready;
    return turn;
  };
  const ownerBusy = async () => { const turn = server.submit(session, owner, "owner work"); await ready; return turn; };
  const users = () => ledger.events(session).filter((e) => e.kind === "message.user");
  const drops = () => ledger.events(session).filter((e) => e.kind === "message.dropped");
  return { server, ledger, session, runs, release, post, memberBusy, ownerBusy, users, drops };
}

test("a member's queued follow-up runs with that member's initiator behind an owner turn, never the owner's", async () => {
  const f = fixture([pause(), FakeProvider.text("owner done"), FakeProvider.text("member done")]);
  const turn = await f.ownerBusy();
  const queued = f.server.submit(f.session, member, "member follow-up", "main", [], { initiator: guest, internal: true });
  expect(queued.queued).toBe(true);
  f.release();
  await turn.done;
  expect(f.runs).toEqual([
    { author: "user:aakash", onInput: true },
    { author: "agent:backend-lead", initiator: "guest", onInput: true },
  ]);
  f.ledger.close();
});

test("the reverse: a keyed owner send queued behind a member turn runs for the owner, with its key, never the member's initiator", async () => {
  const f = fixture([pause(), FakeProvider.text("member done"), FakeProvider.text("owner done")]);
  const turn = await f.memberBusy(guest);
  const ack = await f.post({ text: "owner follow-up", requestKey: "own-1" });
  expect(ack).toMatchObject({ status: 202, body: { queued: true, requestKey: "own-1", pickup: "keyed" } });
  f.release();
  await turn.done;
  expect(f.runs).toEqual([
    { author: "agent:backend-lead", initiator: "guest", onInput: true },
    { author: "user:aakash", requestKey: "own-1", onInput: true },
  ]);
  // Not folded into the member's turn: it is its own turn's input, stamped once.
  expect(f.users().filter((e) => e.requestKey === "own-1").map((e) => e.payload)).toEqual(["owner follow-up"]);
  expect(f.drops()).toEqual([]);
  f.ledger.close();
});

test("a keyed steer from a different initiator is refused exactly like an unkeyed one, then runs as its own turn", async () => {
  const f = fixture([pause(), FakeProvider.text("member done"), FakeProvider.text("unkeyed done"), FakeProvider.text("keyed done")]);
  const turn = await f.memberBusy(guest);
  const unkeyed = await f.post({ text: "steer plain", steer: true });
  const keyed = await f.post({ text: "steer keyed", steer: true, requestKey: "st-x" });
  // Neither was steered into the guest-billed turn; both fell back to the queue.
  expect(unkeyed.body).not.toHaveProperty("steered");
  expect(keyed.body).not.toHaveProperty("steered");
  expect(unkeyed).toMatchObject({ status: 202, body: { queued: true, position: 1 } });
  expect(keyed).toMatchObject({ status: 202, body: { queued: true, position: 2, requestKey: "st-x", pickup: "keyed" } });
  // The inbox seam's steer is refused by the same check.
  expect(f.server.steerInput(f.session, owner, "inbox steer", "st-inbox")).toBe(false);
  f.release();
  await turn.done;
  expect(f.runs.map((r) => [r.author, r.initiator, r.requestKey])).toEqual([
    ["agent:backend-lead", "guest", undefined],
    ["user:aakash", undefined, undefined],
    ["user:aakash", undefined, "st-x"],
  ]);
  expect(f.drops()).toEqual([]);
  f.ledger.close();
});

test("control: the same keyed steer is accepted into a member turn working for the owner", async () => {
  const f = fixture([pause(), FakeProvider.text("member done")]);
  const turn = await f.memberBusy(owner);
  expect(await f.post({ text: "steer keyed", steer: true, requestKey: "st-ok" })).toEqual({
    status: 202, body: { steered: true, streamId: "main", requestKey: "st-ok", pickup: "keyed" },
  });
  f.release();
  await turn.done;
  expect(f.runs).toHaveLength(1);
  expect(f.users().filter((e) => e.requestKey === "st-ok").map((e) => e.payload)).toEqual(["steer keyed"]);
  f.ledger.close();
});

test("host shutdown drops a plain session's queued keyed input as stopped, but never a durable inbox job", async () => {
  const f = fixture([pause(), FakeProvider.text("unexpected")]);
  const turn = await f.ownerBusy();
  await f.post({ text: "plain queued", requestKey: "plain-1" });
  const inbox = f.server.submit(f.session, owner, "inbox job", "main", [], { requestKey: "inbox-1" });
  expect(inbox.queued).toBe(true);
  const shutdown = f.server.shutdown();
  f.release();
  await shutdown;
  await turn.done;
  expect(f.drops().map((e) => e.payload)).toEqual([{ requestKey: "plain-1", streamId: "main", reason: "stopped" }]);
  expect(f.users().some((e) => e.requestKey === "inbox-1" || e.requestKey === "plain-1")).toBe(false);
  f.ledger.close();
});
