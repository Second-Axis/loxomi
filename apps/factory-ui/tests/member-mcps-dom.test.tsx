// A teammate's own MCP servers in Settings (task 317), mounted with React in happy-dom (registered for this file only)
// against a fake /api/factory: the tab only a teammate has, adding, a refused token, a server that is down, removing, an
// older host, and the approval card for a call to one. Also the owner's Monitors tab (task 668). Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Settings } = await import("../app/settings");
const { default: Conversation } = await import("../app/conversation");

type Body = Record<string, unknown>;
let role = "user", servers: Body[] = [], old = false, approvals: Body[] = [];
const wakeUp = (over: Body) => ({ schedule:{ kind:"every", everyMs:3_600_000 }, scheduleText:"Every hour", state:"active", nextWakeAt:Date.now() + 600_000,
  lastWakeAt:null, lastOutcome:null, createdBy:{ kind:"agent", id:"x" }, createdAt:1, updatedAt:1, revision:1, caps:{ canPause:true, canResume:true, canRemove:true }, ...over });
let monitors: Body[] = [wakeUp({ id:"mon_1", worker:"worker-1", workerName:"Fix the read-me", reason:"Read the board", self:true, slowed:7 }),
  wakeUp({ id:"mon_2", worker:"latency", workerName:"Latency", reason:"Check latency" })];
const calls: Body[] = [], TOKEN = "lin_synthetic_token";
const refuse = (status: number, error: string, code: string) => Response.json({ error, code }, { status });
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const b = JSON.parse(String(init.body)) as Body;
  calls.push(b);
  switch (b.op) {
    case "factories": return Response.json({ status:"ok", factories:[{ id:"atlas", role }] });
    case "team": return Response.json({ status:"ok", factory:"atlas", viewer:{ principal:"user:kabir", role }, capacity:"team", revision:1,
      members:[{ principal:"user:alice", role:"owner", status:"active" }, { principal:"user:kabir", role:"user", status:"active" }],
      credentials:[], subscriptions:[], models:[], agents:[], accounts:[], canAdd:{} });
    case "monitors": return Response.json({ status:"ok", monitors });
    case "monitor-pause": monitors = monitors.map(m => m.id === b.id ? { ...m, state:"paused", nextWakeAt:null, revision:2 } : m); return Response.json({ monitor:monitors.find(m => m.id === b.id) });
    case "monitor-remove": monitors = monitors.filter(m => m.id !== b.id); return Response.json({ removed:b.id });
    case "mcp-list": return Response.json(old ? { status:"unsupported" } : { status:"ok", servers });
    case "mcp-add": {
      if (b.token !== TOKEN) return refuse(422, "The server refused the token.", "unreachable");
      const s = { id:"mm_1", name:b.name, host:"mcp.example.com", hasToken:true, tools:12 };
      servers = [...servers, s];
      return Response.json(s);
    }
    case "mcp-remove": { const s = servers.find(x => x.id === b.id); servers = servers.filter(x => x !== s); return Response.json(s); }
    case "detail": return Response.json({ role:"driver", streams:[{ streamId:"main" }], questions:[], approvals, choice:null, you:"user:kabir", turns:{ ok:true } });
    // A live chat with nothing in it yet; the stream stays open.
    case "events": return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"type":"live"}\n')); } }), { headers:{ "content-type":"application/x-ndjson" } });
    case "resolve": approvals = []; return Response.json({ resolved:b.resolution });
    default: return Response.json({ error:"Not here." }, { status:404 });
  }
}) as typeof fetch;

const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
let unmount: (() => Promise<void>) | undefined;
async function mount(node: React.ReactNode) {
  const box = document.body.appendChild(document.createElement("div")), root = createRoot(box);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
  await settle(80);
}
const button = (text: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>("button,[role=tab]")].find(b => b.textContent!.trim() === text);
async function click(text: string, within?: ParentNode) {
  const target = button(text, within);
  assert.ok(target, "a button named " + text);
  await act(async () => target.click());
  await settle(80);
}
const dialog = () => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].at(-1)!;
async function fill(name: string, value: string) {
  const input = dialog().querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  assert.ok(input && document.querySelector(`label[for="${input.id}"]`) && document.getElementById(input.getAttribute("aria-describedby")!), name + " has a label and a hint");
  await act(async () => { input.value = value; input.dispatchEvent(new Event("input", { bubbles:true })); });
}
async function test(name: string, check: () => Promise<void>) {
  try { await check(); console.log("PASS", name); } finally { await unmount?.(); unmount = undefined; }
}
const settings = () => mount(<Settings project="p1" workspace="Atlas" jobs/>);

