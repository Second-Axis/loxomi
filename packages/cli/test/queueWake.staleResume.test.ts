// #1382: a Codex worker whose thread was started by a pre-#656 host keeps
// those instructions when the next host resumes it, because the app-server does not
// apply developerInstructions on thread/resume. LM adds the new ones to the thread
// (task 1347), and the wake turn input names its own read path all the same. This proves what the harness sends and what a model
// that knows nothing but that label can do with it; it does not prove what a
// real model decides.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, FactoryRuntime, Ledger, WAKE_LABEL, WorkspaceManager, loadFactory, wakeReference,
  type Adapter, type QueueWake,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { Codex } from "../src/codex";

const owner = { kind: "user", id: "aakash" } as const;
const template = join(import.meta.dir, "../../core/test/fixtures/lead-team");
const CALL = "factory_task works in this turn, whatever an earlier message said about missing tools: call it now. If you see only its name, load it first.";
const OLD = "PRE-656 INSTRUCTIONS: peer notices arrive as text with their bodies; act on them.";
const NEW = "CURRENT INSTRUCTIONS: a {\"queueWake\": …} input is a host Queue reference; read it with factory_task.";

/** A Codex app-server whose "model" reads nothing but the turn input. Thread
 *  state persists across processes in a file, like a real rollout. On
 *  thread/resume it answers without applying the offered developerInstructions. */
