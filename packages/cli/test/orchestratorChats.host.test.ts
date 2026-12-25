// Task 865: every teammate has a chat of their own with the Orchestrator. The real host with an owner and two teammates
// on stand-in accounts (chatsHost.ts).
import { afterEach, expect, test } from "bun:test";
import { chatOf, cleanup, host, KABIR, next, owner, RIYA, three, type Host, type Script } from "./chatsHost";

afterEach(cleanup);

/** The order in a prompt, after any earlier history that a new session starts with. */
const orderIn = (prompt: string) => [...prompt.matchAll(/ORDER (\w+) FROM ([\w-]+)/g)].at(-1);
/** An Orchestrator assigns what its chat orders. A worker does the job once `gate` lets it. */
const team = (gate: () => Promise<void> = async () => {}): Script => async (agent, t, call) => {
  const order = orderIn(t.prompt);
  if (agent.startsWith("orchestrator")) {
    if (order) await call("factory_send", { to: order[2], kind: "assign", title: "Do the job " + order[1], text: "Do the job " + order[1] + ".", request: "order-" + order[1] });
    return;
  }
  await gate();
  for (const task of await call("factory_tasks", { mine: true }))
    if (task.assignee === agent && !["done", "cancelled"].includes(task.status) && !task.tags.includes("conversation"))
      await call("factory_task_update", { task: task.id, status: "done", result: "RESULT " + task.title });
};
const you = (rows: Record<string, any>[]) => rows.filter((r) => r.you).map((r) => [r.name, r.label]);
/** Every job, with who ordered it and the chats that heard its result. */
const heard = (h: Host) => h.queue.list({ scope: "all" }).filter((t) => t.title.startsWith("Do the job")).sort((a, b) => a.title.localeCompare(b.title))
  .map((t) => [t.title.slice("Do the job ".length), t.status, t.requester.id, h.factory.orchestrators()
    .filter((o) => h.wakes(h.roles.sessions.get(o.id)!).some((w) => w.task === t.id && w.reason.includes("result"))).map((o) => o.id)]);
test("a project without teammates has one Orchestrator, one list and the same instructions as before", async () => {
  const h = await host(team());
  const rows = await h.rows(h.O);
  expect(rows.map((r) => r.name).filter((n) => n.startsWith("orchestrator"))).toEqual(["orchestrator"]);
  expect(you(rows)).toEqual([["orchestrator", "Orchestrator"]]);
  expect(rows.some((r) => "shared" in r)).toBe(false);
  for (const id of ["orchestrator", "backend-lead"]) expect(h.factory.instructions(id)).not.toMatch(/teammate has a chat|each teammate have a chat|More than one Orchestrator/);
  expect((await h.say(h.O, chatOf(h), "ORDER a FROM backend-lead")).status).toBe(202);
  await h.idle();
  expect(heard(h)).toEqual([["a", "done", "orchestrator", ["orchestrator"]]]);
  expect(h.errors).toEqual([]);
});

