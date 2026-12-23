// The running turn's line on the REAL event path (#1851; frontend-lead #1903 r5): a real HarnessServer and
// AgentLoop, imported read-only from a host tree, run a turn whose tools pause on test gates. Its events
// reach this app through the bridge's `events` op into connectLedger (admit() included), exactly as in the
// browser, and the line is rendered from that feed, with `running` from the bridge's directory op.
// - A call with `_intent` shows as "<Name> · <intent>", a call without one as its name; no input or output.
// - An open approval shows nothing; the completion clears the line; a reload of the finished turn has none.
// - A Queue-wake (internal) turn's own events never reach the store; only its approval does, as a decision
//   for Decisions. None of its input, intent or output shows on the line (the documented limitation: such
//   turns show only "Thinking…", from running, until the internal-turn indicator lands as its own commit).
//   bun tests/turn-activity-combined.test.ts [--backend=<host tree; default this repo>]
// A disposable test host: FakeProvider, synthetic tools and a synthetic decision. No provider, no live
// Factory, no real approval, no secrets; SENTINEL marks text that must never reach the UI.
import assert from "node:assert/strict";
import { join } from "node:path";
import WebSocket from "ws";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Timeline from "../app/timeline";
import { UIProvider } from "../app/ui";
import { bridge } from "../lib/bridge";
import type { Socket } from "../lib/events";
import { connectLedger } from "../lib/client";
import type { Feed } from "../lib/chat-memory";
import { streamActivity } from "../lib/activity";
import { projects } from "../lib/projects";
import type { Detail, Directory, Entry } from "../lib/protocol";
import { headOf, requireBackend } from "./combined-backend";

const arg = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const TREE = requireBackend("packages/server/src/server.ts");
const commit = headOf(TREE);
console.log("HOST " + commit);

const core = await import(join(TREE, "packages/core/src/index.ts"));
const { HarnessServer } = await import(join(TREE, "packages/server/src/server.ts"));
const { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager } = core;

let passes = 0, failures = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 40).join("\n   ")); }
}
const gate = () => { let open!: () => void; const wait = new Promise<void>(r => (open = r)); return { wait, open }; };
const readGate = gate(), noteGate = gate();
const owner = { kind:"user", id:"owner" } as const;
const tool = (name: string, run: () => Promise<string>) => ({ spec:{ name, description:"Synthetic.",
  inputSchema:{ type:"object", properties:{ path:{ type:"string" }, target:{ type:"string" } } } },
  grounded:false, intentExempt:true, capability:() => null, run });
const tools = [
  tool("fixture_read", async () => { await readGate.wait; return "SENTINEL_OUTPUT config ok"; }),
  tool("fixture_note", async () => { await noteGate.wait; return "SENTINEL_OUTPUT noted"; }),
  tool("fixture_deploy", async () => "SENTINEL_OUTPUT deployed"),
];

const ledger = new Ledger(":memory:");
const server = new HarnessServer({
  owner, ledger, broker:new CapabilityBroker(), factoryId:"line-fixture", port:0, hostname:"127.0.0.1",
  makeLoop:(sessionId: string, l: unknown, b: unknown, awaitApproval: unknown) => new AgentLoop({
    sessionId, ledger:l, broker:b, owner, agent:{ kind:"agent", id:"main" },
    provider:new FakeProvider([
      // The person's turn: a call with a stated intent, one without, then a gated call (approval), then the reply.
      FakeProvider.toolCall("c1", "fixture_read", { path:"SENTINEL_INPUT/etc/app.json", _intent:"Checking configuration" }),
      FakeProvider.toolCall("c2", "fixture_note", { path:"SENTINEL_INPUT/notes" }),
      FakeProvider.toolCall("c3", "fixture_deploy", { target:"SENTINEL_INPUT staging", _intent:"Deploying staging" }),
      FakeProvider.text("Staging is deployed."),
      // A Queue wake's (internal) turn.
      FakeProvider.toolCall("c4", "fixture_deploy", { target:"SENTINEL_INPUT wake", _intent:"SENTINEL_INTENT wake work" }),
      FakeProvider.text("SENTINEL_REPLY wake done"),
    ]),
    workspaces:new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
    onApprovalNeeded:awaitApproval, policy:{ fixture_deploy:{ "*":"ask" } }, tools,
  }),
});
const { url } = server.start();
ledger.subscribe((evt: unknown) => server.broadcast(evt));
const sid = ledger.createSession();
server.adopt(sid);

