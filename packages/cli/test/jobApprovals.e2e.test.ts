// A job that waits for the owner's approval says so (task 618), end to end on a throwaway Factory host: Roles,
// HarnessServer, the task queue API and the real AgentLoop. Fake adapters stand in for Claude Code and Codex and ask
// through the same confirm() as the real ones. Nothing external is contacted.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, ANSWER_LABEL, APPROVAL_ANSWER_LABEL, APPROVAL_WAITING_LABEL, AutoEngine, CapabilityBroker, CHOICE_LABEL, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Attempt, type Pool, type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { Room } from "../src/room";
import { nativeAction, NO_FOLDER } from "../src/approvalRelay";
import { factoryCommand } from "../src/factoryInit";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { opensWakes } from "./opensWakes";
import { turnTask } from "./turnTask";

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
  /** One step that needs the owner. Returns what the agent is told, or "ran". dir: the folder it runs in, or null when the CLI doesn't name it. */
  step(kind: Kind, what?: string, dir?: string | null): Promise<string>; steered: string[] };
type Kind = "claude" | "codex" | "lm";
const opened: (() => void)[] = [];
afterAll(() => { for (const close of opened) close(); });

async function host(script: (turn: Turn) => Promise<void>, o: { home?: string; holdMs?: number; machine?: { memory: number } } = {}) {
  const home = o.home ?? mkdtempSync(join(tmpdir(), "lm-job-approvals-")), cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  if (!o.home) await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { approvalHoldMs: o.holdMs ?? 20_000, ...(o.machine ? { room: new Room({ stepMs: 4,
    measure: async () => ({ cpu: 10, cores: 256, load: 2, memory: { used: o.machine!.memory * 1024 ** 3, total: 100 * 1024 ** 3 } }) }) } : {}) });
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
        const step = async (kind: Kind, what = "first", dir: string | null = cwd) => {
          if (kind === "lm") return call("publish", { what });
          let note = "Owner declined.";
          const tool = kind === "claude" ? "claude.Bash" : "codex.commandExecution", input = { command: "publish " + what };
          const ok = await t.nativeTools!.confirm(tool, nativeAction(tool, input, dir ?? NO_FOLDER), { ...(dir ? { exact: { input, cwd: dir } } : {}), waiting: (n) => { note = n; } });
          if (!ok) return note;
          ran.push(what);
          return "ran";
        };
        await script({ name: role.name, t, call, step, steered, wake: wakeIn(t.prompt), task: wakeIn(t.prompt)?.task ?? turnTask(t), json: async (tool, input) => {
          const out = await call(tool, input);
          if (/^(denied|error)/i.test(out)) throw new Error(tool + ": " + out);
          return out.startsWith("{") ? JSON.parse(out) : out;
        } }).catch((e) => { if (!t.signal.aborted) errors.push(role.name + ": " + e); });
        if (t.signal.aborted) return { outcome: "aborted" };
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: "claude" }, adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) }, pool });
      return new AgentLoop({
        ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name }, owner, onApprovalNeeded: awaitApproval,
        ...(role.approvals ? { approvals: role.approvals } : {}), allowNative: role.allowNative, nativeTools: () => true, policy: { publish: { "*": "ask" } },
        provider: { id: engine.id, authorize: (a: Principal) => engine.authorize(a), run: (r: Parameters<AutoEngine["run"]>[0]) => engine.run(r) },
        tools: [...role.tools, { spec: { name: "publish", description: "Publish", inputSchema: { type: "object" } }, grounded: false, capability: () => null,
          run: async (raw) => { ran.push((raw as { what: string }).what); return "ran"; } }],
        roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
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

// Task 1505: a yes for one command in one folder. In another folder the same words are another action.
for (const [what, setUp, change, again] of [
  ["in another folder", (at: string) => { mkdirSync(at); mkdirSync(at + "-other"); }, () => {}, (at: string) => at + "-other"],
  ["when a link leads elsewhere by then", (at: string) => { mkdirSync(at + "-one"); mkdirSync(at + "-two"); symlinkSync(at + "-one", at); },
    (at: string) => { rmSync(at); symlinkSync(at + "-two", at); }, (at: string) => at],
  ["when the folder was replaced", (at: string) => { mkdirSync(at); }, (at: string) => { renameSync(at, at + "-old"); mkdirSync(at); }, (at: string) => at],
  ["when the folder is gone", (at: string) => { mkdirSync(at); }, (at: string) => { rmSync(at, { recursive: true }); }, (at: string) => at],
] as const) for (const kind of ["claude", "codex"] as const)
  test(kind + ": a late yes does not count " + what + ", and the owner gets a new card that names it", async () => {
    const said: string[] = [];
    let at = "";
    const h = await host(async ({ name, step, json, wake, task }: Turn) => {
      if (name !== "backend-lead") return;
      if (wake?.reason === "owner_answer") return void said.push(await step(kind, "first", again(at)));
      said.push(await step(kind, "first", at));
      await json("factory_task_update", { task, status: "blocked", note: "Waits for the owner's approval of the publish step." });
    }, { holdMs: 40 });
    setUp(at = join(h.home, "place"));
    const id = begin(h), { ownerAsk } = await h.card(id);
    expect(ownerAsk.action).toContain("cwd: " + at + "\n");
    await h.idle();
    change(at);
    await h.press(id, ownerAsk.id, "Approve");
    const second = await until("a new card", async () => { const t = await h.task(id); return t.ownerAsk && t.ownerAsk.id !== ownerAsk.id ? t.ownerAsk : undefined; });
    expect(second.action).toContain("cwd: " + again(at) + "\n");
    expect(h.ran).toEqual([]);
    // The new yes is for the new folder. A call whose folder nobody can check only runs on an answer to itself.
    await h.press(id, second.id, "Approve");
    if (what === "when the folder is gone") { await h.idle(); expect(said.at(-1)).toBe("ran"); }
    else await h.idle();
    expect(said[0]).toStartWith("waiting for the owner's approval: ");
    expect(h.errors).toEqual([]);
  });
for (const kind of ["claude", "codex"] as const) {
  test(kind + ": a yes does not run the call when its folder was replaced while it waited", async () => {
    const said: string[] = [];
    let at = "";
    const h = await host(async ({ name, step }: Turn) => { if (name === "backend-lead") said.push(await step(kind, "first", at)); });
    mkdirSync(at = join(h.home, "place"));
    const id = begin(h), { ownerAsk } = await h.card(id);
    rmSync(at, { recursive: true });
    mkdirSync(at + "-new"); renameSync(at + "-new", at);
    await h.press(id, ownerAsk.id, "Approve");
    await until("the answer", () => said.length);
    expect(said[0]).toContain("its folder was replaced while the call waited, so nothing ran. This is not a denial.");
    expect(h.ran).toEqual([]);
  });
  test(kind + ": in a folder that the CLI does not name, the card says so, the call waits for its own answer, and no other call uses it", async () => {
    const said: string[] = [];
    const h = await host(async ({ name, step }: Turn) => {
      if (name !== "backend-lead") return;
      said.push(await step(kind, "first", null));
      said.push(await step(kind, "first", null));
    }, { holdMs: 40 });
    const id = begin(h), { ownerAsk } = await h.card(id);
    expect(ownerAsk.action).toContain("cwd: not known\n$ publish first");
    await Bun.sleep(150);
    expect(said).toEqual([]);
    await h.press(id, ownerAsk.id, "Approve");
    const second = await until("a card of its own", async () => { const t = await h.task(id); return t.ownerAsk && t.ownerAsk.id !== ownerAsk.id ? t.ownerAsk : undefined; });
    expect(said).toEqual(["ran"]);
    await h.press(id, second.id, "Deny");
    await until("the no", () => said.length === 2);
    expect(said[1]).toBe("Owner declined.");
    expect(h.ran).toEqual(["first"]);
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
    // The second job's prompt quotes the first one's wake, so only its last lines and the instructions say what this turn is.
    if (name !== "backend-lead" || t.prompt.split("\n").at(-2)?.startsWith(APPROVAL_ANSWER_LABEL)) return;
    const task = turnTask(t);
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

// Task 1257: a request made in a turn that no task started.
type Start = "its own wake-up" | "a board mention";
/** A host whose worker works without a task when `start` wakes it. `work` is that turn, and `later` every one after it. */
async function untasked(start: Start, work: (turn: Turn) => Promise<void>, o: { later?: (turn: Turn) => Promise<void>; lead?: (turn: Turn) => Promise<void>; holdMs?: number } = {}) {
  let phase: "job" | "ready" | "work" | "later" = "job", posted = false;
  const script = async (turn: Turn) => {
    const { name, json, task } = turn;
    if (name === "orchestrator") {
      if (start === "a board mention" && !posted) {
        posted = true;
        return void await json("factory_board_write", { action: "post", _intent: "ask", title: "The weekly note", text: "@backend-lead can you publish it?", topic: "ideas" });
      }
      return o.lead?.(turn);
    }
    if (name !== "backend-lead") return;
    if (phase === "job") {
      // A finished job leaves nothing behind that a later request could land on.
      if (start === "its own wake-up") await json("monitors", { action: "create", reason: "publish the weekly note", at: new Date(Date.now() + 2 * MIN).toISOString() });
      await json("factory_task_update", { task, status: "done", result: "Nothing to publish." });
      phase = "ready";
    } else if (phase === "ready") { phase = "work"; await work(turn); }
    else { phase = "later"; await o.later?.(turn); }
  };
  const h = await host(script, { ...(o.holdMs !== undefined ? { holdMs: o.holdMs } : {}) });
  const first = begin(h);
  await until("the first job", () => phase === "ready");
  await h.idle();
  if (start === "its own wake-up") h.roles.tick(Date.now() + 2 * MIN + 1000);
  else h.roles.ownerMessage(h.session("orchestrator"), owner, "Ask for the note.");
  await until("the turn without a task", () => phase === "work");
  const list = async () => ((await h.http("GET", h.base + "?scope=all")).json.tasks as Json[]).filter((t) => t.id !== first);
  return { h, script, list, needs: async () => (await list()).filter((t) => t.needsOwner),
    asked: () => until("the request", () => h.server.liveApprovals(owner)[0], 5000) };
}

for (const start of ["its own wake-up", "a board mention"] as const) for (const kind of ["claude", "codex", "lm"] as const)
  test("no task, " + start + ", " + kind + ": the request gets a card after two minutes, the coordinator hears once, and the task goes with the answer", async () => {
    for (const answer of ["Approve", "Deny"] as const) {
      const said: string[] = [];
      const { h, list, needs, asked } = await untasked(start, async ({ step }) => { said.push(await step(kind)); });
      const { id } = await asked();
      h.roles.tick(Date.now() + 1.9 * MIN);
      expect(await list()).toEqual([]);
      for (const m of [2.1, 2.2, 5, 30]) h.roles.tick(Date.now() + m * MIN);
      const [card, ...more] = await needs();
      expect(more).toEqual([]);
      expect(card).toMatchObject({ title: "Backend Lead asks for an approval", assignee: "backend-lead", status: "blocked", ownerAsk: { id, task: card.id, state: "open", worker: "backend-lead", answers: ["Approve", "Deny"] } });
      expect(card.ownerAsk.action).toContain(kind === "lm" ? 'publish\n{"what":"first"}' : "$ publish first");
      await until("the coordinator's wake", () => h.wakes("orchestrator", "approval_waiting").length);
      expect(await h.press(card.id, id, answer)).toMatchObject({ status: 200 });
      await h.idle();
      expect(h.ran).toEqual(answer === "Approve" ? ["first"] : []);
      expect(said).toEqual([answer === "Approve" ? "ran" : kind === "lm" ? expect.stringMatching(/^denied by user:owner/) : "Owner declined."]);
      const end = answer === "Approve" ? "The owner approved this call, and it went ahead." : "The owner said no to this call. It did not run.";
      expect(await h.task(card.id)).toMatchObject({ status: "done", needsOwner: false, message: { state: "done", text: end } });
      expect(h.queue.detail(card.id).result?.text).toBe(end);
      expect(h.wakes("orchestrator", "approval_waiting")).toHaveLength(1);
      expect(h.turns.filter((x) => x.name === "orchestrator" && x.prompt.includes("Worker approval waiting"))).toEqual([]);
      expect(live(h)).toBe(0);
      expect(h.errors).toEqual([]);
    }
  });

for (const restart of [false, true])
  test("no task: the call returns, the agent is free for a job, and a late yes" + (restart ? " after a host restart" : "") + " runs exactly that call once", async () => {
    const said: string[] = [], jobs: number[] = [];
    const later = async ({ wake, step, json, task }: Turn) => {
      if (wake?.reason !== "owner_answer") { jobs.push(task); return void await json("factory_task_update", { task, status: "done", result: "Done meanwhile." }); }
      if (said.length === 1) said.push(await step("claude"), await step("claude"));
    };
    const world = await untasked("its own wake-up", async ({ step }) => { said.push(await step("claude")); }, { later, holdMs: 40 });
    let { h } = world;
    const { needs } = world, { id } = await world.asked();
    await until("the call to return", () => said.length);
    expect(said[0]).toStartWith("waiting for the owner's approval: ");
    const [card] = await needs();
    expect(card).toMatchObject({ status: "blocked", ownerAsk: { id } });
    const job = begin(h);
    await until("the job", () => jobs.includes(job));
    if (restart) { await h.idle(); h.stop(); h = await host(world.script, { home: h.home, holdMs: 40 }); }
    expect(await h.task(card.id)).toMatchObject({ status: "blocked", needsOwner: true, ownerAsk: { id, action: card.ownerAsk.action } });
    expect(await h.press(card.id, id, "Approve")).toMatchObject({ status: 200 });
    await until("the repeated calls", () => said.length === 3);
    expect(said[1]).toBe("ran");
    // Once: the next one asks again, on the same card.
    expect(said[2]).toStartWith("waiting for the owner's approval: ");
    expect(h.ran).toEqual(["first"]);
    const again = await h.card(card.id);
    expect(again.ownerAsk.id).not.toBe(id);
    await h.press(card.id, again.ownerAsk.id, "Deny");
    await h.idle();
    h.roles.tick(Date.now());
    expect((await until("the end of the card", async () => { const t = await h.task(card.id); return t.status === "done" ? t : undefined; })).needsOwner).toBe(false);
    expect(live(h)).toBe(0);
    expect(h.errors).toEqual([]);
  });

test("no task at first: a request for a task that the turn took up goes on that task's card at once", async () => {
  const said: string[] = [];
  let own = 0;
  const { h, list, asked } = await untasked("its own wake-up", async ({ json, step }) => {
    own = (await json("factory_task_create", { title: "Publish the weekly note", text: "Publish it.", assignee: "backend-lead", ownerText: "The note goes out.", request: "own", _intent: "own idea" })).task.id;
    await json("factory_task_update", { task: own, status: "in_progress", _intent: "start" });
    said.push(await step("claude"));
    await json("factory_task_update", { task: own, status: "done", result: "Published.", _intent: "end" });
  });
  const { id } = await asked();
  expect(await h.card(own)).toMatchObject({ status: "in_progress", ownerAsk: { id } });
  expect((await list()).map((t) => t.id)).toEqual([own]);
  await h.press(own, id, "Approve");
  await h.idle();
  expect(said).toEqual(["ran"]);
  expect(await h.task(own)).toMatchObject({ status: "done", needsOwner: false });
  expect(h.queue.detail(own).result?.text).toBe("Published.");
  expect(h.errors).toEqual([]);
});

test("no task: a request answered in the open chat before two minutes adds nothing to the Queue", async () => {
  const said: string[] = [];
  const h = await host(async ({ name, step }) => { if (name === "backend-lead") said.push(await step("claude")); });
  h.roles.ownerMessage(h.session("backend-lead"), owner, "Publish the note.");
  const { id } = await until("the request", () => h.server.liveApprovals(owner)[0]);
  h.roles.tick(Date.now() + MIN);
  const before = (await h.http("GET", h.base + "?scope=all")).json.tasks.filter((t: Json) => t.tags.includes("approval"));
  expect((await h.http("POST", "/approvals/" + id + "/resolve", { resolution: "approved" })).status).toBe(200);
  await h.idle();
  for (const m of [2, 10]) h.roles.tick(Date.now() + m * MIN);
  expect([before, (await h.http("GET", h.base + "?scope=all")).json.tasks.filter((t: Json) => t.tags.includes("approval"))]).toEqual([[], []]);
  expect(said).toEqual(["ran"]);
  expect(live(h)).toBe(0);
});

test("no task: two requests at once share one task, each has its own answer, and a stopped turn closes what is open", async () => {
  const said: string[] = [];
  const { h, needs, asked } = await untasked("its own wake-up", async ({ step }) => {
    said.push(...await Promise.all([step("claude", "first"), step("claude", "second")]));
    said.push(await step("claude", "third"));
  });
  await asked();
  await until("both requests", () => live(h) === 2);
  h.roles.tick(Date.now() + 2.1 * MIN);
  const [card, ...more] = await needs();
  expect(more).toEqual([]);
  expect(h.queue.approvals.open(card.id)).toHaveLength(2);
  const [one, two] = h.queue.approvals.open(card.id);
  await h.press(card.id, one!.id, one!.action.includes("first") ? "Approve" : "Deny");
  await h.press(card.id, two!.id, two!.action.includes("first") ? "Approve" : "Deny");
  await until("the third request", () => live(h) === 1 && said.length === 2);
  expect(said).toEqual(["ran", "Owner declined."]);
  h.roles.tick(Date.now() + 2.1 * MIN);
  const [third] = await until("its card", async () => { const n = await needs(); return n.length ? n : undefined; });
  h.server.loopFor(h.session("backend-lead"))!.abort();
  await h.idle();
  h.roles.tick(Date.now());
  expect((await h.task(third.id)).needsOwner).toBe(false);
  expect(["done", "cancelled"]).toContain((await h.task(third.id)).status);
  expect(h.ran).toEqual(["first"]);
  expect(live(h)).toBe(0);
});

test("no task: the card's task is nobody's order and gives no rights of one", async () => {
  const { h, needs, asked } = await untasked("its own wake-up", async ({ step }) => { await step("claude"); });
  await asked();
  h.roles.tick(Date.now() + 2.1 * MIN);
  const [card] = await needs();
  expect(h.queue.isSelfStarted(card.id)).toBe(true);
  expect(h.queue.initiatorOf(card.id)?.initiator).toEqual({ kind: "user", id: "owner" });
  // Only the owner answers it.
  expect((await h.press(card.id, card.ownerAsk.id, "Approve", null)).status).toBe(401);
  expect(h.ran).toEqual([]);
  await h.press(card.id, card.ownerAsk.id, "Deny");
  await h.idle();
});

test("no task, at the two-minute mark: a yes just before or just after the card is made runs the call once", async () => {
  for (const first of ["answer", "card"] as const) {
    const said: string[] = [];
    const { h, list, asked } = await untasked("its own wake-up", async ({ step }) => { said.push(await step("claude")); });
    const { id } = await asked(), at = Date.now() + 2.1 * MIN;
    const yes = () => h.server.resolveApproval(id, owner, "approved");
    // Nothing runs in between: both happen before the waiting call goes on.
    if (first === "answer") { yes(); h.roles.tick(at); } else { h.roles.tick(at); yes(); }
    h.roles.tick(at + 1000);
    await h.idle();
    h.roles.tick(at + MIN);
    await h.idle();
    expect(h.ran).toEqual(["first"]);
    expect(said).toEqual(["ran"]);
    expect((await list()).map((t) => t.status)).toEqual(first === "answer" ? [] : ["done"]);
    expect(h.wakes("backend-lead", "owner_answer")).toEqual([]);
    expect(live(h)).toBe(0);
  }
});

test("no task: a yes that comes while the same turn goes on is used by the repeated call, once, and nobody is woken for it", async () => {
  const said: string[] = [];
  let goOn = () => {};
  const { h, needs, list, asked } = await untasked("its own wake-up", async ({ step }) => {
    said.push(await step("claude"));
    await new Promise<void>((resolve) => { goOn = resolve; });
    said.push(await step("claude"));
  }, { later: async ({ step }) => { said.push("again: " + await step("claude")); }, holdMs: 40 });
  const { id } = await asked();
  await until("the call to return", () => said.length);
  const [card] = await needs();
  await h.press(card.id, id, "Approve");
  goOn();
  await h.idle();
  h.roles.tick(Date.now());
  await h.idle();
  expect(said).toEqual([expect.stringMatching(/^waiting for the owner's approval: /), "ran"]);
  expect(h.ran).toEqual(["first"]);
  expect((await list()).map((t) => [t.id, t.status])).toEqual([[card.id, "done"]]);
  expect(live(h)).toBe(0);
});

test("no task: a check that asks for the same call again and again keeps one card, also after a restart", async () => {
  const said: string[] = [];
  let ready = false;
  const script = async ({ name, json, step, task }: Turn) => {
    if (name !== "backend-lead") return;
    if (ready) return void said.push(await step("claude"));
    await json("monitors", { action: "create", reason: "publish the note", every: "5m" });
    await json("factory_task_update", { task, status: "done", result: "Set." });
    ready = true;
  };
  let h = await host(script, { holdMs: 30 }), at = Date.now();
  begin(h);
  await until("the check", () => ready);
  await h.idle();
  for (let i = 1; i <= 6; i++) {
    if (i === 4) { h.stop(); h = await host(script, { home: h.home, holdMs: 30 }); }
    h.roles.tick(at += 5 * MIN + 1000);
    await until("turn " + i, () => said.length >= i);
    await h.idle();
  }
  const open = (await h.http("GET", h.base)).json.tasks as Json[];
  expect(open.filter((t) => t.needsOwner)).toHaveLength(1);
  expect(h.queue.approvals.open()).toHaveLength(1);
  expect(live(h)).toBe(1);
  expect(h.ran).toEqual([]);
});

test("no task: a host that stops in the first two minutes leaves one request, and one card later", async () => {
  const script = async ({ name, json, step, task }: Turn) => {
    if (name !== "backend-lead") return;
    if (ready) return void await step("claude");
    await json("monitors", { action: "create", reason: "publish the note", at: new Date(Date.now() + 2 * MIN).toISOString() });
    await json("factory_task_update", { task, status: "done", result: "Set." });
    ready = true;
  };
  let ready = false, h = await host(script);
  begin(h);
  await until("the wake-up", () => ready);
  await h.idle();
  h.roles.tick(Date.now() + 2 * MIN + 1000);
  const before = await until("the request", () => h.server.liveApprovals(owner)[0]);
  h.stop();
  h = await host(script, { home: h.home });
  h.roles.tick(Date.now());
  const after = await until("the request again", () => h.server.liveApprovals(owner)[0], 5000);
  expect(after.id).not.toBe(before.id);
  expect(live(h)).toBe(1);
  h.roles.tick(Date.now() + 2.1 * MIN);
  expect(h.queue.approvals.open().map((a) => a.id)).toEqual([after.id]);
  expect((await h.http("POST", "/approvals/" + before.id + "/resolve", { resolution: "approved" })).status).not.toBe(200);
  expect(h.ran).toEqual([]);
});

test("no task: the coordinator's own request gets a card too, and nobody is woken about it", async () => {
  const said: string[] = [];
  const h = await host(async ({ name, step, wake }) => { if (name === "orchestrator" && !wake) said.push(await step("claude")); });
  h.roles.ownerMessage(h.session("orchestrator"), owner, "Publish the note.");
  const { id } = await until("the request", () => h.server.liveApprovals(owner)[0]);
  for (const m of [2.1, 3, 9]) h.roles.tick(Date.now() + m * MIN);
  const [a] = h.queue.approvals.open();
  expect(a).toMatchObject({ id, worker: "orchestrator" });
  await h.press(a!.task, id, "Approve");
  await h.idle();
  expect(said).toEqual(["ran"]);
  expect(h.turns).toHaveLength(1);
  expect((await h.task(a!.task)).status).toBe("done");
});

for (const kind of ["claude", "lm"] as const)
  test(kind + ": when someone closes the task under a waiting call, the agent is not told that the owner said no", async () => {
    const said: string[] = [];
    const { h, needs, asked } = await untasked("its own wake-up", async ({ step }) => { said.push(await step(kind)); });
    await asked();
    h.roles.tick(Date.now() + 2.1 * MIN);
    const [card] = await needs();
    h.queue.update({ kind: "agent", id: "orchestrator" }, card.id, { status: "cancelled" });
    h.roles.tick(Date.now());
    await h.idle();
    expect(said).toEqual([expect.stringMatching(/^error: nobody answered, .* This is not a denial\./)]);
    expect(h.ran).toEqual([]);
    expect(live(h)).toBe(0);
  });

test("no task: a teammate who reads the Queue sees neither the command nor the request", async () => {
  const { h, needs, asked } = await untasked("its own wake-up", async ({ step }) => { await step("claude", "the-secret-name"); });
  const { enrollmentToken } = h.team.setMember(owner, h.roles.teamScope()!.factory, "kabir", "user");
  const token = (await h.http("POST", "/auth", { identityToken: enrollmentToken }, null)).json.token as string;
  expect(token).toBeString();
  await asked();
  h.roles.tick(Date.now() + 2.1 * MIN);
  const [card] = await needs();
  const read = async () => JSON.stringify([await h.http("GET", h.base + "?scope=all", undefined, token), await h.http("GET", h.base + "/" + card.id, undefined, token)]);
  expect(await read()).toContain('"id":' + card.id);
  expect(await read()).toContain("Backend Lead asks for an approval");
  expect(await read()).not.toContain("the-secret-name");
  await h.press(card.id, card.ownerAsk.id, "Approve");
  await h.idle();
  expect(await read()).not.toContain("the-secret-name");
});

test("no task: a request of an agent that is gone closes with its task, and a yes that the agent leaves unused ends it too", async () => {
  for (const gone of [true, false]) {
    const said: string[] = [];
    const { h, needs, asked } = await untasked("its own wake-up", async ({ step }) => { said.push(await step("claude")); }, { holdMs: 40 });
    const { id } = await asked();
    await until("the call to return", () => said.length);
    await h.idle();
    const [card] = await needs();
    if (gone) (h.roles as Json).dropFactoryMember("backend-lead");
    else { await h.press(card.id, id, "Approve"); await until("the wake", () => h.wakes("backend-lead", "owner_answer").length); await h.idle(); }
    h.roles.tick(Date.now());
    expect((await h.task(card.id))).toMatchObject({ status: gone ? "cancelled" : "done", needsOwner: false });
    expect(h.queue.detail(card.id).result?.text).toContain(gone ? "ended before the owner answered" : "did not make it");
    expect(live(h)).toBe(0);
    expect(h.ran).toEqual([]);
  }
});

// ---- An owner's answer is the next input its worker gets (task 1301) ----

const ASKS = {
  "a step": { file: { action: "Publish the report", changes: "Everyone can read it", canUndo: false }, label: ANSWER_LABEL, answer: "Approve", decision: "approved" },
  "a question": { file: { question: "Which name should it have?", answers: ["Blue", "Green"], forOwner: "It is the name of your product." }, label: CHOICE_LABEL, answer: "Blue", decision: "chose" },
  "a tool call": { file: undefined, label: APPROVAL_ANSWER_LABEL, answer: "Approve", decision: "approved" },
} as const;
const everyAnswer = (text: string) => text.split("\n").flatMap((l) => [ANSWER_LABEL, CHOICE_LABEL, APPROVAL_ANSWER_LABEL].flatMap((label) =>
  l.startsWith(label) ? [JSON.parse(l.slice(label.length)).ownerAnswer as Json] : []));
/** backend-lead asks the owner on its first job, and holds any job for as long as the test says. `got` is each input it had, in
 *  order: "job 1", "answer to 1", and "+" in front of what joined a running turn. */
async function asksOwner(what: keyof typeof ASKS, o: { machine?: { memory: number }; stays?: boolean } = {}) {
  const got: string[] = [], answers: Json[] = [], holds = new Map<number, Promise<void>>(), free = new Map<number, () => void>();
  let asked: number | undefined;
  const hold = (task: number) => { holds.set(task, new Promise((r) => free.set(task, r))); };
  const script = async ({ name, t, step, call, json, steered }: Turn) => {
    // A stand-in gets the history as text, so only the last wake of a turn that a wake started is its own.
    const at = t.prompt.lastIndexOf(WAKE), on = t.prompt.lastIndexOf("cut off your last turn") > at;
    const own = t.wake && !on ? t.prompt.slice(at) : "", wake = wakeIn(own);
    const task = wake?.task ?? turnTask(t);
    const wait = () => Promise.race([holds.get(task), new Promise((r) => t.signal.addEventListener("abort", r, { once: true }))]);
    if (name === "frontend-lead") return void await wait();
    if (name !== "backend-lead") return;
    const heard = everyAnswer(own);
    answers.push(...heard);
    got.push((heard.length ? "answer to " : on ? "goes on with " : "job ") + task);
    if (!heard.length && asked === undefined) {
      asked = task;
      const { file } = ASKS[what];
      if (file) await json("factory_ask_owner", { task, ...file, request: "ask" }); else await step("claude");
      if (!o.stays) return;
    }
    await wait();
    // The next point at which a turn takes what arrived meanwhile.
    await call("factory_inbox", {});
    const joined = steered.flatMap(everyAnswer);
    answers.push(...joined);
    got.push(...joined.map((a) => "+answer to " + a.task));
    if (joined.length) await wait();
    if (!t.signal.aborted && asked !== task || joined.length) await json("factory_task_update", { task, status: "done", result: "Done" });
  };
  const start = (home?: string) => host(script, { holdMs: 30, ...(home ? { home } : {}), ...(o.machine ? { machine: o.machine } : {}) });
  let h = await start();
  const give = (assignee = "backend-lead") => { const { id } = h.queue.create(owner, { text: "Do it", assignee, source: "api", deliver: true }).task; h.roles.tick(Date.now()); return id; };
  return { got, answers, hold, give, free: (task: number) => { holds.delete(task); free.get(task)!(); }, get h() { return h; },
    restart: async () => { h.stop(); h = await start(h.home); h.roles.tick(Date.now()); },
    /** Time for anything that would start to start. */
    settle: async () => { for (let i = 0; i < 4; i++) { h.roles.tick(Date.now()); await Bun.sleep(15); } },
    press: async (id: number) => { const { ownerAsk } = await h.card(id); expect(await h.press(id, ownerAsk.id, ASKS[what].answer)).toMatchObject({ status: 200 }); return ownerAsk.id as string; } };
}

for (const what of ["a step", "a question", "a tool call"] as const) {
  test("the answer to " + what + " starts the next turn, before older jobs and although the computer is full", async () => {
    const machine = { memory: 20 }, a = await asksOwner(what, { machine });
    const other = a.give("frontend-lead");
    a.hold(other);
    const id = a.give();
    await a.h.card(id);
    await until("the end of the turn that asked", () => (a.h.roles.manage("list_agents", {}) as Json[]).find((j) => j.name === "backend-lead")?.running === false);
    machine.memory = 95;
    await a.settle();
    const older = [a.give(), a.give(), a.give()];
    await a.settle();
    expect(a.got).toEqual(["job " + id]);
    const ask = await a.press(id);
    await until("the answer", () => a.got.length > 1);
    await a.settle();
    // The others still wait for room.
    expect(a.got).toEqual(["job " + id, "answer to " + id]);
    expect(a.answers).toEqual([expect.objectContaining({ ask, decision: ASKS[what].decision })]);
    machine.memory = 20;
    await a.settle();
    await until("the older jobs", () => a.got.length === 5);
    expect(a.got.slice(2)).toEqual(older.map((t) => "job " + t));
    a.free(other);
    await a.h.idle();
    expect(a.answers).toHaveLength(1);
    expect(a.h.errors).toEqual([]);
  });

  test("the answer to " + what + " does not join a turn on another task. It comes right after it, before older jobs", async () => {
    const a = await asksOwner(what), id = a.give();
    await a.h.card(id);
    await a.h.idle();
    const running = a.h.queue.create(owner, { text: "Do it", assignee: "backend-lead", source: "api", deliver: true }).task.id;
    a.hold(running);
    a.h.roles.tick(Date.now());
    await until("the other task's turn", () => a.got.includes("job " + running));
    const older = [a.give(), a.give()];
    await a.press(id);
    await a.settle();
    a.free(running);
    await until("every turn", () => a.got.length === 5);
    expect(a.got).toEqual(["job " + id, "job " + running, "answer to " + id, ...older.map((t) => "job " + t)]);
    await a.h.idle();
    expect(a.answers).toHaveLength(1);
    expect(a.h.errors).toEqual([]);
  });

  test("the answer to " + what + " joins the turn that still works on its task, once, although older jobs wait", async () => {
    const a = await asksOwner(what, { stays: true }), id = a.h.job();
    a.hold(id);
    a.h.roles.tick(Date.now());
    await a.h.card(id);
    // The tool call returns first, so that its turn goes on without the answer.
    if (what === "a tool call") await until("the call to return", () => a.h.server.liveApprovals(owner).every((x) => !a.h.server.approvalHeld(x.id)));
    const older = a.give();
    const ask = await a.press(id);
    a.free(id);
    await until("the older job", () => a.got.includes("job " + older));
    await a.h.idle();
    expect(a.got).toEqual(["job " + id, "+answer to " + id, "job " + older]);
    expect(a.answers).toEqual([expect.objectContaining({ ask, decision: ASKS[what].decision })]);
    a.h.roles.tick(Date.now());
    await a.h.idle();
    expect(a.answers).toHaveLength(1);
    expect(a.h.errors).toEqual([]);
  });

  test("the answer to " + what + " that waits while the host restarts comes once, right after the work that was cut off", async () => {
    const a = await asksOwner(what), id = a.give();
    await a.h.card(id);
    await a.h.idle();
    const running = a.h.queue.create(owner, { text: "Do it", assignee: "backend-lead", source: "api", deliver: true }).task.id;
    a.hold(running);
    a.h.roles.tick(Date.now());
    await until("the other task's turn", () => a.got.includes("job " + running));
    const older = a.give();
    const ask = await a.press(id);
    await a.restart();
    await until("the work to go on", () => a.got.includes("goes on with " + running));
    a.free(running);
    await until("every turn", () => a.got.length === 5);
    expect(a.got).toEqual(["job " + id, "job " + running, "goes on with " + running, "answer to " + id, "job " + older]);
    await a.h.idle();
    await a.restart();
    await a.settle();
    expect(a.got).toHaveLength(5);
    expect(a.answers).toEqual([expect.objectContaining({ ask })]);
    expect(a.answers[0].again).toBeUndefined();
  });

  test("the answer to " + what + " that joined a turn is not lost with it: after a restart it comes once more, with the note", async () => {
    const a = await asksOwner(what, { stays: true }), id = a.h.job();
    a.hold(id);
    a.h.roles.tick(Date.now());
    await a.h.card(id);
    if (what === "a tool call") await until("the call to return", () => a.h.server.liveApprovals(owner).every((x) => !a.h.server.approvalHeld(x.id)));
    const ask = await a.press(id);
    a.free(id);
    a.hold(id);
    await until("the answer in the turn", () => a.answers.length === 1);
    await a.restart();
    a.free(id);
    await until("the answer again", () => a.answers.length === 2);
    await a.h.idle();
    expect(a.answers[0].again).toBeUndefined();
    expect(a.answers[1]).toMatchObject({ ask, again: expect.stringContaining("do not do the step twice") });
    // It is over now, whatever restarts.
    await a.restart();
    await a.settle();
    expect(a.answers).toHaveLength(2);
    expect(await a.h.task(id)).toMatchObject({ needsOwner: false });
  });

  test("the answer to " + what + " that joined a turn is over when the owner stops that turn", async () => {
    const a = await asksOwner(what, { stays: true }), id = a.h.job();
    a.hold(id);
    a.h.roles.tick(Date.now());
    await a.h.card(id);
    if (what === "a tool call") await until("the call to return", () => a.h.server.liveApprovals(owner).every((x) => !a.h.server.approvalHeld(x.id)));
    await a.press(id);
    a.free(id);
    a.hold(id);
    await until("the answer in the turn", () => a.answers.length === 1);
    a.h.server.loopFor(a.h.session("backend-lead"))!.abort();
    await a.h.idle();
    await a.restart();
    await a.settle();
    expect(a.answers).toHaveLength(1);
    expect(await a.h.task(id)).toMatchObject({ needsOwner: false });
  });
}

test("an answer that a surviving Claude Code read after its host was killed comes back with the note, and one it did not read comes as new", async () => {
  for (const read of [true, false]) {
    const id = "00000000-0000-4000-8000-000000001301", answers: Json[] = [];
    let given = false, stay = true;
    const script = async ({ name, t, json, task }: Turn) => {
      if (name !== "backend-lead") return;
      if (stay) {
        await json("factory_ask_owner", { task, ...ASKS["a step"].file, request: "ask" });
        // It gets the answer, and the host is gone before it hears that the answer was read.
        await until("the answer", () => { const batch = t.previewSteering!(); batch?.offer!(JSON.stringify({ id, session: "s1", dir: h.home })); return given = !!batch; }, 5000);
        return new Promise<void>(() => {});
      }
      await json("factory_inbox", {});
      answers.push(...everyAnswer(t.prompt));
    };
    let h = await host(async (turn) => { await script(turn); answers.push(...turn.steered.flatMap(everyAnswer)); });
    const job = begin(h), { ownerAsk } = await h.card(job);
    await h.press(job, ownerAsk.id, "Approve");
    await until("the answer to be given", () => given);
    h.stop();
    mkdirSync(join(h.home, "projects", "p"), { recursive: true });
    writeFileSync(join(h.home, "projects", "p", "s1.jsonl"), JSON.stringify({ type: "queue-operation", operation: "enqueue", id }) + "\n" + (read ? JSON.stringify({ type: "user", uuid: id }) + "\n" : ""));
    stay = false;
    h = await host(async (turn) => { await script(turn); answers.push(...turn.steered.flatMap(everyAnswer)); }, { home: h.home });
    h.roles.tick(Date.now());
    await until("the answer after the restart", () => answers.length);
    await h.idle();
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ ask: ownerAsk.id, decision: "approved" });
    if (read) expect(answers[0].again).toContain("do not do the step twice"); else expect(answers[0].again).toBeUndefined();
  }
});
