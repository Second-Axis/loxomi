// Dreaming (tasks 704 and 1202, docs/factory.md): LM looks every minute, without a model call, whether something waits for an
// idle agent: a proposal, an answer, a mention, a thread in its area, a post nobody answered, or a job it finished. If so,
// the agent gets a turn, at most one an hour. Three more a day are its own, also when nothing waits. In such a turn it takes
// part in the message board, and it can give itself one task or a wake-up.
//
// A dream is an ordinary job in the agent's inbox, so there is no scheduler and no saved plan. When an agent dreams next
// follows from what is already recorded. It has the last place everywhere: only on an idle agent, with room on the machine
// and plenty left on the account, and any real job ends it. Each project has its own turns, so none uses up another's.
// Where LM can't see how much is left on an account, the projects share a few turns a day equally, and nobody dreams while
// an account warns or refuses. A dream changes no file. What it starts is an ordinary job later, with all the usual limits.
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { MEASURE_MS, openPoints, openShared, type Ask, type BoardWait } from "@secondaxis/core";
import type { PlanWindow } from "./subscriptions";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** The least time between two dreams of one agent. */
export const REST = HOUR;
/** The turns a day that are an agent's own, one at a random time in each part of the day. */
export const FREE = 3;
const PART = DAY / FREE;
/** The most dreams of one agent within 24 hours, its own ones included. */
export const MOST = 12;
/** On accounts whose usage LM can't see: the most dreams within 24 hours in all projects on this machine together. Such an
 *  account may be nearly full, and then only this number limits what dreams take from it. The projects share it equally. */
export const UNSEEN_MAX = 6;
/** How long something waits before it wakes anyone, so that a few comments in a row are one turn. */
export const SETTLE = 10 * 60_000;
/** A post nobody has answered wakes at most this many agents. The others see it later. */
export const ASKED = 5;
/** An account counts as having plenty left while each of its plan windows is below this many percent. */
export const PLENTY = 50;
/** From there up to this many percent a window has plenty left only while it is not used up faster than its time passes.
 *  Above it, what is left is for real work. */
export const FULL = 80;
/** How far back a first dream looks. */
const LOOK_BACK = 7 * DAY;
/** How long an agent's own open points come up again in its own turns. */
const REMIND = 3 * DAY;
/** A dream that takes longer than this is stuck, not thinking. */
export const LONGEST = 10 * 60_000;
const LOOK_EVERY = 60_000;
/** How long a project's word that a job waits in it holds. It says so at every tick, which is every 5 seconds. */
const TOLD_FOR = 30_000;
/** How long what LM knows about an account holds: the answer costs a look at the accounts. */
const ASK_EVERY = 15 * 60_000;
const MOST_LINES = 6;

export const DREAM = "dream:";
export const isDream = (delivery?: string | null) => !!delivery?.startsWith(DREAM);
/** All a dream can use, besides looking things up in its own conversation. What the task tools may do there is in dreamCall. */
const LOOKS = ["factory_board", "factory_board_write", "factory_task", "factory_tasks", "factory_report", "monitors"];
export const DREAM_TOOLS: { works: ReadonlySet<string>; watches: ReadonlySet<string> } =
  { works: new Set([...LOOKS, "factory_task_create", "factory_task_update"]), watches: new Set(LOOKS) };

export const DREAM_TURN = "In this turn you take part in the message board. You can also give yourself one task, or a wake-up. You change no file and do no other work in it.";

/** Refuses what a dream may not do with the task tools: it creates one task, for itself or for nobody, or takes one that
 *  nobody has. assigneeOf: who has the task. */
