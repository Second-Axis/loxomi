// The chat_tell tool (task 1433): in a turn that no person started, nothing an Orchestrator writes shows in its chat. With
// this one step it tells the person whose chat it is something. What it says there is an ordinary message.
import type { Ledger, LedgerEvent, Principal, ToolDef } from "@secondaxis/core";

const MOST = 8000;

export const chatTellSpec: ToolDef["spec"] = {
  name: "chat_tell",
  description: "Say something to the person whose chat this is, in a turn whose words they don't see (chat hidden). It shows in this chat at once, as an ordinary message from you, " +
    "and stays there. text is the whole message, written for that person. It reaches nobody else, and it is no approval, question or task.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
};

export function chatTell(ledger: Ledger, session: string, author: Principal, input: unknown): string {
  const { text } = (input ?? {}) as { text?: unknown };
  if (typeof text !== "string" || !text.trim()) throw new Error("text is the message to the person");
  if (text.length > MOST) throw new Error("text is too long. Say what matters in at most " + MOST + " characters. The task has the details.");
  if (!ledger.isInternalTurn(session)) return "Not sent: the person sees what you write in this turn. Say it in your reply.";
  // A call that is made again after a lost answer.
  if (ledger.last(session, "message.agent")?.payload === text) return "This is already in the chat.";
  ledger.append(session, { kind: "message.agent", author, payload: text }, { shown: true });
  return "It is in the chat now. The person doesn't see what else you write in this turn.";
}

/** Whether the person whose chat this is saw something from the agent in these events, after the one at `since`. */
export const toldAfter = (turn: LedgerEvent[], since: number) => turn.some((e, i) => i > since && e.kind === "message.agent" && !e.internal);

/** Stated once, in the built-in instructions of each Orchestrator. */
export const CHAT_TELL_RULE = "Most of your turns start from the Queue, a check or LM, and the person whose chat this is sees nothing of them (chat hidden). " +
  "If there is something they need to know, tell them with chat_tell: how something they asked for ended, what they have to do and where, " +
  "a correction of something you told them, or a fault or risk that concerns them. Say all of it in one message, the way you would write it in chat. " +
  "A false alarm, an alert without news, progress that nobody asked about and \"nothing to do\" are not for them: end the turn without chat_tell. " +
  "waiting means that they ordered this turn's task in this chat and have not heard how it ended. Once it is closed, tell them. " +
  "Reason untold on a wake is LM's one question about such a task. Tell them now, or end the turn if they have nothing to learn from it. " +
  "What the owner has to decide or do also goes on its task, as before: chat_tell sets no flag and asks for no approval.";
