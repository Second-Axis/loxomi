import assert from "node:assert/strict";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import fixture from "./fixtures/queue.json";

async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }

// Synthetic hosts only: no real lm, credentials or network.
const [alpha, beta] = projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta" }));
const OWNER_A = "owner_alpha_queue_fixture", OWNER_B = "owner_beta_queue_fixture";
const MEMBER = "member_bearer_queue_fixture_0001", ENROLL = "enroll-queue-fixture-1234";
const hosts: Record<string, { base: string; token: string }> = {
  [alpha.id]: { base: "http://127.0.0.1:4201", token: OWNER_A },
  [beta.id]: { base: "http://127.0.0.1:4202", token: OWNER_B },
};
const lookup = async (p: { id: string }) => hosts[p.id]!;

type Task = Record<string, unknown> & { id: number; revision: number };
type Call = { port: string; path: string; method: string; auth: string | null; body?: Record<string, unknown> };
const calls: Call[] = [];
let tasks: Record<string, Task[]> = {};
let keys: Record<string, { body: string; id: number }> = {};
function reset() {
  calls.length = 0;
  keys = {};
  tasks = {
    "4201": [fixture.normal, fixture.hard, fixture.unknownStatus, fixture.done].map(t => structuredClone(t) as Task),
    "4202": [{ ...structuredClone(fixture.hard), id: 77, title: "Beta only" } as Task],
  };
}

async function transport(url: string, init: RequestInit) {
  const req = new Request(url, init);
  const u = new URL(req.url), method = req.method, auth = req.headers.get("authorization");
  const body = ["POST", "PATCH"].includes(method) ? await req.json() as Record<string, unknown> : undefined;
  calls.push({ port: u.port, path: u.pathname + u.search, method, auth, body });
  const ok = (v: unknown, status = 200) => Response.json(v, { status });
  const err = (status: number, code: string) => Response.json({ error: code + " from host", code }, { status });
  if (u.pathname === "/auth") return ok({ token: MEMBER, principal: "user:kabir", expiresAt: Date.now() + 3600_000 });
  if (auth === "Bearer " + MEMBER && u.pathname === "/factories") return ok({ factories: [{ id: "software-factory", role: "user" }] });
  const owner = (u.port === "4201" && auth === "Bearer " + OWNER_A) || (u.port === "4202" && auth === "Bearer " + OWNER_B)
    || (u.port === "4203" && auth === "Bearer " + OWNER_A);
  if (!owner) return err(401, "unauthenticated");
  if (u.port === "4203") return new Response("Not found", { status: 404 }); // older host
  const m = u.pathname.match(/^\/factories\/([^/]+)\/tasks(?:\/(\d+))?(\/messages)?$/);
  if (!m) return err(404, "not_routed");
  if (m[1] === "locked") return err(403, "forbidden");
  if (m[1] !== "software-factory") return err(404, "factory_not_found");
  const list = tasks[u.port]!;
  if (!m[2]) {
    if (method === "GET") {
      const scope = u.searchParams.get("scope");
      const shown = list.filter(t => scope === "all" || !["done", "cancelled"].includes(t.status as string));
      return ok({ version: 1, viewer: { canCreate: true, canEdit: true }, workers: fixture.workers, tasks: shown, secret: OWNER_A });
    }
    const key = String(body!.requestKey), signature = JSON.stringify({ ...body, requestKey: undefined });
    if (keys[key]) return keys[key].body === signature ? ok({ task: list.find(t => t.id === keys[key]!.id) }) : err(409, "conflict");
    const task: Task = { id: 100 + list.length, revision: 1, title: body!.title ?? "Derived", status: "queued",
      requester: { kind: "user", id: "aakash" }, assignee: body!.assignee ?? null, urgency: body!.urgency ?? "normal",
      tags: body!.tags ?? [], parent: body!.parent ?? null, children: [], related: [] };
    list.push(task);
    keys[key] = { body: signature, id: task.id };
    return ok({ task }, 201);
  }
  const task = list.find(t => t.id === Number(m[2]));
  if (!task) return err(404, "task_not_found");
  if (m[3]) return ok({ activity: { id: 9, kind: "note" }, task: { ...task, revision: task.revision + 1 } }, 201);
  if (method === "GET") return ok({ version: 1, task, ...fixture.detail });
  if (body!.revision !== task.revision) return Response.json({ error: "stale", code: "conflict", task }, { status: 409 });
  Object.assign(task, { ...body, revision: task.revision + 1 });
  return ok({ task });
}

const connect = () => { throw new Error("no sockets in queue tests"); };
let store = new Sessions();
async function run(op: string, extra: Record<string, unknown> = {}, cookie = "", project = alpha.id) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  }), connect, lookup, () => [alpha, beta], transport, store);
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null, cookies: res.headers.getSetCookie() };
}
const F = { factory: "software-factory" };
const last = () => calls[calls.length - 1]!;

await test("board reads the Factory-scoped route with the owner bearer and decodes v1.1 without inventing state", async () => {
  reset();
  const r = await run("tasks", F);
  assert.equal(r.status, 200);
  assert.deepEqual(last(), { port: "4201", path: "/factories/software-factory/tasks?scope=open", method: "GET", auth: "Bearer " + OWNER_A, body: undefined });
  assert.equal(r.json.access, "ready");
  assert.equal(r.json.canEdit, true);
  assert.deepEqual(r.json.tasks.map((t: { id: number }) => t.id), [12, 13, 14]);
  const odd = r.json.tasks.find((t: { id: number }) => t.id === 14);
  assert.equal(odd.status, "awaiting_vendor", "unknown status is kept raw");
  assert.equal(odd.urgency, "normal");
  assert.equal(odd.title, "Task 14");
  assert.deepEqual(odd.tags, ["ops"]);
  assert.equal(r.json.tasks[0].active, true);
  assert.deepEqual(r.json.workers[2], { id: "ci-management", name: "CI Lead" }, "missing live state stays unknown");
  assert.equal(r.json.workers[0].running, true);
  assert.doesNotMatch(r.text, new RegExp(OWNER_A), "no host token or unknown field passes through");
  await run("tasks", { ...F, scope: "all" });
  assert.match(last().path, /scope=all$/);
});

