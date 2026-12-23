// Combined check for #745: this app's real PendingQueue, bridge `send`/`queued`/`unsend` ops, `events`
// op and connectLedger against a real HarnessServer, Roles and AgentLoop imported read-only by path.
// Engines are fakes; no provider, credential or browser. Stores in --tmp. Which cases run is read from
// the host's code before any request (#1261 rev 19): on a #648 host (keyed sends) the keyed cases, on an
// older host (b91aa5a) the older-host cases, against its real answers. The output names the branch.
//
//   bun tests/combined-pending.test.ts [--backend=<host tree; default this repo>] [--tmp=<dir>]
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { bridge } from "../lib/bridge";
import type { Socket } from "../lib/events";
import { connectLedger } from "../lib/client";
import { feedFor, setChatScope, type Feed } from "../lib/chat-memory";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PendingList from "../app/pending-list";
import { PendingQueue, checkingText, hostNote, newKey, onLedger, uncertainText, unconfirmedText, type Ack, type Listed, type Pending } from "../lib/pending";
import { streamActivity } from "../lib/activity";
import { projects } from "../lib/projects";
import type { Detail, Entry } from "../lib/protocol";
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

const home = mkdtempSync(join(TMP, "fl-combined-internal-"));
const cwd = join(home, "project");
mkdirSync(cwd, { recursive: true });
await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });

let script: Script = async () => {};
const prompts: { agent: string; prompt: string }[] = [];

