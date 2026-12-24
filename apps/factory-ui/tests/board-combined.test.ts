// The #595 board end to end (task 1448): the board's real hooks (Board, Detail, RenameTitle,
// useClosed on tests/hook-runtime.ts), lib/client's rpc, this app's bridge, and the real host
// (Roles, TeamStore, HarnessServer, the task queue API) from a checkout. The branch is decided
// from the host's own answer: titleSource on the open list means the #595 feed.
//   bun tests/board-combined.test.ts --backend=<checkout of a9d587a or b91aa5a> [--tmp=<dir>]
// Synthetic tasks and members only. No provider, no keychain (in-memory keys), no network
// beyond 127.0.0.1, no browser.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { find, installReact, mount } from "./hook-runtime";
const LEAD_TEAM = new URL("../../../packages/core/test/fixtures/lead-team", import.meta.url).pathname;

installReact();
const g = globalThis as Record<string, unknown>;
const realFetch = globalThis.fetch;
g.window ??= { addEventListener() {}, removeEventListener() {} };
g.document ??= { addEventListener() {}, removeEventListener() {}, querySelector: () => null };

const arg = (name:string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const BACKEND = resolve(arg("backend") ?? "");
if (!arg("backend") || !existsSync(join(BACKEND, "packages/cli/src/taskQueueApi.ts"))) throw new Error("pass --backend=<checkout of a9d587a or b91aa5a>");
// Some sandboxes deny /tmp; default to the app's git-ignored build directory.
const TMP = resolve(arg("tmp") ?? join(import.meta.dir, "../.next/board-combined"));
mkdirSync(TMP, { recursive:true });
const load = (p:string) => import(join(BACKEND, p)) as Promise<any>;
const core = await load("packages/core/src/index.ts");
const { HarnessServer } = await load("packages/server/src/server.ts");
const { Roles } = await load("packages/cli/src/roles.ts");
const { factoryCommand } = await load("packages/cli/src/factoryInit.ts");
const { TeamStore, teamSettingsApi } = await load("packages/cli/src/teamCredentials.ts");
const { factoryRoutes, queueRole, taskQueueApi } = await load("packages/cli/src/taskQueueApi.ts");

const { bridge } = await import("./as-owner");
const { projects } = await import("../lib/projects");
const { Sessions } = await import("../lib/session");
const T = await import("../lib/tasks");
const { renameTask } = await import("../app/tasks/actions");
const { default: Board, Columns, TaskCard, HistoryList, PagedHistory } = await import("../app/tasks/board");
const { default: Detail, DetailHeader, DetailBody, RenameTitle, describe } = await import("../app/tasks/detail");

let failures = 0, passes = 0;
async function test(name:string, check:() => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 10).join("\n   ")); }
}
// Real HTTP to the host takes a few event-loop turns; wait for the condition, never a fixed sleep.
async function until(what:string, ok:() => boolean, ms = 4000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (ok()) return; await Bun.sleep(10); }
  throw new Error("timed out waiting for " + what);
}
type El = { type:unknown; props:Record<string, unknown> };
const owner = { kind:"user", id:"owner", name:"owner" };

// --- The host, as adopt-combined.test.tsx and taskQueue.host.test.ts build it ---------------
class FakeLogin {
  private n = 0;
  async start(home:string) {
    writeFileSync(join(home, "auth.json"), "{}", { mode:0o600 });
    return { verificationUrl:"https://auth.example.test/device", userCode:"ABCD-EFGH", done:Promise.resolve(true) };
  }
  async probe() { return { type:"chatgpt", email:"member" + ++this.n + "@example.test", plan:"plus", models:["gpt-x"], defaultModel:"gpt-x" }; }
}
function memoryKeys() {
  const map = new Map<string, string>();
  return {
    async get(o:{ name:string }) { return map.get(o.name) ?? null; },
    async set(o:{ name:string; value:string }) { map.set(o.name, o.value); },
    async delete(o:{ name:string }) { return map.delete(o.name); },
  };
}
const ownerPool = { async accounts() { return [{ provider:"claude", name:"owner-max", tags:[] }]; }, limits() { return undefined; }, record() {} };

