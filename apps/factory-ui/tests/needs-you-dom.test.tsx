// What needs the owner (task 391), in the real workspace page mounted with React in happy-dom
// (registered for this file only) against a fake /api/factory: the Queue's "Needs you" group, the
// sidebar's count, the button that opens the waiting agent's chat, and a teammate's Queue, which has
// the same for what waits for them. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");

type Raw = Record<string, unknown> & { id:number };
let failures = 0, passes = 0;
let unmount: (() => Promise<void>) | undefined;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await unmount?.(); unmount = undefined; localStorage.clear(); sessionStorage.clear(); }
}
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

const task = (id: number, over: object = {}): Raw => ({ id, revision:1, title:"Task " + id, titleSource:"explicit", assignee:"builder",
  requester:{ kind:"agent", id:"orchestrator" }, status:"in_progress", needsOwner:false, urgency:"normal", tags:[], parent:null, children:[],
  related:[], source:"agent", createdAt:at, updatedAt:at, blocker:null, message:working, ...over });
const ASK = "Open the Hosting engineer chat and type \"yes, update the relay\". Until then teammates can't sign in.";
const lead = { kind:"agent", id:"orchestrator" };
// What the host says about each task (packages/core/src/factory/ownerMessage.ts).
const at = "2026-12-23T10:00:00.000Z", HOSTING = { id:"hosting", name:"Hosting" }, LEAD = { id:"orchestrator", name:"Orchestrator" };
const nothing = "You don't need to do anything";
const working = { state:"working", label:"Working", headline:nothing, text:"Builder is working on this.", line:"Builder is working on this.", by:null, at };
const stopped = { state:"waiting", label:"Waiting for other work", headline:nothing, text:"Builder needs a signing key. Orchestrator gets one.", line:"Builder needs a signing key.", by:null, at };
const forYou = { state:"you", label:"Waiting for you", headline:"Orchestrator needs you", text:ASK, line:"Open the Hosting engineer chat and type \"yes, update the relay\".", by:LEAD, at, replyTo:HOSTING };
const forOwner = { state:"waiting", label:"Waiting for the owner", headline:"Waiting for the owner", text:"This goes on when the owner has answered.", line:"This goes on when the owner has answered.", by:null, at };
const activity = [
  { id:1, at:"2026-12-23T10:00:00.000Z", actor:lead, kind:"note", text:"Needs you: open the Hosting engineer chat and type \"yes, update the relay\". It takes 30 seconds." },
  { id:2, at:"2026-12-23T10:00:00.000Z", actor:lead, kind:"needs_owner", to:"true" },
];
// A release with a sub-task that waits for the owner, one that is blocked and one that is moving.
const waiting = () => [
  task(212, { title:"Ship the release", assignee:"orchestrator", children:[376, 377, 378] }),
  task(376, { title:"Publish the Mac app", assignee:"hosting", parent:212, status:"blocked", needsOwner:true, blocker:"QUESTION FOR THE COORDINATOR", message:forYou }),
  task(377, { title:"Notarize the build", parent:212, status:"blocked", blocker:"No signing key.", message:stopped }),
  task(378, { title:"Write the notes", parent:212 }),
];
let tasks: Raw[] = [];
let asks: object[] = [];
let session: object = { mode:"owner" };
let onAnswer: (b: Record<string, unknown>) => Response = () => Response.json({ error:"Not here." }, { status:404 });
let onUpdate = onAnswer;
const calls: Record<string, unknown>[] = [];
const agents = ["orchestrator", "hosting", "builder"];
// A teammate has an Orchestrator chat of their own as well.
const directory = (names = agents) => ({
  workers:names.map(name => ({ ...(name === "kabir-chat" ? { you:true } : {}), agentId:"id-" + name, name, description:"", running:false, paused:false, queued:0, interrupted:0, failed:0,
    mode:"on-demand", intervalMinutes:null, access:"coding" })),
  sessions:names.map(name => ({ sessionId:"id-" + name, role:"owner", events:1, running:false, streams:1, members:1 })),
});
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const b = JSON.parse(String(init.body)) as Record<string, unknown>;
  calls.push(b);
  switch (b.op) {
    case "projects": return Response.json([{ id:"p1", name:"Atlas" }]);
    case "session": return Response.json(session);
    case "directory": return Response.json("principal" in session ? directory([...agents, "kabir-chat"]) : directory());
    case "factories": return Response.json({ status:"ok", factories:[{ id:"atlas", role:"owner" }] });
    case "tasks": return Response.json({ access:"ready", canCreate:true, canEdit:true, role:"owner", workers:agents.map(id => ({ id, name:id })),
      tasks:b.scope === "open" ? tasks : [], ...(b.scope === "closed" ? { next:null } : {}) });
    case "task":
      return Response.json({ task:tasks.find(t => t.id === b.id), request:null, activity:b.id === 376 ? activity : [], result:null });
    // The chats read questions only from a host that has the message board, too.
    case "message-board": if ("principal" in session) return Response.json({ status:"ok", items:[], posts:[], next:null }); break;
    case "task-asks": return Response.json({ status:"ok", asks });
    case "task-answer": return onAnswer(b);
    case "task-update": return onUpdate(b);
  }
  return Response.json({ error:"Not here." }, { status:404 });
}) as typeof fetch;

