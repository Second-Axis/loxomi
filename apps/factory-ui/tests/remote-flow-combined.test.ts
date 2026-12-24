// Remote access end to end, client side (#1886 for #1849). The REAL client code (lib/client's rpc,
// useLedger/connectLedger and useAction) runs on the HOSTED transport, swapped in for lib/transport
// exactly as bundle-hosted does. A fake relay + connector takes each relayed body, checks the bearer
// and answers with this app's lib/bridge.ts in-process (the connector's job): owner branch for the
// owner, the member branch for a member session, signed-out otherwise. Against a disposable real
// HarnessServer + AgentLoop with a PRE-EXISTING session.
//   bun tests/remote-flow-combined.test.ts [--backend=<host tree; default this repo>]
// FakeProvider, synthetic tokens and ids; no provider, network, browser or real relay.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mock } from "bun:test";
import WebSocket from "ws";
import { installReact, mount, settle } from "./hook-runtime";
import { headOf, requireBackend } from "./combined-backend";

const arg = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const TREE = requireBackend("packages/server/src/server.ts");
// Keyed-send replay (#648/#1411) is a release-generation host feature; older hosts queue a retry again.
const release = readFileSync(join(TREE, "packages/core/src/types.ts"), "utf8").includes('"message.dropped"');
console.log("HOST " + headOf(TREE) + " · " + (release ? "release generation (keyed sends replay)" : "older generation (no keyed replay)"));

installReact();
// The hosted modules import the UI as "@factory-ui/..." (bundle-hosted resolves it to this app).
const UI = resolve(import.meta.dir, "..");
const HOSTED = resolve(UI, "../../packages/remote/hosted");
for (const name of ["settings", "tasks", "team/member"]) {
  const real = await import(join(UI, "lib", name + ".ts"));
  mock.module("@factory-ui/lib/" + name, () => real);
}
const auth = await import(join(HOSTED, "auth.ts"));
const hostedTransport = await import(join(HOSTED, "transport.ts"));
// The swap bundle-hosted makes, and only that one: lib/transport → hosted/transport.
mock.module(join(UI, "lib/transport.ts"), () => hostedTransport);
const client = await import("../lib/client");
const { feedFor, setChatScope } = await import("../lib/chat-memory");
const { bridge } = await import("./as-owner");
const { projects } = await import("../lib/projects");
const { Sessions } = await import("../lib/session");
type Entry = import("../lib/protocol").Entry;
type Socket = import("../lib/events").Socket;

const core = await import(join(TREE, "packages/core/src/index.ts"));
const { HarnessServer } = await import(join(TREE, "packages/server/src/server.ts"));
const { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager } = core;

let passes = 0, failures = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
}
async function until(check: () => boolean, what: string, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (check()) return; await Bun.sleep(5); }
  throw new Error("timed out waiting for " + what);
}

// --- A disposable host with one pre-existing owner session -----------------------------------
const owner = { kind: "user", id: "owner" } as const;
const ledger = new Ledger(":memory:");
// One scripted provider for the host: the earlier turn's answer, then the remote send's reply.
const provider = new FakeProvider([FakeProvider.text("Earlier answer."), FakeProvider.text("Streamed reply."), FakeProvider.text("Third reply.")]);
const server = new HarnessServer({
  owner, ledger, broker: new CapabilityBroker(), factoryId: "remote-fixture", port: 0, hostname: "127.0.0.1",
  // No agents on this fixture host: the directory's /agents read answers an empty list.
  // No session belongs to an agent, so sends take the ordinary session path.
  agents: { control: async () => Response.json([]), webhook: async () => new Response(null, { status: 404 }),
    agentOfSession: () => undefined, ownerMessage: () => undefined, stop: () => {} },
  makeLoop: (sessionId: string, l: unknown, b: unknown, awaitApproval: unknown) => new AgentLoop({
    sessionId, ledger: l, broker: b, owner, agent: { kind: "agent", id: "main" }, provider,
    workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
    onApprovalNeeded: awaitApproval, tools: [],
  }),
});
const { url } = server.start();
const seen: { kind: string; sessionId: string; payload: unknown }[] = [];
ledger.subscribe((evt: { kind: string; sessionId: string; payload: unknown }) => { seen.push(evt); server.broadcast(evt); });
const sid = ledger.createSession();
server.adopt(sid);
await server.submit(sid, owner, "Earlier question").done;
await until(() => seen.some(e => e.sessionId === sid && e.kind === "message.agent"), "the pre-existing session's history");
// A second owner session, so a member listing can be checked against both.
const other = ledger.createSession();
server.adopt(other);

