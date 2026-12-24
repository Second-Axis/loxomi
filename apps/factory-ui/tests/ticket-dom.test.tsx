// The ticket (task 714) mounted in happy-dom against a fake /api/factory: what a person sees without opening
// anything, parts that stay open while the task refreshes, and a reply from the button that names its reader to the
// agent's answer in the same place. Appearance is out of scope. Synthetic tasks only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Detail } = await import("../app/tasks/detail");

const settle = (ms = 30) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const REFRESH = 5200; // the page reads the task every 5 seconds
const at = "2026-12-23T18:00:00.000Z", heron = { id:"worker-1", name:"Heron" };
const message = (over:object = {}) => ({ state:"waiting", label:"Waiting for other work", headline:"You don't need to do anything",
  text:"The page is built. It goes up with the faster start.", line:"The page is built.", about:"Visitors see what LM costs.", by:heron, at, replyTo:heron, ...over });
const make = (over:object = {}) => ({ id:12, revision:3, title:"Show prices", titleSource:"explicit", status:"blocked", needsOwner:false, assignee:"worker-1",
  requester:{ kind:"agent", id:"orchestrator" }, urgency:"high", related:[13], updatedAt:at, message:message(), ...over });
let task = make(), activity:object[] = [], result:object | null = null, answer:() => object = () => ({});
const sent:Record<string, unknown>[] = [];
globalThis.fetch = (async (_url:string, init:RequestInit) => {
  const body = JSON.parse(String(init.body)) as { op:string };
  if (body.op !== "task") { sent.push(body); return Response.json(answer()); }
  return Response.json({ task, request:{ text:"ORDER in full", author:{ kind:"user", id:"owner" }, at, source:"api" }, activity, result });
}) as typeof fetch;

let failures = 0, passes = 0, close:(() => Promise<void>) | undefined;
async function test(name:string, check:() => Promise<void>) {
  task = make(); result = null; sent.length = 0; answer = () => ({});
  activity = [{ id:1, at, actor:{ kind:"agent", id:"worker-1" }, kind:"note", text:"RAW NOTE abc1234" }];
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await close?.(); close = undefined; }
}
async function open(props:object = {}) {
  const host = document.body.appendChild(document.createElement("main")), root = createRoot(host);
  await act(async () => root.render(<UIProvider><Detail project="alpha" factory="f" id={12} known={[]} workers={[]} board={{ canEdit:true }} depth={1} origin={12}
    owner open={() => {}} back={() => {}} close={() => {}} gone={() => {}} refreshBoard={() => {}} {...props}/></UIProvider>));
  await settle();
  close = async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; };
}
const text = () => document.querySelector('[role="dialog"]')!.textContent!;
const button = (name:string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent!.trim() === name)!;
const click = async (b:HTMLButtonElement) => { assert.ok(b, "no button in " + text()); await act(async () => { b.click(); }); await settle(); };
const field = () => document.querySelector<HTMLTextAreaElement>("[data-reply]")!;
const type = (value:string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
  field().dispatchEvent(new Event("input", { bubbles:true }));
});

