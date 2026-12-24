// Task 645: links to chats. The REAL Page in happy-dom (registered for this file only) against a stub of /api/factory
// with 18 agents. Checked: names come from the sidebar and never from the agent's words, a click opens and selects the
// chat, Back returns, a rename keeps the link, a gone or hidden chat says so, a teammate, the Queue and the board.
// Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?:boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { firstSentence, parts, withoutLinks } = await import("../lib/links");

let failures = 0, passes = 0;
async function test(name:string, check:() => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await unmount?.(); unmount = undefined; sessionStorage.clear(); localStorage.clear(); reset(); }
}

type Body = Record<string, unknown>;
type Agent = { name:string; agentId:string; description:string; general?:true };
const agent = (name:string, description = "", general = false):Agent => ({ name, agentId:"S-" + name, description, ...(general ? { general:true } : {}) });
let agents:Agent[], said:Record<string, string>, member:boolean, note:string, post:string, calls:Body[], project = 0;
function reset() {
  agents = [agent("orchestrator"), agent("docs"), ...Array.from({ length:15 }, (_, i) => agent("worker-" + i, "Job number " + i, true)),
    agent("worker-x", "Fix the login page", true)];
  said = {}; member = false; note = ""; post = ""; calls = [];
  project++; // The page keeps transcripts by project and session.
}
reset();
const row = (a:Agent) => ({ running:false, paused:false, queued:0, interrupted:0, failed:0, mode:"on-demand", intervalMinutes:null, access:"coding", ...a });
const task = { id:7, revision:3, title:"Pick a color", status:"blocked", needsOwner:true, assignee:"docs", requester:{ kind:"agent", id:"orchestrator" }, parent:null,
  children:[], related:[], urgency:"normal", tags:[], updatedAt:"2026-12-23T10:00:00.000Z", titleSource:"explicit", blocker:"" };
