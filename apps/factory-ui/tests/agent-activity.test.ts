// #2653 (for #1924/#1903; Aakash: "the working tag is displaying wrong on the navbar; some of these agents
// are not working but still see the text"). The #2320 contract (queue-runtime 4b95e73): owner /agents rows
// carry activity {state, tool?, since, at} and the queued split. Checked here: the contract fixtures are the
// host's own (byte-identical when packages/cli has them), the bridge keeps only valid values and members
// never get them, the navbar's word for every state with the fallback and the out-of-order guard, and the
// hidden turn's line rules. Synthetic data only; the fixtures are the contract's.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { agentActivity, hostCount, type AgentActivity, type Directory, type Worker } from "../lib/protocol";
import { THINKING, activityLine, freshActivity, hiddenTurn, streamActivity, toolPhrase, workerStatus, type TurnState } from "../lib/activity";

let passes = 0, failures = 0;
async function test(name: string, check: () => void | Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 10).join("\n   ")); }
}

// ── The fixtures ────────────────────────────────────────────────────────────────────────────────────────
const NAMES = ["working", "working-shell", "waiting-approval", "waiting-answer", "idle", "offline", "member-absent", "queued-split"];
const here = resolve(import.meta.dir, "fixtures/agent-activity");
const packaged = resolve(import.meta.dir, "../../../packages/cli/test/fixtures/agent-activity");
type Row = { name: string; running: boolean; queued: number; queuedMessages?: number; queuedNotices?: number; activity?: AgentActivity };
const fixture = (n: string) => JSON.parse(readFileSync(resolve(here, n + ".json"), "utf8")) as Row;

await test("the 8 contract fixtures are here and parse", () => {
  for (const n of NAMES) assert.ok(existsSync(resolve(here, n + ".json")), n);
  assert.equal(fixture("working-shell").activity?.tool, "shell");
  assert.equal(fixture("queued-split").queuedNotices, 12);
});
if (existsSync(packaged)) {
  await test("the fixtures are byte-identical to packages/cli's (the host's own)", () => {
    for (const n of NAMES) assert.ok(readFileSync(resolve(here, n + ".json")).equals(readFileSync(resolve(packaged, n + ".json"))), n + " differs");
  });
} else {
  console.log("SKIP fixture guard: packages/cli/test/fixtures/agent-activity is not in this checkout (it comes with the #2320 contract, queue-runtime 4b95e73)");
}

// ── The bridge ──────────────────────────────────────────────────────────────────────────────────────────
const SENTINEL = "SENTINEL_ROW_FIELD_4f1";
const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const owner = { base: "http://127.0.0.1:4392", token: "owner_activity_fixture_token" };
let agents: unknown[] = [];
const hostCalls: string[] = [];
const transport = (async (url: string, init: RequestInit) => {
  const path = new URL(new Request(url, init).url).pathname;
  hostCalls.push(path);
  if (path === "/agents") return Response.json(agents);
  if (path === "/sessions") return Response.json({ sessions: [] });
  return Response.json({});
}) as never;
async function run(op: string, cookie = "", store = new Sessions()) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project: alpha!.id }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  }), (() => { throw new Error("no events"); }) as never, async () => owner, () => [alpha!], transport, store);
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Directory };
}
const row = (r: Partial<Row> & Record<string, unknown>, i = 0) => ({ agentId: "a_" + i, paused: false, description: "Fixture agent",
  interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "coding", name: "agent-" + i, running: false, queued: 0, ...r });

await test("bridge: each fixture row passes activity and the queued split through as the host sent them", async () => {
  agents = NAMES.map((n, i) => row(fixture(n), i));
  const { status, json } = await run("directory");
  assert.equal(status, 200);
  NAMES.forEach((n, i) => {
    const f = fixture(n), w = json.workers[i]!;
    assert.deepEqual(w.activity, f.activity, n + " activity");
    assert.equal(w.queuedMessages, f.queuedMessages, n + " queuedMessages");
    assert.equal(w.queuedNotices, f.queuedNotices, n + " queuedNotices");
    assert.equal(w.queued, f.queued, n + " queued stays the total");
  });
  const absent = json.workers[NAMES.indexOf("member-absent")]!;
  for (const key of ["activity", "queuedMessages", "queuedNotices"]) assert.ok(!(key in absent), "member-absent has no " + key);
});

