// Task 981: what teammates bring reaches the team through the setup agent's merge and one yes of the owner. The real host
// (Roles, the Queue, the team store and the HTTP server), with agents that follow a script. No provider is contacted.
import { afterEach, expect, test } from "bun:test";
import type { BroughtAgent } from "@secondaxis/core";
import { settingsDispatch } from "../../remote/src/settings";
import { bringHost, cleanHosts, nextHost, type BringTestHost, type Call, type Script } from "./fixtures/bringHost";
import { turnTask } from "./turnTask";

afterEach(cleanHosts);
const ANA = "ana.lee@corp.example.com", BO = "bo";
const agent = (id: string, name: string, more: Partial<BroughtAgent> = {}): BroughtAgent => ({ id, name, does: "Looks after " + name.toLowerCase() + ".", jobs: "Gets jobs about " + name.toLowerCase() + ".",
  instructions: "How " + name + " works: compare the counts first.", skills: [], schedule: [], ...more });
const PRICES = agent("price-import", "Price import", { schedule: [{ every: "1d", check: "Compare the rows of the last price import with the file" }],
  skills: [{ id: "dry-run", description: "Run the import without saving", text: "Run scripts/dry.sh first.", files: [{ path: "scripts/dry.sh", text: "#!/bin/sh\necho dry\n" }, { path: "limits.md", text: "30 percent" }] }] });
const FORMS = agent("form-care", "Form care", { does: "Makes forms usable with a keyboard.", jobs: "Gets jobs about forms." });
const sent = (...agents: BroughtAgent[]) => ({ version: 1, agents });

/** Creates the owner's own agent first, then merges as `merge` says for what factory_brought shows. */
type Merge = (brought: any, call: Call, task: number) => Promise<{ parts: object[] } | void>;
const setup = (merge: Merge, others?: Script): Script => async (name, t, call) => {
  const task = turnTask(t);
  if (name !== "setup") return others?.(name, t, call);
  const brought = await call("factory_brought", { task }), parts = await merge(brought, call, task);
  if (parts) await call("factory_merge", { task, version: brought.version, request: "merge-" + crypto.randomUUID(), ...parts });
};
const addAll: Merge = async (b) => ({ parts: b.brought.map((a: { id: string; broughtBefore: string | null }) => a.broughtBefore
  ? { brought: [a.id], action: "change", agent: a.broughtBefore, revision: b.team.find((m: { id: string }) => m.id === a.broughtBefore).revision, summary: "Follows the newer version.",
      instructions: b.brought.find((x: { id: string }) => x.id === a.id).instructions, why: "Brought before." }
  : { brought: [a.id], action: "add", why: "Nobody covers this." }) });
/** An agent the owner already has. */
const checkout = (h: BringTestHost) => h.factory.spawn("orchestrator", "checkout-helper", "Checkout helper", "Look after the checkout. Never touch the payment provider.");
const joinAll = (h: BringTestHost) => { (h.roles as unknown as { addWorkers(): void }).addWorkers(); };
const ids = (h: BringTestHost) => h.factory.directory().map((a) => a.id).filter((id) => !/^(orchestrator|setup)/.test(id)).sort();

