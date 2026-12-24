// Questions agents have open for a person (tasks 394 and 874): decoding and the bridge, against a synthetic host.
// A teammate reads and answers with their own sign-in, never with the owner's. The host decides which questions are theirs.
import assert from "node:assert/strict";
import { bridge } from "./as-owner"; // bridge() with the owner's key
import { asksFor, decodeAsk, decodeAsks, type Ask } from "../lib/asks";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { sendReply, newDraft } from "../app/tasks/actions";
import { describe } from "../app/tasks/detail";
import { decodeDetail, decodeTask } from "../lib/tasks";

async function test(name: string, check: () => Promise<void> | void) { await check(); console.log("PASS", name); }

const ID = "01M9QASKTASK00000000000001";
const raw = (over: Record<string, unknown> = {}) => ({ id: ID, task: 12, kind: "step", action: "Make the repository public", changes: "Anyone can read the code",
  canUndo: false, answers: ["Approve", "Deny"], by: { kind: "agent", id: "backend-lead" }, worker: "backend-lead", at: "2026-12-23T18:00:00.000Z",
  state: "open", secret: "never", ...over });

await test("an ask decodes whole or not at all, and decoding the bridge's answer again changes nothing", () => {
  const ask = decodeAsk(raw({ startedBy: "kabir" }))!;
  assert.deepEqual(ask, { id: ID, task: 12, kind: "step", action: "Make the repository public", changes: "Anyone can read the code", canUndo: false,
    answers: ["Approve", "Deny"], by: "backend-lead", worker: "backend-lead", startedBy: "kabir", at: "2026-12-23T18:00:00.000Z", state: "open" });
  assert.deepEqual(decodeAsk(ask), ask);
  const answered = decodeAsk(raw({ state: "answered", by: { kind: "agent", id: "orchestrator" }, answer: { answer: "Approve", words: "approve" } }))!;
  assert.deepEqual([answered.by, answered.answer], ["orchestrator", "Approve"]);
  assert.deepEqual(decodeAsk(answered), answered);
  for (const bad of [{ action: "" }, { changes: undefined }, { canUndo: "no" }, { answers: ["Approve"] }, { answers: ["Approve", "Later"] }, { answers: ["", "Deny"] }, { answers: ["Publish", "Deny"] }, { answers: ["Deny", "Approve"] }, { answers: ["Approve", "Later", "Deny"] }, { kind: undefined }, { kind: "question", answers: ["Yes"] },
    { state: "approved" }, { id: "x" }, { task: 0 }, { worker: null }]) assert.equal(decodeAsk(raw(bad)), null, JSON.stringify(bad));
  // A question has only its own answers, and says when the host puts it to the owner again.
  const question = decodeAsk(raw({ kind: "question", action: "Which licence?", answers: ["MIT", "Apache"], again: "Your answer never reached backend-lead." }))!;
  assert.deepEqual([question.kind, question.answers, question.changes, question.canUndo, question.again], ["question", ["MIT", "Apache"], undefined, undefined, "Your answer never reached backend-lead."]);
  assert.deepEqual(decodeAsk(question), question);
  assert.equal(decodeAsks({ asks: [raw()] }).status, "unsupported");
  const task = decodeTask({ id: 12, ownerAsk: raw(), ownerReply: { at: "2026-12-23T18:01:00.000Z", received: false } })!;
  assert.equal(task.ownerAsk!.id, ID);
  assert.deepEqual(decodeTask(task), task);
  assert.ok(!("ownerAsk" in decodeTask({ id: 12, ownerAsk: raw({ action: 1 }) })!));
  const [entry] = decodeDetail({ task: { id: 12 }, activity: [{ id: 1, kind: "owner_ask", text: "Not needed", state: "withdrawn", answer: "Use the copy", ask: ID }] })!.activity;
  assert.deepEqual([entry!.state, entry!.answer], ["withdrawn", "Use the copy"]);
});

await test("a tool call that waits for approval decodes whole, its history says so, and the owner's words are only a message to its worker", async () => {
  const action = "cwd: /work\n$ " + "x".repeat(3900), ask = decodeAsk(raw({ action, approval: { tool: "claude.Bash", input: "never" } }))!;
  assert.deepEqual([ask.approval, ask.action], [{ tool: "claude.Bash" }, action]);
  assert.deepEqual(decodeAsk(ask), ask);
  assert.ok(!("approval" in decodeAsk(raw({ approval: { tool: "" } }))!));
  const entries = decodeDetail({ task: { id: 12 }, activity: ["open", "answered", "closed"].map((state, i) => ({ id: i + 1, kind: "owner_ask", state, approval: "claude.Bash" })) })!.activity;
  assert.deepEqual(entries.map(describe), ["asked for approval", "answered the approval", "closed the approval"]);
  const sent: Record<string, unknown>[] = [];
  const draft = { ...newDraft(), text: "yes" };
  await sendReply((async (params: Record<string, unknown>) => { sent.push(params); return {}; }) as never, 12, draft, ask);
  assert.deepEqual(sent, [{ op: "task-message", id: 12, text: "yes", requestKey: draft.key }]);
});

await test("a chat shows its worker's questions, the coordinator's chat shows all", () => {
  const list = { status: "ok" as const, asks: [decodeAsk(raw())!, decodeAsk(raw({ id: ID.replace(/1$/, "2"), worker: "frontend-lead" }))!] };
  const shown = (agent: string, coordinator = false) => asksFor(list, agent, coordinator).map((a: Ask) => a.worker);
  assert.deepEqual([shown("backend-lead"), shown("orchestrator", true), shown("ci-management"), asksFor(undefined, "orchestrator", true)],
    [["backend-lead"], ["backend-lead", "frontend-lead"], [], []]);
});