await test("bridge: invalid enums, a tool outside working, bad dates and bad counts are dropped; nothing else from the row is kept", async () => {
  const ok = { since: "2026-12-14T19:00:00.000Z", at: "2026-12-14T19:00:05.000Z" };
  const bad: [string, unknown][] = [
    ["unknown state", { state: "busy", ...ok }],
    ["tool outside the enum", { state: "working", tool: "bash", ...ok }],
    ["tool while idle", { state: "idle", tool: "shell", ...ok }],
    ["tool while waiting on approval", { state: "waiting_approval", tool: "read", ...ok }],
    ["since not ISO", { state: "idle", since: "yesterday", at: ok.at }],
    ["at date only", { state: "idle", since: ok.since, at: "2026-12-14" }],
    ["at impossible", { state: "idle", since: ok.since, at: "2026-13-45T00:00:00Z" }],
    ["at a number", { state: "idle", since: ok.since, at: 1765738805000 }],
    ["missing at", { state: "idle", since: ok.since }],
    ["an array", [{ state: "idle", ...ok }]],
    ["a string", "working"],
    ["null", null],
  ];
  agents = bad.map(([, activity], i) => row({ running: true, activity }, i));
  let r = await run("directory");
  bad.forEach(([name], i) => assert.ok(!("activity" in r.json.workers[i]!), name + " must be dropped"));
  // Counts: only non-negative safe integers.
  const counts: unknown[] = [-1, 1.5, "3", 2 ** 60, null, true];
  agents = counts.map((c, i) => row({ queuedMessages: c, queuedNotices: c }, i));
  r = await run("directory");
  counts.forEach((c, i) => {
    assert.ok(!("queuedMessages" in r.json.workers[i]!) && !("queuedNotices" in r.json.workers[i]!), JSON.stringify(c) + " must be dropped");
  });
  agents = [row({ queuedMessages: 0, queuedNotices: 7 })];
  r = await run("directory");
  assert.equal(r.json.workers[0]!.queuedMessages, 0);
  assert.equal(r.json.workers[0]!.queuedNotices, 7);
  // A valid activity carrying extra fields keeps only its four; extra row fields never pass.
  agents = [row({ running: true, currentTask: SENTINEL, prompt: SENTINEL,
    activity: { state: "working", tool: "edit", ...ok, task: SENTINEL, intent: SENTINEL, path: SENTINEL, title: SENTINEL } })];
  r = await run("directory");
  assert.deepEqual(r.json.workers[0]!.activity, { state: "working", tool: "edit", ...ok });
  assert.ok(!r.text.includes(SENTINEL), "no sentinel anywhere in the response");
});

await test("bridge: a job keeps only its task, title and valid steps, and a malformed job is dropped", async () => {
  const at = "2026-12-14T19:00:05.000Z", job = { task: 7, title: "Fix the login page", steps: [{ at, text: "Reading the logs" }] };
  agents = [row({ general: true, job: { ...job, brief: SENTINEL, steps: [{ at, text: "Reading the logs", input: SENTINEL }, { at: "today", text: SENTINEL }, { at }, null] } }),
    ...[{ ...job, task: "7" }, { ...job, title: " " }, "job", null, [job]].map((bad, i) => row({ general: "yes", job: bad }, i + 1))];
  const r = await run("directory");
  assert.deepEqual(r.json.workers[0]!.job, job);
  assert.equal(r.json.workers[0]!.general, true);
  for (const w of r.json.workers.slice(1)) assert.ok(!("job" in w) && !("general" in w), JSON.stringify(w));
  assert.ok(!r.text.includes(SENTINEL));
});

await test("bridge: an agent's name and its job title pass, bounded, and a malformed one is dropped", async () => {
  agents = [row({ label: " Heron ", general: true, jobTitle: "Fix the login page", jobOpen: true }), row({ label: "L".repeat(500), jobTitle: "T".repeat(500), jobOpen: "yes" }, 1),
    row({ label: 7, jobTitle: { text: SENTINEL }, jobOpen: true }, 2), row({ label: " ", jobTitle: " ", jobOpen: true }, 3)];
  const r = await run("directory");
  const [good, long, ...bad] = r.json.workers as { label?: string; jobTitle?: string; jobOpen?: true }[];
  assert.deepEqual([good!.label, good!.jobTitle, good!.jobOpen], ["Heron", "Fix the login page", true]);
  assert.deepEqual([long!.label!.length, long!.jobTitle!.length, long!.jobOpen], [80, 200, undefined]);
  for (const w of bad) assert.ok(!("label" in w) && !("jobTitle" in w) && !("jobOpen" in w), JSON.stringify(w));
  assert.ok(!r.text.includes(SENTINEL));
});

