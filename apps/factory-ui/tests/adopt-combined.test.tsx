// Owner Adopt end to end (#1057): the real host at b91aa5a (#801) behind this app's bridge and
// the board's real markup. Mirrors taskQueue.host.test.ts "initiator: untraceable work is kept for
// the owner, adopted once…": Roles' job store and scheduler, HarnessServer HTTP routes, TeamStore,
// AgentLoop and AutoEngine with a fake adapter. No provider, no keychain (in-memory keys), no network.
//   bun tests/adopt-combined.test.tsx [--backend=<checkout of b91aa5a or later; default this repo>] [--tmp=<dir>]
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import { TaskCard } from "../app/tasks/board";
import { DetailBody, adoptedText } from "../app/tasks/detail";
import { adoptTask, newDraft } from "../app/tasks/actions";
import { capNames, decodeBoard, decodeDetail, holdOf, type Caps, type TaskDetail } from "../lib/tasks";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { requireBackend } from "./combined-backend";
const LEAD_TEAM = new URL("../../../packages/core/test/fixtures/lead-team", import.meta.url).pathname;

const arg = (name:string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const BACKEND = requireBackend("packages/cli/src/taskQueueApi.ts", "checkout of b91aa5a or later");
// Some sandboxes deny /tmp; default to the app's git-ignored build directory.
const TMP = resolve(arg("tmp") ?? join(import.meta.dir, "../.next/adopt-combined"));
mkdirSync(TMP, { recursive:true });
const load = (p:string) => import(join(BACKEND, p)) as Promise<any>;
const core = await load("packages/core/src/index.ts");
const { HarnessServer } = await load("packages/server/src/server.ts");
const { Roles } = await load("packages/cli/src/roles.ts");
const { factoryCommand } = await load("packages/cli/src/factoryInit.ts");
const { TeamStore, teamSettingsApi } = await load("packages/cli/src/teamCredentials.ts");
const { opensWakes } = await load("packages/cli/test/opensWakes.ts");
const { factoryRoutes, queueRole, taskQueueApi } = await load("packages/cli/src/taskQueueApi.ts");

async function test(name:string, check:() => Promise<void>) { await check(); console.log("PASS", name); }
const render = (n:React.ReactNode) => renderToStaticMarkup(<UIProvider>{n}</UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
const all = (v:boolean) => Object.fromEntries(capNames.map(n => [n, v])) as Caps;
const noop = () => {};
const body = (detail:TaskDetail, owner:boolean) => render(<DetailBody detail={detail} known={[]} workers={[]} caps={all(owner)}
  pending={false} notice={null} conflict={null} draft={newDraft()} open={noop} update={noop} reapply={noop} dismiss={noop}
  setDraft={noop} reply={noop} owner={owner}/>);
const owner = { kind:"user", id:"owner", name:"owner" };

// --- The host, as taskQueue.host.test.ts builds it -----------------------------------------------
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

const home = mkdtempSync(join(TMP, "lm-adopt-"));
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
const runs:{ agent:string }[] = [];
const server = new HarnessServer({
  ledger, owner, broker:new core.CapabilityBroker(), agents:roles, ownerTurnsOnly:true,
  identity:team.verifier(),
  factories:factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, queueRole(taskHost, team))),
  makeLoop(sessionId:string, l:unknown, broker:unknown) {
    const role = roles.forSession(sessionId)!;
    const adapter = { async run(t:{ text:(s:string) => void }) { runs.push({ agent:role.name }); t.text("done"); return { outcome:"end" }; } };
    const engine = new core.AutoEngine({
      owner:owner.id, cwd, scope:role.name, accepts:role.accepts, members:capacity.members,
      route:{ preferred:"codex" }, adapters:{ claude:opensWakes(adapter), codex:opensWakes(adapter) }, pool:capacity.pool(ownerPool),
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
// Every delivery the host submits, with the initiator it bills (as captureSubmits does).
const submits:{ session:string; initiator?:string }[] = [];
const submit = server.submit.bind(server);
server.submit = (session:string, principal:unknown, text:string, stream?:string, images?:unknown[], opts:any = {}) => {
  submits.push({ session, ...(opts.initiator ? { initiator:opts.initiator.kind + ":" + opts.initiator.id } : {}) });
  return submit(session, principal, text, stream, images, opts);
};
const idle = async () => {
  for (let i = 0; i < 600; i++) {
    const jobs = roles.manage("list_agents", {}) as { running:boolean; queued:number }[];
    if (jobs.every(j => !j.running && !j.queued)) return;
    await Bun.sleep(5);
  }
  throw new Error("agents did not go idle");
};
const done = () => { server.stop(); roles.stop?.(); team.close?.(); ledger.close(); rmSync(home, { recursive:true, force:true }); };

// --- This app's bridge over HTTP: the owner bearer from the registration, members with their cookie ---
const [project] = projects(JSON.stringify({ Combined:cwd }));
const F = { factory:scope.factory };
const wire:{ method:string; path:string; auth:string | null; body?:unknown }[] = [];
const transport = async (u:string, init:RequestInit) => {
  const req = new Request(u, init);
  const body = ["POST", "PATCH", "PUT"].includes(req.method) ? await req.clone().json().catch(() => undefined) : undefined;
  wire.push({ method:req.method, path:new URL(req.url).pathname, auth:req.headers.get("authorization"), body });
  return fetch(req);
};
const store = new Sessions();
async function run(op:string, extra:Record<string, unknown> = {}, cookie = "") {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", body:JSON.stringify({ op, project:project!.id, ...extra }),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json", ...(cookie ? { cookie } : {}) },
  }), () => { throw new Error("no sockets"); }, async () => ({ base:url.replace(/\/$/, ""), token:server.ownerToken }), () => [project!], transport, store);
  const text = await res.text();
  return { status:res.status, json:text ? JSON.parse(text) : null, text, cookies:res.headers.getSetCookie() };
}
// The browser's rpc: non-2xx becomes an error with the host's words.
const call = async (params:Record<string, unknown>) => {
  const r = await run(String(params.op), { ...F, ...Object.fromEntries(Object.entries(params).filter(([k]) => k !== "op")) });
  if (r.status >= 400) throw Object.assign(new Error(r.json?.error ?? "failed"), { status:r.status, code:r.json?.code });
  return r.json;
};
const orchestrator = () => roles.sessions.get("orchestrator")!;
const ran = () => submits.filter(s => s.session === orchestrator());
// A kept job's row in the host's job store, by its delivery key ("factory:" + message id). Delivered rows end "done".
const jobStatus = (delivery:string) => ((roles as any).store["db"]
  .query("SELECT status FROM jobs WHERE target='orchestrator' AND delivery=?").get(delivery) as { status?:string } | null)?.status;

try {
  let held = 0, revision = 0, heldDelivery = "";

  await test("an agent-root write with no initiator is held by the host; the owner's board shows it held", async () => {
    const runtime = (roles as any).factory;
    const orphan = runtime.send("backend-lead", "orchestrator", "message", "Orphan note", "o1", undefined, true);
    held = orphan.task;
    heldDelivery = "factory:" + orphan.id;
    await (roles as any).flushFactory("orchestrator");
    await idle();
    roles.tick(Date.now());
    await idle();
    assert.deepEqual([taskHost.queue.get(held).status, taskHost.queue.get(held).needsOwner], ["blocked", true]);
    assert.equal(ran().length, 0, "nothing ran yet");
    assert.equal(jobStatus(heldDelivery), "parked", "the job is kept, not failed");

    const board = decodeBoard((await run("tasks", F)).json);
    assert.equal(board.access, "ready");
    assert.ok(board.access === "ready" && board.role === "owner", "the host says owner");
    const card = board.access === "ready" ? board.tasks.find(t => t.id === held) : undefined;
    assert.ok(card && card.status === "blocked" && card.needsOwner);
    const detail = decodeDetail((await run("task", { ...F, id:held })).json)!;
    revision = detail.task.revision;
    const hold = holdOf(detail);
    assert.equal(hold?.code, "initiator_unattributed", "the typed code reached the board through the bridge");
    assert.match(hold?.text ?? "", /\S/, "the host's own note text");
    assert.equal(card!.message.headline, "Decide whether this runs", "the host's message reached the board through the bridge");
    assert.match(render(<TaskCard task={card!} needs={{}} open={noop}/>), />Decide whether this runs<.*Adopt it to run it once, billed to you, or cancel it\./);
    const html = body(detail, true);
    assert.ok(html.includes(">Decide whether this runs</h3>"));
    assert.match(html, /aria-describedby="task-adopt-note"[^>]*>Adopt<\/button>/);
  });

  await test("a member sees the held job without Adopt, and the bridge refuses a member's adopt with zero host calls", async () => {
    const added = await run("member-set", { ...F, member:"kabir", role:"user" });
    assert.equal(added.status, 200, added.text);
    const signed = await run("sign-in", { enrollmentToken:added.json.enrollmentToken });
    assert.equal(signed.status, 200, signed.text);
    const cookie = signed.cookies.map(c => c.split(";")[0]).join("; ");
    const board = decodeBoard((await run("tasks", F, cookie)).json);
    assert.equal(board.access, "ready");
    // Everyone in the project sees the whole Queue (task 874), a held job too. Whether it runs is the owner's decision.
    const card = board.access === "ready" ? board.tasks.find(t => t.id === held) : undefined;
    assert.ok(card, "the teammate sees the held job");
    assert.deepEqual([card.message.state, card.message.label, card.message.act], ["waiting", "Waiting for the owner", undefined]);
    const detail = decodeDetail((await run("task", { ...F, id:held }, cookie)).json)!;
    for (const html of [render(<TaskCard task={card} needs={{}} open={noop}/>), body(detail, false)])
      assert.doesNotMatch(html, />Adopt<|Adopt it|billed to you|Decide whether this runs/);
    const n = wire.length;
    const tried = await run("task-update", { ...F, id:held, revision, adopt:true }, cookie);
    assert.equal(tried.status, 403);
    assert.equal(wire.length, n, "zero host calls");
    // The host refuses too, independently of the bridge: the member's own bearer straight to the route.
    const sid = cookie.split("; ").find(c => c.startsWith("lxf_member="))?.slice("lxf_member=".length);
    const token = store.get(sid)?.token;
    assert.ok(token, "member session found");
    const direct = await fetch(url.replace(/\/$/, "") + "/factories/" + scope.factory + "/tasks/" + held,
      { method:"PATCH", headers:{ authorization:"Bearer " + token, "content-type":"application/json" }, body:JSON.stringify({ revision, adopt:true }) });
    assert.equal(direct.status, 403, "host refused the member");
    assert.equal(taskHost.queue.get(held).status, "blocked", "still held");
  });

  await test("owner Adopt: exactly {revision, adopt:true}; the kept job runs once, for the owner, and the task moves on", async () => {
    const n = wire.length;
    const r = await adoptTask(call, held, revision);
    assert.equal(r.kind, "adopted");
    assert.deepEqual(wire.slice(n).filter(w => w.method === "PATCH").map(w => [w.path, w.auth, w.body]),
      [["/factories/" + scope.factory + "/tasks/" + held, "Bearer " + server.ownerToken, { revision, adopt:true }]]);
    assert.ok(r.kind === "adopted" && r.task?.status === "queued" && r.task.needsOwner === false);
    assert.equal(adoptedText(r as never).startsWith("Adopted. It runs once for you. Now: Queued"), true);
    await idle();
    roles.tick(Date.now());
    await idle();
    assert.deepEqual(ran().map(s => s.initiator), ["user:" + owner.id], "exactly once, billed to the owner");
    assert.equal(jobStatus(heldDelivery), "done", "the kept job itself was delivered");
    const after = decodeDetail((await run("task", { ...F, id:held })).json)!;
    assert.notEqual(after.task.status, "blocked");
    assert.equal(after.task.needsOwner, false);
    assert.equal(holdOf(after), null);
    assert.ok(after.activity.some(a => a.code === "initiator_adopted"));
    assert.doesNotMatch(body(after, true), />Adopt</, "no Adopt once it's moved on");
  });

  await test("a second Adopt is 409 Already handled: one PATCH, no second run", async () => {
    const current = decodeDetail((await run("task", { ...F, id:held })).json)!;
    const n = wire.length;
    const again = await adoptTask(call, held, current.task.revision);
    assert.equal(again.kind, "handled");
    assert.equal(wire.slice(n).filter(w => w.method === "PATCH").length, 1, "never retried");
    assert.match(adoptedText(again as never), /^Already handled\. Now: /);
    const stale = await adoptTask(call, held, revision);
    assert.equal(stale.kind, "handled", "a stale revision is also handled, not an error");
    await idle();
    roles.tick(Date.now());
    await idle();
    assert.equal(ran().length, 1, "still exactly one run");
  });

  await test("a billing-refused task keeps its reason and has no Adopt; a held task the owner cancels has none either", async () => {
    const runtime = (roles as any).factory;
    // As the host test does: the team pool refuses to bill a non-member, so the task is blocked with that reason.
    const hook = runtime.turnInitiatorOf;
    runtime.turnInitiatorOf = () => ({ kind:"user", id:"anna" });
    const refusedId = runtime.send("orchestrator", "frontend-lead", "message", "Member-started work", "r1", undefined, true).task;
    runtime.turnInitiatorOf = hook;
    await (roles as any).flushFactory("frontend-lead");
    await idle();
    assert.deepEqual([taskHost.queue.get(refusedId).status, taskHost.queue.get(refusedId).needsOwner], ["blocked", false]);
    const refused = decodeDetail((await run("task", { ...F, id:refusedId })).json)!;
    assert.equal(holdOf(refused), null);
    assert.match(refused.task.message.text, /anna/, "the ticket says the host's reason");
    assert.notEqual(refused.task.message.headline, "Decide whether this runs");
    assert.doesNotMatch(body(refused, true), />Adopt</);

    // A second untraceable write, held, then cancelled by the owner: closed work is never offered for adoption.
    const second = runtime.send("backend-lead", "orchestrator", "message", "Second orphan", "o2", undefined, true);
    const orphan = second.task;
    await (roles as any).flushFactory("orchestrator");
    await idle();
    roles.tick(Date.now());
    await idle();
    let detail = decodeDetail((await run("task", { ...F, id:orphan })).json)!;
    assert.equal(holdOf(detail)?.code, "initiator_unattributed", "held first");
    const cancelled = await run("task-update", { ...F, id:orphan, revision:detail.task.revision, status:"cancelled" });
    assert.equal(cancelled.json.status, "cancelled", cancelled.text);
    detail = decodeDetail((await run("task", { ...F, id:orphan })).json)!;
    assert.equal(holdOf(detail), null);
    assert.doesNotMatch(body(detail, true), />Adopt</);
    const late = await adoptTask(call, orphan, detail.task.revision);
    assert.equal(late.kind, "handled", "the host refuses closed work (409); the board says Already handled");
    await idle();
    roles.tick(Date.now());
    await idle();
    // The orchestrator only gets the host's cancellation notice (assignee wake); the kept job never runs.
    assert.notEqual(jobStatus("factory:" + second.id), "done", "the cancelled orphan's kept job was never delivered");
    assert.equal(jobStatus(heldDelivery), "done");
    assert.equal(ran().filter(s => s.initiator === "user:" + owner.id).length, ran().length, "anything sent was for the owner, never another person");
  });
} finally {
  done();
}