const [project] = projects(JSON.stringify({ Line:"/fixtures/line" }));
const lookup = async () => ({ base:url as string, token:server.ownerToken as string });
const connect = (u: string, authorization: string): Socket => {
  const socket = new WebSocket(u, { headers:{ authorization }, followRedirects:false, handshakeTimeout:8000, perMessageDeflate:false });
  const adapter: Socket = { onmessage:null, onerror:null, onclose:null, close:() => socket.close() };
  socket.on("message", data => adapter.onmessage?.({ data }));
  socket.on("error", () => adapter.onerror?.());
  socket.on("close", () => adapter.onclose?.());
  return adapter;
};
const request = (op: string, extra: Record<string, unknown>, signal?: AbortSignal) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method:"POST", signal, body:JSON.stringify({ op, project:project!.id, ...extra }),
  headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json" },
}), connect, lookup, () => [project!]);
async function rpc(op: string, extra: Record<string, unknown> = {}) {
  const res = await request(op, extra);
  const text = await res.text();
  assert.ok(res.status < 300, op + " " + res.status + " " + text);
  return text ? JSON.parse(text) : null;
}
function open(feed: Feed) {
  let live!: () => void;
  const isLive = new Promise<void>(r => (live = r));
  const close = connectLedger({ project:project!.id, session:sid, feed, flushDelay:5,
    fetcher:(p, signal) => request("events", { session:p.session, after:p.after }, signal),
    status:s => { if (s === "Live") live(); } });
  return { live:isLive, close };
}
const newFeed = (key: string): Feed => ({ key, entries:[], after:"", seen:new Set(), details:new Map(), listeners:new Set() });
async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 2000; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error("timed out waiting for " + what);
}
// `running` from the host's /sessions, the route the bridge's directory op reads sessions from (page.tsx
// polls it). The op also reads /agents, which a bare test host doesn't serve, so the route is read directly.
async function running() {
  const res = await fetch(url + "/sessions", { headers:{ authorization:"Bearer " + server.ownerToken } });
  assert.equal(res.status, 200, "GET /sessions");
  const { sessions } = await res.json() as Pick<Directory, "sessions">;
  const session = sessions.find(s => s.sessionId === sid);
  assert.ok(session, "the session is listed");
  return session!.running;
}
const render = (entries: Entry[], isRunning: boolean) => renderToStaticMarkup(createElement(UIProvider, null,
  createElement(Timeline, { activity:streamActivity(entries, sid, "main"), running:isRunning, act:async () => undefined,
    live:true, target:"Loxomi", reason:"" })));