// Task 317: a teammate sees who the agents are and whether they work, on their own bearer. The host narrows the row;
// the bridge narrows it again, so a host that sent more would still not show a teammate the owner's settings.
await test("bridge: a teammate's directory keeps names and activity only, and is read with their own bearer", async () => {
  agents = [row({ ...fixture("working-shell"), label: "Heron", general: true, jobTitle: SENTINEL, jobOpen: true })];
  const store = new Sessions();
  const member = store.create({ project: alpha!.id, base: owner.base, token: "member_activity_fixture_token", principal: "user:kabir", factories: ["software-factory"] });
  const before = hostCalls.length;
  const r = await run("directory", "lxf_member=" + member.id, store);
  assert.equal(r.status, 200);
  const [seen] = JSON.parse(r.text).workers;
  for (const key of Object.keys(seen)) assert.ok(["name", "agentId", "description", "running", "paused", "activity", "general", "label"].includes(key), key);
  assert.equal(seen.label, "Heron");
  assert.ok(!r.text.includes(SENTINEL), "no job title");
  assert.equal(seen.activity.state, "working");
  assert.ok(hostCalls.length > before);
});

await test("validators: agentActivity and hostCount on their own", () => {
  assert.deepEqual(agentActivity(fixture("working-shell").activity), fixture("working-shell").activity);
  assert.equal(agentActivity({ state: "working", tool: "shell", since: "2026-12-14T19:00:00+01:00", at: "2026-12-14T19:00:05Z" })?.tool, "shell");
  assert.equal(agentActivity({ state: "working", tool: undefined, since: "2026-12-14T19:00:00Z", at: "2026-12-14T19:00:05Z" })?.state, "working");
  assert.equal(hostCount(0), 0);
  assert.equal(hostCount(-0.5), undefined);
});

// ── The navbar ──────────────────────────────────────────────────────────────────────────────────────────
let id = 0;
const agent = (r: Partial<Worker> & Record<string, unknown>): Worker => ({ ...row({}, 0), agentId: "nav_" + ++id, ...r } as unknown as Worker);
await test("navbar: every fixture state, with the fallback for rows without activity", () => {
  const want: Record<string, string> = { working: "Working", "working-shell": "Working", "waiting-approval": "Needs approval",
    "waiting-answer": "Needs your answer", idle: "Idle", offline: "Offline", "member-absent": "Idle", "queued-split": "Working" };
  for (const n of NAMES) assert.equal(workerStatus(agent(fixture(n) as unknown as Worker), false), want[n], n);
  // offline and paused: Paused.
  assert.equal(workerStatus(agent({ ...fixture("offline"), paused: true } as unknown as Worker), false), "Paused");
  // member-absent falls back to running.
  assert.equal(workerStatus(agent({ ...fixture("member-absent"), running: true } as unknown as Worker), false), "Working");
  assert.equal(workerStatus(agent({ ...fixture("member-absent"), running: true, waitingApproval: 1 } as unknown as Worker), false), "Needs approval");
  assert.equal(workerStatus(agent({ ...fixture("member-absent"), paused: true } as unknown as Worker), false), "Paused");
  // activity is the word even when running says otherwise (the point of #2320).
  assert.equal(workerStatus(agent({ ...fixture("idle"), running: true } as unknown as Worker), false), "Idle");
});
await test("navbar: the host-offline flag wins over every activity", () => {
  for (const n of NAMES) assert.equal(workerStatus(agent(fixture(n) as unknown as Worker), true), "Offline", n);
});
await test("navbar: an out-of-order poll with an older `at` never replaces a newer one for the same agent", () => {
  const at = (s: number) => "2026-12-14T19:00:" + String(s).padStart(2, "0") + ".000Z";
  const same = { agentId: "nav_order" } as const;
  const w = (state: AgentActivity["state"], s: number) => agent({ ...same, running: false, activity: { state, since: at(0), at: at(s) } });
  assert.equal(workerStatus(w("working", 10), false), "Working");
  assert.equal(workerStatus(w("idle", 5), false), "Working", "older idle ignored");
  assert.equal(freshActivity(w("idle", 5))?.at, at(10));
  assert.equal(workerStatus(w("waiting_answer", 10), false), "Needs your answer", "same `at`: the latest row read wins");
  assert.equal(workerStatus(w("idle", 15), false), "Idle", "newer idle taken");
  // Another agent is unaffected.
  assert.equal(workerStatus(agent({ agentId: "nav_other", activity: { state: "working", since: at(0), at: at(1) } }), false), "Working");
});

