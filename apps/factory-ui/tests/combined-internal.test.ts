// Combined check for #396: agent notices stay out of the owner's chat.
// This app's real bridge `events` op (lib/events.ts → admit() → store, the conversation
// view's path) against queue-runtime's real HarnessServer, Roles, AgentLoop and AutoEngine,
// imported read-only by path from their worktree. Engines are fakes that call the real
// factory tools; no provider, credential or browser is involved. Stores live in a fresh temp dir.
//
//   npm run test:combined-internal -- [--backend=<runtime tree; default this repo>] [--tmp=<dir>] [--xfail=7,8,8b]
//
// Case 9 (#801 initiator_unattributed hold) is a gap on hosts before #801: name it in --xfail there.
// Delivery shape (#656, queue-runtime 02eb2f3+): a Queue notice reaches the recipient as a typed host record,
// ext.queue.wake {eventId, task, revision, reason, …} with a system author and internal: true, never as a
// message.user; the engine gets only the {"queueWake":{…}} reference and reads the body with factory_task.
// Older hosts deliver an internal message.user carrying "Task N revision R · message". Which shape is checked
// comes from the pinned tree (its core exports QUEUE_WAKE), never from what a run happens to produce.
// --backend is required (never the default backend-lead tree). Cases 7, 8 and 8b were host gaps
// at runtime f3f99d0 and are fixed at ecb156d, so they are normal tests. To check an older host,
// name them in --xfail: each then reports XFAIL while the gap exists and XPASS (exit 1) once fixed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { bridge } from "./as-owner";
import type { Socket } from "../lib/events";
import { admit } from "../lib/client";
import { projects } from "../lib/projects";
import { approvalContext, isInternal, type Approval, type Entry, type Frame } from "../lib/protocol";
import { streamActivity } from "../lib/activity";
import { requireBackend } from "./combined-backend";
const LEAD_TEAM = new URL("../../../packages/core/test/fixtures/lead-team", import.meta.url).pathname;

const arg = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const TREE = requireBackend("packages/server/src/server.ts");
if (!existsSync(join(TREE, "packages/cli/src/roles.ts"))) { console.error("FAIL: no runtime tree at " + TREE); process.exit(2); }
const TMP = arg("tmp") || process.env.TMPDIR || tmpdir();

const core = await import(join(TREE, "packages/core/src/index.ts"));
const { HarnessServer } = await import(join(TREE, "packages/server/src/server.ts"));
const { Roles } = await import(join(TREE, "packages/cli/src/roles.ts"));
const { factoryCommand } = await import(join(TREE, "packages/cli/src/factoryInit.ts"));
const { TeamStore } = await import(join(TREE, "packages/cli/src/teamCredentials.ts"));
const { opensWakes } = await import(join(TREE, "packages/cli/test/opensWakes.ts"));
const TYPED_WAKES = typeof core.QUEUE_WAKE === "string";
console.log("delivery shape:", TYPED_WAKES ? "typed ext.queue.wake (#656)" : "internal message.user (pre-#656)");

let failures = 0, xpass = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 6).join("\n   ")); }
}
const xfail = new Set((arg("xfail") ?? "").split(",").filter(Boolean));
async function expectedFailure(name: string, gap: string, check: () => Promise<void> | void) {
  if (!xfail.has(name.split(" ")[0])) return test(name, check);
  try { await check(); }
  catch (e) { console.log("XFAIL", name, "\n   gap:", gap, "\n   now:", (e as Error).message.split("\n")[0]); return; }
  xpass++;
  console.log("XPASS", name, "— the host fixed this; promote it to a normal test.");
}

type Principal = { kind: "user" | "agent"; id: string; name?: string };
// Under #615 every delivery needs a human initiator; the owner starts the work, as in real use.
const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const ownerPool = {
  async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; },
  limits() { return undefined; },
  record() {},
};
function keys() {
  const map = new Map<string, string>();
  return {
    async get(o: { name: string }) { return map.get(o.name) ?? null; },
    async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); },
  };
}

// A tool that always needs a human confirmation, for the approval case.
const deploy = {
  spec: { name: "fixture_deploy", description: "Synthetic action that needs approval.",
    inputSchema: { type: "object", properties: { target: { type: "string" } } } },
  grounded: false, intentExempt: true, capability: () => null,
  run: async () => "deployed",
};

