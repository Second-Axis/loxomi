// Whose plan is used up, in a team (task 1494): each person's work waits for their own accounts only, and nobody reads anything
// about somebody else's. The real host with stand-in accounts.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { Adapter } from "@secondaxis/core";
import { chatOf, cleanup, host, KABIR, next, RIYA, three, type Host, type Script } from "./chatsHost";

afterEach(() => { setSystemTime(); cleanup(); });
const M = 60_000, ORDER = /ORDER (\w+) FROM ([\w-]+)/;
/** ordered: right before the Orchestrator hands out this job. */
const script = (ordered: (job: string) => void): Script => async (agent, t, call) => {
  if (agent.startsWith("orchestrator")) {
    const order = ORDER.exec(t.prompt.split("\n").at(-1)!);
    if (!order) return;
    ordered(order[1]!);
    return void await call("factory_send", { to: order[2]!, kind: "assign", title: "Do the job " + order[1], text: "Job.", request: order[1]! });
  }
  for (const task of (await call("factory_tasks", { mine: true })).filter((x: any) => x.assignee === agent && ["queued", "in_progress"].includes(x.status)))
    if (t.prompt.includes('"task":' + task.id)) await call("factory_task_update", { task: task.id, status: "done", result: "Done." });
};
const running = (h: Host) => (h.roles.manage("list_agents", {}) as { running: boolean }[]).some((j) => j.running);
async function still(h: Host) { for (let quiet = 0; quiet < 8; quiet++) { await h.until("the agents to stand still", () => !running(h)); await Bun.sleep(5); } }
const ends = (h: Host) => h.queue.list({ scope: "all" }).filter((t) => t.title.startsWith("Do the job")).map((t) => t.title.at(-1) + " " + t.status).sort();

for (const [whose, id, other] of [["a teammate's", KABIR, "owner"], ["the owner's", "owner", KABIR]] as const)
  test("only " + whose + " plan is empty: their job waits for it, everybody else's goes on, and only they read why", async () => {
    const full = new Map<string, number>(), until = Math.round(Date.now() / 1000 + 4 * 60) * 1000;
    // Whoever orders the first job had room a moment ago. Its worker finds the plan empty.
    const h = await host(script((job) => { if (job === "a") full.set(id, until); }), undefined, undefined, undefined, { full: (who) => full.get(who) });
    const { kabir, riya } = await three(h), tokens: Record<string, string> = { owner: h.O, [KABIR]: kabir, [RIYA]: riya };
    const chat = (who: string) => chatOf(h, who === "owner" ? undefined : who);
    await h.say(tokens[id]!, chat(id), "ORDER a FROM frontend-lead");
    await still(h);
    expect(ends(h)).toEqual(["a queued"]);
    await h.say(tokens[id]!, chat(id), "ORDER b FROM frontend-lead");
    await still(h);
    const before = h.runs.length;
    // The same agent works for the others, though the first job stands before theirs.
    await h.say(tokens[other]!, chat(other), "ORDER c FROM frontend-lead");
    await h.say(riya, chat(RIYA), "ORDER d FROM frontend-lead");
    await still(h);
    expect(h.runs.length).toBeGreaterThan(before);
    expect(ends(h).filter((e) => /^[cd]/.test(e))).toEqual(["c done", "d done"]);
    expect(h.runs.slice(before).map((r) => r.author)).not.toContain(id);
    // Nobody's work ever ran on somebody else's account.
    const accounts = (who: string) => [...new Set(h.runs.filter((r) => r.author === who).map((r) => r.account))];
    const all = ["owner", KABIR, RIYA].map(accounts);
    expect(all.map((a) => a.length)).toEqual([1, 1, 1]);
    expect(new Set(all.flat()).size).toBe(3);

    const card = async (who: string) => ((await h.http(tokens[who]!, "GET", h.base + "/tasks?scope=all")).json.tasks as any[]).find((t) => t.title === "Do the job a")?.message;
    expect(await card(id)).toMatchObject({ state: "waiting", text: expect.stringMatching(/^Your Codex plan is used up until .+ The work goes on by itself then\. /), connect: "another" });
    // A teammate's job is on the owner's board, without the reason. Teammates don't see the owner's.
    if (id !== "owner") {
      const seen = await card("owner");
      expect(seen).toMatchObject({ state: "waiting", text: "This waits and goes on by itself. Only Kabir Singh can see why." });
      expect(seen.connect).toBeUndefined();
    }
    const queued = async (who: string) => (await h.http(tokens[who]!, "GET", "/session/" + chat(id) + "/queue")).json?.inputs as any[] | undefined;
    const mine = await queued(id);
    expect(mine!.at(-1).waits.text).toStartWith("Your Codex plan is used up until ");
    for (const who of [other, RIYA]) {
      expect(await queued(who) ?? []).toEqual([]);
      const cards = JSON.stringify((await h.http(tokens[who]!, "GET", h.base + "/tasks?scope=all")).json);
      expect(cards).not.toMatch(/used up|Codex plan|has room again/);
      const seen = (await h.chat(tokens[who]!, chat(who))).join("\n");
      expect(seen).not.toMatch(/used up|Codex plan/);
    }
    full.delete(id);
    setSystemTime(new Date(until + 1000));
    for (let i = 0; i < 6; i++) { h.roles.tick(Date.now()); await Bun.sleep(20); await still(h); setSystemTime(new Date(Date.now() + 5000)); }
    await h.idle();
    expect(ends(h)).toEqual(["a done", "b done", "c done", "d done"]);
    expect(["owner", KABIR, RIYA].map(accounts)).toEqual(all);
    expect(h.errors).toEqual([]);
  }, 30_000);

