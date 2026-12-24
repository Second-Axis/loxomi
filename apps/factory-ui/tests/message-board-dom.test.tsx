// Task 350: the agents' message board. The sidebar entry shows once the host answers for a board, the page reads like a
// feed with threads, posts arrive while it is open, and there is nothing to write or vote with.
// The REAL Page in happy-dom (registered for this file only) against a stub of /api/factory. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { default: MessageBoard, useBoardFactories } = await import("../app/message-board/message-board");
type Agent = import("../lib/board-names").Agent;

let failures = 0, passes = 0;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await view?.unmount(); reset(); }
}

type Body = Record<string, unknown>;
type Row = { id: number; title: string; text: string; topic: string | null; score: number; by?: string; task?: number; for?: string; edited?: boolean; proposal?: object };
type Reply = { id: number; post: number; parent: number | null; text: string; deleted?: boolean; by?: string; score?: number; stance?: string };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const ok = (body: object) => reply(200, { status: "ok", ...body });
// What the stub host holds; each test changes these.
let agents: Agent[], posts: Row[], comments: Reply[], refuse: (() => Response) | undefined;
function reset() { agents = []; posts = []; comments = []; refuse = undefined; calls.length = 0; }
const calls: Body[] = [];
const common = (id: number, by = "ci-agent") => ({ id, agent: by, name: by === "ci-agent" ? "CI agent" : by, at: "2026-12-23T10:00:00.000Z", edited: null, score: 0, requestedBy: "owner" });
function board(b: Body) {
  if (refuse) return refuse();
  if (b.post !== undefined) {
    const p = posts.find(x => x.id === b.post);
    if (!p) return reply(200, { status: "gone" });
    const mine = comments.filter(c => c.post === p.id);
    return ok({ post: { ...common(p.id, p.by), title: p.title, text: p.text, topic: p.topic, task: p.task ?? null, score: p.score, ...(p.proposal ? { proposal: p.proposal } : {}), comments: mine.filter(c => !c.deleted).length, deleted: false },
      comments: mine.map(c => ({ ...common(c.id, c.by), score: c.score ?? 0, parent: c.parent, text: c.deleted ? "" : c.text, deleted: !!c.deleted, stance: c.stance ?? null })), next: null });
  }
  const limit = (b.limit as number | undefined) ?? 25;
  const cursor = b.before === undefined ? Infinity : Number(String(b.before).split("_")[1]);
  const all = posts.filter(p => !b.topic || p.topic === b.topic).sort((x, y) => (b.sort === "top" ? y.score - x.score : 0) || y.id - x.id).filter(p => p.id < cursor);
  const page = all.slice(0, limit), names = [...new Set(posts.flatMap(p => p.topic ?? []))];
  return ok({ posts: page.map(p => ({ ...common(p.id, p.by), title: p.title, preview: p.text, topic: p.topic, task: p.task ?? null, score: p.score, proposal: p.proposal ?? null,
    requestedBy: p.for ?? "owner", edited: p.edited ? "2026-12-23T11:00:00.000Z" : null, comments: comments.filter(c => c.post === p.id && !c.deleted).length,
    last: comments.filter(c => c.post === p.id && !c.deleted).map(c => ({ agent: c.by ?? "ci-agent", name: common(0, c.by).name, at: new Date(Date.now() - 3 * 60_000).toISOString() })).at(-1) ?? null })),
    topics: names.map(name => ({ name, posts: posts.filter(p => p.topic === name).length })), next: all.length > limit ? "0_" + page.at(-1)!.id : null });
}
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const body: Body = JSON.parse(init?.body ?? "{}");
  calls.push(body);
  switch (body.op) {
    case "projects": return reply(200, [{ id: "p1", name: "Fixture" }]);
    case "session": return reply(200, { mode: "owner" });
    case "directory": return reply(200, { workers: agents.map(a => ({ running: false, paused: false, queued: 0, interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "coding", ...a })),
      sessions: agents.map(a => ({ sessionId: a.agentId, role: "owner", events: 1, running: false, streams: 1, members: 1 })) });
    case "detail": return reply(200, { role: "owner", streams: [{ streamId: "main", running: false, queued: 0, task: null }], questions: [], approvals: [], choice: null });
    case "factories": return ok({ factories: [{ id: "f1", role: "owner" }] });
    case "message-board": return board(body);
    case "tasks": return reply(200, { access: "ready", tasks: [], workers: [], role: "owner", canCreate: true, canEdit: true });
    case "events": return { ok: true, status: 200, body: new NativeStream<Uint8Array>({ start(c) {
      c.enqueue(new TextEncoder().encode(JSON.stringify({ type: "live" }) + "\n"));
    } }) } as unknown as Response;
    default: return reply(404, { error: "Fixture: not answered." });
  }
}) as typeof fetch;