async function mount(node: React.ReactNode) {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
  await settle(80);
}
const click = async (el: Element | null | undefined, what: string) => {
  assert.ok(el, "no " + what);
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles:true })); });
  await settle();
};
const queueTab = () => document.querySelector<HTMLElement>(".queueTab")!;
const group = () => document.querySelector('[aria-labelledby="task-needs-you"]');
const cards = (within: Element | null) => [...within?.querySelectorAll("[data-task-card]") ?? []].map(c => Number(c.getAttribute("data-task-card")));
const card = (id: number) => document.querySelector('[data-task-card="' + id + '"]')!;

await test("a waiting sub-task leads the Queue in Needs you: what to do and why, whole, and nothing twice", async () => {
  tasks = waiting();
  calls.length = 0;
  await mount(<Page/>);
  await click(queueTab(), "Queue item");
  assert.deepEqual(cards(group()), [376]);
  assert.match(group()!.querySelector("h3")!.textContent!, /^\s*Needs you\s*1$/);
  assert.equal(document.querySelector(".taskBoard section"), group(), "the group comes first");
  const text = card(376).textContent!;
  for (const words of ["Publish the Mac app", "Orchestrator needs you", ASK]) assert.ok(text.includes(words), words);
  assert.ok(!text.includes("QUESTION FOR THE COORDINATOR") && !/Blocked|steps/.test(text), text);
  const waitingCards = document.querySelector('[aria-labelledby="task-col-waiting"]');
  assert.deepEqual(cards(waitingCards), [377], "a stopped sub-task has its own card");
  assert.ok(card(377).textContent!.includes("Builder needs a signing key.") && !card(377).textContent!.includes("Orchestrator gets one"), "one sentence");
  assert.equal(card(378), null, "a healthy sub-task stays in its parent");
  assert.ok(card(212).textContent!.includes("1 part needs you, 1 part is stopped"), "the parent's card counts them");
  assert.equal(calls.some(c => c.op === "task"), false, "all of it comes with the board");
});

const question = { id:"01JFTESTASK000000000000376", task:376, worker:"hosting", by:lead, action:"Publish the Mac app to the public repository.",
  kind:"step" as const, changes:"Anyone can download it.", canUndo:false, answers:["Approve", "Deny"], at:"2026-12-23T10:00:00.000Z", state:"open" };