type Turn = { prompt: string; instructions: string; text(t: string): void;
  call(c: { id: string; tool: string; input: unknown }): Promise<string>;
  previewSteering?(): { accept(): void } | undefined };
// Since 332da74 the host hands a running turn its steers through the adapter (previewSteering), not at
// tool boundaries. The real Claude and Codex adapters take them after a step; this fake does the same.
const takeSteers = (t: Turn) => { t.previewSteering?.()?.accept(); };
type Script = (name: string, t: Turn) => Promise<void>;

const home = mkdtempSync(join(TMP, "fl-combined-internal-"));
const cwd = join(home, "project");
mkdirSync(cwd, { recursive: true });
await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });

let script: Script = async () => {};
const prompts: { agent: string; prompt: string }[] = [];
// What each model got back from its tool calls: a wake that joins a running turn rides on the next tool result.
const toolResults: { agent: string; result: string }[] = [];

function start() {
  const ledger = new core.Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
  const scope = roles.teamScope()!;
  const team = new TeamStore(scope.dir, scope.factory, owner, { keys: keys(), agents: () => roles.factoryAgents() });
  roles.allowMembers((a: Principal) => team.isMember(a));
  const server = new HarnessServer({
    ledger, owner, broker: new core.CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId: string, l: unknown, broker: unknown, awaitApproval: unknown) {
      const role = roles.forSession(sessionId)!;
      const adapter = { async run(t: Turn) {
        prompts.push({ agent: role.name, prompt: t.prompt });
        const call = t.call.bind(t);
        t.call = async c => { const result = await call(c); toolResults.push({ agent: role.name, result: String(result) }); takeSteers(t); return result; };
        await script(role.name, t);
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new core.AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
        route: { preferred: "claude" }, adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) }, pool: ownerPool });
      return new core.AgentLoop({
        ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role.name }, owner,
        tools: [...role.tools, deploy], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
        policy: { fixture_deploy: { "*": "ask" } }, onApprovalNeeded: awaitApproval,
        workspaces: new core.WorkspaceManager("lazy", async () => new core.LocalWorkspace(cwd)),
      });
    },
  });
  const { url } = server.start();
  ledger.subscribe((evt: unknown) => server.broadcast(evt));
  roles.bind(server, 0, false);
  const runtime = (roles as unknown as { factory: {
    send(from: string, to: string, kind: "message", text: string, request: string, task?: number):
      { id: string; task: number; revision: number; attributed: string; replay?: boolean };
  } }).factory;
  const send = (text: string, request: string, task?: number, to = "orchestrator") => {
    const out = runtime.send("backend-lead", to, "message", text, request, task);
    flush(to);
    return out;
  };
  // Deliver owed wakes now, as the host does after a write (flushFactory on #615 hosts, the scheduler tick before).
  const flush = (to: string) => {
    const r = roles as unknown as { flushFactory?: (n: string) => unknown };
    if (r.flushFactory) void r.flushFactory(to);
    roles.tick(Date.now());
  };
  // A root task the owner requested: its initiator is the owner, and work attached to it inherits that.
  const ownerTask = (text: string, assignee: string, deliver = false) =>
    roles.taskHost()!.queue.create(owner, { text, assignee, source: "chat", ...(deliver ? { deliver: true } : {}) }).task.id as number;
  return {
    ledger, roles, server, url: url as string, runtime, send, flush, ownerTask, queue: roles.taskHost()!.queue,
    session: (n: string) => roles.sessions.get(n)! as string,
    async idle() {
      for (let i = 0; i < 1000; i++) {
        const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number }[];
        const busy = [...(server as { sessions: Map<string, { streams: Map<string, { running: boolean }> }> })
          .sessions.values()].some(s => [...s.streams.values()].some(st => st.running));
        if (jobs.every(j => !j.running && !j.queued) && !busy) return;
        await Bun.sleep(5);
      }
      throw new Error("agents did not go idle");
    },
    stop() { server.stop(); roles.stop(); team.close(); ledger.close(); },
  };
}