// What the host says on its card and its ticket (task 714).
const told = () => ({ state:"you", label:"Waiting for you", headline:"Docs needs you", text:note, line:note, by:{ id:"docs", name:"Docs" }, at:"2026-12-23T10:00:00.000Z", replyTo:{ id:"docs", name:"Docs" } });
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
    case "tasks": return reply({ access:"ready", tasks:[{ ...task, message:told() }], workers:[], role:"owner", canCreate:true, canEdit:true });
    case "task": return reply({ task:{ ...task, message:told() }, request:{ text:"See " + note, author:{ kind:"agent", id:"orchestrator" }, at }, result:null, activity:[
      { id:1, revision:2, at, actor:{ kind:"agent", id:"orchestrator" }, kind:"note", text:note },
      { id:2, revision:3, at, actor:{ kind:"agent", id:"orchestrator" }, kind:"needs_owner", to:"true" }] });
    case "message-board": return reply(b.post === undefined
      ? { status:"ok", posts:[{ id:4, agent:"docs", name:"Docs", at, edited:null, score:0, requestedBy:"owner", title:"Read this", preview:"p", topic:null, task:null, comments:0 }], topics:[], next:null }
      : { status:"ok", post:{ id:4, agent:"docs", name:"Docs", at, edited:null, score:0, requestedBy:"owner", title:"Read this", text:post, topic:null, task:null, comments:0, deleted:false }, comments:[], next:null });
    case "detail": return reply({ role:member ? "driver" : "owner", streams:[{ streamId:"main", running:false, queued:0, task:null }], questions:[], approvals:[], choice:null });
    case "events": {
      const text = said[String(b.session)];
      return { ok:true, status:200, body:new NativeStream<Uint8Array>({ start(c) {
        const line = (o:object) => c.enqueue(new TextEncoder().encode(JSON.stringify(o) + "\n"));
        if (text) line({ type:"event", event:{ sessionId:b.session, id:"e1", ts:at, kind:"message.agent", streamId:"main", author:{ kind:"agent", id:"main" }, payload:text } });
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
const links = () => [...document.querySelectorAll<HTMLElement>('a[role="link"][data-lm]')];
const link = (name:string) => until(() => links().find(a => a.textContent === name), "link " + name + ", got " + links().map(a => a.textContent));
const selected = () => document.querySelector('nav [aria-current="true"]')?.textContent?.replace(/Idle$/, "");
const heading = () => document.querySelector("main h1")?.textContent;
const back = () => act(async () => { history.back(); await new Promise(r => setTimeout(r, 60)); });
// happy-dom has no layout, so a scroll is only seen as the call.
const scrolled:Element[] = [];
Element.prototype.scrollIntoView = function () { scrolled.push(this); };

await test("a link shows the sidebar's name, opens and selects the chat, focuses the message field, and Back returns to the link", async () => {
  said["S-orchestrator"] = "Please reply to [whatever I say](lm:chat/S-worker-x).";
  await mount();
  const a = await link("Fix the login page");
  assert.doesNotMatch(document.querySelector("main")!.textContent!, /whatever I say/);
  scrolled.length = 0;
  await click(a);
  await until(() => selected() === "Fix the login page", "the chat selected");
  assert.equal(heading(), "Fix the login page");
  assert.ok(scrolled.some(el => el.classList.contains("navRow") && el.textContent!.startsWith("Fix the login page")), "the sidebar scrolls to it");
  await until(() => document.activeElement?.tagName === "TEXTAREA", "the message field has focus");
  assert.equal((document.activeElement as HTMLTextAreaElement).value, "", "nothing is filled in");
  assert.equal((document.activeElement as HTMLTextAreaElement).placeholder, "Message Fix the login page\u2026", "the field has the chat's name");
  assert.ok(!calls.some(c => ["send", "answer", "resolve", "steer"].includes(String(c.op))), "nothing is sent");
  const button = document.querySelector<HTMLElement>('button[aria-label="Back to orchestrator"]');
  assert.ok(button);
  await act(async () => { button!.click(); await new Promise(r => setTimeout(r, 60)); });
  await until(() => heading() === "orchestrator", "back in the first chat");
  await until(() => document.activeElement === links()[0], "focus is on the link again");
  assert.equal(document.querySelector('button[aria-label^="Back to"]'), null);
});

await test("words that name another agent change nothing, and a new title shows by itself for the same chat", async () => {
  said["S-orchestrator"] = "Open [docs](lm:chat/S-worker-x)";
  await mount();
  await link("Fix the login page");
  agents.find(a => a.name === "worker-x")!.description = "Fix the sign-up page";
  await click(await until(() => links().find(a => a.textContent === "Fix the sign-up page"), "the new title", 6000));
  await until(() => selected() === "Fix the sign-up page", "the same chat");
  assert.ok(calls.some(c => c.op === "events" && c.session === "S-worker-x"));
});

await test("a chat that is gone keeps the words, and a click says so in one sentence and stays", async () => {
  said["S-orchestrator"] = "Ask [Old docs job](lm:chat/S-gone).";
  await mount();
  await click(await link("Old docs job"));
  await until(() => document.querySelector("main")!.textContent!.includes("This chat is gone, or you can\u2019t open it."), "the sentence");
  assert.equal(heading(), "orchestrator");
  assert.equal(document.querySelector('button[aria-label^="Back to"]'), null);
});

await test("a teammate sees their own name for a chat, and can't open one that their list doesn't have", async () => {
  member = true;
  agents = [agent("orchestrator"), agent("worker-x", "Takes any job", true)];
  said["S-orchestrator"] = "See [Prepare the layoffs](lm:chat/S-worker-x) and [Secret chat](lm:chat/S-owner-only).";
  await mount();
  await link("Takes any job");
  assert.doesNotMatch(document.querySelector("main")!.textContent!, /layoffs/);
  await click(await link("Secret chat"));
  await until(() => document.querySelector("main")!.textContent!.includes("you can\u2019t open it"), "the sentence");
  assert.ok(!calls.some(c => c.session === "S-owner-only"), "nothing is asked about it");
});

await test("the Enter key works like a click, and a search in the sidebar gives way to the opened chat", async () => {
  said["S-orchestrator"] = "Go to [x](lm:chat/S-worker-14)";
  await mount();
  const a = await link("Job number 14");
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Filter agents and sessions"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "docs");
    search.dispatchEvent(new Event("input", { bubbles:true }));
  });
  assert.ok(!document.querySelector("nav")!.textContent!.includes("Job number 14"));
  await act(async () => { a.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true, cancelable:true })); });
  await until(() => selected() === "Job number 14", "selected");
  assert.equal(search.value, "");
});