for (const engine of ["codex", "claude"] as const) for (const killed of [false, true])
  test(engine + ": what waits in the owner's Orchestrator chat goes on with the owner's own account only, while a teammate shares one with room" + (killed ? ", also when LM was killed meanwhile" : ""), async () => {
    const SECRET = "The blue folder stays between us", LONG = "Plan the whole launch", LINE = "And what about the prices?", OWN = "owner-codex", ORDER = "Fix the login";
    const until = Math.round(Date.now() / 1000 + 4 * 60) * 1000;
    const asked = (prompt: string, text: string) => prompt.trimEnd().split("\n").at(-1)!.includes(text);
    let empty = false, cut = false;
    const more = { engine, full: (_: string, account: string) => empty && account === OWN ? until : undefined };
    const work: Script = async (agent, t, call) => {
      if (agent.startsWith("orchestrator")) return void (t.prompt.includes(LONG) && await call("factory_tasks", {}));
      for (const task of (await call("factory_tasks", { mine: true })).filter((x: any) => x.assignee === agent && x.status === "queued")) await call("factory_task_update", { task: task.id, status: "done", result: "Done." });
    };
    // The plan runs out in the middle of the turn, after the agent has done something.
    const wire = async (_: string, t: Parameters<Adapter["run"]>[0]): ReturnType<Adapter["run"]> => {
      if (!cut && asked(t.prompt, LONG)) { cut = empty = true; t.quota({ used: 100, resetsAt: until }); return { outcome: "limit" }; }
      t.text("done");
      return { outcome: "end" };
    };
    let h = await host(work, undefined, wire, undefined, more);
    const { kabir } = await three(h), runs = [h.runs];
    const theirs = (await h.http(kabir, "GET", h.base + "/team")).json.accounts.find((a: any) => a.canShare).id as string;
    expect((await h.http(kabir, "PATCH", h.base + "/accounts/" + theirs, { shared: true })).status).toBe(200);
    const ofChat = () => runs.flat().filter((r) => r.agent === "orchestrator");
    for (const text of [SECRET, LONG]) { await h.say(h.O, chatOf(h), text); await still(h); }
    await h.say(h.O, chatOf(h), LINE);
    await still(h);
    const inLine = async () => (await h.http(h.O, "GET", "/session/" + chatOf(h) + "/queue")).json.inputs.map((i: any) => [i.text, /your own accounts, never on one that others share/.test(i.waits?.text)]);
    expect(await inLine()).toEqual([[LONG, true], [LINE, true]]);
    const before = ofChat().length;
    // The shared account has room, and the owner's other work goes on there meanwhile.
    const order = async (title: string) => expect((await h.http(h.O, "POST", h.base + "/tasks", { title, request: title + ".", assignee: "frontend-lead", requestKey: title })).status).toBe(201);
    await order(ORDER);
    await still(h);
    expect(runs.flat().filter((r) => r.agent === "frontend-lead").map((r) => r.account)).toEqual([expect.stringMatching(/^sub-/)]);
    if (killed) { h = await next(h, work, true, undefined, wire, more); runs.push(h.runs); }
    for (let i = 0; i < 6; i++) { setSystemTime(new Date(Date.now() + 11_000)); h.roles.tick(Date.now()); await Bun.sleep(20); await still(h); }
    expect(await inLine()).toEqual([[LONG, true], [LINE, true]]);
    // A new LM that doesn't know the figures yet may ask the owner's own account once.
    expect(ofChat().length).toBeLessThanOrEqual(before + (killed ? 1 : 0));
    const waited = ofChat().length;
    empty = false;
    setSystemTime(new Date(until + 1000));
    for (let i = 0; i < 6; i++) { h.roles.tick(Date.now()); await Bun.sleep(20); await still(h); setSystemTime(new Date(Date.now() + 5000)); }
    await h.idle();
    expect(await inLine()).toEqual([]);
    const after = ofChat().slice(waited);
    expect(after.some((r) => r.prompt.includes("Your last turn stopped in the middle because the plan it ran on was used up.") && r.prompt.includes(LONG))).toBe(true);
    // The second message joins that turn or gets its own. Either way it arrives once, and LM drops nothing.
    const chat = h.ledger.events(chatOf(h));
    expect(chat.filter((e) => e.kind === "message.user").map((e) => e.payload)).toEqual([SECRET, LONG, LINE]);
    expect(chat.filter((e) => e.kind === "message.dropped")).toEqual([]);
    // What counts is what each engine was given: the chat ran on the owner's account alone, and nobody else's got a word of it.
    expect([...new Set(ofChat().map((r) => r.account))]).toEqual([OWN]);
    for (const text of [SECRET, LONG, LINE]) expect(runs.flat().filter((r) => r.account !== OWN && (r.prompt + r.instructions).includes(text))).toEqual([]);
    expect(h.errors).toEqual([]);
  }, 30_000);
