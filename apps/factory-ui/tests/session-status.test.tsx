// #2749 (for #1924): the Sessions list's status word. Checked here: sessionStatus's rules (offline wins,
// running is Working, otherwise the event count); the host's turn lifecycle as /sessions rows poll by poll
// through the real bridge (completion, failure and cancel clear Working; a turn waiting on a decision
// still reads Working on a host whose /sessions has no waiting field, as before #2777 (#2782 covers the field)); the rendered Navigation (Working is the shadcn
// badge, the rest small text); agents' sessions never listed while their workers are known, and the
// empty-workers edge, where a session with an agent's id shows only its own row, never that agent's
// activity; switching chats; and no other row field in any label. Synthetic data only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import Navigation from "../app/navigation";
import { UIProvider } from "../app/ui";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { filterDirectory, sessionStatus, workerStatus } from "../lib/activity";
import type { AgentActivity, Directory, Session, Worker } from "../lib/protocol";

let passes = 0, failures = 0;
async function test(name: string, check: () => void | Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 10).join("\n   ")); }
}

const SENTINEL = "SENTINEL_SESSION_FIELD_7c2";
const session = (sessionId: string, running: boolean, events = 4): Session =>
  ({ sessionId, running, events, role: "owner", members: 1, streams: 1 });
const worker = (agentId: string, running: boolean, activity?: AgentActivity): Worker => ({
  name: "agent-" + agentId.slice(-4), agentId, running, paused: false, description: "Fixture agent", queued: 0, interrupted: 0,
  failed: 0, mode: "on-demand", intervalMinutes: null, access: "coding", ...(activity ? { activity } : {}),
} as Worker);
const activity = (state: AgentActivity["state"], at = "2026-12-14T20:00:05Z"): AgentActivity =>
  ({ state, since: "2026-12-14T20:00:00Z", at });

// The owner's Navigation; createSession is passed too, for the owner's copy that adds it.
const owner = { createSession: () => {} } as object;
function nav(data: Directory, offline = false, current?: string) {
  return renderToStaticMarkup(<UIProvider><Navigation data={data} disabled={false} offline={offline} current={current}
    open={() => {}} createAgent={() => {}} {...owner}/></UIProvider>);
}
// A Sessions row: its button's markup, found by its visible label ("Session " + the last 8 characters).
function row(markup: string, sessionId: string) {
  const label = "Session " + sessionId.slice(-8);
  const found = markup.split(/<button\b/).find(part => part.includes(">" + label + "<"));
  return found;
}
// What the row's status says, and whether it is the badge or small text.
function status(markup: string, sessionId: string) {
  const r = row(markup, sessionId);
  assert.ok(r, "no Sessions row for " + sessionId);
  const badge = r.match(/<span[^>]*data-slot="badge"[^>]*>([^<]*)<\/span>/);
  if (badge) return { text: badge[1], badge: true };
  const small = r.match(/<small>([^<]*)<\/small>/);
  assert.ok(small, "no status in the row for " + sessionId);
  return { text: small[1], badge: false };
}

// ── The rules ───────────────────────────────────────────────────────────────────────────────────────────
await test("sessionStatus: idle is the event count, running is Working, offline wins over both", () => {
  assert.equal(sessionStatus(session("s", false, 3), false), "3 events");
  assert.equal(sessionStatus(session("s", false, 0), false), "0 events");
  assert.equal(sessionStatus(session("s", true, 3), false), "Working");
  assert.equal(sessionStatus(session("s", true, 3), true), "Offline");
  assert.equal(sessionStatus(session("s", false, 3), true), "Offline");
});

// ── The host's lifecycle, through the bridge ────────────────────────────────────────────────────────────
type Step = { running: boolean; events: number; want: string };
const turns = JSON.parse(readFileSync(resolve(import.meta.dir, "fixtures/session-status/turns.json"), "utf8")) as
  { sessionId: string; sequences: Record<string, Step[]> };