const home = mkdtempSync(join(TMP, "lm-board-"));
const cwd = join(home, "project");
mkdirSync(cwd, { recursive:true });
await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root:home, cwd });
const ledger = new core.Ledger(join(home, "ledger.db"));
const roles = new Roles(ledger, cwd, home);
const scope = roles.teamScope()!;
const team = new TeamStore(scope.dir, scope.factory, owner, {
  keys:memoryKeys(), codex:new FakeLogin(),
  jobs:(agent:string, author:unknown, text:string) => roles.memberJob(agent, author, text),
  agents:() => roles.factoryAgents(),
});
roles.allowMembers((a:unknown) => team.isMember(a), () => team.settings().capacity === "team");
const capacity = team.capacity();
const taskHost = roles.taskHost()!;
const server = new HarnessServer({
  ledger, owner, broker:new core.CapabilityBroker(), agents:roles, ownerTurnsOnly:true,
  identity:team.verifier(),
  factories:factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, queueRole(taskHost, team))),
  makeLoop(sessionId:string, l:unknown, broker:unknown) {
    const role = roles.forSession(sessionId)!;
    const adapter = { async run(t:{ text:(s:string) => void }) { t.text("done"); return { outcome:"end" }; } };
    const engine = new core.AutoEngine({
      owner:owner.id, cwd, scope:role.name, accepts:role.accepts, members:capacity.members,
      route:{ preferred:"codex" }, adapters:{ claude:adapter, codex:adapter }, pool:capacity.pool(ownerPool),
    });
    const provider = { id:engine.id, authorize:(a:unknown) => engine.authorize(a), run:(req:unknown) => engine.run(req) };
    return new core.AgentLoop({
      ledger:l, sessionId, provider, broker, agent:{ kind:"agent", id:role.name },
      tools:[...role.tools], roleInstructions:role.instructions, turnPolicy:role.turnPolicy,
      workspaces:new core.WorkspaceManager("lazy", async () => new core.LocalWorkspace(cwd)),
    });
  },
});
const { url } = server.start();
ledger.subscribe((evt:unknown) => server.broadcast(evt));
roles.bind(server, 0, false);
const mounted:{ unmount():void }[] = [];
const done = () => {
  for (const m of mounted) m.unmount();
  server.stop(); roles.stop?.(); team.close?.(); ledger.close(); rmSync(home, { recursive:true, force:true });
};

// --- This app's bridge: the owner's bearer from the registration, members with their cookie ---
const [project] = projects(JSON.stringify({ Combined:cwd }));
const F = { factory:scope.factory };
// Every bridge -> host request, with the host's status.
const wire:{ method:string; path:string; status:number; body?:unknown }[] = [];
const transport = async (u:string, init:RequestInit) => {
  const req = new Request(u, init);
  const body = ["POST", "PATCH", "PUT"].includes(req.method) ? await req.clone().json().catch(() => undefined) : undefined;
  const res = await realFetch(req);
  const parsed = new URL(req.url);
  wire.push({ method:req.method, path:parsed.pathname + parsed.search, status:res.status, body });
  return res;
};
const store = new Sessions();
async function run(op:string, extra:Record<string, unknown> = {}, cookie = "") {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", body:JSON.stringify({ ...extra, op, project:project!.id }),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json", ...(cookie ? { cookie } : {}) },
  }), () => { throw new Error("no sockets"); }, async () => ({ base:url.replace(/\/$/, ""), token:server.ownerToken }), () => [project!], transport, store);
  const text = await res.text();
  return { status:res.status, json:text ? JSON.parse(text) : null, text, cookies:res.headers.getSetCookie() };
}
// The "browser": lib/client's rpc posts to /api/factory; here that request goes to the bridge
// as whoever is signed in.
let browser = "";
globalThis.fetch = (async (input:unknown, init?:RequestInit) => {
  if (input !== "/api/factory") return realFetch(input as Request, init);
  const params = JSON.parse(String(init!.body)) as Record<string, unknown>;
  const r = await run(String(params.op), params, browser);
  return new Response(r.text, { status:r.status, headers:{ "content-type":"application/json" } });
}) as typeof fetch;
// rpc as a component sends it, for a given sign-in.
const call = (cookie = "") => async (params:Record<string, unknown>) => {
  const r = await run(String(params.op), { ...F, ...params }, cookie);
  if (r.status >= 400) throw Object.assign(new Error(r.json?.error ?? "failed"), { status:r.status, code:r.json?.code });
  return r.json;
};
const closedRequests = () => wire.filter(w => /[?&]scope=closed\b/.test(w.path));

// --- Synthetic work: 3 open tasks (one with a 2,014-character request) and 60 closed ----------
const queue = taskHost.queue;
const create = (by:typeof owner, text:string, extra:Record<string, unknown> = {}) =>
  queue.create(by, { text, source:by.id === owner.id ? "api" : "member", ...extra }).task.id as number;
