// Transcript end to end (#1675): a real HarnessServer and AgentLoop, imported read-only from a host tree,
// run a turn with tool use and an approval. The approval is listed and resolved through this app's real
// bridge, and the chat's events arrive through the bridge's `events` op into connectLedger, as in the browser.
// The transcript built from that real feed has messages only, live and after a reload. The
// pending approval shows in Decisions (its source is the bridge's detail op) while pending, and is gone after.
//   bun tests/transcript-combined.test.ts [--backend=<host tree; default this repo>]
// A disposable test host: FakeProvider, synthetic tools and a synthetic decision. No provider, no live
// Factory, no real approval, no secrets.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Timeline from "../app/timeline";
import Conversation from "../app/conversation";
import { UIProvider } from "../app/ui";
import { bridge } from "../lib/bridge";
import type { Socket } from "../lib/events";
import { connectLedger } from "../lib/client";
import { feedFor, type Feed } from "../lib/chat-memory";
import { streamActivity } from "../lib/activity";
import { projects } from "../lib/projects";
import type { Detail, Entry, Session } from "../lib/protocol";
import { headOf, requireBackend } from "./combined-backend";

const arg = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const TREE = requireBackend("packages/server/src/server.ts");
const commit = headOf(TREE);
const release = readFileSync(join(TREE, "packages/core/src/types.ts"), "utf8").includes('"message.dropped"');
console.log("HOST " + commit + " · " + (release ? "release generation (message.dropped, keyed sends)" : "older generation (no message.dropped)"));

const core = await import(join(TREE, "packages/core/src/index.ts"));
const { HarnessServer } = await import(join(TREE, "packages/server/src/server.ts"));
const { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager } = core;

let passes = 0, failures = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 40).join("\n   ")); }
}
const owner = { kind:"user", id:"owner" } as const;
const note = { spec:{ name:"fixture_note", description:"Synthetic no-op.", inputSchema:{ type:"object", properties:{} } },
  grounded:false, intentExempt:true, capability:() => null, run:async () => "noted" };
const deploy = { spec:{ name:"fixture_deploy", description:"Synthetic action that needs approval.",
  inputSchema:{ type:"object", properties:{ target:{ type:"string" } } } },
  grounded:false, intentExempt:true, capability:() => null, run:async () => "deployed" };

const ledger = new Ledger(":memory:");
const server = new HarnessServer({
  owner, ledger, broker:new CapabilityBroker(), factoryId:"transcript-fixture", port:0, hostname:"127.0.0.1",
  makeLoop:(sessionId: string, l: unknown, b: unknown, awaitApproval: unknown) => new AgentLoop({
    sessionId, ledger:l, broker:b, owner, agent:{ kind:"agent", id:"main" },
    // One turn: a harmless call, then the gated call (approval), then the reply.
    provider:new FakeProvider([
      FakeProvider.toolCall("c1", "fixture_note", { intent:"Note the plan" }),
      FakeProvider.toolCall("c2", "fixture_deploy", { target:"staging", intent:"Deploy staging" }),
      FakeProvider.text("Staging is deployed."),
    ]),
    workspaces:new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
    onApprovalNeeded:awaitApproval, policy:{ fixture_deploy:{ "*":"ask" } }, tools:[note, deploy],
  }),
});
const { url } = server.start();
ledger.subscribe((evt: unknown) => server.broadcast(evt));
const sid = ledger.createSession();
server.adopt(sid);

const [project] = projects(JSON.stringify({ Transcript:"/fixtures/transcript" }));
const lookup = async () => ({ base:url as string, token:server.ownerToken as string });
const connect = (u: string, authorization: string): Socket => {
  // The same adapter as app/api/factory/route.ts.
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
// The browser's feed for this chat, filled by connectLedger through the bridge's events op.
function open(feed: Feed) {
  let live!: () => void;
  const isLive = new Promise<void>(r => (live = r));
  const close = connectLedger({ project:project!.id, session:sid, feed, flushDelay:5,
    fetcher:(p, signal) => request("events", { session:p.session, after:p.after }, signal),
    status:s => { if (s === "Live") live(); } });
  return { live:isLive, close };
}
async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 2000; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error("timed out waiting for " + what);
}

const kinds = (rows: Entry[]) => rows.map(r => r.kind + ":" + String(r.payload));
const timeline = (entries: Entry[]) => renderToStaticMarkup(createElement(UIProvider, null,
  createElement(Timeline, { activity:streamActivity(entries, sid, "main"), running:false, act:async () => undefined,
    live:true, target:"Loxomi", reason:"" })));
const session: Session = { sessionId:sid, running:false, role:"owner", events:0, members:1, streams:0 };
const conversation = () => renderToStaticMarkup(createElement(UIProvider, null, createElement(Conversation, {
  header:(controls, status) => createElement("header", null, controls, status), project:project!.id, session,
  offline:false, refresh:() => {} })));
