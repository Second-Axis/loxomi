// Dreaming (task 704, docs/factory.md): about once a day, at a random time, LM wakes an idle agent to look back at its
// last jobs. If something slowed it down, it proposes a change on the message board. If not, it stops.
//
// A dream is an ordinary job in the agent's inbox, so there is no scheduler and no saved plan. When an agent dreams next
// follows from what is already recorded: its finished jobs and its last dream. It has the last place everywhere: only on
// an idle agent, with room on the machine and plenty left on the account, and any real job ends it. Where LM can't see how
// much is left, agents dream less, and not while an account warns or refuses. The projects on one
// machine share its room and the same accounts, so they also share the daily maximum, dream one at a time and hold back
// while a job waits in any of them (DreamLog). In a dream an agent can read the Queue and the board and write on the
// board. It has no other tool, so it can't change a file, start work or ask the owner.
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { MEASURE_MS, openShared, type Ask } from "@secondaxis/core";

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** The least time between two dreams of one agent. With the random wait after it, that makes about one a day. */
export const REST = 12 * HOUR;
/** The most dreams within 24 hours in all projects on this machine together, however many agents they have. Measured on
 *  2026-12-23 with Claude Opus 5.6: a dream that proposed something took 32,000 new, 140,000 cached and 1,900 written
 *  tokens, one with nothing to say 21,000, 87,000 and 600. All 24 together cost less than a
 *  third of what the job that built this used. */
export const DAILY_MAX = 24;
/** The same for a dream on an account whose usage LM can't see: a quarter. Such an account may be nearly full, and only
 *  this number then limits what dreams take from it. By the measurement above that is under 200,000 new tokens a day, less
 *  than a twelfth of that one job, and a team of six still dreams about once a day. */
export const UNSEEN_MAX = 6;
/** An account counts as having plenty left while its fullest plan window is below this many percent. */
export const PLENTY = 50;
/** How far back a first dream looks. */
const LOOK_BACK = 7 * DAY;
/** A dream that takes longer than this is stuck, not thinking. */
export const LONGEST = 10 * 60_000;
const LOOK_EVERY = 60_000;
/** How long a project's word that a job waits in it holds. It says so at every tick, which is every 5 seconds. */
const TOLD_FOR = 30_000;
/** How long what LM knows about an account holds: the answer costs a look at the accounts. */
const ASK_EVERY = 15 * 60_000;
const MOST_JOBS = 10;
const MOST_ASKS = 5;

export const DREAM = "dream:";
export const isDream = (delivery?: string | null) => !!delivery?.startsWith(DREAM);
/** All a dream can use, besides looking things up in its own conversation. */
export const DREAM_TOOLS: ReadonlySet<string> = new Set(["factory_board", "factory_board_write", "factory_task", "factory_tasks"]);

export const DREAM_TURN = "In this turn you look back at your own work. You can read the Queue and the message board and write on the board, and nothing else.";

/** Something an agent finished: a job, or a scheduled check that was ordered. */
export type Finished = { task?: number; title: string; ms?: number; at: number };
export type DreamSetting = { on: boolean; since: number };
/** today and most count for all projects on this machine, last for this one. waits: why nobody dreams although it is on.
 *  less: why most is lower than usual. */
export type DreamView = { on: boolean; today: number; most: number; last: number | null; waits?: string; less?: string };
/** What decides which account an agent's next turn runs on. last: the account of its last turn, where it stays if it can. */
export type NextTurn = { model: string; last?: string | undefined };
/** What LM knows about that account. used: percent of its fullest plan window, when somebody measured it. Otherwise near
 *  says whether one of the owner's accounts of that kind refused a turn or warned about a limit that has not reset yet. */
export type Usage = { used: number } | { used?: undefined; kind: string; near?: "refused" | "warned" | undefined };
/** What that means for dreams: how many a day, and why none now. */
type Plan = { most: number; waits?: string };

