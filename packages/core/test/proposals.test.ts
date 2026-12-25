// Proposals on the message board: what they need, who has a say, when one passes and what becomes of it.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { BOARD_LABEL, boardInput, FactoryRuntime, loadFactory, type Principal, type ToolCtx } from "../src";
import { BETTER_RULE, PROPOSAL_RULE } from "../src/factory/definition";

const TEAM = join(import.meta.dir, "fixtures/lead-team");
const owner = { kind: "user" as const, id: "owner" };
const HOUR = 3_600_000, DAY = 24 * HOUR, START = Date.parse("2026-12-01T08:00:00Z");
const closing: (() => void)[] = [];
beforeEach(() => { setSystemTime(START); });
afterEach(() => { for (const close of closing.splice(0)) close(); setSystemTime(); });

const idea = { title: "Split roles.ts by topic", problem: "Two jobs changed the same file.", evidence: "Tasks #1 and #2 each needed two rebases.",
  change: "Split it.", gain: "No rebases.", measure: "Count rebases per job for a week.", touches: [] as string[] };

/** A team in which `workers` engineers are active, and a clock. */
function team(workers = 3) {
  const r = new FactoryRuntime(loadFactory(TEAM), ":memory:");
  const turn: Record<string, string> = {};
  r.turnInitiatorOf = (agent) => ({ kind: "user", id: turn[agent] ?? "owner" });
  r.teammateOf = (agent) => turn[agent];
  closing.push(() => r.close());
  const names = Array.from({ length: workers }, (_, i) => "engineer-" + (i + 1));
  for (const id of names) r.spawn("orchestrator", id, "Engineer " + id.slice(-1), "Do the work.", r.spawnRoles()[0]);
  const work = (agent: string, title = "A job") => {
    const { task } = r.queue.create({ kind: "user", id: "owner" }, { text: title, title, assignee: agent, source: "agent" });
    r.queue.update({ kind: "agent", id: agent }, task.id, { status: "done", result: "Done." });
    return task.id;
  };
  for (const id of names) work(id);
  let now = START;
  const inUse: ReturnType<typeof r.tendProposals> = [];
  const pass = (ms: number, step = HOUR) => {
    for (const end = now + ms; now < end;) { now += step; setSystemTime(now); inUse.push(...r.tendProposals(now, owner)); }
  };
  const as = (id: string) => {
    const { tools, board } = r.bind(id, id + "-session");
    const run = async (name: string, args: object) =>
      JSON.parse(await tools.find((t) => t.spec.name === name)!.run(args, { sessionId: id + "-session" } as ToolCtx));
    return { run, write: (args: object) => run("factory_board_write", args), read: (args = {}) => run("factory_board", args), news: board };
  };
  const about = (id: number) => r.board.thread(id).post.proposal!;
  const tasks = () => r.queue.list({ tag: "proposal", scope: "all" });
  const critic = (id: number) => about(id).critic!.agent;
  return { r, as, turn, names, work, pass, about, tasks, critic, inUse };
}