await test("a recorded question is answered on its card, once; the card then leaves the group (task 394)", async () => {
  tasks = waiting().map(t => (t.id === 376 ? { ...t, ownerAsk:question, message:{ ...forYou, headline:"Hosting needs your approval" } } : t));
  calls.length = 0;
  onAnswer = () => {
    tasks = waiting().map(t => (t.id === 376 ? { ...t, revision:2, status:"in_progress", needsOwner:false, blocker:null, message:working } : t));
    return Response.json({ task:tasks[1], ask:{ ...question, state:"answered", answer:{ decision:"allow", text:"Approve" } } });
  };
  await mount(<Page/>);
  await click(queueTab(), "Queue item");
  assert.deepEqual(cards(group()), [376]);
  const box = card(376).parentElement!;
  for (const words of [question.action, question.changes, "Can't be undone"]) assert.ok(box.textContent!.includes(words), words);
  assert.ok(!card(376).textContent!.includes(question.action), "the answer control is outside the card's own button");
  assert.equal(calls.some(c => c.op === "task" && c.id === 376), false, "the question comes with the board");
  const approve = [...box.querySelectorAll("button")].find(b => b.textContent === "Approve");
  await act(async () => { for (let i = 0; i < 2; i++) approve!.dispatchEvent(new MouseEvent("click", { bubbles:true })); });
  await settle(80);
  const sent = calls.filter(c => c.op === "task-answer");
  assert.deepEqual(sent.map(({ id, ask, answer }) => ({ id, ask, answer })), [{ id:376, ask:question.id, answer:"Approve" }], "one press, one answer");
  assert.deepEqual(cards(group()), [], "the flag is cleared");
  assert.ok(group()!.textContent!.includes("Nothing needs you."), "and the group says so");
  assert.equal(document.querySelector('[role="dialog"]'), null, "answering doesn't open the task");
  assert.ok(document.body.textContent!.includes("You answered “Approve”. hosting continues with it."));
});

await test("a card shows whether the owner's reply was received (task 394)", async () => {
  const reply = { text:"Done, it is on.", at, to:HOSTING, state:"sent" };
  const told = (state:string) => waiting().map(t => (t.id === 376 ? { ...t, message:{ ...stopped, text:"This goes on when Hosting has acted on your reply.", line:"This goes on when Hosting has acted on your reply.", replyTo:HOSTING, reply:{ ...reply, state } } } : t));
  tasks = told("sent");
  await mount(<Page/>);
  await click(queueTab(), "Queue item");
  assert.deepEqual(cards(group()), [], "answered: it doesn't wait for the owner any more");
  assert.ok(card(376).parentElement!.textContent!.includes("Sent to Hosting."));
  tasks = told("read");
  await settle(5200);
  assert.ok(card(376).parentElement!.textContent!.includes("Hosting has read your reply."));
});

await test("the card's button opens the waiting agent's chat, not the task", async () => {
  tasks = waiting();
  await mount(<Page/>);
  await click(queueTab(), "Queue item");
  const chat = document.querySelector('[data-task-chat="376"]');
  assert.equal(chat?.getAttribute("aria-label"), "Open chat with hosting");
  await click(chat, "chat button");
  assert.equal(document.querySelector("main h1")!.textContent, "hosting");
  assert.equal(document.querySelector('nav [aria-current="true"]')!.textContent!.includes("hosting"), true, "the sidebar marks that chat");
  assert.equal(document.querySelector(".taskBoard"), null, "the Queue gave way to the chat");
  assert.equal(document.querySelector('[role="dialog"]'), null, "no task detail opened");
});

await test("an agent that is gone has no chat button", async () => {
  tasks = [task(5, { assignee:"removed-worker", needsOwner:true, message:{ ...forYou, replyTo:{ id:"removed-worker", name:"Heron" } } })];
  await mount(<Page/>);
  await click(queueTab(), "Queue item");
  assert.deepEqual(cards(group()), [5]);
  assert.equal(document.querySelector("[data-task-chat]"), null);
});

