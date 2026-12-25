// Combined check for #745 on agent chats with #986's keyed agent inbox (#1261 rev 11 items 1-5): this
// app's real PendingQueue, bridge `send`/`queued`/`unsend` ops, `events` op and connectLedger against a
// real HarnessServer, Roles (Factory agents and their durable inbox) and AgentLoop, imported read-only
// by path. As in production the loop knows its owner, so an owner's text to a busy agent steers into
// its turn and an image send waits as a durable job. Engines are fakes; no provider, credential or
// browser. Stores in --tmp.
//
// #1411 (fe96cff) recovery cases run where the host keeps send records (Queue settleSend), with the same
// injected faults as taskQueue.host's #1411 cases: the inbox push throws and every Queue write throws.
//
//   bun tests/combined-agent-pending.test.ts [--backend=<host tree with #986 agents.keyedInputs; default this repo>] [--tmp=<dir>]
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PendingList from "../app/pending-list";
import { bridge } from "./as-owner";
import type { Socket } from "../lib/events";
import { connectLedger } from "../lib/client";
import { feedFor, setChatScope, type Feed } from "../lib/chat-memory";
import { PendingQueue, awaitingText, expiredText, onLedger, type Ack, type Listed, type Pending } from "../lib/pending";
import { streamActivity } from "../lib/activity";
import { projects } from "../lib/projects";
import type { Entry } from "../lib/protocol";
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

let failures = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 80).join("\n   ")); }
}
type Principal = { kind: "user" | "agent"; id: string; name?: string };
const owner: Principal = { kind: "user", id: "owner", name: "owner" };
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

// A harmless tool: calling it flushes the turn's text so far as a message.agent (output streams).
const note = {
  spec: { name: "fixture_note", description: "Synthetic no-op.", inputSchema: { type: "object", properties: {} } },
  grounded: false, intentExempt: true, capability: () => null, run: async () => "noted",
};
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

const home = mkdtempSync(join(TMP, "fl-combined-agent-pending-"));
const cwd = join(home, "project");
mkdirSync(cwd, { recursive: true });
await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });

let script: Script = async () => {};
const prompts: { agent: string; prompt: string }[] = [];