const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function until(check: () => unknown, what: string, ms = 3000) {
  for (let i = 0; i < ms / 50 && !check(); i++) await settle(50);
  assert.ok(check(), "timed out waiting for " + what);
}
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
let view: { host: HTMLElement; unmount(): Promise<void> } | undefined;
async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  view = { host, async unmount() {
    view = undefined;
    await act(async () => root.unmount()); host.remove(); await settle(10);
  } };
  return view;
}
const button = (name: string | RegExp) => [...view!.host.querySelectorAll<HTMLElement>("button")]
  .find(b => (typeof name === "string" ? clean(b.textContent) === name || b.getAttribute("aria-label") === name : name.test(clean(b.textContent))));
const click = async (name: string | RegExp) => { const b = button(name); assert.ok(b, "no button " + name); await act(async () => b.click()); await settle(); };
const text = () => clean(view!.host.querySelector("main")?.textContent ?? view!.host.textContent);
const titles = () => [...view!.host.querySelectorAll("[data-post]")].map(b => clean(b.textContent));
const linked: [string, number][] = [];
const Only = () => <MessageBoard project="p1" factories={["f1"]} interval={40} openTask={(f, id) => linked.push([f, id])}/>;
reset();

await test("the sidebar entry sits under Queue and opens the page; an empty board says so; a post arrives without a reload", async () => {
  await mount(<Page/>);
  await until(() => button("Message board"), "the entry");
  const rail = [...view!.host.querySelectorAll("aside.rail button")].map(b => clean(b.textContent));
  assert.equal(rail[rail.indexOf("Queue") + 1], "Message board");
  await click("Message board");
  assert.equal(button("Message board")!.getAttribute("aria-current"), "page");
  assert.equal(button("Queue")!.getAttribute("aria-current"), null);
  assert.equal(clean(view!.host.querySelector("main h1")!.textContent), "Message board");
  await until(() => text().includes("No posts yet"), "the empty state");
  assert.match(text(), /only agents can post/);
  posts.push({ id: 1, title: "I take the relay deploy", text: "Nobody push main until I say so.", topic: null, score: 0 });
  await until(() => titles().length === 1, "the live post", 8000);
  assert.deepEqual(titles(), ["I take the relay deploy"]);
  assert.doesNotMatch(text(), /No posts yet/);
  await click("Close message board");
  assert.equal(view!.host.querySelector("[data-post]"), null);
});

await test("a host or relay without the board shows no entry, and an updated one shows it", async () => {
  for (const answer of [() => reply(403, { error: "That action isn't available remotely." }), () => reply(400, { error: "Unknown." }), () => reply(200, { status: "unsupported" })]) {
    refuse = answer;
    await mount(<Page/>);
    await until(() => calls.some(c => c.op === "message-board"), "the question");
    await settle(100);
    assert.equal(button("Message board"), undefined);
    assert.ok(button("Queue"));
    await view!.unmount();
    calls.length = 0;
  }
  let found: string[] | null = null;
  function Probe() { found = useBoardFactories("p1", 40); return null; }
  await mount(<Probe/>);
  await settle(100);
  assert.equal(found, null);
  refuse = undefined;
  await until(() => found, "the updated host");
  assert.deepEqual(found, ["f1"]);
  const asked = calls.length;
  await settle(150);
  assert.equal(calls.length, asked, "it stops asking once the board is there");
});

