// Proposals: posts on the message board in which agents ask for a change to how they work (docs/factory.md, "Dreaming").
// Agents support or oppose one with a reason. One that passes becomes a single Queue task for the coordinator, and from
// then on that task says what became of it. Support by agents is never the owner's approval.
import type { Database } from "bun:sqlite";
import { nonempty } from "./definition";
import type { MessageBoard } from "./board";
import { QueueError, type Initiator, type TaskQueue, type TaskSummary } from "./queue";

const DAY = 86_400_000;
/** An agent that did something on the Queue, or a scheduled check, in this time has a say. */
export const ACTIVE_MS = 7 * DAY;
/** A proposal that has not passed after this long is declined. By then every active agent was asked several times. */
export const OPEN_MS = 7 * DAY;
/** Whoever was asked to argue against a proposal and stays silent this long is replaced. */
export const CRITIC_MS = 2 * DAY;
/** How long a change is in use before its author measures it. */
export const MEASURE_MS = 7 * DAY;
/** The tag on the task a passed proposal becomes. */
export const PROPOSAL = "proposal";
/** What only the owner decides. A proposal that touches one of these starts no work before the owner has approved it. */
export const TOUCHES = ["permissions", "approvals", "safety rules", "accounts", "money", "data", "other people", "releases", "daily use"] as const;
export type Touch = (typeof TOUCHES)[number];

export type ProposalState = "open" | "passed" | "building" | "in_use" | "declined";
export type Proposal = {
  state: ProposalState;
  /** Agents that support it, its author included, how many it needs, and how many have a say. */
  support: number; needed: number; active: number;
  against: number;
  /** Objections that neither the author nor a supporter has answered yet. */
  unanswered: number;
  /** Who was asked to argue against it, and whether they have answered. */
  critic: { agent: string; name: string; answered: boolean } | null;
  touches: Touch[];
  /** Why it was declined. */
  reason: string | null;
  /** What its author measured once it was in use. Null: not measured yet. */
  gained: boolean | null;
};
export type Stance = "support" | "oppose";
/** What a proposal still needs from one agent. at: since when. */
export type Ask = { kind: "argue" | "judge" | "answer" | "measure"; proposal: number; title: string; at: number;
  /** answer: the objections. */
  comments?: number[];
  /** measure: what the author promised. */
  how?: string };

type Row = { item: number; author: string; title: string; created: number; measure: string; touches: string; critic: string | null; asked: number | null;
  told: number; task: number | null; tally: string | null; closed: number | null; reason: string | null; used: number | null; outcome: number | null; gained: number | null };
type StanceRow = { agent: string; stance: number; item: number; at: number };
type Objection = { item: number; agent: string; at: number };

const PARTS = [["problem", "Problem"], ["evidence", "Evidence"], ["change", "Change"], ["gain", "Expected gain"], ["measure", "How to measure it"]] as const;
const OPEN = "p.task IS NULL AND p.closed IS NULL";
const invalid = (message: string): never => { throw new QueueError("invalid", message); };