// Hosts since ba82488 take owner chat through the durable inbox by default (ownerIntake "chat") and keep the
// Queue-backed intake (ownerIntake "tasks") for task-generating integrations. start() uses the default until
// the #1411 section switches it.
const splitIntake = typeof (Roles.prototype as { factoryOwnerMessage?: unknown }).factoryOwnerMessage === "function";
let intake: "tasks" | undefined;
function start() {
  const ledger = new core.Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, splitIntake && intake ? { ownerIntake: intake } : {});
  const scope = roles.teamScope()!;
  const team = new TeamStore(scope.dir, scope.factory, owner, { keys: keys(), agents: () => roles.factoryAgents() });
  roles.allowMembers((a: Principal) => team.isMember(a));
  const server = new HarnessServer({
    ledger, owner, broker: new core.CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId: string, l: unknown, broker: unknown, awaitApproval: unknown) {
      // Agent sessions use their role; a plain session gets a plain fake agent with one harmless tool.
      const role = roles.forSession(sessionId) ?? { name: "plain", tools: [], instructions: "", turnPolicy: undefined, accepts: undefined };
      const adapter = { async run(t: Turn) {
        prompts.push({ agent: role.name, prompt: t.prompt });
        const call = t.call.bind(t);
        t.call = async c => { const result = await call(c); takeSteers(t); return result; };
        await script(role.name, t);
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new core.AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
        route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: ownerPool });
      return new core.AgentLoop({
        ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role.name }, owner,
        tools: [...role.tools, deploy, note], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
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
    roles.tick(Date.now()); // deliver owed wakes, as the host's scheduler does
    return out;
  };
  return {
    ledger, roles, server, url: url as string, runtime, send, queue: roles.taskHost()!.queue,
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



// The browser for one chat: connectLedger into the chat's feed, and its PendingQueue fed from the same
// flush (publishLedger), exactly as Composer wires them. Sends go through the real bridge.
const ops: { op: string; key?: string }[] = [];   // every bridge op the browser side sent, for exact counts
async function post(params: Record<string, unknown>): Promise<Ack & Record<string, unknown>> {
  ops.push({ op: params.op as string, ...(typeof params.requestKey === "string" ? { key: params.requestKey } : {}) });
  const res = await request(params.op as string, params);
  const body = await res.json().catch(() => null);
  if (res.status >= 300) throw Object.assign(new Error(body?.error || "Connection failed (" + res.status + ")"),
    { status: res.status, ...(typeof body?.code === "string" ? { code: body.code } : {}) });
  return body;
}
type Chat = { feed: Feed; queue: PendingQueue; acks: Record<string, unknown>[]; live: Promise<void>; close(): void };
function chat(session: string, queue = new PendingQueue(), feed = feedFor(project.id + "\u0000" + session + "\u0000" + Math.random())): Chat {
  let live!: () => void;
  const isLive = new Promise<void>(r => (live = r));
  const acks: Record<string, unknown>[] = [];
  queue.send = async (item: Pending) => {
    const ack = await post({ op: "send", session, text: item.text, requestKey: item.key, ...(item.images.length ? { images: item.images } : {}),
      ...(item.steer ? { steer: true } : {}) });
    acks.push(ack);
    return ack;
  };
  queue.unsend = key => post({ op: "unsend", session, requestKey: key });
  // As Composer does at mount: queue.load with the host's listing (#648). A host with keyed sends answers
  // it, which is also how a fresh chat knows the host replays acks by key.
  const listed = queue.load(() => post({ op: "queued", session }).then(r => (r as { inputs?: Listed[] }).inputs ?? []), "main");
  const off = onLedger(session, events => queue.seen(events, "main"));
  const close = connectLedger({ project: project.id, session, feed, flushDelay: 5,
    fetcher: (p, signal) => request("events", { session: p.session, after: p.after }, signal),
    status: s => { if (s === "Live") live(); } });
  const c = { feed, queue, acks, live: Promise.all([isLive, listed]).then(() => {}), close: () => { off(); close(); } };
  current = c;
  return c;
}
let current: Chat | undefined;   // printed on a timeout, so a failure says what the browser saw
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 2000; i++) { if (check()) return; await Bun.sleep(5); }
  const seen = current ? { items: current.queue.items.map(i => [i.text, i.state, i.error]), acks: current.acks,
    feed: current.feed.entries.map(e => e.kind + (keyOf(e) ? ":" + keyOf(e) : "") + " " + JSON.stringify(e.payload).slice(0, 60)) } : {};
  throw new Error("timed out waiting for " + what + "\n" + JSON.stringify(seen, null, 1).slice(0, 1500));
}
const users = (f: Feed) => f.entries.filter(e => e.kind === "message.user");
const byKey = (f: Feed, key: string) => users(f).filter(e => (e as { requestKey?: string }).requestKey === key);
const keyOf = (e: Entry) => (e as { requestKey?: string }).requestKey;

// The agent's turn: a prompt with HOLD streams output until released, calling a harmless tool at each
// step, so a steer is taken at the next step while earlier output keeps streaming.
let hold: Promise<void> = Promise.resolve(), release = () => {}, holding = false;
const arm = () => { hold = new Promise(r => (release = () => { holding = false; r(); })); holding = true; };
let streamed = 0;
script = async (name, t) => {
  if (name !== "frontend-lead" || !t.prompt.includes("HOLD")) return;
  while (holding) {
    t.text("chunk " + ++streamed + " ");
    await t.call({ id: crypto.randomUUID(), tool: "fixture_note", input: {} });   // flushes a message.agent
    await Promise.race([hold, Bun.sleep(25)]);
  }
};
const PNG = { mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
// The agent inbox's rows for a key, read from its store (as backend-lead's own #986 tests read them).
type Store = { db: { query(sql: string): { all(...a: unknown[]): { id: number; status: string }[] } }; holdForSteer(id: number): boolean; release(id: number): void };
const store = () => (h.roles as unknown as { store: Store }).store;
const rows = (key: string) => store().db.query("SELECT id, status FROM jobs WHERE request_key=?").all(key);
const agentText = (f: Feed) => f.entries.filter(e => e.kind === "message.agent").length;
async function busy(c: Chat, text: string) {
  arm();
  const k = c.queue.add("HOLD " + text);
  // The message can be in the feed before the send is answered, and holdTask reads the answer.
  await until(() => byKey(c.feed, k).length === 1 && streamed > 0 && c.acks.some(a => a.requestKey === k), "the agent's long turn to start");
  return k;
}
// #986's keyed agent inbox is agents.keyedInputs, read from the host before any request (#1261 rev 19). Without it
// these cases don't apply: that is a SKIP, never a pass. Agent chats on an older host: combined-pending's
// older-host cases.
if (!(h.roles as unknown as { keyedInputs?: unknown }).keyedInputs) {
  console.log("host capability: keyed agent inbox (#986) absent (older host)");
  console.log("SKIP combined-agent-pending: no keyed agent inbox on this host; see combined-pending's older-host cases");
  h.stop();
  rmSync(home, { recursive: true, force: true });
  process.exit(0);
}
console.log("host capability: keyed agent inbox (#986) present: keyed agent-chat cases");
setChatScope("owner||" + project.id);
const A = h.session("frontend-lead");

await test("1 busy agent chat, two sends with identical text: shown at once, earlier output keeps streaming, each becomes exactly one message.user by key, in order, no Queued notice", async () => {
  const c = chat(A);
  await c.live;
  await busy(c, "the long turn");
  const before = agentText(c.feed);
  // What the user sees of each entry while the host holds it (#1261 rev 16): the real PendingList,
  // rendered on every change. A steered entry is also asked to cancel: the queue must send no DELETE.
  const views = new Map<string, { remove: boolean; note: boolean }[]>();
  let deletes = 0;
  const unsend = c.queue.unsend!;
  c.queue.unsend = key => { deletes++; return unsend(key); };
  const watch = c.queue.subscribe(() => {
    for (const item of c.queue.items.filter(i => i.state === "waiting" && i.steered)) {
      const html = renderToStaticMarkup(createElement(PendingList, { items: [item], target: "frontend-lead",
        retry: () => {}, resend: () => {}, remove: () => {}, cancel: key => void c.queue.cancel(key) }));
      if (!views.has(item.key)) void c.queue.cancel(item.key);
      views.set(item.key, [...views.get(item.key) ?? [], { remove: /Remove/.test(html), note: html.includes("Sending to the running turn") }]);
    }
  });
  const k1 = c.queue.add("same text"), k2 = c.queue.add("same text");
  assert.deepEqual(c.queue.items.map(i => i.text), ["same text", "same text"], "both shown at once");
  await until(() => c.acks.length === 3, "both acks");
  assert.deepEqual(c.acks.slice(1).map(a => [a.requestKey, a.pickup]), [[k1, "keyed"], [k2, "keyed"]], "#986: agent-chat acks declare keyed pickup");
  await until(() => byKey(c.feed, k1).length === 1 && byKey(c.feed, k2).length === 1, "both stamped by key");
  await until(() => agentText(c.feed) > before + 1, "earlier output to keep streaming");
  await until(() => c.queue.items.length === 0, "entries to settle");
  watch();
  const steered = c.acks.slice(1).filter(a => a.steered).map(a => a.requestKey as string);
  assert.deepEqual(steered, [k1, k2], "the host steered both into the running turn");
  for (const key of steered) {
    assert.ok(views.get(key)?.length, "the steered entry was shown while waiting for its key");
    assert.ok(views.get(key)!.every(v => !v.remove && v.note), "a steered entry shows no Remove, only \"Sending to the running turn\"");
  }
  assert.equal(deletes, 0, "no DELETE for a steered entry");
  release();
  await h.idle();
  const order = users(c.feed).map(keyOf);
  assert.ok(order.indexOf(k1) < order.indexOf(k2), "in order");
  assert.deepEqual([byKey(c.feed, k1).length, byKey(c.feed, k2).length], [1, 1], "exactly one each");
  assert.equal(users(c.feed).filter(e => e.payload === "same text").length, 2, "identical texts stay two");
  assert.ok(c.feed.entries.every(e => !String(e.id).startsWith("pk_") && e.sessionId === A), "only host events");
  assert.doesNotMatch(JSON.stringify(streamActivity(c.feed.entries, A, "main")), /Queued · position|"queued":"same text"/, "no queued notice row");
  console.log("   (acks: " + c.acks.slice(1).map(a => a.steered ? "steered" : a.queued ? "queued" : "accepted").join(", ") + ")");
  c.close();
});

await test("2 Remove on a queued item: DELETE succeeds, the entry goes away, and the input never runs", async () => {
  const c = chat(A);
  await c.live;
  await busy(c, "second long turn");
  const k = c.queue.add("remove this one", [PNG]);
  await until(() => c.queue.items.find(i => i.key === k)?.state === "waiting", "its queued ack");
  assert.deepEqual([c.acks.at(-1)!.queued, c.acks.at(-1)!.pickup], [true, "keyed"]);
  assert.deepEqual(rows(k).map(r => r.status), ["queued"], "a durable inbox job");
  await c.queue.cancel(k);
  assert.ok(!c.queue.items.some(i => i.key === k), "the entry goes away");
  assert.deepEqual(rows(k).map(r => r.status), ["removed"]);
  release();
  await h.idle();
  await Bun.sleep(80);
  assert.equal(byKey(c.feed, k).length, 0, "the input never runs");
  assert.ok(!c.queue.items.some(i => i.key === k), "its private drop changes nothing");
  c.close();
});

await test("3 Remove on an item held by the running turn: 409 delivering keeps the entry (no error, not gone), and it becomes the real message exactly once", async () => {
  const c = chat(A);
  await c.live;
  await busy(c, "third long turn");
  const k = c.queue.add("held for the turn", [PNG]);
  await until(() => c.queue.items.find(i => i.key === k)?.state === "waiting", "its queued ack");
  const [row] = rows(k);
  assert.equal(store().holdForSteer(row.id), true, "held for the running turn, as #986 R2 does");
  let answer: unknown;
  const unsend = c.queue.unsend!;
  c.queue.unsend = key => unsend(key).catch(e => { answer = e; throw e; });
  await c.queue.cancel(k);
  assert.deepEqual([(answer as { status?: number }).status, (answer as { code?: string }).code], [409, "delivering"]);
  assert.deepEqual(c.queue.items.filter(i => i.key === k).map(i => [i.state, i.error, i.removing ?? false]), [["waiting", undefined, false]]);
  store().release(row.id);
  release();
  await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.some(i => i.key === k), "it to arrive and settle");
  await h.idle();
  await Bun.sleep(80);
  assert.equal(byKey(c.feed, k).length, 1, "exactly once");
  c.close();
});

await test("4 lost ack: Retry with the same key gives one job and one message.user; a different body under that key is 409 request_key_conflict, shown as a client error, not a drop", async () => {
  const c = chat(A);
  await c.live;
  await busy(c, "fourth long turn");
  const real = c.queue.send!;
  let lose = true;
  c.queue.send = async item => { const ack = await real(item); if (lose) { lose = false; throw new Error("Failed to fetch"); } return ack; };
  const k = c.queue.add("ack gets lost", [PNG]);
  await until(() => c.queue.items[0]?.state === "failed", "the lost ack");
  assert.equal(c.queue.items[0].error, "Delivery uncertain.");
  c.queue.retry(k);
  await until(() => c.queue.items[0]?.state === "waiting", "the replayed ack");
  assert.deepEqual([c.acks.at(-1)!.requestKey, c.acks.at(-1)!.queued], [k, true]);
  assert.equal(rows(k).length, 1, "one job");
  release();
  await until(() => byKey(c.feed, k).length === 1 && c.queue.items.length === 0, "one pickup");
  await h.idle();
  await Bun.sleep(80);
  assert.equal(byKey(c.feed, k).length, 1, "one message.user");
  // The same key with another body.
  c.queue.send = real;
  c.queue.add("another body", [], k);
  await until(() => c.queue.items[0]?.state === "dropped", "the conflict");
  assert.equal(c.queue.items[0].error, "Couldn't send this message. Resend it as a new message.");
  assert.doesNotMatch(String(c.queue.items[0].error), /^Not delivered/, "a client error, not a drop");
  assert.equal(rows(k).length, 1, "still one job");
  c.close();
});

await test("5 reload: GET /session/:id/queue restores only this caller's entries, and they settle by key", async () => {
  const c = chat(A);
  await c.live;
  await busy(c, "fifth long turn");
  const k1 = c.queue.add("before reload one", [PNG]), k2 = c.queue.add("before reload two", [PNG]);
  await until(() => c.queue.items.length === 2 && c.queue.items.every(i => i.state === "waiting"), "acks");
  // Another principal's input to the same busy agent: a peer message, queued in its inbox too.
  h.send("Peer note for the busy agent.", "peer-note-1", undefined, "frontend-lead");
  const others = store().db.query("SELECT id, status FROM jobs WHERE target=? AND request_key IS NULL AND status IN ('queued','steering')").all("frontend-lead");
  assert.ok(others.length >= 1, "the peer's input is pending in the same inbox");
  c.close();
  setChatScope("owner||" + project.id + "|reload");          // a reload: a fresh page with no memory
  const listed = await post({ op: "queued", session: A }) as unknown as { inputs: Listed[] };
  assert.deepEqual(listed.inputs.map(i => [i.requestKey, i.text, i.images?.length ?? 0]),
    [[k1, "before reload one", 1], [k2, "before reload two", 1]], "only the caller's own keyed inputs");
  const fresh = new PendingQueue();
  fresh.restore(listed.inputs, "main");
  const r = chat(A, fresh);
  await r.live;
  assert.deepEqual(fresh.items.map(i => [i.key, i.state, i.placeholders]), [[k1, "waiting", 1], [k2, "waiting", 1]]);
  release();
  await until(() => byKey(r.feed, k2).length === 1 && fresh.items.length === 0, "both settled");
  await h.idle();
  assert.deepEqual([byKey(r.feed, k1).length, byKey(r.feed, k2).length], [1, 1]);
  r.close();
});

// #1411 (#1261 rev 23/25): after 503 inbox_unknown a same-key Retry with the same body reconciles the ORIGINAL
// steer or image send. The capability is the Queue's send records (settleSend, new in fe96cff; owedSend alone
// is #986's task-only record), read from the host's code up front.
const sendRecords = typeof (h.queue as { settleSend?: unknown }).settleSend === "function";
if (!sendRecords) {
  console.log("host capability: #1411 send records absent: SKIP the 5 recovery cases (this host has no same-key reconciliation after inbox_unknown)");
} else {
  console.log("host capability: #1411 send records present: recovery cases");
  // #1411's send records and its 503 inbox_unknown belong to the Queue-backed intake. The default chat intake
  // answers a failed push with inbox_unavailable and records nothing to reconcile. So these cases restart the
  // host on ownerIntake "tasks", as taskQueue.host's #1411 cases do.
  if (splitIntake) {
    await h.idle();
    h.stop();
    intake = "tasks";
    h = start();
    h.server.resumeSessions();
    console.log("host intake: ownerIntake \"tasks\" for the #1411 cases");
  }
  type Activity = { kind: string; text?: string };
  type Fault = { push(...a: unknown[]): unknown };
  // As taskQueue.host's doubleFault: the inbox push throws `pushes` times and, with writes, every Queue write
  // throws, so the compensation fails too. noSteer: the running turn can't take the owner's text right now, so
  // it goes to the inbox (a turn that knows its owner would otherwise take it at once).
  async function faulted<T>(run: () => Promise<T>, o: { pushes?: number; writes?: boolean; noSteer?: boolean } = {}) {
    const inbox = (h.roles as unknown as { store: Fault }).store, queue = h.queue as { update: unknown },
      server = h.server as { steerInput: unknown };
    const push = inbox.push, update = queue.update, steer = server.steerInput;
    let left = o.pushes ?? 1;
    inbox.push = (...a: unknown[]) => { if (left > 0) { left--; throw new Error("store fault"); } return push.apply(inbox, a); };
    if (o.writes !== false) queue.update = () => { throw new Error("queue fault"); };
    if (o.noSteer) server.steerInput = () => false;
    try { return await run(); } finally { inbox.push = push; queue.update = update; server.steerInput = steer; }
  }
  // What the browser was answered, per send.
  function answers(c: Chat) {
    const seen: { key: string; status?: number; code?: string; ack?: Record<string, unknown> }[] = [];
    const real = c.queue.send!;
    c.queue.send = async item => {
      try { const ack = await real(item); seen.push({ key: item.key, ack }); return ack; }
      catch (e) { seen.push({ key: item.key, status: (e as { status?: number }).status, code: (e as { code?: string }).code }); throw e; }
    };
    return seen;
  }
  const view = (items: Pending[]) => renderToStaticMarkup(createElement(PendingList, { items, target: "frontend-lead",
    retry: () => {}, resend: () => {}, remove: () => {}, cancel: () => {} }));
  const steers = (task: number, text: string) => (h.queue.detail(task).activity as Activity[]).filter(x => x.kind === "steer" && x.text === text).length;
  const tasksWith = (text: string) => (h.queue.list({ scope: "all" }) as { id: number }[]).filter(x => h.queue.detail(x.id).request.text === text).map(x => x.id);
  const hostUsers = (key: string) => (h.ledger.events(A) as Entry[]).filter(e => e.kind === "message.user" && keyOf(e) === key).length;
  const hostDrops = (key: string) => (h.ledger.events(A) as Entry[]).filter(e => e.kind === "message.dropped" && keyOf(e) === key)
    .map(e => (e.payload as { reason: string }).reason);
  const posts = (key: string, from = 0) => ops.slice(from).filter(o => o.op === "send" && o.key === key).length;
  const deletes = (from = 0) => ops.slice(from).filter(o => o.op === "unsend").length;
  const counts = (o: Record<string, unknown>) => console.log("   (" + Object.entries(o).map(([k, v]) => k + " " + v).join(", ") + ")");
  async function holding_(fn: () => Promise<void>) { try { await fn(); } finally { if (holding) release(); await h.idle().catch(() => {}); } }
  const PNG2 = { mediaType: "image/png", data: Buffer.from("89504e470d0a1a0a02", "hex").toString("base64") };
  const holdTask = (c: Chat, key: string) => c.acks.find(a => a.requestKey === key)!.task as number;

  await test("#1411 1 text steer whose push and compensation both fail: 503 inbox_unknown → \"Delivery uncertain\" with Retry; (a) the same-key Retry reconciles the ORIGINAL steer; (b) the tick delivers it first, a later Retry is 202 and its message.user settles the entry once", async () => {
    await holding_(async () => {
      const c = chat(A);
      await c.live;
      const kHold = await busy(c, "recovery turn one");
      const task = holdTask(c, kHold), tasks = tasksWith("steer a").length + tasksWith("steer b").length, n = ops.length;
      const seen = answers(c);
      // (a) Retry first.
      const a = await faulted(async () => { const k = c.queue.add("steer a"); await until(() => c.queue.items.find(i => i.key === k)?.state === "failed", "the 503"); return k; }, { noSteer: true });
      assert.deepEqual([seen.at(-1)!.status, seen.at(-1)!.code], [503, "inbox_unknown"]);
      assert.deepEqual(c.queue.items.filter(i => i.key === a).map(i => [i.state, i.error]), [["failed", "Delivery uncertain."]]);
      const html = view(c.queue.items);
      assert.match(html, /Delivery uncertain\./); assert.match(html, /Retry/); assert.doesNotMatch(html, /Resend|inbox|Agent inbox/);
      assert.deepEqual([steers(task, "steer a"), rows(a).length, hostUsers(a)], [1, 0, 0], "recorded on the task, not delivered");
      c.queue.retry(a);
      await until(() => hostUsers(a) === 1 && !c.queue.items.some(i => i.key === a), "the reconciled steer");
      assert.equal(seen.at(-1)!.ack?.task, task, "202 for the ORIGINAL task");
      // (b) the tick first.
      const b = await faulted(async () => { const k = c.queue.add("steer b"); await until(() => c.queue.items.find(i => i.key === k)?.state === "failed", "the 503"); return k; }, { noSteer: true });
      h.roles.tick(Date.now());
      assert.deepEqual(rows(b).map(r => r.status), ["queued"], "the tick pushed the original steer's job under its key");
      c.queue.retry(b);
      await until(() => c.queue.items.find(i => i.key === b)?.state === "waiting", "the replayed ack");
      // The job's own replayed ack: its key and keyed pickup (a job replay names no task).
      assert.deepEqual([seen.at(-1)!.ack?.requestKey, seen.at(-1)!.ack?.pickup], [b, "keyed"]);
      release();
      await until(() => byKey(c.feed, b).length === 1 && !c.queue.items.some(i => i.key === b), "its message.user");
      await h.idle();
      for (let i = 0; i < 2; i++) { h.roles.tick(Date.now()); await h.idle(); }
      await Bun.sleep(80);
      assert.deepEqual([hostUsers(a), byKey(c.feed, a).length, steers(task, "steer a"), rows(a).length], [1, 1, 1, 0], "(a) one message.user, one steer activity; it steered into the turn, so no job");
      assert.deepEqual([hostUsers(b), byKey(c.feed, b).length, steers(task, "steer b"), rows(b).length], [1, 1, 1, 1], "(b) one message.user, one steer activity, one job");
      assert.equal(tasksWith("steer a").length + tasksWith("steer b").length, tasks, "0 extra tasks");
      assert.deepEqual([posts(a, n), posts(b, n), deletes(n), hostDrops(a).length + hostDrops(b).length], [2, 2, 0, 0]);
      counts({ "(a) message.user": hostUsers(a), "steer activities": steers(task, "steer a"), "extra tasks": 0, POST: posts(a, n), DELETE: 0 });
      counts({ "(b) message.user": hostUsers(b), "steer activities": steers(task, "steer b"), "jobs": rows(b).length, "extra tasks": 0, POST: posts(b, n), DELETE: deletes(n) });
      c.close();
    });
  });

  await test("#1411 2 image send whose push and compensation both fail: Retry with the SAME images → 202 for the original task, 1 task, 1 message.user; different images under that key → 409 request_key_conflict, shown as the client error", async () => {
    await holding_(async () => {
      const c = chat(A);
      await c.live;
      await h.idle();
      const n = ops.length, seen = answers(c);
      const k = await faulted(async () => { const key = c.queue.add("image recovery", [PNG]); await until(() => c.queue.items.find(i => i.key === key)?.state === "failed", "the 503"); return key; });
      assert.deepEqual([seen.at(-1)!.status, seen.at(-1)!.code], [503, "inbox_unknown"]);
      const [task] = tasksWith("image recovery");
      assert.deepEqual([tasksWith("image recovery").length, rows(k).length, h.queue.get(task).status], [1, 0, "queued"], "the task waits for its attachment");
      assert.match(view(c.queue.items), /Retry/);
      // Another tab sends other images under the same key: a client bug, refused, nothing created.
      const other = chat(A);
      await other.live;
      other.queue.add("image recovery", [PNG2], k);
      await until(() => other.queue.items[0]?.state === "dropped", "the conflict");
      assert.equal(other.queue.items[0].error, "Couldn't send this message. Resend it as a new message.");
      assert.doesNotMatch(view(other.queue.items), /Retry|Delivery uncertain|^Not delivered/);
      other.close();
      assert.deepEqual([tasksWith("image recovery").length, rows(k).length], [1, 0], "the conflict created nothing");
      c.queue.retry(k);
      await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.some(i => i.key === k), "the reconciled image send");
      await h.idle(); await Bun.sleep(80);
      const ack = seen.at(-1)!.ack!;
      assert.deepEqual([ack.task, ack.requestKey], [task, k], "202 for the ORIGINAL task");
      assert.deepEqual([tasksWith("image recovery").length, rows(k).length, hostUsers(k), byKey(c.feed, k).length, hostDrops(k).length], [1, 1, 1, 1, 0]);
      assert.deepEqual([posts(k, n), deletes(n)], [3, 0], "the original POST, the other tab's conflicting POST, one same-key Retry");
      counts({ "message.user": hostUsers(k), tasks: tasksWith("image recovery").length, jobs: rows(k).length, "POST (this tab)": 2, "POST (other tab, 409)": 1, DELETE: deletes(n) });
      c.close();
    });
  });

  // #1602/#1631 (dcd052a): the listing also shows a #1411 send waiting for its images, state "awaiting_attachment".
  // Read from the host's code up front: the Queue's waitingSends.
  const awaitingRows = typeof (h.queue as { waitingSends?: unknown }).waitingSends === "function";
  console.log("host capability: awaiting_attachment listing rows " + (awaitingRows ? "present: case 3 uses the real row" : "absent: case 3 keeps its fixture row"));
  const hostCauses = (key: string) => (h.ledger.events(A) as Entry[]).filter(e => e.kind === "message.dropped" && keyOf(e) === key)
    .map(e => (e.payload as { cause?: string }).cause ?? null);

  await test("#1411 3 image send after a reload: the bytes are gone, so nothing is retried (no Retry, no POST, no conflict); Remove or the host's 10-minute window settles it with exactly one drop; the drop copy with Remove; no resurrection", async () => {
    try {
      await holding_(async () => {
        const c = chat(A);
        await c.live;
        await h.idle();
        const n = ops.length;
        const owe = (text: string) => faulted(async () => { const key = c.queue.add(text, [PNG]); await until(() => c.queue.items.find(i => i.key === key)?.state === "failed", "the 503"); return key; });
        const k = await owe("image never back");
        const [task] = tasksWith("image never back");
        const k2 = awaitingRows ? await owe("image expires") : "";
        const k3 = awaitingRows ? await owe("legacy image") : "";
        // A record written before the host kept image metadata (its meta column is NULL): the legacy row.
        if (awaitingRows) (h.queue as unknown as { db: { run(sql: string, a: unknown[]): unknown } }).db
          .run("UPDATE send_deliveries SET meta=NULL WHERE request_key=?", [k3]);
        // A reload: a fresh page (a new queue and feed), entries only from the host's listing.
        const listing = (await post({ op: "queued", session: A }) as unknown as { inputs: (Listed & { state?: string })[] }).inputs;
        const fresh = chat(A);
        await fresh.live;
        if (!awaitingRows) {
          assert.deepEqual([listing.some(l => l.requestKey === k), fresh.queue.items.length], [false, 0],
            "the host lists inbox jobs only: an owed image send has no row, so the reloaded page shows nothing for it");
          // The same reload where a listing did show it (fixture row: image metadata only, as #648 lists images).
          const shown = chat(A, new PendingQueue());
          await shown.live;
          shown.queue.restore([{ requestKey: k, text: "image never back", images: [{ mediaType: "image/png" }] }]);
          assert.deepEqual(shown.queue.items.map(i => [i.key, i.state, i.placeholders]), [[k, "waiting", 1]]);
          shown.queue.retry(k); shown.queue.resend(k);
          assert.doesNotMatch(view(shown.queue.items), /Retry|Resend/, "placeholders only: no Retry, no Resend");
          // The window passes with no retry (time injected), the tick twice.
          h.roles.tick(Date.now() + 11 * 60_000);
          h.roles.tick(Date.now() + 11 * 60_000);
          await until(() => shown.queue.items[0]?.state === "dropped" && c.queue.items.find(i => i.key === k)?.state === "dropped", "the drop on both pages");
          await Bun.sleep(80);
          assert.deepEqual(hostDrops(k), ["failed"], "exactly one message.dropped failed");
          assert.equal(h.queue.get(task).status, "cancelled");
          assert.deepEqual([shown.queue.items[0].error], ["Not delivered: the agent couldn't take it."]);
          const dropped = view(shown.queue.items);
          assert.match(dropped, /Not delivered: the agent couldn(&#x27;|')t take it\./); assert.match(dropped, /Remove/);
          assert.doesNotMatch(dropped, /Retry|Resend/);
          // The original page kept the bytes: the same drop copy, its explicit Resend (new key) and Remove.
          assert.match(view(c.queue.items.filter(i => i.key === k)), /Resend/);
          shown.queue.remove(k);
          fresh.close(); shown.close();
          const again = chat(A);
          await again.live;
          assert.deepEqual([again.queue.items, shown.queue.items], [[], []], "no resurrection");
          again.close();
          await h.idle();
          assert.deepEqual([posts(k, n), deletes(n), hostUsers(k), tasksWith("image never back").length], [1, 0, 0, 1], "one POST (the original): no retry, no conflict request; no DELETE");
          counts({ "message.user": 0, "message.dropped": hostDrops(k).length, tasks: 1, POST: posts(k, n), DELETE: deletes(n) });
          c.close();
          return;
        }
        // The real rows. The host's own listing (GET /session/:id/queue) says "awaiting_attachment"; the bridge (#1611)
        // forwards that state, the host's deadline and imagesUnknown, so the reloaded page says what happened and offers Remove only.
        const [task2] = tasksWith("image expires");
        const raw = await (await fetch(h.url + "/session/" + A + "/queue", { headers: { authorization: "Bearer " + h.server.ownerToken } })).json() as
          { inputs: (Listed & { state?: string; position?: unknown; expiresAt?: unknown; task?: unknown; imagesUnknown?: boolean })[] };
        const mine = (rows: { requestKey: string }[]) => rows.filter(l => [k, k2, k3].includes(l.requestKey));
        assert.deepEqual(mine(raw.inputs).map(l => [l.text, l.state, l.position, typeof l.expiresAt, typeof l.task, l.images?.length ?? null, l.imagesUnknown ?? false]),
          [["image never back", "awaiting_attachment", null, "string", "number", 1, false], ["image expires", "awaiting_attachment", null, "string", "number", 1, false],
            ["legacy image", "awaiting_attachment", null, "string", "number", null, true]], "the host lists all three as awaiting_attachment rows");
        assert.deepEqual(mine(listing).map(l => Object.keys(l).sort()), [["expiresAt", "images", "queuedAt", "requestKey", "state", "streamId", "text"],
          ["expiresAt", "images", "queuedAt", "requestKey", "state", "streamId", "text"], ["expiresAt", "imagesUnknown", "queuedAt", "requestKey", "state", "streamId", "text"]],
          "the bridge forwards state, expiresAt and imagesUnknown; never position, task or a file id");
        const deadline = (raw.inputs.find(l => l.requestKey === k)!.expiresAt) as string;
        assert.equal(mine(listing).find(l => l.requestKey === k)!.expiresAt, deadline, "the host's own deadline, unchanged");
        assert.deepEqual(fresh.queue.items.map(i => [i.key, i.state, i.placeholders ?? 0, i.images.length, i.awaiting ?? false, i.imagesUnknown ?? false]),
          [[k, "waiting", 1, 0, true, false], [k2, "waiting", 1, 0, true, false], [k3, "waiting", 0, 0, true, true]], "one awaiting entry each: image placeholders, and the legacy row with imagesUnknown");
        const html = view(fresh.queue.items);
        assert.doesNotMatch(html, /Retry|Resend/, "no Retry, no Resend"); assert.equal(html.match(/aria-label="Remove message"/g)?.length, 3, "Remove on each");
        assert.equal(html.split(awaitingText.replace("'", "&#x27;")).length - 1, 3, "the reloaded-page copy on each");
        assert.equal(html.split("Cancelled automatically at " + new Date(deadline).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) + ".").length - 1, 3,
          "when the host cancels it, in local time");
        for (const key of [k, k2, k3]) { fresh.queue.retry(key); fresh.queue.resend(key); }
        await Bun.sleep(80);
        assert.deepEqual([posts(k, n), posts(k2, n), posts(k3, n), ops.slice(n).filter(o => o.op === "send" && ![k, k2, k3].includes(o.key!)).length], [1, 1, 1, 0],
          "no POST, no new key, the text never re-sent without its images");
        // Remove: DELETE by key answers {removed:true}, the row goes, exactly one "removed" drop; the sending page follows it.
        const removals: unknown[] = [];
        const unsend = fresh.queue.unsend!;
        fresh.queue.unsend = key => unsend(key).then(r => { removals.push(r); return r; });
        await fresh.queue.cancel(k);
        assert.ok(!fresh.queue.items.some(i => i.key === k), "the entry goes away");
        await until(() => hostDrops(k).length === 1 && !c.queue.items.some(i => i.key === k), "the removed drop on the sending page");
        await Bun.sleep(80);
        assert.deepEqual([removals.map(r => [(r as { removed?: unknown }).removed, (r as { requestKey?: unknown }).requestKey]), hostDrops(k), hostCauses(k), h.queue.get(task).status],
          [[[true, k]], ["removed"], [null], "cancelled"], "200 {removed:true} for its key; one removed drop, no cause");
        const late = await post({ op: "send", session: A, text: "image never back", requestKey: k, images: [PNG] }).then(() => ({}), e => e as { status?: number; code?: string });
        assert.deepEqual([late.status, late.code, hostDrops(k).length, hostUsers(k)], [409, "request_dropped", 1, 0], "a later same-key send is refused: no second drop, nothing delivered");
        // The legacy row (text only): Remove works the same way.
        await fresh.queue.cancel(k3);
        await until(() => hostDrops(k3).length === 1 && !fresh.queue.items.some(i => i.key === k3), "the legacy row removed");
        assert.deepEqual([removals.length, hostDrops(k3), hostUsers(k3)], [2, ["removed"], 0]);
        // The other one: the window passes with no retry (time injected), the tick twice.
        h.roles.tick(Date.now() + 11 * 60_000);
        h.roles.tick(Date.now() + 11 * 60_000);
        await until(() => fresh.queue.items.find(i => i.key === k2)?.state === "dropped" && c.queue.items.find(i => i.key === k2)?.state === "dropped", "the drop on both pages");
        await Bun.sleep(80);
        assert.deepEqual([hostDrops(k2), hostCauses(k2), h.queue.get(task2).status], [["failed"], ["attachment_expired"], "cancelled"], "exactly one message.dropped failed");
        assert.deepEqual([fresh.queue.items.find(i => i.key === k2)!.error, c.queue.items.find(i => i.key === k2)!.error], [expiredText, expiredText],
          "the attachment_expired cause has its own copy on both pages");
        const dropped = view(fresh.queue.items.filter(i => i.key === k2));
        assert.match(dropped, /Remove/); assert.doesNotMatch(dropped, /Retry|Resend/);
        assert.doesNotMatch(dropped, /kept after the reload/, "the expiry copy already says it");
        assert.match(view(c.queue.items.filter(i => i.key === k2)), /Resend/, "the sending page kept the bytes: its explicit Resend (new key)");
        fresh.queue.remove(k2);
        fresh.close(); c.close();
        // No resurrection, also after a host restart.
        await h.idle();
        h.stop();
        h = start();
        h.server.resumeSessions();
        const relisted = (await post({ op: "queued", session: A }) as unknown as { inputs: Listed[] }).inputs;
        const again = chat(A);
        await again.live;
        assert.deepEqual([relisted.some(l => [k, k2, k3].includes(l.requestKey)), again.queue.items], [false, []], "no resurrection after a restart");
        again.close();
        assert.deepEqual([posts(k, n), posts(k2, n), posts(k3, n), deletes(n), hostUsers(k) + hostUsers(k2) + hostUsers(k3), hostDrops(k).length, hostDrops(k2).length, hostDrops(k3).length],
          [2, 1, 1, 2, 0, 1, 1, 1], "k: the original and the refused probe; one drop per send; nothing delivered");
        counts({ "message.user": 0, "message.dropped": "removed 2 (k, legacy), failed 1 (attachment_expired)", tasks: "3 (cancelled)",
          POST: "3 originals + 1 refused same-key probe (409)", DELETE: deletes(n) });
      });
    } finally {
      // Whatever happened above, nothing this case owed outlives it: the window closes for every waiting send.
      h.roles.tick(Date.now() + 11 * 60_000);
      h.roles.tick(Date.now() + 11 * 60_000);
      await h.idle().catch(() => {});
    }
  });

  // #682 r274: the sending page's own uncertain image send can appear in the FIRST listing as an awaiting row (the host holds
  // its text, not its images). That page still has the bytes, so the entry keeps its same-key Retry instead of becoming an
  // ordinary waiting entry that would wait out the host's window and drop.
  if (!awaitingRows) console.log("SKIP #1411 6: this host lists no awaiting_attachment rows");
  else await test("#1411 6 sending page race: an uncertain image send whose key the first listing shows awaiting_attachment stays \"Delivery uncertain\" with Retry; the same-key Retry gives 1 task and exactly 1 message.user", async () => {
    await holding_(async () => {
      // The page mounts and asks for the listing; the answer is held until the send has failed.
      const q = new PendingQueue();
      let open!: () => void;
      const gate = new Promise<void>(r => (open = r));
      let listing: Listed[] = [];
      const listed = q.load(() => gate.then(() => post({ op: "queued", session: A })).then(r => (listing = (r as { inputs?: Listed[] }).inputs ?? [])), "main");
      const c = chat(A, q);
      await c.live;
      await h.idle();
      const n = ops.length, seen = answers(c);
      const k = await faulted(async () => { const key = c.queue.add("image race", [PNG]); await until(() => c.queue.items.find(i => i.key === key)?.state === "checking", "the 503 while the listing is out"); return key; });
      assert.deepEqual([seen.at(-1)!.status, seen.at(-1)!.code], [503, "inbox_unknown"]);
      const [task] = tasksWith("image race");
      open();
      await listed;
      assert.deepEqual(listing.filter(l => l.requestKey === k).map(l => [l.state, l.images?.length]), [["awaiting_attachment", 1]], "the first listing carries its awaiting row");
      const entry = () => c.queue.items.find(i => i.key === k)!;
      assert.deepEqual([c.queue.items.filter(i => i.key === k).length, entry().state, entry().error, entry().images.length, entry().awaiting ?? false],
        [1, "failed", "Delivery uncertain.", 1, false], "one entry, uncertain with its bytes: not a waiting or awaiting entry");
      const html = view(c.queue.items.filter(i => i.key === k));
      assert.match(html, />\s*Retry/); assert.doesNotMatch(html, /lost its images|Cancelled automatically/);
      c.queue.retry(k);
      await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.some(i => i.key === k), "the reconciled image send");
      await h.idle(); await Bun.sleep(80);
      const ack = seen.at(-1)!.ack!;
      assert.deepEqual([ack.task, ack.requestKey], [task, k], "202 for the ORIGINAL task");
      assert.deepEqual([tasksWith("image race").length, rows(k).length, hostUsers(k), byKey(c.feed, k).length, hostDrops(k).length, posts(k, n)], [1, 1, 1, 1, 0, 2],
        "1 task, 1 job, exactly 1 message.user, no drop; the original POST and one same-key Retry");
      counts({ "message.user": hostUsers(k), tasks: tasksWith("image race").length, jobs: rows(k).length, POST: posts(k, n), "message.dropped": hostDrops(k).length });
      c.close();
    });
  });

  await test("#1411 5 a Retry that gets 503 again stays \"Delivery uncertain\" on the same key; the next Retry reconciles it once", async () => {
    await holding_(async () => {
      const c = chat(A);
      await c.live;
      const kHold = await busy(c, "recovery turn five");
      const task = holdTask(c, kHold), n = ops.length, seen = answers(c);
      const k = await faulted(async () => { const key = c.queue.add("unknown twice"); await until(() => c.queue.items.find(i => i.key === key)?.state === "failed", "the 503"); return key; }, { noSteer: true });
      await faulted(async () => { c.queue.retry(k); await until(() => seen.length === 2, "the second answer"); }, { writes: false, noSteer: true });
      assert.deepEqual(seen.map(x => [x.status, x.code]), [[503, "inbox_unknown"], [503, "inbox_unknown"]]);
      assert.deepEqual(c.queue.items.filter(i => i.key === k).map(i => [i.state, i.error]), [["failed", "Delivery uncertain."]], "still uncertain, one row, same key");
      assert.deepEqual([steers(task, "unknown twice"), rows(k).length, hostUsers(k)], [1, 0, 0]);
      c.queue.retry(k);
      await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.some(i => i.key === k), "the reconciled steer");
      release();
      await h.idle(); await Bun.sleep(80);
      assert.deepEqual([hostUsers(k), steers(task, "unknown twice"), tasksWith("unknown twice").length, posts(k, n), deletes(n)], [1, 1, 0, 3, 0]);
      counts({ "message.user": hostUsers(k), "steer activities": 1, "extra tasks": 0, POST: posts(k, n) + " (same key)", DELETE: deletes(n) });
      c.close();
    });
  });

  await test("#1411 4 a Retry answered 409 request_dropped is final: one drop row and one message.dropped; a later Retry sends nothing, before and after a host restart", async () => {
    await holding_(async () => {
      const c = chat(A);
      await c.live;
      const kHold = await busy(c, "recovery turn four");
      const task = holdTask(c, kHold), n = ops.length, seen = answers(c);
      const k = await faulted(async () => { const key = c.queue.add("too late"); await until(() => c.queue.items.find(i => i.key === key)?.state === "failed", "the 503"); return key; }, { noSteer: true });
      h.queue.update(owner, task, { status: "done" });   // the task it steers closes first
      c.queue.retry(k);
      await until(() => c.queue.items.find(i => i.key === k)?.state === "dropped" && hostDrops(k).length === 1 && c.feed.entries.some(e => e.kind === "message.dropped" && keyOf(e) === k), "the drop");
      assert.deepEqual([seen.at(-1)!.status, seen.at(-1)!.code], [409, "request_dropped"]);
      assert.equal(c.queue.items.filter(i => i.key === k).length, 1, "one row");
      assert.match(String(c.queue.items.find(i => i.key === k)!.error), /^Not delivered/);
      assert.doesNotMatch(view(c.queue.items.filter(i => i.key === k)), /Retry|Delivery uncertain/);
      const sent = posts(k);
      c.queue.retry(k);
      await Bun.sleep(80);
      assert.equal(posts(k), sent, "Retry is inert");
      release();
      await h.idle();
      h.stop();
      h = start();
      h.server.resumeSessions();
      await Bun.sleep(1500);   // the browser reconnects on its own
      c.queue.retry(k);
      await Bun.sleep(80);
      assert.deepEqual([posts(k), c.queue.items.filter(i => i.key === k).map(i => i.state)], [sent, ["dropped"]], "still inert after the restart");
      assert.deepEqual([hostDrops(k), hostUsers(k), rows(k).length], [["failed"], 0, 0], "one message.dropped, no message.user, no job");
      const fresh = chat(A);
      await fresh.live;
      assert.deepEqual(fresh.queue.items, [], "the restarted host's listing never brings it back");
      fresh.close();
      assert.deepEqual([posts(k, n), deletes(n)], [2, 0]);
      counts({ "message.user": 0, "message.dropped": hostDrops(k).length, "steer activities": steers(task, "too late"), POST: posts(k, n), DELETE: deletes(n) });
      c.close();
    });
  });
}

h.stop();
rmSync(home, { recursive: true, force: true });
if (failures) { console.log(failures + " FAILED"); process.exit(1); }