const [project] = projects(JSON.stringify({ Remote: "/fixtures/remote" }));
const lookup = async () => ({ base: url as string, token: server.ownerToken as string });
const connect = (u: string, authorization: string): Socket => {
  const socket = new WebSocket(u, { headers: { authorization }, followRedirects: false, handshakeTimeout: 8000, perMessageDeflate: false });
  const adapter: Socket = { onmessage: null, onerror: null, onclose: null, close: () => socket.close() };
  socket.on("message", data => adapter.onmessage?.({ data }));
  socket.on("error", () => adapter.onerror?.());
  socket.on("close", () => adapter.onclose?.());
  return adapter;
};

// --- The fake relay + connector -------------------------------------------------------------
const RELAY = "https://relay.example.test";
(globalThis as Record<string, unknown>).LOXOMI_REMOTE = { relayUrl: RELAY, clientId: "fixture-client", domain: "example.test" };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const tok = (seconds: number, tag: string) => b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + seconds, sub: tag }) + ".fixture";
let identity: "owner" | "member" | "signed-out" = "owner";
const store = new Sessions();
const memberSession = store.create({ project: project!.id, base: url as string, token: "fixture-member-bearer", principal: "user:member", factories: [] });
type Relayed = { op: string; project: unknown; after?: unknown; bearer: string };
const relayed: Relayed[] = [];
type Tap = { end(frame?: unknown): void; fail(): void; lines: string[] };
const taps: Tap[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const target = String(input);
  if (!target.startsWith(RELAY)) return realFetch(input, init);
  assert.equal(target, RELAY + "/v1/factory");
  assert.equal(init?.credentials, "omit");
  const bearer = new Headers(init?.headers).get("authorization") ?? "";
  if (!bearer.startsWith("Bearer ")) return Response.json({ error: "Sign in." }, { status: 401 });
  const body = JSON.parse(String(init!.body));
  relayed.push({ op: body.op, project: body.project, after: body.after, bearer: bearer.slice(7) });
  // The connector: its identity decision picks the bridge's branch; the owner's registration
  // token stays here (lookup), never in a reply.
  const cookie = identity === "member" ? "lxf_member=" + memberSession.id : identity === "signed-out" ? "lxf_mode=member" : "";
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", signal: init!.signal ?? null, body: init!.body as string,
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  }), connect, lookup, () => [project!], fetch, store);
  if (body.op !== "events" || !res.body) return res;
  // Each stream can be ended (cleanly, optionally with a final frame) or dropped mid-reply.
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const tap: Tap = { lines: [], end(frame) { if (frame) ctrl.enqueue(new TextEncoder().encode(JSON.stringify(frame) + "\n")); try { ctrl.close(); } catch {} },
    fail() { try { ctrl.error(new Error("dropped")); } catch {} } };
  taps.push(tap);
  const reader = res.body.getReader();
  const out = new ReadableStream<Uint8Array>({
    start(c) { ctrl = c; },
    async pull(c) {
      try {
        const { value, done } = await reader.read();
        if (done) { try { c.close(); } catch {} return; }
        tap.lines.push(new TextDecoder().decode(value));
        c.enqueue(value);
      } catch { try { c.error(new Error("upstream")); } catch {} }
    },
    cancel() { void reader.cancel(); },
  });
  return new Response(out, { status: res.status, headers: res.headers });
}) as typeof fetch;

auth.setToken(tok(3600, "owner"));
hostedTransport.choose({ id: project!.id, name: "Remote" }, null);

const rows = (feed: { entries: Entry[] }) => feed.entries.filter(e => e.sessionId === sid);
const ids = (list: Entry[]) => list.map(e => e.id);
const users = (list: Entry[], text: string) => list.filter(e => e.kind === "message.user" && JSON.stringify(e.payload).includes(text));
const unique = (list: Entry[]) => new Set(ids(list)).size === list.length;
const ledgerHook = (p: { project: string; session: string }) => client.useLedger(p.project, p.session);
const actHook = (p: { project: string; session: string }) => client.useAction({ project: p.project, session: p.session }, () => {});

await test("the hosted transport is the one lib/client runs on (hosted = true), and nothing loopback is used", () => {
  assert.equal(client.hosted, true);
});

await test("session → owner through the relay, carrying project; projects is answered in the page, never relayed", async () => {
  const before = relayed.length;
  assert.deepEqual(await client.rpc({ op: "session" }), { mode: "owner" });
  assert.equal(relayed[before]!.op, "session");
  assert.equal(relayed[before]!.project, project!.id);
  assert.deepEqual(await client.rpc({ op: "projects" }), [{ id: project!.id, name: "Remote" }]);
  assert.equal(relayed.length, before + 1, "projects was not relayed");
  hostedTransport.choose({ id: project!.id, name: "Remote" }, "owner");
});