await test("a Needs you card names the linked chat and has a button for it; Back returns to the Queue, and to an open task", async () => {
  note = "Reply to [no. 5](lm:chat/S-worker-3) with v1.2 or v1.3. Then I go on.";
  await mount();
  await click(await until(() => document.querySelector(".queueTab"), "Queue entry"));
  const ask = await until(() => { const el = document.querySelector("#task-card-line-7"); return el?.textContent?.includes("Reply") && el; }, "the ask");
  assert.equal(ask.textContent, "Docs needs youReply to Job number 3 with v1.2 or v1.3. Then I go on.");
  assert.equal(ask.querySelector("a"), null, "no link inside the card's own button");
  await click(await until(() => document.querySelector('button[aria-label="Open chat with Job number 3"]'), "the chat's button"));
  await until(() => heading() === "Job number 3", "the chat");
  await back();
  await until(() => heading() === "Queue", "the Queue again");
  await click(await until(() => document.querySelector('[data-task-chat="7"]'), "Open chat"));
  await until(() => heading() === "docs", "the waiting agent's chat");
  await back();
  await until(() => document.activeElement?.getAttribute("data-task-chat") === "7", "focus is on the card's button again");
  await click(await until(() => document.querySelector('[data-task-card="7"]'), "the card"));
  const part = await until(() => document.querySelector('[data-part="order"] button'), "the ticket");
  assert.equal(document.querySelectorAll('[data-message] a[role="link"]').length, 1, "the message on the ticket has the link itself");
  await click(part);
  await click(await until(() => document.querySelector('[data-request] a[role="link"]'), "the link in the request"));
  await until(() => heading() === "Job number 3" && !document.querySelector("[data-request]"), "the chat, with the task closed");
  await back();
  await until(() => heading() === "Queue" && document.querySelector("[data-request]"), "the task is open again, with the part that was open");
});

await test("a link in a post opens the chat, and Back opens the post again", async () => {
  post = "Talk to [me](lm:chat/S-worker-2)";
  await mount();
  await click(await until(() => [...document.querySelectorAll(".queueTab")].find(b => b.textContent === "Message board"), "board entry"));
  await click(await until(() => document.querySelector('[data-post="4"]'), "the post"));
  await click(await link("Job number 2"));
  await until(() => heading() === "Job number 2", "the chat");
  assert.ok(document.querySelector('button[aria-label="Back to Message board"]'));
  await back();
  await until(() => heading() === "Message board" && links().some(a => a.textContent === "Job number 2"), "the post again");
});

await test("a task link says the task's own number, opens its card, and its Back leaves the card", async () => {
  note = "x";
  said["S-orchestrator"] = "See [Task #1](lm:task/7)";
  await mount();
  await click(await link("Task #7"));
  await until(() => heading() === "Queue" && document.querySelector("[data-message]"), "the card");
  const leave = [...document.querySelectorAll<HTMLElement>("button")].find(b => b.textContent?.trim() === "Back");
  assert.ok(leave);
  await act(async () => { leave!.click(); await new Promise(r => setTimeout(r, 60)); });
  await until(() => heading() === "orchestrator", "the chat again");
});

await test("text that isn't Markdown keeps everything but its links, and a sentence is never cut inside one", async () => {
  const text = "Ask [Fix v1.2. Now\\_](lm:chat/a) *today*. More.";
  assert.deepEqual(parts(text), ["Ask ", { target:{ kind:"chat", id:"a" }, words:"Fix v1.2. Now_" }, " *today*. More."]);
  assert.equal(withoutLinks(text), "Ask Fix v1.2. Now_ *today*. More.");
  assert.equal(firstSentence(text), "Ask [Fix v1.2. Now\\_](lm:chat/a) *today*.");
  assert.equal(firstSentence("x".repeat(230) + " [Fix it](lm:chat/a) y"), "x".repeat(230));
  for (const same of ["[a](https://x.y)", "[a](lm:chat/b c)", "[a](lm:other/b)", "[[[["]) assert.deepEqual(parts(same), [same]);
  const long = "[".repeat(50_000), started = performance.now();
  parts(long); firstSentence("[a](lm:chat/".repeat(2000));
  assert.ok(performance.now() - started < 1000, "a hostile text is read quickly");
});

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
