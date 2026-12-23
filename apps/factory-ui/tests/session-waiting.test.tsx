// #2782 (for #1924): the Sessions list says when a running chat waits on this caller. The host's #2777
// contract (df6068d): a GET /sessions row MAY carry waiting "approval" | "answer", only while its main turn
// runs and waits on the caller, approval first; absent otherwise and on older hosts. Checked here: the 13
// host fixtures (byte-identical to packages/server's when present), each through the real bridge, the
// list filter, sessionStatus and the rendered Navigation; offline first; a wait clearing, cancelling and
// failing; switching chats; reconnecting; the bridge keeping `waiting` only when valid and running, and
// nothing else on a row changing; and no other field in a label. Synthetic data apart from the fixtures.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import Navigation from "../app/navigation";
import { UIProvider } from "../app/ui";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { filterDirectory, sessionStatus } from "../lib/activity";
import { sessionRow, type Directory, type Session, type Worker } from "../lib/protocol";

let passes = 0, failures = 0;
async function test(name: string, check: () => void | Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 10).join("\n   ")); }
}

// ── The fixtures ────────────────────────────────────────────────────────────────────────────────────────
// Every file in the copied directory is a case, so one more host fixture is one more file here plus its
// expected word in WANT below (the guard and every per-fixture test pick it up). These 13 must be present:
// df6068d's 12 and a0517b3's approval-with-branch (#2807: main's approval shows while a branch runs).
const REQUIRED = ["agent-session", "answer", "approval", "approval-with-branch", "both", "branch-wait", "cancelled", "cleared-after-answer",
  "idle-stale", "legacy-omission", "other-user", "running-no-wait", "turn-failed-while-waiting"];
const here = resolve(import.meta.dir, "fixtures/session-waiting");
const NAMES = readdirSync(here).filter(f => f.endsWith(".json")).map(f => f.slice(0, -5)).sort();
const packaged = resolve(import.meta.dir, "../../../packages/server/test/fixtures/session-waiting");
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, name + ".json"), "utf8")) as Session;
// Each fixture is one row with sessionId "<sessionId>"; a list gives each its own id.
const as = (name: string, sessionId: string) => ({ ...fixture(name), sessionId });

await test("the host fixtures are here, parse, and keep the contract's shape", () => {
  for (const name of REQUIRED) assert.ok(NAMES.includes(name), "missing fixture " + name);
  assert.equal(readdirSync(here).length, NAMES.length, "only .json fixtures in the directory");
  const keys = ["events", "members", "role", "running", "sessionId", "streams"];
  for (const name of NAMES) {
    const row = fixture(name);
    assert.deepEqual(Object.keys(row).filter(k => k !== "waiting").sort(), keys, name);
    if ("waiting" in row) assert.ok(row.running && (row.waiting === "approval" || row.waiting === "answer"), name + ": waiting only while running");
  }
});
if (existsSync(packaged)) {
  await test("each fixture is byte-identical to packages/server's (the host's own), file by file", () => {
    assert.deepEqual(readdirSync(packaged).filter(f => f.endsWith(".json")).sort(), NAMES.map(n => n + ".json").sort(), "the same files as the host");
    for (const n of NAMES) assert.ok(readFileSync(resolve(here, n + ".json")).equals(readFileSync(resolve(packaged, n + ".json"))), n + " differs");
  });
} else {
  console.log("SKIP fixture guard: packages/server/test/fixtures/session-waiting is not in this checkout (it comes with the #2777/#2807 host change, a0517b3 on df6068d)");
}

// ── The bridge ──────────────────────────────────────────────────────────────────────────────────────────
const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const host = { base: "http://127.0.0.1:4392", token: "owner_waiting_fixture_token" };
let reply: { sessions: unknown; agents: unknown[] } = { sessions: [], agents: [] };
const transport = (async (url: string, init: RequestInit) => {
  const path = new URL(new Request(url, init).url).pathname;
  if (path === "/agents") return Response.json(reply.agents);
  if (path === "/sessions") return Response.json({ sessions: reply.sessions });
  return Response.json({});
}) as never;
async function directory(sessions: unknown[], agents: unknown[] = []) {
  reply = { sessions, agents };
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op: "directory", project: alpha!.id }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  }), (() => { throw new Error("no events"); }) as never, async () => host, () => [alpha!], transport, new Sessions());
  assert.equal(res.status, 200);
  return await res.json() as Directory;
}

