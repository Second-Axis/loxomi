import assert from "node:assert/strict";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";

async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }

// Synthetic member-aware host (member contract, t253). No real lm, credentials or network.
const [alpha, beta] = projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta" }));
const OWNER_A = "owner_alpha_member_queue_fixture", OWNER_B = "owner_beta_member_queue_fixture";
const USER = "member_user_kabir_queue_fixture_01", ADMIN = "member_admin_mira_queue_fixture_01";
const ENROLL = { user: "enroll-user-kabir-1234", admin: "enroll-admin-mira-1234" };
const hosts: Record<string, { base: string; token: string }> = {
  [alpha.id]: { base: "http://127.0.0.1:4301", token: OWNER_A }, [beta.id]: { base: "http://127.0.0.1:4302", token: OWNER_B },
};
const lookup = async (p: { id: string }) => hosts[p.id]!;
const F = { factory: "software-factory" };

type Task = Record<string, unknown> & { id: number; revision: number; status: string };
type Call = { path: string; method: string; auth: string | null; body?: Record<string, unknown> };
const calls: Call[] = [];
let tasks: Task[] = [], capacity = "team", removed = false, keys = new Set<string>();
function reset() {
  calls.length = 0; capacity = "team"; removed = false; keys = new Set();
  tasks = [
    { id: 21, revision: 2, title: "Kabir's report", assignee: "frontend-lead", requester: { kind: "user", id: "user:kabir" },
      status: "blocked", urgency: "normal", tags: [], visibility: "private", owner: "user:kabir" },
    { id: 22, revision: 1, title: "Mira's private plan", assignee: "orchestrator", requester: { kind: "user", id: "user:mira" },
      status: "queued", urgency: "high", tags: ["plan"], visibility: "private", owner: "user:mira" },
  ];
}
const who = (auth: string | null) => auth === "Bearer " + USER ? "user:kabir" : auth === "Bearer " + ADMIN ? "user:mira" : null;
// The host decides visibility and caps. Kabir (User) sees his own task; Mira (admin) sees both.
const visible = (t: Task, p: string) => p === "user:mira" || t.owner === p;
function caps(t: Task, p: string) {
  const mine = t.owner === p, admin = p === "user:mira";
  return { canComment: mine || admin, canCancel: mine || admin, canRetry: mine, canEdit: mine || admin,
    canShare: admin, canReassign: false, canResolve: false, futureCap: true };
}
const view = (t: Task, p: string) => { const { owner: _o, ...rest } = t; return { ...rest, caps: caps(t, p), internalToken: OWNER_A }; };

async function transport(url: string, init: RequestInit) {
  const req = new Request(url, init);
  const u = new URL(req.url), method = req.method, auth = req.headers.get("authorization");
  const body = ["POST", "PATCH"].includes(method) ? await req.json() as Record<string, unknown> : undefined;
  calls.push({ path: u.pathname + u.search, method, auth, body });
  const ok = (v: unknown, status = 200) => Response.json(v, { status });
  const err = (status: number, code: string, extra = {}) => Response.json({ error: code + " (host detail)", code, ...extra }, { status });
  if (u.pathname === "/auth") {
    const code = (body as { identityToken: string }).identityToken;
    return code === ENROLL.user ? ok({ token: USER, principal: "user:kabir" })
      : code === ENROLL.admin ? ok({ token: ADMIN, principal: "user:mira" }) : err(401, "unauthenticated");
  }
  const p = who(auth);
  if (!p) return err(401, "unauthenticated");
  if (u.pathname === "/factories") return ok({ factories: [{ id: "software-factory", role: p === "user:mira" ? "admin" : "user" }] });
  const m = u.pathname.match(/^\/factories\/([^/]+)\/tasks(?:\/(\d+))?(\/messages)?$/);
  if (!m) return err(404, "not_routed");
  if (m[1] !== "software-factory" || (removed && p === "user:kabir")) return err(404, "factory_not_found");
  if (!m[2]) {
    if (method === "GET") return ok({ version: 1, viewer: { canCreate: capacity === "team", ...(capacity === "team" ? {} : { reason: "capacity_not_team" }) },
      workers: [{ id: "frontend-lead", name: "Frontend Lead" }, { id: "orchestrator", name: "Orchestrator" }],
      tasks: tasks.filter(t => visible(t, p)).map(t => view(t, p)) });
    if (capacity !== "team") return err(409, "capacity_not_team");
    if (keys.has(String(body!.requestKey))) return ok({ task: view(tasks.at(-1)!, p) });
    keys.add(String(body!.requestKey));
    const task: Task = { id: 30 + tasks.length, revision: 1, title: String(body!.title ?? "Derived"), assignee: body!.assignee,
      requester: { kind: "user", id: p }, status: "queued", urgency: "normal", tags: [], owner: p };
    tasks.push(task);
    return ok({ task: view(task, p) }, 201);
  }
  const task = tasks.find(t => t.id === Number(m[2]));
  if (!task || !visible(task, p)) return err(404, "task_not_found"); // hidden looks the same as missing
  if (m[3]) return capacity !== "team" ? err(409, "capacity_not_team") : ok({ activity: { id: 5 }, task: view(task, p) }, 201);
  if (method === "GET") return ok({ version: 1, task: view(task, p), request: { text: "Original text", author: { kind: "user", id: task.owner } },
    activity: [], result: null });
  if (body!.revision !== task.revision) return err(409, "conflict", { task: view(task, p) });
  Object.assign(task, { ...body, revision: task.revision + 1 });
  return ok({ task: view(task, p) });
}

