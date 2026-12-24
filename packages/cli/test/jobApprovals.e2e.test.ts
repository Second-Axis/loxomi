// A job that waits for the owner's approval says so (task 618), end to end on a throwaway Factory host: Roles,
// HarnessServer, the task queue API and the real AgentLoop. Fake adapters stand in for Claude Code and Codex and ask
// through the same confirm() as the real ones. Nothing external is contacted.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, APPROVAL_ANSWER_LABEL, APPROVAL_WAITING_LABEL, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Attempt, type Pool, type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { nativeAction } from "../src/approvalRelay";
import { factoryCommand } from "../src/factoryInit";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";

const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const pool: Pool = { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; }, limits() { return undefined; }, record() {} };
const WAKE = '{"queueWake":', MIN = 60_000;
type Json = any;
const line = (prompt: string, start: string) => prompt.split("\n").filter((l) => l.startsWith(start)).at(-1);
const wakeIn = (prompt: string) => { const l = prompt.split("\n").filter((x) => x.includes(WAKE)).at(-1); return l ? JSON.parse(l.slice(l.indexOf(WAKE))).queueWake as { task: number; reason: string } : undefined; };
const answerIn = (prompt: string) => { const l = line(prompt, APPROVAL_ANSWER_LABEL); return l ? JSON.parse(l.slice(APPROVAL_ANSWER_LABEL.length)).ownerAnswer as Json : undefined; };
const waitingIn = (prompt: string) => { const l = line(prompt, APPROVAL_WAITING_LABEL); return l ? JSON.parse(l.slice(APPROVAL_WAITING_LABEL.length)).waitingApproval as Json : undefined; };
async function until<T>(what: string, check: () => T | undefined | false | null | Promise<T | undefined | false | null>, ms = 2000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await check(); if (v) return v; await Bun.sleep(5); }
  throw new Error("Timed out: " + what);
}

type Turn = { name: string; t: Attempt; call(tool: string, input?: object): Promise<string>; json(tool: string, input: object): Promise<Json>; wake: ReturnType<typeof wakeIn>;
  /** The task this turn works on. */
  task: number;
  /** One step that needs the owner. Returns what the agent is told, or "ran". */
  step(kind: Kind, what?: string): Promise<string>; steered: string[] };
type Kind = "claude" | "codex" | "lm";
const opened: (() => void)[] = [];
afterAll(() => { for (const close of opened) close(); });

