// The question prompt mounted in happy-dom against a fake /api/factory (task 394): what the owner reads before
// answering, one send per answer with the id on screen, own words, a question answered elsewhere, and the same
// control in the task detail. Appearance is out of scope. Synthetic questions only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: OwnerAsks, OwnerAnswer } = await import("../app/owner-asks");
const { default: Detail } = await import("../app/tasks/detail");

const settle = (ms = 30) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const ID = "01M9QASKTASK00000000000001", ID2 = "01M9QASKTASK00000000000002";
const ask = (over: Record<string, unknown> = {}) => ({ id: ID, task: 12, kind: "step" as const, action: "Make the repository public", changes: "Anyone can read the code and its history",
  canUndo: false, answers: ["Approve", "Deny"], by: "backend-lead", worker: "backend-lead", at: "2026-12-23T18:00:00.000Z", state: "open" as const, ...over });

const CALL = "cwd: /work/project\n$ git push --force origin HEAD:main";
const approval = (over: Record<string, unknown> = {}) => ask({ action: CALL, changes: "The worker says: Publish the fix", approval: { tool: "claude.Bash" }, ...over });

let asks: object[] = [], reply: { status?: number; json: unknown } = { json: {} }, task: object = {};
const sent: Record<string, unknown>[] = [];
let hold: Promise<void> | undefined;
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { op: string };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (body.op === "task-asks") return json({ status: "ok", asks });
  if (body.op === "task") return json({ task, request: { text: "Publish", author: { kind: "user", id: "owner" }, at: "", source: "api" }, activity: [], result: null });
  sent.push(body);
  await hold;
  return json(reply.json, reply.status);
}) as typeof fetch;