// Task 1574: a card offers the step that its words name.
const buttons = (id: number) => [...card(id).parentElement!.querySelectorAll<HTMLButtonElement>("button:not([data-task-card])")];
const named = (id: number, words: string) => buttons(id).find(b => b.textContent!.trim() === words);
const limit = { ...forYou, headline:"This stopped and needs you", text:"The subscription has reached its limit. Retry this when it has room again.", line:"The subscription has reached its limit.", by:null, act:"retry", replyTo:HOSTING };
const photos = (over: object = {}) => task(7, { title:"Tidy up the photo folder", revision:4, assignee:"hosting", status:"blocked", message:limit, ...over });
const openQueue = async (list: Raw[]) => { tasks = list; calls.length = 0; await mount(<Page/>); await click(queueTab(), "Queue item"); };
const updates = () => calls.filter(c => c.op === "task-update").map(({ id, revision, status, adopt }) => ({ id, revision, ...(status ? { status } : {}), ...(adopt ? { adopt } : {}) }));

await test("a card that says retry has Retry: one press, one change, and the task isn't opened", async () => {
  await openQueue([photos()]);
  assert.deepEqual(buttons(7).map(b => b.textContent!.trim()), ["Retry", "Reply", "Open chat"]);
  assert.equal(named(7, "Retry")!.getAttribute("aria-label"), "Retry: Tidy up the photo folder", "several cards can have one");
  onUpdate = () => { tasks = [photos({ revision:5, status:"queued", message:working })]; return Response.json({ task:tasks[0] }); };
  await act(async () => { for (let i = 0; i < 2; i++) named(7, "Retry")!.click(); });
  await settle(80);
  assert.deepEqual(updates(), [{ id:7, revision:4, status:"queued" }]);
  assert.deepEqual([cards(group()), cards(document.querySelector('[aria-labelledby="task-col-working"]'))], [[], [7]]);
  assert.deepEqual(buttons(7), [], "it asks for nothing any more");
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.ok([...document.querySelectorAll('[role="status"]')].some(e => e.textContent!.includes("Retrying “Tidy up the photo folder”.")), "read out");
});

await test("a Retry that didn't work says so on the Queue: changed by someone else, or an error", async () => {
  await openQueue([photos()]);
  onUpdate = () => Response.json({ conflict:true, message:"", task:null });
  await click(named(7, "Retry"), "Retry");
  assert.match(document.querySelector('.taskBoard [role="status"]')!.textContent!, /Someone else changed this task\./);
  onUpdate = () => Response.json({ error:"The host is busy." }, { status:500 });
  await click(named(7, "Retry"), "Retry");
  assert.match(document.querySelector('.taskBoard [role="alert"]')!.textContent!, /The host is busy\./);
  assert.ok(!named(7, "Retry")!.disabled, "it can be pressed again");
});

await test("a card's Reply opens the task with the cursor in the reply field; its title opens it without", async () => {
  await openQueue([photos(), task(376, { title:"Publish the Mac app", needsOwner:true, message:{ ...forYou, text:"Hosting marked this for you but did not say why. Reply to ask." } })]);
  assert.deepEqual(buttons(376).map(b => b.textContent!.trim()), ["Reply", "Open chat"], "nothing to retry");
  await click(named(376, "Reply"), "Reply");
  const field = () => document.querySelector<HTMLTextAreaElement>('[role="dialog"] [data-reply]')!;
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /Publish the Mac app/);
  assert.equal(document.activeElement, field());
  await click(document.querySelector('[aria-label="Close task"]'), "Close");
  assert.equal(document.querySelector('[role="dialog"]'), null);
  await click(card(376), "card");
  assert.ok(field() && document.activeElement !== field());
});

await test("a card offers only what the reader may do, and no second reply beside an open question", async () => {
  const none = { canComment:false, canCancel:false, canRetry:false, canEdit:false, canShare:false, canReassign:false, canResolve:false };
  await openQueue([photos({ caps:none }), task(8, { status:"blocked", needsOwner:true, message:{ ...limit, act:"adopt" } }), task(376, { ownerAsk:question, message:forYou })]);
  assert.deepEqual(buttons(7).map(b => b.textContent!.trim()), ["Open chat"]);
  assert.deepEqual(buttons(8).map(b => b.textContent!.trim()), ["Adopt", "Open chat"]);
  assert.deepEqual(buttons(376).map(b => b.textContent!.trim()), ["Approve", "Deny", "Write an answer", "Open chat"]);
  onUpdate = () => { tasks = [task(8, { revision:2 })]; return Response.json({ task:tasks[0] }); };
  await click(named(8, "Adopt"), "Adopt");
  assert.deepEqual(updates(), [{ id:8, revision:1, adopt:true }]);
  assert.ok(document.body.textContent!.includes("Adopted “Task 8”. It runs once for you."));
});