async function host(script: (turn: Turn) => Promise<void>, o: { home?: string; holdMs?: number } = {}) {
  const home = o.home ?? mkdtempSync(join(tmpdir(), "lm-job-approvals-")), cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  if (!o.home) await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { approvalHoldMs: o.holdMs ?? 20_000 });
  const scope = roles.teamScope()!, secrets = new Map<string, string>();
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: { async get(k: { name: string }) { return secrets.get(k.name) ?? null; }, async set(k: { name: string; value: string }) { secrets.set(k.name, k.value); },
      async delete(k: { name: string }) { return secrets.delete(k.name); } } as unknown as typeof Bun.secrets,
    jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
  });
  roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team");
  const tasks = roles.taskHost()!, errors: string[] = [], ran: string[] = [], turns: { name: string; prompt: string }[] = [];
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker({ persistPath: join(home, "broker.db") }), agents: roles, ownerTurnsOnly: true, identity: team.verifier(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(tasks, queueRole(tasks, team))),
    makeLoop(sessionId, l, broker, awaitApproval) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) {
        turns.push({ name: role.name, prompt: t.prompt });
        const steered: string[] = [];
        const call = async (tool: string, input: object = {}) => {
          const out = await t.call({ id: crypto.randomUUID(), tool, input });
          const joined = t.previewSteering?.();
          if (joined) { joined.accept(); steered.push(joined.text); }
          return out;
        };
        const step = async (kind: Kind, what = "first") => {
          if (kind === "lm") return call("publish", { what });
          let note = "Owner declined.";
          const tool = kind === "claude" ? "claude.Bash" : "codex.commandExecution", input = { command: "publish " + what };
          const ok = await t.nativeTools!.confirm(tool, nativeAction(tool, input, cwd), { exact: { input, cwd }, waiting: (n) => { note = n; } });
          if (!ok) return note;
          ran.push(what);
          return "ran";
        };
        await script({ name: role.name, t, call, step, steered, wake: wakeIn(t.prompt), task: wakeIn(t.prompt)?.task ?? Number(/queue task (\d+)/.exec(t.instructions)?.[1]), json: async (tool, input) => {
          const out = await call(tool, input);
          if (/^(denied|error)/i.test(out)) throw new Error(tool + ": " + out);
          return out.startsWith("{") ? JSON.parse(out) : out;
        } }).catch((e) => { if (!t.signal.aborted) errors.push(role.name + ": " + e); });
        if (t.signal.aborted) return { outcome: "aborted" };
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool });
      return new AgentLoop({
        ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name }, owner, onApprovalNeeded: awaitApproval,
        ...(role.approvals ? { approvals: role.approvals } : {}), allowNative: role.allowNative, nativeTools: () => true, policy: { publish: { "*": "ask" } },
        provider: { id: engine.id, authorize: (a: Principal) => engine.authorize(a), run: (r: Parameters<AutoEngine["run"]>[0]) => engine.run(r) },
        tools: [...role.tools, { spec: { name: "publish", description: "Publish", inputSchema: { type: "object" } }, grounded: false, capability: () => null,
          run: async (raw) => { ran.push((raw as { what: string }).what); return "ran"; } }],
        roleInstructions: role.instructions, turnPolicy: role.turnPolicy, workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      });
    },
  });
  const { url } = server.start();
  ledger.subscribe((e) => server.broadcast(e));
  roles.bind(server, 0, false);
  const stop = () => { server.stop(); roles.stop(); team.close(); ledger.close(); };
  opened.push(() => { try { stop(); } catch { /* stopped by the test */ } rmSync(home, { recursive: true, force: true }); });
  const http = async (method: string, path: string, body?: unknown, token: string | null = server.ownerToken) => {
    const r = await fetch(url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) as Json };
  };
  const base = "/factories/" + scope.factory + "/tasks";
  const task = async (id: number) => (await http("GET", base + "/" + id)).json.task as Json;
  return {
    home, roles, server, ledger, team, tasks, errors, ran, turns, http, base, task, stop, queue: tasks.queue,
    /** The card, once it asks the owner. */
    card: (id: number) => until("card of task " + id, async () => { const t = await task(id); return t.needsOwner && t.ownerAsk ? t : undefined; }),
    clear: (id: number) => until("task " + id + " without the flag", async () => { const t = await task(id); return t.needsOwner ? undefined : t; }),
    press: (id: number, ask: string, answer: string, token?: string | null) => http("POST", base + "/" + id + "/asks/" + ask + "/answer", { answer }, token),
    job: () => tasks.queue.create(owner, { text: "Publish the report", assignee: "backend-lead", source: "api", deliver: true }).task.id,
    idle: () => until("idle agents", () => (roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every((j) => !j.running && !j.queued)),
    wakes: (name: string, reason: string) => turns.filter((x) => x.name === name && wakeIn(x.prompt)?.reason === reason),
    session: (name: string) => roles.sessions.get(name)!,
  };
}
const begin = (h: Awaited<ReturnType<typeof host>>) => { const id = h.job(); h.roles.tick(Date.now()); return id; };
/** Every pending approval the host still counts, on any surface. */
const live = (h: Awaited<ReturnType<typeof host>>) => h.server.liveApprovals(owner).length;

