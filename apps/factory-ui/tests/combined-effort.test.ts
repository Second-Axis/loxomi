// Combined check for #736/#727/#1134: the four-choice effort selector through this app's real bridge
// (directory → lib/effort view → menu model; effort-choice → PATCH; events) against backend-lead's real
// HarnessServer, Roles, AgentLoop and AutoEngine, imported read-only by path from a pinned tree. Plain chats
// (#1134, #727 rev 23): detail → GET /session/:id/effort, session-effort → POST {streamId, value}.
// Engines are fakes standing in for the Claude Code / Codex processes only: they apply the backend's own
// claudeEffortRefusal / codexEffort decisions and report through the same effortResult and EffortUnsupported
// paths as the real adapters. No provider, credential, browser or live setting is involved; data is in a temp dir.
//
// Which cases run is read from the host's code before any request (#1261 rev 19): with #727 choice effort
// (core.effortChoices) the cases below; on an older host (b91aa5a) the older-host cases, which prove the menu
// shows no choice the host can't apply and nothing is written. The output names the branch.
//
//   npm run test:combined-effort -- --backend=<host tree> --tmp=<dir>
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { DropdownMenu as Menu } from "radix-ui";
import { bridge } from "../lib/bridge";
import type { Socket } from "../lib/events";
import { admit } from "../lib/client";
import { projects } from "../lib/projects";
import type { Detail, Directory, Entry, Frame, Worker } from "../lib/protocol";
import { labels, notAnAgent, unsupportedHost, type Choice, type EffortView } from "../lib/effort";
import { EffortChoices, EffortMenu, EffortSource, effortFor, effortMenuModel, saveChoice, shouldWrite } from "../app/effort-menu";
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
const { codexEffort } = await import(join(TREE, "packages/cli/src/codex.ts"));
const { claudeEffortRefusal } = await import(join(TREE, "packages/cli/src/claude.ts"));

let failures = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 8).join("\n   ")); }
}

type Principal = { kind: "user" | "agent"; id: string; name?: string };
const owner: Principal = { kind: "user", id: "fixture-owner", name: "fixture-owner" };
// The engine the next turn runs on; switching it is a provider switch for the same agent.
let provider: "claude" | "codex" = "claude";
let codexOffers: string[] | undefined = ["high", "xhigh", "max", "ultra"];
const pool = {
  async accounts() { return [{ provider, name: provider + "-fixture", tags: [] }]; },
  limits() { return undefined; },
  record() {},
};
// What each engine process was started with, in order.
const sent: { agent: string; provider: string; argv: string[] }[] = [];
type Attempt = { effort?: string; text(t: string): void;
  effortResult?: (requested: string, sent: string | null, reason?: string) => void };
const fakeClaude = (agent: () => string) => ({ async run(t: Attempt) {
  if (t.effort) {
    const refusal = claudeEffortRefusal(t.effort, "claude-fixture-5", t.effort === "ultracode" ? [2, 1, 210] : null);
    if (refusal) { t.effortResult?.(t.effort, null, refusal); throw new core.EffortUnsupported(refusal); }
  }
  sent.push({ agent: agent(), provider: "claude", argv: t.effort ? ["--effort", t.effort] : [] });
  if (t.effort) t.effortResult?.(t.effort, t.effort);
  t.text("done");
  return { outcome: "end" };
} });
const fakeCodex = (agent: () => string) => ({ async run(t: Attempt) {
  const effort = codexEffort(t.effort, codexOffers, "fixture-mini") as { sent?: string; reason?: string };
  if (t.effort) t.effortResult?.(t.effort, effort.sent ?? null, effort.reason);
  if (t.effort && !effort.sent && core.isEffortChoice(t.effort))
    throw new core.EffortUnsupported((effort.reason ?? "unsupported").replace(/^unsupported: /, "Codex model ") +
      ". Your effort choice is unchanged; pick another level or model.");
  sent.push({ agent: agent(), provider: "codex", argv: effort.sent ? ["effort", effort.sent] : [] });
  t.text("done");
  return { outcome: "end" };
} });

const home = mkdtempSync(join(TMP, "fl-combined-effort-"));
const cwd = join(home, "project");
mkdirSync(cwd, { recursive: true });
await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });

function start() {
  const ledger = new core.Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
  const server = new HarnessServer({
    ledger, owner, broker: new core.CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    // As main.ts wires it (6ec1780, makeLoop): a Factory role's session gets the Factory default and the agent
    // effort rules (factoryAgent: true); any other session is a plain chat and gets neither. Older trees ignore
    // factoryAgent. Engine runs are labelled by agent name, or by session id for a plain chat.
    makeLoop(sessionId: string, l: unknown, broker: unknown) {
      const role = roles.forSession(sessionId);
      const effortDefault = role ? roles.effortDefault() : undefined;
      const label = role?.name ?? sessionId;
      const engine = new core.AutoEngine({ owner: owner.id, cwd, scope: role?.name ?? "main", ...(role ? { accepts: role.accepts } : {}),
        route: { preferred: "claude" }, pool,
        adapters: { claude: fakeClaude(() => label), codex: fakeCodex(() => label) } });
      return new core.AgentLoop({
        ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role?.name ?? "main" }, owner,
        tools: role?.tools ?? [], ...(role ? { roleInstructions: role.instructions, turnPolicy: role.turnPolicy } : {}),
        workspaces: new core.WorkspaceManager("lazy", async () => new core.LocalWorkspace(cwd)),
        ...(effortDefault ? { effortDefault } : {}),
        ...(role ? { factoryAgent: true } : {}),
      });
    },
  });
  const { url } = server.start();
  ledger.subscribe((evt: unknown) => server.broadcast(evt));
  roles.bind(server, 0, false);
  return {
    ledger, roles, server, url: url as string,
    session: (n: string) => roles.sessions.get(n)! as string,
    async turn(name: string, text: string) {
      const session = roles.sessions.get(name)!;
      const before = (ledger.events(session) as Entry[]).filter(e => e.kind === "turn.completed").length;
      roles.ownerMessage(session, owner, text);
      for (let i = 0; i < 2000; i++) {
        const done = (ledger.events(session) as Entry[]).filter(e => e.kind === "turn.completed");
        if (done.length > before) return done.at(-1)!.payload as { stopReason?: string; code?: string; error?: string };
        await Bun.sleep(5);
      }
      throw new Error("turn did not complete for " + name);
    },
    // One owner turn on a plain chat's main stream, as the composer sends it.
    async plainTurn(session: string) {
      await server.submit(session, owner, "plain turn", "main").done;
      return [...(ledger.events(session) as Entry[])].reverse().find(e => e.kind === "turn.completed")!.payload as { stopReason?: string; code?: string };
    },
    stop() { server.stop(); roles.stop(); ledger.close(); },
  };
}

let h = start();
const [project] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const lookup = async () => ({ base: h.url, token: h.server.ownerToken as string });
// Every request the bridge makes to the host, to prove refusals never reach it.
const hostCalls: { method: string; path: string }[] = [];
// The bodies of the bridge's writes, kept apart so the agent cases' exact call lists stay as they were.
const hostWrites: { method: string; path: string; body: unknown }[] = [];
const transport = (url: string | URL | Request, init?: RequestInit) => {
  hostCalls.push({ method: init?.method ?? "GET", path: new URL(String(url)).pathname });
  if (init?.method && init.method !== "GET")
    hostWrites.push({ method: init.method, path: new URL(String(url)).pathname, body: init.body ? JSON.parse(String(init.body)) : undefined });
  return fetch(url, init);
};
// The same adapter as app/api/factory/route.ts.
const connect = (url: string, authorization: string): Socket => {
  const socket = new WebSocket(url, { headers: { authorization }, followRedirects: false,
    handshakeTimeout: 8000, perMessageDeflate: false });
  const adapter: Socket = { onmessage: null, onerror: null, onclose: null, close: () => socket.close() };
  socket.on("message", data => adapter.onmessage?.({ data }));
  socket.on("error", () => adapter.onerror?.());
  socket.on("close", () => adapter.onclose?.());
  return adapter;
};
function request(op: string, extra: Record<string, unknown>, signal?: AbortSignal) {
  return bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", signal, body: JSON.stringify({ op, project: project.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  }), connect, lookup, () => [project], transport as typeof fetch);
}
const captured: string[] = [];
async function rpc(op: string, extra: Record<string, unknown> = {}) {
  const res = await request(op, extra);
  const text = await res.text();
  captured.push(text);
  if (res.status >= 300) throw new Error(op + " " + res.status + " " + text);
  return text ? JSON.parse(text) : null;
}
// The UI's act(): the composer's EffortMenu calls this with {op:"effort-choice", value}.
const actFor = (session: string) => async (body: Record<string, unknown>) => {
  try { return await rpc(String(body.op), { ...body, session }); } catch { return undefined; }
};
const directory = async () => (await rpc("directory")) as Directory;
const workerOf = async (name: string) => (await directory()).workers.find(w => w.name === name)! as Worker;
const viewOf = async (name: string) => (await workerOf(name)).effort!;
const rawOf = async (name: string) => (await (await fetch(h.url + "/agents", {
  headers: { authorization: "Bearer " + h.server.ownerToken } })).json() as { name: string; effort: Record<string, unknown> }[])
  .find(a => a.name === name)!.effort;
