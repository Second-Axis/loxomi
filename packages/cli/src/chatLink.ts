// The chat_link tool (task 645): an agent gets a finished link to another agent's chat, for a message to a person.
// packages/core/src/links.ts has the link form. The host resolves the target, so a wrong one gives an error, never a link.
import { lmLink, type ToolDef } from "@secondaxis/core";

/** name: what people call the agent. The sidebar and its posts show it. */
export type Chat = { agent: string; session: string; name: string };
/** What the asking turn may know. On a teammate's turn that is the teammate's own view. */
export type ChatView = {
  chats: Chat[];
  retired(agent: string): boolean;
  /** The owner's own chat, on a teammate's turn: they can't open it. */
  ownersOnly?(agent: string): boolean;
  /** Who a task is assigned to: null for nobody, undefined for no such task here. */
  worker(task: number): string | null | undefined;
};

const OWNERS = "is in the owner's own chat with the Orchestrator. This turn works for a teammate, who can't open it.";
const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.toLowerCase();

export function chatLink(input: unknown, view: ChatView): string {
  const { agent, task, card } = (input ?? {}) as { agent?: unknown; task?: unknown; card?: unknown };
  if ((agent === undefined) === (task === undefined)) throw new Error("Pass either agent or task");
  if (task !== undefined) {
    if (!Number.isSafeInteger(task) || (task as number) < 1) throw new Error("task is a task number");
    const id = task as number, worker = view.worker(id);
    if (worker === undefined) throw new Error("Task #" + id + " not found");
    if (card === true) return lmLink("task", String(id), "Task #" + id);
    if (worker === null) throw new Error("Task #" + id + " has no worker, so it has no chat. With card: true you can link its Queue card.");
    const chat = view.chats.find((c) => c.agent === worker);
    if (!chat) throw new Error("Task #" + id + " belongs to " + worker + ", " +
      (view.retired(worker) ? "which is retired. Its chat can't be opened." : "which has no chat here."));
    if (view.ownersOnly?.(chat.agent)) throw new Error("Task #" + id + " " + OWNERS + " With card: true you can link its Queue card.");
    return lmLink("chat", chat.session, chat.name);
  }
  if (card !== undefined) throw new Error("card goes with task");
  const asked = typeof agent === "string" ? agent.replace(/\s+/g, " ").trim() : "";
  if (!asked) throw new Error("agent is an agent's id or name");
  const exact = view.chats.find((c) => c.agent === asked || c.session === asked);
  const found = exact ? [exact] : view.chats.filter((c) => same(c.name, asked));
  if (found.length > 1) throw new Error('"' + asked + '" fits ' + found.length + " agents: " + found.map((c) => c.agent).join(", ") + ". Pass the id of one.");
  if (!found.length) throw new Error(view.retired(asked) ? asked + " is retired. Its chat can't be opened."
    : 'No agent here is called "' + asked + '". list_agents shows them.');
  if (view.ownersOnly?.(found[0]!.agent)) throw new Error("That " + OWNERS);
  return lmLink("chat", found[0]!.session, found[0]!.name);
}

export const chatLinkSpec: ToolDef["spec"] = {
  name: "chat_link",
  description: "Get a link to an agent's chat, to put in a message to a person. They click it and are in that chat. " +
    "Pass agent, an agent's id or name, or task, a task number, for the chat of that task's worker. With task and card: true the link opens the task's Queue card instead. " +
    "Copy the result into your text unchanged. The app shows the chat's current name. The link only opens the chat: it sends nothing.",
  inputSchema: {
    type: "object",
    properties: { agent: { type: "string" }, task: { type: "integer", minimum: 1 }, card: { type: "boolean" } },
    additionalProperties: false,
  },
};

/** Stated once, in every agent's built-in instructions. */
export const CHAT_LINK_RULE = "When you ask a person to go to an agent's chat, link it with chat_link. " +
  "They know an agent by its name, such as Heron, not by its id.";
