// Work that waits until an account it may use has room (task 1494). It is no failure: the job keeps its place in the saved
// line, and goes on by itself after the plan's reset, or when an account is connected or shared. Everything here can be told
// from the saved jobs and the accounts' own records, so a restart or a Mac that slept through the reset changes nothing.
// Which accounts a job may use is the engine's to say (SessionEngine.room). Roles does the starting.
import { ASK_AFTER_MS, notTheirs, timeText, type AccountHold, type NoAccount } from "@secondaxis/core";
import type { Job } from "./agentStore";

/** How often LM looks whether there is room, as one may be connected at any time. Reading the accounts uses no model. */
const LOOK_MS = 10_000;
/** All that waited for the same accounts has started after about this many ticks, a part of it at each. */
const STEPS = 12;

/** What shares one answer: the person whose accounts pay, and the model that runs. */
export type Place = { key: string; whose: string };
export interface WaitHost {
  agents(): Iterable<string>;
  /** Every job that waits for a turn of this agent, in its order. */
  waiting(agent: string): Job[];
  place(job: Job): Place | undefined;
  /** Whether an account has room for this job now. */
  look(job: Job): Promise<NoAccount | undefined>;
  start(agent: string): void;
  /** Saves since when it waits, unless that is known. */
  mark(job: Job): void;
  /** The lowest starts first. */
  rank(job: Job): number;
  waits(id: number): boolean;
  now(): number;
}
/** none: why, once LM has looked. let: the agents that may start again, since there is room. */
type Dry = { whose: string; none?: NoAccount; next: number; looking?: true; let?: Set<string>; step: number };
/** What one person's message in the chat waits for. ready: there is room again, but LM asks before it sends it.
 *  received: the agent had it already, so it stands in the chat. */
export type MessageWait = { text: string; since: number; connect?: "first" | "another"; times?: { text: string; at: number }[]; ready?: true; received?: true };

export type Why = Pick<Dry, "whose" | "none" | "let">;

export class AccountWaits {
  private readonly dry = new Map<string, Dry>();
  /** Jobs that found no account with room and have not started since. */
  private readonly held = new Set<number>();
  constructor(private host: WaitHost) {}

  /** Nothing waits for an account, so any job may start. */
  get quiet() { return !this.dry.size && !this.held.size; }
  /** What the last host left waiting is looked at before it starts. */
  restore(jobs: Job[]) {
    for (const job of jobs) {
      this.held.add(job.id);
      const place = this.host.place(job);
      if (place && !this.dry.has(place.key)) this.dry.set(place.key, { whose: place.whose, next: 0, step: 1 });
    }
  }
  /** A look or a turn found no account with room for this job. */
  stop(job: Job, none: NoAccount) {
    this.held.add(job.id);
    const place = this.host.place(job);
    if (place) this.dry.set(place.key, { whose: place.whose, none, next: this.next(none), step: 1 });
  }
  private next(none: NoAccount) {
    const now = this.host.now(), { until } = none.detail;
    return until && until > now ? Math.min(until, now + LOOK_MS) : now + LOOK_MS;
  }
  /** The jobs of this agent that may start, the next one first. One person's empty plan holds up nobody else's work. */
  free(agent: string): Job[] {
    return this.host.waiting(agent).filter((job) => {
      if (this.asks(job)) return false;
      const dry = this.at(job);
      return !dry || !!dry.let?.has(agent);
    });
  }
  first(agent: string): Job | undefined { return this.free(agent)[0]; }
  /** All that this agent has to do waits for an account. Its messages count from now, also when the Mac sleeps next.
   *  Whoever just connected an account writes next, so something new is looked at right away. */
  allWait(agent: string) {
    let fresh = false;
    for (const job of this.host.waiting(agent)) {
      const dry = job.waits ? undefined : this.at(job);
      if (!dry) continue;
      this.host.mark(job);
      dry.next = 0;
      fresh = true;
    }
    if (fresh) this.tick();
  }
  private at(job: Job) {
    const place = this.dry.size ? this.host.place(job) : undefined;
    return place && this.dry.get(place.key);
  }
  /** Whether no account of this person has room for work at this place, as far as LM knows. */
  empty(place: Place | undefined): Dry | undefined {
    const dry = place && this.dry.get(place.key);
    return dry && !dry.let ? dry : undefined;
  }
  /** After more than a day a person may not want the answer any more. */
  asks(job: Job) { return !!job.waits && isMessage(job) && this.host.now() - job.waits > ASK_AFTER_MS; }