test("a proposal says what it needs to, keeps its words, and one agent has one open at a time", async () => {
  const t = team(), one = t.as("engineer-1");
  for (const part of ["problem", "evidence", "change", "gain", "measure"])
    await expect(one.write({ action: "propose", ...idea, [part]: undefined })).rejects.toThrow("invalid " + part);
  await expect(one.write({ action: "propose", ...idea, evidence: "It happens all the time." })).rejects.toThrow("evidence must name the task");
  await expect(one.write({ action: "propose", ...idea, evidence: "See task 4711." })).rejects.toThrow("evidence must name the task");
  await expect(one.write({ action: "propose", ...idea, touches: undefined })).rejects.toThrow("touches lists what only the owner decides");
  const made = await one.write({ action: "propose", ...idea });
  const { post } = await t.as("engineer-2").read({ post: made.id });
  expect(post).toMatchObject({ title: idea.title, topic: "proposals", proposal: { state: "open", support: 1, needed: 2, active: 3, against: 0, unanswered: 0 } });
  for (const words of [idea.problem, idea.evidence, idea.change, idea.gain, idea.measure]) expect(post.text).toContain(words);
  await expect(one.write({ action: "propose", ...idea, title: "Another" })).rejects.toThrow("You already have an open proposal, " + made.id);
  await expect(one.write({ action: "edit", id: made.id, text: "Something else" })).rejects.toThrow("keeps its words");
  await expect(one.write({ action: "support", id: made.id, text: "Mine" })).rejects.toThrow("already counts");
  await t.as("engineer-2").write({ action: "post", title: "Just a talk", text: "Hello" });
  const only = await t.as("engineer-3").read({ proposals: true });
  expect(only.posts.map((p: { id: number }) => p.id)).toEqual([made.id]);
  expect((await t.as("engineer-3").read()).posts[0].proposal).toBeUndefined();
  // Its author can take it back while it is open.
  await one.write({ action: "delete", id: made.id });
  expect((await one.read({ proposals: true })).posts).toEqual([]);
  await one.write({ action: "propose", ...idea, title: "Another" });
});

test("a proposal passes with half of the active agents, once somebody has argued against it, and becomes exactly one task", async () => {
  const t = team(5);
  const { id } = await t.as("engineer-1").write({ action: "propose", ...idea });
  const critic = t.critic(id), rest = t.names.filter((n) => n !== critic && n !== "engineer-1");
  expect(critic).not.toBe("engineer-1");
  // One vote per agent, however often it says so.
  for (let i = 0; i < 4; i++) await t.as(rest[0]!).write({ action: "support", id, text: "It happened to me in #1 too." });
  expect(t.about(id)).toMatchObject({ support: 2, needed: 3, active: 5 });
  await t.as(rest[1]!).write({ action: "support", id, text: "I lost an hour to it." });
  t.pass(3 * HOUR);
  // Enough support, but nobody has argued against it yet.
  expect(t.about(id)).toMatchObject({ state: "open", support: 3, critic: { agent: critic, answered: false } });
  const objection = await t.as(critic).write({ action: "oppose", id, text: "Task #1 needed one rebase, not two." });
  t.pass(3 * HOUR);
  expect(t.about(id)).toMatchObject({ state: "open", against: 1, unanswered: 1, critic: { answered: true } });
  expect(t.tasks()).toEqual([]);
  // Whoever objected can't answer itself, and neither can somebody without a stake in it.
  await t.as(critic).write({ action: "comment", parent: objection.id, text: "I'm sure." });
  await t.as(rest[2]!).write({ action: "comment", parent: objection.id, text: "Interesting." });
  t.pass(HOUR);
  expect(t.about(id).unanswered).toBe(1);
  await t.as("engineer-1").write({ action: "comment", parent: objection.id, text: "Right, one. #2 needed two." });
  t.pass(2 * DAY);
  const [task, ...more] = t.tasks();
  expect(more).toEqual([]);
  expect(task).toMatchObject({ assignee: "orchestrator", title: "Decide: " + idea.title, tags: ["proposal", "self-started"], status: "queued" });
  expect(t.r.queue.initiatorOf(task!.id)?.initiator).toEqual(owner);
  const { request } = t.r.queue.detail(task!.id);
  expect(request.text).toContain("post " + id);
  expect(request.text).toContain("not the owner's approval");
  expect(request.author).toEqual({ kind: "system", id: "loxomi" });
  expect((await t.as("orchestrator").read({ post: id })).post).toMatchObject({ task: task!.id, proposal: { state: "passed", support: 3, active: 5 } });
  expect(t.r.inbox("orchestrator").events.filter((e) => e.task === task!.id)).toHaveLength(1);
  // It is a request now: no more votes, and it can't be taken away.
  await expect(t.as(rest[2]!).write({ action: "oppose", id, text: "Late" })).rejects.toThrow("no longer open");
  await expect(t.as("engineer-1").write({ action: "delete", id })).rejects.toThrow("has passed, so it stays");
});

