// The chat_link tool (task 645): its rules on their own, then through a real throwaway host with a fake model.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager, lmLink, withoutLinks,
  type Adapter, type Attempt, type Pool, type Principal, type ToolCtx,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { WORKER_NAMES } from "../../core/src/factory/names";
import { chatLink, type ChatView } from "../src/chatLink";
import { factoryCommand } from "../src/factoryInit";
import { Roles } from "../src/roles";
import { renderMarkdown } from "../src/ui";

const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
const owner: Principal = { kind: "user", id: "pat-laptop", name: "pat-laptop" };

const view: ChatView = {
  chats: [
    { agent: "orchestrator", session: "01A", name: "Orchestrator" },
    { agent: "docs", session: "01B", name: "Docs lead" },
    { agent: "worker-1", session: "01C", name: "Heron" },
    { agent: "worker-2", session: "01D", name: "Twin" },
    { agent: "worker-3", session: "01E", name: "Twin" },
  ],
  retired: (id) => id === "old-docs",
  worker: (task) => ({ 7: "worker-1", 8: null, 9: "old-docs" } as Record<number, string | null>)[task],
};

test("an id, a full agentId, a name in any letter case or a task number finds the chat", () => {
  for (const agent of ["worker-1", "01C", "Heron", "  heRON "])
    expect(chatLink({ agent }, view)).toBe("[Heron](lm:chat/01C)");
  expect(chatLink({ agent: "docs lead" }, view)).toBe("[Docs lead](lm:chat/01B)");
  expect(chatLink({ task: 7 }, view)).toBe("[Heron](lm:chat/01C)");
  expect(chatLink({ task: 8, card: true }, view)).toBe("[Task #8](lm:task/8)");
});

test("an unknown, retired or ambiguous target is an error that says what to do", () => {
  const refused = (input: object) => { try { return "LINK " + chatLink(input, view); } catch (e) { return (e as Error).message; } };
  expect(refused({ agent: "nobody" })).toBe('No agent here is called "nobody". list_agents shows them.');
  expect(refused({ agent: "old-docs" })).toBe("old-docs is retired. Its chat can't be opened.");
  expect(refused({ agent: "Twin" })).toBe('"Twin" fits 2 agents: worker-2, worker-3. Pass the id of one.');
  expect(refused({ task: 8 })).toBe("Task #8 has no worker, so it has no chat. With card: true you can link its Queue card.");
  expect(refused({ task: 9 })).toBe("Task #9 belongs to old-docs, which is retired. Its chat can't be opened.");
  expect(refused({ task: 10 })).toBe("Task #10 not found");
  expect(refused({ task: 10, card: true })).toBe("Task #10 not found");
  for (const input of [{}, { agent: "docs", task: 7 }, { task: "7" }, { task: 0 }, { agent: " " }, { agent: 5 }, { agent: "docs", card: true }])
    expect(refused(input)).not.toStartWith("LINK");
});

test("a name with Markdown in it stays one link, and becomes plain words where no link can be", () => {
  const name = "Fix [urgent] `a_b` *now* | R&amp;D <b> \\ end";
  const link = lmLink("chat", "01C", name + "\n");
  expect(withoutLinks("Reply to " + link + ". Then wait.")).toBe("Reply to " + name + ". Then wait.");
  // A model that drops the escapes still leaves a link.
  expect(withoutLinks("Reply to [Fix [urgent] it](lm:chat/01C)")).toBe("Reply to Fix [urgent] it");
  for (const text of ["[site](https://example.com)", "[x](lm:other/1)", "a](lm:chat/1)", "[x](lm:chat/a b)"]) expect(withoutLinks(text)).toBe(text);
  expect(renderMarkdown("- Reply to " + lmLink("chat", "01C", "Fix it"))).toContain("Reply to Fix it");
});

