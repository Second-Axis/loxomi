// The one screen of a program that signs in to LM's MCP address (task 886), mounted with React in happy-dom (registered
// for this file only) against a fake /api/factory. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Connect, connectRequest } = await import("../app/connect");

type Body = Record<string, unknown>;
const WS = "a".repeat(64), OTHER = "b".repeat(64), OFF = "c".repeat(64), LINE = "client_id=x&state=a%2Bb&name=Zoë";
let client: Body = { name:"Claude Code", site:"claude.ai", to:null }, refuse: [number, Body] | null = null;
const calls: Body[] = [], went: string[] = [], chose: string[] = [];
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const b = JSON.parse(String(init.body)) as Body, there = (b.target as { project: string } | undefined)?.project === OTHER;
  calls.push(b);
  if (refuse) return Response.json(refuse[1], { status:refuse[0] });
  switch (b.op) {
    case "machines": return Response.json({ machines:[{ id:"local", projects:[{ id:WS, name:"atlas", online:true }, { id:OTHER, name:"billing", online:true }, { id:OFF, name:"stopped", online:false }] }] });
    case "connect-choices": return Response.json({ client, cancel:"http://localhost:7000/callback?error=access_denied", project:there ? "billing" : "atlas",
      agents:there ? [{ id:"b-orch", name:"Orchestrator", preselected:true }] : [{ id:"design", name:"Design", preselected:false }, { id:"orch", name:"Orchestrator", preselected:true }] });
    case "connect-approve": return Response.json({ to:"http://localhost:7000/callback?code=" + String(b.agent) });
    default: return Response.json({ error:"Not here." }, { status:404 });
  }
}) as typeof fetch;

const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
let unmount = async () => {};
async function mount(over: Partial<Parameters<typeof Connect>[0]> = {}) {
  await unmount();
  calls.length = went.length = chose.length = 0;
  const box = document.body.appendChild(document.createElement("div")), root = createRoot(box);
  await act(async () => root.render(<UIProvider><Connect request={LINE} project={{ id:WS, name:"atlas" }} owner go={u => went.push(u)} choose={id => chose.push(id)} {...over}/></UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
  await settle();
}
const page = () => document.body.textContent!;
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent!.trim() === text);
const field = (label: string) => document.getElementById([...document.querySelectorAll("label")].find(l => l.textContent === label)?.htmlFor ?? "");
const press = async (el: HTMLElement | undefined) => { assert.ok(el); await act(async () => { el.click(); }); await settle(); };
async function pick(label: string, option: string) {
  const at = field(label);
  assert.ok(at, "no field " + label);
  await act(async () => { at.focus(); at.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true })); });
  await settle();
  const o = [...document.querySelectorAll<HTMLElement>("[role=option]")].find(x => x.textContent === option);
  assert.ok(o, "no option " + option);
  await act(async () => { o.focus(); o.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true })); });
  await settle();
}

// The request in the address, and what isn't one.
assert.equal(connectRequest("#connect=" + Buffer.from(LINE).toString("base64url")), LINE);
for (const other of ["", "#", "#chat=1", "#connect=", "#connect=%00", "#connect=" + Buffer.from([0xff, 0xfe]).toString("base64url")]) assert.equal(connectRequest(other), null);

// One screen: whose program, the project, the own Orchestrator already chosen. One press connects.
await mount();
assert.match(page(), /Connect Claude Code to LM\?/);
assert.match(page(), /claude\.ai confirms the name Claude Code\. It runs on the computer you are using now\./);
assert.equal(field("Project")!.textContent, "atlas");
assert.equal(field("Main agent")!.textContent, "Orchestrator");
await press(button("Connect"));
assert.deepEqual(went, ["http://localhost:7000/callback?code=orch"]);
assert.deepEqual(calls.at(-1), { op:"connect-approve", project:WS, request:LINE, agent:"orch" });
assert.match(page(), /Connected\. You can go back to Claude Code and close this page\./);

// Another agent, and Cancel, which tells the program.
await mount();
await pick("Main agent", "Design");
await press(button("Connect"));
assert.deepEqual(went, ["http://localhost:7000/callback?code=design"]);
await mount();
await press(button("Cancel"));
assert.deepEqual([went, calls.some(c => c.op === "connect-approve")], [["http://localhost:7000/callback?error=access_denied"], false]);

// The owner's other running project on that computer. Its own agents, and the request names it.
await mount();
await pick("Project", "billing");
await press(button("Connect"));
assert.deepEqual(calls.at(-1), { op:"connect-approve", project:WS, request:LINE, target:{ machine:"local", project:OTHER }, agent:"b-orch" });

// A teammate: no list of the owner's projects. Another project of theirs goes back through the page's own check.
await mount({ owner:false });
assert.equal(calls.some(c => c.op === "machines"), false);
assert.equal(field("Project"), null);
assert.match(page(), /Project: atlas/);
await mount({ owner:false, others:[{ id:OTHER, name:"billing" }] });
await pick("Project", "billing");
assert.deepEqual(chose, [OTHER]);

// A name that nobody confirmed, on another site: the page warns and says where the connection goes.
client = { name:"Claude Code", site:null, to:"tools.example.com" };
await mount();
assert.match(document.querySelector("[role=note]")!.textContent!, /Nobody confirmed the name Claude Code\. The connection goes to tools\.example\.com\. Connect only if you just started this yourself\./);

// Problems are said, and nothing is connected.
refuse = [403, { error:"That action isn't available remotely." }];
await mount({ owner:false });
assert.match(page(), /LM on that computer is older than this page/);
assert.equal(button("Connect"), undefined);
refuse = [503, { error:"Factory is offline." }];
await press(button("Try again"));
assert.match(page(), /Factory is offline\./);
refuse = null;
await press(button("Try again"));
assert.equal(field("Main agent")!.textContent, "Orchestrator");
refuse = [400, { error:"Choose one of your agents.", code:"agent" }];
await press(button("Connect"));
assert.match(page(), /Choose one of your agents\./);
assert.deepEqual(went, []);
await unmount();
console.log("PASS connect: one screen, the own Orchestrator chosen, other projects, a teammate, an unconfirmed name, cancel and refusals");
await GlobalRegistrator.unregister();
process.exit(0);