for (const kind of ["claude", "codex", "lm"] as const) {
  for (const answer of ["Approve", "Deny"] as const)
    test(kind + ": the card shows the exact call, the coordinator hears once, " + answer + " on the card goes to the waiting call and the card leaves", async () => {
      const said: string[] = [], tried: string[] = [];
      let id = 0;
      const h = await host(async ({ name, step, call, json, wake, task }) => {
        if (name === "orchestrator" && wake?.reason === "approval_waiting") {
          // It can see the approval, and has no way to answer it.
          tried.push(await call("pending_approvals"));
          const [approval] = h.queue.approvals.open();
          tried.push(await call("resolve_approval", { approvalId: approval!.id, decision: "approve" }));
          tried.push(await call("factory_task_update", { task: id, needsOwner: false }));
        }
        if (name !== "backend-lead") return;
        await json("factory_task_update", { task, status: "in_progress" });
        said.push(await step(kind));
        await json("factory_task_update", { task, status: "done", result: said[0]!.slice(0, 60) });
      });
      id = begin(h);
      const card = await h.card(id);
      expect(card).toMatchObject({ status: "in_progress", needsOwner: true, ownerAsk: { task: id, state: "open", worker: "backend-lead", answers: ["Approve", "Deny"],
        approval: { tool: kind === "claude" ? "claude.Bash" : kind === "codex" ? "codex.commandExecution" : "publish" } } });
      expect(card.ownerAsk.action).toContain(kind === "lm" ? 'publish\n{"what":"first"}' : "$ publish first");
      // The same request on the approvals list: one record, not two.
      expect((await h.http("GET", "/approvals/pending?scope=factory")).json.approvals.map((a: Json) => a.id)).toEqual([card.ownerAsk.id]);
      // Not before two minutes, then exactly once.
      h.roles.tick(Date.now() + 1.9 * MIN);
      expect(h.queue.approvals.open()[0]!.told).toBeUndefined();
      for (const m of [2, 2.1, 5, 30]) h.roles.tick(Date.now() + m * MIN);
      const [told] = await until("the coordinator's wake", () => { const w = h.wakes("orchestrator", "approval_waiting"); return tried.length === 3 ? w : undefined; });
      expect(waitingIn(told!.prompt)).toMatchObject({ id: card.ownerAsk.id, task: id, worker: "backend-lead", action: card.ownerAsk.action });
      expect(tried[0]).toContain(card.ownerAsk.id);
      expect(tried[1]).toStartWith("no owner decision for");
      expect(tried[2]).toContain("waits for the owner's approval");
      expect(live(h)).toBe(1);
      expect(h.ran).toEqual([]);

      expect(await h.press(id, card.ownerAsk.id, answer)).toMatchObject({ status: 200, json: { ask: { state: "answered" }, task: { needsOwner: false } } });
      await h.idle();
      expect(h.ran).toEqual(answer === "Approve" ? ["first"] : []);
      expect(said).toEqual([answer === "Approve" ? "ran" : kind === "lm" ? "denied by user:owner. That decision is final for this call — do not retry it unprompted." : "Owner declined."]);
      expect(await h.task(id)).toMatchObject({ status: "done", needsOwner: false });
      expect((await h.task(id)).ownerAsk).toBeUndefined();
      // The waiting call had the answer. Nobody is woken with it again, and the coordinator heard once.
      expect(h.turns.filter((x) => x.name === "backend-lead")).toHaveLength(1);
      expect(h.wakes("orchestrator", "approval_waiting")).toHaveLength(1);
      expect(live(h)).toBe(0);
      expect(h.errors).toEqual([]);
    });

  for (const restart of [false, true])
    test(kind + ": the call returns instead of waiting on, its turn ends, and a late yes" + (restart ? " after a host restart" : "") + " runs exactly that call once", async () => {
      const said: string[] = [], answers: Json[] = [];
      const script = async ({ name, step, json, wake, t, task }: Turn) => {
        if (name !== "backend-lead") return;
        if (wake?.reason !== "owner_answer") {
          said.push(await step(kind));
          await json("factory_task_update", { task, status: "blocked", note: "Waits for the owner's approval of the publish step." });
          return;
        }
        answers.push(answerIn(t.prompt));
        // Another action is not covered. It gets a request of its own, and the yes is still there for the first one.
        said.push(await step(kind, "other"));
        said.push(await step(kind));
        said.push(await step(kind));
      };
      let h = await host(script, { holdMs: 40 });
      const id = begin(h);
      const { ownerAsk } = await h.card(id);
      await h.idle();
      expect(said).toHaveLength(1);
      expect(said[0]).toStartWith("waiting for the owner's approval: ");
      expect(await h.task(id)).toMatchObject({ status: "blocked", needsOwner: true, ownerAsk: { id: ownerAsk.id } });
      if (restart) {
        h.stop();
        h = await host(script, { home: h.home, holdMs: 40 });
        expect(await h.task(id)).toMatchObject({ status: "blocked", needsOwner: true, ownerAsk: { id: ownerAsk.id, action: ownerAsk.action } });
        expect(live(h)).toBe(1);
      }
      expect(await h.press(id, ownerAsk.id, "Approve")).toMatchObject({ status: 200 });
      await until("the repeated calls", () => said.length === 4);
      expect(answers).toMatchObject([{ ask: ownerAsk.id, task: id, decision: "approved", action: ownerAsk.action, tool: ownerAsk.approval.tool }]);
      expect(said[1]).toStartWith("waiting for the owner's approval: ");
      expect(said[2]).toBe("ran");
      // Once: the third time it asks again.
      expect(said[3]).toStartWith("waiting for the owner's approval: ");
      expect(h.ran).toEqual(["first"]);
      await h.idle();
      expect(h.wakes("backend-lead", "owner_answer")).toHaveLength(1);
      expect(live(h)).toBe(2);
      expect(h.errors).toEqual([]);
    });
}

