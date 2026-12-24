// Agents outside LM (task 884): the Connections tab in Settings, mounted with React in happy-dom (registered for this file
// only), through the REAL bridge against a stand-in host, and how a message from one looks in the chat. Synthetic data only.
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const native = { Request, Response, Headers, ReadableStream, URL, AbortSignal, AbortController };
GlobalRegistrator.register({ url:"http://localhost/" });
Object.assign(globalThis, native, { IS_REACT_ACT_ENVIRONMENT:true });

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Settings } = await import("../app/settings");
const { default: Conversation } = await import("../app/conversation");

type Row = Record<string, unknown>;
const KEY = "lmk_0123456789abcdef_synthetic", [project] = projects(JSON.stringify({ Atlas:"/fixtures/atlas" }));
const host = { old:false, address:"", connections:[] as Row[], calls:[] as { method: string; path: string; body?: Row }[] };
const agents = [{ id:"orchestrator", name:"Orchestrator", preselected:true, model:"dropped" }, { id:"design", name:"Design", preselected:false }];
const ways = (paste: string) => [{ client:"Claude Code", paste:"claude mcp add " + paste }, { client:"Codex", paste:"codex mcp add " + paste, note:"Codex reads the key each time." }, { client:"Other clients", paste:"{" + paste + "}" }];
/** The host's routes, as packages/cli/src/outside/http.ts answers them. */
async function transport(url: string, init: RequestInit) {
  const path = new URL(url).pathname, method = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) as Row : undefined;
  if (path === "/factories") return Response.json({ factories:[{ id:"atlas", role:"owner" }] });
  if (path === "/factories/atlas/team") return Response.json({ factory:"atlas", viewer:{ principal:"user:sam", role:"owner" }, settings:{ capacity:"team", revision:1 },
    members:[{ principal:"user:sam", role:"owner", status:"active" }], credentials:[], subscriptions:[], models:[], agents:[], accounts:[], canAdd:{} });
  if (!path.startsWith("/mcp/connections") || host.old) return Response.json({ error:"Not found" }, { status:404 });
  host.calls.push({ method, path, ...(body ? { body } : {}) });
  const id = path.slice("/mcp/connections/".length), at = host.connections.findIndex(c => c.id === id);
  if (method === "GET") return Response.json({ project:"atlas", anywhere:!!host.address, ...(host.address ? { address:host.address } : {}), local:true, agents, connections:host.connections });
  if (method === "POST") {
    if (host.connections.some(c => c.name === body!.name)) return Response.json({ error:"You already have a connection with this name." }, { status:409 });
    const made = { id:String(host.connections.length + 1).padStart(16, "0"), name:body!.name, person:"sam@example.test", agent:body!.agent, via:body!.via, createdAt:"2026-12-23T10:00:00.000Z", lastUsedAt:null };
    const local = body!.via === "local";
    host.connections.push(local ? { ...made, ways:ways("lm-mcp") } : made);
    return Response.json({ connection:{ ...made, ways:ways(local ? "lm-mcp" : KEY) }, ...(local ? {} : { key:KEY }) });
  }
  if (at < 0) return Response.json({ error:"This connection was removed." }, { status:404 });
  if (method === "PATCH") return Response.json({ connection:host.connections[at] = { ...host.connections[at], ...body } });
  return Response.json({ removed:host.connections.splice(at, 1)[0] });
}
const answers: string[] = [], enc = new TextEncoder();
let chat: Row[] = [];
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as Row;
  if (body.op === "detail") return Response.json({ role:"owner", streams:[{ streamId:"main" }], questions:[], approvals:[], choice:null, you:"user:sam", turns:{ ok:true } });
  if (body.op === "events") return new Response(new ReadableStream({ start(c) { for (const event of chat) c.enqueue(enc.encode(JSON.stringify({ type:"event", event }) + "\n")); c.enqueue(enc.encode('{"type":"live"}\n')); } }));
  const answer = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method:"POST", body:String(init.body),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json" } }), undefined, async () => ({ base:"http://127.0.0.1:4101", token:"owner_fixture" }), () => [project], transport as typeof fetch);
  answers.push(await answer.clone().text());
  return answer;
}) as typeof fetch;

const settle = (ms = 80) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
let unmount: (() => Promise<void>) | undefined;
async function mount(node: React.ReactNode) {
  const box = document.body.appendChild(document.createElement("div")), root = createRoot(box);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
  await settle(150);
}
const button = (text: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>("button,[role=tab]")].find(b => b.textContent!.trim() === text);
async function click(text: string, within?: ParentNode) {
  const target = button(text, within);
  assert.ok(target, "a button named " + text);
  await act(async () => { target.dispatchEvent(new MouseEvent("mousedown", { bubbles:true, button:0 })); target.click(); });
  await settle();
}
/** The Select with this label, opened and set to an option. */
async function choose(label: string, option: string) {
  const id = [...document.querySelectorAll("label")].find(l => l.textContent === label)!.htmlFor, trigger = document.getElementById(id)!;
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true })); });
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === option);
  assert.ok(item, "an option " + option);
  await act(async () => { item.focus(); item.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true })); });
  await settle();
}
const dialog = () => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].at(-1)!;
async function name(value: string) {
  const input = dialog().querySelector<HTMLInputElement>('input[name="name"]')!;
  assert.ok(document.querySelector(`label[for="${input.id}"]`) && document.getElementById(input.getAttribute("aria-describedby")!), "the name has a label and a hint");
  await act(async () => { input.value = value; input.dispatchEvent(new Event("input", { bubbles:true })); });
}
const rows = () => [...document.querySelectorAll('[aria-label="Connections"] > li')].map(li => li.textContent!);
async function test(title: string, check: () => Promise<void>) {
  try { await check(); console.log("PASS", title); } finally { await unmount?.(); unmount = undefined; }
}
async function open() { await mount(<Settings project={project.id} workspace="Atlas" jobs/>); await click("Connections"); }