// The transcript alone: from the timeline's paper to its Latest button, without the Decisions section.
const transcriptOf = (html: string) => {
  const start = html.indexOf('<div class="paper">');
  const end = html.slice(start).search(/<button[^>]*\blatest\b/);
  return html.slice(start, start + end).replace(/<section class="decisions"[\s\S]*?<\/section>/, "");
};
function clean(html: string, label: string) {
  assert.doesNotMatch(html, /fixture_note|fixture_deploy|Note the plan|Deploy staging"|approval|question|thinking|tool\./i, label + ": no trace row");
  assert.doesNotMatch(html, /\saria-expanded=|lucide-chevron|mantine-Accordion|\d+ tool calls?|Thinking…|Working…|role="status"/, label + ": no disclosure or status");
  for (const [, attrs, body] of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g))
    assert.ok(/aria-label="Copy text"/.test(attrs!) || /> Latest(<|$)/.test(body!), label + ": only Copy or Latest, got " + attrs);
}

// The chat's own feed key, so Conversation (useLedger) reads the same entries the live connection writes.
const feed = feedFor(project!.id + "\u0000" + sid);
const browser = open(feed);
await browser.live;
const turn = server.submit(sid, owner, "Deploy the staging build");
let approval: { id: string } | undefined;

try {
  await test("a real turn with tool use pauses on an approval: Decisions lists it, the transcript has only the message", async () => {
    await until(async () => ((await rpc("detail", { session:sid })) as Detail).approvals.length === 1, "the pending approval");
    const detail = await rpc("detail", { session:sid }) as Detail;
    approval = detail.approvals[0]!;
    assert.equal((approval as { tool?: string }).tool, "fixture_deploy");
    await until(() => feed.entries.some(e => e.kind === "approval.requested"), "approval.requested in the feed");
    const seen = new Set(feed.entries.map(e => e.kind));
    for (const k of ["message.user", "tool.call", "tool.result", "approval.requested"]) assert.ok(seen.has(k), "the real feed has " + k);
    assert.deepEqual(kinds(streamActivity(feed.entries, sid, "main").rows), ["message.user:Deploy the staging build"]);
    feed.details.set("main", detail);
    const html = conversation();
    assert.match(html, /<section class="decisions" id="pendingDecisions"/, "Decisions shows the pending approval");
    assert.match(html, /fixture_deploy/);
    assert.match(html, />Approve once</);
    clean(transcriptOf(html), "pending");
    assert.match(transcriptOf(html), /Deploy the staging build/);
  });

  await test("resolved through the real bridge: Decisions is empty, the transcript is the two messages", async () => {
    assert.ok(approval, "the approval from the first case");
    await rpc("resolve", { session:sid, id:approval!.id, resolution:"approved" });
    await turn.done;
    await until(() => feed.entries.some(e => e.kind === "message.agent" && e.payload === "Staging is deployed."), "the reply in the feed");
    await until(() => feed.entries.some(e => e.kind === "turn.completed"), "turn.completed in the feed");
    const seen = new Set(feed.entries.map(e => e.kind));
    for (const k of ["approval.resolved", "turn.completed"]) assert.ok(seen.has(k), "the real feed has " + k);
    const detail = await rpc("detail", { session:sid }) as Detail;
    assert.deepEqual(detail.approvals, [], "the host no longer lists it");
    const expected = ["message.user:Deploy the staging build", "message.agent:Staging is deployed."];
    assert.deepEqual(kinds(streamActivity(feed.entries, sid, "main").rows), expected);
    feed.details.set("main", detail);
    const html = conversation();
    assert.doesNotMatch(html, /pendingDecisions|Approve once/, "Decisions is gone");
    clean(transcriptOf(html), "resolved");
    const t = transcriptOf(html);
    assert.ok(t.indexOf("Deploy the staging build") >= 0 && t.indexOf("Deploy the staging build") < t.indexOf("Staging is deployed."), "messages intact, in order");
    clean(timeline(feed.entries), "timeline");
    assert.doesNotMatch(html, /Activity view|>Compact<|>All events</, "no Activity view menu (#139)");
  });

  await test("a reload replays the same real events into a fresh feed: the same transcript", async () => {
    const fresh: Feed = { key:"reload", entries:[], after:"", seen:new Set(), details:new Map(), listeners:new Set() };
    const again = open(fresh);
    await again.live;
    await until(() => fresh.entries.some(e => e.kind === "turn.completed"), "the replay");
    again.close();
    assert.deepEqual(fresh.entries.map(e => e.id), feed.entries.map(e => e.id), "the replay delivers the same events");
    assert.deepEqual(streamActivity(fresh.entries, sid, "main").rows.map(r => r.id),
      streamActivity(feed.entries, sid, "main").rows.map(r => r.id));
    assert.ok(timeline(fresh.entries) === timeline(feed.entries), "the reloaded transcript equals the live one");
  });
} finally {
  browser.close();
  server.stop();
  ledger.close();
}
console.log(`${passes} passed, ${failures} failed · host ${commit}`);
if (failures) process.exit(1);