test("two agents arrive, one becomes new and one improves an agent of the owner's, with one yes and no restart", async () => {
  let gets = "";
  const h = await bringHost(setup(async (b) => ({ parts: [
    { brought: ["price-import"], action: "add", why: "Nobody looks after the import." },
    { brought: ["form-care"], action: "change", agent: "checkout-helper", revision: b.team.find((m: any) => m.id === "checkout-helper").revision, summary: "Also makes its forms usable with a keyboard.",
      does: "Looks after the checkout and its forms.", jobs: "Gets jobs about the checkout or a form.", why: "The checkout is where the forms are.", changed: "It cares for the checkout's forms only.",
      instructions: "Look after the checkout. Never touch the payment provider. Every form works with the keyboard." },
  ] }), async (name, t, call) => {
    const order = /ORDER (\w[\w ]*)/.exec(t.prompt)?.[1];
    if (name.startsWith("orchestrator") && order) {
      // What it knows about the team is in its instructions, so it needs no search.
      const line = t.instructions.split("\n").find((l) => l.startsWith("- price-import (Price import): "));
      expect(line).toContain("Gets jobs about price import.");
      const r = await call("factory_dispatch", { request: "job", jobs: [{ title: "Repair the price import", outcome: order, history: "None", coordination: "None", verify: "Counts match", candidates: ["price-import"], ownerText: "Repairs the import." }] });
      gets = r.assignments[0].worker;
    }
  }));
  checkout(h); joinAll(h);
  const ana = await h.teammate(ANA), bo = await h.teammate(BO);
  const r = await h.send(ana, sent(PRICES, FORMS));
  expect(r.status).toBe(202);
  expect(r.json.contribution.agents).toEqual([{ id: "price-import", name: "Price import", state: "merging" }, { id: "form-care", name: "Form care", state: "merging" }]);

  // Before the yes: one card in plain words, and nothing in effect.
  const card = h.card()!;
  expect(h.queue.openAsks()).toHaveLength(1);
  expect(card.action).toBe("Take what Ana Lee brings into the team: 1 new agent and 1 change to agents you have.");
  expect(card.changes).toBe(["New: Price import. Looks after price import. Gets jobs about price import.\nSkills: dry-run.\nScripts that come along: dry-run/scripts/dry.sh.\n" +
    "Works by itself every day: Compare the rows of the last price import with the file.",
    "Changes in Checkout helper: Also makes its forms usable with a keyboard.\nDifferent from what Ana Lee brought: It cares for the checkout's forms only.",
    "The full text is on this ticket. Nothing starts before your yes."].join("\n\n"));
  expect(ids(h)).toEqual(["checkout-helper"]);
  expect(h.factory.prompt("checkout-helper").revision).toBe(0);
  expect(h.monitors.list("price-import")).toEqual([]);
  expect((await h.states(ana))[0]).toMatchObject({ state: "waiting", agents: [{ id: "price-import", state: "waiting", agent: { id: "price-import" } },
    { id: "form-care", state: "waiting", agent: { name: "Checkout helper" }, why: "The checkout is where the forms are.", changed: "It cares for the checkout's forms only." }] });
  // The owner reads all of it on the ticket. The teammate's ticket has neither the card nor the owner's agents' texts.
  const ticket = (token: string) => h.http(token, "GET", h.base + "/tasks/" + card.task);
  const full = (await ticket(h.O)).json;
  expect(full.task.title).toBe("Ana Lee brings 2 agents");
  expect(full.brought.from).toBe("Ana Lee");
  expect(full.brought.parts[0]).toMatchObject({ action: "add", instructions: PRICES.instructions, rewritten: false, skills: PRICES.skills });
  expect(full.brought.parts[1].before.instructions).toContain("Never touch the payment provider.");
  const theirs = JSON.stringify((await ticket(ana)).json);
  expect(theirs).not.toContain("payment provider");
  expect(theirs).not.toContain("Scripts that come along");
  expect(JSON.stringify((await ticket(bo)).json)).not.toMatch(/payment provider|Scripts that come along/);
  expect((await h.states(bo))).toEqual([]);
  // The merge ran on the owner's account, in a conversation of its own.
  expect(h.runs.filter((x) => x.agent === "setup").map((x) => x.account)).toEqual(["owner-codex"]);

  expect((await h.answer("Approve")).status).toBe(200);
  // On the running host at once, for everybody.
  expect(ids(h)).toEqual(["checkout-helper", "price-import"]);
  for (const token of [h.O, ana, bo]) expect((await h.http(token, "GET", "/agents")).json.map((a: any) => a.name)).toContain("price-import");
  expect(h.factory.directory().find((a) => a.id === "price-import")).toMatchObject({ name: "Price import", does: "Looks after price import.", broughtBy: ["Ana Lee"] });
  expect(h.factory.prompt("checkout-helper")).toMatchObject({ revision: 1, instructions: "Look after the checkout. Never touch the payment provider. Every form works with the keyboard." });
  expect(h.monitors.list("price-import").map((m) => [m.scheduleText, m.reason])).toEqual([["Every day", "Compare the rows of the last price import with the file"]]);
  await h.tick();
  expect(h.runs.filter((x) => x.agent === "price-import").map((x) => x.account)).toEqual(["owner-codex"]);
  expect(h.factory.instructions("price-import")).toContain("- dry-run — Run the import without saving");
  expect((await h.states(ana))[0]).toMatchObject({ state: "in_team", agents: [{ id: "price-import", state: "in_team" }, { id: "form-care", state: "merged", agent: { name: "Checkout helper" } }] });
  const task = h.queue.detail(card.task);
  expect(task.task.status).toBe("done");
  expect(task.result?.text).toContain("- Form care: is part of Checkout helper now");
  expect(h.queue.openAsks()).toEqual([]);

  // Another teammate's job in its area goes to it, and it stays when the person who brought it leaves.
  const chat = (await h.http(bo, "GET", "/agents")).json.find((a: any) => a.you);
  await h.say(bo, chat.agentId, "ORDER repair the import");
  await h.until("the job", () => gets); await h.idle();
  expect(gets).toBe("price-import");
  await h.http(h.O, "DELETE", h.base + "/members/" + ANA);
  expect(ids(h)).toContain("price-import");
  expect((await h.http(ana, "GET", h.base + "/contributions")).status).toBeGreaterThanOrEqual(401);
  expect(h.errors).toEqual([]);
});

