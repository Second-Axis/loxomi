// #2777: a GET /sessions row says when its running main turn is blocked on
// THIS caller's approval or answer, instead of reading as plain "Working".
// Real HarnessServer, real AgentLoop, broker and HTTP routes; scripted
// providers and a fake native engine, no model. The fixtures under
// fixtures/session-waiting/ are the rows the real server returned here.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentLoop,
  askUserTool,
  CapabilityBroker,
  FakeProvider,
  Ledger,
  WorkspaceManager,
  type Principal,
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
  type ScriptedTurn,
  type SessionEngine,
  type SessionRequest,
  type TurnResult,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";

const alice = { kind: "user", id: "alice", name: "alice" } as const;
// Sentinels: none of these may ever appear in a /sessions response.
const TOOL = "deploy_sentinel_private";
const INPUT = "INPUT-PRIVATE";
const QUESTION = "QUESTION-PRIVATE?";
/** The row keys hosts sent before #2777 (dev 1405d78). */
const LEGACY_KEYS = ["sessionId", "role", "members", "events", "running", "streams"];

/** Holds selected provider calls until released. */
class GateProvider implements Provider {
  readonly id = "fake:gate";
  private inner: FakeProvider;
  private calls = 0;
  constructor(turns: ScriptedTurn[], private gates: Map<number, Promise<void>> = new Map()) {
    this.inner = new FakeProvider(turns);
  }
  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    const gate = this.gates.get(this.calls++);
    if (gate) await gate;
    yield* this.inner.stream(req);
  }
}

/** A native engine: it may run tool calls in parallel and may die mid-turn. */
class Engine implements SessionEngine {
  readonly id = "fake:engine";
  constructor(private body: (req: SessionRequest) => Promise<void>) {}
  async run(req: SessionRequest): Promise<TurnResult> {
    await this.body(req);
    return { text: "done", stopReason: "end", toolRounds: 1, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, autoContinues: 0 };
  }
}

const gated = () => FakeProvider.toolCall("c1", TOOL, { command: INPUT });
const asked = (of?: string) => FakeProvider.toolCall("c1", "ask_user", { question: QUESTION, ...(of ? { of } : {}) });

type Plan = { agent?: string; main: () => Provider | SessionEngine; branch?: () => Provider | SessionEngine };
type Row = { sessionId: string; role: string; members: number; events: number; running: boolean; streams: number; waiting?: string };

let servers: HarnessServer[] = [];
afterEach(() => {
  for (const s of servers) s.stop();
  servers = [];
});