await test("older hosts, wrong Factories and forbidden principals get explicit states, not an empty queue", async () => {
  reset();
  hosts[alpha.id]!.base = "http://127.0.0.1:4203";
  const old = await run("tasks", F);
  hosts[alpha.id]!.base = "http://127.0.0.1:4201";
  assert.equal(old.status, 200);
  assert.equal(old.json.access, "unsupported");
  assert.equal((await run("tasks", { factory: "other" })).json.access, "forbidden");
  assert.equal((await run("tasks", { factory: "locked" })).json.access, "forbidden");
  const gone = await run("task", { ...F, id: 404 });
  assert.equal(gone.status, 200);
  assert.equal(gone.json.gone, true, "a hidden or missing task is a state, not a failure");
  assert.match(gone.json.message, /isn't available to you/);
});

await test("create sends the verbatim request once; a replayed key returns the same task, an edited body conflicts", async () => {
  reset();
  const draft = { ...F, request: "Rotate the staging key.\nKeep prod.", title: "Rotate key", assignee: "orchestrator",
    urgency: "urgent", tags: ["ops"], parent: 12, requestKey: "ui_0123456789ab" }; // gitleaks:allow (fake test fixture)
  const first = await run("task-create", draft);
  assert.equal(first.status, 200);
  assert.equal(last().method, "POST");
  assert.deepEqual(last().body, { request: draft.request, requestKey: draft.requestKey, title: "Rotate key",
    assignee: "orchestrator", urgency: "urgent", tags: ["ops"], parent: 12 });
  const again = await run("task-create", draft);
  assert.equal(again.json.id, first.json.id, "double submit is the same task");
  assert.equal(tasks["4201"]!.length, 5);
  const edited = await run("task-create", { ...draft, request: "Different" });
  assert.equal(edited.status, 409);
  const unassigned = await run("task-create", { ...F, request: "No owner yet", assignee: null, requestKey: "ui_unassigned1" });
  assert.equal(unassigned.json.assignee, null);
});

await test("updates PATCH with the expected revision; a repeated or stale update is a conflict, not an overwrite", async () => {
  reset();
  const r = await run("task-update", { ...F, id: 12, revision: 3, status: "in_review", assignee: null, needsOwner: true });
  assert.equal(r.status, 200);
  assert.equal(last().method, "PATCH");
  assert.equal(last().path, "/factories/software-factory/tasks/12");
  assert.deepEqual(last().body, { revision: 3, status: "in_review", assignee: null, needsOwner: true });
  assert.equal(r.json.revision, 4);
  const repeat = await run("task-update", { ...F, id: 12, revision: 3, status: "done" });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.json.conflict, true);
  assert.match(repeat.json.message, /Someone else changed this task/);
  assert.deepEqual([repeat.json.task.revision, repeat.json.task.status], [4, "in_review"], "the current task comes back for Apply again");
  assert.equal(tasks["4201"]![0]!.status, "in_review", "the stale write did not land");
  const note = await run("task-message", { ...F, id: 12, text: "Checked SSO config", requestKey: "ui_note00000001" });
  assert.equal(note.status, 200);
  assert.deepEqual(last().body, { text: "Checked SSO config", requestKey: "ui_note00000001" }, "a reply, not a note that wakes nobody (task 394)");
});

await test("invalid queue input is rejected before any host call", async () => {
  reset();
  const bad: [string, Record<string, unknown>][] = [
    ["tasks", { factory: "../agents" }], ["tasks", { ...F, scope: "everything" }], ["tasks", { ...F, extra: 1 }],
    ["task-create", { ...F, request: " ", requestKey: "ui_0123456789ab" }], ["task-create", { ...F, request: "x" }], // gitleaks:allow (fake test fixture)
    ["task-create", { ...F, request: "x", requestKey: "ui_0123456789ab", urgency: "asap" }], // gitleaks:allow (fake test fixture)
    ["task-update", { ...F, id: 12, revision: 3 }], ["task-update", { ...F, id: 12, revision: 3, status: "finished" }],
    ["task-update", { ...F, id: -1, revision: 3, status: "done" }], ["task-update", { ...F, id: 12, status: "done" }],
    ["task-message", { ...F, id: 12, text: "hi" }], ["task", { ...F, id: "12/../../agents" }],
  ];
  for (const [op, args] of bad) assert.equal((await run(op, args)).status, 400, op + " " + JSON.stringify(args));
  assert.equal(calls.length, 0);
});

await test("switching workspaces keeps each Factory's queue on its own host and bearer", async () => {
  reset();
  const a = await run("tasks", F), b = await run("tasks", F, "", beta.id);
  assert.deepEqual(b.json.tasks.map((t: { id: number }) => t.id), [77]);
  assert.ok(!a.json.tasks.some((t: { id: number }) => t.id === 77));
  assert.deepEqual(calls.map(c => [c.port, c.auth]), [["4201", "Bearer " + OWNER_A], ["4202", "Bearer " + OWNER_B]]);
  const cross = await run("task-update", { ...F, id: 77, revision: 1, status: "done" });
  assert.equal(cross.json.gone, true, "a task id from another workspace isn't reachable here");
});