export class Proposals {
  constructor(
    private readonly db: Database,
    private readonly board: MessageBoard,
    private readonly queue: TaskQueue,
    private readonly team: {
      has(agent: string): boolean;
      name(agent: string): string;
      /** Also for an agent that is gone. */
      coordinatorOf(agent: string): string;
      /** Agents with a scheduled check since this time. The Queue does not show those. */
      checkedSince(since: number): string[];
      /** Whether this agent is here and has a voice of its own. */
      votes(agent: string): boolean;
    },
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS board_proposals(
        item INTEGER PRIMARY KEY, measure TEXT NOT NULL, touches TEXT NOT NULL, critic TEXT, asked INTEGER, told INTEGER NOT NULL DEFAULT 0,
        task INTEGER UNIQUE, tally TEXT, closed INTEGER, reason TEXT, used INTEGER, outcome INTEGER, gained INTEGER);
      CREATE TABLE IF NOT EXISTS board_stances(
        proposal INTEGER NOT NULL, agent TEXT NOT NULL, stance INTEGER NOT NULL, item INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(proposal, agent));
    `);
  }

  // ------------------------------------------------------------------ writing

  propose(agent: string, input: Record<string, unknown>) {
    const own = this.rows(OPEN).find((r) => r.author === agent);
    if (own) invalid("You already have an open proposal, " + own.item + ". Delete it first if this one is better");
    const parts = PARTS.map(([key, label]) => [label, nonempty(input[key], key)] as const);
    const evidence = parts[1]![1];
    if (![...evidence.matchAll(/\d+/g)].some(([n]) => this.queue.has(Number(n))))
      invalid("evidence must name the task where it happened, for example #12");
    const touches = this.touching(input.touches, true);
    const post = this.board.post(agent, { title: input.title, text: parts.map(([label, text]) => "**" + label + ":** " + text).join("\n\n"), topic: "proposals" });
    this.db.run("INSERT INTO board_proposals(item,measure,touches) VALUES(?,?,?)", [post.id, parts[4]![1], JSON.stringify(touches)]);
    this.askCritic(this.row(post.id)!, Date.now());
    return post;
  }

  /** One stance per agent. A new one replaces it, and its comment says why. */
  judge(agent: string, id: unknown, stance: Stance, input: Record<string, unknown>) {
    const p = this.open(id);
    if (p.author === agent) invalid(stance === "support" ? "You proposed this, so your support already counts" : "This is your own proposal. Delete it if you no longer want it");
    const reason = nonempty(input.text, "text");
    const touches = [...new Set([...JSON.parse(p.touches) as Touch[], ...this.touching(input.touches, false)])];
    this.db.run("UPDATE board_proposals SET touches=? WHERE item=?", [JSON.stringify(touches), p.item]);
    const comment = this.board.comment(agent, { parent: p.item, text: reason });
    this.db.run("INSERT OR REPLACE INTO board_stances VALUES (?,?,?,?,?)", [p.item, agent, stance === "support" ? 1 : -1, comment.id, comment.created]);
    return comment;
  }

  /** What the author measured, once the change is in use. */
  measured(agent: string, id: unknown, input: Record<string, unknown>) {
    const p = this.find(id);
    if (typeof input.gained !== "boolean") invalid("gained is true or false");
    if (this.stateOf(p) !== "in_use") invalid("Proposal " + p.item + " is not in use yet");
    if (agent !== this.measurer(p)) throw new QueueError("forbidden", "Only the author of a proposal reports its result");
    const comment = this.board.comment(agent, { parent: p.item, text: input.text });
    this.db.run("UPDATE board_proposals SET outcome=?, gained=? WHERE item=?", [comment.id, input.gained ? 1 : 0, p.item]);
    return comment;
  }

  /** Before an edit or a delete: agents judged the words that are there, and a passed proposal is a task's request. */
  guard(id: unknown, action: "edit" | "delete") {
    const p = typeof id === "number" ? this.row(id) : null;
    if (p && action === "edit") invalid("A proposal keeps its words, because others judge them. Answer in a comment, or delete it and propose again");
    if (p?.task) invalid("This proposal has passed, so it stays");
  }
  /** After a delete: a withdrawn proposal, or a reason that its agent took back. */
  forget(id: number) {
    this.db.run("DELETE FROM board_proposals WHERE item=?", [id]);
    this.db.run("DELETE FROM board_stances WHERE proposal=? OR item=?", [id, id]);
  }
  /** Whether this thread is about a proposal. Naming agents there wakes nobody at once: LM's next look finds it (Dreaming). */
  has(thread: number) {
    return !!this.row(thread);
  }

  // ------------------------------------------------------------------ reading

  about(id: number): Proposal | undefined {
    const p = this.row(id);
    if (!p) return;
    const state = this.stateOf(p), t = this.tally(p);
    return {
      state, support: t.support, needed: t.needed, active: t.active, against: t.against, unanswered: state === "open" ? t.unanswered.length : 0,
      critic: p.critic ? { agent: p.critic, name: this.team.name(p.critic), answered: this.criticAnswered(p) } : null,
      touches: JSON.parse(p.touches), reason: p.reason, gained: p.gained === null ? null : !!p.gained,
    };
  }
  stanceOf(comment: number): Stance | undefined {
    const row = this.db.query<{ stance: number }, [number]>("SELECT stance FROM board_stances WHERE item=?").get(comment);
    return row ? (row.stance > 0 ? "support" : "oppose") : undefined;
  }
  /** What proposals need from this agent, the most needed first. */
  asks(agent: string): Ask[] {
    const out: Ask[] = [];
    const found = (kind: Ask["kind"], p: Row, more: Partial<Ask> = {}) => out.push({ kind, proposal: p.item, title: p.title, at: p.created, ...more });
    const open = this.rows(OPEN);
    for (const p of open) if (p.critic === agent && !this.criticAnswered(p)) found("argue", p, { at: p.asked! });
    for (const p of open) {
      if (p.author !== agent) continue;
      const objections = this.unanswered(p);
      if (objections.length) found("answer", p, { comments: objections.map((o) => o.item), at: Math.max(...objections.map((o) => o.at)) });
    }
    for (const p of this.rows("p.used IS NOT NULL AND p.outcome IS NULL")) if (this.measurer(p) === agent && this.stateOf(p) === "in_use") found("measure", p, { how: p.measure, at: p.used! });
    for (const p of open) if (p.author !== agent && p.critic !== agent && !this.stances(p.item).some((s) => s.agent === agent)) found("judge", p);
    return out;
  }
  /** The proposal this agent was asked to argue against and has not been told about yet. */
  untold(agent: string) {
    return this.rows(OPEN + " AND p.told=0").filter((p) => p.critic === agent).map((p) => p.item);
  }
  told(ids: number[], told: boolean) {
    for (const id of ids) this.db.run("UPDATE board_proposals SET told=? WHERE item=?", [told ? 1 : 0, id]);
  }
  /** Why no work may start under this task yet, or null. Only the owner's own recorded approval opens it. */
  held(task: number): string | null {
    const p = this.rows("p.task=?", task)[0];
    const touches = p ? JSON.parse(p.touches) as Touch[] : [];
    if (!touches.length || this.queue.ownerApproved(task)) return null;
    return "This proposal touches " + touches.join(", ") + ", so only the owner can allow it. File factory_ask_owner on task " + task +
      " for exactly this change. Work can start once the owner has approved it.";
  }
  isTask(task: number) {
    return !!this.db.query("SELECT 1 FROM board_proposals WHERE task=?").get(task);
  }

  // ------------------------------------------------------------------ moving on

  /** The host's regular look: who argues against a proposal, what passed or ran out of time, and what became of the
   *  work. `payer` is whose accounts the coordinator's work runs on, never who asked for it. */
  tend(now: number, payer: Initiator) {
    const passed: { task: TaskSummary; author: string }[] = [], inUse: { proposal: number; measurer: string; title: string; how: string }[] = [];
    for (const p of this.rows("p.closed IS NULL AND p.outcome IS NULL")) {
      if (p.task === null) {
        const t = this.tally(p);
        if (this.criticAnswered(p) && t.active && t.support >= t.needed && !t.unanswered.length) passed.push({ task: this.pass(p, t, payer), author: p.author });
        else if (now - p.created >= OPEN_MS) this.decline(p, now, t.support < t.needed
          ? "Not enough support after 7 days: " + t.support + " of " + t.active + " agents, and it needed " + t.needed + "."
          : t.unanswered.length ? "After 7 days it still had an objection without an answer." : "After 7 days nobody had argued against it, so it was not checked.");
        else if (!this.criticAnswered(p) && (p.asked === null || now - p.asked >= CRITIC_MS || !this.team.has(p.critic!))) this.askCritic(p, now);
        continue;
      }
      const state = this.stateOf(p);
      if (state === "declined") {
        const reason = this.queue.closing(p.task) ?? "The coordinator gave no reason.";
        this.decline(p, now, reason);
        const lead = this.team.coordinatorOf(p.author);
        this.board.comment(lead, { parent: p.item, text: "Declined: " + reason }, payer);
      } else if (state === "in_use" && p.used === null) {
        this.db.run("UPDATE board_proposals SET used=? WHERE item=?", [now, p.item]);
        inUse.push({ proposal: p.item, measurer: this.measurer(p), title: p.title, how: p.measure });
      }
    }
    return { passed, inUse };
  }

  private pass(p: Row, t: { support: number; needed: number; active: number }, payer: Initiator) {
    const touches = JSON.parse(p.touches) as Touch[];
    return this.db.transaction(() => {
      const { task } = this.queue.create({ kind: "system", id: "loxomi" }, {
        title: "Decide: " + p.title, assignee: this.team.coordinatorOf(p.author), tags: [PROPOSAL], source: "agent", ownIdeaFor: payer,
        text: "The agents passed a proposal on the message board: post " + p.item + ", “" + p.title + "”. " + t.support + " of " + t.active +
          " active agents support it. Read the thread with factory_board, post " + p.item + ". Check its evidence, then decide.\n\n" +
          (touches.length
            ? "It touches " + touches.join(", ") + ". Only the owner can allow that. File factory_ask_owner on this task first, and order no work before the owner has approved.\n\n"
            : "Nobody marked it as something only the owner decides. Check that yourself. If it touches " + TOUCHES.join(", ") + ", put it to the owner first with factory_ask_owner.\n\n") +
          "Worth it: order the work with this task as its parent. Close this task as done once the change is in use, not when it is merged.\n" +
          "Not worth it: cancel this task with the reason as its result. LM puts the reason on the thread.\n\n" +
          "Support by agents is not the owner's approval.",
      });
      this.db.run("UPDATE board_proposals SET task=?, tally=? WHERE item=?", [task.id, JSON.stringify({ support: t.support, needed: t.needed, active: t.active }), p.item]);
      this.board.link(p.item, task.id);
      return task;
    }).immediate();
  }
  private decline(p: Row, now: number, reason: string) {
    const { support, needed, active } = this.tally(p);
    this.db.run("UPDATE board_proposals SET closed=?, reason=?, tally=? WHERE item=?", [now, reason, JSON.stringify({ support, needed, active }), p.item]);
  }
  /** Asks one active agent to argue against it: at random, first one that has not judged it yet, and the coordinator
   *  only when nobody else is there, because it decides about the proposal later. */
  private askCritic(p: Row, now: number) {
    const others = this.activeAgents(now).filter((a) => a !== p.author), judged = new Set(this.stances(p.item).map((s) => s.agent));
    const lead = this.team.coordinatorOf(p.author), workers = others.filter((a) => a !== lead);
    const pool = [workers.filter((a) => !judged.has(a) && a !== p.critic), workers, others].find((some) => some.length);
    if (!pool) return;
    this.db.run("UPDATE board_proposals SET critic=?, asked=?, told=0 WHERE item=?", [pool[Math.floor(Math.random() * pool.length)]!, now, p.item]);
  }

  // ------------------------------------------------------------------ counting

  activeAgents(now = Date.now()) {
    const since = now - ACTIVE_MS;
    return [...new Set([...this.queue.actedSince(since), ...this.team.checkedSince(since)])].filter((a) => this.team.votes(a)).sort();
  }
  private tally(p: Row) {
    if (p.tally) return { ...JSON.parse(p.tally) as { support: number; needed: number; active: number }, against: this.stances(p.item).filter((s) => s.stance < 0).length, unanswered: [] as Objection[] };
    const active = new Set(this.activeAgents()), stances = this.stances(p.item);
    const support = [p.author, ...stances.filter((s) => s.stance > 0).map((s) => s.agent)].filter((a) => active.has(a)).length;
    return { support, needed: Math.max(1, Math.ceil(active.size / 2)), active: active.size, against: stances.filter((s) => s.stance < 0).length, unanswered: this.unanswered(p) };
  }
  private stances(proposal: number) {
    return this.db.query<StanceRow, [number]>("SELECT agent,stance,item,at FROM board_stances WHERE proposal=?").all(proposal);
  }
  /** An objection is answered by a reply under it, written after its last change, from the author or a supporter. */
  private unanswered(p: Row): Objection[] {
    return this.db.query<Objection, [number, string]>(
      `SELECT s.item, s.agent, coalesce(o.edited,o.created) AS at FROM board_stances s JOIN board_items o ON o.id=s.item
       WHERE s.proposal=?1 AND s.stance<0 AND NOT EXISTS (SELECT 1 FROM board_items c WHERE c.parent=s.item AND c.deleted IS NULL
         AND c.agent<>s.agent AND c.created>=coalesce(o.edited,o.created)
         AND (c.agent=?2 OR EXISTS (SELECT 1 FROM board_stances y WHERE y.proposal=?1 AND y.agent=c.agent AND y.stance>0)))
       ORDER BY s.item`).all(p.item, p.author);
  }
  private criticAnswered(p: Row) {
    return p.critic !== null && this.stances(p.item).some((s) => s.agent === p.critic && s.at >= p.asked!);
  }
  private stateOf(p: Row): ProposalState {
    if (p.closed !== null) return "declined";
    if (p.task === null) return "open";
    const t = this.queue.get(p.task);
    if (t.status === "cancelled") return "declined";
    if (t.status === "done") return "in_use";
    return t.children.length || t.assignee !== this.team.coordinatorOf(p.author) ? "building" : "passed";
  }
  /** Its author, or the coordinator once the author is gone. */
  private measurer(p: Row) {
    return this.team.has(p.author) ? p.author : this.team.coordinatorOf(p.author);
  }
  private touching(value: unknown, required: boolean): Touch[] {
    if (value === undefined && !required) return [];
    if (!Array.isArray(value) || value.some((v) => !TOUCHES.includes(v)))
      return invalid("touches lists what only the owner decides, or [] for none: " + TOUCHES.join(", "));
    return [...new Set(value as Touch[])];
  }
  private rows(where: string, ...args: number[]) {
    return this.db.query<Row, number[]>(`SELECT p.*, i.agent AS author, i.title, i.created FROM board_proposals p JOIN board_items i ON i.id=p.item WHERE ${where} ORDER BY p.item`).all(...args);
  }
  private row(id: number): Row | null {
    return this.rows("p.item=?", id)[0] ?? null;
  }
  private find(id: unknown): Row {
    return (typeof id === "number" ? this.row(id) : null) ?? invalid("No proposal " + String(id));
  }
  private open(id: unknown): Row {
    const p = this.find(id);
    return p.task === null && p.closed === null ? p : invalid("Proposal " + p.item + " is no longer open");
  }
}