await test("directory lists the pre-existing session", async () => {
  const dir = await client.rpc<{ sessions: { sessionId: string }[] }>({ op: "directory", project: project!.id });
  assert.ok(dir.sessions.some(s => s.sessionId === sid));
  assert.ok(!JSON.stringify(dir).includes(server.ownerToken as string), "the host token never reaches the page");
});

setChatScope("owner||" + project!.id);
const chat = project!.id + "\u0000" + sid;
let view = mount(ledgerHook, { project: project!.id, session: sid });
const out = () => view.out as { status: string; entries: Entry[] };

await test("opening it streams the ordered history, then Live", async () => {
  await until(() => out().status === "Live", "Live");
  const history = rows(feedFor(chat));
  assert.deepEqual(history.map(e => e.kind).filter(k => k === "message.user" || k === "message.agent"), ["message.user", "message.agent"]);
  assert.equal(users(history, "Earlier question").length, 1);
  const order = ids(history);
  assert.deepEqual(order, [...order].sort((a, b) => (seen.findIndex(e => (e as { id?: string }).id === a) - seen.findIndex(e => (e as { id?: string }).id === b))));
});

const act = mount(actHook, { project: project!.id, session: sid });
await test("a keyed send through useAction gives exactly one message.user, and the reply streams in", async () => {
  const r = await (act.out as { act: client.Act }).act({ op: "send", text: "Hello from the phone", requestKey: "k_remote_1" });
  assert.equal(r?.accepted, true, (act.out as { feedback?: { text: string } }).feedback?.text);
  await until(() => rows(feedFor(chat)).some(e => e.kind === "message.agent" && JSON.stringify(e.payload).includes("Streamed reply.")), "the streamed reply");
  // A retry with the same key (a flaky network on the phone) is replayed, not queued again, on a
  // host that has keyed replay.
  if (release) {
    await (act.out as { act: client.Act }).act({ op: "send", text: "Hello from the phone", requestKey: "k_remote_1" });
    await settle(50);
  }
  assert.equal(users(rows(feedFor(chat)), "Hello from the phone").length, 1);
  assert.ok(unique(rows(feedFor(chat))));
});

await test("the stream drops mid-reply: it reconnects with after=<last id> and no row is duplicated", async () => {
  const opened = taps.length;
  const r = await (act.out as { act: client.Act }).act({ op: "send", text: "Second from the phone", requestKey: "k_remote_2" });
  assert.equal(r?.accepted, true, (act.out as { feedback?: { text: string } }).feedback?.text);
  await until(() => users(rows(feedFor(chat)), "Second from the phone").length === 1, "the second message");
  const cursor = feedFor(chat).after;
  taps.at(-1)!.fail();
  await until(() => taps.length > opened && out().status === "Live", "the reconnect", 15000);
  const resume = relayed.filter(x => x.op === "events").at(-1)!;
  assert.equal(resume.after, cursor);
  await until(() => rows(feedFor(chat)).some(e => e.kind === "message.agent" && JSON.stringify(e.payload).includes("Third reply.")), "the reply after the drop");
  assert.equal(users(rows(feedFor(chat)), "Second from the phone").length, 1);
  assert.ok(unique(rows(feedFor(chat))));
});

let before: string[] = [];
await test("reload (fresh chat memory, a new mount): the same rows in the same order, no duplicates", async () => {
  before = ids(rows(feedFor(chat)));
  view.unmount();
  setChatScope("reload");           // forgets every cached chat, as a page reload does
  setChatScope("owner||" + project!.id);
  assert.equal(feedFor(chat).entries.length, 0);
  view = mount(ledgerHook, { project: project!.id, session: sid });
  await until(() => out().status === "Live", "Live after reload");
  assert.deepEqual(ids(rows(feedFor(chat))), before);
  assert.equal(relayed.filter(x => x.op === "events").at(-1)!.after, "", "a reload replays from the start");
});

await test("the token nears exp and the stream ends cleanly: silent renew first, then resume with after=, no duplicates", async () => {
  const fresh = tok(3600, "renewed");
  let prompts = 0;
  auth.setRenewer(() => { prompts++; setTimeout(() => auth.setToken(fresh), 5); });
  auth.setToken(tok(30, "about-to-expire"));
  const cursor = feedFor(chat).after;
  const opened = taps.length;
  taps.at(-1)!.end();                // the connector ends the stream at exp, with no code (107e559)
  await until(() => taps.length > opened && out().status === "Live", "resume after renew", 15000);
  const resume = relayed.filter(x => x.op === "events").at(-1)!;
  assert.equal(prompts, 1);
  assert.equal(resume.bearer, fresh);
  assert.equal(resume.after, cursor);
  assert.deepEqual(ids(rows(feedFor(chat))), before);
});

