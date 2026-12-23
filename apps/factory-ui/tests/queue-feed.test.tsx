// #595 feed on the board (task 1448): the bridge's closed paging and rename, the rename rules,
// the inline Rename editor, host-paged history with its scope=all fallback, and the gates for
// older and hosted hosts. Hooks run on tests/hook-runtime.ts; the fixture is queue-runtime's
// packages/core/test/fixtures/task-queue-feed.json at a9d587a, copied byte for byte.
// Synthetic data only: no browser, no network, no real host.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { mock } from "bun:test";
import { find, installReact, mount, settle } from "./hook-runtime";
import feed from "./fixtures/task-queue-feed.json";

installReact();
const g = globalThis as Record<string, unknown>;
// The hosted transport (packages/remote/hosted/client.ts) imports the UI as "@factory-ui/...",
// which bundle-hosted.ts resolves to apps/factory-ui. The same modules, for this process.
const UI = resolve(import.meta.dir, "..");
for (const name of ["settings", "tasks"]) {
  const real = await import(join(UI, "lib", name + ".ts"));
  mock.module("@factory-ui/lib/" + name, () => real);
}
const { Failure } = await import("../lib/projects");
const { queue } = await import("../lib/tasks-bridge");
const T = await import("../lib/tasks");
const { renameTask, renameAvailable, resetRenameAvailability } = await import("../app/tasks/actions");
const { useClosed } = await import("../app/tasks/use-queue");
const detailModule = await import("../app/tasks/detail");
const { RenameTitle, DetailHeader, default: Detail } = detailModule;
const hosted = await import(resolve(UI, "../../packages/remote/hosted/client.ts"));
const { default: Board, HistoryList, PagedHistory } = await import("../app/tasks/board");
g.window ??= { addEventListener() {}, removeEventListener() {} };
g.document ??= { addEventListener() {}, removeEventListener() {}, querySelector: () => null };