// ── The hidden turn's line ──────────────────────────────────────────────────────────────────────────────
const quiet: TurnState = { label: THINKING, calls: [], waiting: false, ended: null, shown: false };
const act = (state: AgentActivity["state"], tool?: AgentActivity["tool"]): AgentActivity => ({ state, ...(tool ? { tool } : {}), since: "2026-12-14T19:00:00Z", at: "2026-12-14T19:00:05Z" });
await test("hidden turn: each tool category's fixed phrase; Thinking… with no tool; no line while waiting, idle or offline", () => {
  const phrases: Record<string, string> = { read: "Reading files", edit: "Editing files", shell: "Running a command", web: "Searching the web",
    git: "Working with Git", queue: "Updating the Queue", other: "Working…" };
  assert.deepEqual(toolPhrase, phrases);
  for (const [tool, phrase] of Object.entries(phrases)) {
    const t = hiddenTurn(quiet, false, act("working", tool as AgentActivity["tool"]));
    assert.deepEqual([t.running, t.turn.label], [true, phrase], tool);
  }
  assert.deepEqual([hiddenTurn(quiet, false, act("working")).running, hiddenTurn(quiet, false, act("working")).turn.label], [true, THINKING]);
  for (const state of ["waiting_approval", "waiting_answer", "idle", "offline"] as const)
    assert.equal(hiddenTurn(quiet, true, act(state)).running, false, state + ": no line even though running says true");
  // Without activity (an older host, or the Loxomi chat), running as before.
  assert.deepEqual(hiddenTurn(quiet, true, undefined), { turn: quiet, running: true });
  // An unexpected tool (never from the bridge) reads as the generic phrase, never itself.
  assert.equal(hiddenTurn(quiet, false, { ...act("working"), tool: SENTINEL as never }).turn.label, "Working…");
});
await test("hidden turn: a turn the events show keeps its own line from its events", () => {
  const ev = (n: number, kind: string, payload: unknown) => ({ sessionId: "s", id: "e" + n, ts: "2026-12-14T19:00:0" + n + "Z", kind, payload,
    author: kind === "message.user" ? { kind: "user", id: "owner" } : { kind: "agent", id: "main" } });
  const pub = streamActivity([ev(1, "message.user", "Fixture question"), ev(2, "tool.call", { tool: "read", callId: "c1", intent: "Reading the notes" })], "s", "main").turn;
  assert.equal(pub.shown, true);
  const t = hiddenTurn(pub, true, act("working", "web"));
  assert.deepEqual([t.running, t.turn.label], [true, "Read · Reading the notes"]);
  // The shown flag: none before any event, set by a turn's events, cleared by its completion.
  assert.equal(streamActivity([], "s", "main").turn.shown, false);
  assert.equal(streamActivity([ev(1, "message.user", "q"), ev(2, "message.agent", "a"), ev(3, "turn.completed", {})], "s", "main").turn.shown, false);
  assert.equal(streamActivity([ev(1, "message.user", "q"), ev(2, "message.agent", "a")], "s", "main").turn.shown, true);
  // A private turn's decisions stay visible, but they alone aren't a turn under way in these events: once
  // answered, its activity still describes it. While one is open, waiting keeps the line off either way.
  const done = [ev(1, "message.user", "q"), ev(2, "turn.completed", {})];
  const open = streamActivity([...done, ev(3, "approval.requested", { approvalId: "p1" })], "s", "main").turn;
  assert.deepEqual([open.shown, open.waiting], [false, true]);
  assert.equal(activityLine(hiddenTurn(open, true, act("working", "web")).turn, true, "e2"), null, "open approval: no line");
  const answered = streamActivity([...done, ev(3, "approval.requested", { approvalId: "p1" }), ev(4, "approval.resolved", { approvalId: "p1" }),
    ev(5, "question.asked", { id: "q1" }), ev(6, "question.answered", { id: "q1" })], "s", "main").turn;
  assert.deepEqual([answered.shown, answered.waiting], [false, false]);
  const after = hiddenTurn(answered, false, act("working", "web"));
  assert.equal(activityLine(after.turn, after.running, "e2"), "Searching the web");
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