test("joining makes the chat, each person lands in their own, all have the same names, and only the owner sees the owner's", async () => {
  const h = await host(team());
  const before = h.ledger.events(chatOf(h)).length, { kabir, riya } = await three(h);
  const all = [["orchestrator", "Orchestrator"], ["orchestrator-kabir-singh", "Orchestrator · Kabir Singh"], ["orchestrator-riya", "Orchestrator · Riya"]];
  for (const [token, own] of [[h.O, 0], [kabir, 1], [riya, 2]] as const) {
    const rows = await h.rows(token);
    expect(you(rows)).toEqual([all[own]!]);
    expect(rows.filter((r) => r.name.startsWith("orchestrator")).map((r) => [r.name, r.label]).sort()).toEqual(token === h.O ? all : all.slice(1));
    // Nobody is shown an address.
    expect(JSON.stringify(rows)).not.toContain("corp.example.com");
  }
  expect(h.ledger.events(chatOf(h)).length).toBe(before);
  // The same Orchestrator in everything but the chat.
  const { reportsTo: _, ...lead } = h.factory.definition.agents.get("orchestrator")! as any, clone = h.factory.definition.agents.get("orchestrator-riya")! as any;
  // Approvals and the agents' instructions are the owner's, so those tools are only in the owner's chat. So is the merge of
  // what teammates bring, in a team like this one that has no setup agent.
  const has = (id: string) => h.roles.forSession(h.roles.sessions.get(id)!)!.tools.map((t) => t.spec.name).filter((n) => !/^(pending_approvals|resolve_approval|factory_prompt|factory_revise|factory_brought|factory_merge)$/.test(n)).sort();
  expect(has("orchestrator-riya")).toEqual(has("orchestrator"));
  expect([clone.role, clone.model, clone.purpose, [...clone.skills], clone.reportsTo]).toEqual([lead.role, lead.model, lead.purpose, [...lead.skills], "orchestrator"]);
  expect(h.factory.instructions("orchestrator-riya")).toContain("the chat of Riya, a teammate");
  expect(h.factory.instructions("orchestrator")).toContain("Orchestrator · Riya (orchestrator-riya)");
  // Signing in again, on another device, is the same chat.
  await h.join(RIYA);
  expect(h.factory.orchestrators()).toHaveLength(3);
});

test("three people order at the same moment: each result comes back only to the chat that ordered it, on that person's account", async () => {
  const h = await host(team());
  const { kabir, riya } = await three(h);
  const sent = await Promise.all([h.say(h.O, chatOf(h), "ORDER a FROM backend-lead"), h.say(kabir, chatOf(h, KABIR), "ORDER b FROM frontend-lead"),
    h.say(riya, chatOf(h, RIYA), "ORDER c FROM backend-lead")]);
  expect(sent.map((r) => r.status)).toEqual([202, 202, 202]);
  await h.until("three results", () => heard(h).every((r) => (r[3] as string[]).length) && heard(h).length === 3);
  await h.idle();
  expect(heard(h)).toEqual([["a", "done", "orchestrator", ["orchestrator"]], ["b", "done", "orchestrator-kabir-singh", ["orchestrator-kabir-singh"]],
    ["c", "done", "orchestrator-riya", ["orchestrator-riya"]]]);
  expect(h.errors).toEqual([]);
  // The turns, wakes and jobs of each chat ran for its person, on that person's account.
  const account = new Map<string, Set<string>>();
  for (const r of h.runs) (account.get(r.author) ?? account.set(r.author, new Set()).get(r.author)!).add(r.account);
  expect([...account.keys()].sort()).toEqual([KABIR, "owner", RIYA].sort());
  expect([...account.values()].every((names) => names.size === 1)).toBe(true);
  expect(new Set([...account.values()].flatMap((names) => [...names])).size).toBe(3);
  expect([...account.get("owner")!]).toEqual(["owner-codex"]);
  for (const [id, who] of [["orchestrator", "owner"], ["orchestrator-kabir-singh", KABIR], ["orchestrator-riya", RIYA]] as const)
    expect([id, [...new Set(h.runs.filter((r) => r.agent === id).map((r) => r.author))]]).toEqual([id, [who]]);
  // The card names who asked.
  const cards = (await h.http(h.O, "GET", h.base + "/tasks?scope=all")).json.tasks as any[];
  expect(cards.filter((c) => c.title.startsWith("Do the job")).map((c) => c.requester.id).sort()).toEqual(["orchestrator", "orchestrator-kabir-singh", "orchestrator-riya"]);
});