function rig() {
  const ledger = new Ledger(":memory:");
  const broker = new CapabilityBroker();
  const plans = new Map<string, Plan>();
  const server: HarnessServer = new HarnessServer({
    owner: alice, ledger, broker,
    makeLoop: (sessionId, l, b, awaitApproval, roster, opts) => {
      const plan = plans.get(sessionId)!;
      const streamId = opts?.streamId ?? "main";
      return new AgentLoop({
        sessionId, ledger: l, broker: b, owner: alice,
        agent: { kind: "agent", id: streamId === "main" ? plan.agent ?? "main" : "main" },
        provider: streamId === "main" ? plan.main() : plan.branch!(),
        workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
        onApprovalNeeded: awaitApproval,
        policy: { [TOOL]: { "*": "ask" } },
        tools: [
          {
            spec: { name: TOOL, description: "gated", inputSchema: { type: "object" } },
            grounded: false, capability: () => null, run: async () => "ran",
          },
          // Wired as the CLI host wires it (main.ts makeLoop): routed through the server, per stream.
          askUserTool({ ask: (r, signal) => server.askQuestion(sessionId, r, signal, streamId), roster }),
        ],
      });
    },
  });
  servers.push(server);
  const session = (plan: Plan) => {
    const id = ledger.createSession();
    plans.set(id, plan);
    server.adopt(id);
    return id;
  };
  const call = async (method: string, path: string, body?: object, token = server.ownerToken) => {
    const res = await server["route"](new Request("http://localhost" + path, {
      method, ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    }), { upgrade: () => false });
    return { status: res!.status, json: await res!.json() as any };
  };
  const secrets = new Set<string>([TOOL, INPUT, QUESTION]);
  /** One GET /sessions, with the guarantees every response must keep. */
  const rows = async (token = server.ownerToken): Promise<Row[]> => {
    for (const a of broker.pendingFor(alice)) secrets.add(a.id);
    for (const s of plans.keys()) for (const q of server.pendingQuestions(s, alice)) secrets.add(q.id);
    const res = await server["route"](new Request("http://localhost/sessions", {
      headers: { authorization: "Bearer " + token },
    }), { upgrade: () => false });
    const text = await res!.text();
    expect(res!.status).toBe(200);
    for (const s of secrets) expect(text).not.toContain(s);
    const list = (JSON.parse(text) as { sessions: Row[] }).sessions;
    for (const r of list) {
      if (!("waiting" in r)) continue;
      expect(["approval", "answer"]).toContain(r.waiting!);
      expect(r.running).toBe(true);
    }
    return list;
  };
  const row = async (sessionId: string, token?: string) => {
    const r = (await rows(token)).find((x) => x.sessionId === sessionId);
    expect(r).toBeDefined();
    return r!;
  };
  const join = async (sessionId: string, name: string, role: "driver" | "viewer") => {
    const invite = await call("POST", "/session/" + sessionId + "/invite", { role });
    const joined = await call("POST", invite.json.joinPath, { name }, "");
    expect(joined.status).toBe(200);
    return joined.json.token as string;
  };
  /** #2807: the host's in-memory approval → stream attribution. */
  const streamOf = server["approvalStream"] as Map<string, string>;
  return { ledger, broker, server, session, call, rows, row, join, streamOf };
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

const FIXTURES = join(import.meta.dir, "fixtures", "session-waiting");
const CASES = [
  "running-no-wait", "approval", "answer", "both", "other-user", "branch-wait", "cleared-after-answer",
  "cancelled", "turn-failed-while-waiting", "agent-session", "legacy-omission", "idle-stale", "approval-with-branch",
];
/** The committed fixture must be byte-identical to the row the real host returned.
 *  The session id is the only placeholder. A missing file is written once from this run. */
function expectFixture(name: string, row: Row) {
  expect(CASES).toContain(name);
  const text = JSON.stringify({ ...row, sessionId: "<sessionId>" }, null, 2) + "\n";
  const path = join(FIXTURES, name + ".json");
  if (!existsSync(path)) {
    mkdirSync(FIXTURES, { recursive: true });
    writeFileSync(path, text);
  }
  expect(text).toBe(readFileSync(path, "utf8"));
}

test("approval: a main turn blocked on the caller's approval says so; the first response after the decision drops it while running stays", async () => {
  const f = rig();
  const after = Promise.withResolvers<void>();
  const s = f.session({ main: () => new GateProvider([gated(), FakeProvider.text("done")], new Map([[1, after.promise]])) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1);

  const waiting = await f.row(s);
  expect(waiting).toMatchObject({ running: true, waiting: "approval" });
  expectFixture("approval", waiting);
  // What an older host sends for the very same moment: the field is absent, not null.
  const { waiting: _w, ...legacy } = waiting;
  expect(Object.keys(legacy)).toEqual(LEGACY_KEYS);
  expectFixture("legacy-omission", legacy);

  const id = f.server.liveApprovals(alice)[0]!.id;
  expect(f.streamOf.get(id)).toBe("main");
  f.server.resolveApproval(id, alice, "approved");
  const decided = await f.row(s);
  expect(decided.running).toBe(true);
  expect("waiting" in decided).toBe(false);
  // The decision drops the attribution with the waiter.
  expect(f.streamOf.has(id)).toBe(false);
  expect(f.streamOf.size).toBe(0);
  after.resolve();
  await turn.done;
  expect(await f.row(s)).toMatchObject({ running: false });
});

test("answer: a question for the caller says \"answer\"; answered, the next response drops it", async () => {
  const f = rig();
  const after = Promise.withResolvers<void>();
  const s = f.session({ main: () => new GateProvider([asked(), FakeProvider.text("done")], new Map([[1, after.promise]])) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.pendingQuestions(s, alice).length === 1);

  const waiting = await f.row(s);
  expect(waiting).toMatchObject({ running: true, waiting: "answer" });
  expectFixture("answer", waiting);

  const q = f.server.pendingQuestions(s, alice)[0]!;
  expect(await f.call("POST", "/questions/" + q.id + "/answer", { answer: "yes" })).toMatchObject({ status: 200 });
  const answered = await f.row(s);
  expect(answered.running).toBe(true);
  expect("waiting" in answered).toBe(false);
  expectFixture("cleared-after-answer", answered);
  after.resolve();
  await turn.done;
});

test("a running main turn with nothing pending has no field", async () => {
  const f = rig();
  const hold = Promise.withResolvers<void>();
  const s = f.session({ main: () => new GateProvider([FakeProvider.text("done")], new Map([[0, hold.promise]])) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.ledger.events(s).some((e) => e.kind === "message.user"));
  const running = await f.row(s);
  expect(running.running).toBe(true);
  expect("waiting" in running).toBe(false);
  expectFixture("running-no-wait", running);
  hold.resolve();
  await turn.done;
});

test("both pending on main (a native engine's parallel calls): approval wins, then answer once the approval is decided", async () => {
  const f = rig();
  const s = f.session({ main: () => new Engine(async (req) => {
    await Promise.all([
      req.call({ id: "c1", tool: TOOL, input: { command: INPUT } }),
      req.call({ id: "c2", tool: "ask_user", input: { question: QUESTION } }),
    ]);
  }) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1 && f.server.pendingQuestions(s, alice).length === 1);

  const both = await f.row(s);
  expect(both).toMatchObject({ running: true, waiting: "approval" });
  expectFixture("both", both);

  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  expect(await f.row(s)).toMatchObject({ running: true, waiting: "answer" });
  f.server.answerQuestion(f.server.pendingQuestions(s, alice)[0]!.id, alice, "no");
  await turn.done;
  const done = await f.row(s);
  expect(done.running).toBe(false);
  expect("waiting" in done).toBe(false);
});

test("only the caller's own items count: a member never sees the owner's approval or a question addressed to the owner, and vice versa", async () => {
  const f = rig();
  const s = f.session({ main: () => new Engine(async (req) => {
    await Promise.all([
      req.call({ id: "c1", tool: TOOL, input: { command: INPUT } }),
      req.call({ id: "c2", tool: "ask_user", input: { question: QUESTION, of: "alice" } }),
    ]);
  }) });
  const kabir = await f.join(s, "kabir", "driver");
  expect(await f.call("POST", "/session/" + s + "/message", { text: "go" }, kabir)).toMatchObject({ status: 202 });
  await waitFor(() => f.server.liveApprovals(alice).length === 1 && f.server.pendingQuestions(s, alice).length === 1);

  const theirs = await f.row(s, kabir);
  expect(theirs).toMatchObject({ role: "driver", running: true });
  expect("waiting" in theirs).toBe(false);
  expectFixture("other-user", theirs);
  expect(await f.row(s)).toMatchObject({ role: "owner", running: true, waiting: "approval" });

  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  expect("waiting" in (await f.row(s, kabir))).toBe(false);
  expect(await f.row(s)).toMatchObject({ waiting: "answer" });
  f.server.answerQuestion(f.server.pendingQuestions(s, alice)[0]!.id, alice, "no");
  await waitFor(() => !f.server["sessions"].get(s)!.streams.get("main")!.running);
});

test("an unaddressed question counts for everyone with chat rights, never for a viewer; the owner's own question is theirs alone", async () => {
  const f = rig();
  const s = f.session({ main: () => new GateProvider([asked(), FakeProvider.text("done")]) });
  const kabir = await f.join(s, "kabir", "driver");
  const vera = await f.join(s, "vera", "viewer");
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.pendingQuestions(s, alice).length === 1);
  expect(await f.row(s)).toMatchObject({ waiting: "answer" });
  expect(await f.row(s, kabir)).toMatchObject({ role: "driver", waiting: "answer" });
  const viewer = await f.row(s, vera);
  expect(viewer).toMatchObject({ role: "viewer", running: true });
  expect("waiting" in viewer).toBe(false);
  // The viewer could not answer it either.
  const q = f.server.pendingQuestions(s, alice)[0]!;
  expect((await f.call("POST", "/questions/" + q.id + "/answer", { answer: "x" }, vera)).status).toBe(403);
  expect(await f.call("POST", "/questions/" + q.id + "/answer", { answer: "yes" }, kabir)).toMatchObject({ status: 200 });
  await turn.done;
});

test("main stream only: a branch's approval and question never set the main row", async () => {
  const f = rig();
  const hold = Promise.withResolvers<void>();
  const s = f.session({
    main: () => new GateProvider([FakeProvider.text("done")], new Map([[0, hold.promise]])),
    branch: () => new Engine(async (req) => {
      await Promise.all([
        req.call({ id: "c1", tool: TOOL, input: { command: INPUT } }),
        req.call({ id: "c2", tool: "ask_user", input: { question: QUESTION } }),
      ]);
    }),
  });
  const main = f.server.submit(s, alice, "go");
  const branched = await f.call("POST", "/session/" + s + "/branch", { task: "side work" });
  expect(branched.status).toBe(200);
  const streamId = branched.json.streamId as string;
  expect(await f.call("POST", "/session/" + s + "/stream/" + streamId + "/message", { text: "go" })).toMatchObject({ status: 202 });
  await waitFor(() => f.server.liveApprovals(alice).length === 1 && f.server.pendingQuestions(s, alice).length === 1);
  expect(f.server.pendingQuestions(s, alice)[0]!.streamId).toBe(streamId);

  const branchWait = await f.row(s);
  expect(branchWait).toMatchObject({ running: true, streams: 1 });
  expect("waiting" in branchWait).toBe(false);
  expectFixture("branch-wait", branchWait);

  // Main idle, the branch still waiting: still nothing on the main row.
  hold.resolve();
  await main.done;
  const idle = await f.row(s);
  expect(idle.running).toBe(false);
  expect("waiting" in idle).toBe(false);
  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  f.server.answerQuestion(f.server.pendingQuestions(s, alice)[0]!.id, alice, "no");
});

type Rig = ReturnType<typeof rig>;
/** Opens a branch stream and sends its first message; returns the stream id. */
async function branchOf(f: Rig, s: string) {
  const res = await f.call("POST", "/session/" + s + "/branch", { task: "side work" });
  expect(res.status).toBe(200);
  const streamId = res.json.streamId as string;
  expect(await f.call("POST", "/session/" + s + "/stream/" + streamId + "/message", { text: "go" })).toMatchObject({ status: 202 });
  return streamId;
}
const streamRunning = (f: Rig, s: string, streamId: string) => f.server["sessions"].get(s)!.streams.get(streamId)!.running;

test("#2807: main's approval says \"approval\" while a branch is busy; the attribution is the stream its waiter is bound to", async () => {
  const f = rig();
  const busy = Promise.withResolvers<void>(), after = Promise.withResolvers<void>();
  const s = f.session({
    main: () => new GateProvider([gated(), FakeProvider.text("done")], new Map([[1, after.promise]])),
    branch: () => new GateProvider([FakeProvider.text("done")], new Map([[0, busy.promise]])),
  });
  const streamId = await branchOf(f, s);
  const main = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1);
  expect(streamRunning(f, s, streamId)).toBe(true);
  const id = f.server.liveApprovals(alice)[0]!.id;
  expect(f.streamOf.get(id)).toBe("main");

  const withBranch = await f.row(s);
  expect(withBranch).toMatchObject({ running: true, streams: 1, waiting: "approval" });
  expectFixture("approval-with-branch", withBranch);

  f.server.resolveApproval(id, alice, "approved");
  expect("waiting" in (await f.row(s))).toBe(false);
  expect(f.streamOf.size).toBe(0);
  after.resolve();
  busy.resolve();
  await main.done;
  await waitFor(() => !streamRunning(f, s, streamId));
});

test("#2807: a branch-only approval never sets the main row, even while main runs", async () => {
  const f = rig();
  const hold = Promise.withResolvers<void>();
  const s = f.session({
    main: () => new GateProvider([FakeProvider.text("done")], new Map([[0, hold.promise]])),
    branch: () => new FakeProvider([gated(), FakeProvider.text("done")]),
  });
  const main = f.server.submit(s, alice, "go");
  const streamId = await branchOf(f, s);
  await waitFor(() => f.server.liveApprovals(alice).length === 1);
  expect(f.streamOf.get(f.server.liveApprovals(alice)[0]!.id)).toBe(streamId);
  const branchOnly = await f.row(s);
  expect(branchOnly).toMatchObject({ running: true, streams: 1 });
  expect("waiting" in branchOnly).toBe(false);

  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  await waitFor(() => !streamRunning(f, s, streamId));
  expect(f.streamOf.size).toBe(0);
  hold.resolve();
  await main.done;
});

test("#2807: main's and a branch's approvals at once say \"approval\"; once main's is decided the field goes while the branch's still waits", async () => {
  const f = rig();
  const after = Promise.withResolvers<void>();
  const s = f.session({
    main: () => new GateProvider([gated(), FakeProvider.text("done")], new Map([[1, after.promise]])),
    branch: () => new FakeProvider([gated(), FakeProvider.text("done")]),
  });
  const streamId = await branchOf(f, s);
  const main = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 2);
  expect(await f.row(s)).toMatchObject({ running: true, streams: 1, waiting: "approval" });

  const ids = f.server.liveApprovals(alice).map((a) => a.id);
  const mainId = ids.find((id) => f.streamOf.get(id) === "main")!;
  const branchId = ids.find((id) => f.streamOf.get(id) === streamId)!;
  expect(mainId).toBeDefined();
  expect(branchId).toBeDefined();
  f.server.resolveApproval(mainId, alice, "approved");
  const mainDecided = await f.row(s);
  expect(mainDecided).toMatchObject({ running: true, streams: 1 });
  expect("waiting" in mainDecided).toBe(false);
  expect(f.server.liveApprovals(alice).map((a) => a.id)).toEqual([branchId]);
  expect([...f.streamOf.keys()]).toEqual([branchId]);

  f.server.resolveApproval(branchId, alice, "denied");
  after.resolve();
  await main.done;
  await waitFor(() => !streamRunning(f, s, streamId));
  expect(f.streamOf.size).toBe(0);
});

test("#2807: a branch's approval with main waiting on a question says \"answer\"", async () => {
  const f = rig();
  const s = f.session({
    main: () => new FakeProvider([asked(), FakeProvider.text("done")]),
    branch: () => new FakeProvider([gated(), FakeProvider.text("done")]),
  });
  const streamId = await branchOf(f, s);
  const main = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1 && f.server.pendingQuestions(s, alice).length === 1);
  expect(f.server.pendingQuestions(s, alice)[0]!.streamId).toBeUndefined();
  expect(await f.row(s)).toMatchObject({ running: true, streams: 1, waiting: "answer" });

  f.server.answerQuestion(f.server.pendingQuestions(s, alice)[0]!.id, alice, "ok");
  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  await main.done;
  await waitFor(() => !streamRunning(f, s, streamId));
});

test("#2807: an approval awaited with no stream is never main's, even while main runs", async () => {
  const f = rig();
  const hold = Promise.withResolvers<void>();
  const s = f.session({ main: () => new GateProvider([FakeProvider.text("done")], new Map([[0, hold.promise]])) });
  const main = f.server.submit(s, alice, "go");
  await waitFor(() => f.server["sessions"].get(s)!.streams.get("main")!.running);
  const request = f.broker.requestConfirmation(TOOL, alice, { kind: "agent", id: "main" }, s, { tool: TOOL, input: { command: INPUT } });
  void f.server.awaitApproval(request.id);
  expect(f.server.liveApprovals(alice)).toHaveLength(1);
  expect(f.streamOf.has(request.id)).toBe(false);
  const unbound = await f.row(s);
  expect(unbound.running).toBe(true);
  expect("waiting" in unbound).toBe(false);
  f.server.resolveApproval(request.id, alice, "denied");
  hold.resolve();
  await main.done;
});

test("#2807: a member never sees the owner's main approval while a branch runs", async () => {
  const f = rig();
  const busy = Promise.withResolvers<void>();
  const s = f.session({
    main: () => new FakeProvider([gated(), FakeProvider.text("done")]),
    branch: () => new GateProvider([FakeProvider.text("done")], new Map([[0, busy.promise]])),
  });
  const kabir = await f.join(s, "kabir", "driver");
  const streamId = await branchOf(f, s);
  expect(await f.call("POST", "/session/" + s + "/message", { text: "go" }, kabir)).toMatchObject({ status: 202 });
  await waitFor(() => f.server.liveApprovals(alice).length === 1);
  expect(f.streamOf.get(f.server.liveApprovals(alice)[0]!.id)).toBe("main");

  const theirs = await f.row(s, kabir);
  expect(theirs).toMatchObject({ role: "driver", running: true, streams: 1 });
  expect("waiting" in theirs).toBe(false);
  expect(await f.row(s)).toMatchObject({ role: "owner", running: true, streams: 1, waiting: "approval" });

  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  busy.resolve();
  await waitFor(() => !f.server["sessions"].get(s)!.streams.get("main")!.running && !streamRunning(f, s, streamId));
});

test("cancelled: stopping a waiting turn drops the field in the first response, and no cancelled decision brings it back", async () => {
  const f = rig();
  const s = f.session({ main: () => new FakeProvider([gated(), asked(), FakeProvider.text("done")]) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1);
  expect(await f.row(s)).toMatchObject({ waiting: "approval" });
  const id = f.server.liveApprovals(alice)[0]!.id;
  expect(f.streamOf.get(id)).toBe("main");

  expect(await f.call("POST", "/session/" + s + "/stop")).toMatchObject({ status: 200, json: { interrupted: true } });
  expect("waiting" in (await f.row(s))).toBe(false);
  expect(f.streamOf.has(id)).toBe(false);
  await turn.done;
  const cancelled = await f.row(s);
  expect(cancelled.running).toBe(false);
  expect("waiting" in cancelled).toBe(false);
  expectFixture("cancelled", cancelled);
  // The cancelled request is left unresolvable and is no longer live.
  expect(f.server.liveApprovals(alice)).toHaveLength(0);
  expect(f.server.pendingQuestions(s, alice)).toHaveLength(0);

  // A question cancelled the same way.
  const q = f.session({ main: () => new FakeProvider([asked(), FakeProvider.text("done")]) });
  const asking = f.server.submit(q, alice, "go");
  await waitFor(() => f.server.pendingQuestions(q, alice).length === 1);
  expect(await f.row(q)).toMatchObject({ waiting: "answer" });
  expect(await f.call("POST", "/session/" + q + "/stop")).toMatchObject({ status: 200 });
  expect("waiting" in (await f.row(q))).toBe(false);
  await asking.done;
  expect(f.server.pendingQuestions(q, alice)).toHaveLength(0);
});

test("turn failed while waiting: a native engine that dies with an approval and a question open leaves neither behind", async () => {
  const f = rig();
  const die = Promise.withResolvers<void>();
  const s = f.session({ main: () => new Engine(async (req) => {
    void req.call({ id: "c1", tool: TOOL, input: { command: INPUT } }).catch(() => {});
    void req.call({ id: "c2", tool: "ask_user", input: { question: QUESTION } }).catch(() => {});
    await die.promise;
    throw new Error("engine exited");
  }) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1 && f.server.pendingQuestions(s, alice).length === 1);
  expect(await f.row(s)).toMatchObject({ running: true, waiting: "approval" });
  const id = f.server.liveApprovals(alice)[0]!.id;
  expect(f.streamOf.get(id)).toBe("main");

  die.resolve();
  await turn.done;
  expect(f.streamOf.has(id)).toBe(false);
  const failed = await f.row(s);
  expect(failed.running).toBe(false);
  expect("waiting" in failed).toBe(false);
  expectFixture("turn-failed-while-waiting", failed);
  expect(f.ledger.events(s).some((e) => e.kind === "turn.completed" && (e.payload as { stopReason?: string }).stopReason === "error")).toBe(true);
  expect(f.server.liveApprovals(alice)).toHaveLength(0);
  expect(f.server.pendingQuestions(s, alice)).toHaveLength(0);
});

test("an agent's worker session never carries the field; its wait is the owner's to see on the Factory views", async () => {
  const f = rig();
  const s = f.session({ agent: "frontend-lead", main: () => new FakeProvider([gated(), FakeProvider.text("done")]) });
  const turn = f.server.submit(s, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 1);
  const worker = await f.row(s);
  expect(worker.running).toBe(true);
  expect("waiting" in worker).toBe(false);
  expectFixture("agent-session", worker);
  expect((await f.call("GET", "/approvals/pending?scope=factory")).json.approvals).toHaveLength(1);
  f.server.resolveApproval(f.server.liveApprovals(alice)[0]!.id, alice, "denied");
  await turn.done;
});

test("stale items with no running main turn never set the field", async () => {
  const f = rig();
  const s = f.session({ main: () => new FakeProvider([FakeProvider.text("done")]) });
  // The host's own ask path (main.ts askUser) and a broker request with a live
  // waiter, neither tied to a turn of this session.
  void f.server.askQuestion(s, { question: QUESTION }).catch(() => {});
  const request = f.broker.requestConfirmation(TOOL, alice, { kind: "agent", id: "main" }, s, { tool: TOOL, input: { command: INPUT } });
  void f.server.awaitApproval(request.id);
  expect(f.server.liveApprovals(alice)).toHaveLength(1);
  expect(f.server.pendingQuestions(s, alice)).toHaveLength(1);
  const stale = await f.row(s);
  expect(stale.running).toBe(false);
  expect("waiting" in stale).toBe(false);
  expectFixture("idle-stale", stale);
  f.server.resolveApproval(request.id, alice, "denied");
  f.server.answerQuestion(f.server.pendingQuestions(s, alice)[0]!.id, alice, "x");
});

test("one approvals read per request however many rows, and no per-row question lookups", async () => {
  const f = rig();
  const turns = [0, 1, 2].map(() => f.session({ main: () => new FakeProvider([gated(), FakeProvider.text("done")]) }))
    .map((s) => f.server.submit(s, alice, "go"));
  const extra = f.session({ main: () => new FakeProvider([asked(), FakeProvider.text("done")]) });
  const asking = f.server.submit(extra, alice, "go");
  await waitFor(() => f.server.liveApprovals(alice).length === 3 && f.server.pendingQuestions(extra, alice).length === 1);

  let pendingFor = 0, perSession = 0;
  const broker = f.broker as unknown as { pendingFor: (p: Principal) => unknown[] };
  const read = broker.pendingFor.bind(f.broker);
  broker.pendingFor = (p) => { pendingFor++; return read(p); };
  const server = f.server as unknown as { pendingQuestions: (...a: unknown[]) => unknown[] };
  const questions = server.pendingQuestions.bind(f.server);
  server.pendingQuestions = (...a) => { perSession++; return questions(...a); };
  const res = await f.server["route"](new Request("http://localhost/sessions", { headers: { authorization: "Bearer " + f.server.ownerToken } }), { upgrade: () => false });
  const list = ((await res!.json()) as { sessions: Row[] }).sessions;
  expect(pendingFor).toBe(1);
  expect(perSession).toBe(0);
  broker.pendingFor = read;
  server.pendingQuestions = questions;
  expect(list.map((r) => r.waiting).sort()).toEqual(["answer", "approval", "approval", "approval"]);

  for (const a of f.server.liveApprovals(alice)) f.server.resolveApproval(a.id, alice, "denied");
  f.server.answerQuestion(f.server.pendingQuestions(extra, alice)[0]!.id, alice, "x");
  await Promise.all([...turns.map((t) => t.done), asking.done]);
});

test("the fixture set is exactly the contract's cases", () => {
  expect(readdirSync(FIXTURES).sort()).toEqual(CASES.map((c) => c + ".json").sort());
});