let failures = 0, passes = 0;
async function test(name:string, check:() => Promise<void> | void) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
}
const clone = <V,>(v:V):V => structuredClone(v);
type Raw = Record<string, unknown>;
const FACTORY = "software-factory";
const CURSOR = feed.history.closedFirstPage.next;
// The rest of the 60 closed tasks after the fixture's first page (ids 60..11): ids 10..1,
// plus id 11 again, as a host might repeat a task across a page boundary.
const lastPage = () => ({
  tasks:[11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(id => ({ ...clone(feed.history.closedFirstPage.tasks.at(-1)!), id,
    title:"Closed task " + id, updatedAt:"2026-12-13T09:00:" + String(id).padStart(2, "0") + ".000Z" })),
  next:null,
});
// An older host (b91aa5a): the same summaries without the #595 fields.
const legacy = (t:Raw) => { const { titleSource:_s, blocker:_b, ...rest } = t; return rest; };

// --- Fake host behind the bridge's Api (queue() in lib/tasks-bridge.ts) --------------------
function fakeApi(handler:(path:string, body:Raw | undefined, method:string) => unknown) {
  const calls:{ path:string; body?:Raw; method:string }[] = [];
  const api = (async (path:string, body?:unknown, method?:string) => {
    const m = method ?? (body ? "POST" : "GET");
    calls.push({ path, body:body as Raw | undefined, method:m });
    return handler(path, body as Raw | undefined, m);
  }) as Parameters<typeof queue>[1];
  return { api, calls };
}
const rejects = async (work:Promise<unknown>, status:number, pattern?:RegExp) => {
  await assert.rejects(work, (e:unknown) => {
    assert.ok(e instanceof Failure, "a Failure");
    assert.equal(e.status, status);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
};

await test("fixture: titleSource, blocker and linked fields decode; an older host's list has neither", () => {
  const tree = T.decodeBoard(feed.tree);
  assert.equal(tree.access, "ready");
  if (tree.access !== "ready") return;
  assert.ok(T.isFeed(tree.tasks), "a #595 list is a feed");
  assert.equal(tree.tasks.find(t => t.id === 1)!.titleSource, "explicit");
  assert.equal(tree.tasks.find(t => t.id === 1)!.title, "Billing export ships");
  const blocked = T.decodeTask(feed.blocked)!;
  assert.equal(T.hostBlocker(blocked), "Waiting on the owner's decision about production credentials.");
  assert.equal(T.hostBlocker(tree.tasks[0]!), "", "blocker null: the host says there is none");
  const old = T.decodeBoard({ ...feed.tree, tasks:feed.tree.tasks.map(legacy) });
  assert.ok(old.access === "ready" && !T.isFeed(old.tasks), "no titleSource: an older host");
  assert.equal(T.hostBlocker(T.decodeTask(legacy(feed.blocked))!), undefined, "no field: fall back to the activity");
  const linked = T.decodeDetail(feed.memberView.detail)!.activity.find(a => a.kind === "linked")!;
  assert.equal(linked.parent, null);
  assert.deepEqual(linked.related, [3]);
});

await test("bridge: scope=closed pages with the host's cursor; 50 then 10, no duplicates, next null at the end", async () => {
  const { api, calls } = fakeApi(path => {
    if (path.endsWith("?scope=open")) return clone(feed.history.open);
    if (path.endsWith("?scope=closed")) return clone(feed.history.closedFirstPage);
    if (path.endsWith("?scope=closed&before=" + CURSOR)) return lastPage();
    throw new Failure(400, "Invalid scope", "invalid");
  });
  const open = await queue({ op:"tasks", factory:FACTORY, scope:"open" }, api);
  assert.ok(open.access === "ready" && open.tasks.length === 3 && !("next" in open), "open is the plain list");
  const first = await queue({ op:"tasks", factory:FACTORY, scope:"closed" }, api);
  assert.ok(first.access === "ready");
  if (first.access !== "ready") return;
  assert.equal(first.tasks.length, 50);
  assert.equal(first.next, CURSOR, "the cursor is passed through unchanged");
  const second = await queue({ op:"tasks", factory:FACTORY, scope:"closed", before:first.next }, api);
  assert.ok(second.access === "ready" && second.next === null, "null is the last page");
  if (second.access !== "ready") return;
  const joined = T.closedHistory([first.tasks, second.tasks]);
  assert.equal(joined.length, 60);
  assert.equal(new Set(joined.map(t => t.id)).size, 60, "id 11 appears once");
  assert.deepEqual(joined.map(t => t.id), Array.from({ length:60 }, (_, i) => 60 - i));
  assert.deepEqual(calls.map(c => c.path), [
    "/factories/software-factory/tasks?scope=open",
    "/factories/software-factory/tasks?scope=closed",
    "/factories/software-factory/tasks?scope=closed&before=" + CURSOR,
  ]);
  const limited = await queue({ op:"tasks", factory:FACTORY, scope:"closed", limit:50 }, fakeApi(() => clone(feed.history.closedFirstPage)).api);
  assert.ok(limited.access === "ready");
});

await test("bridge: paging fields are refused outside scope=closed, and a bad cursor or limit never reaches the host", async () => {
  const { api, calls } = fakeApi(() => clone(feed.history.closedFirstPage));
  await rejects(queue({ op:"tasks", factory:FACTORY, scope:"open", before:CURSOR }, api), 400, /closed history only/);
  await rejects(queue({ op:"tasks", factory:FACTORY, before:CURSOR }, api), 400);
  await rejects(queue({ op:"tasks", factory:FACTORY, scope:"closed", before:"a b" }, api), 400, /cursor/);
  await rejects(queue({ op:"tasks", factory:FACTORY, scope:"closed", limit:0 }, api), 400);
  await rejects(queue({ op:"tasks", factory:FACTORY, scope:"closed", limit:101 }, api), 400);
  await rejects(queue({ op:"tasks", factory:FACTORY, scope:"stale" }, api), 400);
  assert.equal(calls.length, 0);
  // A malformed cursor from a host ends paging instead of looping.
  const bad = await queue({ op:"tasks", factory:FACTORY, scope:"closed" }, fakeApi(() => ({ tasks:[], next:{ x:1 } })).api);
  assert.ok(bad.access === "ready" && bad.next === null);
});

await test("bridge: an older host's 400 on scope=closed reaches the client as status 400 (the board's fallback signal)", async () => {
  const { api } = fakeApi(() => { throw new Failure(400, "Invalid scope", "invalid"); });
  await assert.rejects(queue({ op:"tasks", factory:FACTORY, scope:"closed" }, api),
    (e:unknown) => e instanceof Failure && e.status === 400 && e.code === "invalid");
});

const detail2 = () => clone(feed.explicitTitle);
await test("bridge: a rename is exactly PATCH {revision, title}, whitespace collapsed, after the 5-120 rule", async () => {
  const { api, calls } = fakeApi((path, body, method) => (method === "PATCH"
    ? { task:{ ...detail2().task, revision:3, title:body!.title, titleSource:"explicit" } } : detail2()));
  const saved = await queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"  Board   header\nfits everywhere " }, api);
  assert.equal((saved as Raw).title, "Board header fits everywhere");
  assert.deepEqual(calls, [{ path:"/factories/software-factory/tasks/2", body:{ revision:2, title:"Board header fits everywhere" }, method:"PATCH" }]);
  calls.length = 0;
  await rejects(queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"Fix " }, api), 400, /5 to 120/);
  await rejects(queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"x".repeat(121) }, api), 400, /5 to 120/);
  await rejects(queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:7 }, api), 400);
  await rejects(queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"Valid title", urgency:"high" }, api), 400, /on its own/);
  assert.equal(calls.length, 0, "nothing invalid is sent");
  assert.ok(T.titleProblem("x".repeat(120)) === "" && T.titleProblem("  five  ") !== "" && T.titleProblem("a  b  c") === "");
});