await test("the owner's reply form answers the open question by its id, and is a message when there is none", async () => {
  const sent: Record<string, unknown>[] = [];
  const change = (async (params: Record<string, unknown>) => { sent.push(params); return {}; }) as never;
  const draft = { ...newDraft(), text: "go ahead" };
  await sendReply(change, 12, draft, decodeAsk(raw())!);
  await sendReply(change, 12, draft);
  assert.deepEqual(sent, [{ op: "task-answer", id: 12, ask: ID, text: "go ahead" }, { op: "task-message", id: 12, text: "go ahead", requestKey: draft.key }]);
});

// ---------------------------------------------------------------- bridge
const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const OWNER = "owner_ask_fixture", MEMBER = "member_ask_fixture_0123456789";
const calls: { path: string; method: string; auth: string | null; body?: unknown }[] = [];
let mode: "new" | "old" | "closed" | "refused" = "new";
async function transport(url: string, init: RequestInit) {
  const req = new Request(url, init), u = new URL(req.url);
  const body = req.method === "POST" ? await req.json() : undefined;
  calls.push({ path: u.pathname, method: req.method, auth: req.headers.get("authorization"), ...(body ? { body } : {}) });
  const fail = (status: number, code: string) => Response.json({ error: "host words", code }, { status });
  if (u.pathname === "/auth") return Response.json({ token: MEMBER, principal: "user:kabir", expiresAt: Date.now() + 3600_000 });
  if (u.pathname === "/factories") return Response.json({ factories: [{ id: "software-factory", role: "user" }] });
  if (u.pathname.endsWith("/tasks/asks")) return mode === "old" ? fail(404, "task_not_found") : Response.json({ version: 1, asks: [raw()] });
  if (u.pathname.endsWith("/answer") && mode === "refused") return fail(403, "forbidden");
  if (u.pathname.endsWith("/answer")) return mode === "closed" ? fail(409, "ask_closed")
    : Response.json({ ask: raw({ state: "answered", answer: { answer: "Approve" } }), task: { id: 12, revision: 4 } });
  return fail(404, "not_routed");
}
const store = new Sessions();
async function run(op: string, extra: Record<string, unknown> = {}, cookie = "") {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST", body: JSON.stringify({ op, project: alpha!.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) } }),
    () => { throw new Error("no sockets"); }, async () => ({ base: "http://127.0.0.1:4401", token: OWNER }), () => [alpha!], transport, store);
  return { status: res.status, json: await res.json() as Record<string, any>, cookies: res.headers.getSetCookie() };
}
const F = { factory: "software-factory" };

await test("the bridge lists open questions and sends one answer with the owner bearer", async () => {
  const list = await run("task-asks", F);
  assert.deepEqual([list.status, list.json.status, list.json.asks.map((a: Ask) => a.id)], [200, "ok", [ID]]);
  assert.doesNotMatch(JSON.stringify(list.json), /never/, "unknown host fields stay behind");
  for (const reply of [{ answer: "Approve" }, { text: "go ahead" }]) {
    const r = await run("task-answer", { ...F, id: 12, ask: ID, ...reply });
    assert.deepEqual([r.status, r.json.ask.state], [200, "answered"]);
    assert.deepEqual(calls.at(-1), { path: "/factories/software-factory/tasks/12/asks/" + ID + "/answer", method: "POST", auth: "Bearer " + OWNER, body: reply });
  }
  const before = calls.length;
  for (const bad of [{}, { answer: "Approve", text: "x" }, { answer: " " }, { answer: "Approve", ask: "../x" }, { answer: "Approve", by: "owner" }])
    assert.equal((await run("task-answer", { ...F, id: 12, ask: ID, ...bad })).status, 400, JSON.stringify(bad));
  assert.equal(calls.length, before, "refused before any host call");
});

await test("an older host has no questions, and a late answer says so", async () => {
  mode = "old";
  assert.equal((await run("task-asks", F)).json.status, "unsupported");
  mode = "closed";
  const late = await run("task-answer", { ...F, id: 12, ask: ID, answer: "Approve" });
  assert.deepEqual([late.status, late.json.code, late.json.error], [409, "ask_closed", "This was already answered or taken back."]);
  mode = "new";
});

await test("a teammate's sign-in lists and answers with their own bearer, never the owner's; the host's no comes through", async () => {
  const signed = await run("sign-in", { enrollmentToken: "enroll-kabir-12345678" });
  const cookie = signed.cookies.map(c => c.split(";")[0]).join("; ");
  assert.ok(cookie, "signed in: " + JSON.stringify(signed.json));
  const before = calls.length;
  assert.deepEqual((await run("task-asks", F, cookie)).json.asks.map((a: Ask) => a.id), [ID]);
  assert.equal((await run("task-answer", { ...F, id: 12, ask: ID, text: "Two weeks" }, cookie)).status, 200);
  mode = "refused";
  const refused = await run("task-answer", { ...F, id: 12, ask: ID, answer: "Approve" }, cookie);
  assert.equal(refused.status, 403);
  mode = "new";
  const mine = calls.slice(before);
  assert.deepEqual(mine.map(c => c.path.split("/tasks/")[1]), ["asks", "12/asks/" + ID + "/answer", "12/asks/" + ID + "/answer"]);
  assert.deepEqual([...new Set(mine.map(c => c.auth))], ["Bearer " + MEMBER], "never the owner's");
});