function start() {
  const ledger = new core.Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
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
type Chat = { feed: Feed; queue: PendingQueue; acks: Record<string, unknown>[]; live: Promise<void>; listed: Promise<void>; close(): void };
// gate: the test transport holds the mount listing until it opens (#1261 rev 25): the request itself, or with
// holdResponse its answer (the host lists what it held at mount, and the browser sees it late).
function chat(session: string, queue = new PendingQueue(), feed = feedFor(project.id + "\u0000" + session + "\u0000" + Math.random()),
  gate?: Promise<unknown>, holdResponse = false): Chat {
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
  // it, which is also how a fresh chat knows the host replays acks by key; an older host's 404 infers nothing.
  const list = async () => {
    if (!holdResponse) await gate;
    const answer = post({ op: "queued", session }).then(r => (r as { inputs?: Listed[] }).inputs ?? []);
    if (!holdResponse) return answer;
    const settled = await answer.then(v => ({ v }), e => ({ e }));
    await gate;
    if ("e" in settled) throw settled.e;
    return settled.v;
  };
  const listed = queue.load(list, "main");
  const off = onLedger(session, events => queue.seen(events, "main"));
  const close = connectLedger({ project: project.id, session, feed, flushDelay: 5,
    fetcher: (p, signal) => request("events", { session: p.session, after: p.after }, signal),
    status: s => { if (s === "Live") live(); } });
  const c = { feed, queue, acks, listed, live: gate ? isLive : Promise.all([isLive, listed]).then(() => {}), close: () => { off(); close(); } };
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

// The plain session's agent: a turn whose prompt has HOLD streams output until released, taking any
// steer at each step. QUIET holds without a step, so a steer can't be taken before a /stop.
let hold: Promise<void> = Promise.resolve(), release = () => {}, holding = false;
const arm = () => { hold = new Promise(r => (release = () => { holding = false; r(); })); holding = true; };
let streamed = 0;
script = async (name, t) => {
  if (name === "plain" && t.prompt.includes("QUIET")) { streamed++; t.text("quiet "); await hold; return; }
  if (name !== "plain" || !t.prompt.includes("HOLD")) return;
  while (holding) {
    t.text("chunk " + ++streamed + " ");
    await t.call({ id: crypto.randomUUID(), tool: "fixture_note", input: {} });   // flushes a message.agent
    await Promise.race([hold, Bun.sleep(25)]);
  }
};
setChatScope("owner||" + project.id);
const S = (await rpc("new")).sessionId as string;
const A = h.session("frontend-lead");

// #1261 rev 25 (orchestrator #682 r203): the first ack is lost after the host took the message, while the
// transport still holds the mount listing. Every state the user sees is rendered with the real PendingList,
// so a Retry or Resend offered while capability is pending can't go unnoticed.
function watch(q: PendingQueue) {
  const seen: { state: string; retry: boolean; resend: boolean; checking: boolean }[] = [];
  const look = () => { for (const item of q.items) {
    const html = renderToStaticMarkup(createElement(PendingList, { items: [item], target: "Loxomi", retry: () => {}, resend: () => {}, remove: () => {}, cancel: () => {} }));
    seen.push({ state: item.state, retry: /Retry/.test(html), resend: /Resend/.test(html), checking: html.includes(checkingText) });
  } };
  const off = q.subscribe(look);
  return { seen, off, look };
}
function loseFirstAck(c: Chat) {
  const real = c.queue.send!;
  let lose = true, posts = 0;
  c.queue.send = async item => { posts++; const ack = await real(item); if (lose) { lose = false; throw new TypeError("Failed to fetch"); } return ack; };
  return () => posts;
}
// A case that holds a turn always lets it go, so one failure can't stall the next case.
async function holding_(fn: () => Promise<void>) { try { await fn(); } finally { if (holding) release(); await h.idle().catch(() => {}); } }
const opened = () => { let open!: () => void; const gate = new Promise<void>(r => (open = r)); return { gate, open }; };
const sendsSince = (n: number) => ops.slice(n).filter(o => o.op === "send");
const deletesSince = (n: number) => ops.slice(n).filter(o => o.op === "unsend").length;

// Keyed sends (#648) are HarnessServer.inputDropped, read from the host's code before anything is sent:
// never from a failed request, an error or an empty answer.
const keyedSends = typeof (HarnessServer as { prototype: { inputDropped?: unknown } }).prototype.inputDropped === "function";
console.log("host capability: keyed sends (#648) " + (keyedSends ? "present: keyed cases" : "absent (older host): older-host cases"));
if (keyedSends) {
await test("1 busy agent, two identical sends: shown at once, output keeps streaming, each becomes one message.user in order", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD start the long turn");
  await until(() => byKey(c.feed, kHold).length === 1 && streamed > 0, "the long turn to start");
  assert.deepEqual(c.queue.items, [], "the started send became its message.user");
  const k1 = c.queue.add("same text"), k2 = c.queue.add("same text");
  assert.deepEqual(c.queue.items.map(i => i.text), ["same text", "same text"], "both shown at once");
  await until(() => c.acks.length === 3, "both acks");
  assert.deepEqual(c.acks.slice(1).map(a => [a.queued, a.requestKey, a.pickup]), [[true, k1, "keyed"], [true, k2, "keyed"]]);
  assert.deepEqual(c.queue.items.map(i => [i.key, i.state]), [[k1, "waiting"], [k2, "waiting"]]);
  const agentBefore = c.feed.entries.filter(e => e.kind === "message.agent").length;
  await until(() => c.feed.entries.filter(e => e.kind === "message.agent").length > agentBefore + 1, "earlier output to keep streaming");
  assert.equal(c.queue.items.length, 2, "still pending while the earlier turn streams");
  assert.equal(byKey(c.feed, k1).length + byKey(c.feed, k2).length, 0);
  release();
  await until(() => byKey(c.feed, k2).length === 1, "both pickups");
  await until(() => c.queue.items.length === 0, "entries to settle");
  const order = users(c.feed).map(keyOf);
  assert.ok(order.indexOf(k1) < order.indexOf(k2), "FIFO");
  assert.deepEqual([byKey(c.feed, k1).length, byKey(c.feed, k2).length], [1, 1], "exactly one each");
  assert.equal(users(c.feed).filter(e => e.payload === "same text").length, 2, "identical texts stay two");
  // No notice row and no fake events: the feed holds only host events, and no queued draft row shows.
  assert.ok(c.feed.entries.every(e => !String(e.id).startsWith("pk_") && e.sessionId === S));
  const rows = JSON.stringify(streamActivity(c.feed.entries, S, "main"));
  assert.ok(!/"queued":"same text"/.test(rows) && !/Queued · position/.test(rows), "no queued notice row");
  c.close();
});

await test("2 idle agent: started ack and its pickup in either order give exactly one message.user", async () => {
  const c = chat(S);
  await c.live;
  let pickupFirst = false;
  const offOrder = onLedger(S, events => { if (!c.acks.length && events.some(e => keyOf(e))) pickupFirst = true; });
  const k = c.queue.add("idle quick one");
  await until(() => byKey(c.feed, k).length === 1 && c.queue.items.length === 0, "pickup and settle");
  assert.deepEqual([c.acks[0].accepted, c.acks[0].requestKey, c.acks[0].pickup], [true, k, "keyed"]);
  await Bun.sleep(50);
  assert.equal(byKey(c.feed, k).length, 1);
  offOrder();
  console.log("   (this run: pickup " + (pickupFirst ? "before" : "after") + " the ack; the other order is a unit test)");
  c.close();
});

await test("3 lost ack: Retry reuses the key, the host replays the original ack, one message.user", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD again");
  await until(() => byKey(c.feed, kHold).length === 1, "the long turn");
  const real = c.queue.send!;
  let lose = true;
  c.queue.send = async item => { const ack = await real(item); if (lose) { lose = false; throw new Error("Connection failed (502)"); } return ack; };
  const k = c.queue.add("ack gets lost");
  await until(() => c.queue.items[0]?.state === "failed", "the lost ack");
  c.queue.retry(k);
  await until(() => c.queue.items[0]?.state === "waiting", "the replayed ack");
  assert.deepEqual([c.acks.at(-1)!.requestKey, c.acks.at(-1)!.position, c.acks.at(-2)!.position], [k, 1, 1], "the original ack, verbatim");
  release();
  await until(() => byKey(c.feed, k).length === 1 && c.queue.items.length === 0, "one pickup");
  await Bun.sleep(80);
  assert.equal(byKey(c.feed, k).length, 1, "no second turn");
  c.close();
});

await test("4 Remove while queued: DELETE wins, the input never runs, its private drop changes nothing", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD third");
  await until(() => byKey(c.feed, kHold).length === 1, "the long turn");
  const k = c.queue.add("remove me"), keep = c.queue.add("keep me");
  await until(() => c.queue.items.every(i => i.state === "waiting"), "acks");
  await c.queue.cancel(k);
  assert.deepEqual(c.queue.items.map(i => i.key), [keep]);
  await until(() => c.feed.entries.some(e => e.kind === "message.dropped"), "the private drop");
  const drop = c.feed.entries.find(e => e.kind === "message.dropped")!;
  assert.deepEqual([(drop.payload as { requestKey: string; reason: string }).requestKey, (drop.payload as { reason: string }).reason], [k, "removed"]);
  release();
  await until(() => byKey(c.feed, keep).length === 1 && c.queue.items.length === 0, "the kept one");
  await Bun.sleep(80);
  assert.equal(byKey(c.feed, k).length, 0, "a removed input never runs");
  const again = await post({ op: "send", session: S, text: "remove me", requestKey: k }).catch(e => e);
  assert.equal((again as { code?: string }).code, "request_dropped", "its key stays dropped");
  c.close();
});