await test("adding a client on this computer shows what to paste into each, with their own Orchestrator preselected and no key", async () => {
  await open();
  assert.match(document.body.textContent!, /Nothing is connected\./);
  await click("Add connection");
  await name("Claude Code");
  await click("Add connection", dialog());
  assert.deepEqual(host.calls.at(-2), { method:"POST", path:"/mcp/connections", body:{ name:"Claude Code", via:"local", agent:"orchestrator" } });
  assert.match(dialog().textContent!, /Claude Code is ready to connect/);
  assert.equal(dialog().querySelector("pre")!.textContent, "claude mcp add lm-mcp");
  assert.doesNotMatch(dialog().textContent!, /shown only now/);
  await click("Codex", dialog());
  assert.equal(dialog().querySelector("[role=tabpanel]:not([hidden]) pre")!.textContent, "codex mcp add lm-mcp");
  await click("Done", dialog());
  assert.match(rows()[0]!, /^Claude CodeNot used yet/);
  await click("How to connect");
  assert.equal(dialog().querySelector("pre")!.textContent, "claude mcp add lm-mcp", "a line without a key can be read again");
});
await test("a key is shown once, right after it was made; a refused name stays in the form with the reason", async () => {
  await open();
  await click("Add connection");
  await choose("How it connects", "With an address and a key");
  assert.match(dialog().textContent!, /works only on this computer, because remote access is off/);
  await name("Claude Code");
  await click("Add connection", dialog());
  assert.match(dialog().querySelector('[role="alert"]')!.textContent!, /You already have a connection with this name\./);
  await name("Second Axis");
  await click("Add connection", dialog());
  assert.match(dialog().textContent!, /shown only now/);
  assert.match(dialog().querySelector("pre")!.textContent!, new RegExp(KEY));
  await click("Done", dialog());
  assert.ok(!document.body.innerHTML.includes(KEY));
  assert.equal(button("How to connect", document.querySelectorAll('[aria-label="Connections"] > li')[1]!), undefined);
  assert.ok(answers.every(a => !a.includes("example.test")), "the page never gets the person's address");
});
await test("the main agent changes in the list; last use shows; removing asks first and says what happens to started work", async () => {
  host.connections[0]!.lastUsedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  await open();
  assert.match(rows()[0]!, /Last used 5\s?m/);
  await choose("Main agent of Claude Code", "Design");
  assert.deepEqual(host.calls.filter(c => c.method === "PATCH"), [{ method:"PATCH", path:"/mcp/connections/0000000000000001", body:{ agent:"design" } }]);
  assert.match(document.querySelector(".notice")!.textContent!, /Claude Code now writes to Design\./);
  await click("Remove");
  assert.equal(host.calls.some(c => c.method === "DELETE"), false);
  assert.match(dialog().textContent!, /Work that LM has already started goes on/);
  await click("Remove connection", dialog());
  assert.deepEqual(rows().map(r => r.slice(0, 11)), ["Second Axis"]);
});
await test("the address for another computer shows while remote access is on", async () => {
  await open();
  assert.doesNotMatch(document.body.textContent!, /another computer/);
  await unmount!();
  host.address = "https://relay.example.test/mcp";
  await open();
  assert.match(document.body.textContent!, /From another computer.*only this address.*https:\/\/relay\.example\.test\/mcpCopy/);
  host.address = "javascript:alert(1)";
  await unmount!();
  await open();
  assert.doesNotMatch(document.body.textContent!, /another computer/);
  host.address = "";
});
await test("a host from before this says so", async () => {
  host.old = true;
  await open();
  assert.match(document.body.textContent!, /Connections aren't available here yet/);
  host.old = false;
});
await test("the chat shows a message over MCP on the left, under its person and connection, apart from what they typed", async () => {
  const base = { sessionId:"s1", ts:"2026-12-23T10:00:00.000Z", kind:"message.user" };
  chat = [{ ...base, id:"e1", author:{ kind:"user", id:"sam", name:"Sam" }, payload:"Typed here" },
    { ...base, id:"e2", author:{ kind:"agent", id:"mcp:0123456789abcdef", name:"Sam, through Second Axis" }, payload:"Add search" }];
  await mount(<Conversation project={project.id} session={{ sessionId:"s1", role:"owner", events:2, running:false, streams:1, members:1 }} offline={false}
    refresh={() => {}} header={(title, actions, status) => <header><h1>{title}</h1>{status}{actions}</header>}/>);
  const said = [...document.querySelectorAll("article")].map(a => [a.className, a.querySelector(".speaker")?.textContent ?? null, a.getAttribute("aria-label")]);
  assert.deepEqual(said, [["human", null, "User message"], ["human other", "Sam, through Second Axis", "Message from Sam, through Second Axis"]]);
});
await GlobalRegistrator.unregister();
process.exit(0);
