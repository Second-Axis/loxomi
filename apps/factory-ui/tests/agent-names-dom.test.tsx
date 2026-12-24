// Task 681: an agent goes by one short lasting name everywhere, and its job is a second, smaller text. The REAL Page in
// happy-dom (registered for this file only) against a stub of /api/factory. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?:boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");

let failures = 0, passes = 0;
async function test(name:string, check:() => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await unmount?.(); unmount = undefined; sessionStorage.clear(); localStorage.clear(); reset(); }
}

type Body = Record<string, unknown>;
const LONG = "Make the invoice export keep every line item when a customer has more than one billing address and two currencies";
const heron = { name:"worker-8bd0b701831962d9", agentId:"S-heron", label:"Heron", description:LONG, general:true, jobTitle:LONG, jobOpen:true };
const puffin = { name:"worker-af43e9863e3c0e6d", agentId:"S-puffin", label:"Puffin", description:"Check the invoices", general:true, jobTitle:"Check the invoices" };
const lead = { name:"orchestrator", agentId:"S-lead", label:"Orchestrator", description:"Runs the team" };
let agents:{ name:string; agentId:string; [key:string]:unknown }[], member:boolean, calls:Body[], asks:object[], project = 0;
function reset() {
  agents = [lead, heron, puffin];
  member = false; calls = []; asks = [];
  project++; // The page keeps transcripts by project and session.
}
reset();
const row = (a:(typeof agents)[number]) => ({ running:false, paused:false, queued:0, interrupted:0, failed:0, mode:"on-demand", intervalMinutes:null, access:"coding", ...a });
const base = { id:7, revision:3, title:"Pick a color", status:"in_progress", needsOwner:false, assignee:heron.name as string | null, requester:{ kind:"agent", id:"orchestrator" },
  parent:null, children:[], related:[], urgency:"normal", tags:[], updatedAt:"2026-12-23T10:00:00.000Z", titleSource:"explicit", blocker:"" };
const GONE = "docs-lead-2";
const tasks = [base, { ...base, id:8, title:"Name the file", status:"blocked", needsOwner:true, assignee:puffin.name }, { ...base, id:9, title:"Old work", assignee:GONE }];
const reply = (body:unknown, status = 200) => ({ ok:status < 400, status, json:async () => body }) as unknown as Response;
const at = "2026-12-23T10:00:00.000Z";
globalThis.fetch = (async (_url:unknown, init?:{ body?:string }) => {
  const b:Body = JSON.parse(init?.body ?? "{}");
  calls.push(b);
  switch (b.op) {
    case "projects": return reply([{ id:"p" + project, name:"Fixture" }]);
    case "session": return reply(member ? { mode:"member", principal:"user:sam", project:"p" + project } : { mode:"owner" });
    case "directory": return reply({ workers:agents.map(row), sessions:agents.map(a => ({ sessionId:a.agentId, role:"owner", events:1, running:false, streams:1, members:1 })) });
    case "factories": return reply({ status:"ok", factories:[{ id:"f1", role:"owner" }] });
    case "tasks": return reply({ access:"ready", tasks, workers:agents.map(a => ({ id:a.name, name:a.label ?? a.name })), names:{ [GONE]:"Old docs lead" }, role:"owner", canCreate:true, canEdit:true });
    case "task": return reply({ task:tasks.find(t => t.id === b.id), request:{ text:"Do it", author:{ kind:"agent", id:"orchestrator" }, at }, result:null, activity:[
      { id:1, revision:1, at, actor:{ kind:"agent", id:"orchestrator" }, kind:"assigned", to:heron.name },
      { id:2, revision:2, at, actor:{ kind:"agent", id:heron.name }, kind:"message", to:["orchestrator", GONE], text:"Which one?" }] });
    case "message-board": return reply({ status:"ok", posts:[], next:null });
    case "task-asks": return reply({ status:"ok", asks });
    case "task-answer": return reply({});
    case "approvals": return reply({ status:"ok", approvals:[{ id:"a1", sessionId:"S-heron", worker:heron.name, tool:"shell", capability:"exec", summary:"git push", command:"git push", at, createdAt:at }] });
    case "detail": return reply({ role:member ? "driver" : "owner", streams:[{ streamId:"main", running:false, queued:0, task:null }], questions:[], approvals:[], choice:null });
    case "events": {
      return { ok:true, status:200, body:new NativeStream<Uint8Array>({ start(c) {
        const line = (o:object) => c.enqueue(new TextEncoder().encode(JSON.stringify(o) + "\n"));
        line({ type:"event", event:{ sessionId:b.session, id:"e1", ts:at, kind:"message.agent", streamId:"main", author:{ kind:"agent", id:heron.name }, payload:"Hello" } });
        line({ type:"live" });
      } }) } as unknown as Response;
    }
    default: return reply({ error:"Fixture: not answered." }, 404);
  }
}) as typeof fetch;