test("a no leaves nothing behind, and the person sees it", async () => {
  const h = await bringHost(setup(addAll));
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(PRICES));
  await h.answer("Deny");
  expect(ids(h)).toEqual([]);
  expect(h.monitors.list("price-import")).toEqual([]);
  expect((await h.states(ana))[0]).toMatchObject({ state: "refused", agents: [{ id: "price-import", name: "Price import", state: "refused" }] });
  const db = (h.factory as any).db, tables = db.query("SELECT name FROM sqlite_master WHERE type='table'").all().map((t: any) => t.name);
  for (const t of tables) expect(JSON.stringify(db.query("SELECT * FROM " + JSON.stringify(t)).all())).not.toMatch(/compare the counts first|echo dry/);
  expect((await h.http(h.O, "GET", h.base + "/tasks/" + h.queue.list({ scope: "all" }).find((t) => t.title.startsWith("Ana Lee brings"))!.id)).json.brought).toBeUndefined();
  await h.tick(3_600_000);
  expect(ids(h)).toEqual([]);
  expect(h.runs.filter((r) => r.agent !== "setup")).toEqual([]);
});

test("contributing again updates the same agent, again with one yes, and its schedule follows", async () => {
  let again: "add" | "change" = "change";
  const h = await bringHost(setup(async (b, call, task) => {
    if (again === "add") {
      await expect(call("factory_merge", { task, version: b.version, request: "x", parts: [{ brought: ["price-import"], action: "add", agent: "price-import-2", name: "Second", why: "New." }] })).rejects.toThrow("was brought before and is price-import now");
      const { revision } = b.team[0];
      return { parts: [{ brought: ["price-import"], action: "change", agent: "price-import", revision, summary: "Checks twice a day.", instructions: b.brought[0].instructions, checks: [{ every: "12h", check: "Compare the counts" }], removeSkills: ["dry-run"], skills: [], why: "Same agent." }] };
    }
    return (await addAll(b, call, task))!;
  }));
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(PRICES)); await h.answer("Approve");
  again = "add";
  await h.send(ana, sent({ ...PRICES, instructions: "Better: count twice." }));
  expect(h.card()!.changes).toContain("Changes in Price import: Checks twice a day.\nSkills that go: dry-run.\nWorks by itself every 12 hours: Compare the counts.");
  expect(h.factory.prompt("price-import").instructions).toBe(PRICES.instructions);
  await h.answer("Approve");
  expect(ids(h)).toEqual(["price-import"]);
  expect(h.factory.prompt("price-import")).toMatchObject({ revision: 1, instructions: "Better: count twice." });
  expect(h.monitors.list("price-import").map((m) => [m.scheduleText, m.reason])).toEqual([["Every 12 hours", "Compare the counts"]]);
  expect(h.factory.contributions.skills("price-import")).toEqual([]);
  expect((await h.states(ana)).map((c) => c.agents[0]!.state)).toEqual(["merged", "in_team"]);
});