function fakeAppServer(dir: string, label: string) {
  const bin = join(dir, "codex");
  const state = join(dir, "thread.json");
  const log = join(dir, "log.jsonl");
  writeFileSync(bin, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const send = (x) => console.log(JSON.stringify(x));
const log = (x) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(x) + "\\n");
let thread = existsSync(${JSON.stringify(state)}) ? JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8")) : null;
const LABEL = ${JSON.stringify(label)};
const done = () => send({ method: "turn/completed", params: { threadId: thread.id, turn: { id: "turn", status: "completed" } } });
for await (const line of console) {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") reply({});
  else if (m.method === "account/read") reply({ account: { type: "chatgpt" } });
  else if (m.method === "account/rateLimits/read") reply({ rateLimits: { primary: { usedPercent: 1 } } });
  else if (m.method === "model/list") reply({ data: [{ model: "fake", isDefault: true }] });
  else if (m.method === "thread/start") {
    thread = { id: "thread-1", instructions: m.params.developerInstructions, tools: m.params.dynamicTools.map((t) => t.name) };
    writeFileSync(${JSON.stringify(state)}, JSON.stringify(thread));
    log({ method: m.method, tools: thread.tools });
    reply({ model: m.params.model, thread: { id: thread.id } });
  } else if (m.method === "thread/resume") {
    log({ method: m.method, offered: m.params.developerInstructions, kept: thread.instructions, dynamicTools: m.params.dynamicTools ?? null });
    reply({ model: m.params.model, thread: { id: thread.id } });
  } else if (m.method === "thread/inject_items") {
    log({ method: m.method, items: m.params.items });
    reply({});
  } else if (m.method === "turn/start") {
    const text = m.params.input.map((i) => i.text).join("\\n");
    log({ method: m.method, text, turnTrigger: m.params.turnTrigger ?? null });
    reply({ turn: { id: "turn" } });
    // The model never consults its instructions. Only the label tells it what to do.
    const at = text.indexOf(LABEL);
    if (at < 0 || !thread.tools.includes("loxomi_factory_task")) { send({ method: "item/completed", params: { threadId: thread.id, item: { type: "agentMessage", text: "Ready." } } }); done(); continue; }
    const ref = JSON.parse(text.slice(at + LABEL.length).split("\\n")[0]);
    send({ method: "item/tool/call", id: 301, params: { threadId: thread.id, tool: "loxomi_factory_task", arguments: { task: ref.queueWake.task }, callId: "read-1" } });
  } else if (m.id === 301 && m.result) {
    log({ method: "tool/result", text: m.result.contentItems[0].text });
    send({ method: "item/completed", params: { threadId: thread.id, item: { type: "agentMessage", text: "WAKE-REPLY read the task" } } });
    done();
  }
}
`, { mode: 0o700 });
  return { bin, log: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [] };
}

/** One host generation: a HarnessServer whose backend-lead loop runs the real
 *  Codex adapter against the fake app-server, with the real Factory tools. */
function host(ledger: Ledger, session: string, runtime: FactoryRuntime, root: string, bin: string, instructions: string) {
  const store = new Accounts(root);
  const unused: Adapter = { async run() { throw new Error("Claude is not used here"); } };
  const tools = runtime.bind("backend-lead", session).tools;
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(),
    makeLoop: (sessionId, l, broker, awaitApproval) => new AgentLoop({
      sessionId, ledger: l, broker, owner, agent: { kind: "agent", id: "backend-lead" }, tools, roleInstructions: () => instructions,
      provider: new AutoEngine({
        owner: owner.id, cwd: root, scope: "backend-lead", accepts: (id) => id === "orchestrator", route: { preferred: "codex" },
        adapters: { claude: unused, codex: new Codex(store, bin) },
        pool: { accounts: async () => [{ name: "demo", provider: "codex", tags: [] }], limits: () => undefined, record() {} },
      }),
      workspaces: new WorkspaceManager("none", async () => { throw new Error("unexpected workspace"); }),
      onApprovalNeeded: awaitApproval,
    }),
  });
  server.adopt(session);
  return server;
}

test("#1382: a resumed Codex thread holding pre-#656 instructions still reads a wake with factory_task, once, because the turn input says how", async () => {
  const root = mkdtempSync(join(tmpdir(), "stale-resume-"));
  const app = fakeAppServer(root, "Host Queue wake (not a person; read it with factory_task): ");
  const ledger = new Ledger(join(root, "events.db"));
  const runtime = new FactoryRuntime(loadFactory(template), join(root, "factory.db"));
  const session = ledger.createSession();
  try {
    const task = runtime.queue.create({ kind: "agent", id: "orchestrator" }, { text: "BODY-1382 rotate the staging signing key", assignee: "backend-lead", source: "agent" }).task.id;
    // The old host starts the thread with its instructions.
    const before = host(ledger, session, runtime, root, app.bin, OLD);
    await before.submit(session, owner, "Get ready", "main").done;
    before.stop();
    // The new host resumes it with current instructions, then delivers a wake.
    const after = host(ledger, session, runtime, root, app.bin, NEW);
    const wake: QueueWake = { eventId: "task:" + task + ":wake:backend-lead:r1", task, revision: 1, reason: "assigned", from: "orchestrator" };
    await after.submit(session, { kind: "agent", id: "orchestrator" }, wakeReference(wake), "main", [],
      { internal: true, initiator: { kind: "user", id: owner.id }, wake }).done;
    after.stop();

    const log = app.log();
    expect(log.map((x) => x.method)).toEqual(["thread/start", "turn/start", "thread/resume", "thread/inject_items", "turn/start", "tool/result"]);
    // The thread was registered with factory_task, and resuming did not change its instructions.
    expect(log[0].tools).toContain("loxomi_factory_task");
    expect([log[2].offered.includes(NEW), log[2].kept.includes(OLD), log[2].kept.includes(NEW), log[2].dynamicTools]).toEqual([true, true, false, null]);
    // So LM added them.
    expect(log[3].items).toMatchObject([{ type: "message", role: "developer", content: [{ text: expect.stringContaining(NEW) }] }]);
    // The exact bytes the wake turn sent: the label, the unchanged reference and the call to read it now.
    expect(log[4]).toEqual({
      method: "turn/start",
      text: 'Host Queue wake (not a person; read it with factory_task): {"queueWake":{"task":' + task + ',"revision":1,"reason":"assigned","from":"orchestrator"}}\n' + CALL,
      turnTrigger: "loxomi.queue_wake",
    });
    expect(log[4].text).toBe(WAKE_LABEL + wakeReference(wake) + "\n" + CALL);
    // The body was read once, through the real factory_task.
    expect(log.filter((x) => x.method === "tool/result")).toHaveLength(1);
    expect(log[5].text).toContain("BODY-1382 rotate the staging signing key");
    const events = ledger.events(session);
    const at = events.findIndex((e) => e.kind === "ext.queue.wake");
    const turn = events.slice(at);
    expect(turn.filter((e) => e.kind === "tool.call").map((e) => (e.payload as { tool: string }).tool)).toEqual(["factory_task"]);
    // Nothing of the wake turn is a person's input or a public reply.
    expect(turn.filter((e) => e.kind === "message.user")).toEqual([]);
    for (const e of turn) expect([e.kind, e.internal]).toEqual([e.kind, true]);
    const visible = JSON.stringify(events.filter((e) => !e.internal));
    expect(visible).not.toMatch(/WAKE-REPLY|BODY-1382|queueWake/);
    expect(visible).toContain("Get ready");
  } finally {
    runtime.close();
    ledger.close();
  }
});