const menu = (view: EffortView) => renderToStaticMarkup(createElement(Menu.Root, { open: true, modal: false },
  createElement(Menu.Trigger, null, "t"),
  createElement(Menu.Content, { forceMount: true }, createElement(EffortChoices, { model: effortMenuModel(view, { state: "idle" }), choose: () => {} }))));
const radioLabels = (markup: string) => markup.split(/(?=<[a-z]+[^>]*role="menuitemradio")/).slice(1)
  .map(p => p.match(/<span>([^<]+)<\/span>/)![1]);
// Read the agent's stream like useLedger: the bridge events op through admit().
async function stream(session: string) {
  const ctrl = new AbortController();
  const res = await request("events", { session, after: "" }, ctrl.signal);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  const store: Entry[] = [], seen = new Set<string>();
  let partial = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    captured.push(value);
    const lines = (partial + value).split("\n");
    partial = lines.pop()!;
    let live = false;
    for (const line of lines) {
      if (!line) continue;
      const frame = JSON.parse(line) as Frame | { type: "live" | "ping" };
      if (frame.type === "live") live = true;
      if (frame.type !== "event") continue;
      const e = admit(frame as Frame, session, seen);
      if (e) store.push(e);
    }
    if (live) break;
  }
  ctrl.abort();
  return store;
}
const ultraLine = "Claude: XHigh + Ultracode orchestration · Codex: Ultra reasoning";
const AGENT = "frontend-lead", LEGACY = "backend-lead";
const lastArgv = (agent: string) => sent.filter(s => s.agent === agent).at(-1);