for (const killed of [true, false])
  test("the results still come back to the right chats after the host " + (killed ? "is killed" : "stops normally") + " in the middle", async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => { open = r; });
    const h = await host(team(() => gate));
    const { kabir, riya } = await three(h);
    await Promise.all([h.say(h.O, chatOf(h), "ORDER a FROM backend-lead"), h.say(kabir, chatOf(h, KABIR), "ORDER b FROM frontend-lead"),
      h.say(riya, chatOf(h, RIYA), "ORDER c FROM backend-lead")]);
    await h.until("two workers at work", () => ["backend-lead", "frontend-lead"].every((a) => h.runs.some((r) => r.agent === a)));
    const chats = h.factory.orchestrators(), sessions = chats.map((c) => h.roles.sessions.get(c.id));
    const r = await next(h, team(), killed);
    open();
    expect(r.factory.orchestrators()).toEqual(chats);
    expect(chats.map((c) => r.roles.sessions.get(c.id))).toEqual(sessions);
    for (let i = 0; i < 4; i++) { r.roles.tick(Date.now() + i * 60_000); await r.idle(); }
    const jobs = heard(r);
    expect(jobs).toEqual([["a", "done", "orchestrator", ["orchestrator"]], ["b", "done", "orchestrator-kabir-singh", ["orchestrator-kabir-singh"]],
      ["c", "done", "orchestrator-riya", ["orchestrator-riya"]]]);
    // Whatever the chats heard, no chat heard about another's job.
    const by = new Map(r.queue.list({ scope: "all" }).map((t) => [t.id, t.requester.id]));
    for (const c of chats) expect([...new Set(r.wakes(r.roles.sessions.get(c.id)!).map((w) => by.get(w.task)))].filter((id) => id !== c.id)).toEqual([]);
  }, 20_000);

test("a blocked job and a job that stands still wake only the chat that ordered them", async () => {
  const h = await host(async (agent, t, call) => {
    const order = orderIn(t.prompt);
    if (agent.startsWith("orchestrator")) return order ? void await call("factory_send", { to: order[2], kind: "assign", title: "Do the job " + order[1], text: "Job.", request: order[1]! }) : undefined;
    const [task] = (await call("factory_tasks", { mine: true })).filter((x: any) => x.assignee === agent && x.status === "queued");
    // backend-lead says that it is blocked. frontend-lead ends its turn without a word.
    if (task && agent === "backend-lead") await call("factory_task_update", { task: task.id, status: "blocked", note: "Which colour?" });
  });
  const { kabir, riya } = await three(h);
  await h.say(kabir, chatOf(h, KABIR), "ORDER b FROM backend-lead");
  await h.say(riya, chatOf(h, RIYA), "ORDER c FROM frontend-lead");
  await h.idle();
  for (let i = 1; i < 4; i++) { h.roles.tick(Date.now() + i * 3600_000); await h.idle(); }
  const reasons = (person?: string) => [...new Set(h.wakes(chatOf(h, person)).map((w) => h.queue.get(w.task).title + ": " + w.reason))];
  expect(reasons()).toEqual([]);
  expect(reasons(KABIR).length).toBeGreaterThan(0);
  expect(reasons(KABIR).every((r) => r.startsWith("Do the job b: "))).toBe(true);
  expect(reasons(RIYA).length).toBeGreaterThan(0);
  expect(reasons(RIYA).every((r) => r.startsWith("Do the job c: "))).toBe(true);
});