export function dreamCall(tool: string, input: Record<string, unknown>, me: (who: unknown) => boolean, created: number, assigneeOf: (task: number) => string | null) {
  if (tool === "factory_task_create") {
    if (created) throw new Error("One new task in such a turn is enough. Write the rest on the message board.");
    if (input.parent !== undefined || input.assignee !== undefined && !me(input.assignee))
      throw new Error("In this turn you can only create a task for yourself, or one without an assignee for whoever is free. Leave parent out.");
  }
  if (tool === "factory_task_update" && (!me(input.assignee) || Object.keys(input).some((k) => !["task", "assignee", "request", "ownerText", "_intent"].includes(k)) ||
      assigneeOf(Number(input.task)) !== null))
    throw new Error("In this turn you can only take a task that nobody has: send task, and your own id as assignee.");
}

/** Something an agent finished. quiet: a scheduled check, or a job that it only ordered. That alone wakes nobody. */
export type Finished = { task?: number; title: string; ms?: number; at: number; result?: string; quiet?: boolean };
/** What waits for an agent. own: the open task that it gave itself. */
export type Waits = { asks: Ask[]; board: BoardWait[]; tasks: { id: number; title: string; at: number }[]; jobs: Finished[]; own?: { id: number; title: string } | undefined };
export type DreamSetting = { on: boolean; since: number };
/** own: the project's own choice, null while it follows the one for all projects (all). today: turns in this project in the
 *  last 24 hours. each: the most for one agent, most: for all of them. next: when the next turn is planned. waits and since:
 *  why nobody dreams although somebody could, and since when. until: when that ends at the latest, if LM can tell. less: why most is lower than usual. jobs: what agents started by
 *  themselves in the last 24 hours, and how many such jobs were finished. */
export type DreamView = { on: boolean; own: boolean | null; all: boolean; today: number; most: number; each: number; last: number | null; next: number | null;
  jobs: { started: number; finished: number }; waits?: string; since?: number; until?: number; less?: string };
/** What LM knows about one of the owner's own accounts. windows: its plan windows, when somebody measured them. near: it refused a
 *  turn or warned about a limit that has not reset yet. Without windows, one of the owner's accounts of that kind did. */
export type Usage = { account: string; label: string; kind: string; windows?: PlanWindow[]; near?: "refused" | "warned" | undefined };
/** The account that the dreams of one model run on now. blind: LM can't see how much of it is used. waits: why there is
 *  none, and until: when that ends, if LM can tell. */
type Plan = { account?: string; blind?: boolean; waits?: string; until?: number | undefined };