// #727 choice effort is core.effortChoices, read from the host's code: never from a failed request.
const choiceEffort = Array.isArray((core as { effortChoices?: unknown }).effortChoices);
console.log("host capability: choice effort (#727) " + (choiceEffort ? "present: choice cases" : "absent (older host): older-host cases"));
try {
if (choiceEffort) {
  await test("default: GET /agents gives the #727 shape; four labels in order, XHigh (default) checked, Ultra subtitle from real sends", async () => {
    const raw = await rawOf(AGENT);
    assert.equal(raw.value, "xhigh");
    assert.equal(raw.default, "xhigh");
    assert.equal(raw.source, "default");
    assert.equal(raw.loaded, undefined, "the agent's loop is attached");
    assert.deepEqual(raw.options, [
      { value: "high", sends: { claude: "high", codex: "high" } },
      { value: "xhigh", sends: { claude: "xhigh", codex: "xhigh" } },
      { value: "max", sends: { claude: "max", codex: "max" } },
      { value: "ultra", sends: { claude: "ultracode", codex: "ultra" } },
    ]);
    const view = await viewOf(AGENT);
    const model = effortMenuModel(view, { state: "idle" });
    assert.deepEqual(radioLabels(menu(view)), ["High", "XHigh (default)", "Max", "Ultra Code"]);
    assert.deepEqual(model.items.map(i => i.checked), [false, true, false, false]);
    assert.equal(model.trigger, "Reasoning effort: XHigh (default)");
    assert.deepEqual(model.items.map(i => i.hint), [undefined, undefined, undefined, ultraLine]);
    assert.ok(model.items.every(i => !i.disabled));
    // The default is what a turn actually sends.
    provider = "claude";
    const done = await h.turn(AGENT, "first turn");
    assert.notEqual(done.code, "effort_unsupported");
    assert.deepEqual(lastArgv(AGENT), { agent: AGENT, provider: "claude", argv: ["--effort", "xhigh"] });
  });

  await test("invalid values: 400 from the bridge allowlist with no host call, and 400 invalid from the host", async () => {
    const session = h.session(AGENT);
    for (const bad of ["medium", "low", "", "ultracode", "codex max", 3, null]) {
      const before = hostCalls.length;
      const res = await request("effort-choice", { session, value: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      await res.text();
      assert.equal(hostCalls.length, before, "no host call for " + JSON.stringify(bad));
    }
    const direct = await fetch(h.url + "/agents/" + AGENT + "/effort", { method: "PATCH", body: JSON.stringify({ value: "medium" }),
      headers: { authorization: "Bearer " + h.server.ownerToken, "content-type": "application/json" } });
    assert.equal(direct.status, 400);
    assert.equal((await direct.json() as { code?: string }).code, "invalid");
    assert.equal((await viewOf(AGENT) as { value?: string }).value, "xhigh", "nothing changed");
  });

  await test("pick Ultra Code through the bridge: PATCH, confirmed from the wrapped reply; Claude is sent --effort ultracode", async () => {
    const session = h.session(AGENT);
    const view = await viewOf(AGENT);
    const before = hostCalls.length;
    const outcome = await saveChoice(view, "ultra", actFor(session));
    const calls = hostCalls.slice(before);
    assert.deepEqual(outcome.save, { state: "saved", value: "ultra" });
    assert.deepEqual(calls.filter(c => c.method !== "GET"), [{ method: "PATCH", path: "/agents/" + AGENT + "/effort" }]);
    assert.ok(!calls.some(c => c.path.endsWith("/effort") && c.method === "POST"), "no per-provider fallback");
    assert.equal(calls.filter(c => c.path === "/agents").length, 1, "the wrapped reply was the view; no re-read");
    const confirmed = outcome.reply!;
    assert.ok(confirmed.support === "choice" && confirmed.value === "ultra" && confirmed.source === "agent");
    assert.equal(effortMenuModel(confirmed, outcome.save).status, "Saved: Ultra Code. Applies from the next turn.");
    provider = "claude";
    const done = await h.turn(AGENT, "ultra on claude");
    assert.notEqual(done.code, "effort_unsupported");
    assert.deepEqual(lastArgv(AGENT), { agent: AGENT, provider: "claude", argv: ["--effort", "ultracode"] });
    const after = effortMenuModel(await viewOf(AGENT), { state: "idle" });
    assert.deepEqual(after.items.map(i => i.checked), [false, false, false, true]);
    assert.equal(after.lastTurn, "Last turn: Claude Code sent ultracode");
  });

  await test("provider switch: the same agent on Codex is sent ultra (advertised); the selection doesn't move", async () => {
    provider = "codex";
    codexOffers = ["high", "xhigh", "max", "ultra"];
    const done = await h.turn(AGENT, "ultra on codex");
    assert.notEqual(done.code, "effort_unsupported");
    assert.deepEqual(lastArgv(AGENT), { agent: AGENT, provider: "codex", argv: ["effort", "ultra"] });
    const model = effortMenuModel(await viewOf(AGENT), { state: "idle" });
    assert.deepEqual(model.items.map(i => i.checked), [false, false, false, true]);
    assert.equal(model.trigger, "Reasoning effort: Ultra Code");
    assert.equal(model.lastTurn, "Last turn: Codex sent ultra");
    // And back to Claude: still Ultra Code, still ultracode.
    provider = "claude";
    await h.turn(AGENT, "back on claude");
    assert.deepEqual(lastArgv(AGENT)!.argv, ["--effort", "ultracode"]);
  });

  await test("reload: after a host restart and a fresh directory/events read, the choice is still Ultra Code from the agent", async () => {
    h.stop();
    h = start();
    const view = await viewOf(AGENT);
    assert.ok(view.support === "choice" && view.value === "ultra" && view.source === "agent");
    assert.deepEqual(effortMenuModel(view, { state: "idle" }).items.map(i => i.checked), [false, false, false, true]);
    const store = await stream(h.session(AGENT));
    assert.ok(store.some(e => e.kind === "message.user") && store.some(e => e.kind === "message.agent"), "the conversation reconnects with its history");
    provider = "codex";
    await h.turn(AGENT, "after restart");
    assert.deepEqual(lastArgv(AGENT)!.argv, ["effort", "ultra"]);
  });

  await test("unsupported: ultra on a Codex model offering [high, xhigh] ends the turn effort_unsupported; selection kept, reason shown", async () => {
    provider = "codex";
    codexOffers = ["high", "xhigh"];
    const runs = sent.length;
    const done = await h.turn(AGENT, "ultra on a smaller codex model");
    assert.equal(done.code, "effort_unsupported");
    assert.equal(done.stopReason, "error");
    assert.equal(sent.length, runs, "the engine never started the turn");
    const raw = await rawOf(AGENT);
    assert.equal(raw.value, "ultra");
    assert.deepEqual(raw.lastSent && { ...(raw.lastSent as object), at: undefined },
      { at: undefined, provider: "codex", requested: "ultra", sent: null, reason: "unsupported: fixture-mini offers high, xhigh" });
    const model = effortMenuModel(await viewOf(AGENT), { state: "idle" });
    assert.deepEqual(model.items.map(i => i.checked), [false, false, false, true]);
    assert.equal(model.lastTurn, "Last turn on Codex couldn't use Ultra Code: unsupported: fixture-mini offers high, xhigh");
    codexOffers = ["high", "xhigh", "max", "ultra"];
  });

  await test("legacy {shared:low, codex:none}: XHigh/legacy with the note, xhigh sent; re-picking XHigh writes, source agent, note gone", async () => {
    // A pre-#727 host stored these; the loop reads them when it is built.
    h.ledger.append(h.session(LEGACY), { kind: "ext.effort.preference", author: { kind: "system", id: "effort" },
      payload: { settings: { shared: "low", codex: "none" }, changedBy: owner.id } });
    h.stop();
    h = start();
    const raw = await rawOf(LEGACY);
    assert.equal(raw.value, "xhigh");
    assert.equal(raw.source, "legacy");
    assert.deepEqual(raw.legacy, { shared: "low", codex: "none" });
    const view = await viewOf(LEGACY);
    const model = effortMenuModel(view, { state: "idle" });
    assert.deepEqual(model.items.map(i => i.checked), [false, true, false, false]);
    assert.equal(model.detail, "Earlier per-engine settings aren't used: Shared low · Codex none.");
    const writesBefore = hostCalls.filter(c => c.method === "PATCH").length;
    await viewOf(LEGACY);
    assert.equal(hostCalls.filter(c => c.method === "PATCH").length, writesBefore, "reading never writes");
    for (const p of ["codex", "claude"] as const) {
      provider = p;
      await h.turn(LEGACY, "legacy turn on " + p);
      assert.deepEqual(lastArgv(LEGACY)!.argv, p === "claude" ? ["--effort", "xhigh"] : ["effort", "xhigh"]);
    }
    assert.equal(shouldWrite(view, "xhigh"), true);
    const outcome = await saveChoice(view, "xhigh", actFor(h.session(LEGACY)));
    assert.deepEqual(outcome.save, { state: "saved", value: "xhigh" });
    assert.ok(outcome.reply!.support === "choice" && outcome.reply!.source === "agent" && !outcome.reply!.legacy);
    const now = await rawOf(LEGACY);
    assert.equal(now.source, "agent");
    assert.equal(now.legacy, undefined);
    assert.equal(effortMenuModel(await viewOf(LEGACY), { state: "idle" }).detail, undefined, "the note is gone");
  });

  await test("no composer help output: no Show current effort, no /effort reply text in any chat or bridge response", async () => {
    const res = await request("effort", { session: h.session(AGENT), args: "" });
    assert.equal(res.status, 400, "the effort query is refused");
    await res.text();
    const composer = readFileSync(join(import.meta.dir, "../app/composer.tsx"), "utf8");
    assert.doesNotMatch(composer, /Show current effort/);
    assert.doesNotMatch(readFileSync(join(import.meta.dir, "../app/effort-menu.tsx"), "utf8"), /Show current effort/);
    // describeEffort's reply ("Claude ultracode · Codex ultra · from the next turn") must never become a chat message.
    const reply = /Claude (high|xhigh|max|ultracode) · Codex|from the next turn|Show current effort/;
    for (const name of [AGENT, LEGACY, "orchestrator"]) {
      const store = await stream(h.session(name));
      if (name !== "orchestrator") assert.ok(store.some(e => e.kind === "message.agent"), name + " chat was read");
      for (const e of store) if (e.kind === "message.agent" || e.kind === "message.user")
        assert.doesNotMatch(JSON.stringify(e.payload), reply, name + " " + e.kind);
    }
    for (const body of captured) assert.doesNotMatch(body, /Show current effort/);
  });

  // --- Plain chats (#1134; #727 rev 23; host 6ec1780). Created through the bridge's "new" op like the UI. ---
  const OPTIONS = [
    { value: "high", sends: { claude: "high", codex: "high" } },
    { value: "xhigh", sends: { claude: "xhigh", codex: "xhigh" } },
    { value: "max", sends: { claude: "max", codex: "max" } },
    { value: "ultra", sends: { claude: "ultracode", codex: "ultra" } },
  ];
  const auth = () => ({ authorization: "Bearer " + h.server.ownerToken, "content-type": "application/json" });
  const sessionRaw = async (session: string) => {
    const r = await fetch(h.url + "/session/" + session + "/effort?stream=main", { headers: auth() });
    return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> | null };
  };
  // What conversation.tsx (A2) hands the menu for a chat with no worker: only the host's session view from detail.
  const detailOf = async (session: string) => (await rpc("detail", { session })) as Detail;
  const plainView = async (session: string) => effortFor(undefined, await detailOf(session));
  const prefs = (session: string) => (h.ledger.events(session) as Entry[]).filter(e => e.kind === "ext.effort.preference").length;
  const idle = { state: "idle" } as const;
  async function plainLevels(session: string) {
    const out: Record<string, string[] | undefined> = {};
    for (const p of ["claude", "codex"] as const) {
      provider = p;
      const runs = sent.length;
      const done = await h.plainTurn(session);
      assert.notEqual(done.code, "effort_unsupported", p + " refused the turn");
      assert.equal(sent.length, runs + 1, p + " ran the turn");
      out[p] = lastArgv(session)!.argv;
    }
    return out;
  }
  let PLAIN = "", OLD = "";

  await test("plain chat, unset: the host says scope session/unset; the menu has nothing checked, no level, no (default); no level is sent to Claude or Codex", async () => {
    PLAIN = ((await rpc("new")) as { sessionId: string }).sessionId;
    assert.ok(!(await directory()).workers.some(w => w.agentId === PLAIN), "a plain chat is no agent");
    // What the engines get comes first: nothing at all while the chat is unset (an older #727 host sent xhigh).
    assert.deepEqual(await plainLevels(PLAIN), { claude: [], codex: [] });
    const raw = await sessionRaw(PLAIN);
    assert.equal(raw.status, 200);
    assert.deepEqual(raw.body, { effort: { scope: "session", value: null, source: "unset", options: OPTIONS, lastSent: null } });
    const view = await plainView(PLAIN);
    assert.ok(view?.support === "choice" && view.scope === "session" && view.value === null && view.source === "unset");
    const model = effortMenuModel(view!, idle);
    assert.equal(model.trigger, "Reasoning effort");
    assert.ok(model.items.every(i => !i.checked && !i.disabled));
    assert.deepEqual(radioLabels(menu(view!)), ["High", "XHigh", "Max", "Ultra Code"]);
    assert.equal(model.detail, undefined);
    assert.deepEqual(await plainLevels(PLAIN), { claude: [], codex: [] }, "still nothing on the next turns");
    const after = await plainView(PLAIN);
    assert.ok(after?.support === "choice" && after.value === null && after.source === "unset", "turns never set a level");
    assert.equal(prefs(PLAIN), 0);
  });

  await test("plain chat, pick High: one POST {streamId, value}, confirmed by a scope session reply; Claude gets --effort high and Codex high", async () => {
    const view = (await plainView(PLAIN))!;
    const calls = hostCalls.length, writes = hostWrites.length;
    const outcome = await saveChoice(view, "high", actFor(PLAIN));
    assert.deepEqual(outcome.save, { state: "saved", value: "high" });
    assert.deepEqual(hostWrites.slice(writes), [{ method: "POST", path: "/session/" + PLAIN + "/effort", body: { streamId: "main", value: "high" } }]);
    assert.ok(!hostCalls.slice(calls).some(c => c.path.startsWith("/agents")), "never the agent route");
    const reply = outcome.reply!;
    assert.ok(reply.support === "choice" && reply.scope === "session" && reply.value === "high" && reply.source === "session");
    assert.equal(effortMenuModel(reply, outcome.save).status, "Saved: High. Applies from the next turn.");
    assert.deepEqual(await plainLevels(PLAIN), { claude: ["--effort", "high"], codex: ["effort", "high"] });
    const raw = (await sessionRaw(PLAIN)).body!.effort as Record<string, unknown>;
    assert.equal(raw.value, "high");
    assert.equal(raw.source, "session");
    assert.deepEqual({ ...(raw.lastSent as object), at: undefined }, { at: undefined, provider: "codex", requested: "high", sent: "high" });
    const model = effortMenuModel((await plainView(PLAIN))!, idle);
    assert.deepEqual(model.items.map(i => i.checked), [true, false, false, false]);
    assert.equal(model.trigger, "Reasoning effort: High");
    assert.equal(model.lastTurn, "Last turn: Codex sent high");
  });

  await test("restart: the plain chat's High survives; a legacy chat shows what it still sends (current) and sends it", async () => {
    // A chat whose pre-#727 host stored {shared:"low"}; its loop reads that when it is rebuilt.
    OLD = ((await rpc("new")) as { sessionId: string }).sessionId;
    h.ledger.append(OLD, { kind: "ext.effort.preference", author: { kind: "system", id: "effort" },
      payload: { settings: { shared: "low" }, changedBy: owner.id } });
    h.stop();
    h = start();
    // Served chats come back with adopt(), as the CLI host serves one (and as effortPlainSession does).
    for (const id of [PLAIN, OLD]) h.server.adopt(id);
    const raw = (await sessionRaw(PLAIN)).body!.effort as Record<string, unknown>;
    assert.equal(raw.value, "high");
    assert.equal(raw.source, "session");
    assert.deepEqual(effortMenuModel((await plainView(PLAIN))!, idle).items.map(i => i.checked), [true, false, false, false]);
    assert.deepEqual(await plainLevels(PLAIN), { claude: ["--effort", "high"], codex: ["effort", "high"] });

    const old = await sessionRaw(OLD);
    assert.equal(old.status, 200);
    assert.deepEqual(old.body, { effort: { scope: "session", value: null, source: "legacy", current: { claude: "low", codex: "low" },
      options: OPTIONS, lastSent: null } });
    const model = effortMenuModel((await plainView(OLD))!, idle);
    assert.ok(model.items.every(i => !i.checked));
    assert.equal(model.trigger, "Reasoning effort: earlier setting");
    assert.equal(model.detail, "Uses an earlier setting: Claude Code low · Codex low. Pick a level to replace it.");
    // What it still sends, as on dev (this Codex model advertises low).
    codexOffers = ["low", "medium", "high", "xhigh", "max", "ultra"];
    try { assert.deepEqual(await plainLevels(OLD), { claude: ["--effort", "low"], codex: ["effort", "low"] }); }
    finally { codexOffers = ["high", "xhigh", "max", "ultra"]; }
  });

  await test("/effort @* max moves every agent to max and leaves the plain chat at High: same view, high sent, nothing written to it", async () => {
    const before = prefs(PLAIN);
    const view = (await sessionRaw(PLAIN)).body!.effort as Record<string, unknown>;
    const res = await fetch(h.url + "/session/" + h.session("orchestrator") + "/effort", { method: "POST", headers: auth(),
      body: JSON.stringify({ streamId: "main", args: "@* max" }) });
    assert.equal(res.status, 200, "the owner's @* from the orchestrator");
    await res.text();
    const agent = await rawOf(AGENT);
    assert.equal(agent.value, "max");
    assert.equal(agent.source, "agent");
    provider = "claude";
    await h.turn(AGENT, "after @* max");
    assert.deepEqual(lastArgv(AGENT)!.argv, ["--effort", "max"]);
    assert.equal(prefs(PLAIN), before, "no preference written to the plain chat");
    const now = (await sessionRaw(PLAIN)).body!.effort as Record<string, unknown>;
    assert.deepEqual([now.value, now.source], [view.value, view.source]);
    assert.deepEqual(await plainLevels(PLAIN), { claude: ["--effort", "high"], codex: ["effort", "high"] });
    assert.equal(effortMenuModel((await plainView(PLAIN))!, idle).trigger, "Reasoning effort: High");
  });

  await test("an agent's session on the session route: GET and POST 409 agent_session; no session view, so a lookup without a worker is disabled; nothing written", async () => {
    const session = h.session(AGENT);
    const get = await sessionRaw(session);
    assert.equal(get.status, 409);
    assert.equal(get.body!.code, "agent_session");
    assert.equal(get.body!.agent, AGENT);
    const detail = await detailOf(session);
    assert.equal(detail.effort, undefined, "the bridge never turns a refusal into a session view");
    // A failed directory lookup leaves no worker: only the host's session view could be used, and there is none.
    assert.equal(effortFor(undefined, detail), undefined);
    const trigger = renderToStaticMarkup(createElement(EffortSource.Provider, { value: { view: effortFor(undefined, detail) } },
      createElement(EffortMenu, { disabled: false, act: async () => undefined })));
    assert.match(trigger, new RegExp('title="' + notAnAgent.replace("'", "&#x27;") + '"'));
    assert.ok(effortMenuModel({ support: "none", reason: notAnAgent }, idle).items.every(i => i.disabled && !i.checked));
    // With the worker, the agent's own view is used, as before.
    assert.equal((effortFor(await workerOf(AGENT), detail) as { scope?: string }).scope, "agent");

    const agentBefore = await rawOf(AGENT), prefsBefore = prefs(session);
    const calls = hostCalls.length, writes = hostWrites.length;
    const res = await request("session-effort", { session, value: "high" });
    assert.equal(res.status, 409);
    assert.match(await res.text(), /belongs to an agent/);
    assert.deepEqual(hostWrites.slice(writes), [{ method: "POST", path: "/session/" + session + "/effort", body: { streamId: "main", value: "high" } }]);
    assert.ok(!hostCalls.slice(calls).some(c => c.path.startsWith("/agents")), "no agent-route fallback");
    assert.equal(prefs(session), prefsBefore, "nothing written to the agent");
    assert.deepEqual(await rawOf(AGENT), agentBefore);
  });
} else {
  // An older host (b91aa5a): GET /agents carries the per-engine effort shape without `options`, and there is no
  // GET /session/:id/effort (its POST /effort takes only the old `args` command). Nothing must offer a choice.
  const auth = () => ({ authorization: "Bearer " + h.server.ownerToken, "content-type": "application/json" });
  const detailOf = async (session: string) => (await rpc("detail", { session })) as Detail;
  const trigger = (view: EffortView | undefined) => renderToStaticMarkup(createElement(EffortSource.Provider, { value: { view } },
    createElement(EffortMenu, { disabled: false, act: async () => { throw new Error("the menu must not act"); } })));
  const title = (reason: string) => new RegExp('title="' + reason.replace(/'/g, "&#x27;") + '"');
  const wroteModel = () => hostWrites.some(w => w.path.endsWith("/model"));
  const idle = { state: "idle" } as const;

  await test("older host 1 agent: GET /agents has no choice effort; the menu shows the host's reason and every level is disabled, none current", async () => {
    const raw = await rawOf(AGENT);
    assert.equal(raw.options, undefined, "the per-engine shape: no options to choose from");
    const view = await viewOf(AGENT);
    assert.deepEqual(view, { support: "none", reason: unsupportedHost, scope: "agent" });
    const worker = await workerOf(AGENT), detail = await detailOf(h.session(AGENT));
    const shown = effortFor(worker, detail);
    assert.deepEqual(shown, view, "the composer hands the menu the agent's own view");
    assert.match(trigger(shown), title(unsupportedHost), "the trigger says why");
    const model = effortMenuModel(view, idle);
    assert.ok(model.items.every(i => i.disabled && !i.checked), "no level is offered or shown as current");
    const open = menu(view);
    const radios = open.split(/(?=<[a-z]+[^>]*role="menuitemradio")/).slice(1);
    assert.equal(radios.length, 4);
    assert.ok(radios.every(r => /data-disabled=""/.test(r) && /aria-checked="false"/.test(r)), "the open menu: four disabled, unchecked items");
    assert.equal(shouldWrite(view, "high"), false, "and none would be written");
  });

  await test("older host 2 agent: a level asked for through the bridge is refused before any write (409, the reason); turns send what they sent before; nothing written to effort, model or provider", async () => {
    provider = "claude";
    await h.turn(AGENT, "before");
    const argvBefore = lastArgv(AGENT);
    const rawBefore = await rawOf(AGENT);
    const writes = hostWrites.length, calls = hostCalls.length;
    for (const value of ["high", "ultra"]) {
      const res = await request("effort-choice", { session: h.session(AGENT), value });
      assert.equal(res.status, 409, value);
      assert.match(await res.text(), new RegExp(unsupportedHost));
    }
    assert.equal(hostWrites.length, writes, "no write reached the host");
    assert.ok(hostCalls.slice(calls).every(c => c.method === "GET" && !c.path.includes("/effort")), "reads only, and no effort route");
    assert.deepEqual(await rawOf(AGENT), rawBefore, "the host's effort is unchanged");
    await h.turn(AGENT, "after");
    assert.deepEqual(lastArgv(AGENT), argvBefore, "the next turn sends what it sent before");
    assert.equal(wroteModel(), false, "no model or provider write");
  });

  await test("older host 3 plain chat: no session effort view (no GET route), so the menu is disabled; a session-effort sent directly is refused by the host (400) and changes nothing", async () => {
    const PLAIN = ((await rpc("new")) as { sessionId: string }).sessionId;
    const get = await fetch(h.url + "/session/" + PLAIN + "/effort?stream=main", { headers: auth() });
    assert.equal(get.status, 404, "no GET /session/:id/effort on this host");
    await get.text();
    const detail = await detailOf(PLAIN);
    assert.equal(detail.effort, undefined, "the bridge never turns a missing route into a view");
    assert.equal(effortFor(undefined, detail), undefined);
    assert.match(trigger(effortFor(undefined, detail)), title(notAnAgent));
    provider = "claude";
    await h.plainTurn(PLAIN);
    const argvBefore = lastArgv(PLAIN);
    const writes = hostWrites.length;
    const res = await request("session-effort", { session: PLAIN, value: "high" });
    assert.equal(res.status, 400, "the old route wants an effort command: nothing is set");
    await res.text();
    assert.deepEqual(hostWrites.slice(writes), [{ method: "POST", path: "/session/" + PLAIN + "/effort", body: { streamId: "main", value: "high" } }],
      "one refused POST, only when called directly; the menu never offers it here");
    await h.plainTurn(PLAIN);
    assert.deepEqual(lastArgv(PLAIN), argvBefore, "the next turn sends what it sent before");
    assert.equal(wroteModel(), false, "no model or provider write");
  });
}
} finally {
  try { h.stop(); } catch { /* already stopped */ }
  rmSync(home, { recursive: true, force: true });
}
console.log(failures ? "FAILED: " + failures + " failing" : "OK");
process.exit(failures ? 1 : 0);