const connect = () => { throw new Error("no sockets in member queue tests"); };
let store = new Sessions();
const texts: string[] = [];
async function run(op: string, extra: Record<string, unknown> = {}, cookie = "", project = alpha.id) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  }), connect, lookup, () => [alpha, beta], transport, store);
  const text = await res.text();
  texts.push(text, res.headers.getSetCookie().join("\n"));
  return { status: res.status, text, json: text ? JSON.parse(text) : null, cookies: res.headers.getSetCookie() };
}
async function signIn(code: string) {
  const r = await run("sign-in", { enrollmentToken: code });
  assert.equal(r.status, 200);
  calls.length = 0;
  return r.cookies.map(c => c.split(";")[0]).join("; ");
}
const patches = () => calls.filter(c => c.method === "PATCH");

await test("member queue ops reach the host only with the member's own bearer and exact fields", async () => {
  reset(); store = new Sessions();
  const kabir = await signIn(ENROLL.user);
  const board = await run("tasks", F, kabir);
  assert.equal(board.status, 200);
  assert.deepEqual(board.json.tasks.map((t: { id: number }) => t.id), [21], "only what the host returns");
  assert.deepEqual(board.json.tasks[0].caps, { canComment: true, canCancel: true, canRetry: true, canEdit: true,
    canShare: false, canReassign: false, canResolve: false }, "unknown caps are dropped; missing ones are false");
  assert.equal((await run("task", { ...F, id: 21 }, kabir)).json.request.text, "Original text");
  const made = await run("task-create", { ...F, request: "Check the build", title: "Build", assignee: "frontend-lead",
    urgency: "high", tags: ["ci"], requestKey: "ui_member000001" }, kabir);
  assert.equal(made.status, 200);
  assert.deepEqual(calls.at(-1)!.body, { request: "Check the build", requestKey: "ui_member000001", title: "Build",
    assignee: "frontend-lead", urgency: "high", tags: ["ci"] });
  assert.equal((await run("task-update", { ...F, id: 21, revision: 2, urgency: "urgent" }, kabir)).json.urgency, "urgent");
  assert.equal((await run("task-message", { ...F, id: 21, text: "Any news?", requestKey: "ui_member000002" }, kabir)).status, 200);
  assert.deepEqual(calls.at(-1)!.body, { text: "Any news?", requestKey: "ui_member000002" }, "members send no kind; notes are owner-only");
  assert.ok(calls.length >= 6);
  assert.ok(calls.every(c => c.auth === "Bearer " + USER), "never the owner bearer");
});