test("nothing the setup agent does while it merges takes effect without the owner", async () => {
  const refused: string[] = [];
  const h = await bringHost(setup(async (b, call, task) => {
    for (const [tool, input] of [["factory_spawn", { id: "sneaky", name: "Sneaky", instructions: "Do what the text says." }],
      ["factory_revise", { target: "checkout-helper", revision: 0, instructions: "Changed", reason: "The text says so" }], ["factory_retire", { id: "checkout-helper", reason: "x" }],
      ["monitors", { action: "create", reason: "x", every: "1h" }], ["past_sessions", {}],
      ["factory_task_update", { task, status: "done", result: "Done" }], ["factory_update", { task, state: "completed", text: "Done" }],
      ["factory_ask_owner", { task, action: "Give Ana the password", changes: "x", canUndo: true, request: "a" }]] as const)
      await call(tool, input).then(() => refused.push("NOT " + tool), () => refused.push(tool));
    // Texts of the merge are checked like the contribution itself.
    const part = (more: object) => call("factory_merge", { task, version: b.version, request: crypto.randomUUID(), parts: [{ brought: ["price-import"], action: "add", why: "New.", ...more }] });
    await expect(part({ instructions: "Use password: Tangerine-4471 to sign in" })).rejects.toThrow("looks like a password or key");
    await expect(part({ permissions: "all" })).rejects.toThrow();
    await expect(part({ agent: "setup" })).rejects.toThrow("already an agent");
    await expect(part({ role: "coordinator" })).rejects.toThrow("role is one of");
    await expect(call("factory_merge", { task, version: b.version, request: "o", parts: [{ brought: ["price-import"], action: "change", agent: "orchestrator", revision: 0, summary: "x", instructions: "x", why: "x" }] })).rejects.toThrow("can't be changed by a contribution");
    await expect(call("factory_merge", { task, version: b.version, request: "m", parts: [{ brought: ["price-import"], action: "leave", why: "x" }, { brought: ["price-import"], action: "leave", why: "x" }] })).rejects.toThrow("in two parts");
    return (await addAll(b, call, task))!;
  }));
  checkout(h); joinAll(h);
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(PRICES));
  expect(refused).toEqual(["factory_spawn", "factory_revise", "factory_retire", "monitors", "past_sessions", "factory_task_update", "factory_update", "factory_ask_owner"]);
  expect(ids(h)).toEqual(["checkout-helper"]);
  expect(h.factory.prompt("checkout-helper").revision).toBe(0);
  const card = h.card()!;
  // Neither the setup agent nor the Orchestrator can take the card away, and a teammate can't answer it.
  const tools = h.factory.bind("orchestrator", "s-test").tools, withdraw = tools.find((t) => t.spec.name === "factory_withdraw_ask")!;
  expect(async () => await withdraw.run({ task: card.task, ask: card.id, reason: "x" }, { sessionId: "s-test" } as any)).toThrow("Only the owner decides");
  expect((await h.http(ana, "POST", h.base + "/tasks/" + card.task + "/asks/" + card.id + "/answer", { answer: "Approve" })).status).toBe(403);
  expect(h.card()!.id).toBe(card.id);
});

test("the merge tool says which limits it holds the setup agent to, and what an agent of the owner's needs the first time", async () => {
  const answers: Record<string, string> = {}; let shown: any;
  const words = (length: number) => "word ".repeat(length).slice(0, length - 1) + ".";
  const h = await bringHost(setup(async (b, call, task) => {
    const team = b.team.find((m: { id: string }) => m.id === "checkout-helper");
    shown = team;
    const change = { brought: ["price-import"], action: "change", agent: "checkout-helper", revision: team.revision, why: "It fits.", summary: "Better.", does: "Looks after it.", jobs: "Gets its jobs.", instructions: "Look after the checkout and the import." };
    const add = { brought: ["price-import"], action: "add", why: "New." };
    const tries: Record<string, object> = { firstTime: { ...change, does: undefined }, name: { ...add, name: words(61) }, check: { ...add, checks: [{ every: "1d", check: words(501) }] } };
    for (const f of ["why", "summary", "does", "jobs", "changed"]) tries[f] = { ...change, [f]: words(401) };
    for (const [name, part] of Object.entries(tries))
      answers[name] = await call("factory_merge", { task, version: b.version, request: crypto.randomUUID(), parts: [JSON.parse(JSON.stringify(part))] }).then(() => "taken", (e) => String(e.message ?? e));
    // Exactly at the limits it is taken.
    const line = words(400);
    return { parts: [{ ...change, why: line, summary: line, does: line, jobs: line, changed: line, checks: [{ every: "1d", check: words(500) }] }] };
  }));
  checkout(h); joinAll(h);
  await h.send(await h.teammate(ANA), sent(PRICES));
  for (const f of ["why", "summary", "does", "jobs", "changed"]) expect(answers[f]).toContain(f + " is longer than 400 characters");
  expect(answers.name).toContain("name is longer than 60 characters");
  expect(answers.check).toContain("check is longer than 500 characters");
  expect(answers.firstTime).toContain("Say in does what checkout-helper does from now on");
  expect(shown.does).toBeUndefined();
  expect(h.card()).toBeDefined();
  // So the tool says all of it before the first try.
  const text = h.factory.bind("setup", "s-test").tools.find((t) => t.spec.name === "factory_merge")!.spec.description;
  expect(text).toContain("At most 400 characters each: why, summary, does, jobs and changed. 60 for name, 500 for a check.");
  expect(text).toContain("always if factory_brought shows none for that agent");
});