const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const host = { base: "http://127.0.0.1:4392", token: "owner_session_fixture_token" };
let reply: { sessions: unknown[]; agents: unknown[] } = { sessions: [], agents: [] };
const transport = (async (url: string, init: RequestInit) => {
  const path = new URL(new Request(url, init).url).pathname;
  if (path === "/agents") return Response.json(reply.agents);
  if (path === "/sessions") return Response.json({ sessions: reply.sessions });
  return Response.json({});
}) as never;
function ask(through = transport, cookie = "", store = new Sessions()) {
  return bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op: "directory", project: alpha!.id }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
      ...(cookie ? { cookie } : {}) },
  }), (() => { throw new Error("no events"); }) as never, async () => host, () => [alpha!], through, store);
}
async function directory() {
  const res = await ask();
  assert.equal(res.status, 200);
  return await res.json() as Directory;
}

await test("fixture sequences: a turn reads Working from start to its end; completion, failure and cancel clear it", async () => {
  assert.deepEqual(Object.keys(turns.sequences).sort(), ["cancelled", "completed", "failed", "queued-follow-up", "waiting-on-approval"]);
  for (const [name, steps] of Object.entries(turns.sequences)) {
    const seen: string[] = [];
    for (const step of steps) {
      reply = { sessions: [session(turns.sessionId, step.running, step.events)], agents: [] };
      const data = await directory();
      const listed = filterDirectory(data, "").sessions;
      assert.equal(listed.length, 1, name);
      seen.push(sessionStatus(listed[0]!, false));
      // The rendered row says the same, Working as the badge.
      const shown = status(nav(data), turns.sessionId);
      assert.deepEqual(shown, { text: step.want, badge: step.want === "Working" }, name);
    }
    assert.deepEqual(seen, steps.map(step => step.want), name);
  }
});

await test("on a host without the waiting field (before #2777), a turn waiting on a decision still reads Working", async () => {
  const waiting = turns.sequences["waiting-on-approval"]!;
  assert.ok(waiting.slice(0, -1).every(step => step.running && step.want === "Working"));
  // An older host's row: the 6 fields, no waiting (the legacy-omission case in session-waiting.test.tsx).
  assert.deepEqual(Object.keys(session("s", true)).sort(), ["events", "members", "role", "running", "sessionId", "streams"]);
});

await test("offline wins in the list: every row says Offline while the host is offline, then its own state again", () => {
  const data: Directory = { workers: [], sessions: [session("chat_0000000a", true), session("chat_0000000b", false, 9)] };
  for (const id of ["chat_0000000a", "chat_0000000b"]) assert.deepEqual(status(nav(data, true), id), { text: "Offline", badge: false });
  assert.deepEqual(status(nav(data), "chat_0000000a"), { text: "Working", badge: true });
  assert.deepEqual(status(nav(data), "chat_0000000b"), { text: "9 events", badge: false });
});

// ── Agents' sessions ────────────────────────────────────────────────────────────────────────────────────
const AGENT = "agent_main_0042";
await test("an agent's own session is never listed under Sessions while its worker is known, whatever either says", () => {
  for (const [running, state] of [[true, "working"], [true, "waiting_approval"], [false, "idle"]] as const) {
    const data: Directory = { workers: [worker(AGENT, running, activity(state))], sessions: [session(AGENT, running), session("chat_00000077", false, 2)] };
    assert.deepEqual(filterDirectory(data, "").sessions.map(s => s.sessionId), ["chat_00000077"]);
    const markup = nav(data);
    assert.equal(row(markup, AGENT), undefined, "agent session listed under Sessions");
    assert.deepEqual(status(markup, "chat_00000077"), { text: "2 events", badge: false });
  }
  // Filtering by text keeps the rule.
  const data: Directory = { workers: [worker(AGENT, true)], sessions: [session(AGENT, true)] };
  assert.deepEqual(filterDirectory(data, AGENT.slice(-8)).sessions, []);
});