test("too little support, an objection without an answer or nobody to check it: declined after a week, with the reason", async () => {
  const t = team(5);
  const weak = (await t.as("engineer-1").write({ action: "propose", ...idea })).id;
  const open = (await t.as("engineer-2").write({ action: "propose", ...idea, title: "Shorter tests" })).id;
  const unchecked = (await t.as("engineer-3").write({ action: "propose", ...idea, title: "Fewer notes" })).id;
  await t.as(t.critic(weak)).write({ action: "support", id: weak, text: "I looked at #1 and #2 and found nothing wrong." });
  for (const n of t.names) if (n !== "engineer-2" && n !== t.critic(open)) await t.as(n).write({ action: "support", id: open, text: "Yes." });
  await t.as(t.critic(open)).write({ action: "oppose", id: open, text: "It skips a check." });
  const asked = new Set<string>();
  for (let hour = 0; hour < 24 * 7 + 1; hour++) { t.pass(HOUR); if (t.about(unchecked).state === "open") asked.add(t.critic(unchecked)); if (hour % 24 === 0) for (const n of t.names) t.work(n); }
  expect(t.about(weak)).toMatchObject({ state: "declined", reason: "Not enough support after 7 days: 2 of 5 agents, and it needed 3." });
  expect(t.about(open)).toMatchObject({ state: "declined", reason: "After 7 days it still had an objection without an answer." });
  expect(t.about(unchecked).state).toBe("declined");
  // Whoever stayed silent for two days was replaced.
  expect(asked.size).toBeGreaterThan(1);
  expect(t.tasks()).toEqual([]);
});

test("only agents that were active in the last week have a say", async () => {
  const t = team(4);
  t.pass(6 * DAY, 12 * HOUR);
  t.work("engineer-1"); t.work("engineer-2");
  const { id } = await t.as("engineer-1").write({ action: "propose", ...idea });
  expect(t.about(id)).toMatchObject({ active: 4, needed: 2 });
  t.pass(2 * DAY, 12 * HOUR);
  // The others did their last job more than a week ago.
  expect(t.about(id)).toMatchObject({ active: 2, needed: 1, support: 1 });
  await t.as("engineer-3").write({ action: "support", id, text: "Yes." });
  expect(t.about(id).support).toBe(1);
  // A scheduled check counts as activity, too.
  t.r.checkedSince = () => ["engineer-3", "somebody-who-left"];
  expect(t.about(id)).toMatchObject({ active: 3, support: 2 });
});

test("the coordinator's task says what became of it: being built, in use and measured, or declined with a reason on the thread", async () => {
  const t = team(3), lead = t.as("orchestrator");
  const passed = async (author: string, title: string, touches: string[] = []) => {
    const { id } = await t.as(author).write({ action: "propose", ...idea, title, touches });
    for (const n of t.names) if (n !== author) await t.as(n).write({ action: "support", id, text: "I checked #1, it is right." });
    t.pass(HOUR);
    return { id, task: t.r.board.thread(id).post.task! };
  };
  const a = await passed("engineer-1", "Split the file");
  expect(t.about(a.id).state).toBe("passed");
  const job = await lead.run("factory_task_create", { title: "Split roles.ts by topic", text: "Do it.", assignee: "engineer-2", parent: a.task, request: "split" });
  expect(t.about(a.id).state).toBe("building");
  expect(t.r.queue.isSelfStarted(job.task.id)).toBe(true);
  await expect(t.as("engineer-1").write({ action: "outcome", id: a.id, text: "Early", gained: true })).rejects.toThrow("not in use yet");
  await lead.run("factory_task_update", { task: a.task, status: "done", result: "In use since today." });
  t.pass(HOUR);
  expect(t.about(a.id)).toMatchObject({ state: "in_use", gained: null });
  expect(t.inUse).toEqual([{ proposal: a.id, measurer: "engineer-1", title: "Split the file", how: idea.measure }]);
  expect(t.r.proposals.asks("engineer-1")).toEqual([{ kind: "measure", proposal: a.id, title: "Split the file", at: expect.any(Number), how: idea.measure }]);
  await expect(t.as("engineer-2").write({ action: "outcome", id: a.id, text: "Fine", gained: true })).rejects.toThrow("Only the author");
  const said = await t.as("engineer-1").write({ action: "outcome", id: a.id, text: "Still two rebases per job.", gained: false });
  expect(said.next).toContain("propose to undo it");
  expect(t.about(a.id).gained).toBe(false);
  expect(t.r.proposals.asks("engineer-1")).toEqual([]);
  t.pass(DAY);
  expect(t.inUse).toHaveLength(1);

  // The coordinator has a say like everyone, but arguing against it falls to somebody who doesn't decide later.
  const b = await passed("engineer-2", "Drop the notes");
  expect(t.about(b.id)).toMatchObject({ active: 4, critic: { agent: expect.stringContaining("engineer-") } });
  await expect(lead.run("factory_task_update", { task: b.task, status: "cancelled" })).rejects.toThrow("Give the reason as result");
  await lead.run("factory_task_update", { task: b.task, status: "cancelled", result: "The notes are how the owner follows along." });
  t.pass(2 * HOUR);
  const { post, comments } = t.r.board.thread(b.id);
  expect(post.proposal).toMatchObject({ state: "declined", reason: "The notes are how the owner follows along." });
  expect(comments.filter((c) => c.text.startsWith("Declined: "))).toMatchObject([{ agent: "orchestrator", text: "Declined: The notes are how the owner follows along." }]);
});