await test("5 reload: entries come back only from the host listing, in order, and settle once by key", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD fourth");
  await until(() => byKey(c.feed, kHold).length === 1, "the long turn");
  const k1 = c.queue.add("before reload one"), k2 = c.queue.add("before reload two");
  await until(() => c.queue.items.every(i => i.state === "waiting"), "acks");
  c.close();
  // A reload: a fresh page with no memory. Only the host's listing restores entries.
  setChatScope("owner||" + project.id + "|reload");
  const listed = await post({ op: "queued", session: S }) as unknown as { inputs: Listed[] };
  assert.deepEqual(listed.inputs.map(i => [i.requestKey, i.text, i.position]), [[k1, "before reload one", 1], [k2, "before reload two", 2]]);
  const fresh = new PendingQueue();
  fresh.restore(listed.inputs, "main");
  const r = chat(S, fresh);
  await r.live;
  assert.deepEqual(fresh.items.map(i => [i.key, i.state]), [[k1, "waiting"], [k2, "waiting"]]);
  release();
  await until(() => byKey(r.feed, k2).length === 1 && fresh.items.length === 0, "both settled");
  assert.deepEqual([byKey(r.feed, k1).length, byKey(r.feed, k2).length], [1, 1]);
  r.close();
});

// Whether this host's agent inbox is keyed (#986 agents.keyedInputs) is read from the host itself, before
// the case runs, so the expectation never adapts to the result. Keyed agent chats: combined-agent-pending.
const keyedAgents = !!(h.roles as unknown as { keyedInputs?: unknown }).keyedInputs;
await test(keyedAgents
  ? "6 agent chat on a #986 host: the ack declares keyed pickup; the entry settles by its key; the real message shows once"
  : "6 no capability (agent chat): an echoed ack without pickup removes the entry; the real message shows once", async () => {
  const c = chat(A);
  await c.live;
  const k = c.queue.add("to the agent");
  await until(() => c.acks.length === 1, "the ack");
  if (keyedAgents) {
    assert.deepEqual([c.acks[0].requestKey, c.acks[0].pickup], [k, "keyed"], "#986: agent-chat acks declare keyed pickup");
    await h.idle();
    await until(() => byKey(c.feed, k).length === 1 && c.queue.items.length === 0, "the real message, by key");
  } else {
    assert.equal(c.acks[0].pickup, undefined, "agent-chat acks never declare keyed pickup");
    assert.deepEqual(c.queue.items, [], "removed on ack: no key or position guessing");
    await h.idle();
    await until(() => users(c.feed).some(e => e.payload === "to the agent"), "the real message");
  }
  assert.equal(users(c.feed).filter(e => e.payload === "to the agent").length, 1);
  c.close();
});

await test("7 host restart with a queued keyed send: the replayed \"stopped\" drop offers Resend, never an automatic resend", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD before restart");
  await until(() => byKey(c.feed, kHold).length === 1, "the long turn");
  const k = c.queue.add("queued across a restart");
  await until(() => c.queue.items[0]?.state === "waiting", "the keyed ack");
  const sendsBefore = c.acks.length;
  // Shutdown: the host drops queued input and records message.dropped "stopped" for its author.
  h.stop();
  release();
  h = start();
  h.server.resumeSessions();   // what the host does at start; the harness's start() doesn't
  // The client reconnects from its cursor on its own (first retry after 1s) and gets the drop.
  await until(() => c.queue.items[0]?.state === "dropped", "the replayed drop after reconnect");
  assert.deepEqual([c.queue.items[0].key, c.queue.items[0].error], [k, "Not delivered: it was stopped before it ran."]);
  const drop = c.feed.entries.find(e => e.kind === "message.dropped" && keyOf(e) === k)!;
  assert.equal((drop.payload as { reason: string }).reason, "stopped");
  await Bun.sleep(300);
  assert.equal(c.acks.length, sendsBefore, "never resent automatically");
  assert.equal(byKey(c.feed, k).length, 0, "no message.user for the dropped key");
  c.queue.retry(k);
  assert.equal(c.acks.length, sendsBefore, "Retry is not offered for a drop and does nothing");
  // An explicit Resend goes under a NEW key, in place, and becomes one message.user.
  const fresh = c.queue.resend(k)!;
  assert.ok(fresh && fresh !== k);
  await until(() => byKey(c.feed, fresh).length === 1 && c.queue.items.length === 0, "the resent message");
  assert.deepEqual([c.acks.at(-1)!.requestKey, c.acks.at(-1)!.pickup], [fresh, "keyed"]);
  await Bun.sleep(80);
  assert.deepEqual([byKey(c.feed, fresh).length, byKey(c.feed, k).length], [1, 0]);
  c.close();
});