await test("the owner has no MCP servers tab, and their page never asks for a list", async () => {
  role = "owner";
  await settings();
  assert.equal(button("MCP servers"), undefined);
  assert.equal(calls.some(c => c.op === "mcp-list"), false);
  role = "user";
});
await test("only the owner has the Monitors tab: every agent's wake-ups, with pause and remove (task 668)", async () => {
  await settings();
  assert.equal(button("Monitors"), undefined);
  await unmount!();
  role = "owner";
  await settings();
  await click("Monitors");
  assert.deepEqual(calls.filter(c => c.op === "monitors").at(-1), { op:"monitors", project:"p1" });
  const row = (reason: string) => [...document.querySelectorAll("li")].find(li => li.textContent!.includes(reason))!;
  assert.match(row("Read the board").textContent!, /^Fix the read-me.*Set by the agent itself.*Slowed down, its last 7 wake-ups did nothing/);
  assert.match(row("Check latency").textContent!, /^Latency/);
  await click("Pause", row("Read the board"));
  assert.deepEqual(calls.filter(c => c.op === "monitor-pause"), [{ op:"monitor-pause", project:"p1", agent:"worker-1", id:"mon_1", paused:true, revision:1 }]);
  assert.match(row("Read the board").textContent!, /Paused.*Resume/);
  await click("Remove", row("Check latency"));
  assert.equal(calls.some(c => c.op === "monitor-remove"), false, "it asks first");
  await click("Remove monitor", dialog());
  assert.deepEqual(calls.filter(c => c.op === "monitor-remove"), [{ op:"monitor-remove", project:"p1", agent:"latency", id:"mon_2" }]);
  assert.equal(row("Check latency"), undefined);
  role = "user";
});
await test("a teammate adds a server; a refused token stays in the form with the reason; the token goes out once and is never shown", async () => {
  await settings();
  await click("MCP servers");
  assert.match(document.body.textContent!, /only while they work on your messages/);
  assert.match(document.body.textContent!, /everyone in this project can read it/);
  await click("Add server");
  assert.match(dialog().textContent!, /runs on your own computer can't be used/);
  assert.equal(dialog().querySelector<HTMLInputElement>('input[name="token"]')!.type, "password");
  await fill("name", "Linear");
  await fill("url", "https://mcp.example.com/mcp");
  await fill("token", "wrong");
  await click("Add server", dialog());
  assert.match(dialog().querySelector('[role="alert"]')!.textContent!, /^The server refused the token\./);
  await fill("token", TOKEN);
  await click("Add server", dialog());
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.deepEqual(calls.filter(c => c.op === "mcp-add").at(-1), { op:"mcp-add", name:"linear", url:"https://mcp.example.com/mcp", token:TOKEN, project:"p1", factory:"atlas" });
  const row = document.querySelector('[aria-label="Your MCP servers"] li')!;
  assert.match(row.textContent!, /linearmcp\.example\.com · with a token12 tools/);
  assert.ok(!document.body.innerHTML.includes(TOKEN));
});
await test("a server that failed says so and why; removing asks first", async () => {
  servers = [{ ...servers[0]!, problem:"The server didn't answer in time." }];
  await settings();
  await click("MCP servers");
  const row = document.querySelector('[aria-label="Your MCP servers"] li')!;
  assert.match(row.textContent!, /Not connected/);
  assert.match(row.querySelector('[role="status"]')!.textContent!, /The server didn't answer in time\./);
  await click("Remove", row);
  assert.equal(calls.some(c => c.op === "mcp-remove"), false);
  await click("Remove server", dialog());
  assert.deepEqual(servers, []);
  assert.match(document.body.textContent!, /You haven't added any/);
});
await test("a host or relay from before this says so instead of an empty list", async () => {
  old = true;
  await settings();
  await click("MCP servers");
  assert.match(document.body.textContent!, /MCP servers aren't available here yet/);
  assert.equal(button("Add server"), undefined);
  old = false;
});
await test("a call to their own server that waits for them has its card in the chat, and they decide it", async () => {
  approvals = [{ id:"a1", sessionId:"s1", capability:"mcp:kabir/linear", requester:"agent:orchestrator", tool:"mcp__linear__my_issues", intent:"Read the open issues" }];
  await mount(<Conversation project="p1" session={{ sessionId:"s1", role:"driver", events:1, running:true, streams:1, members:2 }} offline={false}
    refresh={() => {}} member header={(title, actions, status) => <header><h1>{title}</h1>{status}{actions}</header>}/>);
  await settle(300);
  const card = document.getElementById("pendingDecisions");
  assert.ok(card?.textContent!.includes("mcp__linear__my_issues"), document.body.textContent!.slice(0, 400));
  await click("Approve once", card!);
  const sent = calls.find(c => c.op === "resolve")!;
  assert.deepEqual([sent.id, sent.resolution, sent.session], ["a1", "approved", "s1"]);
});

await GlobalRegistrator.unregister();
console.log("member MCP servers: ok");
process.exit(0);