const LINE = /<p class="turnActivity[^"]*" role="status" aria-live="polite" aria-atomic="true"><span class="turnActivityText[^"]*" aria-hidden="true" title="[^"]*">([^<]*)<\/span>/g;
const lines = (html: string) => [...html.matchAll(LINE)].map(m => m[1]!.replace(/&#x27;/g, "'").replace(/&amp;/g, "&"));
const call = (feed: Feed, id: string) => feed.entries.find(e => e.kind === "tool.call" && (e.payload as { callId?: string }).callId === id);

const feed = newFeed("line");
const browser = open(feed);
await browser.live;
const turn = server.submit(sid, owner, "Check the config and deploy");

try {
  await test("a call with _intent: the admitted event keeps its name and intent, and the line is \"Fixture read · Checking configuration\"", async () => {
    await until(() => !!call(feed, "c1"), "tool.call c1 through the bridge");
    const event = call(feed, "c1")!;
    const payload = event.payload as { tool?: string; intent?: string; input?: unknown };
    assert.equal(payload.tool, "fixture_read", "the stream keeps the tool name");
    assert.equal(payload.intent, "Checking configuration", "the stream keeps the intent (host: _intent → intent)");
    assert.equal(JSON.stringify(payload.input).includes("_intent"), false, "the host strips _intent from the input");
    assert.equal(await running(), true, "the directory says running");
    const html = render(feed.entries, true);
    assert.deepEqual(lines(html), ["Fixture read · Checking configuration"]);
    assert.doesNotMatch(html, /SENTINEL/, "no input reaches the DOM");
  });

  await test("the next call has no intent: its readable name alone, replacing the first", async () => {
    readGate.open();
    await until(() => !!call(feed, "c2"), "tool.call c2");
    const html = render(feed.entries, await running());
    assert.deepEqual(lines(html), ["Fixture note"]);
    assert.doesNotMatch(html, /SENTINEL/, "no output of the first call either");
  });

  await test("an open approval: the line shows nothing and Decisions (the bridge's detail op) holds it", async () => {
    noteGate.open();
    await until(() => feed.entries.some(e => e.kind === "approval.requested"), "approval.requested");
    await until(async () => ((await rpc("detail", { session:sid })) as Detail).approvals.length === 1, "the pending approval");
    assert.equal(await running(), true);
    assert.equal(streamActivity(feed.entries, sid, "main").turn.waiting, true);
    assert.deepEqual(lines(render(feed.entries, true)), [], "no Thinking…, no tool line");
  });

  await test("resolved, replied and completed: the line goes on turn.completed, even before the directory catches up", async () => {
    const detail = await rpc("detail", { session:sid }) as Detail;
    await rpc("resolve", { session:sid, id:detail.approvals[0]!.id, resolution:"approved" });
    await until(() => feed.entries.some(e => e.kind === "message.agent" && e.payload === "Staging is deployed."), "the reply");
    await until(() => feed.entries.some(e => e.kind === "turn.completed"), "turn.completed");
    await turn.done;
    assert.deepEqual(lines(render(feed.entries, true)), [], "a stale running flag doesn't bring it back");
    assert.equal(await running(), false, "the directory now says idle");
    const html = render(feed.entries, false);
    assert.deepEqual(lines(html), []);
    assert.match(html, /Staging is deployed\./, "the reply is intact");
    assert.doesNotMatch(html, /SENTINEL/);
  });

  await test("a reload replays the finished turn into a fresh feed: no line, the same transcript", async () => {
    const fresh = newFeed("line-reload");
    const again = open(fresh);
    await again.live;
    await until(() => fresh.entries.some(e => e.kind === "turn.completed"), "the replay");
    again.close();
    assert.deepEqual(fresh.entries.map(e => e.id), feed.entries.map(e => e.id));
    assert.deepEqual(lines(render(fresh.entries, false)), []);
    assert.ok(render(fresh.entries, false) === render(feed.entries, false), "reload equals live-then-finished");
  });

  await test("a Queue-wake (internal) turn's events never reach the store, only its decision; nothing of it shows on the line", async () => {
    const before = feed.entries.length;
    const wake = server.submit(sid, owner, "SENTINEL_INPUT queue wake", "main", [], { internal:true });
    await until(async () => ((await rpc("detail", { session:sid })) as Detail).approvals.length === 1, "the wake turn's approval");
    // Its approval is a decision a person makes, so it is the one visible kind (protocol visibleKinds).
    await until(() => feed.entries.some(e => e.kind === "approval.requested" && e.id > feed.entries[before - 1]!.id), "the wake approval in the feed");
    assert.equal(await running(), true, "the directory says running: the only signal this chat has");
    const detail = await rpc("detail", { session:sid }) as Detail;
    await rpc("resolve", { session:sid, id:detail.approvals[0]!.id, resolution:"approved" });
    await wake.done;
    await Bun.sleep(60);
    const added = feed.entries.slice(before);
    assert.deepEqual([...new Set(added.map(e => e.kind))].sort(), ["approval.requested", "approval.resolved"],
      "only the decision events were admitted; the wake turn's message, calls, results, reply and completion were not");
    // The approval carries the call's intent and input on purpose: the owner sees what they approve
    // (loop.ts approval.requested). It is Decisions' data; the line only learns that a decision is open.
    assert.ok(added.find(e => e.kind === "approval.requested")!.payload, "the decision keeps its payload for Decisions");
    const wakeText = /queue wake|SENTINEL_INTENT|SENTINEL_REPLY|SENTINEL_INPUT wake/;
    const outsideDecisions = feed.entries.filter(e => !e.kind.startsWith("approval."));
    assert.doesNotMatch(JSON.stringify(outsideDecisions), wakeText, "no wake input, intent or reply outside the decision");
    const html = render(feed.entries, true);
    assert.doesNotMatch(html, /SENTINEL/, "nothing of the wake turn in the DOM, the decision's intent included");
    // With the wake's events hidden, the turn state is "Thinking…" with no calls: the limitation, stated.
    const state = streamActivity(feed.entries, sid, "main").turn;
    assert.deepEqual([state.label, state.calls.length, state.waiting], ["Thinking…", 0, false]);
  });
} finally {
  browser.close();
  server.stop();
  ledger.close();
}
console.log(`${passes} passed, ${failures} failed · host ${commit}`);
if (failures) process.exit(1);