await test("the sidebar counts what needs the owner, before the Queue is opened, and shows no number for none", async () => {
  tasks = [...waiting(), task(9, { needsOwner:true, message:forYou })];
  await mount(<Page/>);
  assert.equal(queueTab().textContent, "Queue2 tasks need you");
  await unmount!();
  tasks = [task(1), task(2, { parent:1, status:"blocked", message:stopped })];
  await mount(<Page/>);
  assert.equal(queueTab().textContent, "Queue", "blocked work alone is not a number");
  await click(queueTab(), "Queue item");
  assert.match(group()!.textContent!, /^\s*Needs you\s*Nothing needs you\.$/, "always there, in one small line");
});

await test("a hidden tab doesn't read the count, and reads it at once when it is visible again", async () => {
  tasks = waiting();
  let hidden = true;
  Object.defineProperty(document, "hidden", { configurable:true, get:() => hidden });
  try {
    calls.length = 0;
    await mount(<Page/>);
    assert.equal(calls.some(c => c.op === "tasks"), false);
    assert.equal(queueTab().textContent, "Queue");
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle();
    assert.equal(queueTab().textContent, "Queue1 task needs you");
  } finally { delete (document as { hidden?: boolean }).hidden; }
});

// A teammate's Queue (task 874): the same group, with what waits for them. The host words each task for its reader.
const kabirs = { ...forYou, headline:"Builder needs you", text:"How many days of history?", line:"How many days of history?", replyTo:{ id:"builder", name:"Builder" } };
const theirs = (forOwner: object) => [...waiting().map(t => (t.id === 376 ? { ...t, message:forOwner } : t)), task(380, { title:"Export the report", status:"blocked", message:kabirs })];
const asMember = async (check: () => Promise<void>) => {
  session = { mode:"member", project:"p1", principal:"kabir", role:"user" };
  calls.length = 0;
  try { await check(); } finally { session = { mode:"owner" }; }
};

await test("a teammate's Needs you has their own job; the owner's stays in its column and says who it waits for", async () => {
  // An older host sent "you" for what waits for the owner.
  for (const words of [forOwner, { ...forOwner, state:"you" }]) await asMember(async () => {
    tasks = theirs(words);
    await mount(<Page/>);
    assert.equal(queueTab().textContent, "Queue1 task needs you");
    await click(queueTab(), "Queue item");
    assert.deepEqual(cards(group()), [380]);
    assert.ok(card(380).textContent!.includes("How many days of history?"));
    assert.deepEqual(cards(document.querySelector('[aria-labelledby="task-col-waiting"]')).sort(), [376, 377]);
    assert.ok(card(376).textContent!.includes("Waiting for the owner"));
    assert.ok(!document.body.textContent!.includes(ASK), "the owner's words to do aren't here");
    assert.equal(card(376).querySelector("[data-task-chat]"), null);
    await click(card(376), "card");
    const flags = [...document.querySelectorAll('[role="dialog"] [data-slot="badge"]')].map(b => b.textContent);
    assert.deepEqual(flags, ["Waiting for the owner"]);
    await unmount!(); unmount = undefined;
  });
});