const wait = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function until<T>(check:() => T | null | undefined | false, what:string, ms = 3000):Promise<T> {
  for (let i = 0; i < ms / 40; i++) { const v = check(); if (v) return v; await wait(); }
  const v = check(); if (v) return v;
  throw new Error("Timed out: " + what + "\n" + document.body.textContent?.slice(0, 600));
}
let unmount:(() => Promise<void>) | undefined;
async function mount() {
  await unmount?.();
  const box = document.body.appendChild(document.createElement("div")), root = createRoot(box);
  await act(async () => root.render(<UIProvider><Page/></UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
}
const click = (el:Element) => act(async () => { (el as HTMLElement).click(); });
const text = (sel:string) => document.querySelector(sel)?.textContent ?? "";
const nav = (name:string) => [...document.querySelectorAll<HTMLElement>("nav .navItem")].find(el => el.textContent!.startsWith(name));
const main = () => text("main");
const ids = () => [heron.name, puffin.name, GONE].filter(id => document.body.textContent!.includes(id));

await test("sidebar and header: the name, then the job on its own line, on: while it is open and last: after", async () => {
  await mount();
  const row = await until(() => nav("Heron"), "Heron in the sidebar");
  assert.equal(row.querySelector(".truncate.text-xs")!.textContent, "on: " + LONG);
  assert.equal(nav("Puffin")!.querySelector(".truncate.text-xs")!.textContent, "last: Check the invoices");
  assert.equal(nav("Orchestrator")!.querySelector(".truncate.text-xs"), null, "a standing agent has no job line");
  assert.ok(document.querySelector('button[aria-label="Pin Heron"]') && document.querySelector('button[aria-label="Unpin Orchestrator"]'));
  await click(row);
  await until(() => text("main h1") === "Heron", "the header");
  assert.ok(text("main .subtitle").includes("on: " + LONG));
  assert.equal(document.querySelector("main h1")!.getAttribute("title"), "Heron \u00b7 " + heron.name, "the id stays one hover away");
  await until(() => main().includes("Hello"), "its message");
  assert.deepEqual(ids(), [], "no worker id on screen");
});

await test("an approval names the worker that waits", async () => {
  await mount();
  await until(() => document.querySelector('button[aria-label^="Approve "][aria-label$=" for Heron"]'), "the approval");
  assert.deepEqual(ids(), []);
});

await test("Queue: cards, Needs you and the task's history show names, for a retired agent too", async () => {
  await mount();
  await click(await until(() => [...document.querySelectorAll("button")].find(b => /^Queue/.test(b.textContent!)), "the Queue button"));
  const card = (id:number) => document.querySelector<HTMLElement>('[data-task-card="' + id + '"]')!;
  await until(() => card(7), "the card");
  assert.deepEqual([7, 8, 9].map(id => card(id).getAttribute("aria-label")),
    ["Pick a color, Working, Heron", "Name the file, Waiting for you, Puffin", "Old work, Working, Old docs lead"]);
  assert.ok(card(7).textContent!.includes("Heron"));
  assert.ok(document.querySelector('button[aria-label="Open chat with Puffin"]'));
  await click(card(7));
  const more = await until(() => [...document.querySelectorAll<HTMLElement>("[data-part] button")].find(b => /^Discussion/.test(b.textContent!)), "the ticket");
  await click(more);
  await until(() => document.body.textContent!.includes("Which one?"), "the discussion");
  assert.ok(document.body.textContent!.includes("Orchestrator assigned it to Heron"));
  assert.ok(document.body.textContent!.includes("Heron \u2192 Orchestrator, Old docs lead"));
  assert.deepEqual(ids(), []);
});

await test("a question for the owner names the worker that asks", async () => {
  asks = [{ id:"01M9QASKTASK00000000000001", task:7, kind:"step", action:"Send the invoice", changes:"The customer gets it", canUndo:false,
    answers:["Approve", "Deny"], by:heron.name, worker:heron.name, at, state:"open" }];
  await mount();
  await until(() => main().includes("Heron \u00b7 task #7"), "the question");
  await click(document.querySelector('button[aria-label="Approve: Send the invoice"]')!);
  await until(() => main().includes("You answered \u201cApprove\u201d. Heron continues with it."), "the confirmation");
  assert.deepEqual(ids(), []);
});

await test("a teammate sees the name and no job", async () => {
  member = true;
  agents = [lead, { name:heron.name, agentId:"S-heron", label:"Heron", description:"", general:true }];
  await mount();
  const row = await until(() => nav("Heron"), "Heron in the sidebar");
  assert.equal(row.querySelector(".truncate.text-xs"), null);
  await click(row);
  await until(() => text("main h1") === "Heron", "the header");
  assert.doesNotMatch(document.body.textContent!, /on: |last: /);
});

await test("an older host has no names: a worker is still called by its job, and a standing agent by its id", async () => {
  agents = [{ name:"orchestrator", agentId:"S-lead", description:"Runs the team" }, { name:puffin.name, agentId:"S-puffin", description:"Check the invoices", general:true }];
  await mount();
  await click(await until(() => nav("Check the invoices"), "the worker"));
  await until(() => text("main h1") === "Check the invoices", "the header");
  assert.ok(nav("orchestrator"));
  assert.doesNotMatch(document.body.textContent!, /undefined|on: |last: /);
});

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