  tick() {
    for (const id of this.held) if (!this.host.waits(id)) this.held.delete(id);
    if (!this.dry.size) return;
    const under = new Map<string, Job[]>();
    for (const agent of this.host.agents()) for (const job of this.host.waiting(agent)) {
      const key = this.host.place(job)?.key;
      if (key === undefined || !this.dry.has(key)) continue;
      under.set(key, [...under.get(key) ?? [], job]);
      if (!job.waits) this.host.mark(job); // It never got as far as a look of its own.
    }
    for (const [key, dry] of [...this.dry]) {
      const jobs = (under.get(key) ?? []).sort((a, b) => this.host.rank(a) - this.host.rank(b));
      if (!jobs.length) this.dry.delete(key);
      else if (dry.let) this.release(key, dry, jobs);
      else if (!dry.looking && this.host.now() >= dry.next) this.look(key, dry, jobs);
    }
  }
  private look(key: string, dry: Dry, jobs: Job[]) {
    dry.looking = true;
    void this.host.look(jobs[0]!).then((none) => {
      delete dry.looking;
      if (this.dry.get(key) !== dry) return; // A turn found out meanwhile.
      if (none) { dry.none = none; dry.next = this.next(none); return; }
      dry.let = new Set();
      dry.step = Math.max(1, Math.ceil(new Set(jobs.map((j) => j.target)).size / STEPS));
      this.release(key, dry, jobs.filter((j) => this.host.waits(j.id)));
    }, () => { delete dry.looking; dry.next = this.host.now() + LOOK_MS; });
  }
  /** The most urgent first, and the others one after another. If the first finds the plan empty again, the others never start. */
  private release(key: string, dry: Dry, jobs: Job[]) {
    const agents = [...new Set(jobs.filter((job) => !this.asks(job)).map((j) => j.target))].filter((a) => !dry.let!.has(a));
    const now = agents.slice(0, dry.step);
    if (agents.length <= dry.step) this.dry.delete(key);
    for (const agent of now) dry.let!.add(agent);
    for (const agent of now) this.host.start(agent);
  }

  /** Why this job waits, for the person whose accounts it needs. Undefined: it doesn't wait for an account. */
  why(job: Job): Why | undefined { return this.at(job); }
  /** The same for a person's own message in the chat. */
  message(job: Job): MessageWait | undefined {
    const dry = this.at(job), since = job.queuedAt || job.waits || this.host.now(), received = job.cut ? { received: true as const } : {};
    if (dry) {
      const none = dry.none?.waiting("message", job.waits ?? this.host.now());
      return { text: dry.let ? STARTS : none?.message ?? CHECKING, since, ...received,
        ...(none && !dry.let ? shown(none) : {}) };
    }
    if (!this.asks(job)) return;
    const when = timeText(since, this.host.now());
    return { text: `There is room again. This message has waited since ${when}, so LM didn't send it by itself.`, since, times: [{ text: when, at: since }], ready: true, ...received };
  }
  /** For the card of a job, as this person may read it. Nothing says anything about somebody else's accounts. */
  static card(dry: Why, reader: string | undefined, name: (id: string) => string): ReturnType<AccountHold["card"]> {
    if (reader !== dry.whose) return { text: notTheirs(name(dry.whose), true) };
    const none = dry.none?.waiting("work");
    return dry.let ? { text: STARTS } : { text: none?.message ?? CHECKING, ...(none ? shown(none) : {}) };
  }
}
const shown = ({ detail: { connect, times } }: NoAccount) => ({ connect, ...(times ? { times } : {}) });
const STARTS = "There is room again. This starts in a moment.";
const CHECKING = "LM checks whether one of your accounts has room. This then goes on by itself.";
/** A person's own message in the chat, which they can take back. Not a job on the Queue. */
export const isMessage = (job: Job) => !!job.requestKey && (JSON.parse(job.sender) as { kind: string }).kind === "user" && (!job.delivery || job.delivery.startsWith("image:"));