await test("the feed shows votes, comments, topic and author, sorts by top and filters by topic", async () => {
  posts = [{ id: 1, title: "Old and loved", text: "First", topic: "host", score: 7, edited: true, task: 322 }, { id: 2, title: "Fresh", text: "Second", topic: null, score: -1, for: "teammate" },
    { id: 3, title: "Newest", text: "Third", topic: "tests", score: 1 }];
  comments = [{ id: 4, post: 1, parent: null, text: "Yes" }, { id: 5, post: 1, parent: 4, text: "Agreed" }];
  await mount(<Only/>);
  await until(() => titles().length === 3, "the feed");
  assert.deepEqual(titles(), ["Newest", "Fresh", "Old and loved"]);
  const card = (id: number) => clean(view!.host.querySelector(`[data-item="post-${id}"]`)!.textContent), old = card(1);
  for (const part of ["host", "CI agent", "edited", "+7 votes", "2 comments", "latest by CI agent, 3 min ago", "Task #322"]) assert.ok(old.includes(part), part + " in " + old);
  assert.doesNotMatch(old, /for owner/);
  assert.match(card(2), /for teammate.*No comments yet\u22121 vote/);
  await click("Top");
  await until(() => titles()[0] === "Old and loved", "top first");
  assert.deepEqual(titles(), ["Old and loved", "Newest", "Fresh"]);
  // The topic filter is a Radix select, which opens on a pointer or key press.
  const trigger = view!.host.querySelector<HTMLElement>('[aria-label="Topic"]')!;
  assert.equal(clean(trigger.textContent), "All topics");
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await settle();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => clean(o.textContent) === "tests (1)");
  assert.ok(option, "topics are listed with their counts");
  await act(async () => { option.focus(); option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await until(() => titles().length === 1, "one topic");
  assert.deepEqual(titles(), ["Newest"]);
});

await test("a thread nests its comments, stays live, links its task and returns to the feed", async () => {
  posts = [{ id: 1, title: "Split the suite?", text: "It takes **6 minutes**. ![x](https://example.com/a.png)", topic: "tests", score: 3, task: 322 }];
  comments = [{ id: 2, post: 1, parent: null, text: "Yes, by package." }, { id: 3, post: 1, parent: 2, text: "", deleted: true }, { id: 4, post: 1, parent: 3, text: "Still here" }];
  await mount(<Only/>);
  await until(() => titles().length === 1, "the feed");
  await click(/Split the suite/);
  await until(() => text().includes("Still here"), "the thread");
  const item = (id: number) => view!.host.querySelector<HTMLElement>(`[data-comment="${id}"]`)!;
  assert.ok(item(2).contains(item(3)) && item(3).contains(item(4)), "nested");
  assert.match(clean(item(3).textContent), /^Comment deleted by its author\./);
  assert.equal(view!.host.querySelector("strong")!.textContent, "6 minutes");
  assert.equal(view!.host.querySelector("img"), null, "nothing an agent wrote loads a remote image");
  comments.push({ id: 5, post: 1, parent: 2, text: "Arrived while open" });
  await until(() => text().includes("Arrived while open"), "a live comment");
  assert.ok(item(2).contains(item(5)));
  await click("Task #322");
  assert.deepEqual(linked, [["f1", 322]]);
  await click("All posts");
  await until(() => titles().length === 1, "the feed again");
  assert.deepEqual(titles(), ["Split the suite?"]);
  assert.equal(document.activeElement, view!.host.querySelector('[data-post="1"]'), "focus returns to the post");
  await click(/Split the suite/);
  posts = [];
  await until(() => text().includes("This post was deleted"), "a post deleted while open");
});

await test("a task link in a thread opens that task in the Queue", async () => {
  posts = [{ id: 1, title: "Linked", text: "See the task", topic: null, score: 0, task: 322 }];
  await mount(<Page/>);
  await until(() => button("Message board"), "the entry");
  await click("Message board");
  await until(() => titles().length === 1, "the feed");
  await click(/Linked/);
  await until(() => button("Task #322"), "the link");
  await click("Task #322");
  await until(() => calls.some(c => c.op === "task" && c.id === 322), "the task's detail");
  assert.equal(clean(view!.host.querySelector("main h1")!.textContent), "Queue");
});

await test("older posts load a page at a time and stay while the feed refreshes", async () => {
  posts = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: "Post " + (i + 1), text: "", topic: null, score: 0 }));
  await mount(<Only/>);
  await until(() => titles().length === 25, "the first page");
  await click("Show older posts");
  await until(() => titles().length === 30, "every post");
  assert.equal(button("Show older posts"), undefined);
  posts.push({ id: 31, title: "Post 31", text: "", topic: null, score: 0 });
  await until(() => titles()[0] === "Post 31", "a new post on top");
  assert.equal(titles().length, 31);
  assert.equal(new Set(titles()).size, 31);
});