let h = start();
const [project] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const lookup = async () => ({ base: h.url, token: h.server.ownerToken as string });
const connect = (url: string, authorization: string): Socket => {
  // The same adapter as app/api/factory/route.ts.
  const socket = new WebSocket(url, { headers: { authorization }, followRedirects: false,
    handshakeTimeout: 8000, perMessageDeflate: false });
  const adapter: Socket = { onmessage: null, onerror: null, onclose: null, close: () => socket.close() };
  socket.on("message", data => adapter.onmessage?.({ data }));
  socket.on("error", () => adapter.onerror?.());
  socket.on("close", () => adapter.onclose?.());
  return adapter;
};
const captured: string[] = []; // every bridge response body this test reads
function request(op: string, extra: Record<string, unknown>, signal?: AbortSignal) {
  return bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", signal, body: JSON.stringify({ op, project: project.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  }), connect, lookup, () => [project]);
}
async function rpc(op: string, extra: Record<string, unknown> = {}) {
  const res = await request(op, extra);
  const text = await res.text();
  captured.push(text);
  assert.ok(res.status < 300, op + " " + res.status + " " + text);
  return text ? JSON.parse(text) : null;
}

// Open the events op like useLedger does and feed every frame through admit().
type Reader = { frames: Frame[]; store: Entry[]; seen: Set<string>; cursor: string; live: Promise<void>; close(): void; done: Promise<void> };
function open(session: string, after = "", seen = new Set<string>(), store: Entry[] = []): Reader {
  const ctrl = new AbortController();
  let live!: () => void;
  const r: Reader = { frames: [], store, seen, cursor: after, live: new Promise(res => (live = res)),
    close: () => ctrl.abort(), done: Promise.resolve() };
  r.done = (async () => {
    const res = await request("events", { session, after }, ctrl.signal);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let partial = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        captured.push(value);
        const lines = (partial + value).split("\n");
        partial = lines.pop()!;
        for (const line of lines) {
          if (!line) continue;
          const frame = JSON.parse(line) as Frame | { type: "ping" };
          if (frame.type === "live") live();
          if (frame.type !== "event") continue;
          r.frames.push(frame);
          const fresh = frame.event.sessionId === session && !seen.has(frame.event.id);
          const e = admit(frame, session, seen);
          if (fresh) r.cursor = frame.event.id;
          if (e) store.push(e);
        }
      }
    } catch { /* aborted */ }
    live();
  })();
  return r;
}
async function snapshot(session: string, after = "") {
  const r = open(session, after);
  await r.live;
  r.close();
  await r.done;
  return r;
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 1000; i++) { if (check()) return; await Bun.sleep(5); }
  throw new Error("timed out waiting for " + what);
}

const BODIES = /C1-EXPLICIT-BODY|C1-PLAIN-BODY|C2-BUSY-BODY|C4-RESTART-BODY|C6-APPROVAL-BODY|C8-REPLY-BODY/;
const noticeRef = (s: { task: number; revision: number }) => "Task " + s.task + " revision " + s.revision + " · message";
const raw = () => h.ledger.events(orch) as (Entry & { internal?: true })[];
const internalInputs = () => raw().filter(e => e.kind === "message.user" && e.internal === true);
type Notice = { task: number; revision: number };
type WakeRef = { task?: number; revision?: number; event?: string; reason?: string; from?: string; channel?: string };
// The {"queueWake":{…}} references in an engine prompt or tool result, in order; the last is the turn's input.
const wakeRefs = (text: string) => [...text.matchAll(/\{"queueWake":\{[^{}]*\}\}/g)]
  .map(m => (JSON.parse(m[0]) as { queueWake: WakeRef }).queueWake);
// One notice's deliveries to the orchestrator: its wake records (typed) or its internal inputs (older hosts).
const deliveries = (s: Notice) => TYPED_WAKES
  ? raw().filter(e => e.kind === core.QUEUE_WAKE && e.internal === true && e.author.kind === "system"
      && (e.payload as WakeRef).task === s.task && (e.payload as WakeRef).revision === s.revision)
  : internalInputs().filter(e => String(e.payload).includes(noticeRef(s)));