let failures = 0, passes = 0;
let close: (() => Promise<void>) | undefined;
async function test(name: string, check: () => Promise<void>) {
  asks = [ask()]; reply = { json: {} }; sent.length = 0; hold = undefined;
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await close?.(); close = undefined; }
}
async function mount(node: React.ReactNode) {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  await settle();
  close = async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; };
  return host;
}
const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === name);
  assert.ok(found, "button " + name + " in " + document.body.textContent);
  return found as HTMLButtonElement;
};
const click = async (b: HTMLButtonElement) => { await act(async () => { b.click(); }); await settle(); };
const type = (el: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const panel = (agent = "backend-lead", coordinator = false) => mount(<OwnerAsks project="alpha" factory="software-factory" agent={agent} coordinator={coordinator}/>);

await test("the prompt says what happens, what changes and whether it can be undone, and one tap answers it", async () => {
  asks = [ask({ startedBy: "kabir" })];
  const host = await panel();
  for (const text of ["Needs your answer", "backend-lead · task #12", "Make the repository public", "Anyone can read the code and its history", "Can't be undone · Started by kabir"])
    assert.ok(host.textContent!.includes(text), text + " in " + host.textContent);
  let release = () => {};
  hold = new Promise(r => { release = r; });
  const approve = button("Approve: Make the repository public");
  await act(async () => { approve.click(); approve.click(); });
  assert.ok(button("Deny: Make the repository public").disabled, "no second answer while the first is on its way");
  release();
  await settle();
  assert.deepEqual(sent, [{ op: "task-answer", project: "alpha", factory: "software-factory", id: 12, ask: ID, answer: "Approve" }]);
  assert.ok(!host.textContent!.includes("Make the repository public"), "gone at once, even if the last read still lists it");
  assert.match(host.textContent!, /You answered “Approve”\. backend-lead continues with it\./);
});

await test("own words go to the same question, and an empty answer can't be sent", async () => {
  await panel();
  await click(button("Write an answer"));
  assert.ok(button("Send answer").disabled);
  await type(document.querySelector("textarea")!, "Yes, but keep the wiki private");
  await click(button("Send answer"));
  assert.deepEqual(sent, [{ op: "task-answer", project: "alpha", factory: "software-factory", id: 12, ask: ID, text: "Yes, but keep the wiki private" }]);
});

await test("a question answered elsewhere closes here with the reason, and another failure keeps it", async () => {
  const host = await panel();
  reply = { status: 503, json: { error: "Host unavailable." } };
  await click(button("Deny: Make the repository public"));
  assert.match(host.textContent!, /Host unavailable\./);
  assert.ok(!button("Deny: Make the repository public").disabled, "it can be sent again");
  reply = { status: 409, json: { error: "This was already answered or taken back.", code: "ask_closed" } };
  await click(button("Approve: Make the repository public"));
  assert.match(host.textContent!, /This was already answered or taken back\./);
  assert.ok(!host.textContent!.includes("Make the repository public"));
});

await test("each chat shows its own questions, the coordinator's shows all, and nothing is drawn without one", async () => {
  asks = [ask(), ask({ id: ID2, worker: "frontend-lead", task: 14, action: "Buy the domain" })];
  let host = await panel("frontend-lead");
  assert.ok(host.textContent!.includes("Buy the domain") && !host.textContent!.includes("Make the repository public"));
  await close!();
  host = await panel("orchestrator", true);
  assert.ok(host.textContent!.includes("Buy the domain") && host.textContent!.includes("Make the repository public"));
  await close!();
  host = await panel("ci-management");
  assert.equal(host.querySelector("section"), null);
});

await test("the task detail has the same question on top, its reply field answers it, and the flag can't be cleared around it", async () => {
  const lead = { id: "backend-lead", name: "Backend Lead" }, at = "2026-12-23T18:00:00.000Z";
  const message = { state: "you", label: "Waiting for you", headline: "Backend Lead needs your approval", text: "The code is clean.", line: "The code is clean.", by: lead, at, replyTo: lead };
  task = { id: 12, revision: 3, title: "Publish", status: "blocked", needsOwner: true, assignee: "backend-lead", ownerAsk: ask(), message };
  const props = { project: "alpha", factory: "software-factory", id: 12, known: [], workers: [], board: { canEdit: true }, depth: 1, origin: 12, owner: true,
    open() {}, back() {}, close() {}, gone() {}, refreshBoard() {} };
  await mount(<Detail {...props}/>);
  const text = () => document.body.textContent!;
  assert.match(text(), /Waiting for youBackend Lead needs your approvalThe code is clean\..*Make the repository publicAnyone can read the code and its historyCan't be undoneApproveDeny/);
  assert.equal(button("Approve: Make the repository public").closest("[data-part]"), null, "the buttons are never inside a collapsed part");
  assert.match(text(), /This answers the question above, in your own words\./);
  await click(button("Details and changes"));
  assert.ok(!/Clear owner flag|Write an answer/.test(text()));
  await type(document.querySelector<HTMLTextAreaElement>("[data-reply]")!, "go ahead");
  await click(button("Reply to Backend Lead"));
  assert.deepEqual(sent, [{ op: "task-answer", id: 12, ask: ID, text: "go ahead", project: "alpha", factory: "software-factory" }]);
  await close!();
  task = { ...task, ownerAsk: undefined, message: { ...message, state: "waiting", label: "Waiting for other work", headline: "You don't need to do anything more now",
    text: "This goes on when Backend Lead has acted on your reply.", by: null, reply: { text: "go ahead", at, to: lead, state: "sent" } } };
  await mount(<Detail {...props}/>);
  assert.match(text(), /You · .*go aheadSent to Backend Lead\./);
  await click(button("Details and changes"));
  assert.match(text(), /Clear owner flag/);
  assert.ok(!text().includes("needs your approval"));
});

await test("a tool call that waits: the exact call, Approve and Deny only, and the reply field stays an ordinary message", async () => {
  const host = await mount(<OwnerAnswer project="alpha" factory="software-factory" ask={approval()} onDone={() => {}}/>);
  assert.equal(host.querySelector("pre")!.textContent, CALL);
  assert.match(host.textContent!, /backend-lead waits for your approval to run this once:.*The worker says: Publish the fix/s);
  assert.ok(!/be undone|Write an answer/.test(host.textContent!));
  assert.deepEqual([...host.querySelectorAll("button")].map(b => b.textContent), ["Approve", "Deny"]);
  await click(button("Deny: claude.Bash for backend-lead"));
  assert.deepEqual(sent, [{ op: "task-answer", project: "alpha", factory: "software-factory", id: 12, ask: ID, answer: "Deny" }]);
  await close!();
  sent.length = 0;
  const lead = { id: "backend-lead", name: "Backend Lead" };
  task = { id: 12, revision: 3, title: "Publish", status: "in_progress", needsOwner: true, assignee: "backend-lead", ownerAsk: approval({ startedBy: "kabir" }),
    message: { state: "you", label: "Waiting for you", headline: "Backend Lead needs your approval", text: "The fix is ready.", line: "The fix is ready.", by: lead, at: "2026-12-23T18:00:00.000Z", replyTo: lead } };
  await mount(<Detail {...{ project: "alpha", factory: "software-factory", id: 12, known: [], workers: [], board: { canEdit: true }, depth: 1, origin: 12, owner: true,
    open() {}, back() {}, close() {}, gone() {}, refreshBoard() {} }}/>);
  assert.match(document.body.textContent!, /Waiting for youBackend Lead needs your approval.*waits for your approval to run this once:.*Started by kabir/s);
  assert.equal(button("Approve: claude.Bash for backend-lead").closest("[data-part]"), null, "the buttons are never inside a collapsed part");
  assert.ok(!document.body.textContent!.includes("This answers the question above"));
  await type(document.querySelector<HTMLTextAreaElement>("[data-reply]")!, "use the other branch");
  await click(button("Reply to Backend Lead"));
  assert.deepEqual(sent.map(b => [b.op, b.text, b.ask]), [["task-message", "use the other branch", undefined]]);
});

await test("a step that can be undone says so", async () => {
  const host = await mount(<OwnerAnswer project="alpha" factory="software-factory" ask={ask({ canUndo: true })} onDone={() => {}}/>);
  assert.match(host.textContent!, /Can be undone/);
  assert.deepEqual([...host.querySelectorAll("button")].map(b => b.textContent), ["Approve", "Deny", "Write an answer"]);
});

await test("a question offers its own answers and says that they approve nothing, and one that comes back says why", async () => {
  asks = [ask({ kind: "question", action: "Which licence does it get?", changes: undefined, canUndo: undefined, answers: ["MIT", "Apache"] }),
    ask({ id: ID2, again: "backend-lead had your answer “Approve”, but its work was cut off before it finished. The step may already be done." })];
  const host = await panel();
  assert.match(host.textContent!, /Which licence does it get\?Your answer doesn't approve anything/);
  assert.match(host.textContent!, /was cut off before it finished\. The step may already be done\.Can't be undone/);
  assert.deepEqual([...host.querySelectorAll("li")].map(li => [...li.querySelectorAll("button")].map(b => b.textContent)),
    [["MIT", "Apache", "Write an answer"], ["Approve", "Deny", "Write an answer"]]);
  await click(button("Apache: Which licence does it get?"));
  assert.deepEqual(sent.map(s => [s.ask, s.answer]), [[ID, "Apache"]]);
});

console.log(passes + " passed, " + failures + " failed");
await GlobalRegistrator.unregister();
if (failures) process.exit(1);