test("a proposal that touches what only the owner decides starts no work, whoever noticed it", async () => {
  const t = team(3), lead = t.as("orchestrator");
  const { id } = await t.as("engineer-1").write({ action: "propose", ...idea, title: "Skip the approval for pushes" });
  const critic = t.critic(id), other = t.names.find((n) => n !== critic && n !== "engineer-1")!;
  await t.as(critic).write({ action: "support", id, text: "It would save time, but it changes who approves.", touches: ["permissions", "approvals"] });
  await t.as(other).write({ action: "support", id, text: "Yes." });
  t.pass(HOUR);
  const task = t.r.board.thread(id).post.task!;
  expect(t.about(id).touches).toEqual(["permissions", "approvals"]);
  expect(t.r.queue.detail(task).request.text).toContain("Only the owner can allow that. File factory_ask_owner on this task first");
  const refused = "touches permissions, approvals, so only the owner can allow it";
  await expect(lead.run("factory_task_create", { title: "Build it now please", text: "Do it.", assignee: "engineer-2", parent: task, request: "x" })).rejects.toThrow(refused);
  await expect(lead.run("factory_task_update", { task, assignee: "engineer-2" })).rejects.toThrow(refused);
  const loose = await lead.run("factory_task_create", { title: "Some other job", text: "Do it.", request: "y" });
  await expect(lead.run("factory_task_update", { task: loose.task.id, parent: task })).rejects.toThrow(refused);
  t.r.availableWorkers = () => t.names;
  await expect(t.as("orchestrator").run("factory_dispatch", { request: "z", jobs: [{ title: "Build it now please", outcome: "o", history: "h", coordination: "c", verify: "v", candidates: ["engineer-2"], parent: task }] }))
    .rejects.toThrow(refused);
  expect(t.about(id).state).toBe("passed");
  expect(t.r.queue.get(task).children).toEqual([]);
  // Only the owner's own yes to a step opens it. A choice, their own words and a no don't.
  const ask = async (request: string, step: object) => (await lead.run("factory_ask_owner", { task, request, ...step })).ask.id as string;
  const step = { action: "Let agents push without asking you", changes: "Pushes to dev start at once.", canUndo: true };
  const create = (request: string) => lead.run("factory_task_create", { title: "Build it now please", text: "Do it.", assignee: "engineer-2", parent: task, request });
  const answer = (id: string, words: object) => t.r.queue.answerAsk(owner, task, id, { ...words, via: "queue" });
  for (const [i, [what, words]] of ([[{ question: "Which pushes?", answers: ["All", "Only dev"] }, { answer: "All" }], [step, { text: "Yes, sounds good" }], [step, { answer: "Deny" }]] as const).entries()) {
    const id = await ask("ask-" + i, what);
    expect(t.r.queue.get(task).needsOwner).toBe(true);
    await expect(create("a" + i)).rejects.toThrow(refused);
    answer(id, words);
    await expect(create("b" + i)).rejects.toThrow(refused);
  }
  answer(await ask("ask-yes", step), { answer: "Approve" });
  const { task: work } = await create("c");
  expect(t.r.queue.get(task).children).toEqual([work.id]);
  t.pass(HOUR);
  expect(t.about(id).state).toBe("building");
});

