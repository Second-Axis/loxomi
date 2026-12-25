import type { Principal } from "../types";
import { hiddenCharacter } from "../policy/visible";
import { withoutLinks } from "../links";
import type { TimeInText } from "../engines/noAccount";
import type { TaskStatus } from "./queue";

// What an open ticket tells a person: one plain state, whether the owner has
// to do something, what is going on, and who reads a reply. The host builds it
// from the task's own records, so the page, the hosted page and the iPhone app
// show the same words. An agent's words are used only while nothing about the
// task's state has changed since they were written.

/** Told to every agent that can change the Queue. */
export const OWNER_TEXT_RULE = "The owner reads a task as a short message, not its order, notes or result. You write that message in ownerText. " +
  "When you create or dispatch a task, ownerText says what the job is and what the owner gets from it. " +
  "When you change a task's status, wait for something, need the owner or finish, ownerText says what is going on now, or what came out of it. " +
  "If the owner has to act, it says exactly what to do, where and why, so that nobody has to open or ask anything. Clear that flag in the same call when nothing is needed from them any more. A task that you flagged for the owner without one needs it now. Leave out whether the owner has to act when they don't: the host says that itself. " +
  "Put what matters most first: a card shows only the first sentence. Write at most three short sentences for someone who has never seen the code: no code words, file names or commit ids, names of agents instead of ids, " +
  "and no task number without saying what that task is. An ownerText from before the last change of state is not shown any more. " +
  "Reason owner_reply on a wake means that the owner wrote on that task. Read it, do what it asks within what you may do, and answer the owner with ownerText on the same task, also when the task is done. It approves no step.";