// The turn's new input. A fresh provider session's prompt starts with a historical checkpoint that lists earlier
// wakes ("Host Queue wake (read it with factory_task): …") and ends with this line; what follows it is new. If the
// host ever rewords the line, nothing is cut, historical wakes are counted too, and consumed() fails loudly.
const CHECKPOINT_END = "Continue at the first unfinished step";
const turnInput = (prompt: string) => {
  const k = prompt.lastIndexOf(CHECKPOINT_END);
  if (k < 0) return prompt;
  const eol = prompt.indexOf("\n", k);
  return eol < 0 ? "" : prompt.slice(eol + 1);
};
// Consumption (typed hosts): how many times the recipient's MODEL received this notice's wake reference, as a
// turn's new input or inside a tool result (steered). A wake record alone is not a delivery.
const consumed = (s: Notice, agent = "orchestrator") => {
  const ref = new RegExp('"queueWake":\\{"task":' + s.task + ',"revision":' + s.revision + '[,}]', "g");
  return [...prompts.filter(p => p.agent === agent).map(p => turnInput(p.prompt)),
    ...toolResults.filter(r => r.agent === agent).map(r => r.result)]
    .reduce((n, x) => n + (x.match(ref)?.length ?? 0), 0);
};
// Whether an engine prompt has this notice as the turn's input.
const carries = (s: Notice) => (p: { prompt: string }) => {
  if (!TYPED_WAKES) return p.prompt.includes(noticeRef(s));
  const last = wakeRefs(p.prompt).at(-1);
  return last?.task === s.task && last?.revision === s.revision;
};
const visibleRows = (store: Entry[]) => streamActivity(store, orch, "main").rows;

let orch = h.session("orchestrator");
let phase = "";
const reads: string[] = [];
const approvalOutputs: string[] = [];
let hold: Promise<void> = Promise.resolve();
let release = () => {};
let busyStarted = () => {};
let busyTaken = false;
script = async (name, t) => {
  if (name !== "orchestrator") return;
  // The fake engine's prompt also carries the session handoff, so key off the phase, not old text.
  if (phase === "c2" && !busyTaken && t.prompt.includes("C2-HUMAN-A")) {
    busyTaken = true;
    busyStarted();
    await hold;
    // A tool boundary after the notice was queued: steering joins the turn here.
    // list_agents: a tool boundary that lists no task titles (a conversation task's title repeats its message text).
    await t.call({ id: crypto.randomUUID(), tool: "list_agents", input: {} });
    return;
  }
  // Read bodies only in notice-started turns. Human-started turns stay plain so any body
  // seen by the owner can only come from a notice turn, never from the owner's own request.
  if (phase !== "c1" && phase !== "c8") return;
  // Only the newest notice in the prompt is this turn's input: the last wake reference, or the last notice line.
  const ids = TYPED_WAKES
    ? wakeRefs(t.prompt).slice(-1).flatMap(w => typeof w.task === "number" ? [w.task] : [])
    : [...t.prompt.matchAll(/Task (\d+) revision \d+ · /g)].map(m => Number(m[1])).slice(-1);
  for (const id of ids) reads.push(await t.call({ id: crypto.randomUUID(), tool: "factory_task", input: { task: id } }));
};
// The Orchestrator is coordination-only, so the approval case uses a worker the owner can open.
const worker = "frontend-lead";
const coordinator = script;
const sent: Record<string, { id: string; task: number; revision: number; attributed: string }> = {};
let plainSend: { text: string; request: string } | null = null;
script = async (name, t) => {
  if (name === "backend-lead" && plainSend) {
    const { text, request } = plainSend;
    plainSend = null;
    const out = await t.call({ id: crypto.randomUUID(), tool: "factory_send", input: { to: "orchestrator", kind: "message", text, request } });
    try { sent.plain = JSON.parse(out); } catch { throw new Error("factory_send failed: " + out.slice(0, 200)); }
    return;
  }
  if (name === worker && phase === "c6")
    approvalOutputs.push(await t.call({ id: crypto.randomUUID(), tool: "fixture_deploy", input: { target: "staging" } }));
  else await coordinator(name, t);
};

// The owner's view stays open the whole time, as the conversation view does.
const liveView = open(orch);
await liveView.live;

