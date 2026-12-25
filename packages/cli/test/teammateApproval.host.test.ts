// Task 1366: a job that waits for a teammate's yes to a call to their own MCP server says so on the Queue. That person
// gets the card with the call and the buttons. Everybody else, the owner included, reads whom it waits for and nothing
// of the call. The real host with an owner and two teammates (chatsHost.ts).
import { afterEach, expect, test } from "bun:test";
import { chatOf, cleanup, host, KABIR, next, three, type Host, type Script } from "./chatsHost";

afterEach(cleanup);

type Row = Record<string, any>;
const TOOL = "mcp__linear__list_issues", SECRET = "acquisition-of-northwind", MIN = 60_000;
const orderIn = (prompt: string) => [...prompt.matchAll(/ORDER (\w+) TO ([\w-]+): ([^\n"\\]+)/g)].at(-1);

/** An Orchestrator assigns what its chat orders. The worker makes the calls that the job names, all at once, and ends the job with what it was told. */
function job(o: { said?: string[]; ends?: boolean } = {}): Script {
  return async (agent, t, call) => {
    if (agent.startsWith("orchestrator")) {
      const order = orderIn(t.prompt);
      if (order && !t.wake) await call("factory_send", { to: order[2], kind: "assign", title: order[3]!.slice(0, 60), text: order[1] + ": " + order[3], request: "order-" + order[3] });
      return;
    }
    for (const task of await call("factory_tasks", { mine: true })) {
      if (task.assignee !== agent || task.tags.includes("conversation") || ["done", "cancelled"].includes(task.status)) continue;
      const { request } = await call("factory_task", { task: task.id });
      await call("factory_task_update", { task: task.id, status: "in_progress" });
      const tools = request.text.startsWith("both:") ? ["publish", TOOL] : [TOOL];
      const got = await Promise.all(tools.map((tool) => t.call({ id: crypto.randomUUID(), tool, input: { query: SECRET } })));
      o.said?.push(...got);
      if (t.signal.aborted || o.ends === false) return;
      await call("factory_task_update", { task: task.id, status: "done", result: "Ended." });
    }
  };
}
/** Kabir's own server. It keeps what it was asked, and by whose right. */
const server = () => { const ran: unknown[] = []; return { ran, own: (person: string, input: unknown) => { ran.push([person, input]); return "KAB-7 Ship the picker"; } }; };
const read = async (h: Host, token: string, id: number) => (await h.http(token, "GET", h.base + "/tasks/" + id)).json as Row;
const press = (h: Host, token: string, id: number, ask: string, answer: string) => h.http(token, "POST", h.base + "/tasks/" + id + "/asks/" + ask + "/answer", { answer });
/** Everything the Queue sends this person about the job. */
const queueOf = async (h: Host, token: string, id: number) => JSON.stringify([await read(h, token, id), (await h.http(token, "GET", h.base + "/tasks")).json, (await h.http(token, "GET", h.base + "/tasks/asks")).json]);
const asksIn = (r: Row) => r.activity.filter((a: Row) => a.kind === "owner_ask");
async function order(h: Host, token: string, title = "Read the issues", kind = "own") {
  expect((await h.say(token, chatOf(h, KABIR), "ORDER " + kind + " TO backend-lead: " + title)).status).toBe(202);
  await h.until("the call to wait", () => h.errors.length || h.server.liveApprovals({ kind: "user", id: KABIR }).length);
  expect(h.errors).toEqual([]);
  return h.queue.list({}).find((t) => t.title === title)!.id;
}
const waits = { state: "waiting", label: "Waiting for Kabir Singh", headline: "You don't need to do anything", text: "This goes on when Kabir Singh has approved or denied a call by Backend Lead." };

for (const answer of ["Approve", "Deny"] as const)
  test("the teammate's card has the call and the buttons, everybody else's says whom it waits for, and " + answer + " on the card settles it", async () => {
    const said: string[] = [], linear = server();
    const h = await host(job({ said }), undefined, undefined, linear.own), { kabir, riya } = await three(h);
    const id = await order(h, kabir);

    const mine = await read(h, kabir, id), ask = mine.task.ownerAsk;
    expect(mine.task).toMatchObject({ status: "in_progress", needsOwner: false, message: { state: "you", label: "Waiting for you", headline: "Backend Lead needs your approval" },
      ownerAsk: { task: id, kind: "step", state: "open", worker: "backend-lead", answers: ["Approve", "Deny"], canUndo: false, approval: { tool: TOOL } } });
    expect(ask.action).toBe(TOOL + '\n{"query":"' + SECRET + '"}');
    // The same request as in the worker's chat, not a second one.
    expect(h.server.liveApprovals({ kind: "user", id: KABIR }).map((a) => a.id)).toEqual([ask.id]);
    expect(asksIn(mine)).toMatchObject([{ ask: ask.id, state: "open", asked: "you" }]);

    for (const [token, asked] of [[h.O, "Kabir Singh"], [riya, undefined]] as const) {
      const theirs = await read(h, token, id);
      expect(theirs.task).toMatchObject({ status: "in_progress", needsOwner: false, message: waits });
      expect([theirs.task.ownerAsk, theirs.ownerAsks]).toEqual([undefined, undefined]);
      expect(asksIn(theirs).map((a: Row) => a.asked)).toEqual(asked ? [asked] : []);
      expect(await queueOf(h, token, id)).not.toContain(SECRET);
      // Neither of them can decide it, on the card or in the chat.
      for (const label of ["Approve", "Deny"]) expect((await press(h, token, id, ask.id, label)).status).toBe(403);
      expect((await h.http(token, "POST", "/approvals/" + ask.id + "/resolve", { resolution: "approved" })).status).toBe(403);
    }
    expect((await press(h, kabir, id, ask.id, "Sure")).status).toBe(400);
    expect([linear.ran, said]).toEqual([[], []]);

    expect(await press(h, kabir, id, ask.id, answer)).toMatchObject({ status: 200, json: { ask: { id: ask.id, state: "answered" } } });
    await h.until("the job to end", () => h.queue.get(id).status === "done");
    await h.idle();
    expect(linear.ran).toEqual(answer === "Approve" ? [[KABIR, { query: SECRET }]] : []);
    expect(said[0]).toMatch(answer === "Approve" ? /^KAB-7/ : /^denied by user:/);
    for (const token of [kabir, h.O, riya]) {
      const after = await read(h, token, id);
      expect([after.task.ownerAsk, after.task.message.state]).toEqual([undefined, "done"]);
    }
    for (const token of [h.O, riya]) expect(await queueOf(h, token, id)).not.toContain(SECRET);
    expect((await press(h, kabir, id, ask.id, answer === "Approve" ? "Deny" : "Approve")).json.code).toBe("ask_closed");
    expect(h.errors).toEqual([]);
  });

test("an answer in the chat clears the card too", async () => {
  const linear = server(), h = await host(job({ ends: false }), undefined, undefined, linear.own), { kabir } = await three(h);
  const id = await order(h, kabir), { ownerAsk } = (await read(h, kabir, id)).task;
  expect((await h.http(kabir, "POST", "/approvals/" + ownerAsk.id + "/resolve", { resolution: "approved" })).status).toBe(200);
  await h.idle();
  expect(linear.ran).toHaveLength(1);
  for (const token of [kabir, h.O]) {
    const { task } = await read(h, token, id);
    expect([task.ownerAsk, task.message.label]).toEqual([undefined, "Working"]);
  }
});

test("the owner's approval and the teammate's in one job: each person has their own, and neither answers the other's", async () => {
  const linear = server(), h = await host(job(), undefined, undefined, linear.own), { kabir, riya } = await three(h);
  const id = await order(h, kabir, "Publish and read", "both");
  await h.until("both calls to wait", () => h.queue.approvals.open(id).length === 2);
  const his = (await read(h, kabir, id)).task, owners = (await read(h, h.O, id)).task;
  expect(his).toMatchObject({ ownerAsk: { approval: { tool: TOOL } }, message: { state: "you" } });
  expect(owners).toMatchObject({ needsOwner: true, ownerAsk: { approval: { tool: "publish" }, startedBy: KABIR }, message: { state: "you" } });
  expect((await read(h, riya, id)).task.message.label).toBe("Waiting for the owner");
  expect((await press(h, kabir, id, owners.ownerAsk.id, "Approve")).status).toBe(403);
  expect((await press(h, h.O, id, his.ownerAsk.id, "Approve")).status).toBe(403);
  expect((await press(h, h.O, id, owners.ownerAsk.id, "Approve")).status).toBe(200);
  // Now only Kabir's is left.
  await h.until("the owner's call to run", () => h.published.length === 1);
  for (const token of [h.O, riya]) expect((await read(h, token, id)).task).toMatchObject({ needsOwner: false, message: waits });
  expect((await press(h, kabir, id, his.ownerAsk.id, "Approve")).status).toBe(200);
  await h.until("the job to end", () => h.queue.get(id).status === "done");
  expect(linear.ran).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test("agents read whom the job waits for, and nothing of the call; nobody is woken for it, however long it takes", async () => {
  const h = await host(job(), undefined, undefined, server().own), { kabir } = await three(h);
  const id = await order(h, kabir), before = h.runs.length, start = Date.now();
  // In the host's own steps. A jump would count as sleep. After ten minutes a call that only runs gets a note, "Running ... for 10 min".
  for (let at = start; at < start + 20 * MIN; at += MIN / 2) h.roles.tick(at);
  await Bun.sleep(50);
  expect(h.runs.slice(before)).toEqual([]);
  expect(h.queue.approvals.open(id)).toHaveLength(1);
  // What factory_task and factory_directory are made of.
  expect(h.queue.get(id)).toMatchObject({ status: "in_progress", needsOwner: false, needsPerson: KABIR });
  expect(JSON.stringify(h.queue.detail(id))).not.toContain(SECRET);
  expect(h.queue.detail(id).activity.filter((a) => a.kind === "note")).toEqual([]);
  expect(h.queue.teamJobs(0).find((j) => j.task === id)).toMatchObject({ waitsFor: KABIR });
});

test("the card ends with its call: a stopped turn, a closed job, a job that went to another agent", async () => {
  for (const end of ["stop", "close", "move"] as const) {
    const said: string[] = [], linear = server(), h = await host(job({ said, ends: false }), undefined, undefined, linear.own), { kabir } = await three(h);
    const id = await order(h, kabir), { ownerAsk } = (await read(h, kabir, id)).task;
    if (end === "stop") expect((await h.http(h.O, "POST", "/session/" + h.roles.sessions.get("backend-lead")! + "/stop")).status).toBeLessThan(300);
    else expect((await h.http(h.O, "PATCH", h.base + "/tasks/" + id, { revision: h.queue.get(id).revision, ...(end === "close" ? { status: "cancelled" } : { assignee: "frontend-lead" }) })).status).toBe(200);
    h.roles.tick(Date.now());
    await h.until("the request to close after " + end, () => h.server.approvalRecord(ownerAsk.id)?.resolution === "denied");
    expect(h.queue.approvals.get(ownerAsk.id)!.state).toBe("closed");
    expect((await press(h, kabir, id, ownerAsk.id, "Approve")).json.code).toBe("ask_closed");
    // Another agent that took the job over asks for itself.
    if (end !== "move") expect((await read(h, kabir, id)).task.ownerAsk).toBeUndefined();
    expect(linear.ran).toEqual([]);
    h.stop();
  }
});

test("a teammate who leaves takes their approval with them: it never becomes the owner's, and the call doesn't run", async () => {
  const said: string[] = [], linear = server(), h = await host(job({ said, ends: false }), undefined, undefined, linear.own), { kabir, riya } = await three(h);
  const id = await order(h, kabir), { ownerAsk } = (await read(h, kabir, id)).task;
  expect((await h.http(h.O, "DELETE", h.base + "/members/" + encodeURIComponent(KABIR))).status).toBe(200);
  h.roles.tick(Date.now());
  await h.until("the call to end", () => said.length);
  expect(said[0]).toStartWith("error: nobody answered");
  for (const token of [h.O, riya]) {
    const { task } = await read(h, token, id);
    expect([task.ownerAsk, task.needsOwner, task.message.label.includes("Kabir")]).toEqual([undefined, false, false]);
    expect((await press(h, token, id, ownerAsk.id, "Approve")).status).toBe(403);
  }
  expect(linear.ran).toEqual([]);
});

test("after a restart or a kill of the host the old request is closed, and the job asks once more with one card", async () => {
  for (const killed of [false, true]) {
    const linear = server();
    let h = await host(job(), undefined, undefined, linear.own);
    const { kabir } = await three(h), id = await order(h, kabir), old = (await read(h, kabir, id)).task.ownerAsk.id;
    h = await next(h, job(), killed, linear.own);
    h.roles.tick(Date.now());
    await h.until("the job to ask again", () => h.queue.approvals.open(id).some((a) => a.id !== old));
    expect(h.queue.approvals.open(id)).toHaveLength(1);
    expect([h.queue.approvals.get(old)!.state, h.server.approvalRecord(old)!.resolution]).toEqual(["closed", "denied"]);
    expect((await press(h, kabir, id, old, "Approve")).json.code).toBe("ask_closed");
    expect(linear.ran).toEqual([]);
    expect((await press(h, kabir, id, (await read(h, kabir, id)).task.ownerAsk.id, "Approve")).status).toBe(200);
    await h.until("the job to end", () => h.queue.get(id).status === "done");
    expect(linear.ran).toHaveLength(1);
    h.stop();
  }
});