export interface DreamHost {
  setting(): DreamSetting | undefined;
  /** Agents with nothing to do right now. */
  idle(): string[];
  /** Every agent that can dream. */
  agents(): string[];
  waits(agent: string, since: number): Waits;
  /** Whether this agent only looks at things and takes no work. */
  watches(agent: string): boolean;
  /** Whether anybody did something in this project lately. Without that, agents have no turns of their own. */
  inUse(now: number): boolean;
  /** Whether a job waits for a place now. */
  waiting(): boolean;
  /** Whether this machine has room for one more agent, and if not, why. */
  room(): Promise<true | string>;
  /** The model an agent runs, or "auto". */
  model(agent: string): string;
  /** Each of the owner's own accounts that can run this model. */
  usage(model: string): Promise<Usage[]>;
  /** Runs on this account and no other. False when it could not start at once. Then it never runs. */
  start(agent: string, at: number, text: string, account: string): boolean;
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
    this.db = openShared(this.path, (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dreams(project TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL, ended INTEGER, complete INTEGER, PRIMARY KEY(project, agent, at));
        CREATE INDEX IF NOT EXISTS dreams_at ON dreams(at);
        CREATE TABLE IF NOT EXISTS waiting(project TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS here(project TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS held(project TEXT PRIMARY KEY, why TEXT NOT NULL, since INTEGER NOT NULL, until INTEGER);
        CREATE TABLE IF NOT EXISTS everywhere(id INTEGER PRIMARY KEY CHECK(id=1), chosen INTEGER NOT NULL, since INTEGER NOT NULL)`);
      // A host of an older LM can use the same file and leaves these empty.
      const has = new Set((db.query("PRAGMA table_info(dreams)").all() as { name: string }[]).map((c) => c.name));
      for (const column of ["free", "blind"]) if (!has.has(column)) db.exec("ALTER TABLE dreams ADD COLUMN " + column + " INTEGER");
    }, { strict: true });
    // One host runs a project. What it finds open here, a host left that is gone.
    this.db.query("UPDATE dreams SET ended = at WHERE project = ? AND ended IS NULL").run(this.project);
    return this.db;
  }
  /** The owner's choice for all projects on this machine that have none of their own. */
  everywhere(): DreamSetting | undefined {
    const row = this.open.query("SELECT chosen, since FROM everywhere").get() as { chosen: number; since: number } | null;
    return row ? { on: !!row.chosen, since: row.since } : undefined;
  }
  chooseEverywhere(on: boolean, now: number) {
    this.open.query("INSERT OR REPLACE INTO everywhere VALUES (1, ?, ?)").run(on ? 1 : 0, now);
  }
  /** When this agent last dreamed, when it last came to the end of a dream, and when to the end of one of its own. */
  last(agent: string) {
    const { at, complete, free } = this.open.query(`SELECT max(at) AS at, max(CASE WHEN complete THEN at END) AS complete,
      max(CASE WHEN complete AND free THEN at END) AS free FROM dreams WHERE project = ? AND agent = ?`)
      .get(this.project, agent) as { at: number | null; complete: number | null; free: number | null };
    return { at: at ?? -Infinity, complete: complete ?? -Infinity, free: free ?? -Infinity };
  }
  /** The dreams of the last 24 hours in this project, or only one agent's, oldest first. */
  turns(now: number, agent: string | null = null) {
    return (this.open.query("SELECT at FROM dreams WHERE at > ?1 AND project = ?2 AND (?3 IS NULL OR agent = ?3) ORDER BY at")
      .all(now - DAY, this.project, agent) as { at: number }[]).map((r) => r.at);
  }
  /** How many agents of this project have come to the end of a dream that began after this time. */
  looked(since: number) {
    return (this.open.query("SELECT count(DISTINCT agent) AS n FROM dreams WHERE project = ? AND at > ? AND complete").get(this.project, since) as { n: number }).n;
  }
  newest() {
    return (this.open.query("SELECT max(at) AS at FROM dreams WHERE project = ?").get(this.project) as { at: number | null }).at;
  }
  /** This project's part of the turns on accounts that LM can't see into. */
  share(now: number) {
    const { n } = this.open.query("SELECT count(*) AS n FROM here WHERE at > ? AND project <> ?").get(now - TOLD_FOR, this.project) as { n: number };
    return Math.max(1, Math.floor(UNSEEN_MAX / (n + 1)));
  }
  private blindLeft(now: number) {
    const { all, mine } = this.open.query("SELECT count(*) AS \"all\", count(CASE WHEN project = ? THEN 1 END) AS mine FROM dreams WHERE at > ? AND blind")
      .get(this.project, now - DAY) as { all: number; mine: number };
    return all < UNSEEN_MAX && mine < this.share(now);
  }
  /** Whether one more may start in this project now. */
  free(now: number, blind = false) {
    return !this.waits(now) && (!blind || this.blindLeft(now)) &&
      !this.open.query("SELECT 1 FROM dreams WHERE project = ? AND ended IS NULL AND at > ?").get(this.project, now - LONGEST - LOOK_EVERY);
  }
  /** Takes the place of one dream, unless another host was faster. */
  begin(agent: string, now: number, { free = false, blind = false } = {}): boolean {
    return this.open.transaction(() => {
      if (!this.free(now, blind)) return false;
      this.open.query("DELETE FROM dreams WHERE at < ?").run(now - 30 * DAY);
      this.open.query("INSERT INTO dreams(project, agent, at, free, blind) VALUES (?, ?, ?, ?, ?)").run(this.project, agent, now, free ? 1 : 0, blind ? 1 : 0);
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
  /** Tells the other projects whether a job waits in this one, and whether its agents dream. */
  tell(waiting: boolean, now: number, dreams = false) {
    if (waiting) this.open.query("INSERT OR REPLACE INTO waiting VALUES (?, ?)").run(this.project, now);
    else if (this.told) this.open.query("DELETE FROM waiting WHERE project = ?").run(this.project);
    this.told = waiting;
    if (dreams) this.open.query("INSERT OR REPLACE INTO here VALUES (?, ?)").run(this.project, now);
  }
  /** Whether a job waits in any project. A host that is gone stops telling. */
  waits(now: number) {
    return !!this.open.query("SELECT 1 FROM waiting WHERE at > ?").get(now - TOLD_FOR);
  }
  /** Why nobody dreams although somebody could, since when. A new reason keeps the time. Undefined: nothing is in the way. */
  hold(held: Held | undefined, now: number) {
    if (!held) this.open.query("DELETE FROM held WHERE project = ?").run(this.project);
    else this.open.query("INSERT INTO held VALUES (?1, ?2, ?3, ?4) ON CONFLICT(project) DO UPDATE SET why = ?2, until = ?4 WHERE why <> ?2 OR until IS NOT ?4")
      .run(this.project, held.waits, now, held.until ?? null);
  }
  held() {
    return this.open.query("SELECT why, since, until FROM held WHERE project = ?").get(this.project) as { why: string; since: number; until: number | null } | null;
  }
  close(now: number) {
    this.closed = true;
    if (!this.db) return;
    try {
      this.tell(false, now);
      this.db.query("DELETE FROM here WHERE project = ?").run(this.project);
      this.db.query("UPDATE dreams SET ended = ? WHERE project = ? AND ended IS NULL").run(now, this.project);
    } catch { /* The others stop counting it by themselves. */ }
    this.db.close();
    this.db = undefined;
  }
}

/** What is in the way of a dream. */
type Held = { waits: string; until?: number | undefined };

/** When this window has plenty left again. Undefined: it has now. Infinity: LM can't tell. */
function opens({ used, resetsAt = Infinity, minutes, at = -Infinity, live }: PlanWindow, now: number) {
  if (used < PLENTY) return;
  // Its time catches up with what is used. An old figure says nothing about now: it counts for the time when it was measured,
  // and only one that LM reads again by itself can get better before the reset.
  const even = used <= FULL && minutes ? resetsAt - (1 - used / 100) * minutes * 60_000 : Infinity;
  return even <= Math.min(at, now) ? undefined : live && even > now ? Math.min(even, resetsAt) : resetsAt;
}
const length = (minutes: number) => minutes % 10080 === 0 ? (minutes === 10080 ? "week" : minutes / 10080 + " weeks") : Math.round(minutes / 60) + " hours";
const passed = ({ resetsAt, minutes, at }: PlanWindow) => Math.round((1 - (resetsAt! - at!) / (minutes! * 60_000)) * 100);
const LIMIT = { refused: "has reached a limit", warned: "is close to a limit" };

/** Which of these accounts the next dream runs on: the one with the most left whose use LM can see, of the preferred engine if
 *  there is one. An account that LM can't see into comes last, and only while no other one of its kind is held back: it can
 *  belong to the same plan. */
export function choose(accounts: Usage[], now: number): Plan {
  if (!accounts.length) return { waits: "None of your own accounts can run a turn now." };
  const seen = accounts.filter((a) => a.windows?.length).map((a) => {
    const fullest = [...a.windows!].sort((x, y) => y.used - x.used)[0]!;
    const held = a.windows!.map((w) => ({ w, at: opens(w, now) })).filter((o) => o.at !== undefined).sort((x, y) => y.at! - x.at!)[0];
    // A warning has no figure of its own to wait for, so the window that it is most likely about has to reset.
    return { ...a, used: fullest.used, held: a.near ? { w: fullest, at: Math.max(held?.at ?? 0, fullest.resetsAt ?? Infinity) } : held };
  });
  const least = seen.filter((a) => !a.held).sort((a, b) => a.used - b.used), best = least.find((a) => a.kind === accounts[0]!.kind) ?? least[0];
  if (best) return { account: best.account };
  const unseen = accounts.filter((a) => !a.windows?.length), blind = unseen.find((a) => !a.near && !seen.some((o) => o.kind === a.kind));
  if (blind) return { account: blind.account, blind: true };
  const first = seen.sort((a, b) => a.held!.at! - b.held!.at!)[0];
  if (!first) return { waits: "LM can't see how much of the account is used, and one of your " + unseen[0]!.kind + " accounts " + LIMIT[unseen[0]!.near!] + ". LM waits until that limit resets." };
  const { w, at } = first.held!, much = "it is " + Math.round(w.used) + "% used" + (first.near ? " and " + LIMIT[first.near]
    : w.used <= FULL && w.minutes && w.resetsAt && w.at ? ", after " + passed(w) + "% of its " + length(w.minutes) : "");
  return { waits: accounts.length === 1 ? "What is left on your account “" + first.label + "” is for real work: " + much + "."
    : "What is left on your accounts is for real work. The first with room again is “" + first.label + "”: " + much + ".", until: Number.isFinite(at!) ? at : undefined };
}

/** Where an agent stands. at: when it may dream next. since: since when it has a reason to. first: somebody waits for its
 *  answer. free: it is one of its own turns. */
type Standing = { agent: string; at: number; since: number; first: boolean; free: boolean; seen: number; waits: Waits };

export class Dreaming {
  private next = 0;
  private asking = false;
  /** What the accounts allow that the next dreams would run on, and when LM looked. */
  private plans = new Map<string, Plan>();
  private asked = -Infinity;
  /** When the next turn is planned. */
  private planned: number | null = null;
  constructor(private host: DreamHost, private log: DreamLog) {}

  /** An agent's next own turn that it has not had. The time in each part of the day is random, and the same after a restart. */
  private own(agent: string, since: number, now: number) {
    if (!this.host.inUse(now)) return Infinity;
    const { free } = this.log.last(agent);
    for (let part = Math.floor(now / PART) * PART; ; part += PART) {
      const at = part + Math.floor(chance(agent, part) * PART);
      if (at > since && free < part) return at;
    }
  }
  standing(agent: string, since: number, now: number): Standing {
    const last = this.log.last(agent), seen = Math.max(last.complete, now - LOOK_BACK), waits = this.host.waits(agent, seen), turns = this.log.turns(now, agent);
    const open = (at: number) => at > seen && this.log.looked(at) < ASKED;
    const wakes = [
      ...waits.asks.filter((a) => a.kind !== "measure" && a.at > seen).map((a) => ({ at: a.at, first: a.kind !== "judge" })),
      ...waits.board.filter((b) => b.kind !== "post" || open(b.at)).map((b) => ({ at: b.at, first: b.kind === "reply" || b.kind === "mention" })),
      ...waits.jobs.filter((j) => !j.quiet).map((j) => ({ at: j.at, first: false })),
    ];
    const ready = wakes.length ? Math.min(...wakes.map((w) => w.at)) + SETTLE : Infinity, own = this.own(agent, since, now);
    const rest = Math.max(last.at + REST, turns.length >= MOST ? turns[turns.length - MOST]! + DAY : -Infinity);
    return { agent, at: Math.max(rest, Math.min(ready, own)), since: Math.min(ready, own), first: wakes.some((w) => w.first), free: own <= now, seen, waits };
  }

  private async plan(model: string, now: number): Promise<Plan> {
    try { return choose(await this.host.usage(model), now); }
    catch { return { waits: "LM couldn't look at your accounts. It tries again in a few minutes." }; }
  }
  /** The account with plenty left that this agent could run on, as far as LM knows since its last look. */
  accountFor(agent: string, now: number) {
    const plan = this.plans.get(this.host.model(agent));
    return plan?.blind && !this.log.free(now, true) ? undefined : plan?.account;
  }

  /** The host's regular look. It starts at most one dream. */
  async look(now: number) {
    const setting = this.host.setting();
    if (!setting?.on) { this.next = 0; this.asked = -Infinity; this.plans.clear(); this.planned = null; return; }
    if (this.asking || now < this.next) return;
    this.next = now + LOOK_EVERY;
    this.asking = true;
    try {
      const idle = this.host.idle();
      // Also while nobody is due, so that Settings says what holds.
      if (idle.length && now >= this.asked + ASK_EVERY) {
        this.asked = now;
        const plans = new Map<string, Plan>();
        for (const model of new Set(idle.map((agent) => this.host.model(agent)))) plans.set(model, await this.plan(model, now));
        this.plans = plans;
      }
      const all = idle.map((agent) => this.standing(agent, setting.since, now));
      this.planned = Math.min(...all.map((s) => s.at));
      // Whoever has an answer to give goes first, then whoever waits longest.
      const due = all.filter((s) => s.at <= now).sort((a, b) => Number(b.first) - Number(a.first) || a.since - b.since);
      const plans = [...this.plans.values()];
      this.log.hold(await this.begin(due, now) ?? (!due.length && plans.every((p) => p.waits) ? heldBy(plans[0]) : undefined), now);
    } finally { this.asking = false; }
  }
  /** Starts the first of these that may. Otherwise it says what is in the way, if anything is. */
  private async begin(due: Standing[], now: number): Promise<Held | undefined> {
    if (!due.length) return;
    const busy = () => this.host.waiting() ? { waits: "A job waits for room in this project, and real work goes first." }
      : this.log.waits(now) ? { waits: "A job waits for room in another project on this computer, and real work goes first." } : undefined;
    const held = (plan: Plan | undefined) => heldBy(plan) ?? (plan?.blind && !this.log.free(now, true) ? { waits: this.unseen(now) } : undefined);
    let why = busy();
    if (why || !this.log.free(now)) return why;
    for (const { agent, free, seen, waits } of due) {
      const model = this.host.model(agent), known = held(this.plans.get(model));
      if (known) { why ??= known; continue; }
      const room = await this.host.room();
      if (room !== true) return { waits: room };
      const plan = await this.plan(model, now), stop = held(plan);
      this.plans.set(model, plan);
      if (stop) { why ??= stop; continue; }
      // The answers took a moment. Everything still has to hold.
      if (!this.host.setting()?.on) return;
      const late = busy();
      if (late) return late;
      if (!this.host.idle().includes(agent) || !this.log.begin(agent, now, { free, blind: !!plan.blind })) continue;
      const earlier = free ? this.host.waits(agent, now - REMIND).jobs.filter((j) => j.at <= seen) : [];
      if (!this.host.start(agent, now, dreamText({ waits, earlier, free, watches: this.host.watches(agent) }), plan.account!)) this.log.drop(agent, now);
      return;
    }
    return why;
  }
  private unseen(now: number) {
    return "LM can't see how much of the account is used, so agents in this project stop at " + turnsText(this.log.share(now)) + " in 24 hours.";
  }

  view(now: number): Omit<DreamView, "own" | "all" | "jobs"> {
    const on = !!this.host.setting()?.on, plans = on ? [...this.plans.values()] : [], open = plans.filter((p) => !p.waits), blind = open.filter((p) => p.blind).length;
    const held = on ? this.log.held() : null, share = this.log.share(now);
    return { on, today: this.log.turns(now).length, each: MOST, most: open.length && blind === open.length ? share : MOST * this.host.agents().length, last: this.log.newest(),
      next: on && this.planned !== null && Number.isFinite(this.planned) ? Math.max(this.planned, now) : null,
      ...(held ? { waits: held.why, since: held.since, ...(held.until !== null && held.until > now ? { until: held.until } : {}) } : {}),
      ...(blind && !held ? { less: "LM can't see how much of " + (blind < plans.length ? "some accounts" : "the account") + " is used, so agents " +
        (blind < plans.length ? "on them " : "") + "stop at " + turnsText(share) + " in 24 hours and don't dream while a limit is near." } : {}) };
  }
}
const heldBy = (plan: Plan | undefined): Held | undefined => plan?.waits ? { waits: plan.waits, until: plan.until } : undefined;
const turnsText = (n: number) => n + (n === 1 ? " turn" : " turns");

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

const NEWS_TEXT: Record<BoardWait["kind"], string> = { reply: "answered you in", mention: "named you in", thread: "wrote in", post: "wrote, and nobody has answered yet," };
const listed = (title: string, lines: string[], most = MOST_LINES) => lines.length
  ? title + "\n" + lines.slice(0, most).map((l) => "- " + l).join("\n") + (lines.length > most ? "\n- and " + (lines.length - most) + " more" : "") + "\n\n" : "";
const leftOpen = (j: Finished) => openPoints(j.result ?? "").map((p) => "“" + p + "”").join(" ");

/** earlier: jobs from before the last look, whose open points come up again in an agent's own turn. */
export function dreamText({ waits, earlier = [], free, watches }: { waits: Waits; earlier?: Finished[]; free: boolean; watches: boolean }) {
  const jobs = [...waits.jobs].reverse(), own = waits.own;
  return (free ? "This turn is yours. LM gives you " + FREE + " a day to raise something of your own, also when nothing waits for you."
      : "LM looks every hour whether something waits for you, and something does.") +
    " Nobody ordered this turn, and it approves nothing.\n\n" +
    listed("On the message board:", waits.board.map((b) => b.name + " " + NEWS_TEXT[b.kind] + " post " + b.post + (b.id === b.post ? "" : ", comment " + b.id) + ", “" + b.title + "”: “" + b.line + "”")) +
    listed("Proposals that need you:", waits.asks.map((a) => "Post " + a.proposal + ", “" + a.title + "”. " + ASK_TEXT[a.kind](a))) +
    (watches ? "" : listed("Noticed by an agent, and nobody has taken it:", waits.tasks.map((t) => "#" + t.id + " " + t.title))) +
    listed("What you finished since your last look, newest first:", jobs.map((j) => (j.task === undefined ? "" : "#" + j.task + " ") + j.title +
      (j.ms === undefined ? "" : " (" + long(j.ms) + " from order to end)") + (leftOpen(j) ? ". Your result left open: " + leftOpen(j) : ""))) +
    listed("Left open in your results before that:", [...earlier].reverse().filter(leftOpen).map((j) => "#" + j.task + " " + j.title + ": " + leftOpen(j))) +
    (free ? "What did you notice and tell nobody? What did you do twice, wait for or find out again? Which decision do you doubt, and whom would you ask? What would you like to try? " : "") +
    "Take part: answer, disagree, ask, pass on what you learned, start a topic. Read a thread with factory_board before you write in it. " +
    "Write if it would change what another agent does or thinks, or if something is broken and nobody has it. No thanks, no plain agreement, no repeats.\n\n" +
    (watches ? "If something is broken, report it to your coordinator with factory_report. "
      : own ? "You have an open task of your own, #" + own.id + " “" + own.title + "”, so take no other one now. What else you find becomes a task without an assignee, and your coordinator decides about it. "
      : "You can also act. If something is broken, or an idea is worth trying, check that it still holds and that nobody has it (factory_tasks). Then create one task for yourself, " +
        "or take one that nobody has: factory_task_update with your id as assignee. LM starts it as an ordinary job once your given work is done. ") +
    "To come back to something later, set yourself a wake-up with the monitors tool.\n" +
    "A change to how agents work is a proposal, not a task: look through factory_board with proposals: true, support the one that says it already, or make one with evidence from your own jobs. " +
    "It must keep the same tested result, so never less testing, evidence, approval or safety.\n\n" +
    "One or two contributions that somebody can use are plenty. If you have none, write nothing and stop.";
}
