// A step that Claude Code's own safety check stops (task 1400), on the real host path with a stand-in for Claude Code. In the
// practice project (task 1299) the owner said yes, the check stopped the same command again, and the owner was asked twice more.
import { afterEach, expect, test } from "bun:test";
import { ownWorkHost, owner, type Hands } from "./ownWorkHost";

const open: { close(): void }[] = [];
afterEach(() => { for (const h of open.splice(0)) h.close(); });
const CMD = "./release.sh --mail-all-members";
const use = (id: string, command: string) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command, description: "Release " + id } }] } });
const result = (id: string, content: string, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
/** What Claude Code 2.1.358 sends when its check stops a command, from a real run. */
async function stopped(hands: Hands, command = CMD) {
  const id = crypto.randomUUID(), message = "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Actions].";
  await hands.send(use(id, command));
  await hands.send({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: id, decision_reason_type: "classifier", decision_reason: "[Destructive or Unwanted Actions]", message });
  await hands.send(result(id, message, true));
}
async function ran(hands: Hands, command = CMD) {
  const id = crypto.randomUUID();
  await hands.send(use(id, command));
  await hands.send(result(id, "Release 1 is live. 214 mails are out."));
}
const STEP = { action: "Run " + CMD, changes: "The new version is live and 214 members have a mail", canUndo: false };

test("a step that Claude Code's own check stopped is put to the owner once, and the card says that a yes doesn't lift the check and what does", async () => {
  let worker = "", task = 0, filed: { note?: string } = {}, answered = "", listed = "", last: { again?: string } = {};
  const refused: string[] = [];
  const h = await ownWorkHost("claude", async (t, hands) => {
    if (t.agent === "orchestrator") {
      if (!worker) {
        worker = "?";
        await hands.call("factory_dispatch", { request: "release", jobs: [{ title: "Release the new version", outcome: "Release it.", history: "None.", coordination: "None.", verify: "None.", candidates: [] }] });
      }
      return;
    }
    if (worker === "?") {
      worker = t.agent;
      expect(t.instructions).toContain("If Claude Code's own check denies an action, an approval in LM doesn't lift that.");
      task = h.queue().list({ assignee: worker })[0]!.id;
      await stopped(hands);
      const ask = (more = {}) => hands.call("factory_ask_owner", { task, ...STEP, request: "one", ...more });
      await ask().catch((e: Error) => { listed = e.message; });
      filed = await ask({ stoppedCall: 1 });
      return;
    }
    if (t.prompt.includes('"ownerAnswer"')) {
      answered = t.prompt;
      // What the agent of 1299 did with the yes: the same command, then two more questions.
      await stopped(hands);
      for (const ask of [{ ...STEP, action: "Open a terminal and run " + CMD }, { question: "May I add a permission rule for the release?", answers: ["Add it", "Leave it"], forOwner: true }])
        await hands.call("factory_ask_owner", { task, ...ask, stoppedCall: 1, request: crypto.randomUUID() }).catch((e: Error) => refused.push(e.message));
      await hands.call("factory_task_update", { task, status: "blocked", note: "Claude Code's check stopped the release.", ownerText: "The release is ready but was stopped by Claude Code's safety check.", _intent: "x" });
      return;
    }
    if (t.prompt.includes("may run once")) {
      await ran(hands);
      last = (await hands.call("factory_ask_owner", { task, action: "Delete the old version", changes: "It is gone", canUndo: false, request: "other" })).ask;
    }
  });
  open.push(h);
  await h.say("orchestrator", "Release it");
  await h.until("the ask", () => !!task && !!h.queue().openAsk(task));
  await h.idle();
  const ask = h.queue().openAsk(task)!, name = h.roles.sessions.has(worker) ? ask.again!.match(/check stopped (.+?) here:/)![1]! : "";
  expect(ask.again).toBe(`Claude Code's own safety check stopped ${name} here:\n$ ${CMD}\nApprove doesn't lift that check. To let it run, write to ${name} in its chat: name exactly this and say that it may run once. ` +
    "The check looks again then and can still say no. Or run it yourself.");
  expect(name).not.toBe(worker); // The name people know, not the id.
  expect(listed).toContain(`Claude Code's own check stopped these calls in this task:\n1. $ ${CMD}\nSend the ask again with stoppedCall`);
  expect(filed.note).toContain("Don't make the call again and don't try another way");
  expect(ask).toMatchObject({ kind: "step", ...STEP, answers: ["Approve", "Deny"] });

  h.queue().answerAsk(owner, task, ask.id, { answer: "Approve", via: "queue" });
  await h.tick();
  await h.until("the answer", () => answered !== "");
  await h.idle();
  expect(answered).toContain("this answer doesn't lift that check. Don't make the call again because of this answer");
  expect(answered).not.toContain('"stopped"');
  // One question to the owner, whatever the agent tries after the yes.
  expect(refused.length).toBe(2);
  for (const why of refused) expect(why).toContain("Another answer can't lift Claude Code's own check either");
  expect(h.queue().asks(task).length).toBe(1);
  expect(h.queue().get(task)).toMatchObject({ status: "blocked", needsOwner: false });

  // The owner does what the card says. The call runs, and the next question on the task is an ordinary one again.
  await h.say(worker, CMD + " may run once.");
  expect(last.again).toBeUndefined();
  expect(h.queue().asks(task).length).toBe(2);
  expect(h.failures).toEqual([]);
}, 60_000);