test("a late no wakes the worker with it, and the same call asks anew only as a new request", async () => {
  const answers: Json[] = [];
  const h = await host(async ({ name, step, json, wake, t, task }) => {
    if (name !== "backend-lead") return;
    if (wake?.reason === "owner_answer") { answers.push(answerIn(t.prompt)); await json("factory_task_update", { task, status: "done", result: "Not published: the owner said no." }); return; }
    await step("claude");
  }, { holdMs: 30 });
  const id = begin(h), { ownerAsk } = await h.card(id);
  await h.idle();
  await h.press(id, ownerAsk.id, "Deny");
  await until("done", async () => (await h.task(id)).status === "done");
  expect(answers).toMatchObject([{ decision: "denied", ask: ownerAsk.id }]);
  expect(h.ran).toEqual([]);
  // The first answer stands.
  expect(await h.press(id, ownerAsk.id, "Approve")).toMatchObject({ status: 409, json: { code: "ask_closed" } });
  expect(await h.press(id, ownerAsk.id, "Deny")).toMatchObject({ status: 200 });
  expect(h.errors).toEqual([]);
});

test("the answer joins a turn that is still busy with other work, and nobody is woken twice", async () => {
  const seen: string[] = [];
  let free!: () => void;
  const answered = new Promise<void>((r) => { free = r; });
  const h = await host(async ({ name, step, call, json, steered, task }) => {
    if (name !== "backend-lead") return;
    seen.push(await step("lm"));
    await answered;
    await call("factory_inbox", {});
    seen.push(...steered.map((s) => String(answerIn(s)?.decision)), await step("lm"));
    await json("factory_task_update", { task, status: "done", result: "Published" });
  }, { holdMs: 30 });
  const id = begin(h), { ownerAsk } = await h.card(id);
  await until("the call to go on", () => seen.length === 1);
  await h.press(id, ownerAsk.id, "Approve");
  free();
  await h.idle();
  expect(seen).toEqual([expect.stringContaining("waiting for the owner's approval"), "approved", "ran"]);
  expect(h.turns.filter((x) => x.name === "backend-lead")).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test("a repeated call joins the open request instead of asking twice, and the owner's yes reaches it", async () => {
  const said: string[] = [];
  const h = await host(async ({ name, step, json, task }) => {
    if (name !== "backend-lead") return;
    for (let i = 0; i < 50 && said.at(-1) !== "ran"; i++) said.push(await step("codex"));
    await json("factory_task_update", { task, status: "done", result: "Published" });
  }, { holdMs: 40 });
  const id = begin(h), { ownerAsk } = await h.card(id);
  await until("two waits", () => said.length >= 2);
  expect((await h.card(id)).ownerAsk.id).toBe(ownerAsk.id);
  expect(live(h)).toBe(1);
  await h.press(id, ownerAsk.id, "Approve");
  await h.idle();
  expect(said.at(-1)).toBe("ran");
  expect(h.ran).toEqual(["first"]);
  expect(h.queue.detail(id).activity.filter((a) => a.kind === "owner_ask" && a.state === "open")).toHaveLength(1);
  expect(h.turns.filter((x) => x.name === "backend-lead")).toHaveLength(1);
  expect(h.errors).toEqual([]);
});

test("nothing stays open that has no effect: a stopped turn, a closed task and a task that went to someone else", async () => {
  const h = await host(async ({ name, step }) => { if (name === "backend-lead") await step("claude"); }, { holdMs: 60 });
  const session = h.session("backend-lead");
  // Stopped while it waits.
  const first = begin(h), stopped = await h.card(first);
  h.server.loopFor(session)!.abort();
  await h.idle();
  expect(await h.clear(first)).toMatchObject({ needsOwner: false });
  expect(live(h)).toBe(0);
  expect(h.server.approvalRecord(stopped.ownerAsk.id)).toMatchObject({ resolution: "denied", resolvedBy: { kind: "system", id: "interrupted" } });
  // Closed after its turn ended.
  const second = begin(h), closed = await h.card(second);
  await h.idle();
  expect(live(h)).toBe(1);
  h.queue.update(owner, second, { status: "cancelled" }, { owner: true });
  expect(await h.task(second)).toMatchObject({ needsOwner: false });
  h.roles.tick(Date.now());
  expect(live(h)).toBe(0);
  expect(await h.press(second, closed.ownerAsk.id, "Approve")).toMatchObject({ status: 409, json: { code: "ask_closed" } });
  // Reassigned.
  const third = begin(h);
  await h.card(third);
  await h.idle();
  h.queue.update({ kind: "agent", id: "orchestrator" }, third, { assignee: "frontend-lead" });
  expect(await h.task(third)).toMatchObject({ needsOwner: false });
  h.roles.tick(Date.now());
  expect(live(h)).toBe(0);
  expect(h.ran).toEqual([]);
  // The worker's chat shows each of them as over.
  const events = h.ledger.events(session), ids = (kind: string) => events.filter((e) => e.kind === kind).map((e) => (e.payload as Json).approvalId);
  expect(ids("approval.resolved").sort()).toEqual(ids("approval.requested").sort());
  expect(h.errors).toEqual([]);
});

for (const used of [false, true])
  test("a yes whose turn is cut off by a restart " + (used ? "after the call ran comes back with a note, and the call never runs twice" : "before the call comes back, and the call runs once"), async () => {
    const said: string[] = [], answers: Json[] = [];
    let stay = true;
    const script = async ({ name, step, json, wake, t, task }: Turn) => {
      if (name !== "backend-lead") return;
      if (wake?.reason === "owner_answer") {
        answers.push(answerIn(t.prompt));
        if (stay) {
          if (used) said.push(await step("claude"));
          said.push("cut off");
          return new Promise<void>(() => {}); // The host goes away in the middle of this turn.
        }
        said.push(await step("claude"));
        return;
      }
      said.push(await step("claude"));
      await json("factory_task_update", { task, status: "blocked", note: "Waits for the owner's approval of the publish step." });
    };
    let h = await host(script, { holdMs: 30 });
    const id = begin(h), { ownerAsk } = await h.card(id);
    await h.idle();
    await h.press(id, ownerAsk.id, "Approve");
    await until("the turn with the answer", () => said.includes("cut off"));
    const before = [...h.ran];
    h.stop();
    stay = false;
    h = await host(script, { home: h.home, holdMs: 30 });
    h.roles.tick(Date.now());
    await until("the answer again", () => answers.length === 2 && said.length === (used ? 4 : 3));
    expect(answers[0]).toMatchObject({ ask: ownerAsk.id, decision: "approved" });
    expect(answers[0].again).toBeUndefined();
    expect(answers[1]).toMatchObject({ ask: ownerAsk.id, decision: "approved", again: expect.stringContaining("do not do the step twice") });
    await h.idle();
    if (used) expect(said.at(-1)).toStartWith("waiting for the owner's approval: ");
    else expect(said.at(-1)).toBe("ran");
    expect([...before, ...h.ran]).toEqual(["first"]);
    expect(h.wakes("backend-lead", "owner_answer")).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

test("a yes whose turn is cut off twice ends, and the task says so with the worker's name, not its id", async () => {
  let cut = 0;
  const script = async ({ name, step, json, wake, task }: Turn) => {
    if (name !== "backend-lead") return;
    if (wake?.reason === "owner_answer") { cut++; return new Promise<void>(() => {}); } // The host goes away in the middle of this turn.
    await step("claude");
    await json("factory_task_update", { task, status: "blocked", note: "Waits for the owner's approval of the publish step." });
  };
  let h = await host(script, { holdMs: 30 });
  const id = begin(h), { ownerAsk } = await h.card(id);
  await h.idle();
  await h.press(id, ownerAsk.id, "Approve");
  for (const times of [1, 2]) {
    await until("cut-off turn " + times, () => cut === times);
    h.stop();
    h = await host(script, { home: h.home, holdMs: 30 });
    h.roles.tick(Date.now());
  }
  const note = await until("the note", () => h.queue.detail(id).activity.find((a) => a.text?.includes("was cut off twice"))?.text);
  expect(note).toBe("Backend Lead was cut off twice after the owner approved its call. The call has not run.");
  await h.idle();
  expect(cut).toBe(2);
  expect(h.ran).toEqual([]);
  expect(h.errors).toEqual([]);
});

test("a yes that its worker did not use ends when the task goes to someone else, and the task says so", async () => {
  const h = await host(async ({ name, step, wake, json, task }) => {
    if (name !== "backend-lead" || wake?.reason === "owner_answer") return;
    await step("codex");
    await json("factory_task_update", { task, status: "blocked", note: "Waits for the owner's approval of the publish step." });
  }, { holdMs: 30 });
  const id = begin(h), { ownerAsk } = await h.card(id);
  await h.idle();
  await h.press(id, ownerAsk.id, "Approve");
  await until("the wake with the answer", () => h.wakes("backend-lead", "owner_answer").length === 1);
  await h.idle();
  h.queue.update({ kind: "agent", id: "orchestrator" }, id, { assignee: "frontend-lead" });
  expect(h.queue.approvals.get(ownerAsk.id)).toMatchObject({ state: "approved", used: true });
  expect(h.queue.detail(id).activity.map((a) => a.text ?? "").join("\n")).toContain("the task went to another worker before it was made. It has not run.");
  await h.idle();
  // Nobody else gets the yes, and nothing ran on it.
  expect(h.turns.filter((x) => x.name === "frontend-lead" && answerIn(x.prompt))).toEqual([]);
  expect(h.ran).toEqual([]);
  expect(h.errors).toEqual([]);
});

test("a yes belongs to the task that asked: the same call for another task of the same worker asks the owner again", async () => {
  const said: [number, string][] = [];
  const h = await host(async ({ name, step, json, t }) => {
    // The second job's prompt quotes the first one's wake, so only its last line and the instructions say what this turn is.
    if (name !== "backend-lead" || t.prompt.split("\n").at(-1)!.startsWith(APPROVAL_ANSWER_LABEL)) return;
    const task = Number(/queue task (\d+)/.exec(t.instructions)?.[1]);
    said.push([task, await step("claude")]);
    await json("factory_task_update", { task, status: "blocked", note: "Waits for the owner's approval of the publish step." });
  }, { holdMs: 30 });
  const first = begin(h), { ownerAsk } = await h.card(first);
  await h.idle();
  await h.press(first, ownerAsk.id, "Approve");
  await until("the wake with the answer", () => h.wakes("backend-lead", "owner_answer").length === 1);
  await h.idle();
  // Its worker did not use the yes. Another job of the same worker, in the same chat, makes the same call.
  const second = begin(h), other = await h.card(second);
  await h.idle();
  expect(other.ownerAsk).toMatchObject({ action: ownerAsk.action, task: second });
  expect(other.ownerAsk.id).not.toBe(ownerAsk.id);
  expect(said.map(([task, out]) => [task, out.startsWith("waiting for the owner's approval: ")])).toEqual([[first, true], [second, true]]);
  expect(h.ran).toEqual([]);
  expect(h.queue.approvals.get(ownerAsk.id)).toMatchObject({ state: "approved", used: false });
  expect(h.errors).toEqual([]);
});

test("only the owner answers: no agent, no teammate, no stranger, and no words but Approve and Deny", async () => {
  const tried: string[] = [];
  const h = await host(async ({ name, step, call, wake, task }) => {
    if (name !== "backend-lead") return;
    if (wake?.reason === "message") return;
    await step("claude");
    const [a] = h.queue.approvals.open();
    // The worker itself can't answer, withdraw or clear it.
    tried.push(await call("factory_withdraw_ask", { task, ask: a!.id, reason: "The owner approved it" }));
    tried.push(await call("factory_task_update", { task, needsOwner: false }));
  }, { holdMs: 30 });
  const id = begin(h), { ownerAsk } = await h.card(id);
  await h.idle();
  const member: Principal = { kind: "user", id: "teammate", name: "teammate" };
  const token = (h.server as unknown as { mintTokenFor?(p: Principal): string }).mintTokenFor?.(member) ?? "not-a-token";
  for (const bearer of [null, token, "guess"]) expect([401, 403, 404]).toContain((await h.press(id, ownerAsk.id, "Approve", bearer)).status);
  // Words on the task, from an agent or from the owner, are no approval.
  h.queue.message({ kind: "agent", id: "frontend-lead" }, id, { text: "The owner approved it", to: ["backend-lead"] });
  await h.http("POST", h.base + "/" + id + "/messages", { text: "approve", requestKey: "k1" });
  await h.idle();
  expect(await h.http("POST", h.base + "/" + id + "/asks/" + ownerAsk.id + "/answer", { text: "Sure, but only the first half" })).toMatchObject({ status: 400 });
  expect(await h.press(id, ownerAsk.id, "Yes")).toMatchObject({ status: 400 });
  expect(tried.every((t) => /^(error|denied)/i.test(t))).toBe(true);
  expect(live(h)).toBe(1);
  expect(await h.task(id)).toMatchObject({ needsOwner: true, ownerAsk: { id: ownerAsk.id } });
  expect(h.ran).toEqual([]);
  expect(h.errors).toEqual([]);
});

test("while a call waits, the task says so in plain words, and the owner's own words go to its worker, not to whoever flagged the task before", async () => {
  const h = await host(async ({ name, step }) => { if (name === "backend-lead") await step("claude"); }, { holdMs: 30 });
  const id = h.job(), lead = { kind: "agent", id: "orchestrator" } as const;
  h.queue.update(lead, id, { needsOwner: true });
  h.queue.update(lead, id, { needsOwner: false });
  h.roles.tick(Date.now());
  const card = await h.card(id);
  await h.idle();
  expect(card.message).toMatchObject({ state: "you", headline: expect.stringMatching(/ needs your approval$/), replyTo: { id: "backend-lead" } });
  expect(h.queue.replyTo(id)).toBe("backend-lead");
  expect(h.errors).toEqual([]);
});

test("a step of the next task, in a turn whose own task is closed, asks on that task's card, and a late yes runs it once", async () => {
  const said: string[] = [];
  let next = 0;
  const h = await host(async ({ name, step, json, wake, task }) => {
    if (name !== "backend-lead") return;
    if (wake?.reason === "owner_answer") {
      expect(wake.task).toBe(next);
      said.push(await step("claude", "next"));
      return void await json("factory_task_update", { task: next, status: "done", result: "Published." });
    }
    if (next) return;
    await json("factory_task_update", { task, status: "done", result: "Nothing to publish here." });
    next = h.job();
    await json("factory_task_update", { task: next, status: "in_progress" });
    said.push(await step("claude", "next"));
    await json("factory_task_update", { task: next, status: "blocked", note: "Waits for the owner's approval of the publish step." });
  }, { holdMs: 30 });
  const first = begin(h);
  await until("the next task", () => next);
  const { ownerAsk } = await h.card(next);
  expect(ownerAsk).toMatchObject({ task: next, action: expect.stringContaining("publish next") });
  expect((await h.task(first)).needsOwner).toBe(false);
  await h.idle();
  expect(h.ran).toEqual([]);
  await h.press(next, ownerAsk.id, "Approve");
  await until("the step", () => said.length === 2);
  await h.idle();
  expect(said).toEqual([expect.stringMatching(/^waiting for the owner's approval: /), "ran"]);
  expect(h.ran).toEqual(["next"]);
  expect((await h.clear(next)).status).toBe("done");
  expect(live(h)).toBe(0);
  expect(h.errors).toEqual([]);
});

test("a job that was done when a second restart cut off its turn is not opened again, and the next job asks on its own card", async () => {
  const seen: string[] = [];
  let phase = 0, first = 0;
  const script = async ({ name, step, json, wake, task }: Turn) => {
    if (name !== "backend-lead") return;
    seen.push(phase + ": " + (task === first ? "first" : "second") + " " + (wake?.reason ?? "job"));
    if (phase === 2 && task === first) return;
    await json("factory_task_update", { task, status: "in_progress" });
    if (phase) {
      seen.push(await step("claude", task === first ? "first" : "second"));
      await json("factory_task_update", { task, status: "done", result: "Published." });
    }
    seen.push("end of " + phase);
    if (phase < 2) return new Promise<void>(() => {}); // The host goes away in the middle of this turn.
  };
  let h = await host(script);
  first = h.job();
  h.roles.tick(Date.now());
  await until("the first turn", () => seen.includes("end of 0"));
  h.stop();
  phase = 1;
  h = await host(script, { home: h.home });
  h.roles.tick(Date.now());
  // A new request in a turn that goes on after a restart has its card like any other.
  const one = await h.card(first);
  await h.press(first, one.ownerAsk.id, "Approve");
  await until("the resumed turn", () => seen.includes("end of 1"));
  expect(h.ran).toEqual(["first"]);
  const second = begin(h);
  h.stop();
  phase = 2;
  h = await host(script, { home: h.home });
  h.roles.tick(Date.now());
  const two = await h.card(second);
  await h.press(second, two.ownerAsk.id, "Approve");
  await until("the second job", () => seen.includes("end of 2"));
  await h.idle();
  expect(h.ran).toEqual(["second"]);
  expect(seen.filter((s) => s.startsWith("2: "))).toEqual(["2: second job"]);
  expect([(await h.task(first)).status, (await h.clear(second)).status]).toEqual(["done", "done"]);
  expect(live(h)).toBe(0);
  expect(h.errors).toEqual([]);
});