const firstLine = "Investigate why nightly exports time out for the largest workspaces and collect timings per stage";
const longRequest = (firstLine + "\n\n" + "Collect timings per stage, then compare them with last month. ".repeat(40)).slice(0, 2000) + " END-OF-BRIEF.";
assert.equal(longRequest.length, 2014);
const openIds = [
  create(owner, longRequest),
  create(owner, "The board header wraps on small screens. Fix it.\nKeep the picker visible."),
  create(owner, "Rotate the staging certificates before Friday."),
];
const closedIds:number[] = [];
for (let n = 1; n <= 60; n++) {
  const id = create(owner, "Closed task " + n + ": tidy the export logs.");
  queue.update(owner, id, { status:n % 3 ? "done" : "cancelled" });
  closedIds.push(id);
}

try {
  const first = T.decodeBoard((await run("tasks", { ...F, scope:"open" })).json);
  assert.equal(first.access, "ready", "the board loads");
  const FEED = first.access === "ready" && T.isFeed(first.tasks);
  console.log("BRANCH", FEED ? "#595 feed: the open list carries titleSource (host-paged history, Rename)"
    : "older host: no titleSource on the open list (scope=all history, no Rename)", "· backend", BACKEND.split("/").pop());

  await test("the board renders the open work untruncated: 3 open cards, no closed task among them", async () => {
    wire.length = 0;
    const b = mount(Board, { project:project!.id, factory:F.factory });
    mounted.push(b);
    await until("open cards", () => find(b.out, e => e.type === Columns).length === 1);
    const open = find(b.out, e => e.type === Columns)[0]!.props.open as import("../lib/tasks").TaskSummary[];
    assert.deepEqual(open.map(t => t.id).sort((x, y) => x - y), openIds);
    // A derived title is one clamped line, the host's words; the request stays in the detail.
    const long = open.find(t => t.id === openIds[0])!;
    const card = TaskCard({ task:long, open() {} }) as unknown as El;
    const title = find(card, e => e.props.title === long.title)[0]!;
    assert.match(String(title.props.className), /line-clamp-1/);
    assert.ok(long.title.startsWith("Investigate why nightly exports") && !long.title.includes("END-OF-BRIEF"));
    assert.equal(long.titleSource, FEED ? "derived" : undefined);
    // History.
    (find(b.out, e => e.props["aria-pressed"] !== undefined)[0]!.props.onClick as () => void)();
    if (FEED) {
      await until("first closed page", () => (find(b.out, e => e.type === PagedHistory)[0]?.props.tasks as unknown[] | undefined)?.length === 50);
      const paged = () => find(b.out, e => e.type === PagedHistory)[0]!;
      assert.equal(paged().props.end, false);
      (paged().props.older as () => void)();
      await until("older page", () => (paged().props.tasks as unknown[]).length === 60 && paged().props.end === true);
      const ids = (paged().props.tasks as { id:number }[]).map(t => t.id);
      assert.equal(new Set(ids).size, 60, "no duplicates across pages");
      assert.deepEqual([...ids].sort((x, y) => x - y), closedIds, "exactly the 60 closed tasks");
      const pages = closedRequests().map(w => w.path.replace(/before=[A-Za-z0-9_-]+/, "before=<cursor>"));
      assert.ok(pages.includes("/factories/" + F.factory + "/tasks?scope=closed"), pages.join(","));
      assert.ok(pages.includes("/factories/" + F.factory + "/tasks?scope=closed&before=<cursor>"), pages.join(","));
      assert.equal(wire.filter(w => w.path.includes("scope=all")).length, 0, "no scope=all on the #595 host");
    } else {
      await until("client-side history", () => find(b.out, e => e.type === HistoryList).length === 1);
      const list = find(b.out, e => e.type === HistoryList)[0]!;
      const page = T.historyPage(list.props.tasks as import("../lib/tasks").TaskSummary[], 20);
      assert.equal(page.total, 60, "the whole list arrives and is paged here");
      assert.equal(find(b.out, e => e.type === PagedHistory).length, 0);
      assert.equal(closedRequests().length, 0, "no scope=closed request is sent at all: " + wire.map(w => w.path).join(","));
      assert.ok(wire.some(w => w.path.endsWith("?scope=all")), "today's scope=all");
    }
    b.unmount();
  });

  if (FEED) {
    await test("closed paging through the bridge: 50, then 10 via the opaque cursor, next null at the end", async () => {
      const open = await call()({ op:"tasks", scope:"open" });
      assert.equal(open.tasks.length, 3, "open is never truncated");
      const page1 = T.decodeBoard(await call()({ op:"tasks", scope:"closed" }));
      assert.ok(page1.access === "ready" && page1.tasks.length === 50 && typeof page1.next === "string");
      const page2 = T.decodeBoard(await call()({ op:"tasks", scope:"closed", before:(page1 as { next:string }).next }));
      assert.ok(page2.access === "ready" && page2.tasks.length === 10 && page2.next === null);
      const joined = T.closedHistory([(page1 as { tasks:[] }).tasks, (page2 as { tasks:[] }).tasks]);
      assert.equal(joined.length, 60);
    });

    await test("owner Rename round trip through the detail: one PATCH {revision, title}; the detail then shows the retitle", async () => {
      const id = openIds[1]!;
      const d = mount(Detail, { project:project!.id, factory:F.factory, id, known:[], workers:[], board:{ canEdit:true }, depth:1, origin:id,
        open() {}, back() {}, close() {}, gone() {}, refreshBoard() {}, owner:true } as never);
      mounted.push(d);
      const header = () => find(d.out, e => e.type === DetailHeader)[0];
      const changes = () => find(d.out, e => e.type === DetailBody)[0];
      await until("detail", () => !!(changes()?.props.rename as El | undefined));
      const before = String(header()!.props.title);
      assert.equal(before, "The board header wraps on small screens. Fix it.", "the derived title, as the host wrote it");
      const rename = changes()!.props.rename as El;
      assert.equal(rename.type, RenameTitle);
      const editor = mount(RenameTitle, rename.props as never);
      mounted.push(editor);
      const el = (match:(e:El) => boolean) => find(editor.out, match)[0];
      (el(e => e.props["data-rename-open"] === true)!.props.onClick as () => void)();
      await until("editor", () => !!el(e => "onKeyDown" in e.props));
      const input = () => el(e => "onKeyDown" in e.props)!;
      (input().props.onChange as (e:unknown) => void)({ target:{ value:"Board header fits at 360px" } });
      await until("typed", () => input().props.value === "Board header fits at 360px");
      wire.length = 0;
      (input().props.onKeyDown as (e:unknown) => void)({ key:"Enter", preventDefault() {}, nativeEvent:{} });
      await until("saved", () => !el(e => "onKeyDown" in e.props));
      const patches = wire.filter(w => w.method === "PATCH");
      assert.equal(patches.length, 1);
      assert.equal(patches[0]!.status, 200);
      assert.deepEqual(Object.keys(patches[0]!.body as object).sort(), ["revision", "title"]);
      assert.equal((patches[0]!.body as { title:string }).title, "Board header fits at 360px");
      await until("detail refreshed", () => header()!.props.title === "Board header fits at 360px");
      const body = find(d.out, e => e.type === DetailBody)[0]!;
      const detail = body.props.detail as import("../lib/tasks").TaskDetail;
      assert.equal(detail.task.titleSource, "explicit");
      const line = detail.activity.find(a => a.kind === "retitled")!;
      assert.ok(line, "a retitled activity");
      assert.equal(describe(line), "renamed it from “" + before + "” to “Board header fits at 360px”");
      assert.equal(T.who(line.actor), "owner");
      editor.unmount(); d.unmount();
    });

    await test("a stale revision is a 409: the field gets the conflict words with the re-read task, and the host keeps its title", async () => {
      const id = openIds[2]!;
      const current = queue.get(id);
      queue.update(owner, id, { urgency:"high" }); // someone changes it after it was opened
      wire.length = 0;
      const r = await renameTask(call(), id, current.revision, "Staging certificates rotated", current.title);
      assert.equal(r.kind, "conflict");
      assert.ok(r.kind === "conflict" && r.task?.revision === queue.get(id).revision && /changed since you opened it/.test(r.message));
      assert.deepEqual(wire.map(w => w.method + " " + w.status), ["PATCH 409", "GET 200"], "one PATCH, then the re-read");
      assert.equal(queue.get(id).title, current.title, "unchanged on the host");
    });

    await test("members: renaming a task they didn't request is 403 (bridge and host); their own task renames", async () => {
      const signIn = async (member:string, role:string) => {
        const added = await run("member-set", { ...F, member, role });
        assert.equal(added.status, 200, added.text);
        const signed = await run("sign-in", { enrollmentToken:added.json.enrollmentToken });
        assert.equal(signed.status, 200, signed.text);
        const cookie = signed.cookies.map(c => c.split(";")[0]).join("; ");
        const principal = String((await run("session", {}, cookie)).json.principal);
        return { cookie, principal, id:principal.replace(/^user:/, "") };
      };
      const kabir = await signIn("kabir", "user");
      const priya = await signIn("priya", "admin");
      const theirs = create({ kind:"user", id:kabir.id, name:"Kabir" }, "Kabir: export my team's invoices.");
      const shared = create(owner, "Owner: shared work everyone can read.");
      queue.update(owner, shared, { visibility:"team" });

      // Kabir on the owner's shared task: the bridge refuses from host caps, and so does the host.
      wire.length = 0;
      const own = queue.get(shared);
      const refused = await renameTask(call(kabir.cookie), shared, own.revision, "Kabir renames the owner's task", own.title);
      assert.ok(refused.kind === "failed" && /can't rename this task/.test(refused.message), JSON.stringify(refused));
      assert.equal(wire.filter(w => w.method === "PATCH").length, 0, "the bridge stopped it (caps.canEdit is false)");
      const sid = kabir.cookie.split("; ").find(c => c.startsWith("lxf_member="))?.slice("lxf_member=".length);
      const token = store.get(sid)?.token;
      assert.ok(token, "member session");
      const direct = await realFetch(url.replace(/\/$/, "") + "/factories/" + F.factory + "/tasks/" + shared, {
        method:"PATCH", headers:{ authorization:"Bearer " + token, "content-type":"application/json" },
        body:JSON.stringify({ revision:own.revision, title:"Kabir renames the owner's task" }) });
      assert.equal(direct.status, 403, "the host refuses it on its own");

      // Priya (admin) on Kabir's task: caps allow editing, the host refuses the rename (403).
      wire.length = 0;
      const k = queue.get(theirs);
      const admin = await renameTask(call(priya.cookie), theirs, k.revision, "Priya renames Kabir's task", k.title);
      assert.ok(admin.kind === "failed" && /can't rename this task/.test(admin.message), JSON.stringify(admin));
      assert.deepEqual(wire.filter(w => w.method === "PATCH").map(w => w.status), [403], "the host's 403");

      // Rename is offered only where the host would allow it.
      const kb = T.decodeBoard((await run("tasks", { ...F, scope:"open" }, kabir.cookie)).json);
      const pb = T.decodeBoard((await run("tasks", { ...F, scope:"open" }, priya.cookie)).json);
      assert.ok(kb.access === "ready" && pb.access === "ready");
      if (kb.access !== "ready" || pb.access !== "ready") return;
      const viewer = (b:typeof kb & { access:"ready" }) => ({ owner:false, member:true, principal:b.principal, role:b.role });
      assert.equal(kb.principal, kabir.principal);
      assert.equal(T.canRename(kb.tasks.find(t => t.id === theirs)!, viewer(kb)), true, "Kabir, own task");
      assert.equal(T.canRename(kb.tasks.find(t => t.id === shared)!, viewer(kb)), false, "Kabir, owner's task");
      assert.equal(T.canRename(pb.tasks.find(t => t.id === theirs)!, viewer(pb)), false, "Priya, Kabir's task");

      // Kabir renames his own task.
      const r = await renameTask(call(kabir.cookie), theirs, queue.get(theirs).revision, "Export invoices for my team", k.title);
      assert.ok(r.kind === "saved" && r.task?.title === "Export invoices for my team", JSON.stringify(r));
      const detail = T.decodeDetail((await run("task", { ...F, id:theirs }, kabir.cookie)).json)!;
      const line = detail.activity.find(a => a.kind === "retitled")!;
      assert.equal(line.actor.id, kabir.id);
    });
  } else {
    await test("older host: Rename is hidden in the detail, and a rename sent anyway fails on the field without a crash", async () => {
      const id = openIds[1]!;
      const d = mount(Detail, { project:project!.id, factory:F.factory, id, known:[], workers:[], board:{ canEdit:true }, depth:1, origin:id,
        open() {}, back() {}, close() {}, gone() {}, refreshBoard() {}, owner:true } as never);
      mounted.push(d);
      const header = () => find(d.out, e => e.type === DetailHeader)[0];
      await until("detail", () => !!header() && String(header()!.props.title).startsWith("The board header"));
      assert.equal(find(d.out, e => e.type === DetailBody)[0]!.props.rename, undefined, "no Rename without titleSource");
      d.unmount();
      const t = queue.get(id);
      const r = await renameTask(call(), id, t.revision, "Board header fits at 360px", t.title);
      console.log("  older host answered a rename with:", r.kind, "·", "message" in r ? r.message : "");
      assert.ok(r.kind === "failed" || r.kind === "unsupported", "words for the field, never an exception");
      assert.equal(queue.get(id).title, t.title, "nothing changed on the host");
    });
  }
} finally {
  done();
}
console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