await test("an open ticket says what it is, the state, whether to act, why, who says so and who gets the reply; the rest is closed", async () => {
  result = { text:"RESULT in full", at, author:{ kind:"agent", id:"worker-1" } };
  await open();
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.equal(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent, "Show prices");
  assert.equal(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent, "Visitors see what LM costs.");
  assert.match(text(), /Waiting for other workYou don't need to do anythingThe page is built\. It goes up with the faster start\.Heron · /);
  const parts = [...document.querySelectorAll<HTMLButtonElement>("[data-part] button")];
  assert.deepEqual(parts.map(b => [b.textContent, b.getAttribute("aria-expanded")]), [["Full result", "false"], ["Original order", "false"],
    ["Linked work (1)", "false"], ["Discussion and activity (1)", "false"], ["Details and changes", "false"]]);
  assert.ok(!/ORDER in full|RESULT in full|RAW NOTE|Blocked|worker-1|Cancel task|#12/.test(text()), text());
  assert.equal(document.querySelector(`label[for="${field().id}"]`)!.textContent, "Your reply");
  assert.ok(button("Reply to Heron").disabled, "nothing to send yet");
  await click(parts[4]!);
  for (const words of ["Status", "Assignee", "Urgency", "Retry task", "Cancel task", "Flag for owner", "Rename", "#12"]) assert.ok(text().includes(words), words);
});

await test("what the owner opened stays open, and what they typed stays, while the task refreshes", async () => {
  await open();
  await click(button("Original order"));
  await click(button("Discussion and activity (1)"));
  await type("Half a sen");
  task = make({ revision:4, status:"in_progress", message:message({ state:"working", label:"Working", text:"The page is up." }) });
  activity = [...activity, { id:2, at, actor:{ kind:"agent", id:"worker-1" }, kind:"note", text:"SECOND NOTE" }];
  await settle(REFRESH);
  assert.match(text(), /WorkingYou don't need to do anythingThe page is up\./);
  assert.ok(text().includes("ORDER in full") && text().includes("SECOND NOTE") && !text().includes("Cancel task"), text());
  assert.equal(field().value, "Half a sen");
});

await test("a reply goes out once, says who has it, and the agent's answer appears in the same place", async () => {
  await open();
  await type("Leave out the yearly price");
  const reply = { text:"Leave out the yearly price", at, to:heron, state:"sent" };
  answer = () => { task = make({ revision:4, message:message({ text:"This goes on when Heron has acted on your reply.", by:null, reply }) }); return { activity:{} }; };
  await act(async () => { button("Reply to Heron").click(); button("Reply to Heron").click(); });
  await settle(80);
  assert.deepEqual(sent.map(({ op, id, text:words }) => ({ op, id, text:words })), [{ op:"task-message", id:12, text:"Leave out the yearly price" }]);
  assert.equal(field().value, "", "sent, so the field is empty");
  assert.match(text(), /You · .*Leave out the yearly priceSent to Heron\./);
  assert.equal([...document.querySelectorAll('[role="status"]')].some(e => e.textContent === "Sent to Heron."), true, "read out");
  task = make({ revision:5, message:message({ text:"This goes on when Heron has acted on your reply.", by:null, reply:{ ...reply, state:"read" } }) });
  await settle(REFRESH);
  assert.match(text(), /Leave out the yearly priceHeron has read your reply\./);
  // The agent answers by renewing the message: the owner's words come first, then the answer.
  task = make({ revision:6, message:message({ text:"The yearly price is gone.", reply:{ ...reply, state:"answered" } }) });
  await settle(REFRESH);
  assert.match(text(), /You · .*Leave out the yearly priceThe yearly price is gone\.Heron · /);
  assert.ok(!text().includes("Sent to"));
  // Or with a message of its own, under the owner's words.
  task = make({ revision:7, message:message({ reply:{ ...reply, state:"answered", answer:{ text:"It is gone.", by:heron, at } } }) });
  await settle(REFRESH);
  assert.match(text(), /The page is built\. .*You · .*Leave out the yearly priceHeron · .*It is gone\./);
});

await test("work that only the owner can move has its button beside the message", async () => {
  task = make({ needsOwner:false, message:message({ state:"you", label:"Waiting for you", headline:"This stopped and needs you", text:"The subscription has reached its limit.", by:null, act:"retry" }) });
  await open();
  assert.equal(button("Retry").closest("[data-part]"), null);
  await click(button("Retry"));
  assert.deepEqual(sent.map(({ op, id, revision, status }) => ({ op, id, revision, status })), [{ op:"task-update", id:12, revision:3, status:"queued" }]);
});

console.log(passes + " passed, " + failures + " failed");
await GlobalRegistrator.unregister();
if (failures) process.exit(1);