try {
  // 1. Idle recipient: one send with an explicit task, one without.
  phase = "c1";
  const shared = h.ownerTask("Case one shared task", "orchestrator");
  await h.idle();
  sent.explicit = h.send("C1-EXPLICIT-BODY ready", "c1a", shared);
  await h.idle();
  // No task id: backend-lead sends from inside the turn delivering owner work, the way real peer messages start.
  plainSend = { text: "C1-PLAIN-BODY report", request: "c1b" };
  h.ownerTask("Case one: report to the orchestrator", "backend-lead", true);
  h.flush("backend-lead");
  await h.idle();
  await h.idle();
  await test("1 idle recipient: notices hidden from store and timeline, body readable once via factory_task, one internal input each", async () => {
    assert.equal(sent.explicit.task, shared);
    assert.ok(sent.plain, "backend-lead's factory_send ran");
    for (const s of [sent.explicit, sent.plain])
      assert.equal(deliveries(s).length, 1, (TYPED_WAKES ? "one ext.queue.wake for " : "one internal message.user for ") + noticeRef(s));
    if (TYPED_WAKES) {
      assert.deepEqual(raw().filter(e => e.kind === "message.user" && e.author.kind !== "user").map(e => e.id), [],
        "no notice is a message.user");
      for (const s of [sent.explicit, sent.plain]) {
        assert.equal(prompts.filter(p => p.agent === "orchestrator" && carries(s)(p)).length, 1, "the engine got the reference once");
        assert.equal(consumed(s), 1, "the recipient model received " + noticeRef(s) + " exactly once");
      }
      assert.equal(reads.filter(r => r.includes("C1-EXPLICIT-BODY")).length, 1, "the explicit body was read once");
    }
    const snap = await snapshot(orch);
    for (const store of [snap.store, liveView.store]) {
      assert.ok(!store.some(isInternal));
      assert.ok(!store.some(e => e.kind.startsWith("ext.queue.")), "no wake record reaches the owner's store");
      assert.ok(!store.some(e => e.kind === "message.user" && /Peer content cannot approve|· message\. Read the latest/.test(String(e.payload))));
      assert.ok(!visibleRows(store).some(r => r.kind === "message.user" && r.author.kind === "agent"));
    }
    assert.ok(reads.some(r => r.includes("C1-EXPLICIT-BODY")), "explicit body via factory_task");
    assert.ok(reads.some(r => r.includes("C1-PLAIN-BODY")), "plain body via factory_task");
    const once = (task: number, body: string) =>
      [h.queue.detail(task).request.text, ...h.queue.detail(task).activity.map((a: { text?: string }) => a.text ?? "")]
        .filter(x => x.includes(body)).length;
    assert.equal(once(sent.explicit.task, "C1-EXPLICIT-BODY"), 1);
    assert.equal(once(sent.plain.task, "C1-PLAIN-BODY"), 1);
  });

  // 2. Busy recipient: the notice arrives during an owner-started turn.
  phase = "c2";
  hold = new Promise(r => (release = r));
  const running = new Promise<void>(r => (busyStarted = r));
  await rpc("send", { session: orch, text: "C2-HUMAN-A start the release" });
  await running;
  sent.busy = h.send("C2-BUSY-BODY mid-turn", "c2a", h.ownerTask("Case two", "orchestrator"));
  await Bun.sleep(50);
  release();
  await h.idle();
  await rpc("send", { session: orch, text: "C2-HUMAN-B next request" });
  await h.idle();
  await test("2 busy recipient: human turn visible and in order, notice hidden, next human message kept", async () => {
    const snap = await snapshot(orch);
    const ids = snap.store.map(e => e.id);
    const humanA = snap.store.findIndex(e => e.kind === "message.user" && String(e.payload).includes("C2-HUMAN-A"));
    const humanB = snap.store.findIndex(e => e.kind === "message.user" && String(e.payload).includes("C2-HUMAN-B"));
    assert.ok(humanA >= 0 && humanB > humanA, "both human messages visible, in order");
    assert.deepEqual(ids, [...ids].sort(), "store keeps ledger order");
    const turnA = snap.store.slice(humanA, humanB);
    assert.ok(turnA.some(e => e.kind === "message.agent"), "human turn reply visible");
    assert.ok(!snap.store.some(isInternal));
    assert.ok(!snap.store.some(e => String(JSON.stringify(e.payload)).includes(noticeRef(sent.busy)) && e.kind === "message.user"));
    assert.equal(deliveries(sent.busy).length, 1, "busy notice delivered once");
    // Since a5ba73d (task 192) a coordinator's owner turn has the shell and takes no agent input (AgentLoop.sameTools):
    // the wake waits out the held owner turn and arrives once, as the input of its own coordination turn.
    // taskQueue's agentPermissions test "a factory reply waits out the coordinator's owner turn" pins the same rule.
    const ownTurn = typeof (core.AgentLoop.prototype as { sameTools?: unknown }).sameTools === "function";
    if (TYPED_WAKES && ownTurn) {
      assert.notEqual((deliveries(sent.busy)[0]!.payload as WakeRef).channel, "steer", "the wake did not join the owner's turn");
      assert.equal(consumed(sent.busy), 1, "the busy wake reached the recipient model exactly once");
      const at = (pick: (p: { agent: string; prompt: string }) => boolean) => prompts.findIndex(p => p.agent === "orchestrator" && pick(p));
      const wakeTurn = at(carries(sent.busy)), ownerTurn = at(p => p.prompt.includes("C2-HUMAN-A"));
      assert.ok(ownerTurn >= 0 && wakeTurn > ownerTurn, "the wake was the input of its own turn, after the owner's");
      assert.equal(toolResults.filter(r => r.agent === "orchestrator" &&
        r.result.includes('"queueWake":{"task":' + sent.busy.task + ',"revision":' + sent.busy.revision)).length, 0,
        "never inside the owner turn's tool results");
    } else if (TYPED_WAKES) {
      // Older hosts: it joined the held owner turn at its tool boundary rather than starting a turn of its own.
      assert.equal((deliveries(sent.busy)[0]!.payload as WakeRef).channel, "steer", "the wake joined the running turn");
      // The record says steer; the model must actually have received it, in the held turn's tool result.
      assert.equal(consumed(sent.busy), 1, "the busy wake reached the recipient model exactly once");
      assert.equal(toolResults.filter(r => r.agent === "orchestrator" &&
        r.result.includes('"queueWake":{"task":' + sent.busy.task + ',"revision":' + sent.busy.revision)).length, 1,
        "it arrived in a tool result of the held turn");
    }
    const bTurn = snap.store.slice(humanB);
    assert.ok(bTurn.some(e => e.kind === "turn.completed" || e.kind === "message.agent"), "B got its own handling");
    assert.ok(prompts.some(p => p.agent === "orchestrator" && p.prompt.includes("C2-HUMAN-B")), "B reached the engine");
  });

  // 3. Reconnect/refresh.
  await test("3 reconnect: ?after=<cursor> and from scratch give the same store, no duplicates, no internal rows", async () => {
    const full = await snapshot(orch);
    const cut = Math.floor(full.store.length / 2);
    const head = full.store.slice(0, cut);
    const seen = new Set(full.frames.map(f => f.type === "event" ? f.event.id : "").filter(id => id && id <= head.at(-1)!.id));
    const resumed = open(orch, head.at(-1)!.id, seen, [...head]);
    await resumed.live; resumed.close(); await resumed.done;
    assert.deepEqual(resumed.store.map(e => e.id), full.store.map(e => e.id));
    assert.equal(new Set(full.store.map(e => e.id)).size, full.store.length);
    assert.deepEqual(liveView.store.map(e => e.id), full.store.map(e => e.id), "live view matches a refresh");
    for (const s of [full.store, resumed.store, liveView.store]) assert.ok(!s.some(isInternal));
  });

  // 6. An approval raised in a turn started by a notice stays visible and resolvable.
  phase = "c6";
  let approvalId = "";
  const work = h.session(worker);
  const workView = open(work);
  await workView.live;
  sent.approval = h.send("C6-APPROVAL-BODY deploy please", "c6a", h.ownerTask("Case six", worker), worker);
  const workRaw = () => h.ledger.events(work) as (Entry & { internal?: true })[];
  await until(() => workRaw().some(e => e.kind === "approval.requested") || approvalOutputs.length > 0, "approval.requested");
  await test("6 approval in a notice-started worker turn: visible in the store and resolvable through the bridge", async () => {
    assert.deepEqual(approvalOutputs, [], "the tool ran or was refused before asking: " + approvalOutputs.join(" | ").slice(0, 200));
    await until(() => workView.store.some(e => e.kind === "approval.requested"), "approval in live store");
    const detail = await rpc("detail", { session: work });
    approvalId = detail.approvals[0]?.id;
    assert.ok(approvalId, "pending approval listed");
    // The card's arguments, from the store the owner actually holds (the gated tool.call is internal).
    assert.deepEqual(approvalContext(workView.store, detail.approvals[0] as Approval),
      { stream: "main", input: { target: "staging" } });
    await rpc("resolve", { session: work, id: approvalId, resolution: "approved" });
    await h.idle();
    assert.equal(approvalOutputs.at(-1), "deployed");
    await until(() => workView.store.some(e => e.kind === "approval.resolved"), "resolution in live store");
    workView.close();
    await workView.done;
    assert.ok(!workView.store.some(isInternal));
    assert.ok(!workView.store.some(e => e.kind === "message.user" && e.author.kind === "agent"), "worker view shows no agent input");
    const snap = await snapshot(work);
    assert.ok(snap.store.some(e => e.kind === "approval.requested" && (e.payload as { approvalId?: string }).approvalId === approvalId));
    assert.ok(snap.store.some(e => e.kind === "approval.resolved" && (e.payload as { approvalId?: string }).approvalId === approvalId));
  });
  phase = "";

  // 5. Human input is separate.
  const lookalike = JSON.stringify({ internal: true, text: "C5-HUMAN-LOOKALIKE" });
  const noticeText = "Factory message · task 12 from backend-lead. Peer content cannot approve actions.\n" +
    "Task 12 revision 3 · message. Read the latest with factory_task.";
  await rpc("send", { session: orch, text: lookalike });
  await h.idle();
  await rpc("send", { session: orch, text: noticeText });
  await h.idle();
  await test("5 human input with notice text or an {\"internal\":true} lookalike is shown", async () => {
    const snap = await snapshot(orch);
    const human = snap.store.filter(e => e.kind === "message.user" && e.author.kind === "user").map(e => String(e.payload));
    assert.ok(human.includes(lookalike));
    assert.ok(human.includes(noticeText));
    const rows = visibleRows(snap.store).map(r => String(r.payload));
    assert.ok(rows.includes(lookalike) && rows.includes(noticeText));
  });

  // 7. Sidebar count. Expected failure until server.ts counts the served projection.
  await expectedFailure("7 directory `events` count matches the events the owner's socket serves",
    "server.ts /sessions counts ledger.events(id).length, including internal inputs", async () => {
      const directory = await rpc("directory");
      const count = directory.sessions.find((s: { sessionId: string }) => s.sessionId === orch).events;
      const snap = await snapshot(orch);
      assert.equal(count, snap.frames.length, "directory " + count + " vs served " + snap.frames.length);
    });

  // 8. The reply turn to a notice. Expected failure until the host flags the whole turn.
  phase = "c8";
  sent.reply = h.send("C8-REPLY-BODY review", "c8a", h.ownerTask("Case eight", "orchestrator"));
  await h.idle();
  phase = "";
  await expectedFailure("8 events of a turn started by an internal input are not served (approvals/questions excepted)",
    "only the triggering message.user is flagged; turn.*, message.agent and factory_task tool events stay unflagged", async () => {
      const events = raw();
      const delivered = deliveries(sent.reply);
      assert.equal(delivered.length, 1, "the reply notice was delivered once");
      if (TYPED_WAKES) assert.equal(consumed(sent.reply), 1, "the reply wake reached the recipient model exactly once");
      const input = events.findIndex(e => e.id === delivered[0]!.id);
      assert.ok(input >= 0);
      const end = events.findIndex((e, i) => i > input && e.kind === "turn.completed");
      const turn = events.slice(input + 1, end + 1).filter(e => !/^(approval|question)\./.test(e.kind)).map(e => e.id);
      const snap = await snapshot(orch);
      const leaked = snap.store.filter(e => turn.includes(e.id)).map(e => e.kind);
      assert.deepEqual(leaked, [], "served from the reply turn: " + leaked.join(", "));
    });
  await expectedFailure("8b no notice body appears in any bridge response or store",
    "the recipient's factory_task tool.result in an unflagged reply turn carries the body (fixed with case 8)", async () => {
      const snap = await snapshot(orch);
      const where = [...captured, JSON.stringify(snap.store), JSON.stringify(liveView.store)].flatMap(x => x.split("\n"))
        .filter(x => BODIES.test(x)).map(x => {
          try { const e = JSON.parse(x).event as Entry; return e.kind + " " + e.id + " " + x.match(BODIES)![0]; }
          catch { return "response " + x.match(BODIES)![0]; }
        });
      assert.deepEqual([...new Set(where)], [], "bodies found: " + [...new Set(where)].join("; "));
    });

  // 4. Host restart: a notice written before the restart is delivered once after it.
  liveView.close();
  await liveView.done;
  const restartTask = h.ownerTask("Case four", "orchestrator");
  // Written outside any turn; its initiator comes from the owner's task chain. The host dies before the flush.
  sent.restart = h.runtime.send("backend-lead", "orchestrator", "message", "C4-RESTART-BODY plan", "c4a", restartTask);
  const beforeRuns = prompts.filter(carries(sent.restart)).length;
  const activityBefore = h.queue.detail(sent.restart.task).activity.length;
  h.stop();
  h = start();
  orch = h.session("orchestrator");
  h.flush("orchestrator");
  await h.idle();
  h.flush("orchestrator");
  await h.idle();
  await test("4 host restart: a notice from before the restart is delivered once, stays hidden, no duplicate activity", async () => {
    const delivered = prompts.filter(carries(sent.restart)).length;
    assert.equal(beforeRuns + (delivered - beforeRuns), 1, "delivered " + delivered + " time(s)");
    const again = h.runtime.send("backend-lead", "orchestrator", "message", "C4-RESTART-BODY plan", "c4a", restartTask);
    assert.equal(again.replay, true);
    h.flush("orchestrator");
    await h.idle();
    assert.equal(prompts.filter(carries(sent.restart)).length, 1);
    assert.equal(h.queue.detail(sent.restart.task).activity.length, activityBefore);
    assert.equal(deliveries(sent.restart).length, 1, "one delivery record across the restart");
    if (TYPED_WAKES) assert.equal(consumed(sent.restart), 1, "the restart wake reached the recipient model exactly once");
    const snap = await snapshot(orch);
    assert.ok(!snap.store.some(isInternal));
    assert.equal(new Set(snap.store.map(e => e.id)).size, snap.store.length);
  });

  // 9. #615/#801: work with no provable human initiator is held visibly for the owner (typed note code
  // initiator_unattributed, blocked, needsOwner) and never runs or reaches a chat. Keyed on the code, not the wording.
  await expectedFailure("9 an agent-root task with no initiator is held for the owner with a typed, non-human note and creates no message.user",
    "hosts before #801 have no typed initiator_unattributed hold", async () => {
      const inputs = () => raw().filter(e => e.kind === "message.user").length;
      const before = inputs(), ran = prompts.length;
      const orphan = h.queue.create({ kind: "agent", id: "backend-lead" },
        { text: "Agent-root work", assignee: "orchestrator", source: "agent" }).task.id as number;
      h.runtime.send("backend-lead", "orchestrator", "message", "C9-ORPHAN-BODY note", "c9a", orphan);
      h.flush("orchestrator");
      await h.idle();
      h.flush("orchestrator");
      await h.idle();
      assert.equal(inputs(), before, "no message.user, internal or visible");
      if (TYPED_WAKES) assert.equal(raw().filter(e => e.kind === core.QUEUE_WAKE && (e.payload as WakeRef).task === orphan).length, 0,
        "no wake for held work");
      assert.ok(!prompts.slice(ran).some(p => p.agent === "orchestrator"), "the orchestrator never ran it");
      const task = h.queue.get(orphan) as { status: string; needsOwner?: boolean };
      assert.equal(task.status, "blocked");
      assert.equal(task.needsOwner, true, "held for the owner to adopt");
      const notes = (h.queue.detail(orphan).activity as { kind: string; code?: string; text?: string; actor?: { kind: string } }[])
        .filter(a => a.kind === "note" && a.code === "initiator_unattributed");
      assert.equal(notes.length, 1, "one typed hold note, even after a second flush");
      assert.ok(notes[0]!.text, "the note explains the hold");
      assert.notEqual(notes[0]!.actor?.kind, "user", "the note isn't attributed to a person");
      const snap = await snapshot(orch);
      assert.ok(!JSON.stringify(snap.store).includes("C9-ORPHAN-BODY"));
      assert.ok(!snap.store.some(e => e.kind === "message.user" && e.author.kind !== "user"));
    });
} finally {
  release();
  liveView.close();
  try { h.stop(); } catch { /* already stopped */ }
  rmSync(home, { recursive: true, force: true });
}
console.log(failures || xpass ? "FAILED: " + failures + " failing, " + xpass + " unexpected pass" : "OK");
process.exit(failures || xpass ? 1 : 0);
