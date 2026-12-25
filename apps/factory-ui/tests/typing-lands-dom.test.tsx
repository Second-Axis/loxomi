// Task 1445: typing and clicks land where people expect. The REAL Page in happy-dom (registered for this file only) against
// a stub of /api/factory. Checked: after a pick in the Effort menu one click into the message box puts the cursor there and
// the level stays, Queue in the sidebar leaves History, a chat opened with a mouse has the cursor in its message box, and
// the cases that keep the cursor where it is: the keyboard, a touch screen, an open dialog, another field.
// Out of scope: the browser's own hit testing and layout (checked in a built LM.app). Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?:boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { effortView } = await import("../lib/effort");

let failures = 0, passes = 0;
async function test(name:string, check:() => Promise<void>) {
  reset();
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await unmount?.(); unmount = undefined; sessionStorage.clear(); localStorage.clear(); }
}

// The screens this page asks about: a mouse, or a finger (pointer: coarse), and how wide the window is.
let touch = false, narrow = false;
window.matchMedia = ((query:string) => ({ matches:query === "(pointer: fine)" ? !touch : query.startsWith("(max-width") ? narrow : false, media:query,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;

type Body = Record<string, unknown>;
const at = "2026-12-23T10:00:00.000Z";
const options = ["high", "xhigh", "max", "ultra"].map(value => ({ value, sends:{ claude:value, codex:value } }));
let calls:Body[], level:string, held:Set<string>, project = 0;
function reset() { calls = []; level = "high"; held = new Set(); touch = false; narrow = false; project++; }
const names = ["orchestrator", "docs", "infra"];
const effort = () => effortView({ value:level, default:"xhigh", source:"agent", options, lastSent:null });
const task = (id:number, title:string, status:string) => ({ id, revision:1, title, status, needsOwner:false, assignee:"docs", requester:{ kind:"agent", id:"orchestrator" },
  parent:null, children:[], related:[], urgency:"normal", tags:[], updatedAt:at, titleSource:"explicit", blocker:"",
  message:{ state:status === "done" ? "done" : "working", label:status === "done" ? "Done" : "Working", headline:"", text:"", line:"", by:null, at, replyTo:null } });
const reply = (body:unknown, status = 200) => ({ ok:status < 400, status, json:async () => body }) as unknown as Response;
globalThis.fetch = (async (_url:unknown, init?:{ body?:string }) => {
  const b:Body = JSON.parse(init?.body ?? "{}");
  calls.push(b);
  switch (b.op) {
    case "projects": return reply([{ id:"t" + project, name:"Fixture" }]);
    case "session": return reply({ mode:"owner" });
    case "directory": return reply({ workers:names.map(name => ({ name, agentId:"S-" + name, description:"", running:false, paused:false, queued:0, interrupted:0, failed:0,
      mode:"on-demand", intervalMinutes:null, access:"coding", effort:effort() })),
      sessions:names.map(n => ({ sessionId:"S-" + n, role:"owner", events:1, running:false, streams:1, members:1 })) });
    case "factories": return reply({ status:"ok", factories:[{ id:"f1", role:"owner" }] });
    case "tasks": return reply({ access:"ready", tasks:b.scope === "closed" ? [task(8, "Old job", "done")] : [task(7, "Open job", "in_progress")], workers:[],
      role:"owner", canCreate:true, canEdit:true, next:null });
    case "effort-choice": level = String(b.value); return reply({ effort:effort() });
    case "detail": {
      while (held.has(String(b.session))) await new Promise(r => setTimeout(r, 10));
      return reply({ role:"owner", streams:[{ streamId:"main", running:false, queued:0, task:null }], questions:[], approvals:[], choice:null });
    }
    case "events": return { ok:true, status:200, body:new NativeStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"type":"live"}\n')); } }) } as unknown as Response;
    default: return reply({ error:"Fixture: not answered." }, 404);
  }
}) as typeof fetch;

const wait = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function until<T>(check:() => T | null | undefined | false, what:string, ms = 3000):Promise<T> {
  for (let i = 0; i < ms / 40; i++) { const v = check(); if (v) return v; await wait(); }
  throw new Error("Timed out: " + what + "\n" + document.body.textContent?.slice(0, 600));
}
let unmount:(() => Promise<void>) | undefined;
async function mount() {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  await act(async () => root.render(<UIProvider><Page/></UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await until(() => box("orchestrator"), "the Orchestrator's message box");
}
const box = (name:string) => document.querySelector<HTMLTextAreaElement>(`main .dock textarea[placeholder="Message ${name}…"]:not(:disabled)`);
const button = (text:string) => until(() => [...document.querySelectorAll<HTMLElement>("button")]
  .find(b => (b.querySelector(".mantine-NavLink-label")?.textContent ?? b.textContent)!.trim() === text), "button " + text);
const active = () => document.activeElement as HTMLElement;
// Not assert.equal: printing two elements of a whole page takes minutes when it fails.
const has = (el:Element | null, what:string) => assert.ok(active() === el, what + ", but it is on " + active().tagName + " " + (active().textContent || active().getAttribute("placeholder")));
// What a browser does for a click: pointerdown, focus on what was pressed (unless the page refuses the press), then the click.
// A key and a screen reader click with detail 0 and no pointer.
async function mouse(el:HTMLElement, pointerType = "mouse") {
  await act(async () => {
    // A modal menu switches the page behind it off, so a click there reaches nothing.
    const off = getComputedStyle(document.body).pointerEvents === "none" && !el.closest('[role="menu"]');
    const target = off ? document.documentElement : el;
    const init = { bubbles:true, cancelable:true, button:0, pointerType, detail:1 };
    if (target.dispatchEvent(new PointerEvent("pointerdown", init)) && target === el) el.focus();
    target.dispatchEvent(new PointerEvent("pointerup", init));
    target.dispatchEvent(new PointerEvent("click", init));
  });
}
async function key(name:string) {
  const el = active();
  await act(async () => {
    if (el.dispatchEvent(new KeyboardEvent("keydown", { key:name, bubbles:true, cancelable:true })) && (name === "Enter" || name === " ") && el.tagName === "BUTTON") el.click();
  });
}
const write = (el:HTMLTextAreaElement | HTMLInputElement, text:string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles:true }));
});

await test("Effort: after a pick the result shows, one click into the message box puts the cursor there, and keys change no level", async () => {
  await mount();
  const effortButton = document.querySelector<HTMLElement>("button.effort")!;
  await mouse(effortButton);
  const menu = () => document.querySelector('[role="menu"]');
  await until(menu, "the menu");
  await mouse([...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(i => i.textContent!.startsWith("XHigh"))!);
  await until(() => menu()?.textContent!.includes("Saved: XHigh"), "the save result, in the menu that is still open");
  await wait(60);
  await mouse(box("orchestrator")!);
  await until(() => !menu(), "the menu closed");
  await wait(60);
  has(box("orchestrator"), "the cursor is in the message box after one click");
  for (const k of ["P", " ", "a", "Enter"]) await key(k);
  assert.ok(!menu(), "the keys don't open the menu again");
  assert.deepEqual(calls.filter(c => c.op === "effort-choice").map(c => c.value), ["xhigh"], "one pick, one change");
});

await test("Queue in the sidebar leaves History for the open work, each time, without loading the page of it again", async () => {
  await mount();
  await mouse(await button("Queue"));
  await until(() => document.body.textContent!.includes("Open job"), "the open work");
  const lookups = calls.filter(c => c.op === "factories").length;
  for (const by of [mouse, async (el:HTMLElement) => { await act(async () => { el.focus(); }); await key("Enter"); }]) {
    await mouse(await button("History"));
    await until(() => document.body.textContent!.includes("Old job") && !document.body.textContent!.includes("Open job"), "History");
    await by(await button("Queue"));
    await until(() => document.body.textContent!.includes("Open job") && !document.body.textContent!.includes("Old job"), "the open work again");
  }
  assert.equal(calls.filter(c => c.op === "factories").length, lookups);
});

await test("a chat opened with a mouse has the cursor in its message box, also the open chat and one that loads slowly", async () => {
  await mount();
  await mouse(await button("docs"));
  await until(() => box("docs"), "the chat");
  await until(() => active() === box("docs"), "the cursor in the message box");
  await mouse(await button("docs"));
  await until(() => active() === box("docs"), "the cursor in the message box of the chat that was open already");
  held.add("S-infra");
  await mouse(await button("infra"));
  await key("P"); await key("l");
  await wait(200);
  assert.ok(!box("infra"), "still loading");
  held.clear();
  await until(() => active() === box("infra"), "the cursor in the message box once the chat has loaded");
});

await test("a draft stays as it is, and the cursor is at its end", async () => {
  await mount();
  await mouse(await button("docs"));
  await write(await until(() => box("docs"), "the chat"), "Half a thought");
  await mouse(await button("infra"));
  await until(() => active() === box("infra"), "the other chat");
  await mouse(await button("docs"));
  const again = await until(() => active() === box("docs") && box("docs"), "the first chat");
  assert.equal(again.value, "Half a thought");
  assert.deepEqual([again.selectionStart, again.selectionEnd], [14, 14]);
});

await test("the keyboard stays in the sidebar", async () => {
  await mount();
  const entry = await button("docs");
  await act(async () => { entry.focus(); });
  await key("Enter");
  await until(() => box("docs"), "the chat");
  await wait(300);
  has(entry, "the entry keeps the cursor");
});

await test("on a touch screen nothing takes the cursor, so no keyboard opens", async () => {
  for (const phone of [true, false]) {   // a phone, then a tap on the screen of a laptop that has a mouse too
    reset();
    touch = phone;
    await mount();
    await mouse(await button("docs"), "touch");
    await until(() => box("docs"), "the chat");
    await wait(300);
    assert.notEqual(active().tagName, "TEXTAREA");
    await unmount!();
  }
});

await test("a narrow window with a mouse: the drawer closes and the cursor is in the message box, not on the menu button", async () => {
  narrow = true;
  await mount();
  await mouse(document.querySelector<HTMLElement>('button[aria-label="Open navigation"]')!);
  await mouse(await button("docs"));
  await until(() => active() === box("docs"), "the cursor in the message box");
  await wait(300);
  has(box("docs"), "and it stays there");
});

await test("an open dialog, another field and Tab keep the cursor", async () => {
  await mount();
  held.add("S-docs");
  await mouse(await button("docs"));
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.innerHTML = '<div data-slot="dialog-content" data-state="open"><button>In the dialog</button></div>';
  const inside = dialog.querySelector("button")!;
  await act(async () => { inside.focus(); });
  held.clear();
  await until(() => box("docs"), "the chat");
  await wait(200);
  has(inside, "the dialog keeps the cursor");
  dialog.remove();

  held.add("S-infra");
  await mouse(await button("infra"));
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Filter agents and sessions"]')!;
  await act(async () => { search.focus(); });
  held.clear();
  await until(() => box("infra"), "the chat");
  await wait(200);
  has(search, "the search field keeps the cursor");

  await mouse(await button("orchestrator"));
  await until(() => active() === box("orchestrator"), "the Orchestrator");
  held.add("S-infra");
  const entry = await button("infra");
  sessionStorage.clear();
  await mouse(entry);
  await key("Tab");
  held.clear();
  await until(() => box("infra"), "the chat");
  await wait(200);
  has(entry, "somebody who goes on with the keyboard keeps their place");
});

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
if (failures) process.exit(1);