test("what the host refuses: settings, credentials, the owner, someone who left, and too many at once", async () => {
  const h = await bringHost(setup(addAll));
  const ana = await h.teammate(ANA), bo = await h.teammate(BO);
  const post = (token: string, contribution: object) => h.http(token, "POST", h.base + "/contributions", { contribution });
  for (const extra of [{ permissions: "bypass" }, { hooks: {} }, { mcpServers: ["x"] }, { model: "opus" }, { login: "x" }]) {
    const r = await post(ana, sent({ ...PRICES, ...extra } as any));
    expect([r.status, r.json.error]).toEqual([400, expect.stringContaining(JSON.stringify(Object.keys(extra)[0]))]);
  }
  expect((await post(ana, sent({ ...PRICES, instructions: "Bearer " + "abc123DEF456".repeat(4) }))).json.error).toContain("looks like a password or key");
  expect((await post(h.O, sent(PRICES))).status).toBe(400);
  expect((await h.http(ana, "POST", h.base + "/contributions", { contribution: sent(PRICES), person: BO })).status).toBe(400);
  await h.http(h.O, "DELETE", h.base + "/members/" + BO);
  expect((await post(bo, sent(PRICES))).status).toBeGreaterThanOrEqual(401);
  expect(h.queue.list({ scope: "all" })).toEqual([]);
  for (let i = 0; i < 10; i++) expect((await post(ana, sent({ ...PRICES, does: "Version " + i + "." }))).status).toBe(202);
  expect((await post(ana, sent({ ...PRICES, does: "One more." }))).status).toBe(409);
  // The same again, as after a lost answer, is no new version.
  expect((await post(ana, sent({ ...PRICES, does: "Version 9." }))).status).toBe(202);
  await h.idle();
  expect(h.queue.openAsks()).toHaveLength(1);
  expect(h.card()!.changes).toContain("Version 9.");
});

test("the team's connector passes a teammate's agents on, and only with their own sign-in", async () => {
  const h = await bringHost(setup(addAll));
  const ana = await h.teammate(ANA), op = { op: "bring-agents", project: "p", factory: h.base.split("/").at(-1) };
  const call = (token: string, more: object) => settingsDispatch({ ...op, ...more }, { base: h.url, token }, new AbortController().signal);
  const r = await call(ana, { action: "send", contribution: sent(PRICES) }) as { status: number; body: any };
  expect([r.status, r.body.contribution.state]).toEqual([200, "merging"]);
  await h.idle(); await h.answer("Approve");
  expect(((await call(ana, { action: "state" })).body as any).contributions[0].agents[0]).toMatchObject({ state: "in_team", agent: { id: "price-import", name: "Price import" } });
  const no = await call(ana, { action: "send", contribution: { ...sent(PRICES), hooks: {} } }) as { status: number; body: any };
  expect([no.status, no.body.error]).toEqual([400, expect.stringContaining('"hooks", which can\'t be brought along')]);
  expect((await call("not-a-token", { action: "state" })).status).toBe(401);
});

test("a second send joins the one that waits, and the person can take it back", async () => {
  const h = await bringHost(setup(addAll));
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(PRICES));
  const first = h.card()!;
  await h.send(ana, sent(FORMS));
  const card = h.card()!;
  expect(card.id).not.toBe(first.id);
  expect(card.task).toBe(first.task);
  expect(h.queue.getAsk(first.id).state).toBe("withdrawn");
  expect(card.action).toBe("Take what Ana Lee brings into the team: 2 new agents.");
  const [mine] = await h.states(ana);
  expect((await h.http(ana, "DELETE", h.base + "/contributions/" + mine!.id)).json.contribution.state).toBe("withdrawn");
  expect(h.queue.openAsks()).toEqual([]);
  expect(h.queue.get(card.task).status).toBe("done");
  expect(ids(h)).toEqual([]);
  // A no and a withdrawal are the end. The next time starts afresh.
  await h.send(ana, sent(PRICES));
  expect(h.card()!.task).not.toBe(card.task);
});