await test("a teammate answers the question about their job on its card, and in their own Orchestrator chat", async () => {
  await asMember(async () => {
    const ask = { id:"01M9QASKTASK00000000000001", task:380, kind:"question", action:"How many days of history?", answers:["7","30"], by:{ kind:"agent", id:"builder" }, worker:"builder", at, state:"open" };
    tasks = theirs(forOwner).map(t => (t.id === 380 ? { ...t, ownerAsk:ask } : t));
    asks = [ask];
    onAnswer = b => { asks = []; return Response.json({ ask:{ ...ask, state:"answered", answer:b.answer }, task:{ id:380, revision:2 } }); };
    try {
      await mount(<Page/>);
      assert.ok(document.body.textContent!.includes("How many days of history?"), "in the chat that is open, their Orchestrator's");
      await click(queueTab(), "Queue item");
      await click([...card(380).parentElement!.querySelectorAll("button")].find(b => b.textContent === "30"), "answer");
      const sent = calls.filter(c => c.op === "task-answer");
      assert.deepEqual(sent.map(c => [c.id, c.ask, c.answer]), [[380, ask.id, "30"]]);
    } finally { asks = []; onAnswer = () => Response.json({ error:"Not here." }, { status:404 }); }
  });
});

// Task 1366. The shape is the host's own (packages/cli/test/teammateApproval.host.test.ts).
await test("a call to a teammate's own MCP server: they get it whole with Approve and Deny on the card; the owner reads who it waits for", async () => {
  const CALL = 'mcp__linear__list_issues\n{"query":"picker"}', words = (state: string, label: string, headline: string, text: string) => ({ state, label, headline, text, line:text, by:null, at });
  const ask = { id:"01M9QASKTASK00000000000002", task:380, kind:"step", action:CALL, approval:{ tool:"mcp__linear__list_issues" }, changes:"It runs once, exactly as shown.", canUndo:false,
    answers:["Approve", "Deny"], by:{ kind:"agent", id:"builder" }, worker:"builder", at, state:"open" };
  await asMember(async () => {
    tasks = theirs(forOwner).map(t => (t.id === 380 ? { ...t, status:"in_progress", ownerAsk:ask, message:words("you", "Waiting for you", "Builder needs your approval", "It happens only if you approve it.") } : t));
    onAnswer = b => Response.json({ ask:{ ...ask, state:"answered", answer:b.answer }, task:{ id:380, revision:2 } });
    try {
      await mount(<Page/>);
      assert.equal(queueTab().textContent, "Queue1 task needs you");
      await click(queueTab(), "Queue item");
      assert.deepEqual(cards(group()), [380]);
      const box = card(380).parentElement!;
      for (const said of ["Builder needs your approval", "waits for your approval to run this once", "mcp__linear__list_issues", '"query":"picker"']) assert.ok(box.textContent!.includes(said), said);
      assert.ok(!box.textContent!.includes("undone") && ![...box.querySelectorAll("button")].some(b => b.textContent === "Write an answer"));
      calls.length = 0;
      await click([...box.querySelectorAll("button")].find(b => b.textContent === "Approve"), "Approve");
      assert.deepEqual(calls.filter(c => c.op === "task-answer").map(c => [c.id, c.ask, c.answer]), [[380, ask.id, "Approve"]]);
    } finally { onAnswer = () => Response.json({ error:"Not here." }, { status:404 }); }
  });
  await unmount?.(); unmount = undefined;
  // The owner's Queue.
  tasks = [task(380, { message:words("waiting", "Waiting for Kabir", nothing, "This goes on when Kabir has approved or denied a call by Builder.") })];
  await mount(<Page/>);
  assert.equal(queueTab().textContent, "Queue");
  await click(queueTab(), "Queue item");
  assert.deepEqual([cards(group()), cards(document.querySelector('[aria-labelledby="task-col-waiting"]'))], [[], [380]]);
  assert.ok(card(380).textContent!.includes("Waiting for Kabir"));
  assert.ok(![...card(380).parentElement!.querySelectorAll("button")].some(b => ["Approve", "Deny"].includes(b.textContent!)));
});

await test("a teammate with nothing to do has no number and one small line", async () => {
  await asMember(async () => {
    tasks = waiting().map(t => (t.id === 376 ? { ...t, message:forOwner } : t));
    await mount(<Page/>);
    assert.equal(queueTab().textContent, "Queue");
    await click(queueTab(), "Queue item");
    assert.match(group()!.textContent!, /^\s*Needs you\s*Nothing needs you\.$/);
  });
});

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
