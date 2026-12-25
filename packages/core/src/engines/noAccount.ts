import type { Account, Engine, Limits } from "./session";

// What a person reads when no account could run a turn (task 1494): which plan is used up, until when, and what they can do.
// It is written for the person whose accounts they are. Everyone else gets notTheirs().

/** turn.completed code of a turn that no account could run. */
export const NO_ACCOUNT = "no_account";
/** A time in the text. A page in another time zone replaces `text` with its own words for `at`. */
export type TimeInText = { text: string; at: number };
/** How the text goes on. again: the person has to send it again. message: it waits, and LM answers it by itself. work: the same
 *  for a job or anything else that no person waits for in the chat. */
export type GoesOn = "again" | "message" | "work";
export type NoAccountDetail = {
  /** The id of the person whose accounts these are. Only they read which ones, and why. */
  whose: string;
  /** What the button that leads to Settings › Accounts says: whether it would be their first account. */
  connect: "first" | "another";
  /** When one of the used-up plans has room again. Missing: nobody said. */
  until?: number;
  times?: TimeInText[];
  /** What is the matter, and what helps when time alone doesn't. Empty: why says it already. The text is made of them (say). */
  why: string;
  todo?: string;
  /** It waits and goes on by itself. Missing: whoever wants it has to ask again. */
  waits?: true;
};
export class NoAccount extends Error {
  readonly code = NO_ACCOUNT;
  constructor(readonly detail: NoAccountDetail, on: GoesOn = "again", since?: number) { super(say(detail, on, since)); }
  /** The same for something that waits. since: when the wait began. */
  waiting(on: Exclude<GoesOn, "again">, since?: number) { return new NoAccount({ ...this.detail, waits: true }, on, since); }
}
/** A person's message that waited longer than this isn't sent by itself any more: LM asks first. */
export const ASK_AFTER_MS = 24 * 3600_000;
const ANOTHER = "connect another account in Settings › Accounts";
function say({ why, todo, until }: NoAccountDetail, on: GoesOn, since = Date.now()): string {
  if (on === "again") return why + " " + (todo === "" ? "Then send your message again." : todo ? todo + ", then send your message again." : `Send your message again ${until ? "then" : "later"}, or ${ANOTHER}.`);
  const then = on === "work" ? "The work goes on by itself then." : "Your message waits and is answered then.";
  if (todo !== undefined) return why + " " + (todo && todo + ". ") + then;
  const late = on === "message" && until !== undefined && until - since > ASK_AFTER_MS;
  return why + " " + (late ? "Your message waits. That is more than a day, so LM asks you then before it sends it."
    : until ? then : (on === "work" ? "The work" : "Your message") + " waits, and LM looks again every few minutes.") + " To go on sooner, " + ANOTHER + ".";
}

const NAMES: Record<Engine, string> = { claude: "Claude", codex: "Codex" };
const day = (at: number) => new Date(at).toDateString();
/** "2:05 PM" today, else "Sat, Dec 26 at 1:54 PM". Never "tomorrow": the text stays in the chat. */
export function timeText(at: number, now = Date.now()) {
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\u202f/g, " ");
  return day(at) === day(now) ? time : new Date(at).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) + " at " + time;
}

/** "Your Codex plan", "Your 2 Claude plans", "Your Claude and Codex plans". */
function yours(accounts: Account[], what: string) {
  const of = (e: Engine) => accounts.filter((a) => a.provider === e).length, both = (["claude", "codex"] as const).filter(of);
  const each = both.map((e) => (of(e) > 1 ? of(e) + " " : "") + NAMES[e]);
  return { text: "Your " + each.join(" and ") + " " + what + (accounts.length > 1 ? "s" : ""), many: accounts.length > 1, names: both.map((e) => NAMES[e]).join(" and ") };
}

export function noAccount(o: {
  whose: string;
  /** Every account this person's work may use, and those of them that fit how this host was started. */
  offered: Account[]; fitting: Account[];
  limits: (name: string) => Limits | undefined;
  /** What the accounts that were tried in this turn answered. */
  tried?: ReadonlyMap<string, "limit" | "auth">;
  /** The host's own sentence about a sign-in that has to be renewed. */
  signin?: string | undefined;
  /** The chat is the owner's alone, so accounts that others share were left out. */
  kept?: boolean;
  now?: number;
}): NoAccount {
  const now = o.now ?? Date.now(), own = o.fitting.filter((a) => !a.lent), lent = o.fitting.length > own.length;
  const state = (a: Account) => {
    const l = o.limits(a.name);
    return l && l.used >= 100 && !(l.resetsAt && l.resetsAt <= now) ? l : undefined;
  };
  const full = own.filter((a) => o.tried?.get(a.name) === "limit" || (!o.tried?.has(a.name) && state(a)));
  const out = own.filter((a) => o.tried?.get(a.name) === "auth");
  const known = full.flatMap((a) => { const l = state(a); return l?.resetsAt && !l.guess ? [l.resetsAt] : []; });
  const until = known.length ? Math.min(...known) : undefined, when = until === undefined ? undefined : timeText(until, now);
  const said: string[] = [];
  if (full.length) {
    const plans = yours(full, "plan");
    if (!plans.many) said.push(when ? `${plans.text} is used up until ${when}.` : `${plans.text} is used up. ${plans.names} didn't say when it has room again.`);
    else said.push(when ? `${plans.text} are used up, one of them until ${when}.` : `${plans.text} are used up. ${plans.names} didn't say when they have room again.`);
  }
  if (o.signin) said.push(o.signin);
  else if (out.length) { const s = yours(out, "sign-in"); said.push(`${s.text} no longer work${s.many ? "" : "s"}.` + (full.length ? " Sign in again in Settings › Accounts." : "")); }
  if (lent) said.push(`No account that others share with you could run this ${said.length ? "either" : "now"}.`);
  if (o.kept) said.push("This chat runs only on your own accounts, never on one that others share with you.");
  let todo: string | undefined;
  if (!full.length && out.length && !o.signin) todo = "Sign in again in Settings › Accounts";
  if (!said.length) {
    said.push(!o.offered.length ? "No Claude or Codex account is connected yet, and agents need one to work."
      : !own.length ? "None of your accounts fits, because LM was started for certain accounts only."
      : "None of your accounts could run this.");
    todo = !o.offered.length ? "Connect one in Settings › Accounts" : !own.length ? "Connect one that fits in Settings › Accounts" : "Look at them in Settings › Accounts";
  } else if (!full.length) todo ??= o.signin ? "" : o.kept ? "Connect one in Settings › Accounts" : "Connect one of your own in Settings › Accounts";
  return new NoAccount({ whose: o.whose, connect: o.offered.some((a) => !a.lent) ? "another" : "first", why: said.join(" "), ...(todo === undefined ? {} : { todo }),
    ...(until === undefined ? {} : { until, times: [{ text: when!, at: until }] }) });
}

/** The same turn, for everyone else who reads the chat. Nothing in it says anything about the accounts. */
export const notTheirs = (name: string, waits = false) => (waits ? "This waits and goes on by itself." : "This didn't run.") + ` Only ${name} can see why.`;