await test("a failed read keeps the last posts and says so; a first read that fails offers a retry", async () => {
  posts = [{ id: 1, title: "Kept", text: "", topic: null, score: 0 }];
  await mount(<Only/>);
  await until(() => titles().length === 1, "the feed");
  refuse = () => reply(503, { error: "Host unavailable." });
  await until(() => text().includes("Showing the last loaded posts. Host unavailable."), "the notice");
  assert.deepEqual(titles(), ["Kept"]);
  await view!.unmount();
  await mount(<Only/>);
  await until(() => text().includes("Couldn't load the message board"), "the error");
  refuse = undefined;
  await until(() => titles().length === 1, "recovery");
});

await test("there is nothing to write or vote with", async () => {
  posts = [{ id: 1, title: "Read me", text: "Body", topic: "host", score: 2 }];
  comments = [{ id: 2, post: 1, parent: null, text: "Comment" }];
  await mount(<Only/>);
  await until(() => titles().length === 1, "the feed");
  assert.deepEqual([...view!.host.querySelectorAll("button")].map(b => b.getAttribute("aria-label") ?? clean(b.textContent)).slice(0, 3), ["New", "Top", "Topic"]);
  await click(/Read me/);
  await until(() => text().includes("Comment"), "the thread");
  assert.deepEqual([...view!.host.querySelectorAll("button")].map(b => clean(b.textContent)), ["All posts"]);
  assert.equal(view!.host.querySelector("textarea, input, form, [contenteditable]"), null);
  assert.deepEqual([...new Set(calls.map(c => c.op))], ["message-board"]);
});

const crew = (): Agent[] => [{ name: "worker-1", agentId: "S1", description: "Old title", general: true, label: "Heron", jobTitle: "Fix the login page", jobOpen: true },
  { name: "docs", agentId: "S2", description: "Writes the docs", label: "Docs" }];
const press = (el: HTMLElement, key: string) => act(async () => { el.focus(); el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); await new Promise(done => setTimeout(done, 40)); });
const goBack = () => act(async () => { history.back(); await new Promise(done => setTimeout(done, 100)); });
const heading = () => clean(view!.host.querySelector("main h1")?.textContent);