await test("the owner's directory has every agent or fails whole, and so does a teammate's, read with their own bearer", async () => {
  reply = { sessions: [session(AGENT, true)], agents: { stopping: true } as never };
  assert.equal((await ask()).status, 503, "a stopping host's directory is an error, not sessions without workers");
  const failing = (async (url: string, init: RequestInit) => {
    const path = new URL(new Request(url, init).url).pathname;
    if (path === "/sessions") return Response.json({ sessions: [session(AGENT, true)] });
    return Response.json({ error: "unavailable" }, { status: 500 });
  }) as never;
  assert.notEqual((await ask(failing)).status, 200, "a failed /agents read fails the directory");
  // A teammate's directory (task 317) comes from the same two routes and never with the owner's token.
  const store = new Sessions();
  const member = store.create({ project: alpha!.id, base: host.base, token: "member_session_fixture_token", principal: "user:fixture", factories: ["software-factory"] });
  const bearers = new Set<string | null>();
  const counting = (async (url: string, init: RequestInit) => { bearers.add(new Headers(init.headers).get("authorization")); return (transport as unknown as typeof fetch)(url, init); }) as never;
  assert.equal((await ask(counting, "lxf_member=" + member.id, store)).status, 503, "the stopping host fails a teammate's directory too");
  assert.deepEqual([...bearers], ["Bearer member_session_fixture_token"]);
});

await test("empty-workers edge: a session with an agent's id shows only its own row, never that agent's activity", () => {
  // The navbar has seen this agent waiting on an approval (freshActivity keeps it per agentId)...
  assert.equal(workerStatus(worker(AGENT, true, activity("waiting_approval", "2026-12-14T20:10:00Z")), false), "Needs approval");
  // ...then a directory without that worker (its agent is no longer run by this host) lists the session.
  const running: Directory = { workers: [], sessions: [session(AGENT, true)] };
  assert.deepEqual(filterDirectory(running, "").sessions.map(s => s.sessionId), [AGENT]);
  assert.deepEqual(status(nav(running), AGENT), { text: "Working", badge: true });
  const idle: Directory = { workers: [], sessions: [session(AGENT, false, 12)] };
  assert.deepEqual(status(nav(idle), AGENT), { text: "12 events", badge: false });
  // Another worker's activity never reaches a session either.
  const other: Directory = { workers: [worker("agent_other_9", true, activity("waiting_answer"))], sessions: [session(AGENT, true)] };
  assert.deepEqual(status(nav(other), AGENT), { text: "Working", badge: true });
});

// ── Switching chats, and privacy ────────────────────────────────────────────────────────────────────────
await test("switching chats: each row keeps its own state, whichever chat is open, and the next poll updates only that row", () => {
  const A = "chat_aaaaaaaa", B = "chat_bbbbbbbb";
  const first: Directory = { workers: [], sessions: [session(A, true), session(B, false, 6)] };
  for (const current of [A, B, undefined]) {
    const markup = nav(first, false, current);
    assert.deepEqual(status(markup, A), { text: "Working", badge: true }, String(current));
    assert.deepEqual(status(markup, B), { text: "6 events", badge: false }, String(current));
  }
  const next: Directory = { workers: [], sessions: [session(A, false, 7), session(B, true, 7)] };
  const markup = nav(next, false, B);
  assert.deepEqual(status(markup, A), { text: "7 events", badge: false });
  assert.deepEqual(status(markup, B), { text: "Working", badge: true });
});

await test("no other row field reaches a label: a sentinel in any other field never renders", () => {
  const leaky = { ...session("chat_5e5e5e5e", true), title: SENTINEL, intent: SENTINEL, task: SENTINEL, prompt: SENTINEL, path: SENTINEL } as Session;
  assert.equal(sessionStatus(leaky, false), "Working");
  const markup = nav({ workers: [], sessions: [leaky, { ...leaky, sessionId: "chat_6f6f6f6f", running: false } as Session] });
  assert.ok(!markup.includes(SENTINEL), "a private field rendered");
  assert.deepEqual(status(markup, "chat_5e5e5e5e"), { text: "Working", badge: true });
  assert.deepEqual(status(markup, "chat_6f6f6f6f"), { text: "4 events", badge: false });
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