await test("7b the same, but the browser was offline during the shutdown: the drop is replayed from its cursor on reconnect", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD before offline restart");
  await until(() => byKey(c.feed, kHold).length === 1, "the long turn");
  const k = c.queue.add("queued while offline");
  await until(() => c.queue.items[0]?.state === "waiting", "the keyed ack");
  const cursor = c.feed.after, before = c.feed.entries.length;
  c.close();                                   // offline: nothing can arrive live
  h.stop();
  release();
  h = start();
  h.server.resumeSessions();
  assert.equal(c.queue.items[0].state, "waiting", "nothing is assumed while offline");
  const back = chat(S, c.queue, c.feed);       // same page, same feed and cursor
  await back.live;
  await until(() => c.queue.items[0]?.state === "dropped", "the drop replayed after the cursor");
  assert.ok(c.feed.entries.slice(before).some(e => e.kind === "message.dropped" && keyOf(e) === k), "delivered on catch-up from " + cursor);
  assert.equal(byKey(c.feed, k).length, 0);
  back.close();
});

await test("8 explicit /steer into a running turn: a keyed steered ack, taken at the next step, exactly one stamped message.user", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kHold = c.queue.add("HOLD a turn to steer");
  await until(() => byKey(c.feed, kHold).length === 1 && streamed > 0, "the long turn");
  const turns = prompts.length;
  const k = c.queue.add("steer: check the logs first", [], undefined, true);
  await until(() => c.acks.length === 2, "the steer ack");
  assert.deepEqual([c.acks[1].steered, c.acks[1].requestKey, c.acks[1].pickup], [true, k, "keyed"]);
  await until(() => byKey(c.feed, k).length === 1 && c.queue.items.length === 0, "the turn to take the steer");
  assert.ok(holding, "taken inside the running turn, before it ended");
  release();
  await h.idle();
  await Bun.sleep(80);
  assert.equal(byKey(c.feed, k).length, 1, "stamped once");
  assert.equal(users(c.feed).filter(e => e.payload === "steer: check the logs first").length, 1);
  assert.equal(prompts.length, turns, "it never ran as a turn of its own");
  c.close();
});

await test("9 /stop before the turn takes the steer: it drops as \"stopped\" with an explicit Resend; queued plain input survives /stop", async () => {
  const c = chat(S);
  await c.live;
  arm();
  const kQuiet = c.queue.add("QUIET a turn with no step to take a steer");
  await until(() => byKey(c.feed, kQuiet).length === 1, "the quiet turn");
  const kPlain = c.queue.add("queued, not steered");
  const kSteer = c.queue.add("a steer that never lands", [], undefined, true);
  await until(() => c.acks.length === 3 && c.queue.items.every(i => i.state === "waiting"), "both acks");
  assert.deepEqual(c.acks.slice(1).map(a => [a.requestKey, a.queued ?? false, a.steered ?? false, a.pickup]),
    [[kPlain, true, false, "keyed"], [kSteer, false, true, "keyed"]]);
  const sends = c.acks.length;
  await rpc("stop", { session: S });
  release();                                   // the fake engine ignores the abort; let its turn return
  await until(() => c.queue.items.find(i => i.key === kSteer)?.state === "dropped", "the stopped steer");
  assert.equal(c.queue.items.find(i => i.key === kSteer)!.error, "Not delivered: it was stopped before it ran.");
  const drop = c.feed.entries.find(e => e.kind === "message.dropped" && keyOf(e) === kSteer)!;
  assert.equal((drop.payload as { reason: string }).reason, "stopped");
  await until(() => byKey(c.feed, kPlain).length === 1 && !c.queue.items.some(i => i.key === kPlain), "the queued send to run after the stop");
  await h.idle();
  await Bun.sleep(80);
  assert.deepEqual([byKey(c.feed, kPlain).length, byKey(c.feed, kSteer).length], [1, 0], "the queued send ran once; the steer never");
  assert.equal(c.acks.length, sends, "never resent automatically");
  const again = await post({ op: "send", session: S, text: "a steer that never lands", requestKey: kSteer, steer: true }).catch(e => e);
  assert.equal((again as { code?: string }).code, "request_dropped", "the stopped key stays dropped");
  // Resend: a NEW key, still a steer. Nothing runs now, so the host takes it as an ordinary send.
  const fresh = c.queue.resend(kSteer)!;
  assert.ok(fresh && fresh !== kSteer);
  await until(() => byKey(c.feed, fresh).length === 1 && c.queue.items.length === 0, "the resent steer");
  assert.deepEqual([c.acks.at(-1)!.requestKey, c.acks.at(-1)!.accepted, c.acks.at(-1)!.pickup], [fresh, true, "keyed"]);
  await Bun.sleep(80);
  assert.deepEqual([byKey(c.feed, fresh).length, byKey(c.feed, kSteer).length], [1, 0]);
  c.close();
});

