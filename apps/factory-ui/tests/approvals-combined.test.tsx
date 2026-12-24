// Owner approvals end to end (#693): backend-lead's #686 host code behind this app's real bridge
// and the real Approvals view markup. Mirrors packages/server/test/server.approvals.test.ts at 51dc9d3.
//   bun tests/approvals-combined.test.tsx [--backend=<checkout of 51dc9d3 or later; default this repo>]
// FakeProvider and a gated stub tool: no provider, no real approval, no secrets (the token is synthetic).
import assert from "node:assert/strict";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import { ApprovalDetails, ApprovalsView, type RowState } from "../app/approvals";
import { bridge } from "./as-owner";
import { decodeApprovalList, type PendingApproval } from "../lib/approvals";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { requireBackend } from "./combined-backend";

const arg = (name:string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const BACKEND = requireBackend("packages/server/src/server.ts", "checkout of 51dc9d3 or later");
type Core = typeof import("../../../packages/core/src/index");
const core = await import(join(BACKEND, "packages/core/src/index.ts")) as Core;
const { HarnessServer } = await import(join(BACKEND, "packages/server/src/server.ts")) as typeof import("../../../packages/server/src/server");
const { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager } = core;

async function test(name:string, check:() => Promise<void>) { await check(); console.log("PASS", name); }
const owner = { kind:"user", id:"aakash" } as const;
const orchestrator = { kind:"agent", id:"orchestrator" } as const;
const FACTORY = "software-factory";
const SECRET = "sk-" + "ant-" + "api03-" + "Z".repeat(40); // fake, split for secret scanners

const ledger = new Ledger(":memory:");
const broker = new CapabilityBroker();
const agentFor = new Map<string, string>();
const ran = new Map<string, number>();
const server = new HarnessServer({
  owner, ledger, broker, factoryId:FACTORY, port:0, hostname:"127.0.0.1",
  makeLoop:(sessionId:string, l:InstanceType<Core["Ledger"]>, b:InstanceType<Core["CapabilityBroker"]>, awaitApproval:never) => new AgentLoop({
    sessionId, ledger:l, broker:b, owner, agent:{ kind:"agent", id:agentFor.get(sessionId)! },
    provider:new FakeProvider([
      FakeProvider.toolCall("c1", "bash", { command:"deploy --token=" + SECRET + " && echo ok" }),
      FakeProvider.text("done"),
    ]),
    workspaces:new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
    onApprovalNeeded:awaitApproval, policy:{ bash:{ "*":"ask" } },
    tools:[{
      spec:{ name:"bash", description:"gated", inputSchema:{ type:"object" } },
      grounded:false, capability:() => null,
      run:async () => { ran.set(sessionId, (ran.get(sessionId) ?? 0) + 1); return "ran"; },
    }],
  }),
} as unknown as ConstructorParameters<typeof HarnessServer>[0]);
const { url } = server.start();
const base = "http://127.0.0.1:" + new URL(url).port;
const session = (agent:string) => { const id = ledger.createSession(); agentFor.set(id, agent); server.adopt(id); return id; };
const host = async (method:string, path:string, body?:object, token = server.ownerToken) => {
  const res = await fetch(base + path, { method, ...(body ? { body:JSON.stringify(body) } : {}),
    headers:{ authorization:"Bearer " + token, "content-type":"application/json" } });
  return { status:res.status, json:await res.json() as any };
};
async function waitFor(check:() => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  assert.ok(check(), "condition not reached");
}

// The bridge talks to the real host over HTTP with the owner bearer from the registration.
const [project] = projects(JSON.stringify({ Combined:"/fixtures/combined" }));
let bearer = server.ownerToken;
let beforeResolve:((path:string) => void) | undefined;
const seen:{ method:string; path:string; body?:unknown; text:string }[] = [];
const transport = async (u:string, init:RequestInit) => {
  const req = new Request(u, init), path = new URL(req.url).pathname + new URL(req.url).search;
  const body = req.method === "POST" ? await req.clone().json() : undefined;
  if (path.endsWith("/resolve")) beforeResolve?.(path);
  const res = await fetch(req);
  seen.push({ method:req.method, path, body, text:await res.clone().text() });
  return res;
};
const run = async (op:string, extra:Record<string, unknown> = {}) => {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", body:JSON.stringify({ op, project:project!.id, ...extra }),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json" },
  }), () => { throw new Error("no sockets"); }, async () => ({ base, token:bearer }), () => [project!], transport, new Sessions());
  const text = await res.text();
  return { status:res.status, json:text ? JSON.parse(text) : null, text };
};
const render = (rows:PendingApproval[], states:Record<string, RowState> = {}) => renderToStaticMarkup(<UIProvider>
  <ApprovalsView list={{ status:"ok", factory:FACTORY, approvals:rows }} rows={rows} error="" states={states} message=""
    decide={() => {}} retry={() => {}}/></UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");

// Two Factory workers, the owner's plain chat, and a request left with no waiting turn.
const queue = session("queue-runtime"), docs = session("docs"), chat = session("main");
const turns = [
  server.submit(queue, owner, "go"),
  // Delegated: the orchestrator hands docs a Queue task. The request is docs', not the orchestrator's.
  server.submit(docs, orchestrator, "Factory task 612: update the release notes"),
  server.submit(chat, owner, "go"),
];
await waitFor(() => server.liveApprovals(owner).length === 3);
const stale = broker.requestConfirmation("bash", owner, { kind:"agent", id:"docs" }, docs, { tool:"bash", input:{ command:"old" } });
const done = () => {
  for (const a of server.liveApprovals(owner)) server.resolveApproval(a.id, owner, "denied");
  return Promise.all(turns.map(t => t.done)).finally(() => { server.stop(); ledger.close(); });
};

try {
  let a:PendingApproval, b:PendingApproval;

  await test("the owner's list via the bridge: two workers only, attributed to the worker that asked, masked, no raw input", async () => {
    const r = await run("approvals");
    assert.equal(r.status, 200, r.text);
    assert.equal(seen.at(-1)!.path, "/approvals/pending?scope=factory");
    assert.equal(r.json.factory, FACTORY);
    const rows = r.json.approvals as PendingApproval[];
    assert.deepEqual(rows.map(x => x.worker).sort(), ["docs", "queue-runtime"], "owner chat and stale record excluded");
    assert.ok(!rows.some(x => x.id === stale.id));
    a = rows.find(x => x.worker === "queue-runtime")!; b = rows.find(x => x.worker === "docs")!;
    assert.equal(b.sessionId, docs, "delegated request belongs to the docs worker's session");
    for (const x of rows) {
      assert.equal(x.details, "deploy --token=[redacted] && echo ok");
      assert.equal(x.tool, "bash");
      assert.equal(typeof x.requestedAt, "number");
      assert.equal(x.task, undefined, "the host sends no task yet; the view never derives one");
    }
    const hostRows = JSON.parse(seen.at(-1)!.text).approvals as { worker:string; requester:string }[];
    assert.equal(hostRows.find(x => x.worker === "docs")!.requester, "agent:orchestrator", "the host knows who delegated");
    for (const text of [r.text, seen.at(-1)!.text]) assert.ok(!text.includes(SECRET));
    const html = render(rows);
    assert.match(html, /aria-label="2 pending"/);
    assert.match(html, /aria-label="Approve bash \(policy:bash\) for docs"/);
    assert.match(html, /aria-label="Approve bash \(policy:bash\) for queue-runtime"/);
    assert.ok(!html.includes(SECRET) && !html.includes("orchestrator") && !/>#\d+</.test(html), "no secret, no delegator, no derived task");
    assert.match(html, /data-slot="collapsible-trigger"[^>]*aria-expanded="false"/, "details collapsed by default");
    assert.doesNotMatch(html, /deploy --token/, "closed details aren't rendered");
    const open = renderToStaticMarkup(<ApprovalDetails details={rows[0]!.details!} defaultOpen/>);
    assert.match(open, /<pre[^>]*>deploy --token=\[redacted\] &amp;&amp; echo ok<\/pre>/);
    assert.ok(!open.includes(SECRET));
  });

  await test("member 403 and wrong Factory 404 at the host; a refusing host is an error in the bridge, not a settled row", async () => {
    const invite = await host("POST", "/session/" + docs + "/invite", { role:"driver" });
    const joined = await host("POST", invite.json.joinPath, { name:"kabir" }, "");
    assert.deepEqual(await host("GET", "/approvals/pending?scope=factory", undefined, joined.json.token),
      { status:403, json:{ error:"Only the owner can list this Factory's approvals", code:"forbidden" } });
    assert.equal((await host("GET", "/approvals/pending?factory=another-factory")).json.code, "factory_not_found");
    assert.equal((await host("POST", "/approvals/" + a.id + "/resolve", { resolution:"approved", sessionId:a.sessionId, factory:"another-factory", requireLive:true })).json.code, "factory_not_found");
    assert.equal((await host("POST", "/approvals/" + a.id + "/resolve", { resolution:"approved", sessionId:b.sessionId, factory:FACTORY, requireLive:true })).json.code, "mismatch");
    bearer = joined.json.token;
    const r = await run("approvals");
    bearer = server.ownerToken;
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "forbidden");
    assert.equal(server.liveApprovals(owner).length, 3);
    assert.equal(ran.size, 0, "nothing ran");
  });

  await test("a stale record or another Factory's id is refused by the bridge before any resolve; the host agrees it's stale", async () => {
    const before = seen.filter(s => s.path.endsWith("/resolve")).length;
    for (const id of [stale.id, "apr_forged"]) {
      const r = await run("approval-decide", { id, resolution:"approved" });
      assert.deepEqual([r.status, r.json.code], [409, "not_pending"], id);
    }
    assert.equal(seen.filter(s => s.path.endsWith("/resolve")).length, before, "no resolve sent");
    assert.equal((await host("POST", "/approvals/" + stale.id + "/resolve", { resolution:"approved", sessionId:docs, factory:FACTORY, requireLive:true })).json.code, "stale");
    assert.equal(broker.getApproval(stale.id)?.resolution, undefined, "stale record not decided");
  });

  await test("approving A runs only A, once; B still waits; a duplicate is refused without a second delivery", async () => {
    const r = await run("approval-decide", { id:a.id, resolution:"approved" });
    assert.deepEqual([r.status, r.json], [200, { resolved:"approved" }]);
    const sent = seen.filter(s => s.path.endsWith("/resolve"));
    assert.deepEqual(sent.at(-1)!.body, { resolution:"approved", sessionId:a.sessionId, factory:FACTORY, requireLive:true });
    await turns[0]!.done;
    assert.equal(ran.get(queue), 1);
    assert.equal(ran.get(docs), undefined);
    assert.equal(ran.get(chat), undefined);
    const after = await run("approvals");
    assert.deepEqual(after.json.approvals.map((x:PendingApproval) => x.id), [b.id], "B still waits");
    const dup = await run("approval-decide", { id:a.id, resolution:"approved" });
    assert.deepEqual([dup.status, dup.json.code], [409, "not_pending"]);
    assert.equal((await host("POST", "/approvals/" + a.id + "/resolve", { resolution:"approved", sessionId:a.sessionId, factory:FACTORY, requireLive:true })).json.code, "already_resolved");
    assert.equal(ran.get(queue), 1, "never a second delivery");
    assert.match(render([a, b], { [a.id]:{ kind:"done", resolution:"approved" } }), /Approved once\./);
  });

  await test("decided elsewhere between list and click: the host's already_resolved reads Already decided; nothing runs", async () => {
    beforeResolve = () => { server.resolveApproval(b.id, owner, "denied"); beforeResolve = undefined; };
    const r = await run("approval-decide", { id:b.id, resolution:"approved" });
    assert.deepEqual([r.status, r.json], [409, { error:"Already decided", code:"already_resolved" }]);
    await turns[1]!.done;
    assert.equal(ran.get(docs), undefined, "the delegated call never ran");
    const html = render([b], { [b.id]:{ kind:"settled", code:r.json.code } });
    assert.match(html, /role="status"[^>]*><svg [^>]*lucide-info.*?<\/svg>Already decided\.</);
    assert.match(html, /aria-label="0 pending"/);
    const empty = await run("approvals");
    assert.equal(empty.json.approvals.length, 0);
    // #1851: an empty list renders nothing at all (UIProvider's own markup aside).
    assert.doesNotMatch(render(empty.json.approvals), /<section|data-slot="card"|Waiting on you|Nothing waiting/);
  });

  await test("no response the bridge returned or read carries the secret, an input object or a bearer", async () => {
    for (const s of seen) {
      assert.ok(!s.text.includes(SECRET), s.path);
      assert.ok(!s.text.includes(server.ownerToken), s.path);
      assert.doesNotMatch(s.text, /"input"\s*:/, s.path);
    }
    assert.equal(decodeApprovalList(JSON.parse(seen.find(s => s.path.startsWith("/approvals/pending"))!.text)).status, "ok");
  });
} finally {
  await done();
}