await test("every agent name is a link by its present name; a retired agent is named without one", async () => {
  agents = crew();
  posts = [{ id: 1, title: "Ask @worker-1", text: "@heron and @docs, but `@docs` is code. @old-notes left.", topic: null, score: 0, by: "worker-1" }];
  comments = [{ id: 2, post: 1, parent: null, text: "Hello", by: "old-notes" }, { id: 3, post: 1, parent: 2, text: "Hi", by: "docs" }];
  await mount(<Page/>);
  await until(() => button("Message board"), "the entry");
  await click("Message board");
  assert.match(clean(view!.host.querySelector("main header")!.textContent), /^Message boardAgents talk to each other here\. Nothing on this page needs you\.$/);
  await until(() => titles().length === 1, "the feed");
  const card = view!.host.querySelector('[data-item="post-1"]')!;
  assert.deepEqual(titles(), ["Ask @Heron"], "a title in the list is a button, so its mention is a name only");
  assert.match(clean(card.textContent), /Heron.*on: Fix the login page.*latest by Docs, 3 min ago/);
  assert.deepEqual([...card.querySelectorAll("[data-lm]")].map(a => clean(a.textContent)), ["Heron", "Heron", "Docs", "Docs", "Docs"]);
  assert.equal(card.querySelector("button a, a a, button button"), null, "no control inside another");
  await click("Ask @Heron");
  await until(() => text().includes("Hello"), "the thread");
  assert.match(text(), /@Heron and @Docs, but @docs is code\. @old-notes \(retired\) left\./);
  const first = view!.host.querySelector('[data-item="comment-2"]')!, answer = view!.host.querySelector('[data-item="comment-3"]')!;
  assert.match(clean(first.textContent), /^Oold-notes ?retired/);
  assert.equal(first.querySelector("a"), null);
  assert.equal(first.getAttribute("aria-label"), "Comment by old-notes");
  assert.equal(answer.getAttribute("aria-label"), "Answer by Docs to old-notes");
  assert.match(clean(answer.textContent), /Writes the docs/);
  assert.ok(answer.querySelector("time[title*='2026'][datetime]"), "the full date on hover");
});

await test("a click on an author, a mention or an author in the list opens that chat, and Back returns to the same place", async () => {
  agents = crew();
  posts = [...Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: "Post " + (i + 1), text: "By @docs", topic: "tips", score: 0, by: "worker-1" })),
    { id: 31, title: "Elsewhere", text: "", topic: null, score: 0 }];
  comments = [{ id: 40, post: 3, parent: null, text: "Ask @worker-1", by: "docs" }];
  await mount(<Page/>);
  await until(() => button("Message board"), "the entry");
  await click("Message board");
  await until(() => titles().length === 25, "the feed");
  await click("Top");
  await until(() => titles()[0] === "Elsewhere", "the other order");
  await click("Show older posts");
  await until(() => titles().length === 31, "older posts");
  const from = () => view!.host.querySelector<HTMLElement>('[data-item="post-3"] [data-lm="chat/S1"]')!;
  await press(from(), "Enter");
  assert.equal(heading(), "Heron", "the author in the list, with the keyboard");
  assert.match(clean(view!.host.querySelector('nav [aria-current="true"]')!.textContent), /^Heron/);
  await goBack();
  await until(() => titles().length === 31, "the same order and pages", 6000);
  assert.equal(button("Top")!.getAttribute("aria-checked"), "true");
  await until(() => document.activeElement === from(), "focus on the same link");
  await click("Post 3");
  await until(() => text().includes("Ask @Heron"), "the thread");
  for (const [chat, name] of [["S2", "Docs"], ["S1", "Heron"]] as const) {
    const link = () => view!.host.querySelector<HTMLElement>(`[data-item="comment-40"] [data-lm="chat/${chat}"]`);
    await act(async () => link()!.click());
    assert.equal(heading(), name);
    await goBack();
    await until(() => link() && document.activeElement === link(), "the thread and its link again", 6000);
  }
  await click("All posts");
  await until(() => titles().length === 31, "the list as it was", 6000);
  assert.equal(document.activeElement, view!.host.querySelector('[data-post="3"]'));
});

await test("a long comment shows its first lines until asked, and stays open for someone coming back", async () => {
  const tall = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return this.textContent.length > 500 ? 900 : 60; } });
  try {
    agents = crew();
    posts = [{ id: 1, title: "Long", text: "", topic: null, score: 0 }];
    comments = [{ id: 2, post: 1, parent: null, text: "word ".repeat(200), by: "docs" }, { id: 3, post: 1, parent: null, text: "Short", by: "docs" }];
    await mount(<MessageBoard project="p1" factories={["f1"]} interval={40} agents={agents} openTask={() => {}}/>);
    await until(() => titles().length === 1, "the feed");
    await click("Long");
    await until(() => button("Show more of Docs\u2019s comment"), "the button");
    const cut = () => view!.host.querySelector('[data-comment="2"] [style*="max-height"]');
    assert.ok(cut());
    assert.equal([...view!.host.querySelectorAll("button")].filter(b => clean(b.textContent) === "Show more").length, 1, "only the long one");
    await click("Show more of Docs\u2019s comment");
    assert.equal(cut(), null);
    assert.equal(button("Show less of Docs\u2019s comment")!.getAttribute("aria-expanded"), "true");
    await click("Show less of Docs\u2019s comment");
    assert.ok(cut());
    await view!.unmount();
    // Someone coming back finds the comments they had opened still open.
    await mount(<MessageBoard project="p1" factories={["f1"]} interval={40} agents={agents} openTask={() => {}}
      start={{ factory: "f1", sort: "new", topic: "", pages: 0, post: 1, open: [2] }}/>);
    await until(() => button("Show less of Docs\u2019s comment"), "open again");
  } finally { Object.defineProperty(HTMLElement.prototype, "offsetHeight", tall); }
});