await test("10 /steer with nothing running: the host takes it as an ordinary send (no 409), one message.user", async () => {
  const c = chat(S);
  await c.live;
  await h.idle();
  const k = c.queue.add("steer while idle", [], undefined, true);
  await until(() => byKey(c.feed, k).length === 1 && c.queue.items.length === 0, "its own turn");
  assert.deepEqual([c.acks[0].accepted, c.acks[0].steered, c.acks[0].requestKey, c.acks[0].pickup], [true, undefined, k, "keyed"]);
  await h.idle();
  assert.equal(byKey(c.feed, k).length, 1);
  c.close();
});

await test("11 first-ack timing (rev 25), listing held: a lost first ack while busy is checking (no Retry, no Resend) until the listing lists its key; that same entry then waits and becomes exactly one message.user", async () => {
  await holding_(async () => {
    await h.idle();
    arm();
    const before = streamed;
    await post({ op: "send", session: S, text: "HOLD timing turn", requestKey: newKey() });   // another tab starts the long turn
    await until(() => streamed > before, "the long turn");
    const { gate, open } = opened(), n = ops.length;
    const c = chat(S, new PendingQueue(), undefined, gate);
    await c.live;
    const w = watch(c.queue), posts = loseFirstAck(c);
    const k = c.queue.add("timing words");
    await until(() => c.queue.items[0]?.state === "checking", "checking");
    open(); await c.listed;
    assert.deepEqual(c.queue.items.map(i => [i.key, i.state, i.error]), [[k, "waiting", undefined]], "reconciled onto the same entry, one row");
    release();
    await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.length, "its pickup");
    await h.idle(); await Bun.sleep(80);
    w.off();
    const sends = sendsSince(n);
    assert.deepEqual([byKey(c.feed, k).length, users(c.feed).filter(e => e.payload === "timing words").length], [1, 1], "exactly one message.user");
    assert.deepEqual([sends.length, sends.filter(o => o.key !== k).length, deletesSince(n), posts()], [1, 0, 0, 1], "one POST, none under a new key, no DELETE");
    assert.ok(w.seen.some(v => v.checking), "the user saw checking");
    assert.ok(w.seen.every(v => !v.retry && !v.resend), "no Retry or Resend at any point");
    console.log("   (message.user " + byKey(c.feed, k).length + ", POST " + sends.length + ", DELETE " + deletesSince(n) + ", states " + [...new Set(w.seen.map(v => v.state))].join("→") + ")");
    c.close();
  });
});

await test("12 first-ack timing (rev 25), delivered before the listing answers: an idle agent runs it at once; its message.user settles the entry, the late listing brings nothing back, nothing is resent", async () => {
  await h.idle();
  const { gate, open } = opened(), n = ops.length;
  const c = chat(S, new PendingQueue(), undefined, gate);
  await c.live;
  const w = watch(c.queue), posts = loseFirstAck(c);
  const k = c.queue.add("delivered first words");
  await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.length, "its message.user");
  open(); await c.listed;
  await h.idle(); await Bun.sleep(80);
  w.off();
  assert.deepEqual(c.queue.items, [], "no resurrection");
  const sends = sendsSince(n);
  assert.deepEqual([byKey(c.feed, k).length, users(c.feed).filter(e => e.payload === "delivered first words").length], [1, 1]);
  assert.deepEqual([sends.length, sends.filter(o => o.key !== k).length, deletesSince(n), posts()], [1, 0, 0, 1]);
  assert.ok(w.seen.every(v => !v.retry && !v.resend), "no Retry or Resend at any point");
  console.log("   (message.user 1, POST " + sends.length + ", DELETE " + deletesSince(n) + ", states " + ([...new Set(w.seen.map(v => v.state))].join("→") || "none") + ")");
  c.close();
});