const OWNER_TEXT_MAX = 400;
/** An agent's text for the owner: one paragraph of at most three short sentences. */
export function ownerText(value: unknown): string {
  const no = (why: string) => { throw new Error("ownerText " + why); };
  if (typeof value !== "string" || !value.trim()) return no("is a short text for the owner");
  const hidden = hiddenCharacter(value.trim());
  if (hidden) return no("contains " + hidden + ", which the owner can't see. Write it without that character");
  const written = value.replace(/\s+/g, " ").trim(), line = withoutLinks(written);
  if (line.length > OWNER_TEXT_MAX) return no("is too long. Use at most three short sentences and " + OWNER_TEXT_MAX + " characters. Details belong in the note or the result");
  if ([...line.matchAll(SENTENCE)].length > 2) return no("has more than three sentences. Keep what the owner needs. Details belong in the note or the result");
  if (/`|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/.test(line)) return no("contains code or a commit id. Say it in plain words. Details belong in the note or the result");
  return written;
}

const readable = (note: string) => { try { return !!ownerText(note); } catch { return false; } };

export type OwnerState = "working" | "waiting" | "you" | "done" | "cancelled";
export type AgentName = { id: string; name: string };
/** The owner's last words on a task, and what became of them. */
export type OwnerExchange = {
  text: string;
  at: string;
  to: AgentName | null;
  /** sent: on its way. read: the agent has it. answered: the message on the ticket, or answer, is the reply. */
  state: "sent" | "read" | "answered";
  /** What the agent wrote afterwards, when it did not renew the message itself. */
  answer?: { text: string; by: AgentName; at: string };
};
export type OwnerMessage = {
  state: OwnerState;
  /** The state in words, the same everywhere. */
  label: string;
  /** Whether the owner has to do something. */
  headline: string;
  /** What is going on, and why. */
  text: string;
  /** Its first sentence, for a card. Both sentences when the first says that it can go on and the second what it waits for now. */
  line: string;
  /** What the job is, in the words of whoever gave it. */
  about?: string;
  /** How many of the jobs it was split into are done, in words. */
  progress?: string;
  /** Who wrote text. Null: the host, from the task's records. */
  by: AgentName | null;
  at: string;
  /** The button that belongs beside the message, because nothing else moves this on. Only the owner's view has it. */
  act?: "retry" | "adopt";
  /** A button that leads to Settings › Accounts belongs beside the message, and what it is for. */
  connect?: "first" | "another";
  /** The times in text and line, for a page in another time zone. */
  times?: TimeInText[];
  /** Who gets the owner's reply. Only the owner's view has it. */
  replyTo?: AgentName;
  /** Only the owner's view has it. */
  reply?: OwnerExchange;
};

/** first: the reader has no account yet, so nothing goes on before they connect one. another: one more would make it go on sooner. */
export type AccountWait = { mine: boolean; connect?: "first" | "another"; times?: TimeInText[] };
/** Why a job doesn't start or go on yet. */
export type Wait = { text: string; account?: AccountWait };
/** A job that waits for an account of `whose`, and what a reader's card says. */
export type AccountHold = { whose: string; card(reader: string | undefined): { text: string } & Omit<AccountWait, "mine"> };

/** A task this one waits for. needsReader: it waits for whoever reads this. */
export type Awaited = { title: string; status: TaskStatus; needsReader: boolean; agent: AgentName | null };
/** Everything the message is made of. The host reads it from the records at the moment of reading. */
export type MessageFacts = {
  /** Whether the owner reads it. A teammate gets no words written for the owner. */
  owner: boolean;
  /** A teammate reads about their own job, so they say how it goes on. */
  mine?: boolean;
  status: TaskStatus;
  /** Null when nobody has the job. */
  agent: AgentName | null;
  /** The agent, or the other person, that decides how a stopped job goes on. Null: the owner or the reader ordered it, and nobody else will. */
  decides: AgentName | null;
  about?: string;
  /** The agent's own words, only while they are as new as the state. */
  written?: { text: string; by: AgentName; at: string };
  /** The last change of state: when, and who made it. Null: the host. */
  changedAt: string;
  changedBy: string | null;
  /** Set when the host stopped the job. quiet: the agent ended its work without a result. */
  stopped?: { quiet: boolean; note: string };
  awaited: Awaited[];
  /** Why the job, or its worker's next turn on it, does not start yet: the host's own sentence. */
  held?: string;
  /** It waits until an account has room. mine: the reader's own one, so only they read why. */
  account?: AccountWait;
  /** Its agent works on something else right now: that task's title, null when the reader may not see it. */
  busyWith?: string | null;
  /** No agent has it. The host gives it to the first of these that is free, or to any when there is none. */
  inLine?: AgentName[];
  /** The jobs it was split into. */
  parts?: { done: number; total: number };
  /** What waits for the owner, or for the reader or the teammate `of`: a question about their job, or a call to their own MCP server. */
  needs?: { kind: "question" | "approval"; by: AgentName; of?: string; you?: boolean } | { kind: "flag"; by: AgentName; note: string; at: string } | { kind: "adopt" };
  /** A teammate has just answered a question here: "your", or their name with 's. */
  answered?: string;
  replyTo?: AgentName;
  reply?: OwnerExchange;
  /** The reply came after what waits now, so it is no answer to something older. */
  replied: boolean;
};

const NOTHING = "You don't need to do anything", OWNER_WAITS = "Waiting for the owner", APPROVED_ONLY = "It happens only if you approve it.";
const quote = (title: string) => "“" + title + "”";
const list = (parts: string[]) => parts.length < 2 ? parts.join("") : parts.slice(0, -1).join(", ") + " and " + parts.at(-1);
const either = (names: string[]) => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " or " + names.at(-1);
const closed = (s: TaskStatus) => s === "done" || s === "cancelled";
/** Where a sentence ends: a mark, a space, and a capital or the number of a list. Never after the number of a list or a single letter. */
const SENTENCE = /(?<!(?:^|\s)(?:\d+|\p{L}))[.!?]["'”’)]*\s+(?=["'“‘(]*\p{Lu}|\d+[.)]\s)/gu;
/** The first sentence, whole. */
export function firstLine(text: string) {
  const flat = text.replace(/\s+/g, " ").trim(), end = flat.matchAll(SENTENCE).next().value;
  return end ? flat.slice(0, end.index + end[0].length).trim() : flat;
}

/** What it waits for, in words that are true now. */
function waitsFor(awaited: Awaited[]) {
  const open = awaited.filter((t) => !closed(t.status));
  const title = (t: Awaited) => quote(t.title);
  if (!open.length) {
    const over = awaited.every((t) => t.status === "done") ? "done" : awaited.every((t) => t.status === "cancelled") ? "cancelled" : "closed";
    return list(awaited.map(title)) + (awaited.length === 1 ? " is " : " are ") + over + ", so this can go on.";
  }
  if (open.length > 1) {
    const shown = open.slice(0, 3).map(title), more = open.length - shown.length;
    const yours = open.filter((t) => t.needsReader).map(title);
    return "This waits for " + list([...new Set([...shown, ...(more ? [more + " more"] : [])])]) + "." + (yours.length ? " " + list(yours) + (yours.length === 1 ? " needs you." : " need you.") : "");
  }
  const t = open[0]!;
  const how = t.needsReader ? "which needs you" : t.agent === null ? "which nobody has started yet"
    : t.status === "in_progress" || t.status === "in_review" ? "which " + t.agent.name + " is working on"
    : t.status === "queued" ? "which " + t.agent.name + " starts later" : "which is waiting too";
  return "This waits for " + title(t) + ", " + how + ".";
}

/** The message a ticket shows. */
export function ownerMessage(f: MessageFacts): OwnerMessage {
  const agent = f.agent?.name ?? "An agent";
  const base = { ...(f.parts && !closed(f.status) ? { progress: f.parts.done + " of " + f.parts.total + (f.parts.total === 1 ? " part" : " parts") + " done" } : {}), ...(f.about ? { about: f.about } : {}), ...(f.replyTo ? { replyTo: f.replyTo } : {}), ...(f.reply ? { reply: f.reply } : {}) };
  const say = (state: OwnerState, headline: string, text: string, more: { own?: true; whole?: boolean; by?: AgentName; at?: string; act?: "retry" | "adopt"; label?: string } = {}): OwnerMessage => {
    // The agent's words say more than the host's, as long as they are still true.
    const said = more.own && f.written ? f.written : { text, by: more.by ?? null, at: more.at ?? f.changedAt };
    // A card has no headline outside "Needs you". One that says more than "nothing to do" takes the place of the host's words.
    const line = more.whole && !said.by ? said.text : said.by || state === "you" || more.label || headline.startsWith(NOTHING) ? firstLine(said.text) : headline + ".";
    return { state, label: more.label ?? LABELS[state], headline, text: said.text, line, by: said.by, at: said.at,
      ...(more.act && (f.owner || (f.mine && more.act === "retry")) ? { act: more.act } : {}), ...base };
  };
  const own = { own: true } as const;
  // Its agent wrote before the plan was used up and can't write now, so the host's words count.
  const waits = () => f.account ? { ...say("waiting", f.account.connect === "first" ? "Connect an account so that this can go on" : NOTHING, f.held!), ...(f.account.connect ? { connect: f.account.connect } : {}), ...(f.account.times ? { times: f.account.times } : {}) }
    : say("waiting", NOTHING, f.held!, own);
  const pending = f.replied && f.reply && f.reply.state !== "answered" ? f.reply : undefined;
  const got = pending && "This goes on when " + (pending.to?.name ?? "the agent") + " has acted on your reply.";
  const busy = f.busyWith === undefined ? undefined : f.busyWith === null ? "other work" : quote(f.busyWith);

  if (f.needs) {
    if (f.needs.kind === "question" && f.needs.you)
      return say("you", f.needs.by.name + " needs your answer", f.needs.by.name + " goes on with what you choose.", own);
    if (f.needs.kind === "approval" && f.needs.you) return say("you", f.needs.by.name + " needs your approval", APPROVED_ONLY, own);
    if (f.needs.kind === "approval" && f.needs.of)
      return say("waiting", NOTHING, "This goes on when " + f.needs.of + " has approved or denied a call by " + f.needs.by.name + ".", { label: "Waiting for " + f.needs.of });
    if (f.needs.kind === "question" && f.needs.of)
      return say("waiting", NOTHING, "This goes on when " + f.needs.of + " has answered a question from " + f.needs.by.name + ".", { label: "Waiting for " + f.needs.of });
    // The owner has answered a flag. It counts as open again only when an agent says so.
    if (f.needs.kind === "flag" && got) return say("waiting", NOTHING + " more now", got);
    if (!f.owner) return say("waiting", OWNER_WAITS, f.needs.kind === "adopt" ? "LM can't tell who started this, so it has not run." : "This goes on when the owner has answered.", { label: OWNER_WAITS });
    if (f.needs.kind === "adopt")
      return say("you", "Decide whether this runs", "LM can't tell who started this, so it has not run. Adopt it to run it once, billed to you, or cancel it.", { act: "adopt" });
    const by = f.needs.by;
    // A note from before there was a text for the owner is shown only if it reads like one.
    if (f.needs.kind === "flag") return f.needs.note && readable(f.needs.note)
      ? say("you", by.name + " needs you", f.needs.note, { own: true, by, at: f.needs.at })
      : say("you", by.name + " needs you", by.name + " marked this for you but did not say " + (f.needs.note ? "in plain words what to do" : "why") + ". Reply to ask.", { own: true, at: f.needs.at });
    return f.needs.kind === "question" ? say("you", by.name + " needs your answer", by.name + " goes on with what you choose.", own)
      : say("you", by.name + " needs your approval", APPROVED_ONLY, own);
  }
  switch (f.status) {
    case "done": return say("done", NOTHING, f.agent ? agent + " finished this." : "This is finished.", own);
    case "cancelled": return say("cancelled", NOTHING, f.changedBy ? f.changedBy + " cancelled this." : "This was cancelled.", own);
    case "in_progress":
    case "in_review": {
      if (f.held) return waits();
      return say("working", NOTHING, f.status === "in_review" ? "The work is done and is being checked." : !f.agent ? "This is being worked on."
        : busy ? agent + " has started this and is on " + busy + " right now." : agent + " is working on this.", own);
    }
    case "queued": {
      if (f.held) return waits();
      if (f.agent) return busy ? say("waiting", NOTHING, agent + " starts this after " + busy + ".", own) : say("working", NOTHING, agent + " has this and starts on it next.", own);
      if (f.inLine) return say("waiting", NOTHING, "This starts by itself when " + (f.inLine.length ? either(f.inLine.map((a) => a.name)) : "an agent") + " is free.", own);
      if (f.decides) return say("waiting", NOTHING, "Nobody has started this yet. " + f.decides.name + " decides when it starts.", own);
      return say("waiting", "Nobody is working on this yet", f.owner ? "Reply to say when it should start, or choose an agent under “Details”." : "It starts when it is given to an agent.", own);
    }
    default: {
      if (got) return say("waiting", NOTHING, got);
      if (f.answered) return say("waiting", NOTHING, "This goes on when " + agent + " has acted on " + f.answered + " answer.", own);
      if (f.awaited.some((t) => !closed(t.status))) return say("waiting", NOTHING, waitsFor(f.awaited), own);
      if (f.awaited.length) return say("waiting", NOTHING, waitsFor(f.awaited) + " " + (f.held ?? (busy ? agent + " is on " + busy + " right now."
        : "It goes on when " + (f.agent?.name ?? "an agent") + " picks it up.")), { own: true, whole: true });
      if (f.status === "paused") return say("waiting", NOTHING, (f.changedBy ?? agent) + " paused this.", own);
      const why = f.stopped?.quiet ? agent + " stopped without a result." : f.stopped
        ? readable(f.stopped.note) ? f.stopped.note : "LM stopped this. The reason is under “Discussion and activity”." : agent + " stopped and needs to know how to go on.";
      // Whoever ordered the job hears that it stopped. When a person did, nobody else can say how it goes on.
      if (f.decides) return say("waiting", NOTHING, why + " " + f.decides.name + " decides how it goes on.", own);
      if (!f.owner && !f.mine) return say("waiting", "This can't go on yet", why, own);
      return f.stopped ? say("you", "This stopped and needs you", why + (f.stopped.quiet ? " Retry it, or reply to say how it goes on." : ""), { own: true, act: "retry" })
        : say("you", agent + " needs your reply", agent + " stopped and needs to know how to go on. Reply to ask why, or to say what to do.", own);
    }
  }
}
const LABELS: Record<OwnerState, string> = {
  working: "Working", waiting: "Waiting for other work", you: "Waiting for you", done: "Done", cancelled: "Cancelled",
};