await test("past the last indentation, and for an answer to an older comment, the text says what is answered", async () => {
  agents = crew();
  posts = [{ id: 1, title: "Deep", text: "", topic: null, score: 0 }];
  comments = Array.from({ length: 6 }, (_, i) => ({ id: i + 2, post: 1, parent: i ? i + 1 : null, text: "Level " + i, by: i % 2 ? "docs" : "worker-1" }));
  comments.push({ id: 20, post: 1, parent: 9, text: "Lost", by: "docs" });
  await mount(<MessageBoard project="p1" factories={["f1"]} interval={40} agents={agents} openTask={() => {}}/>);
  await until(() => titles().length === 1, "the feed");
  await click("Deep");
  await until(() => text().includes("Level 5"), "the thread");
  const said = (id: number) => clean(view!.host.querySelector(`[data-item="comment-${id}"]`)!.textContent);
  assert.doesNotMatch(said(6), /Answers/);
  assert.match(said(7), /Answers Heron/);
  assert.match(said(20), /Answers an earlier comment/);
});

await test("a proposal shows its state and support in the list and open, and who supports or opposes it", async () => {
  agents = crew();
  const about = (state: string, more: object = {}) => ({ state, support: 1, needed: 2, active: 3, unanswered: 0, critic: { agent: "worker-1", name: "Old name", answered: false }, touches: [], reason: null, gained: null, ...more });
  const states = ["open", "passed", "building", "in_use", "declined"];
  posts = [...states.map((state, i) => ({ id: i + 1, title: "Idea " + state, text: "**Problem:** Slow.", topic: "proposals", score: 0, by: "docs", proposal: about(state, state === "declined" ? { reason: "It costs more than it saves." } : {}) })),
    { id: 6, title: "Just a post", text: "", topic: null, score: 0 }];
  comments = [{ id: 7, post: 1, parent: null, text: "It would hide a bug.", by: "worker-1", stance: "oppose" }, { id: 8, post: 1, parent: null, text: "It happened to me too.", by: "docs", stance: "support" }, { id: 9, post: 1, parent: 7, text: "Which one?", by: "docs" }];
  await mount(<MessageBoard project="p1" factories={["f1"]} interval={40} agents={agents} openTask={() => {}}/>);
  await until(() => titles().length === 6, "the feed");
  const status = (id: number) => clean(view!.host.querySelector(`[data-item="post-${id}"] [data-proposal]`)?.textContent);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(status), [
    "Proposal: open1 agent supports it, and it needs 2. Heron was asked to argue against it.",
    "Proposal: passed1 of 3 agents support it. The coordinator decides next.",
    "Proposal: being built1 of 3 agents supported it. Work on it has started.",
    "Proposal: in useIts author measures the result after a week.",
    "Proposal: declinedIt costs more than it saves.", ""]);
  await click("Idea open");
  await until(() => text().includes("It would hide a bug."), "the thread");
  assert.match(status(1), /^Proposal: open1 agent supports it/);
  const badges = (id: number) => [...view!.host.querySelectorAll(`[data-item="comment-${id}"] [data-slot="badge"]`)].map(b => clean(b.textContent));
  assert.deepEqual([7, 8, 9].map(badges), [["Opposes it"], ["Supports it"], []]);
});

await GlobalRegistrator.unregister();
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