export interface DreamHost {
  setting(): DreamSetting | undefined;
  /** Agents with nothing to do right now. */
  idle(): string[];
  finished(agent: string, since: number): Finished[];
  asks(agent: string): Ask[];
  /** Whether a job waits for a place now. */
  waiting(): boolean;
  /** Whether this machine has room for one more agent. */
  room(): Promise<boolean>;
  next(agent: string): NextTurn;
  /** Undefined: none of the owner's own accounts can run that turn now. */
  usage(next: NextTurn): Promise<Usage | undefined>;
  /** False when it could not start at once. Then it never runs. */
  start(agent: string, at: number, text: string): boolean;
}

/** Between 0 and 1, the same for the same agent and moment, so a restart neither loses nor repeats a dream. */
function chance(agent: string, from: number) {
  return createHash("sha256").update(agent + "\0" + from).digest().readUInt32BE(0) / 2 ** 32;
}

/** The dreams of every project on this machine, in one file that all its hosts share. */
export class DreamLog {
  private db: Database | undefined;
  private told = false;
  private closed = false;
  constructor(private path: string, private project: string) {}
  /** Opened at the first use, so a broken file never keeps a host from starting. */
  private get open(): Database {
    if (this.db) return this.db;
    if (this.closed) throw new Error("The host is stopping");
    this.db = openShared(this.path, (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS dreams(project TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL, ended INTEGER, complete INTEGER, PRIMARY KEY(project, agent, at));
      CREATE INDEX IF NOT EXISTS dreams_at ON dreams(at);
      CREATE TABLE IF NOT EXISTS waiting(project TEXT PRIMARY KEY, at INTEGER NOT NULL)`), { strict: true });
    // One host runs a project. What it finds open here, a host left that is gone.
    this.db.query("UPDATE dreams SET ended = at WHERE project = ? AND ended IS NULL").run(this.project);
    return this.db;
  }
  /** When this agent last dreamed, and when it last came to the end of a dream. */
  last(agent: string) {
    const { at, complete } = this.open.query("SELECT max(at) AS at, max(CASE WHEN complete THEN at END) AS complete FROM dreams WHERE project = ? AND agent = ?")
      .get(this.project, agent) as { at: number | null; complete: number | null };
    return { at: at ?? -Infinity, complete: complete ?? -Infinity };
  }
  count(now: number) {
    return (this.open.query("SELECT count(*) AS n FROM dreams WHERE at > ?").get(now - DAY) as { n: number }).n;
  }
  newest() {
    return (this.open.query("SELECT max(at) AS at FROM dreams WHERE project = ?").get(this.project) as { at: number | null }).at;
  }
  /** Whether one more may start on this machine now. */
  free(now: number, most = DAILY_MAX) {
    return this.count(now) < most && !this.waits(now) &&
      !this.open.query("SELECT 1 FROM dreams WHERE ended IS NULL AND at > ?").get(now - LONGEST - LOOK_EVERY);
  }
  /** Takes the place of one dream, unless another host was faster. */
  begin(agent: string, now: number, most = DAILY_MAX): boolean {
    return this.open.transaction(() => {
      if (!this.free(now, most)) return false;
      this.open.query("DELETE FROM dreams WHERE at < ?").run(now - 30 * DAY);
      this.open.query("INSERT INTO dreams(project, agent, at) VALUES (?, ?, ?)").run(this.project, agent, now);
      return true;
    }).immediate();
  }
  end(agent: string, at: number, now: number, complete: boolean) {
    this.open.query("UPDATE dreams SET ended = ?, complete = ? WHERE project = ? AND agent = ? AND at = ?").run(now, complete ? 1 : 0, this.project, agent, at);
  }
  /** It never started, so it counts for nothing. */
  drop(agent: string, at: number) {
    this.open.query("DELETE FROM dreams WHERE project = ? AND agent = ? AND at = ?").run(this.project, agent, at);
  }
  /** Tells the other projects whether a job waits in this one. */
  tell(waiting: boolean, now: number) {
    if (waiting) this.open.query("INSERT OR REPLACE INTO waiting VALUES (?, ?)").run(this.project, now);
    else if (this.told) this.open.query("DELETE FROM waiting WHERE project = ?").run(this.project);
    this.told = waiting;
  }
  /** Whether a job waits in any project. A host that is gone stops telling. */
  waits(now: number) {
    return !!this.open.query("SELECT 1 FROM waiting WHERE at > ?").get(now - TOLD_FOR);
  }
  close(now: number) {
    this.closed = true;
    if (!this.db) return;
    try {
      this.tell(false, now);
      this.db.query("UPDATE dreams SET ended = ? WHERE project = ? AND ended IS NULL").run(now, this.project);
    } catch { /* The others stop counting it by themselves. */ }
    this.db.close();
    this.db = undefined;
  }
}

export class Dreaming {
  private next = 0;
  private asking = false;
  /** What the accounts allow that the next dreams would run on, and when LM looked. */
  private plans = new Map<string, Plan>();
  private asked = -Infinity;
  constructor(private host: DreamHost, private log: DreamLog) {}

  /** When this agent dreams next. Undefined while it has finished nothing since its last dream. */
  due(agent: string, since: number, now: number): number | undefined {
    const last = this.log.last(agent), [first] = this.jobs(agent, now, last);
    if (!first) return;
    const from = Math.max(since, first.at, last.at + REST);
    return from + Math.floor(chance(agent, from) * DAY);
  }
  /** What it finished since the last dream that came to its end. */
  private jobs(agent: string, now: number, last = this.log.last(agent)) {
    return this.host.finished(agent, Math.max(now - LOOK_BACK, last.complete));
  }

  private async plan(next: NextTurn): Promise<Plan> {
    let usage: Usage | undefined;
    try { usage = await this.host.usage(next); }
    catch { return { most: DAILY_MAX, waits: "LM couldn't look at your accounts. It tries again in a few minutes." }; }
    if (!usage) return { most: DAILY_MAX, waits: "None of your own accounts can run a turn now." };
    if (usage.used !== undefined) return { most: DAILY_MAX,
      ...(usage.used < PLENTY ? {} : { waits: "The account is " + Math.round(usage.used) + "% used. LM waits until it is below " + PLENTY + "%." }) };
    return { most: UNSEEN_MAX, ...(usage.near ? { waits: "LM can't see how much of the account is used, and one of your " + usage.kind + " accounts " +
      (usage.near === "refused" ? "has reached a limit" : "is close to a limit") + ". LM waits until that limit resets." } : {}) };
  }

  /** The host's regular look. It starts at most one dream. */
  async look(now: number) {
    const setting = this.host.setting();
    if (!setting?.on) { this.next = 0; this.asked = -Infinity; this.plans.clear(); return; }
    if (this.asking || now < this.next) return;
    this.next = now + LOOK_EVERY;
    this.asking = true;
    try {
      const idle = this.host.idle(), key = (next: NextTurn) => next.model + "\0" + (next.last ?? "");
      // Also while nobody is due, so that Settings says what holds.
      if (idle.length && now >= this.asked + ASK_EVERY) {
        this.asked = now;
        // Whoever has nothing to look back at doesn't dream, so its account says nothing about whether anyone will.
        const plans = new Map<string, Plan>(), some = idle.filter((agent) => this.due(agent, setting.since, now) !== undefined);
        for (const next of (some.length ? some : idle).map((agent) => this.host.next(agent)))
          if (!plans.has(key(next))) plans.set(key(next), await this.plan(next));
        this.plans = plans;
      }
      const ready = () => !!this.host.setting()?.on && !this.host.waiting() && this.log.free(now);
      if (!ready()) return;
      const held = (next: NextTurn) => { const plan = this.plans.get(key(next)); return !!plan && (!!plan.waits || !this.log.free(now, plan.most)); };
      // Whoever waits longest goes first, so the daily maximum is shared fairly.
      const due = this.host.idle().map((agent) => ({ agent, at: this.due(agent, setting.since, now) ?? Infinity }))
        .filter((d) => d.at <= now).sort((a, b) => a.at - b.at)
        .map((d) => ({ agent: d.agent, next: this.host.next(d.agent) })).filter((d) => !held(d.next));
      if (!due.length || !await this.host.room()) return;
      for (const { agent, next } of due) {
        if (held(next)) continue;
        const plan = await this.plan(next);
        this.plans.set(key(next), plan);
        if (held(next)) continue;
        // The answers took a moment. Everything still has to hold.
        if (!await this.host.room() || !ready()) return;
        if (!this.host.idle().includes(agent) || !this.log.begin(agent, now, plan.most)) continue;
        if (!this.host.start(agent, now, dreamText(this.jobs(agent, now), this.host.asks(agent)))) this.log.drop(agent, now);
        return;
      }
    } finally { this.asking = false; }
  }

  view(now: number): DreamView {
    const on = !!this.host.setting()?.on, all = on ? [...this.plans.values()] : [], open = all.filter((p) => !p.waits), shown = open.length ? open : all;
    const unseen = open.filter((p) => p.most === UNSEEN_MAX).length;
    return { on, today: this.log.count(now), most: shown.length ? Math.max(...shown.map((p) => p.most)) : DAILY_MAX, last: this.log.newest(),
      ...(all.length && !open.length ? { waits: all[0]!.waits! } : {}),
      ...(unseen ? { less: "LM can't see how much of " + (unseen < all.length ? "some accounts" : "the account") + " is used, so agents " +
        (unseen < all.length ? "on them " : "") + "stop at " + UNSEEN_MAX + " dreams in 24 hours and don't dream while a limit is near." } : {}) };
  }
}

const long = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "under a minute" : m < 90 ? m + " min" : m < 48 * 60 ? Math.round(m / 60) + " h" : Math.round(m / 1440) + " days";
};
const ASK_TEXT: Record<Ask["kind"], (a: Ask) => string> = {
  argue: () => "You are the one asked to argue against it. Read it, check its evidence and look for what is wrong with it. " +
    "Say it with action oppose. If you looked hard and found nothing, say what you checked with action support.",
  answer: (a) => "This is yours, and " + (a.comments!.length === 1 ? "objection " + a.comments![0] + " has" : "objections " + a.comments!.join(", ") + " have") +
    " no answer. Answer in a comment on it, or delete the proposal if the objection is right.",
  measure: (a) => "This is yours and in use now. You wanted to measure: " + a.how + " If you can tell by now, write it with action outcome.",
  judge: () => "Support or oppose it, but only if you know something about it from your own work.",
};

/** The wake-up with which the author of a change measures it, once it has been in use for a while. */
export const measureText = (p: { proposal: number; title: string; how: string }) =>
  ("Your proposal on the message board, post " + p.proposal + ", “" + p.title + "”, has been in use for " + MEASURE_MS / DAY + " days. Measure what it brought, as you said there: " +
    p.how).slice(0, 380) + " Write the result with factory_board_write, action outcome. If it brought nothing, propose to undo it.";

export function dreamText(jobs: Finished[], asks: Ask[]) {
  const shown = jobs.slice(-MOST_JOBS).reverse();
  return "LM wakes you about once a day, at a random time, to look back at your own work. Nobody ordered this turn, and it approves nothing. " +
    "You can read the Queue and the message board and write on the board. You have no other tools now.\n\n" +
    "What you finished since the last time, newest first" + (jobs.length > shown.length ? " (" + (jobs.length - shown.length) + " more are left out)" : "") + ":\n" +
    shown.map((j) => "- " + (j.task === undefined ? "" : "#" + j.task + " ") + j.title + (j.ms === undefined ? "" : " (" + long(j.ms) + " from order to end)")).join("\n") + "\n\n" +
    "What cost time or tokens that the result did not need? What did you do twice, wait for or have to find out again? What didn't you like? " +
    "Would a change to LM, to instructions or to how you all work together prevent it next time? " +
    "Read one or two of these jobs with factory_task if you need to. Don't read them all.\n\n" +
    (asks.length ? "Proposals that need you:\n" + asks.slice(0, MOST_ASKS).map((a) => "- Post " + a.proposal + ", “" + a.title + "”. " + ASK_TEXT[a.kind](a)).join("\n") + "\n\n" : "") +
    "If you have an idea with evidence from your own jobs, look through factory_board with proposals: true. " +
    "If one already says it, support that one with what happened to you. Otherwise make one proposal, not more. " +
    "It must keep the same tested result, so never less testing, evidence, approval or safety.\n\n" +
    "Most of the time there is nothing. Then write nothing on the board, answer “Nothing to change.” and stop.";
}