await test("bridge: a stale rename is a conflict with the re-read task; a member's rename needs canEdit and the host can still say 403", async () => {
  let reads = 0;
  const conflict = fakeApi((path, body, method) => {
    if (method === "PATCH") throw new Failure(409, "Stale task revision", "conflict");
    reads++;
    return { ...detail2(), task:{ ...detail2().task, revision:5 } };
  });
  const r = await queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"Header fits at 360px" }, conflict.api) as Raw;
  assert.equal(r.conflict, true);
  assert.equal((r.task as Raw).revision, 5, "the re-read task comes back");
  assert.equal(reads, 1);

  const member = { factories:[FACTORY], principal:"user:kabir@example.com" };
  const own = fakeApi((path, body, method) => (method === "PATCH"
    ? { task:{ ...clone(feed.memberView.detail.task), revision:3, title:body!.title, titleSource:"explicit" } } : clone(feed.memberView.detail)));
  await queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"Export my team's invoices" }, own.api, member);
  assert.deepEqual(own.calls.map(c => c.method), ["GET", "PATCH"], "caps read first, then the rename");

  const refused = fakeApi((path, body, method) => {
    if (method === "PATCH") throw new Failure(403, "Not allowed for this task", "forbidden");
    return clone(feed.memberView.detail);
  });
  await rejects(queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"Someone else's task" }, refused.api, member), 403,
    /can't make that change/);

  const noEdit = clone(feed.memberView.detail);
  noEdit.task.caps.canEdit = false;
  const blocked = fakeApi(() => noEdit);
  await rejects(queue({ op:"task-update", factory:FACTORY, id:2, revision:2, title:"Not my task at all" }, blocked.api, member), 403);
  assert.deepEqual(blocked.calls.map(c => c.method), ["GET"], "no PATCH without canEdit");
});

await test("bridge: a member's board carries their own principal for Rename; a closed page doesn't", async () => {
  const member = { factories:[FACTORY], principal:"user:kabir@example.com" };
  const { api } = fakeApi(path => (path.includes("scope=closed") ? { tasks:[], next:null } : clone(feed.memberView.list)));
  const b = await queue({ op:"tasks", factory:FACTORY, scope:"open" }, api, member);
  assert.ok(b.access === "ready" && b.principal === "user:kabir@example.com");
  assert.equal((T.decodeBoard(b) as Raw).principal, "user:kabir@example.com", "survives decoding the bridge's flat board");
  assert.equal((T.decodeBoard(feed.memberView.list) as Raw).principal, undefined, "never read from a host reply");
  const page = await queue({ op:"tasks", factory:FACTORY, scope:"closed" }, api, member);
  assert.equal((page as Raw).principal, undefined);
  const owner = await queue({ op:"tasks", factory:FACTORY, scope:"open" }, fakeApi(() => clone(feed.tree)).api);
  assert.equal((owner as Raw).principal, undefined);
});

await test("canRename: owner or the member who requested it, on a #595 task only", () => {
  const ownerTask = T.decodeTask(feed.tree.tasks[1])!;
  const memberTask = T.decodeTask(feed.memberView.list.tasks[0])!;
  assert.equal(T.canRename(ownerTask, { owner:true, member:false }), true);
  assert.equal(T.canRename(T.decodeTask(legacy(feed.tree.tasks[1]!))!, { owner:true, member:false }), false, "older host: hidden");
  assert.equal(T.canRename(memberTask, { owner:false, member:true, principal:"user:kabir@example.com", role:"user" }), true);
  assert.equal(T.canRename(memberTask, { owner:false, member:true, principal:"user:priya", role:"admin" }), false, "an admin, not the requester");
  assert.equal(T.canRename(memberTask, { owner:false, member:true, role:"user" }), true, "no principal: a plain member's canEdit");
  assert.equal(T.canRename(memberTask, { owner:false, member:true, role:"admin" }), false, "no principal: an admin's canEdit isn't enough");
  assert.equal(T.canRename({ ...memberTask, requester:{ kind:"agent", id:"backend-lead" } }, { owner:false, member:true, role:"user" }), false);
  assert.equal(T.canRename(ownerTask, { owner:false, member:false }), false, "neither owner nor member");
});