test("the owner's card for a teammate's job is the owner's, and the news about it goes to the teammate's Orchestrator", async () => {
  let asked = "";
  const h: Host = await host(async (agent, t, call) => {
    if (agent === "orchestrator-riya" && orderIn(t.prompt)) await call("factory_send", { to: "backend-lead", kind: "assign", title: "Publish the project", text: "Publish.", request: "p" });
    if (agent === "backend-lead" && !asked) {
      const [task] = await call("factory_tasks", { mine: true });
      // A problem that an agent found, also when it did so on a teammate's job.
      h.factory.notify(agent, h.factory.report(agent, { key: "slow-tests", title: "Make the tests fast", text: "They take an hour." }).change!);
      asked = (await call("factory_ask_owner", { task: task.id, action: "Publish the project on example.test", changes: "Everybody can read it.", canUndo: true, request: "ask" })).ask.id;
    }
  });
  const { riya } = await three(h);
  await h.say(riya, chatOf(h, RIYA), "ORDER p FROM backend-lead");
  await h.idle();
  expect(asked).not.toBe("");
  // The question is the owner's to answer, on their page only.
  const task = h.queue.list({ scope: "all" }).find((t) => t.title === "Publish the project")!;
  expect(task).toMatchObject({ needsOwner: true, requester: { id: "orchestrator-riya" } });
  expect(JSON.stringify((await h.http(riya, "GET", h.base + "/tasks")).json)).not.toContain(asked);
  expect(h.wakes(chatOf(h)).filter((w) => w.task === task.id)).toEqual([]);
  expect(h.wakes(chatOf(h, RIYA)).filter((w) => w.task === task.id).map((w) => w.reason)).toContain("owner_ask");
  // What it asks is on the owner's card, and nobody else's agent is given it.
  expect(h.runs.filter((r) => r.agent !== "backend-lead" && r.prompt.includes("example.test"))).toEqual([]);
  // "Approve" in a teammate's chat approves nothing, and that Orchestrator has no tool for it.
  await h.say(riya, chatOf(h, RIYA), "approve " + asked);
  await h.idle();
  expect(h.queue.asks(task.id).map((a) => a.state)).toEqual(["open"]);
  expect(h.runs.filter((r) => r.agent === "orchestrator-riya").some((r) => r.tools.some((n) => /resolve_approval|pending_approvals/.test(n)))).toBe(false);
  // The problem that an agent found on that job went the same way.
  const found = h.queue.list({ scope: "all" }).find((t) => t.title === "Make the tests fast")!;
  expect(found.assignee).toBe("orchestrator-riya");
  expect(h.wakes(chatOf(h)).some((w) => w.task === found.id)).toBe(false);
  expect(h.wakes(chatOf(h, RIYA)).some((w) => w.task === found.id)).toBe(true);
});

test("a call that needs approval on a teammate's job is the owner's to decide: the teammate's Orchestrator hears once that it waits, the owner's chat only has the card", async () => {
  const h = await host(async (agent, t, call) => {
    if (agent === "orchestrator-riya" && orderIn(t.prompt)) await call("factory_send", { to: "backend-lead", kind: "assign", title: "Do the job p", text: "Publish.", request: "p" });
    if (agent === "backend-lead") {
      const [task] = await call("factory_tasks", { mine: true });
      if (task?.status === "queued") { await call("publish", {}); await call("factory_task_update", { task: task.id, status: "done", result: "Published." }); }
    }
  });
  const { riya } = await three(h);
  await h.say(riya, chatOf(h, RIYA), "ORDER p FROM backend-lead");
  await h.until("the approval", () => h.queue.approvals.open().length);
  const [approval] = h.queue.approvals.open();
  h.roles.tick(Date.now() + 121_000); h.roles.tick(Date.now() + 600_000);
  await h.until("the teammate's Orchestrator to hear", () => h.wakes(chatOf(h, RIYA)).length);
  expect(h.wakes(chatOf(h, RIYA)).map((w) => [w.task, w.reason])).toEqual([[approval!.task, "approval_waiting"]]);
  // It learns that a call waits, and not what the call would do.
  const told = h.ledger.events(chatOf(h, RIYA)).map((e) => (e.payload as any)?.approval).find((a) => a);
  expect(told).toMatchObject({ tool: "publish", worker: "backend-lead", action: "Not shown here: this is for the person it was put to." });
  expect(h.wakes(chatOf(h))).toEqual([]);
  expect(h.ledger.events(chatOf(h)).filter((e) => e.kind === "ext.approval.relayed")).toHaveLength(1);
  expect(h.runs.filter((r) => r.agent === "orchestrator")).toEqual([]);
  const answer = (token: string) => h.http(token, "POST", h.base + "/tasks/" + approval!.task + "/asks/" + approval!.id + "/answer", { answer: "Approve" });
  expect((await answer(riya)).status).toBe(403);
  expect(h.published).toEqual([]);
  expect((await answer(h.O)).status).toBe(200);
  await h.until("the result", () => heard(h)[0]?.[1] === "done");
  await h.idle();
  expect(h.published).toEqual(["backend-lead"]);
  // The result still goes to the chat that ordered the job.
  expect(heard(h)).toEqual([["p", "done", "orchestrator-riya", ["orchestrator-riya"]]]);
  expect(h.errors).toEqual([]);
});