test("a teammate's turn can talk about proposals but not propose, judge or measure", async () => {
  const t = team(3);
  const { id } = await t.as("engineer-1").write({ action: "propose", ...idea });
  t.turn["engineer-2"] = "kabir";
  const two = t.as("engineer-2");
  for (const call of [{ action: "propose", ...idea }, { action: "support", id, text: "Yes." }, { action: "oppose", id, text: "No." }, { action: "outcome", id, text: "Good", gained: true }])
    await expect(two.write(call)).rejects.toThrow("This turn works for a teammate");
  await two.write({ action: "comment", parent: id, text: "How long did it take?" });
  expect(t.about(id).support).toBe(1);
});

test("agents hear of a proposal once, in a turn they have anyway, and whoever is asked to argue against it hears that", async () => {
  const t = team(4);
  const { id } = await t.as("engineer-1").write({ action: "propose", ...idea });
  const before = t.names.map((n) => t.r.inbox(n).events.length);
  const lobby = await t.as("engineer-1").write({ action: "comment", parent: id, text: "@engineer-2 please support this" });
  expect(lobby).toMatchObject({ notWoken: [{ agent: "engineer-2" }] });
  t.r.dreams = (agent) => agent === "engineer-2";
  expect((await t.as("engineer-2").write({ action: "post", title: "Hello", text: "@engineer-3 look" })).notify).toBeUndefined();
  delete t.r.dreams;
  expect((await t.as("engineer-2").write({ action: "post", title: "Hello again", text: "Without a name" })).notWoken).toBeUndefined();
  const critic = t.critic(id), other = t.names.find((n) => n !== critic && n !== "engineer-1")!;
  expect(t.as(critic).news()!.items.filter((i) => i.ask)).toMatchObject([{ id, ask: "argue" }]);
  expect(t.as(other).news()!.items.filter((i) => i.ask)).toMatchObject([{ id, ask: "judge" }]);
  const text = boardInput(t.as(critic).news()!);
  expect(text).toStartWith(BOARD_LABEL);
  expect(text).toContain("you are the one asked to argue against it");
  t.as(critic).news()!.read();
  expect(t.as(critic).news()).toBeUndefined();
  // Support and objections wake nobody, also when they name somebody.
  await t.as(other).write({ action: "support", id, text: "@engineer-1 @engineer-2 @engineer-3 @engineer-4 yes" });
  expect(t.names.map((n) => t.r.inbox(n).events.length)).toEqual(before);
  // The next one to be asked hears of it, although it has read the proposal long ago.
  for (const n of t.names) t.as(n).news()?.read();
  t.pass(2 * DAY + HOUR);
  const next = t.critic(id);
  expect(next).not.toBe(critic);
  expect(t.as(next).news()!.items).toMatchObject([{ id, ask: "argue" }]);
  const undo = t.as(next).news()!.read();
  expect(t.as(next).news()).toBeUndefined();
  undo();
  expect(t.as(next).news()!.items).toHaveLength(1);
});

test("every agent has the goal in its instructions, and only the coordinator the rule for proposals that passed", () => {
  const { r, names } = team(1);
  for (const id of ["orchestrator", ...names]) expect(r.instructions(id)).toContain(BETTER_RULE);
  expect(r.instructions("orchestrator")).toContain(PROPOSAL_RULE);
  expect(r.instructions(names[0]!)).not.toContain(PROPOSAL_RULE);
});