// ── The rendered list ───────────────────────────────────────────────────────────────────────────────────
const owner = { createSession: () => {} } as object;  // the owner's copy of Navigation also takes this
const nav = (data: Directory, offline = false, current?: string) => renderToStaticMarkup(<UIProvider>
  <Navigation data={data} disabled={false} offline={offline} current={current} open={() => {}} createAgent={() => {}} {...owner}/></UIProvider>);
function status(markup: string, sessionId: string) {
  const label = "Session " + sessionId.slice(-8);
  const row = markup.split(/<button\b/).find(part => part.includes(">" + label + "<"));
  assert.ok(row, "no Sessions row for " + sessionId);
  const badge = row.match(/<span[^>]*data-slot="badge"[^>]*>([^<]*)<\/span>/);
  if (badge) return { text: badge[1], badge: true };
  const small = row.match(/<small>([^<]*)<\/small>/);
  assert.ok(small, "no status in the row for " + sessionId);
  return { text: small[1], badge: false };
}
const listed = (markup: string, sessionId: string) => markup.includes(">Session " + sessionId.slice(-8) + "<");

// What each fixture reads as in the Sessions list (agent-session: when its agent isn't listed).
const WANT: Record<string, string> = {
  "approval-with-branch": "Needs approval", "running-no-wait": "Working", approval: "Needs approval", answer: "Needs your answer", both: "Needs approval",
  "other-user": "Working", "branch-wait": "Working", "cleared-after-answer": "Working", cancelled: "6 events",
  "turn-failed-while-waiting": "10 events", "agent-session": "Working", "legacy-omission": "Working", "idle-stale": "1 events",
};
await test("every fixture through the bridge, the list and the render: its word, badge while running, and the row unchanged", async () => {
  for (const name of NAMES) assert.ok(Object.hasOwn(WANT, name), "add the expected word for fixture " + name + " to WANT");
  // A wait is the word for its value; the host decides precedence (both → approval).
  for (const name of NAMES.filter(n => "waiting" in fixture(n)))
    assert.equal(WANT[name], fixture(name).waiting === "approval" ? "Needs approval" : "Needs your answer", name);
  for (const name of NAMES) {
    const id = "chat_fx_" + name.replace(/[^a-z]/g, "").slice(0, 10).padEnd(10, "x");
    const data = await directory([as(name, id)]);
    assert.deepEqual(data.sessions, [as(name, id)], name + ": the bridge changed a valid row");
    const rows = filterDirectory(data, "").sessions;
    assert.equal(sessionStatus(rows[0]!, false), WANT[name], name);
    assert.deepEqual(status(nav(data), id), { text: WANT[name], badge: fixture(name).running }, name);
  }
});

await test("approval wins: both pending arrives as approval and reads Needs approval", async () => {
  assert.equal(fixture("both").waiting, "approval");
  const data = await directory([as("both", "chat_both_0001")]);
  assert.deepEqual(status(nav(data), "chat_both_0001"), { text: "Needs approval", badge: true });
});

await test("an agent's own session is never listed while its worker is known, and carries no waiting anyway", async () => {
  const agentId = "agent_fx_0007";
  const agent = { name: "agent-fx", agentId, running: true, paused: false, description: "Fixture agent", queued: 0, interrupted: 0,
    failed: 0, mode: "on-demand", intervalMinutes: null, access: "coding" } as Worker;
  const data = await directory([as("agent-session", agentId), as("approval", "chat_other_0001")], [agent]);
  assert.ok(!("waiting" in data.sessions[0]!));
  const markup = nav(data);
  assert.ok(!listed(markup, agentId), "agent session listed under Sessions");
  assert.deepEqual(status(markup, "chat_other_0001"), { text: "Needs approval", badge: true });
});

await test("offline first: every fixture reads Offline, as small text, while the host is offline", async () => {
  for (const name of NAMES) {
    const id = "chat_off_" + name.replace(/[^a-z]/g, "").slice(0, 9).padEnd(9, "x");
    const data = await directory([as(name, id)]);
    assert.equal(sessionStatus(data.sessions[0]!, true), "Offline", name);
    assert.deepEqual(status(nav(data, true), id), { text: "Offline", badge: false }, name);
  }
});