const pool: Pool = { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; }, limits() { return undefined; }, record() {} };
type Call = (tool: string, input: object) => Promise<string>;
type Script = (name: string, t: Attempt, call: Call) => Promise<void>;
async function host(script: Script, unattended = false) {
  const home = mkdtempSync(join(tmpdir(), "lm-chat-link-")), cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { parallelWorkers: 8, unattended });
  roles.allowMembers((p) => p.id === "teammate", () => true);
  const tools: Record<string, string[]> = {}, instructions: Record<string, string> = {};
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId, l, broker, awaitApproval) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) {
        tools[role.name] = t.tools.map((x) => x.name);
        instructions[role.name] = t.instructions;
        await script(role.name, t, (tool, input) => t.call({ id: crypto.randomUUID(), tool, input }));
        t.text("done");
        return { outcome: "end", session: "native-" + role.name };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: "claude" },
        adapters: { claude: adapter, codex: adapter }, pool });
      return new AgentLoop({
        ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name },
        provider: { id: engine.id, authorize: (a: Principal) => engine.authorize(a), run: (r: Parameters<AutoEngine["run"]>[0]) => engine.run(r) },
        tools: role.tools, roleInstructions: role.instructions, turnPolicy: role.turnPolicy, owner, onApprovalNeeded: awaitApproval,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      });
    },
  });
  server.start();
  ledger.subscribe((evt) => server.broadcast(evt));
  roles.bind(server, 0, false);
  const until = async (done: () => unknown) => {
    for (let i = 0; i < 1000; i++) { if (done()) return; await Bun.sleep(5); }
    throw new Error("timed out");
  };
  const session = (name: string) => roles.sessions.get(name)!;
  return {
    roles, tools, instructions, session, queue: roles.taskHost()!.queue,
    idle: () => until(() => (roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every((j) => !j.running && !j.queued)),
    called: (id: string) => (roles.manage("list_agents", {}) as { name: string; label: string }[]).find((a) => a.name === id)!.label,
    say: (name: string, text: string) => roles.ownerMessage(session(name), owner, text),
    /** The tool as the agent has it, called for the person who wrote to it. */
    link: async (name: string, author: Principal, input: object) => {
      try { return await roles.forSession(session(name))!.tools.find((t) => t.spec.name === "chat_link")!.run(input, { sessionId: session(name), author } as ToolCtx); }
      catch (e) { return "error: " + (e as Error).message; }
    },
    close() { server.stop(); roles.stop(); ledger.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("a coordinator links a worker by its lasting name on the owner's turn and in a Queue turn, whatever its job is called", async () => {
  const answers: string[] = [];
  let dispatched: { worker: string; task: number } | undefined;
  const h = await host(async (name, t, call) => {
    if (name === "orchestrator" && t.prompt.includes("Hand it out")) {
      const r = JSON.parse(await call("factory_dispatch", { request: "one", jobs: [{ title: "Fix the login page", outcome: "Fix it", history: "-",
        coordination: "-", verify: "-", candidates: [] }] }));
      dispatched = r.assignments[0];
      answers.push(await call("chat_link", { task: dispatched!.task }));
    }
    if (name === "orchestrator" && t.prompt.includes("queueWake")) answers.push(await call("chat_link", { agent: dispatched!.worker }));
    if (name.startsWith("worker-")) await call("factory_task_update", { task: dispatched!.task, status: "blocked", note: "Which color?" });
  });
  try {
    await h.say("orchestrator", "Hand it out");
    await h.idle();
    const { worker, task } = dispatched!;
    const name = h.called(worker);
    expect(WORKER_NAMES).toContain(name);
    const link = "[" + name + "](lm:chat/" + h.session(worker) + ")";
    expect(answers.length).toBeGreaterThanOrEqual(2);
    expect(new Set(answers)).toEqual(new Set([link]));
    expect(h.instructions[worker]).toContain("link it with chat_link");
    expect(h.tools[worker]).toContain("chat_link");
    // A new title for the job changes nothing, and the title is not a name.
    h.queue.update(owner, task, { title: "Fix the sign-up page" });
    expect(await h.link("frontend-lead", owner, { agent: name.toLowerCase() })).toBe(link);
    expect(await h.link("frontend-lead", owner, { agent: "Fix the sign-up page" })).toStartWith("error: No agent here is called");
    // A standing agent is called by its own name.
    const lead = h.called("backend-lead");
    expect(lead).not.toBe("backend-lead");
    expect(await h.link(worker, owner, { agent: "backend-lead" })).toBe("[" + lead + "](lm:chat/" + h.session("backend-lead") + ")");
    // Text cut to one line has the words, not half a link.
    h.queue.update({ kind: "agent", id: worker }, task, { status: "in_progress" });
    h.queue.update({ kind: "agent", id: worker }, task, { status: "blocked", note: "Waiting for " + link + ". More below." });
    expect(h.queue.get(task).blocker).toBe("Waiting for " + name + ".");
  } finally { h.close(); }
});

test("a teammate's turn links every job of the project, and their list of agents has no job title", async () => {
  let worker = "", task = 0;
  const h = await host(async (name, t, call) => {
    if (name !== "orchestrator" || !t.prompt.includes("Hand it out")) return;
    const r = JSON.parse(await call("factory_dispatch", { request: "one", jobs: [{ title: "Prepare the layoffs", outcome: "x", history: "-",
      coordination: "-", verify: "-", candidates: [] }] }));
    ({ worker, task } = r.assignments[0]);
  });
  try {
    await h.say("orchestrator", "Hand it out");
    await h.idle();
    const teammate: Principal = { kind: "user", id: "teammate", name: "Teammate" };
    const name = h.called(worker), link = "[" + name + "](lm:chat/" + h.session(worker) + ")";
    expect(await h.link("orchestrator", owner, { task })).toBe(link);
    expect(await h.link("orchestrator", teammate, { task })).toBe(link);
    expect(await h.link("orchestrator", teammate, { task, card: true })).toBe(await h.link("orchestrator", owner, { task, card: true }));
    expect(await h.link("orchestrator", teammate, { task: task + 100 })).toBe("error: Task #" + (task + 100) + " not found");
    expect(await h.link("orchestrator", teammate, { agent: "Prepare the layoffs" })).toStartWith("error: No agent here is called");
    const seen = h.roles.memberAgents(teammate)!.find((a) => a.name === worker)!;
    expect(seen.label).toBe(name);
    expect(JSON.stringify(seen)).not.toContain("layoffs");
    for (const agent of [worker, name]) expect(await h.link("orchestrator", teammate, { agent })).toBe(link);
  } finally { h.close(); }
});

test("a retired agent has no link, and an unattended run has no tool", async () => {
  const h = await host(async (name, t, call) => {
    if (name !== "orchestrator") return;
    if (t.prompt.includes("Add one")) await call("factory_spawn", { id: "seo", name: "SEO", instructions: "Look after search." });
    if (t.prompt.includes("End it")) await call("factory_retire", { id: "seo", reason: "done" });
  });
  try {
    await h.say("orchestrator", "Add one");
    await h.idle();
    expect(await h.link("orchestrator", owner, { agent: "SEO" })).toBe("[SEO](lm:chat/" + h.session("seo") + ")");
    await h.say("orchestrator", "End it");
    await h.idle();
    expect(await h.link("orchestrator", owner, { agent: "seo" })).toBe("error: seo is retired. Its chat can't be opened.");
  } finally { h.close(); }
  const quiet = await host(async () => {}, true);
  try {
    await quiet.say("orchestrator", "Hello");
    await quiet.idle();
    expect(quiet.tools.orchestrator).not.toContain("chat_link");
    expect(quiet.instructions.orchestrator).not.toContain("chat_link");
  } finally { quiet.close(); }
});