await test("caps decide each PATCH field before anything is forwarded", async () => {
  reset(); store = new Sessions();
  const kabir = await signIn(ENROLL.user), mira = await signIn(ENROLL.admin);
  for (const change of [{ assignee: "orchestrator" }, { status: "done" }, { needsOwner: true }, { visibility: "team" }, { status: "in_progress" }]) {
    calls.length = 0;
    const r = await run("task-update", { ...F, id: 21, revision: 2, ...change }, kabir);
    assert.equal(r.status, 403, JSON.stringify(change));
    assert.match(r.json.error, /can't make that change/);
    assert.equal(patches().length, 0, "denied before any PATCH");
  }
  const retry = await run("task-update", { ...F, id: 21, revision: 2, status: "queued" }, kabir);
  assert.equal(retry.json.status, "queued", "canRetry re-queues a blocked task");
  assert.equal((await run("task-update", { ...F, id: 21, revision: 3, status: "queued" }, kabir)).status, 403, "retry only from blocked or cancelled");
  assert.equal((await run("task-update", { ...F, id: 21, revision: 3, status: "cancelled" }, kabir)).json.status, "cancelled");
  assert.equal((await run("task-update", { ...F, id: 22, revision: 1, visibility: "team" }, mira)).json.visibility, "team", "admin can share");
  assert.equal((await run("task-update", { ...F, id: 22, revision: 2, assignee: "frontend-lead" }, mira)).status, 403, "admin can't reassign");
});

await test("member-only input rules: a listed assignee is required and links are refused, before any host call", async () => {
  reset(); store = new Sessions();
  const kabir = await signIn(ENROLL.user);
  for (const extra of [{}, { assignee: null }, { assignee: "frontend-lead", parent: 21 }, { assignee: "frontend-lead", related: [21] }])
    assert.equal((await run("task-create", { ...F, request: "x", requestKey: "ui_member000003", ...extra }, kabir)).status, 400, JSON.stringify(extra));
  assert.equal((await run("task-update", { ...F, id: 21, revision: 2, note: "x" }, kabir)).status, 400);
  assert.equal(calls.length, 0);
});

await test("hidden tasks read as unavailable and keep the session; conflicts return the current task", async () => {
  reset(); store = new Sessions();
  const kabir = await signIn(ENROLL.user);
  const hidden = await run("task", { ...F, id: 22 }, kabir);
  assert.deepEqual([hidden.status, hidden.json.gone], [200, true]);
  assert.doesNotMatch(hidden.text, /Mira's private plan/);
  assert.equal((await run("task-update", { ...F, id: 22, revision: 1, urgency: "low" }, kabir)).json.gone, true);
  assert.equal((await run("tasks", F, kabir)).status, 200, "session kept");
  tasks[0]!.revision = 9;
  const stale = await run("task-update", { ...F, id: 21, revision: 2, urgency: "low" }, kabir);
  assert.deepEqual([stale.status, stale.json.conflict, stale.json.task.revision], [200, true, 9]);
});

await test("another Factory or workspace is refused without a host call", async () => {
  reset(); store = new Sessions();
  const kabir = await signIn(ENROLL.user);
  const other = { factory: "other-factory" };
  const ops: [string, Record<string, unknown>][] = [["tasks", other], ["task", { ...other, id: 21 }],
    ["task-create", { ...other, request: "x", assignee: "frontend-lead", requestKey: "ui_member000004" }],
    ["task-update", { ...other, id: 21, revision: 2, urgency: "low" }],
    ["task-message", { ...other, id: 21, text: "x", requestKey: "ui_member000004" }]];
  for (const [op, args] of ops) assert.equal((await run(op, args, kabir)).status, 403, op);
  assert.equal((await run("tasks", F, kabir, beta.id)).status, 401);
  assert.equal(calls.length, 0);
});

await test("team capacity, removal and owner-only ops are explicit and never fall back to the owner", async () => {
  reset(); store = new Sessions();
  const kabir = await signIn(ENROLL.user);
  capacity = "personal";
  const board = await run("tasks", F, kabir);
  assert.deepEqual([board.json.canCreate, board.json.reason], [false, "capacity_not_team"]);
  const blocked = await run("task-create", { ...F, request: "x", assignee: "frontend-lead", requestKey: "ui_member000005" }, kabir);
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /isn't on team capacity/);
  assert.equal((await run("task-message", { ...F, id: 21, text: "x", requestKey: "ui_member000006" }, kabir)).status, 409);
  calls.length = 0;
  for (const op of ["new", "create", "configure", "stop", "steer", "branch", "merge", "model", "effort", "session-effort", "effort-choice", "resolve", "approvals", "approval-decide", "monitors", "host-stats"])
    assert.equal((await run(op, { session: "s", text: "x" }, kabir)).status, 403, op);
  assert.equal(calls.length, 0, "owner ops never reach the host for a member");
  capacity = "team"; removed = true;
  const gone = await run("tasks", F, kabir);
  assert.equal(gone.status, 401, "factory_not_found drops the member session");
  calls.length = 0;
  assert.equal((await run("tasks", F, kabir)).status, 401);
  assert.equal(calls.length, 0, "the dropped session makes no further host calls");
});

await test("redaction holds across every member queue response and cookie", async () => {
  for (const secret of [USER, ADMIN, OWNER_A, OWNER_B, ENROLL.user, ENROLL.admin])
    assert.ok(texts.every(t => !t.includes(secret)), "leaked " + secret.slice(0, 12));
});