await test("a wait ends: answered → Working, cancelled → events, failed → events (fixture rows poll by poll)", async () => {
  const id = "chat_seq_0001";
  const seen = async (...names: string[]) => {
    const out: string[] = [];
    for (const name of names) out.push(status(nav(await directory([as(name, id)])), id).text!);
    return out;
  };
  assert.deepEqual(await seen("running-no-wait", "answer", "cleared-after-answer"), ["Working", "Needs your answer", "Working"]);
  assert.deepEqual(await seen("approval", "cleared-after-answer"), ["Needs approval", "Working"]);
  assert.deepEqual(await seen("approval", "cancelled"), ["Needs approval", "6 events"]);
  assert.deepEqual(await seen("answer", "turn-failed-while-waiting"), ["Needs your answer", "10 events"]);
  // Waits the host doesn't attribute to this caller's main turn read Working, never a wait.
  assert.deepEqual(await seen("other-user", "branch-wait", "legacy-omission"), ["Working", "Working", "Working"]);
  // A branch running beside it doesn't hide main's approval (#2807), and a branch-only wait still never shows.
  assert.deepEqual(await seen("branch-wait", "approval-with-branch", "cleared-after-answer"), ["Working", "Needs approval", "Working"]);
  assert.deepEqual(await seen("idle-stale"), ["1 events"]);
});

await test("switching chats: each row keeps its own word whichever chat is open, and a poll changes only its own row", async () => {
  const A = "chat_aaaaaaaa", B = "chat_bbbbbbbb", C = "chat_cccccccc";
  const first = await directory([as("approval", A), as("answer", B), as("running-no-wait", C)]);
  for (const current of [A, B, C, undefined]) {
    const markup = nav(first, false, current);
    assert.deepEqual([status(markup, A).text, status(markup, B).text, status(markup, C).text],
      ["Needs approval", "Needs your answer", "Working"], String(current));
  }
  const next = await directory([as("cleared-after-answer", A), as("answer", B), as("approval", C)]);
  const markup = nav(next, false, A);
  assert.deepEqual([status(markup, A).text, status(markup, B).text, status(markup, C).text], ["Working", "Needs your answer", "Needs approval"]);
});

await test("reconnecting: offline then back, the words come from the fresh rows, not the ones before", async () => {
  const A = "chat_recon_0a", B = "chat_recon_0b";
  const before = await directory([as("approval", A), as("answer", B)]);
  // Offline keeps the last directory (usePoll keeps data and sets an error): every row says Offline.
  const off = nav(before, true);
  assert.deepEqual([status(off, A), status(off, B)], [{ text: "Offline", badge: false }, { text: "Offline", badge: false }]);
  const after = await directory([as("cleared-after-answer", A), as("turn-failed-while-waiting", B)]);
  const back = nav(after);
  assert.deepEqual([status(back, A), status(back, B)], [{ text: "Working", badge: true }, { text: "10 events", badge: false }]);
});

await test("the bridge keeps waiting only as approval or answer on a running row; anything else drops that key alone", async () => {
  const base = { ...fixture("running-no-wait"), sessionId: "chat_val_0001" };
  for (const waiting of [null, "Approval", "question", "", "approval ", 1, true, [], {}, ["approval"]]) {
    const [row] = (await directory([{ ...base, waiting }])).sessions;
    assert.deepEqual(row, base, "kept " + JSON.stringify(waiting));
  }
  for (const running of [false, "true", 1, null]) {
    const [row] = (await directory([{ ...base, running, waiting: "approval" }])).sessions;
    assert.deepEqual(row, { ...base, running }, "kept waiting with running " + JSON.stringify(running));
  }
  for (const waiting of ["approval", "answer"] as const) {
    assert.deepEqual((await directory([{ ...base, waiting }])).sessions, [{ ...base, waiting }]);
  }
  // Nothing else on a row changes: other keys pass as the host sent them, as before #2782.
  const extra = { ...base, waiting: "bogus", custom: "kept as before" };
  assert.deepEqual((await directory([extra])).sessions, [{ ...base, custom: "kept as before" }]);
  assert.equal(sessionRow(null), null);
  assert.equal(sessionRow("row"), "row");
  // sessionStatus also reads a wait only while running.
  assert.equal(sessionStatus({ running: false, events: 2, waiting: "approval" }, false), "2 events");
  assert.equal(sessionStatus({ running: true, events: 2, waiting: "bogus" as never }, false), "Working");
});

await test("no other field reaches a label: a sentinel in any other field never renders", async () => {
  const SENTINEL = "SENTINEL_WAITING_FIELD_5d1";
  const row = { ...as("approval", "chat_priv_0001"), tool: SENTINEL, question: SENTINEL, approvalId: SENTINEL, intent: SENTINEL };
  const data = await directory([row]);
  const markup = nav(data);
  assert.deepEqual(status(markup, "chat_priv_0001"), { text: "Needs approval", badge: true });
  assert.ok(!markup.includes(SENTINEL), "a private field rendered");
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
