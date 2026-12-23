// Combined check for #789: switching chats with this app's real bridge `events` op and the real
// connectLedger (useLedger's connection) against a real HarnessServer, Roles and AgentLoop imported
// read-only by path. Engines are fakes; no provider, credential or browser. Stores live in --tmp.
//
//   bun tests/combined-switch.test.ts [--backend=<runtime tree; default this repo>] [--tmp=<dir>]
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { bridge } from "../lib/bridge";
import type { Socket } from "../lib/events";
import { connectLedger } from "../lib/client";
import { feedFor, setChatScope, type Feed } from "../lib/chat-memory";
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
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 6).join("\n   ")); }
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

// A tool that always needs a human confirmation, for the approval case.
const deploy = {
  spec: { name: "fixture_deploy", description: "Synthetic action that needs approval.",
    inputSchema: { type: "object", properties: { target: { type: "string" } } } },
  grounded: false, intentExempt: true, capability: () => null,
  run: async () => "deployed",
};

type Turn = { prompt: string; instructions: string; text(t: string): void;
  call(c: { id: string; tool: string; input: unknown }): Promise<string> };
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
      const role = roles.forSession(sessionId)!;
      const adapter = { async run(t: Turn) {
        prompts.push({ agent: role.name, prompt: t.prompt });
        await script(role.name, t);
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new core.AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
        route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: ownerPool });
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


// The browser's connection for one chat: real bridge events op, real connectLedger, its own feed.
let opened: { session: string; after: string }[] = [];
const fetcher = (p: Record<string, unknown>, signal: AbortSignal) => {
  opened.push({ session: String(p.session), after: String(p.after ?? "") });
  return request("events", { session: p.session, after: p.after }, signal);
};
function view(feed: Feed, session: string) {
  const t0 = performance.now();
  let status = feed.entries.length ? "Connecting" : "Loading history";
  let live!: () => void;
  const isLive = new Promise<void>(r => (live = r));
  const firstEntries = feed.entries.length;
  const close = connectLedger({ project: project.id, session, feed, fetcher,
    status: s => { status = s; if (s === "Live") live(); } });
  return { close, isLive, firstEntries, status: () => status, waited: () => performance.now() - t0 };
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 2000; i++) { if (check()) return; await Bun.sleep(5); }
  throw new Error("timed out waiting for " + what);
}
const ids = (f: Feed) => f.entries.map(e => e.id);
const texts = (f: Feed, kind: string) => f.entries.filter(e => e.kind === kind).map(e => String(e.payload));

let slow = false;
// A's turn streams for a while, so A is busy and producing output while the user is on B.
script = async (name, t) => {
  if (!slow || name !== "frontend-lead") return;
  for (let i = 0; i < 5; i++) { t.text("A-STREAM " + i + " "); await Bun.sleep(30); }
};

const A = h.session("frontend-lead"), B = h.session("backend-lead"), C = h.session("orchestrator");
await rpc("send", { session: A, text: "SWITCH-A-1 hello" });
await rpc("send", { session: B, text: "SWITCH-B-1 hello" });
await rpc("send", { session: C, text: "SWITCH-C-1 hello" });
await h.idle();
setChatScope("owner||" + project.id);
const feedA = feedFor(project.id + "\u0000" + A), feedB = feedFor(project.id + "\u0000" + B), feedC = feedFor(project.id + "\u0000" + C);
const timings: string[] = [];

await test("first visit to A loads honestly, then A is live with only A's events", async () => {
  const a = view(feedA, A);
  assert.equal(a.firstEntries, 0);
  assert.equal(a.status(), "Loading history");
  await a.isLive;
  timings.push("A first " + Math.round(a.waited()) + "ms");
  assert.ok(texts(feedA, "message.user").includes("SWITCH-A-1 hello"));
  assert.ok(feedA.entries.every(e => e.sessionId === A));
  a.close();
});

let cursorA = "";
await test("A→B while A streams: B shows only B; A's live activity stays out of B", async () => {
  cursorA = feedA.after;
  const before = ids(feedA);
  const b = view(feedB, B);
  await b.isLive;
  slow = true;
  await rpc("send", { session: A, text: "SWITCH-A-2 while on B" });   // A works while B is open
  await rpc("send", { session: B, text: "SWITCH-B-2 on B" });
  await h.idle();
  slow = false;
  await until(() => texts(feedB, "message.user").includes("SWITCH-B-2 on B"), "B's own message");
  assert.ok(feedB.entries.every(e => e.sessionId === B), "no A event in B");
  const leak = feedB.entries.filter(e => JSON.stringify(e).includes("SWITCH-A-2"));
  assert.deepEqual(leak.map(e => e.kind + " " + e.sessionId + " " + JSON.stringify(e.payload).slice(0, 160)), [], "no A content in B");
  assert.deepEqual(ids(feedA), before, "A's closed connection wrote nothing while on B");
  assert.ok(!JSON.stringify(feedB.entries).includes("A-STREAM"), "A's streamed output never reaches B");
  b.close();
});

await test("B→A: A's cached events show at once, then it catches up from its cursor without duplicates", async () => {
  opened = [];
  const a = view(feedA, A);
  assert.ok(a.firstEntries > 0 && a.status() === "Connecting", "A's own known state on the first render");
  timings.push("A return 0ms (cached " + a.firstEntries + " events), caught up " + Math.round(await a.isLive.then(() => a.waited())) + "ms");
  assert.deepEqual(opened, [{ session: A, after: cursorA }], "resumed from A's cursor, not from scratch");
  await until(() => texts(feedA, "message.user").includes("SWITCH-A-2 while on B"), "A's missed message");
  assert.equal(new Set(ids(feedA)).size, feedA.entries.length, "no duplicate ids");
  assert.deepEqual(texts(feedA, "message.user").filter(t => t.startsWith("SWITCH-")), ["SWITCH-A-1 hello", "SWITCH-A-2 while on B"]);
  assert.ok(JSON.stringify(feedA.entries).includes("A-STREAM 4"), "A's output from while it was away is there, once");
  a.close();
  // The same chat from scratch (old behaviour) yields the identical store, only slower.
  const fresh = { entries: [], after: "", seen: new Set<string>(), details: new Map(), listeners: new Set() } as Feed;
  const f = view(fresh, A);
  await f.isLive;
  timings.push("A from scratch " + Math.round(f.waited()) + "ms");
  f.close();
  assert.deepEqual(ids(fresh), ids(feedA));
});

await test("A→B→C: each chat's feed holds only its own session's events", async () => {
  for (const [feed, s] of [[feedB, B], [feedC, C]] as const) {
    const v = view(feed, s);
    await v.isLive;
    v.close();
    assert.ok(feed.entries.length > 0 && feed.entries.every(e => e.sessionId === s));
  }
  const all = [feedA, feedB, feedC].map(f => new Set(f.entries.map(e => e.sessionId)));
  assert.deepEqual(all.map(s => [...s]), [[A], [B], [C]]);
});

console.log("  timings:", timings.join("; "));
h.stop();
rmSync(home, { recursive: true, force: true });
if (failures) { console.log(failures + " FAILED"); process.exit(1); }
console.log("OK");