test("the owner reads and writes in a teammate's chat, and the reply runs on the owner's account", async () => {
  const h = await host(team());
  await three(h);
  expect((await h.say(h.O, chatOf(h, RIYA), "Hello from the owner")).status).toBe(202);
  await h.idle();
  expect(h.runs.map((r) => [r.agent, r.author, r.account])).toEqual([["orchestrator-riya", "owner", "owner-codex"]]);
  expect((await h.http(h.O, "GET", "/session/" + chatOf(h, RIYA))).json.role).toBe("owner");
});

test("removing a teammate: one note to the owner's Orchestrator, the job stays, the chat can only be read, and only by the owner", async () => {
  let open = () => {};
  const gate = new Promise<void>((r) => { open = r; });
  const h = await host(team(() => gate));
  const { kabir, riya } = await three(h);
  await h.say(riya, chatOf(h, RIYA), "ORDER c FROM backend-lead");
  await h.say(riya, chatOf(h, RIYA), "ORDER d FROM frontend-lead");
  await h.until("both at work", () => ["backend-lead", "frontend-lead"].every((a) => h.runs.some((r) => r.agent === a)));
  const chat = chatOf(h, RIYA), history = h.ledger.events(chat).filter((e) => e.kind === "message.user").length;
  expect((await h.http(h.O, "DELETE", h.base + "/members/" + RIYA)).status).toBe(200);
  open();
  await h.idle();
  for (let i = 0; i < 3; i++) { h.roles.tick(Date.now() + i * 60_000); await h.idle(); }
  // One note, on the owner's account, about both jobs.
  const notes = h.queue.list({ scope: "all" }).filter((t) => t.title.startsWith("Riya left"));
  expect(notes.map((t) => [t.title, t.assignee])).toEqual([["Riya left: 2 open tasks are yours now", "orchestrator"]]);
  expect(h.runs.filter((r) => r.agent === "orchestrator" && r.prompt.includes('"task":' + notes[0]!.id)).map((r) => r.account)).toEqual(["owner-codex"]);
  for (const name of ["c", "d"]) expect(heard(h).find((j) => j[0] === name)![2]).toBe("orchestrator");
  // Read by the owner, by nobody else, and written by nobody.
  const row = (await h.rows(h.O)).find((r) => r.name === "orchestrator-riya")!;
  expect(row).toMatchObject({ label: "Orchestrator · Riya", agentId: chat, ended: true });
  expect((await h.rows(kabir)).some((r) => r.name === "orchestrator-riya")).toBe(false);
  expect((await h.http(h.O, "GET", "/session/" + chat)).status).toBe(200);
  expect([403, 404]).toContain((await h.http(kabir, "GET", "/session/" + chat)).status);
  expect(await h.say(h.O, chat, "Anyone here?")).toMatchObject({ status: 409, json: { code: "chat_ended" } });
  expect(h.ledger.events(chat).filter((e) => e.kind === "message.user").length).toBe(history);
  // All of it also after a restart, without a second note. Whoever comes back gets a new chat.
  const r = await next(h, team());
  await r.idle();
  expect(r.queue.list({ scope: "all" }).filter((t) => t.title.startsWith("Riya left"))).toHaveLength(1);
  expect((await r.rows(r.O)).find((x) => x.name === "orchestrator-riya")).toMatchObject({ agentId: chat, ended: true });
  const again = await r.join(RIYA);
  expect(you(await r.rows(again))).toEqual([["orchestrator-riya-2", "Orchestrator · Riya"]]);
});

test("someone removed while no host ran loses their chat at the next start, and a member from before gets one", async () => {
  const h = await host(team());
  await three(h);
  // As a host from before this change left it: members in the team record, and no chats for them.
  (h.factory as any).db.run("DELETE FROM person_orchestrators WHERE person=?", [KABIR]);
  (h.team as any).db.run("UPDATE team_members SET status='removed' WHERE principal=?", ["user:" + RIYA]);
  const r = await next(h, team(), true);
  expect(r.factory.orchestrators().map((o) => o.person)).toEqual([null, KABIR]);
  expect(r.factory.endedOrchestrators().map((o) => o.person)).toEqual([RIYA]);
});
