// Task 874: the agents know the people in the project and what each has open, everyone reads the Queue, and a question
// goes to the person whose job it is. The real host with an owner and two teammates on stand-in accounts (chatsHost.ts).
import { afterEach, expect, test } from "bun:test";
import { ANSWER_LABEL, CHOICE_LABEL, TEAMMATE_ANSWER_LABEL, TEAM_LABEL } from "@secondaxis/core";
import { chatOf, cleanup, host, KABIR, next, RIYA, three, type Host, type Script } from "./chatsHost";

afterEach(cleanup);

const QUESTION = { question: "Which colour should the sign-in button have?", answers: ["Blue", "Green"] };
const STEP = { action: "Publish the project on example.test", changes: "Everybody can read it", canUndo: false };
const OWNERS = { question: "Which account pays for the new server?", answers: ["Team", "Mine"], forOwner: true };
const answerIn = (prompt: string) => prompt.split("\n").filter((l) => [ANSWER_LABEL, CHOICE_LABEL, TEAMMATE_ANSWER_LABEL].some((label) => l.startsWith(label))).at(-1);
const orderIn = (prompt: string) => [...prompt.matchAll(/ORDER (\w+) TO ([\w-]+): ([^\n"\\]+)/g)].at(-1);

/** An Orchestrator assigns what its chat orders. A worker asks what the job's text says, and ends the job when it has the answer. */
const asking: Script = async (agent, t, call) => {
  if (agent.startsWith("orchestrator")) {
    const order = orderIn(t.prompt);
    if (order && !t.wake) await call("factory_send", { to: order[2], kind: "assign", title: order[3]!.slice(0, 60), text: order[1] + ": " + order[3], request: "order-" + order[3] });
    return;
  }
  const said = answerIn(t.prompt);
  for (const task of await call("factory_tasks", { mine: true })) {
    if (task.assignee !== agent || task.tags.includes("conversation") || ["done", "cancelled"].includes(task.status)) continue;
    const { request } = await call("factory_task", { task: task.id });
    const ask = request.text.startsWith("ask:") ? QUESTION : request.text.startsWith("step:") ? STEP : request.text.startsWith("owner:") ? OWNERS : undefined;
    if (said?.includes('"task":' + task.id)) await call("factory_task_update", { task: task.id, status: "done", result: "Done with " + JSON.parse(said.slice(said.indexOf("{")))[said.startsWith(TEAMMATE_ANSWER_LABEL) ? "teammateAnswer" : "ownerAnswer"].answer });
    else if (task.status !== "blocked" && ask) {
      await call("factory_ask_owner", { task: task.id, ...ask, request: "ask-" + task.id });
      await call("factory_task_update", { task: task.id, status: "blocked", note: "Waits for the answer." });
    }
  }
};
type Row = Record<string, any>;
const asks = async (h: Host, token: string) => { const r = await h.http(token, "GET", h.base + "/tasks/asks"); expect(r.status).toBe(200); return r.json.asks as Row[]; };
const task = async (h: Host, token: string, id: number) => (await h.http(token, "GET", h.base + "/tasks/" + id)).json as Row;
const answer = (h: Host, token: string, ask: Row, body: object) => h.http(token, "POST", h.base + "/tasks/" + ask.task + "/asks/" + ask.id + "/answer", body);
/** The ask cards a chat shows to this person, open and closed. */
const cards = async (h: Host, token: string, session: string) => (await h.chat(token, session)).map((f) => JSON.parse(f).event as Row | undefined).filter((e): e is Row => !!e)
  .filter((e) => e.kind.startsWith("ext.owner.ask")).map((e) => e.kind + " " + e.payload.id);
async function ask(h: Host, token: string, kind: string, title: string, person?: string) {
  expect((await h.say(token, chatOf(h, person), "ORDER " + kind + " TO backend-lead: " + title)).status).toBe(202);
  await h.until(title + " to be asked", () => h.errors.length || h.queue.list({ status: "blocked" }).some((t) => t.title === title));
  expect(h.errors).toEqual([]);
  await h.idle();
  return h.queue.list({ status: "blocked" }).find((t) => t.title === title)!.id;
}

test("a question about a teammate's job reaches that teammate only, and their answer wakes the job on their account", async () => {
  const h = await host(asking), { kabir, riya } = await three(h);
  const id = await ask(h, kabir, "ask", "Paint the sign-in button", KABIR);
  // On the Queue.
  expect(await asks(h, h.O)).toEqual([]);
  expect(await asks(h, riya)).toEqual([]);
  const [mine] = await asks(h, kabir);
  expect(mine).toMatchObject({ task: id, kind: "question", action: QUESTION.question, answers: QUESTION.answers, worker: "backend-lead", state: "open" });
  expect((await task(h, kabir, id)).task).toMatchObject({ needsOwner: false, ownerAsk: { id: mine!.id }, message: { state: "you", label: "Waiting for you", headline: "Backend Lead needs your answer" } });
  const others = "This goes on when Kabir Singh has answered a question from Backend Lead.";
  for (const token of [h.O, riya])
    expect((await task(h, token, id)).task).toMatchObject({ needsOwner: false, message: { state: "waiting", label: "Waiting for Kabir Singh", text: others } });
  const read = await task(h, riya, id);
  expect([read.task.ownerAsk, read.ownerAsks, read.activity.filter((a: Row) => a.kind === "owner_ask")]).toEqual([undefined, undefined, []]);
  expect((await task(h, h.O, id)).ownerAsks).toMatchObject([{ id: mine!.id, askedOf: "Kabir Singh" }]);
  // In the chats: Kabir's own and the worker's, and there for Kabir's eyes only.
  for (const session of [chatOf(h, KABIR), h.roles.sessions.get("backend-lead")!]) {
    expect(await cards(h, kabir, session)).toEqual(["ext.owner.ask " + mine!.id]);
    expect(h.ledger.events(session).filter((e) => e.kind === "ext.owner.ask").map((e) => e.audience)).toEqual(["user:" + KABIR]);
  }
  expect(await cards(h, h.O, h.roles.sessions.get("backend-lead")!)).toEqual([]);
  expect([await cards(h, h.O, chatOf(h)), h.wakes(chatOf(h)), h.wakes(chatOf(h, RIYA))]).toEqual([[], [], []]);
  expect(h.wakes(chatOf(h, KABIR)).map((w) => w.task)).toContain(id);
  // Nobody else answers it.
  for (const token of [h.O, riya]) expect((await answer(h, token, mine!, { answer: "Blue" })).status).toBe(403);
  expect(h.queue.get(id)).toMatchObject({ status: "blocked", needsPerson: KABIR });
  const runs = h.runs.length;
  expect((await answer(h, kabir, mine!, { answer: "Green" })).status).toBe(200);
  await h.until("the job to end", () => h.queue.get(id).status === "done");
  await h.idle();
  expect((await task(h, riya, id)).result.text).toBe("Done with chose: Green");
  const [woken] = h.runs.slice(runs).filter((r) => r.agent === "backend-lead"), line = answerIn(woken!.prompt)!;
  expect(woken).toMatchObject({ author: KABIR });
  expect(woken!.account).not.toBe("owner-codex");
  expect(line).toStartWith(TEAMMATE_ANSWER_LABEL);
  expect(line).toContain('"by":"Kabir Singh (teammate)"');
  expect(woken!.prompt).toContain('"reason":"teammate_answer"');
  expect(woken!.prompt).not.toMatch(/owner_answer|The owner's answer/);
  expect(await cards(h, kabir, chatOf(h, KABIR))).toEqual(["ext.owner.ask " + mine!.id, "ext.owner.ask.closed " + mine!.id]);
  expect((await answer(h, kabir, mine!, { answer: "Blue" })).json.code).toBe("ask_closed");
  expect(h.errors).toEqual([]);
});

test("what only the owner decides in a teammate's job reaches the owner only: a step, and a question that concerns both", async () => {
  const h = await host(asking), { kabir, riya } = await three(h);
  for (const [kind, title, reply] of [["step", "Put the project online", "Approve"], ["owner", "Get a server", "Team"]] as const) {
    const id = await ask(h, kabir, kind, title, KABIR), [mine] = await asks(h, h.O);
    expect(mine).toMatchObject({ task: id, startedBy: KABIR });
    expect(mine!.askedOf).toBeUndefined();
    for (const token of [kabir, riya]) {
      expect(await asks(h, token)).toEqual([]);
      expect((await answer(h, token, mine!, { answer: reply })).status).toBe(403);
      const read = await task(h, token, id);
      expect([read.task.ownerAsk, read.ownerAsks, read.activity.filter((a: Row) => a.kind === "owner_ask")]).toEqual([undefined, undefined, []]);
      expect(read.task.message).toMatchObject({ state: "waiting", label: "Waiting for the owner", text: "This goes on when the owner has answered." });
      // What the owner is asked is nowhere in what the host sends.
      expect(JSON.stringify([read, (await h.http(token, "GET", h.base + "/tasks")).json, await h.chat(token, chatOf(h, KABIR)), await h.chat(token, h.roles.sessions.get("backend-lead")!)])).not.toContain(kind === "step" ? STEP.changes : OWNERS.question);
    }
    expect((await task(h, h.O, id)).task).toMatchObject({ needsOwner: true, ownerAsk: { id: mine!.id }, message: { state: "you" } });
    expect((await answer(h, h.O, mine!, { answer: reply })).status).toBe(200);
    await h.until("the job to end", () => h.queue.get(id).status === "done");
    await h.idle();
    expect(answerIn(h.runs.filter((r) => r.agent === "backend-lead").at(-1)!.prompt)).toStartWith(kind === "step" ? ANSWER_LABEL : CHOICE_LABEL);
  }
  expect(h.errors).toEqual([]);
});

test("both questions, and an answer that was not delivered yet, survive a stop and a kill of the host", async () => {
  let h = await host(asking);
  const { kabir } = await three(h);
  const his = await ask(h, kabir, "ask", "Paint the sign-in button", KABIR), owners = await ask(h, kabir, "step", "Put the project online", KABIR);
  const [before] = await asks(h, kabir), [step] = await asks(h, h.O);
  h = await next(h, asking);
  await h.idle();
  expect([await asks(h, kabir), await asks(h, h.O)]).toEqual([[before!], [step!]]);
  // Recorded, and then the host is killed before it queues the job.
  h.queue.answerAsk({ kind: "user", id: KABIR }, his, before!.id, { answer: "Blue", via: "queue" });
  h.queue.answerAsk({ kind: "user", id: "owner" }, owners, step!.id, { answer: "Approve", via: "queue" });
  h = await next(h, asking, true);
  h.roles.tick(Date.now());
  await h.until("both jobs to end", () => [his, owners].every((id) => h.queue.get(id).status === "done"));
  await h.idle();
  expect([his, owners].map((id) => h.queue.detail(id).result!.text)).toEqual(["Done with chose: Blue", "Done with Approve"]);
  expect([await asks(h, kabir), await asks(h, h.O)]).toEqual([[], []]);
  expect(h.errors).toEqual([]);
});

test("the open question of a teammate who leaves is the owner's to answer", async () => {
  const h = await host(asking), { kabir } = await three(h);
  const id = await ask(h, kabir, "ask", "Paint the sign-in button", KABIR), [mine] = await asks(h, kabir);
  expect((await h.http(h.O, "DELETE", h.base + "/members/" + encodeURIComponent(KABIR))).status).toBe(200);
  h.roles.tick(Date.now());
  expect(await asks(h, h.O)).toMatchObject([{ id: mine!.id }]);
  expect(await cards(h, h.O, chatOf(h))).toEqual(["ext.owner.ask " + mine!.id]);
  expect((await task(h, h.O, id)).task).toMatchObject({ needsOwner: true, message: { state: "you" } });
  expect((await answer(h, kabir, mine!, { answer: "Blue" })).status).toBe(401);
  expect((await answer(h, h.O, mine!, { answer: "Blue" })).status).toBe(200);
});

test("the owner's own job, and every job with one person, ask the owner as before", async () => {
  const h = await host(asking);
  const alone = await ask(h, h.O, "ask", "Paint the sign-in button");
  expect(await asks(h, h.O)).toMatchObject([{ task: alone }]);
  expect(h.runs.every((r) => !r.prompt.includes(TEAM_LABEL) && !r.instructions.includes("Several people work in this project"))).toBe(true);
  const { kabir } = await three(h), id = await ask(h, h.O, "ask", "Paint the other button");
  expect((await asks(h, h.O)).map((a) => a.task)).toEqual([alone, id]);
  expect(await asks(h, kabir)).toEqual([]);
});

test("a stopped job that a teammate ordered needs them, not the owner", async () => {
  const h = await host(async () => {}), { kabir, riya } = await three(h);
  const made = await h.http(kabir, "POST", h.base + "/tasks", { request: "Tidy the start page", title: "Tidy the start page", assignee: "frontend-lead", requestKey: "k1" });
  const id = made.json.task.id as number;
  await h.idle();
  h.queue.update({ kind: "agent", id: "frontend-lead" }, id, { status: "blocked", note: "Which of the two pages do you mean?" });
  expect((await task(h, kabir, id)).task.message).toMatchObject({ state: "you", headline: "Frontend Lead needs your reply" });
  for (const token of [h.O, riya]) expect((await task(h, token, id)).task.message).toMatchObject({ state: "waiting", text: expect.stringContaining("Kabir Singh decides how it goes on.") });
  const runs = h.runs.length;
  expect((await h.http(kabir, "POST", h.base + "/tasks/" + id + "/messages", { text: "The first one", requestKey: "k2" })).status).toBe(201);
  await h.idle();
  expect(h.runs.slice(runs).map((r) => [r.agent, r.author])).toEqual([["frontend-lead", KABIR]]);
});

const LOGIN = "Rework packages/web/login.ts";
test("every Orchestrator can say what each person works on and finished today, from one read and without waking anyone", async () => {
  const read: Record<string, any> = {};
  let hold = false;
  const h = await host(async (agent, t, call) => {
    if (t.prompt.includes("WHAT GOES ON")) { read[agent] = await call("factory_directory", {}); return; }
    if (!hold || agent.startsWith("orchestrator")) return asking(agent, t, call);
    for (const task of await call("factory_tasks", { mine: true })) if (task.assignee === agent) await call("factory_task_update", { task: task.id, status: "in_progress" });
  });
  const { kabir, riya } = await three(h), q = h.queue, me = { kind: "user" as const, id: "owner" };
  const done = q.create(me, { text: "Fix the footer", title: "Fix the footer", assignee: "frontend-lead", source: "chat", deliver: false }).task.id;
  q.update({ kind: "agent", id: "frontend-lead" }, done, { status: "done", result: "Fixed" });
  hold = true;
  expect((await h.http(kabir, "POST", h.base + "/tasks", { request: LOGIN, title: LOGIN, assignee: "backend-lead", requestKey: "k1" })).status).toBe(201);
  await h.until("the job to run", () => q.list({ status: "in_progress" }).length);
  await h.idle();
  for (const [token, person, agent] of [[h.O, undefined, "orchestrator"], [kabir, KABIR, "orchestrator-kabir-singh"], [riya, RIYA, "orchestrator-riya"]] as const) {
    const runs = h.runs.length;
    await h.say(token, chatOf(h, person), "WHAT GOES ON");
    await h.until(agent, () => read[agent]);
    await h.idle();
    expect(h.runs.slice(runs).map((r) => r.agent)).toEqual([agent]); // Nobody else had a turn.
    const [first, second, third] = read[agent].people;
    expect(first).toMatchObject({ name: "Owner", role: "owner", orchestrator: "orchestrator", openJobs: 0, finishedInTheLastDay: 1, finished: [{ task: done, title: "Fix the footer", agent: "frontend-lead" }] });
    expect(second).toMatchObject({ name: "Kabir Singh", role: "teammate", here: true, orchestrator: "orchestrator-kabir-singh", openJobs: 1, open: [{ title: LOGIN, status: "in progress", agent: "backend-lead" }], finished: [] });
    expect(third).toMatchObject({ name: "Riya", role: "teammate", openJobs: 0, finishedInTheLastDay: 0 });
    // The same in short at the start of the turn, before anybody asks.
    const prompt = h.runs.at(-1)!.prompt, block = prompt.slice(prompt.lastIndexOf(TEAM_LABEL)).split("\n\n")[0]!.split("\n");
    expect(block.length).toBeLessThanOrEqual(11);
    expect(block.join("\n")).toContain("(teammate, here now, chat orchestrator-kabir-singh" + (person === KABIR ? ", this turn works for them" : "") + "): 1 in progress");
    expect(block.at(-1)).toMatch(/^#\d+ "Rework packages\/web\/login\.ts" for Kabir Singh: in progress, backend-lead$/);
    expect(JSON.stringify([read[agent], h.runs.at(-1)!.prompt, h.runs.at(-1)!.instructions])).not.toContain("corp.example.com");
  }
  expect(h.errors).toEqual([]);
});

test("two people order work on the same file at the same moment: the second worker sees the first job before it edits, and the two settle it", async () => {
  const edits: string[] = [], said: string[] = [];
  const h = await host(async (agent, t, call) => {
    if (agent.startsWith("orchestrator")) return asking(agent, t, call);
    // What a worker does by the built-in rule: it compares with the open jobs before its first edit.
    const block = t.prompt.slice(t.prompt.lastIndexOf(TEAM_LABEL)), mine = (await call("factory_tasks", { mine: true })).find((x: Row) => x.assignee === agent);
    const other = [...block.matchAll(/^#(\d+) "([^"]*login\.ts[^"]*)"/gm)].map((m) => Number(m[1])).find((n) => n !== mine?.id);
    const tell = (text: string) => call("factory_task_message", { task: other, text, request: text });
    if (!mine) { if (other !== undefined) await tell("I am done with login.ts, your turn."); return; }
    if (other !== undefined && other < mine.id) {
      if (mine.status === "blocked") return;
      said.push(agent);
      await call("factory_task_update", { task: mine.id, status: "blocked", note: "Waits for the other change of the same file.", waitingFor: [other] });
      await tell("I have to change login.ts too. You go first, and tell me when you are done.");
      return;
    }
    edits.push(agent);
    await Bun.sleep(150);
    await call("factory_task_update", { task: mine.id, status: "done", result: "Changed login.ts" });
  });
  const { kabir, riya } = await three(h);
  await Promise.all([h.say(kabir, chatOf(h, KABIR), "ORDER work TO backend-lead: Rework packages/web/login.ts"), h.say(riya, chatOf(h, RIYA), "ORDER work TO frontend-lead: Restyle packages/web/login.ts")]);
  await h.until("both jobs to end", () => edits.length === 2 && h.queue.list({ scope: "all", status: "done" }).length === 2);
  await h.idle();
  expect(said).toHaveLength(1);
  expect(edits.at(-1)).toBe(said[0]!);
  expect(new Set(edits).size).toBe(2);
  expect(h.errors).toEqual([]);
});

test("a teammate reads the whole Queue and changes only their own; no raw answer of the host has what is private to others", async () => {
  const h = await host(asking), { kabir, riya } = await three(h);
  const id = await ask(h, h.O, "step", "Put the project online"), his = await ask(h, kabir, "ask", "Paint the sign-in button", KABIR);
  const plain = (await h.http(h.O, "POST", "/session", {})).json;
  const detail = await task(h, riya, id);
  expect(detail).toMatchObject({ task: { title: "Put the project online", status: "blocked", askedBy: "the owner" }, request: { text: "step: Put the project online" } });
  for (const [method, path, body] of [["PATCH", "", { revision: detail.task.revision, status: "cancelled" }], ["PATCH", "", { revision: detail.task.revision, title: "Another title" }],
    ["PATCH", "", { revision: detail.task.revision, needsOwner: false }], ["POST", "/messages", { text: "Stop", requestKey: "m" }]] as const)
    expect([path, body, (await h.http(riya, method, h.base + "/tasks/" + id + path, body)).status]).toEqual([path, body, 403]);
  expect(h.queue.get(id)).toMatchObject({ status: "blocked", title: "Put the project online", needsOwner: true });
  expect((await h.http(riya, "GET", "/session/" + plain.sessionId)).status).toBe(403);
  // Everything this teammate can read, as the host sends it.
  const sessions = (await h.rows(riya)).map((r) => r.agentId as string), raw: string[] = [];
  for (const path of ["/agents", "/sessions", "/factories", h.base, h.base + "/members", h.base + "/subscriptions", h.base + "/settings", h.base + "/tasks", h.base + "/tasks?scope=all", h.base + "/tasks?scope=closed",
    h.base + "/tasks/asks", h.base + "/tasks/" + id, h.base + "/tasks/" + his, h.base + "/board", ...sessions.map((s) => "/session/" + s)])
    raw.push(path + " " + JSON.stringify((await h.http(riya, "GET", path)).json));
  for (const s of sessions) raw.push("chat " + s + " " + (await h.chat(riya, s)).join("\n"));
  expect(raw.filter((r) => /"title":"Put the project online"/.test(r)).length).toBeGreaterThan(2);
  for (const [what, never] of Object.entries({ "someone's address": KABIR, "the address of an account": "member1@example.test", "the owner's account": "owner-codex",
    "what the owner is asked": STEP.changes, "a question to someone else": QUESTION.question, "a plain session": plain.sessionId as string }))
    expect([what, raw.filter((r) => r.includes(never)).map((r) => r.slice(0, 60) + "…" + r.slice(Math.max(0, r.indexOf(never) - 120), r.indexOf(never) + 80))]).toEqual([what, []]);
  // How much of an account is used. A turn's own token counts are no secret, and Riya's own account is hers to see.
  expect(raw.flatMap((r) => [...r.matchAll(/"(?:usage|limits|quota|resetsAt|used)":(?!\{"inputTokens")(?:[^,}]{0,60})/g)].map((m) => r.slice(0, 50) + m[0]))).toEqual([]);
});