await test("renameTask: invalid and unchanged send nothing; 400, 403 and 409 come back as field words", async () => {
  const sent:Raw[] = [];
  const ok = async (p:Raw) => { sent.push(p); return { ...detail2().task, revision:3, title:p.title }; };
  assert.equal((await renameTask(ok, 2, 2, "abc", "Board header fits at 360px")).kind, "invalid");
  assert.equal((await renameTask(ok, 2, 2, " Board header  fits at 360px ", "Board header fits at 360px")).kind, "unchanged");
  assert.equal(sent.length, 0);
  const saved = await renameTask(ok, 2, 2, "Header fits on phones", "Board header fits at 360px");
  assert.ok(saved.kind === "saved" && saved.task?.title === "Header fits on phones");
  assert.deepEqual(sent, [{ op:"task-update", id:2, revision:2, title:"Header fits on phones" }]);
  const thrown = (status:number, code?:string) => async () => { throw Object.assign(new Error("host words " + status), { status, code }); };
  const bad = await renameTask(thrown(400, "invalid"), 2, 2, "Valid title", "Old");
  assert.ok(bad.kind === "failed" && /5 to 120 characters/.test(bad.message), "400 invalid");
  const no = await renameTask(thrown(403, "forbidden"), 2, 2, "Valid title", "Old");
  assert.ok(no.kind === "failed" && /can't rename this task/.test(no.message), "403 forbidden");
  const down = await renameTask(thrown(503), 2, 2, "Valid title", "Old");
  assert.ok(down.kind === "failed" && down.message === "host words 503", "anything else keeps the host's words");
  const stale = await renameTask(async () => ({ conflict:true, message:"x", task:{ ...detail2().task, revision:9 } }), 2, 2, "Valid title", "Old");
  assert.ok(stale.kind === "conflict" && stale.task?.revision === 9 && /changed since you opened it/.test(stale.message), "409 conflict");
  const gone = await renameTask(async () => ({ gone:true, message:"Gone." }), 2, 2, "Valid title", "Old");
  assert.ok(gone.kind === "gone");
});

// --- The Rename editor on the hook runtime: Enter, Escape, focus and field errors ------------
type El = { type:unknown; props:Record<string, unknown> };
const key = (k:string) => ({ key:k, preventDefault() {}, nativeEvent:{} });
function editor(save:(revision:number, title:string) => Promise<import("../app/tasks/actions").RenameOutcome>) {
  const task = T.decodeTask(detail2().task)!;
  const m = mount(RenameTitle, { task, save });
  const focused:string[] = [];
  const el = (match:(e:El) => boolean) => find(m.out, match)[0];
  const button = () => el(e => e.props["data-rename-open"] === true);
  const input = () => el(e => e.props.id !== undefined && String(e.props.id).endsWith("title") && "onKeyDown" in e.props);
  const alert = () => el(e => e.props.role === "alert");
  // Refs aren't attached without a DOM: give them a focus that records where focus went.
  const track = () => {
    const b = button(), i = input();
    if (b) (b.props.ref as { current:unknown }).current = { focus:() => focused.push("rename") };
    if (i) (i.props.ref as { current:unknown }).current = { focus:() => focused.push("field") };
  };
  // React attaches the remounted button's ref before effects run; the fake ref stands in for it.
  const open = async () => { track(); (button()!.props.onClick as () => void)(); await settle(); track(); };
  const type = async (text:string) => { (input()!.props.onChange as (e:unknown) => void)({ target:{ value:text } }); await settle(); track(); };
  const press = async (k:string) => { track(); (input()!.props.onKeyDown as (e:unknown) => void)(key(k)); await settle(); track(); };
  return { m, focused, button, input, alert, open, type, press, track, task };
}

await test("Rename: Enter saves at the revision the editor opened on, closes, says so and returns focus to Rename", async () => {
  const saves:[number, string][] = [];
  const e = editor(async (revision, title) => { saves.push([revision, title]); return { kind:"saved", task:null }; });
  e.track();
  assert.ok(e.button(), "Rename is offered");
  await e.open();
  assert.equal(e.input()!.props.value, "Board header fits at 360px", "the editor starts from the current title");
  await e.type("Header fits on every phone");
  await e.press("Enter");
  assert.deepEqual(saves, [[2, "Header fits on every phone"]]);
  assert.ok(!e.input(), "the editor closed");
  assert.deepEqual(e.focused, ["rename"], "focus is back on Rename");
  assert.ok(find(e.m.out, x => x.props.role === "status").length, "a status line says it was renamed");
  e.m.unmount();
});

await test("Rename: Escape cancels without saving and returns focus to Rename", async () => {
  let saved = 0;
  const e = editor(async () => { saved++; return { kind:"saved", task:null }; });
  await e.open();
  await e.type("Something else entirely");
  await e.press("Escape");
  assert.equal(saved, 0);
  assert.ok(!e.input() && e.button(), "back to the Rename button");
  assert.deepEqual(e.focused, ["rename"]);
  e.m.unmount();
});

await test("Rename: a too-short title is refused on the field before any request", async () => {
  let saved = 0;
  const e = editor(async () => { saved++; return { kind:"saved", task:null }; });
  await e.open();
  await e.type(" abc ");
  await e.press("Enter");
  assert.equal(saved, 0);
  assert.match(JSON.stringify(e.alert()!.props.children), /at least 5/);
  assert.equal(e.input()!.props["aria-invalid"], true);
  assert.match(String(e.input()!.props["aria-describedby"]), /error/, "the error describes the field");
  assert.deepEqual(e.focused, ["field"], "focus stays on the field");
  e.m.unmount();
});

await test("Rename: 400 and 403 stay on the field and keep the typed text", async () => {
  for (const [status, code, words] of [[400, "invalid", /5 to 120 characters/], [403, "forbidden", /can't rename this task/]] as const) {
    const e = editor(async (revision, title) => renameTask(async () => { throw Object.assign(new Error("x"), { status, code }); },
      2, revision, title, "Board header fits at 360px"));
    await e.open();
    await e.type("A title the host refuses");
    await e.press("Enter");
    assert.match(JSON.stringify(e.alert()!.props.children), words, String(status));
    assert.equal(e.input()!.props.value, "A title the host refuses", "typed text kept");
    e.m.unmount();
  }
});

await test("Rename: 409 says it changed since you opened it, keeps the text, and the retry uses the re-read revision", async () => {
  const saves:number[] = [];
  const e = editor(async (revision) => {
    saves.push(revision);
    return saves.length === 1
      ? { kind:"conflict", task:{ ...T.decodeTask(detail2().task)!, revision:7 }, message:T.renameConflict }
      : { kind:"saved", task:null };
  });
  await e.open();
  await e.type("Header fits at 320px");
  await e.press("Enter");
  assert.match(JSON.stringify(e.alert()!.props.children), /changed since you opened it/);
  assert.equal(e.input()!.props.value, "Header fits at 320px");
  await e.press("Enter");
  assert.deepEqual(saves, [2, 7], "first at the opened revision, then at the re-read one");
  assert.ok(!e.input());
  e.m.unmount();
});

// --- Closed history (useClosed) and the board on the real rpc path -------------------------
type Answer = { status?:number; body:unknown };
let answer:(p:Raw) => Answer = () => ({ body:{} });
const sent:Raw[] = [];
// Hosted: the relay answers in the connector's words. Pinned responses, no relay process.
const RELAY = "https://relay.example.test";
let hostedAnswer:(p:Raw) => Answer = () => ({ body:{} });
const hostedSent:Raw[] = [];
g.fetch = async (url:string, init:{ body:string }) => {
  const p = JSON.parse(init.body) as Raw;
  const fromRelay = url.startsWith(RELAY);
  (fromRelay ? hostedSent : sent).push(p);
  const a = (fromRelay ? hostedAnswer : answer)(p);
  return new Response(JSON.stringify(a.body), { status:a.status ?? 200, headers:{ "content-type":"application/json" } });
};
const scopes = () => sent.filter(p => p.op === "tasks").map(p => String(p.scope) + (p.before ? "+before" : ""));
const flat = (b:unknown) => b; // the bridge sends decoded boards; decoding them again is a no-op
const closedHook = (p:{ feed:boolean }) => useClosed("Alpha", FACTORY, p.feed, 0);
const closedFeed = (p:Raw):Answer => {
  if (p.scope === "open") return { body:flat(clone(feed.history.open)) };
  if (p.scope === "closed") return { body:p.before === CURSOR ? lastPage() : clone(feed.history.closedFirstPage) };
  return { body:{ ...clone(feed.history.open), tasks:[...feed.history.open.tasks, ...feed.history.closedFirstPage.tasks] } };
};

await test("history: a feed host pages closed work, 50 then the rest via the cursor, joined by id, and stops at null", async () => {
  sent.length = 0; answer = closedFeed;
  const hook = mount(closedHook, { feed:true });
  await settle();
  let h = hook.out as ReturnType<typeof useClosed>;
  assert.ok(h.paged && h.tasks.length === 50 && !h.end && h.error === "");
  h.older();
  h.older(); // a second press while the first is loading does nothing
  await settle();
  h = hook.out as ReturnType<typeof useClosed>;
  assert.equal(h.tasks.length, 60);
  assert.equal(new Set(h.tasks.map(t => t.id)).size, 60);
  assert.ok(h.end, "next null: no older pages");
  assert.deepEqual(scopes(), ["closed", "closed+before"]);
  assert.equal(sent[1]!.before, CURSOR, "the cursor goes back exactly as the host sent it");
  h.refresh();
  await settle();
  h = hook.out as ReturnType<typeof useClosed>;
  assert.equal(h.tasks.length, 60, "a refreshed first page keeps the older pages");
  assert.ok(h.end, "and the end stays known");
  hook.unmount();
});

await test("history: a 400 on scope=closed falls back to scope=all once, silently, and never asks for closed again", async () => {
  sent.length = 0;
  answer = p => (p.scope === "closed" ? { status:400, body:{ error:"Invalid scope", code:"invalid" } } : closedFeed(p));
  const hook = mount(closedHook, { feed:true });
  await settle();
  let h = hook.out as ReturnType<typeof useClosed>;
  assert.ok(!h.paged, "client-side history");
  assert.equal(h.error, "", "no error shown");
  assert.equal(h.tasks.length, 53, "today's scope=all list");
  h.refresh(); await settle(); h.refresh(); await settle();
  h = hook.out as ReturnType<typeof useClosed>;
  assert.deepEqual(scopes(), ["closed", "all", "all", "all"], "one closed request, then scope=all only");
  // The same for a relay that rejects the field with a code-less 400 (hosted, #1448 r5).
  sent.length = 0;
  answer = p => (p.scope === "closed" ? { status:400, body:{ error:"Invalid request." } } : closedFeed(p));
  const hosted = mount(closedHook, { feed:true });
  await settle();
  assert.ok(!(hosted.out as ReturnType<typeof useClosed>).paged);
  assert.deepEqual(scopes(), ["closed", "all"]);
  hook.unmount(); hosted.unmount();
});

await test("history: a 400 on an older page also falls back once; any other failure stays on the button", async () => {
  sent.length = 0;
  answer = p => (p.scope === "closed" && p.before ? { status:503, body:{ error:"Host unavailable." } } : closedFeed(p));
  const hook = mount(closedHook, { feed:true });
  await settle();
  (hook.out as ReturnType<typeof useClosed>).older();
  await settle();
  let h = hook.out as ReturnType<typeof useClosed>;
  assert.ok(h.paged && h.olderError === "Host unavailable." && !h.loadingOlder && h.tasks.length === 50);
  answer = p => (p.scope === "closed" && p.before ? { status:400, body:{ error:"bad cursor", code:"invalid" } } : closedFeed(p));
  h.older();
  await settle();
  h = hook.out as ReturnType<typeof useClosed>;
  assert.ok(!h.paged && h.error === "");
  hook.unmount();
});

await test("history: nothing is requested until the open list says which contract the host speaks", async () => {
  sent.length = 0; answer = closedFeed;
  const hook = mount((p:{ feed:boolean | undefined }) => useClosed("Alpha", FACTORY, p.feed, 0), { feed:undefined });
  await settle();
  assert.deepEqual(scopes(), [], "no scope=all or scope=closed before the open list answers");
  hook.update({ feed:true });
  await settle();
  assert.deepEqual(scopes(), ["closed"], "then straight to host paging");
  hook.unmount();
});

await test("history: without the feed, scope=closed is never requested", async () => {
  sent.length = 0; answer = closedFeed;
  const hook = mount(closedHook, { feed:false });
  await settle();
  const h = hook.out as ReturnType<typeof useClosed>;
  h.older();
  await settle();
  assert.ok(!h.paged && h.end);
  assert.deepEqual(scopes(), ["all"]);
  hook.unmount();
});

const legacyOpen = () => ({ ...clone(feed.history.open), tasks:feed.history.open.tasks.map(legacy) });
await test("board: an older host's open list (no titleSource) never triggers scope=closed; history stays client-side", async () => {
  sent.length = 0;
  answer = p => (p.scope === "open" ? { body:legacyOpen() }
    : { body:{ ...legacyOpen(), tasks:[...legacyOpen().tasks, ...feed.history.closedFirstPage.tasks.map(legacy)] } });
  const b = mount(Board, { project:"Alpha", factory:FACTORY });
  await settle();
  const historyButton = find(b.out, e => e.props["aria-pressed"] !== undefined)[0]!;
  (historyButton.props.onClick as () => void)();
  await settle();
  assert.ok(find(b.out, e => e.type === HistoryList).length === 1, "client-side history list");
  assert.equal(find(b.out, e => e.type === PagedHistory).length, 0);
  assert.ok(!scopes().some(s => s.startsWith("closed")), "no scope=closed request: " + scopes().join(","));
  b.unmount();
});

await test("board: a feed host gets host-paged history; a 400 on closed falls back once with no error on screen", async () => {
  sent.length = 0; answer = closedFeed;
  const b = mount(Board, { project:"Alpha", factory:FACTORY });
  await settle(); await settle();
  (find(b.out, e => e.props["aria-pressed"] !== undefined)[0]!.props.onClick as () => void)();
  await settle();
  const paged = find(b.out, e => e.type === PagedHistory)[0];
  assert.ok(paged, "host-paged history");
  assert.equal((paged.props.tasks as unknown[]).length, 50);
  // Opening History shortens the poll interval, which re-reads the first page once.
  assert.deepEqual([...new Set(scopes())], ["open", "closed"], "the open list first, then closed pages; never scope=all");
  b.unmount();

  sent.length = 0;
  answer = p => (p.scope === "closed" ? { status:400, body:{ error:"Invalid scope", code:"invalid" } } : closedFeed(p));
  const old = mount(Board, { project:"Alpha", factory:FACTORY });
  await settle(); await settle();
  (find(old.out, e => e.props["aria-pressed"] !== undefined)[0]!.props.onClick as () => void)();
  await settle(); await settle();
  assert.equal(find(old.out, e => e.type === HistoryList).length, 1, "client-side history after the fallback");
  assert.equal(find(old.out, e => e.props.alert === true).length, 0, "no error state");
  assert.equal(scopes().filter(s => s === "closed").length, 1, "closed asked once: " + scopes().join(","));
  old.unmount();
});

// --- Detail: Rename only where the host would allow it, never on the hosted relay -----------
async function header(props:Raw, task:Raw) {
  sent.length = 0;
  answer = p => (p.op === "task" ? { body:{ ...detail2(), task } } : { body:{} });
  const d = mount(Detail, { project:"Alpha", factory:FACTORY, id:2, known:[], workers:[], board:{ canEdit:true }, depth:1, origin:2,
    open() {}, back() {}, close() {}, gone() {}, refreshBoard() {}, ...props } as never);
  await settle();
  const h = find(d.out, e => e.type === DetailHeader)[0]!;
  const rename = h.props.rename as El | undefined;
  d.unmount();
  return rename?.type === RenameTitle;
}
await test("detail gate: Rename for the owner or the requester on a #595 task; hidden on an older host and for others' tasks", async () => {
  const task = detail2().task as Raw;
  assert.equal(await header({ owner:true }, task), true, "owner");
  assert.equal(await header({ owner:true }, legacy(task)), false, "older host: hidden");
  const mine = clone(feed.memberView.detail.task) as Raw;
  assert.equal(await header({ member:true, principal:"user:kabir@example.com", role:"user" }, mine), true, "requester");
  assert.equal(await header({ member:true, role:"user" }, mine), true, "a plain member's canEdit when no principal is known (hosted)");
  assert.equal(await header({ member:true, principal:"user:priya", role:"admin" }, mine), false, "another member");
  assert.equal(await header({ member:true, role:"admin" }, mine), false, "an admin without a principal");
});

// --- Hosted transport (packages/remote/hosted/client.ts) against pinned connector answers -----
g.LOXOMI_REMOTE = { relayUrl:RELAY, clientId:"synthetic-client", domain:"example.test" };
hosted.setToken("synthetic-id-token");
const hostedCall = (p:Raw, signal?:AbortSignal) => hosted.rpc({ ...p, project:"Alpha", factory:FACTORY }, signal);
const hostedClosed = (p:{ feed:boolean }) => useClosed("Alpha", FACTORY, p.feed, 0, hosted.rpc);
const memberDetail = () => clone(feed.memberView.detail);
// An older connector (before 2c0e6ec): scope must be open or all, and title isn't a field.
const oldConnector = (p:Raw):Answer => {
  if (p.op === "tasks" && p.scope === "closed") return { status:400, body:{ error:p.before || p.limit ? "Unexpected field." : "Invalid request." } };
  if (p.op === "tasks") return { body:{ ...clone(feed.memberView.list), tasks:[...feed.memberView.list.tasks, ...feed.history.closedFirstPage.tasks] } };
  if (p.op === "task") return { body:memberDetail() };
  if (p.op === "task-update" && "title" in p) return { status:400, body:{ error:"Unexpected field." } };
  return { status:404, body:{ error:"not pinned" } };
};
// A connector with 2c0e6ec: closed pages and title pass through to the host.
const newConnector = (p:Raw):Answer => {
  if (p.op === "tasks" && p.scope === "closed") return { body:p.before === CURSOR ? lastPage() : clone(feed.history.closedFirstPage) };
  if (p.op === "task") return { body:memberDetail() };
  if (p.op === "task-update") return { body:{ task:{ ...memberDetail().task, revision:3, title:p.title, titleSource:"explicit" } } };
  return oldConnector(p);
};

await test("hosted, older connector: closed paging falls back to scope=all once, with no error and no loop", async () => {
  hostedSent.length = 0; hostedAnswer = oldConnector;
  const hook = mount(hostedClosed, { feed:true });
  await settle();
  let h = hook.out as ReturnType<typeof useClosed>;
  assert.ok(!h.paged && h.error === "" && h.tasks.length === 52);
  h.refresh(); await settle();
  h = hook.out as ReturnType<typeof useClosed>;
  assert.deepEqual(hostedSent.map(p => String(p.scope)), ["closed", "all", "all"]);
  hook.unmount();
});

await test("hosted, older connector: Rename says it isn't available on this connection, keeps the text, sends nothing more, then stays hidden", async () => {
  resetRenameAvailability();
  hostedSent.length = 0; hostedAnswer = oldConnector;
  const task = T.decodeTask(feed.memberView.detail.task)!;
  const save = (revision:number, title:string) => renameTask(hostedCall, task.id, revision, title, task.title);
  const m = mount(RenameTitle, { task, save });
  const el = (match:(e:El) => boolean) => find(m.out, match)[0];
  (el(e => e.props["data-rename-open"] === true)!.props.onClick as () => void)();
  await settle();
  const input = () => el(e => "onKeyDown" in e.props && String(e.props.id).endsWith("title"));
  (input()!.props.onChange as (e:unknown) => void)({ target:{ value:"Export invoices for my team" } });
  await settle();
  (input()!.props.onKeyDown as (e:unknown) => void)(key("Enter"));
  await settle();
  assert.match(JSON.stringify(el(e => e.props.role === "alert")!.props.children), /Rename isn\u2019t available|Rename isn't available on this connection yet\./);
  assert.equal(input()!.props.value, "Export invoices for my team", "typed text kept");
  assert.equal(el(e => e.props.type === "submit")!.props.disabled, true, "Save is off");
  const updates = () => hostedSent.filter(p => p.op === "task-update").length;
  assert.equal(updates(), 1);
  (input()!.props.onKeyDown as (e:unknown) => void)(key("Enter"));
  await settle();
  assert.equal(updates(), 1, "nothing more is sent");
  assert.equal(renameAvailable(), false);
  (input()!.props.onKeyDown as (e:unknown) => void)(key("Escape"));
  await settle();
  assert.equal(m.out, null, "Rename is gone once the editor closes");
  m.unmount();
  const again = mount(RenameTitle, { task, save });
  assert.equal(again.out, null, "and stays hidden for this page session");
  again.unmount();
  assert.equal((await renameTask(hostedCall, task.id, 2, "Another valid title", task.title)).kind, "unsupported");
  assert.equal(updates(), 1, "still nothing more sent");
  resetRenameAvailability();
});

await test("hosted, connector with 2c0e6ec: closed pages follow the opaque cursor and Rename saves", async () => {
  resetRenameAvailability();
  hostedSent.length = 0; hostedAnswer = newConnector;
  const hook = mount(hostedClosed, { feed:true });
  await settle();
  (hook.out as ReturnType<typeof useClosed>).older();
  await settle();
  const h = hook.out as ReturnType<typeof useClosed>;
  assert.ok(h.paged && h.end && h.tasks.length === 60 && new Set(h.tasks.map(t => t.id)).size === 60);
  assert.deepEqual(hostedSent.map(p => [p.scope, p.before ?? null]), [["closed", null], ["closed", CURSOR]]);
  hook.unmount();
  hostedSent.length = 0;
  const task = T.decodeTask(feed.memberView.detail.task)!;
  const r = await renameTask(hostedCall, task.id, task.revision, " Export my team's  invoices ", task.title);
  assert.ok(r.kind === "saved" && r.task?.title === "Export my team's invoices" && r.task.titleSource === "explicit");
  assert.deepEqual(hostedSent.find(p => p.op === "task-update"),
    { op:"task-update", project:"Alpha", factory:FACTORY, id:2, revision:2, title:"Export my team's invoices" });
  assert.equal(renameAvailable(), true);
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