await test("13 first-ack timing (rev 25), the listing answered before the send but seen late: no key listed, so \"Delivery uncertain\" with the same-key Retry; the host replays its ack; one message.user", async () => {
  await holding_(async () => {
    await h.idle();
    arm();
    const before = streamed;
    await post({ op: "send", session: S, text: "HOLD timing turn two", requestKey: newKey() });
    await until(() => streamed > before, "the long turn");
    const { gate, open } = opened(), n = ops.length;
    const c = chat(S, new PendingQueue(), undefined, gate, true);
    await c.live;
    const w = watch(c.queue), posts = loseFirstAck(c);
    const k = c.queue.add("listed too early");
    await until(() => c.queue.items[0]?.state === "checking", "checking");
    open(); await c.listed;
    assert.deepEqual(c.queue.items.map(i => [i.key, i.state, i.error]), [[k, "failed", uncertainText]]);
    c.queue.retry(k);
    await until(() => c.queue.items[0]?.state === "waiting", "the replayed ack");
    release();
    await until(() => byKey(c.feed, k).length === 1 && !c.queue.items.length, "its pickup");
    await h.idle(); await Bun.sleep(80);
    w.off();
    const sends = sendsSince(n);
    assert.deepEqual([byKey(c.feed, k).length, users(c.feed).filter(e => e.payload === "listed too early").length], [1, 1]);
    assert.deepEqual([sends.length, sends.filter(o => o.key !== k).length, deletesSince(n), posts()], [2, 0, 0, 2], "the original POST and one same-key Retry");
    assert.ok(w.seen.filter(v => v.state === "checking").every(v => !v.retry && !v.resend), "nothing offered while checking");
    assert.ok(w.seen.every(v => !v.resend), "never a new key");
    console.log("   (message.user 1, POST " + sends.length + " (same key), DELETE " + deletesSince(n) + ", states " + [...new Set(w.seen.map(v => v.state))].join("→") + ")");
    c.close();
  });
});

} else {
// An older host (b91aa5a): requestKey is ignored, so acks carry neither the key nor pickup, nothing is
// stamped, and there is no queue listing, DELETE or message.dropped. What the UI guarantees there.
const texts = (f: Feed, text: string) => users(f).filter(e => e.payload === text);
const row = (items: Pending[]) => renderToStaticMarkup(createElement(PendingList,
  { items, target: "Loxomi", retry: () => {}, resend: () => {}, remove: () => {}, cancel: () => {} }));
// The heading's count where pickup isn't keyed, as conversation.tsx computes it (and dev did): the stream's
// queue from detail (the host lists parallel streams only), else the agent's queued inbox jobs.
const heading = async (session: string, agent?: string) => {
  const branch = ((await rpc("detail", { session })) as Detail).streams.find(s => s.streamId === "main");
  const worker = agent ? ((await rpc("directory")) as { workers: { name: string; queued: number }[] }).workers.find(w => w.name === agent) : undefined;
  return branch ? branch.queued : worker?.queued ?? 0;
};
const agentText = (f: Feed) => f.entries.filter(e => e.kind === "message.agent").length;
const PNG = { mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };

await test("older host 1 plain chat, idle: no key echoed, no keyed pickup; the entry leaves on its ack and the message shows exactly once, with no note", async () => {
  const c = chat(S);
  await c.live;
  assert.deepEqual([c.queue.replays, c.queue.pickup], [false, false], "the listing's 404 told the queue nothing");
  const k = c.queue.add("idle on an older host");
  await until(() => c.acks.length === 1 && texts(c.feed, "idle on an older host").length === 1 && !c.queue.items.length, "the message");
  assert.deepEqual([c.acks[0].accepted, c.acks[0].requestKey, c.acks[0].pickup], [true, undefined, undefined]);
  assert.equal(hostNote(c.acks[0], k), undefined, "it started at once: nothing to add");
  await h.idle(); await Bun.sleep(80);
  assert.equal(texts(c.feed, "idle on an older host").length, 1, "exactly once");
  assert.deepEqual([c.queue.replays, c.queue.pickup, c.queue.items], [false, false, []]);
  c.close();
});

await test("older host 2 plain chat, busy: three sends (two identical) show at once; each queued ack gives its position (no heading count for a plain main stream, as on dev); output keeps streaming; each runs exactly once, in order; nothing left pending", async () => {
  await holding_(async () => {
  const c = chat(S);
  await c.live;
  arm();
  c.queue.add("HOLD start the long turn");
  await until(() => texts(c.feed, "HOLD start the long turn").length === 1 && streamed > 0, "the long turn to start");
  const keys = [c.queue.add("same text"), c.queue.add("same text"), c.queue.add("third")];
  assert.deepEqual(c.queue.items.map(i => i.text), ["same text", "same text", "third"], "all shown at once");
  await until(() => c.acks.length === 4, "the three acks");
  assert.deepEqual(c.acks.slice(1).map(a => [a.queued, a.position, a.requestKey, a.pickup]),
    [[true, 1, undefined, undefined], [true, 2, undefined, undefined], [true, 3, undefined, undefined]]);
  assert.deepEqual(c.queue.items, [], "each left on its ack: nothing stuck, nothing waiting for a key that never comes");
  assert.deepEqual(keys.map((k, i) => hostNote(c.acks[i + 1], k)), ["Queued · position 1", "Queued · position 2", "Queued · position 3"],
    "the composer says where each went, as before #745");
  assert.deepEqual([await heading(S), c.queue.pickup], [0, false],
    "a plain chat's main queue isn't in the host's detail, so the heading has no count, as on dev: the position note is the queued state");
  const before = agentText(c.feed);
  await until(() => agentText(c.feed) > before + 1, "earlier output to keep streaming");
  assert.deepEqual([texts(c.feed, "same text").length, texts(c.feed, "third").length], [0, 0], "none ran early");
  release();
  await until(() => texts(c.feed, "third").length === 1, "all three to run");
  await h.idle(); await Bun.sleep(80);
  const order = users(c.feed).map(e => e.payload);
  assert.deepEqual([texts(c.feed, "same text").length, texts(c.feed, "third").length], [2, 1], "identical texts stay two; none lost, none doubled");
  assert.ok(order.indexOf("HOLD start the long turn") < order.indexOf("same text") && order.lastIndexOf("same text") < order.indexOf("third"), "in order");
  assert.deepEqual(c.queue.items, []);
  c.close();
  });
});

await test("older host 3 /steer into a running turn: steer:true through /message joins it (trySteer, as the old /steer route); \"Sent to the running turn\"; taken at the next step, exactly once, never a turn of its own", async () => {
  await holding_(async () => {
  const c = chat(S);
  await c.live;
  arm();
  c.queue.add("HOLD a turn to steer");
  await until(() => texts(c.feed, "HOLD a turn to steer").length === 1 && streamed > 0, "the long turn");
  const turns = prompts.length;
  const k = c.queue.add("steer: check the logs first", [], undefined, true);
  await until(() => c.acks.length === 2, "the steer ack");
  assert.deepEqual([c.acks[1].steered, c.acks[1].requestKey, c.acks[1].pickup], [true, undefined, undefined]);
  assert.equal(hostNote(c.acks[1], k), "Sent to the running turn");
  assert.deepEqual(c.queue.items, []);
  await until(() => texts(c.feed, "steer: check the logs first").length === 1, "the turn to take the steer");
  assert.ok(holding, "taken inside the running turn, before it ended");
  release();
  await h.idle(); await Bun.sleep(80);
  assert.equal(texts(c.feed, "steer: check the logs first").length, 1, "exactly once");
  assert.equal(prompts.length, turns, "it never ran as a turn of its own");
  c.close();
  });
});

await test("older host 4 /steer with nothing running: the host takes it as an ordinary send, one message.user, no note", async () => {
  const c = chat(S);
  await c.live;
  await h.idle();
  const k = c.queue.add("steer while idle", [], undefined, true);
  await until(() => texts(c.feed, "steer while idle").length === 1 && !c.queue.items.length, "its own turn");
  assert.deepEqual([c.acks[0].accepted, c.acks[0].steered, c.acks[0].requestKey], [true, undefined, undefined]);
  assert.equal(hostNote(c.acks[0], k), undefined);
  await h.idle(); await Bun.sleep(80);
  assert.equal(texts(c.feed, "steer while idle").length, 1);
  c.close();
});

await test("older host 5 agent chat: idle text starts at once; while busy, text joins the turn and an image waits in the host's queue with its position; each shows exactly once", async () => {
  await holding_(async () => {
  const plain = script;
  script = async (name, t) => {
    if (name !== "frontend-lead" || !t.prompt.includes("HOLD")) return plain(name, t);
    while (holding) {
      t.text("agent " + ++streamed + " ");
      await t.call({ id: crypto.randomUUID(), tool: "fixture_note", input: {} });
      await Promise.race([hold, Bun.sleep(25)]);
    }
  };
  try {
    const c = chat(A);
    await c.live;
    const k0 = c.queue.add("to the agent while idle");
    await until(() => texts(c.feed, "to the agent while idle").length === 1 && !c.queue.items.length, "the idle send");
    assert.deepEqual([c.acks[0].accepted, c.acks[0].requestKey, c.acks[0].pickup], [true, undefined, undefined]);
    assert.equal(hostNote(c.acks[0], k0), undefined);
    await h.idle();
    arm();
    c.queue.add("HOLD the agent's long turn");
    await until(() => texts(c.feed, "HOLD the agent's long turn").length === 1 && streamed > 0, "the agent's long turn");
    const kt = c.queue.add("agent: also check the logs"), ki = c.queue.add("agent: with a picture", [PNG]);
    await until(() => c.acks.length === 4, "both acks");
    assert.deepEqual([c.acks[2].steered, c.acks[2].requestKey, c.acks[2].pickup], [true, undefined, undefined], "owner text joins the running turn");
    assert.deepEqual([c.acks[3].queued, c.acks[3].position, c.acks[3].requestKey, c.acks[3].pickup], [true, 1, undefined, undefined], "the image waits");
    assert.deepEqual([hostNote(c.acks[2], kt), hostNote(c.acks[3], ki)], ["Sent to the running turn", "Queued · position 1"]);
    assert.deepEqual(c.queue.items, [], "both left on their acks");
    assert.deepEqual([await heading(A, "frontend-lead"), c.queue.pickup], [1, false], "the agent's queued image shows in the heading's count, as on dev");
    const before = agentText(c.feed);
    await until(() => agentText(c.feed) > before + 1, "the agent's output to keep streaming");
    await until(() => texts(c.feed, "agent: also check the logs").length === 1, "the turn to take the text");
    assert.equal(texts(c.feed, "agent: with a picture").length, 0, "the image waits for the turn to end");
    release();
    await h.idle(); await Bun.sleep(80);
    assert.deepEqual([texts(c.feed, "to the agent while idle").length, texts(c.feed, "agent: also check the logs").length,
      texts(c.feed, "agent: with a picture").length], [1, 1, 1], "each exactly once");
    assert.deepEqual(c.queue.items, []);
    c.close();
  } finally { script = plain; }
  });
});

await test("older host 6 failures: a refusal keeps its text with Resend, which then sends once; a lost ack offers no same-key Retry (\"couldn't confirm\", Resend) and the host shows the message once", async () => {
  // A refusal from the host: the agent is paused (the profile flag `agent pause` sets).
  const c = chat(A);
  await c.live;
  await h.idle();
  const profile = (h.roles as unknown as { profiles: Map<string, { paused: boolean }> }).profiles.get("frontend-lead")!;
  profile.paused = true;
  let refused = "";
  try {
    refused = c.queue.add("while paused");
    await until(() => c.queue.items[0]?.state === "dropped", "the refusal");
  } finally { profile.paused = false; }
  assert.equal(c.queue.items[0].error, "Agent paused");
  const html = row(c.queue.items);
  assert.match(html, /while paused/); assert.match(html, /Agent paused/); assert.match(html, /Resend/); assert.match(html, /Remove/);
  assert.doesNotMatch(html, /Retry|Delivery uncertain/, "a refusal is definite");
  assert.equal(texts(c.feed, "while paused").length, 0);
  c.queue.resend(refused);
  await until(() => texts(c.feed, "while paused").length === 1 && !c.queue.items.length, "the resend");
  await h.idle(); await Bun.sleep(80);
  assert.equal(texts(c.feed, "while paused").length, 1, "the explicit Resend ran once");
  c.close();

  // A lost ack: the host took it, the answer never came back.
  const p = chat(S);
  await p.live;
  const real = p.queue.send!;
  let lose = true, posts = 0;
  p.queue.send = async item => { posts++; const ack = await real(item);
    if (lose) { lose = false; throw Object.assign(new Error("Connection failed (502)"), { status: 502 }); } return ack; };
  const k = p.queue.add("ack lost on the way back");
  await until(() => p.queue.items[0]?.state === "dropped", "the lost ack");
  assert.equal(p.queue.items[0].error, unconfirmedText);
  const lost = row(p.queue.items);
  assert.match(lost, /Couldn(&#x27;|')t confirm it was sent/); assert.match(lost, /Resend/); assert.match(lost, /Remove/);
  assert.doesNotMatch(lost, /Retry|Delivery uncertain|Connection failed/, "no same-key Retry: this host ignores keys");
  p.queue.retry(k);
  await Bun.sleep(50);
  assert.equal(posts, 1, "Retry is inert: nothing is resent");
  await until(() => texts(p.feed, "ack lost on the way back").length === 1, "the host ran it");
  p.queue.remove(k);
  assert.deepEqual(p.queue.items, [], "Remove clears the row; the message is in the chat");
  await h.idle(); await Bun.sleep(80);
  assert.deepEqual([texts(p.feed, "ack lost on the way back").length, posts], [1, 1], "exactly once, one POST");
  p.close();
});

await test("older host 7 reload: the host has no queue listing (404), so nothing is restored, and neither capability is inferred from that failure", async () => {
  const listing = await post({ op: "queued", session: S }).catch(e => e as { status?: number });
  assert.equal((listing as { status?: number }).status, 404);
  const c = chat(S);
  await c.live;
  assert.deepEqual([c.queue.items, c.queue.replays, c.queue.pickup], [[], false, false]);
  c.close();
});
await test("older host 8 first-ack timing (rev 25): a lost first ack is checking until the listing's 404; then the check-chat warning with Resend and no Retry; 1 POST and the host shows the message once", async () => {
  await h.idle();
  const { gate, open } = opened(), n = ops.length;
  const c = chat(S, new PendingQueue(), undefined, gate);
  await c.live;
  const w = watch(c.queue), posts = loseFirstAck(c);
  const k = c.queue.add("older timing words");
  await until(() => c.queue.items[0]?.state === "checking", "checking");
  const checking = row(c.queue.items);
  assert.match(checking, /Checking whether it was sent…/); assert.doesNotMatch(checking, /Retry|Resend|Remove/);
  open(); await c.listed;
  assert.deepEqual(c.queue.items.map(i => [i.key, i.state, i.error]), [[k, "dropped", unconfirmedText]]);
  const html = row(c.queue.items);
  assert.match(html, /Resend/); assert.doesNotMatch(html, /Retry|Delivery uncertain|Checking/);
  c.queue.retry(k);
  await until(() => texts(c.feed, "older timing words").length === 1, "the host ran it");
  await h.idle(); await Bun.sleep(80);
  w.off();
  assert.deepEqual([texts(c.feed, "older timing words").length, sendsSince(n).length, deletesSince(n), posts(), c.queue.replays],
    [1, 1, 0, 1, false], "once, one POST, no DELETE, nothing inferred");
  assert.ok(w.seen.filter(v => v.state === "checking").every(v => !v.retry && !v.resend));
  console.log("   (message.user 1, POST " + sendsSince(n).length + ", DELETE " + deletesSince(n) + ", states " + [...new Set(w.seen.map(v => v.state))].join("→") + ")");
  c.queue.remove(k);
  c.close();
});
}

h.stop();
rmSync(home, { recursive: true, force: true });
if (failures) { console.log(failures + " FAILED"); process.exit(1); }
console.log("OK");