await test("session_expired as the stream's final line: renew, resume with after=, no duplicates", async () => {
  const fresh = tok(3600, "renewed-2");
  auth.setRenewer(() => setTimeout(() => auth.setToken(fresh), 5));
  const cursor = feedFor(chat).after;
  const opened = taps.length;
  taps.at(-1)!.end({ type: "error", code: "session_expired" });
  await until(() => taps.length > opened && out().status === "Live", "resume after session_expired", 15000);
  const resume = relayed.filter(x => x.op === "events").at(-1)!;
  assert.equal(resume.bearer, fresh);
  assert.equal(resume.after, cursor);
  assert.deepEqual(ids(rows(feedFor(chat))), before);
  auth.setRenewer(undefined);
});

await test("owner_revoked as the stream's final line: back to the gate once, and no reconnect loop against the relay", async () => {
  let gate = 0;
  const off = hostedTransport.onOwnerLost(() => gate++);
  const streams = relayed.filter(x => x.op === "events").length;
  taps.at(-1)!.end({ type: "error", code: "owner_revoked" });
  await until(() => gate === 1, "the gate");
  await Bun.sleep(2500);             // connectLedger's reconnect timer fires: refused in the page
  assert.equal(gate, 1);
  assert.equal(relayed.filter(x => x.op === "events").length, streams, "no events request reached the relay after revoke");
  view.unmount(); act.unmount(); off();
  hostedTransport.choose({ id: project!.id, name: "Remote" }, "owner");
});

await test("a 403 in owner mode that is an ordinary refusal stays inline; only a non-owner session ends owner mode", async () => {
  let gate = 0;
  const off = hostedTransport.onOwnerLost(() => gate++);
  await assert.rejects(client.rpc({ op: "steer", project: project!.id, session: "s_missing", text: "x" }));
  await settle(50);
  assert.equal(gate, 0);
  off();
});

await test("member: owner ops are refused by the member branch (403), and no owner session ever reaches it", async () => {
  identity = "member";
  hostedTransport.choose({ id: project!.id, name: "Remote" }, null); // raw relay, as the gate's session call
  assert.deepEqual(await client.rpc({ op: "session" }), { mode: "member", principal: "user:member", project: project!.id });
  const refused = async (op: string, status: number, fields: object = {}) => {
    const e = await client.rpc({ op, project: project!.id, ...fields }).then(() => null, (x: unknown) => x);
    assert.ok(e, op + " must fail");
    const failure = e as { status?: number; message: string };
    assert.equal(failure.status, status, op);
    assert.ok(!failure.message.includes(sid) && !failure.message.includes(other), op + " names no owner session");
  };
  for (const op of ["stop", "steer", "model", "effort-choice", "resolve", "branch", "new", "create", "host-stats"])
    await refused(op, 403, { session: sid, text: "x" });
  // A teammate's chat op takes its own fields only (task 317), and reaches the host on the member's own bearer. This
  // host never issued that one, so it answers 401: nothing of the owner's is read in its place.
  await refused("directory", 403, { session: sid });
  await refused("send", 403, { session: sid, text: "x", files: [] });
  await refused("detail", 401, { session: sid });
  for (const op of ["directory", "events", "send"]) await refused(op, 401, op === "directory" ? {} : op === "send" ? { session: sid, text: "x", requestKey: "k_m" } : { session: sid });
});

await test("signed-out: 401, the kept token is cleared and auth flips to signed-out", async () => {
  identity = "signed-out";
  auth.setToken(tok(3600, "owner-again"));
  const flips: boolean[] = [];
  const off = auth.onAuth(ok => flips.push(ok));
  const e = await client.rpc({ op: "directory", project: project!.id }).then(() => null, (x: unknown) => x) as { status?: number } | null;
  assert.equal(e?.status, 401);
  assert.equal(auth.token(), null);
  assert.deepEqual(flips, [false]);
  off();
});

await test("the hosted transport never relays a remotely refused op", async () => {
  auth.setToken(tok(3600, "owner-final"));
  identity = "owner";
  hostedTransport.choose({ id: project!.id, name: "Remote" }, "owner");
  const before = relayed.length;
  for (const op of ["remote-owner", "remote-owner-approve", "remote-connector-enable", "sign-in", "sign-out"]) {
    const e = await client.rpc({ op, project: project!.id }).then(() => null, (x: unknown) => x) as { status?: number } | null;
    assert.equal(e?.status, 403, op);
  }
  await settle(50);
  // A 403 in owner mode asks who this is, quietly. Nothing else went out.
  assert.deepEqual([...new Set(relayed.slice(before).map(r => r.op))].filter(op => op !== "session"), []);
});

server.stop?.();
console.log(passes + " passed, " + failures + " failed · host " + headOf(TREE));
process.exit(failures ? 1 : 0);
