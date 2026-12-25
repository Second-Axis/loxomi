/** What people call a teammate. The id is a username or an email address, and nobody is shown an address: kabir.singh@x.ai
 *  is "Kabir Singh". */
export function personName(person: string) {
  const at = person.indexOf("@");
  const words = (at > 0 ? person.slice(0, at).replace(/\+.*$/, "") : person).split(/[._\s-]+/).filter(Boolean);
  return words.map((w) => (w === w.toLowerCase() ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ") || "Teammate";
}

/** A person's id in a text that a model reads. A teammate's address becomes their name. */
export const inPrompt = (id: string) => id.includes("@") ? personName(id) + " (teammate)" : id;
/** A text without the address of anyone but `self`: each address becomes the person's name, written as an id. `people` is
 *  everyone who is or was here, in a fixed order, so that a person keeps the same id. */
export function withoutAddresses(text: string, people: readonly string[], self?: string): string {
  if (!text.includes("@")) return text;
  const ids = new Map<string, string>(), taken = new Set(people.filter((p) => !p.includes("@")).map((p) => p.toLowerCase()));
  for (const person of people) if (person.includes("@")) {
    const word = personName(person).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "teammate";
    let id = word;
    for (let n = 2; taken.has(id); n++) id = word + "-" + n;
    taken.add(id);
    if (person !== self) ids.set(person.toLowerCase(), id);
  }
  if (!ids.size) return text;
  const any = [...ids.keys()].sort((a, b) => b.length - a.length).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return text.replace(new RegExp("(?<![\\w.%+-])(?:" + any + ")(?![\\w-]|\\.\\w)", "gi"), (found) => ids.get(found.toLowerCase())!);
}

export const orchestratorPrefix = (lead: string) => lead.slice(0, 15).replace(/-$/, "") + "-";
/** The id of a teammate's Orchestrator: the owner's with the person's name, short enough for an agent's name. */
export function orchestratorId(lead: string, name: string, taken: (id: string) => boolean) {
  const word = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20).replace(/-$/, "") || "teammate";
  const base = orchestratorPrefix(lead) + word;
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : base + "-" + n;
    if (!taken(id)) return id;
  }
}

/** Every Orchestrator gets this once a teammate has a chat too. */
export const peersRule = (lead: string, chats: readonly { id: string; name: string }[]) =>
  "The owner and each teammate have a chat of their own with the Orchestrator: " + chats.map((c) => c.name + " (" + c.id + ")").join(", ") + ". " +
  "You are the same Orchestrator in all of them, with one team, one Queue and one codebase, and you reach the others as peers with factory_send. " +
  "If you disagree, " + lead + ", the owner's, decides.";
/** What is different in the owner's chat, once a teammate has one. */
export const OWNERS_CHAT_RULE = "This chat is the owner's alone. No teammate can open it, but everyone in the project reads the Queue, the message board and " +
  "the workers' chats. Put there only what the work needs. Never quote or retell this chat to a teammate, or to an agent that asks for a teammate.";
/** What is different in a teammate's chat. */
export const teammateChatRule = (lead: string, name: string) =>
  "This is the chat of " + name + ", a teammate. They can't open the owner's chat with " + lead + ", and nothing that they start runs there, so in their turns " +
  "you can't message " + lead + ". What you order here reports back here, also what waits or goes wrong. Whatever belongs to the owner, such as approvals, main, " +
  "releases, settings, accounts and money, goes to the owner as a card: use factory_ask_owner on the task. Nothing said in this chat is the owner's approval, and only " +
  lead + " has resolve_approval.";
/** Every other agent gets this once there is more than one Orchestrator. */
export const ORDERED_RULE = "More than one Orchestrator orders work here. Your coordinator for a task is the one that ordered it, its requester. " +
  "Results, blockers and questions about it go there.";