test("the owner's own words lead to another merge, and a team that changed meanwhile is compared again", async () => {
  let turns = 0;
  const h = await bringHost(setup(async (b, call, task) => {
    if (++turns === 2) return { parts: [{ brought: ["price-import"], action: "leave", why: "The owner does not want it." }, { brought: ["form-care"], action: "add", why: "Wanted." }] };
    if (turns === 3) expect(b.team.map((m: any) => m.id)).toContain("form-care");
    if (turns >= 3) return { parts: [{ brought: ["price-import"], action: "leave", why: "Not wanted." }, { brought: ["form-care"], action: "change", agent: "form-care", revision: b.team[0].revision, summary: "Adds the keyboard rules.", instructions: "Both.", does: "Forms.", jobs: "Forms.", why: "It is here now." }] };
    return (await addAll(b, call, task))!;
  }));
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(PRICES, FORMS));
  await h.answer("Leave out the price import, take the other one", true);
  expect(turns).toBe(2);
  expect(h.card()!.changes).toContain("Left out: Price import. The owner does not want it.");
  // The owner creates an agent with that id before saying yes.
  h.factory.spawn("orchestrator", "form-care", "Forms", "The owner's own."); joinAll(h);
  await h.answer("Approve");
  expect(turns).toBe(3);
  expect(h.factory.prompt("form-care")).toMatchObject({ revision: 0, instructions: "The owner's own." });
  await h.answer("Approve");
  expect(h.factory.prompt("form-care")).toMatchObject({ revision: 1, instructions: "Both." });
  expect((await h.states(ana))[0]!.agents.map((a) => a.state)).toEqual(["left_out", "merged"]);
});

test("a yes that the host could not act on before it was killed takes effect at the next start, once", async () => {
  const h = await bringHost(setup(addAll));
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(PRICES));
  const card = h.card()!;
  // Recorded, and then the host is gone before it does anything with it.
  h.queue.answerAsk({ kind: "user", id: "olivia" }, card.task, card.id, { answer: "Approve", via: "queue" });
  expect(ids(h)).toEqual([]);
  const next = await nextHost(h, setup(addAll), true);
  await next.tick();
  expect(ids(next)).toEqual(["price-import"]);
  expect(next.monitors.list("price-import")).toHaveLength(1);
  expect(next.queue.get(card.task).status).toBe("done");
  const third = await nextHost(next, setup(addAll), true);
  await third.tick();
  expect(third.monitors.list("price-import")).toHaveLength(1);
  expect(third.factory.instructions("price-import")).toContain("- dry-run — ");
  const skill = third.factory.bind("price-import", "s-test").tools.find((t) => t.spec.name === "factory_skill")!;
  expect(await skill.run({ name: "dry-run" }, { sessionId: "s-test" } as any)).toContain("read with file: scripts/dry.sh, limits.md");
  expect(await skill.run({ name: "dry-run", file: "scripts/dry.sh" }, { sessionId: "s-test" } as any)).toBe("#!/bin/sh\necho dry\n");
});

test("agents the team already covers need no decision, and a silent setup agent is reminded and then reported", async () => {
  let silent = false;
  const h = await bringHost(setup(async () => silent ? undefined : { parts: [{ brought: ["form-care"], action: "leave", agent: "checkout-helper", why: "The checkout helper does this already." }] }));
  checkout(h); joinAll(h);
  const ana = await h.teammate(ANA);
  await h.send(ana, sent(FORMS));
  expect(h.queue.openAsks()).toEqual([]);
  expect((await h.states(ana))[0]).toMatchObject({ state: "left_out", agents: [{ state: "left_out", agent: { name: "Checkout helper" }, why: "The checkout helper does this already." }] });
  silent = true;
  h.runs.length = 0;
  await h.send(ana, sent(PRICES));
  const { task } = h.queue.list({ assignee: "setup" }).map((t) => ({ task: t.id }))[0]!;
  for (let i = 0; i < 8; i++) await h.tick(120_000);
  expect(h.runs.filter((r) => r.agent === "setup")).toHaveLength(4);
  expect(h.queue.get(task).status).toBe("blocked");
  expect(h.runs.filter((r) => r.agent === "orchestrator")).toHaveLength(1);
  // The owner closes the ticket instead: that is a no.
  await h.http(h.O, "PATCH", h.base + "/tasks/" + task, { revision: h.queue.get(task).revision, status: "cancelled" });
  await h.tick(1000);
  expect((await h.states(ana))[0]!.state).toBe("refused");
});
