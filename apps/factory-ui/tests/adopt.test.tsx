// #1057 (#801 UI gap): owner-only Adopt on tasks held as initiator_unattributed.
// Synthetic data only. A fake host mirrors b91aa5a's rules (taskQueueApi PATCH adopt, queue.adopt).
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import { TaskCard } from "../app/tasks/board";
import { DetailBody, HoldPanel, adoptedText, type Adoption } from "../app/tasks/detail";
import { adoptTask, newDraft } from "../app/tasks/actions";
import { blockerOf, capNames, decodeDetail, heldLine, holdOf, type Caps, type TaskDetail } from "../lib/tasks";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";

async function test(name:string, check:() => Promise<void> | void) { await check(); console.log("PASS", name); }
const render = (n:React.ReactNode) => renderToStaticMarkup(<UIProvider>{n}</UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
const all = (v:boolean) => Object.fromEntries(capNames.map(n => [n, v])) as Caps;
const noop = () => {};
// The host's hold text (roles.ts:85 at b91aa5a). The UI shows it and never matches on it.
const HOLD_TEXT = "Initiator unattributed: the host could not prove whose request started this work, so it was kept and not run. " +
  "The owner can adopt it (PATCH this task with adopt: true) to run it once for them, or cancel it.";
const system = { kind:"system", id:"loxomi" }, ownerP = { kind:"user", id:"owner", name:"owner" };
type RawTask = Record<string, unknown> & { id:number; revision:number; status:string; needsOwner:boolean };
const rawTask = (over:Partial<RawTask> = {}):RawTask => ({ id:41, revision:4, title:"Orphan note", assignee:"orchestrator",
  requester:{ kind:"agent", id:"backend-lead" }, status:"blocked", needsOwner:true, urgency:"normal", tags:[], source:"agent",
  createdAt:"2026-12-14T00:00:00.000Z", updatedAt:"2026-12-14T00:01:00.000Z", ...over });
// The host's order: the typed note first, then the move to blocked, then the owner flag (queue.ts holdUnattributed).
const heldActivity = () => [
  { id:1, at:"2026-12-14T00:00:00.000Z", actor:{ kind:"agent", id:"backend-lead" }, kind:"created" },
  { id:2, at:"2026-12-14T00:01:00.000Z", actor:system, kind:"note", text:HOLD_TEXT, code:"initiator_unattributed" },
  { id:3, at:"2026-12-14T00:01:00.000Z", actor:system, kind:"status", from:"queued", to:"blocked" },
  { id:4, at:"2026-12-14T00:01:00.000Z", actor:system, kind:"needs_owner", to:"true" },
];
const detailOf = (task:Partial<RawTask>, activity:unknown[]) => decodeDetail({ task:rawTask(task), request:null, activity, result:null })!;
const held = () => detailOf({}, heldActivity());
const refused = () => detailOf({ id:42, needsOwner:false }, [
  { id:1, at:"", actor:system, kind:"status", from:"in_progress", to:"blocked" },
  { id:2, at:"", actor:system, kind:"note", text:"anna is not an active member of this Factory's team pool." },
]);
const body = (detail:TaskDetail, extra:Record<string, unknown> = {}) => render(<DetailBody detail={detail} known={[]} workers={[]}
  caps={all(true)} pending={false} notice={null} conflict={null} draft={newDraft()} open={noop} update={noop} reapply={noop}
  dismiss={noop} setDraft={noop} reply={noop} {...extra}/>);
const section = (html:string) => {
  const i = html.indexOf('aria-labelledby="task-hold"');
  return i < 0 ? "" : html.slice(i, html.indexOf("</section>", i));
};

await test("decoder: known initiator codes pass through on activity; unknown codes are dropped", () => {
  const d = detailOf({}, [...heldActivity(),
    { id:5, at:"", actor:system, kind:"note", text:"x", code:"future_code" },
    { id:6, at:"", actor:system, kind:"note", text:"y", code:{ nested:true } }]);
  assert.deepEqual(d.activity.map(a => a.code), [undefined, "initiator_unattributed", undefined, undefined, undefined, undefined]);
  for (const code of ["initiator_adopted", "initiator_refused", "initiator_recovered"])
    assert.equal(detailOf({}, [{ id:1, at:"", actor:system, kind:"note", code }]).activity[0]!.code, code);
});

await test("a held task: the card's blocker line and, for the owner, the host's words and Adopt in the detail", () => {
  const d = held();
  assert.equal(holdOf(d)?.text, HOLD_TEXT);
  assert.equal(blockerOf(d.activity), "Needs you: started before attribution", "fixed short line, not the host's text");
  const card = render(<TaskCard task={d.task} blocker={blockerOf(d.activity)} open={noop}/>);
  assert.match(card, /line-clamp-1 text-xs[^"]*text-muted-foreground[^"]*" title="Needs you: started before attribution">Needs you: started before attribution</,
    "the board's existing blocker style");
  const html = body(d, { owner:true });
  const hold = section(html);
  assert.match(hold, /<h3 id="task-hold"[^>]*>Needs you<\/h3>/);
  assert.ok(hold.includes(HOLD_TEXT.replace(/'/g, "&#x27;")), "host text shown verbatim");
  assert.match(hold, /<button[^>]*data-slot="button"[^>]*aria-describedby="task-adopt-note"[^>]*>Adopt<\/button>/);
  assert.doesNotMatch(hold, /<button[^>]*disabled=""[^>]*>Adopt</, "reachable: enabled, a native button in tab order");
  assert.match(hold, /<p id="task-adopt-note"[^>]*>Runs this once, billed to you\.<\/p>/);
  assert.ok(html.indexOf('id="task-hold"') < html.indexOf('id="task-outcome"'), "the hold comes first in reading order");
  assert.doesNotMatch(html, /role="dialog"|alertdialog/, "no confirmation, like Retry task");
});

await test("no Adopt for a member, for initiator_refused, for a closed task, or once the hold is released", () => {
  const member = section(body(held(), { owner:false }));
  assert.match(member, /<h3 id="task-hold"[^>]*>Held for the owner<\/h3>/);
  assert.doesNotMatch(member, />Adopt</);
  assert.equal(blockerOf(held().activity, true), "Held for the owner: started before attribution");
  assert.equal(heldLine(true), "Held for the owner: started before attribution");
  // Refused: blocked with its reason and needsOwner false. It keeps the reason and gets no Adopt.
  const r = refused();
  assert.equal(holdOf(r), null);
  assert.equal(blockerOf(r.activity), "anna is not an active member of this Factory's team pool.");
  assert.equal(section(body(r, { owner:true })), "");
  const typedRefusal = detailOf({ needsOwner:false }, [...heldActivity(), { id:9, at:"", actor:system, kind:"note", text:"Refused.", code:"initiator_refused" }]);
  assert.equal(holdOf(typedRefusal), null);
  for (const status of ["done", "cancelled"]) {
    const closed = detailOf({ status, needsOwner:true }, heldActivity());
    assert.equal(holdOf(closed), null, status);
    assert.doesNotMatch(body(closed, { owner:true }), />Adopt</, status);
  }
  const adopted = detailOf({ status:"queued", needsOwner:false }, [...heldActivity(),
    { id:5, at:"", actor:ownerP, kind:"note", text:"Adopted: this work now runs for owner.", code:"initiator_adopted" }]);
  assert.equal(holdOf(adopted), null);
  assert.notEqual(blockerOf(adopted.activity), heldLine());
  const recovered = detailOf({ status:"blocked", needsOwner:true }, [...heldActivity(),
    { id:5, at:"", actor:system, kind:"note", text:"Initiator recovered; the kept delivery runs now.", code:"initiator_recovered" }]);
  assert.equal(holdOf(recovered), null, "a later block for another reason isn't a hold");
  // The owner's own reply (a plain note) after the hold doesn't hide Adopt: only typed codes decide.
  const replied = detailOf({}, [...heldActivity(), { id:5, at:"", actor:ownerP, kind:"note", text:"Looking at this." }]);
  assert.equal(holdOf(replied)?.code, "initiator_unattributed");
});

await test("pending, success, 409 and error states; focus target for the outcome", () => {
  const d = held(), rev = d.task.revision;
  const panel = (adoption:Adoption | null, revision = rev, busy = false) =>
    render(<HoldPanel hold={holdOf(d)} revision={revision} owner adoption={adoption} busy={busy} adopt={noop}/>);
  const pending = panel({ kind:"pending", revision:rev });
  assert.match(pending, /aria-busy="true"/);
  assert.match(pending, /<button[^>]*disabled=""[^>]*>Adopting…<\/button>/);
  assert.match(panel(null, rev, true), /<button[^>]*disabled=""[^>]*>Adopt<\/button>/, "another change in flight: no double send");

  const okText = adoptedText({ kind:"adopted", task:{ ...d.task, status:"queued", needsOwner:false } });
  assert.equal(okText, "Adopted. It runs once for you. Now: Queued · orchestrator.");
  const done = panel({ kind:"done", revision:rev, text:okText });
  assert.match(done, /<p tabindex="-1" role="status"[^>]*>Adopted\. It runs once for you\. Now: Queued · orchestrator\.<\/p>/, "focusable status line");
  assert.doesNotMatch(done, />Adopt</, "the decided revision isn't offered again");
  assert.match(panel({ kind:"done", revision:rev, text:okText }, rev + 1), />Adopt</, "a newer still-held revision offers it again, manually");

  const handled = adoptedText({ kind:"handled", task:{ ...d.task, status:"in_progress", needsOwner:false } });
  assert.equal(handled, "Already handled. Now: In progress · orchestrator.");
  assert.equal(adoptedText({ kind:"handled", task:null }), "Already handled.");
  assert.match(panel({ kind:"done", revision:rev, text:handled }), /role="status"[^>]*>Already handled\. Now: In progress · orchestrator\.</);

  const failed = panel({ kind:"error", revision:rev, text:"Host unavailable. Check lm agents status." });
  assert.match(failed, /data-slot="alert" role="alert"[^>]*>.*Couldn&#x27;t adopt this task\. Host unavailable/s);
  assert.match(failed, /<button[^>]*>.*? Retry<\/button>/s);
  assert.match(failed, /<button[^>]*aria-describedby="task-adopt-note"[^>]*>Adopt<\/button>/, "still adoptable after an error");
});

await test("adoptTask: one call with {op, id, revision, adopt:true}; 409 is handled, never retried", async () => {
  const sent:Record<string, unknown>[] = [];
  const call = (reply:unknown | Error) => async (p:Record<string, unknown>) => { sent.push(p); if (reply instanceof Error) throw reply; return reply; };
  const ok = await adoptTask(call({ ...rawTask({ status:"queued", needsOwner:false, revision:6 }) }), 41, 4);
  assert.equal(ok.kind, "adopted");
  assert.equal(ok.kind === "adopted" && ok.task?.status, "queued");
  assert.deepEqual(sent, [{ op:"task-update", id:41, revision:4, adopt:true }]);
  sent.length = 0;
  const conflict = await adoptTask(call({ conflict:true, message:"Already handled", task:{ id:41, status:"queued" } }), 41, 4);
  assert.deepEqual([conflict.kind, sent.length], ["handled", 1]);
  sent.length = 0;
  assert.deepEqual(await adoptTask(call({ gone:true, message:"gone" }), 41, 4), { kind:"gone", message:"gone" });
  assert.deepEqual(await adoptTask(call(new Error("You can't make that change to this task.")), 41, 4),
    { kind:"failed", message:"You can't make that change to this task." });
  assert.equal(sent.length, 2, "one call each");
});

// --- Bridge ------------------------------------------------------------------------------------
const [alpha] = projects(JSON.stringify({ Alpha:"/fixtures/alpha" }));
const OWNER = "owner_alpha_adopt_fixture_token", MEMBER = "member_kabir_adopt_fixture_tok";
const F = { factory:"software-factory" };
type Call = { path:string; method:string; auth:string | null; body?:Record<string, unknown> };
const calls:Call[] = [];
let tasks:RawTask[] = [], activity:Record<number, unknown[]> = {}, attributed = new Set<number>();
function reset() {
  calls.length = 0; attributed = new Set();
  tasks = [rawTask(), rawTask({ id:42, needsOwner:false })];
  activity = { 41:[...heldActivity(), { id:5, at:"", actor:system, kind:"note", text:"z", code:"future_code" }], 42:[] };
}
async function transport(url:string, init:RequestInit) {
  const req = new Request(url, init), u = new URL(req.url), method = req.method, auth = req.headers.get("authorization");
  const body = ["POST", "PATCH"].includes(method) ? await req.json() as Record<string, unknown> : undefined;
  calls.push({ path:u.pathname + u.search, method, auth, body });
  const ok = (v:unknown, status = 200) => Response.json(v, { status });
  const err = (status:number, code:string, extra = {}) => Response.json({ error:code + " (host detail)", code, ...extra }, { status });
  if (u.pathname === "/auth") return ok({ token:MEMBER, principal:"user:kabir" });
  const owner = auth === "Bearer " + OWNER;
  if (!owner && auth !== "Bearer " + MEMBER) return err(401, "unauthenticated");
  if (u.pathname === "/factories") return ok({ factories:[{ id:"software-factory", role:"user" }] });
  const m = u.pathname.match(/^\/factories\/software-factory\/tasks(?:\/(\d+))?$/);
  if (!m) return err(404, "not_routed");
  if (!m[1]) return ok({ version:1, viewer:{ role:owner ? "owner" : "user", canCreate:true, canEdit:owner }, workers:[], tasks });
  const task = tasks.find(t => t.id === Number(m[1]));
  if (!task) return err(404, "task_not_found");
  if (method === "GET") return ok({ task, request:null, activity:activity[task.id] ?? [], result:null });
  if (body!.adopt !== undefined) {
    if (!owner) return err(403, "forbidden");
    if (body!.adopt !== true || Object.keys(body!).some(k => k !== "adopt" && k !== "revision")) return err(400, "invalid");
    if (body!.revision !== task.revision) return err(409, "conflict", { task });
    if (attributed.has(task.id) || task.status === "done" || task.status === "cancelled") return err(409, "conflict"); // no task in reply
    attributed.add(task.id);
    Object.assign(task, { status:"queued", needsOwner:false, revision:task.revision + 2 });
    return ok({ task });
  }
  return err(400, "invalid");
}
let store = new Sessions();
async function run(op:string, extra:Record<string, unknown> = {}, cookie = "") {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", body:JSON.stringify({ op, project:alpha!.id, ...extra }),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json", ...(cookie ? { cookie } : {}) },
  }), () => { throw new Error("no sockets"); }, async () => ({ base:"http://127.0.0.1:4311", token:OWNER }), () => [alpha!], transport, store);
  const text = await res.text();
  return { status:res.status, json:text ? JSON.parse(text) : null, text, cookies:res.headers.getSetCookie() };
}
const patches = () => calls.filter(c => c.method === "PATCH");

await test("bridge: owner adopt forwards exactly {revision, adopt:true} with the owner bearer; codes pass through, unknown dropped", async () => {
  reset();
  const detail = await run("task", { ...F, id:41 });
  assert.deepEqual(detail.json.activity.map((a:{ code?:string }) => a.code ?? null), [null, "initiator_unattributed", null, null, null], "future_code dropped");
  const r = await run("task-update", { ...F, id:41, revision:4, adopt:true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.status, r.json.needsOwner], ["queued", false]);
  assert.deepEqual(patches().map(c => [c.path, c.auth, c.body]), [["/factories/software-factory/tasks/41", "Bearer " + OWNER, { revision:4, adopt:true }]]);
});

await test("bridge: adopt is sent alone and only as true; anything else is refused before the host", async () => {
  reset();
  for (const extra of [{ adopt:true, status:"queued" }, { adopt:true, needsOwner:false }, { adopt:false }, { adopt:"yes" }]) {
    calls.length = 0;
    const r = await run("task-update", { ...F, id:41, revision:4, ...extra });
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.equal(calls.length, 0, "no host call");
  }
});

await test("bridge: 409 is Already handled with the current task (stale revision, or already attributed with no task in the reply)", async () => {
  reset();
  const stale = await run("task-update", { ...F, id:41, revision:3, adopt:true });
  assert.deepEqual([stale.status, stale.json.conflict, stale.json.message, stale.json.task?.id], [200, true, "Already handled", 41]);
  assert.ok(await run("task-update", { ...F, id:41, revision:4, adopt:true }).then(r => r.json.status === "queued"));
  calls.length = 0;
  const twice = await run("task-update", { ...F, id:41, revision:6, adopt:true });
  assert.deepEqual([twice.json.conflict, twice.json.message, twice.json.task?.status], [true, "Already handled", "queued"]);
  assert.equal(patches().length, 1, "one PATCH, no retry loop");
});

await test("bridge: a member's adopt is refused with zero host calls, whatever op carries it", async () => {
  reset(); store = new Sessions();
  const signIn = await run("sign-in", { enrollmentToken:"enroll-kabir-adopt-1234" }); // gitleaks:allow (fake test fixture)
  assert.equal(signIn.status, 200, signIn.text);
  const cookie = signIn.cookies.map(c => c.split(";")[0]).join("; ");
  for (const [op, extra] of [["task-update", { id:41, revision:4, adopt:true }], ["task-update", { id:41, revision:4, adopt:false }],
    ["task", { id:41, adopt:true }], ["tasks", { adopt:true }]] as const) {
    calls.length = 0;
    const r = await run(op, { ...F, ...extra }, cookie);
    assert.equal(r.status, 403, op + " " + JSON.stringify(extra));
    assert.equal(calls.length, 0, "zero host calls");
  }
  assert.equal(tasks[0]!.status, "blocked", "still held");
});
