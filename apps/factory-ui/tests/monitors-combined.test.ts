// Monitors end to end (#446): backend-lead's #432 host code (08ab5e5, merged into this branch)
// behind this app's real bridge. A fake clock and stub adapters: no provider, no real timer.
//   bun tests/monitors-combined.test.ts [--tmp=<dir>]
// The wake must reach only its own worker, never surface as a visible message in the owner's
// chat (only internal events), and the owner view's nextWakeAt must advance.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Pool, type Principal, type ToolCtx, type ToolDef,
} from "../../../packages/core/src/index";
import { HarnessServer } from "../../../packages/server/src/server";
import { Roles } from "../../../packages/cli/src/roles";
import { factoryCommand } from "../../../packages/cli/src/factoryInit";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import { isInternal } from "../lib/protocol";
import { Sessions } from "../lib/session";
const LEAD_TEAM = new URL("../../../packages/core/test/fixtures/lead-team", import.meta.url).pathname;

const arg = (name:string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
// Some sandboxes deny /tmp; default to the app's git-ignored build directory.
const TMP = resolve(arg("tmp") ?? join(import.meta.dir, "../.next/monitors-combined"));
mkdirSync(TMP, { recursive: true });
const H = 3_600_000, T0 = 1_800_000_000_000;
const owner:Principal = { kind:"user", id:"owner", name:"owner" };

const home = mkdtempSync(join(TMP, "lm-"));
const cwd = join(home, "project");
mkdirSync(cwd);
await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root:home, cwd });
const ledger = new Ledger(join(home, "ledger.db"));
let now = T0;
const roles = new Roles(ledger, cwd, home, undefined, { now:() => now });
const runs:{ agent:string; author:string }[] = [];
const pool:Pool = { async accounts() { return [{ provider:"claude", name:"owner-max", tags:[] }]; }, limits() { return undefined; }, record() {} };
const server = new HarnessServer({
  ledger, owner, broker:new CapabilityBroker(), agents:roles, ownerTurnsOnly:true,
  makeLoop(sessionId, l, broker) {
    const role = roles.forSession(sessionId)!;
    let author = "";
    const adapter:Adapter = { async run(t) { runs.push({ agent:role.name, author }); t.text("checked CI"); return { outcome:"end" }; } };
    const engine = new AutoEngine({ owner:owner.id, cwd, scope:role.name, accepts:role.accepts,
      route:{ preferred:"claude" }, adapters:{ claude:adapter, codex:adapter }, pool });
    const provider = { id:engine.id, authorize:(a:Principal) => engine.authorize(a),
      run:(req:Parameters<AutoEngine["run"]>[0]) => { author = req.author.kind + ":" + req.author.id; return engine.run(req); } };
    return new AgentLoop({ ledger:l, sessionId, provider, broker, agent:{ kind:"agent", id:role.name }, tools:[],
      workspaces:new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)) });
  },
});
const { url } = server.start();
roles.bind(server, 0, false);
const done = () => { server.stop(); ledger.close(); rmSync(home, { recursive:true, force:true }); };

try {
  const names = roles.factoryAgents().map(a => a.name);
  const worker = "orchestrator";
  const tool = roles.forSession(roles.sessions.get(worker)!)!.tools.find((t:ToolDef) => t.spec.name === "monitors")!;
  const idle = async () => {
    for (let i = 0; i < 400; i++) {
      const jobs = roles.manage("list_agents", {}) as { running:boolean; queued:number }[];
      if (jobs.every(j => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw new Error("agents did not go idle");
  };

  // The worker creates its own monitor with its own tool, every 5h (the contract's path).
  const created = JSON.parse(String(await tool.run({ action:"create", reason:"every five hours check CI", every:"5h" },
    { author:owner, sessionId:roles.sessions.get(worker)!, workspace:async () => { throw new Error("no"); } } as unknown as ToolCtx))).monitor;
  assert.ok(created?.id, "monitor created");

  // The owner view goes through this app's bridge with the owner bearer from the host registration.
  const [project] = projects(JSON.stringify({ Combined:cwd }));
  const host = { base:"http://127.0.0.1:" + new URL(url).port, token:server.ownerToken };
  const view = async () => {
    const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
      method:"POST", body:JSON.stringify({ op:"monitors", project:project!.id, agent:worker }),
      headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json" },
    }), () => { throw new Error("no sockets"); }, async () => host, () => [project!], fetch, new Sessions());
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as { status:string; monitors:{ id:string; nextWakeAt:number | null; lastOutcome:{ status:string } | null; scheduleText:string; state:string }[] };
  };
  const before = await view();
  assert.equal(before.status, "ok");
  const row0 = before.monitors.find(m => m.id === created.id)!;
  assert.deepEqual([row0.scheduleText, row0.state, row0.nextWakeAt, row0.lastOutcome], ["Every 5 hours", "active", T0 + 5 * H, null]);
  console.log("PASS the owner view lists the worker's own Every 5 hours monitor through the bridge");

  const visibleBefore = new Map(names.map(n => [n, ledger.events(roles.sessions.get(n)!).filter(e => !isInternal(e)).length]));
  now = T0 + 5 * H;
  roles.tick(now);
  roles.tick(now); // a repeated tick at the same time queues nothing more
  await idle();
  assert.deepEqual(runs, [{ agent:worker, author:"agent:monitor:" + worker }], "exactly one wake, for the scheduled worker only");
  for (const n of names.filter(x => x !== worker))
    assert.ok(!ledger.events(roles.sessions.get(n)!).some(e => e.kind === "message.user"), n + " was not woken");
  console.log("PASS one fake-clock wake reaches only " + worker + ", as monitor:" + worker);

  const events = ledger.events(roles.sessions.get(worker)!);
  const wake = events.filter(e => e.kind === "message.user" && e.author.kind === "agent");
  assert.deepEqual(wake.map(e => [e.author.id, e.internal]), [["monitor:" + worker, true]], "the wake input is host-marked internal");
  // What the owner's chat shows is the ledger minus internal events (the #443 gate). The wake
  // turn added nothing visible: no message.user and no agent reply in the owner's session.
  const visible = events.filter(e => !isInternal(e));
  assert.equal(visible.length, visibleBefore.get(worker), "no visible event from the wake turn");
  assert.ok(!visible.some(e => e.kind === "message.user" && e.author.kind === "agent"));
  assert.ok(events.some(e => e.kind === "message.agent" && e.internal === true && JSON.stringify(e.payload).includes("checked CI")),
    "the turn did run and its reply is internal, so the empty visible diff is meaningful");
  console.log("PASS the wake and its turn are internal: nothing visible in the owner's session");

  const after = await view();
  const row1 = after.monitors.find(m => m.id === created.id)!;
  assert.equal(row1.nextWakeAt, T0 + 10 * H, "nextWakeAt advanced by one interval on its phase");
  assert.equal(row1.lastOutcome?.status, "ok");
  console.log("PASS the owner view's nextWakeAt advances from T0+5h to T0+10h and the outcome is ok");
} finally {
  done();
}
