import { instructionsBlock, loadInstructions } from "../agent/instructions";
import type { TurnResult } from "../agent/loop";
import type { EventKind, LedgerEvent, Principal } from "../types";
import { NoAccount, noAccount } from "./noAccount";
import { ENGINE_CUT, EngineCut, failedTurn, InitiatorRefused, NoModelOutput, type Account, type Adapter, type Engine, type Limits, type Meter, type SessionEngine, type SessionRequest, type TurnFor, type UserPrincipal } from "./session";
import { createHash } from "node:crypto";
import { nativeEffort } from "../agent/effort";
import { attributedRequest, checkpoint, fromOutside, TAKEN_BACK, takenBack } from "./continuity";
import { withFilesManifest } from "../agent/files";
import { boardInput, boardNewsOf } from "../agent/board";
import { teamNowOf } from "../agent/team";
import { memoryNote, nowTold, quoted, turnNote, type Told } from "../agent/turnNote";
import { inPrompt } from "../factory/people";
import { QUEUE_WAKE, QUEUE_WAKE_CHANNEL, queueWakeOf, threadOf, turnsByThread, wakePrompt } from "../agent/wake";

export interface Pool {
  /** The requester lets a pool restrict capacity to what that principal may
   *  spend. `initiator` is the host-derived human the work is billed to; for
   *  an agent author it is the only basis for choosing capacity. A pool that
   *  cannot verify it throws a message the turn reports. Pools that ignore
   *  both keep the host's single-owner behavior. */
  accounts(author?: Principal, initiator?: UserPrincipal): Promise<Account[]>;
  limits(name: string): Limits | undefined;
  record(name: string, limits: Limits): void;
  /** Optional: asks the provider about those of these accounts that refused a turn without saying until when, once their
   *  pause is over. It uses no model. What it learns is in limits() afterwards. */
  look?(accounts: Account[]): Promise<void>;
  /** Optional: a fixed sentence for the owner when capacity is missing for a reason they can fix
   *  (e.g. a sign-in to renew). Used in the turn's error when no account can run it. */
  unavailable?(): string | undefined;
}
export interface Routing {
  preferred: Engine;
  tags?: string[];
  only?: Engine;
  pin?: string;
}
type Saved = { account: string; provider: Engine; session: string; model?: string; cwd: string; scope: string; roleRevision?: string; tools?: string; rules?: string;
  /** The instructions the session heard last, as a hash, and what LM's own lines told it. Missing: LM doesn't know. */
  text?: string | undefined; told?: Told };
// Providers whose native session registers its tool list and its own rules file
// once, at thread start. Codex's thread/resume accepts no tools, so a resumed
// thread would keep a stale list. Claude rebuilds both every run. It hears changed
// instructions of the agent's in the same thread (Attempt.changed).
const NATIVE_BENCHMARK = new Set<string>(["codex", "claude"]);
const FIXED_AT_START: ReadonlySet<Engine> = new Set(["codex"]);
function toolsFingerprint(tools: { name: string; inputSchema?: unknown }[]) {
  const entries = tools.map((t) => [t.name, t.inputSchema ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 32);
}

/** Whether an account fits how this host was started. How much of it is left doesn't count. */
const fits = (a: Account, route: Routing) => (!route.only || a.provider === route.only) && (!route.pin || a.name === route.pin) &&
  route.tags?.every((tag) => a.tags.includes(tag)) !== false;
export function candidates(accounts: Account[], pool: Pool, route: Routing, last?: string, now = Date.now()) {
  const used = (a: Account) => {
    const state = pool.limits(a.name);
    if (!state || (state.resetsAt && state.resetsAt <= now)) return 0;
    return state.used;
  };
  return accounts
    .filter((a) => fits(a, route) && used(a) < 100)
    .sort(
      (a, b) =>
        // A person's own accounts first, whatever the engine. One shared with them only when none of theirs is left.
        Number(!!a.lent) - Number(!!b.lent) ||
        Number(b.provider === route.preferred) - Number(a.provider === route.preferred) ||
        Number(b.name === last) - Number(a.name === last) ||
        used(a) - used(b),
    );
}

/** What a pool last offered each person, and the logins that just failed. Engines are built anew for each turn, so it stays with the pool. */
const known = new WeakMap<Pool, { offered: Map<string, Account[]>; failed: Map<string, number> }>();
const knownOf = (pool: Pool) => known.get(pool) ?? known.set(pool, { offered: new Map(), failed: new Map() }).get(pool)!;
/** A login that failed is left alone this long by whatever waits for an account, so that it doesn't start and fail all the time. */
const LOGIN_PAUSE_MS = 60_000;

export class AutoEngine implements SessionEngine {
  readonly id: string;
  constructor(
    private opts: {
      pool: Pool;
      route: Routing;
      adapters: Record<Engine, Adapter>;
      owner: string;
      cwd: string;
      scope?: string;
      benchmark?: boolean;
      // The host can check the actual delivery, not just the displayed role name. Such a host also keeps what no account can
      // run and lets it go on by itself, so the text says so.
      accepts?: (id: string, author: Principal) => boolean;
      // Verified human Factory members. The pool decides which capacity they may spend.
      members?: (author: Principal) => boolean;
      /** Whether this chat is the owner's alone (docs/factory-team.md, "Which account a chat's text goes to"). Nothing of
       *  it, a summary included, goes to an account that the owner didn't connect, whoever the turn is for. */
      ownersAlone?: (sessionId: string) => boolean;
    },
  ) {
    const r = opts.route;
    this.id = r.pin ?? r.only ?? "auto · " + r.preferred + " first";
  }

  authorize(author: Principal) {
    return (
      (author.kind === "user" && author.id === this.opts.owner) ||
      (author.kind === "agent" && this.opts.accepts?.(author.id, author) === true) ||
      (author.kind === "user" && this.opts.members?.(author) === true)
    );
  }

  /** The accounts that may run this chat's work of this person now, the best first, and what they read when there is none. */
  private async choose({ sessionId, author, initiator }: Omit<TurnFor, "ledger">, o: { sticky?: string | undefined; wanted?: SessionRequest["account"]; look?: true } = {}) {
    const { pool, route, accepts } = this.opts, whose = initiator?.id ?? this.opts.owner, now = Date.now();
    const chosen = (a: Account) => a.name === o.wanted?.name && !a.lent;
    const say = (e: NoAccount) => accepts && !o.wanted?.only ? e.waiting(author.kind === "user" ? "message" : "work", now) : e;
    const alone = !!this.opts.ownersAlone?.(sessionId);
    if (alone && initiator && initiator.id !== this.opts.owner) throw new InitiatorRefused("This chat is the owner's alone. What somebody else started doesn't run here.");
    let usable: Account[];
    try { usable = await pool.accounts(author, initiator); }
    catch (e) { throw e instanceof NoAccount ? say(e) : e; }
    // An account without a holder is one of this host's, so it is the owner's.
    const offered = alone ? usable.filter((a) => !a.lent && (!a.holder || a.holder === "user:" + this.opts.owner)) : usable;
    const { failed, offered: last } = knownOf(pool);
    last.set(whose + this.roomKey({ sessionId }), offered);
    const fitting = offered.filter((a) => fits(a, route) && (!o.wanted?.only || chosen(a)));
    // What each account that was tried answered.
    const tried = new Map<string, "limit" | "auth">();
    if (o.look) {
      await pool.look?.(fitting);
      for (const a of fitting) if ((failed.get(a.name) ?? 0) + LOGIN_PAUSE_MS > now) tried.set(a.name, "auth");
    }
    const choices = candidates(offered, pool, route, o.sticky).filter((a) => (!o.wanted?.only || chosen(a)) && !tried.has(a.name))
      .sort((a, b) => Number(chosen(b)) - Number(chosen(a)));
    return { choices, tried, nobody: () => say(noAccount({ whose, offered, fitting, limits: (name) => pool.limits(name), tried, kept: offered.length < usable.length,
      signin: whose === this.opts.owner ? pool.unavailable?.() : undefined })) };
  }
  /** The owner's own chats may use fewer accounts than the owner's other work. */
  roomKey({ sessionId }: Pick<TurnFor, "sessionId">) { return this.opts.ownersAlone?.(sessionId) ? "\nowner's chat" : ""; }
  room({ sessionId, author, initiator: by, look }: TurnFor): Promise<NoAccount | undefined> | undefined {
    const { pool, route } = this.opts, initiator = author.kind === "user" ? author : by;
    const { offered, failed } = knownOf(pool), last = offered.get((initiator?.id ?? this.opts.owner) + this.roomKey({ sessionId }));
    // Asking for the accounts takes a moment. As long as one of the last ones has room, no turn waits for that.
    if (!look && last && candidates(last, pool, route).some((a) => (failed.get(a.name) ?? 0) + LOGIN_PAUSE_MS <= Date.now())) return;
    return this.choose({ sessionId, author, initiator }, { look: true }).then(({ choices, nobody }) => choices.length ? undefined : nobody(),
      (e) => e instanceof NoAccount ? e : undefined);
  }

  async run(req: SessionRequest): Promise<TurnResult> {
    const { pool, route, adapters, cwd } = this.opts;
    const { sessionId, ledger, signal, author } = req;
    if (!this.authorize(author)) {
      throw new Error("This session has no subscription belonging to the requester.");
    }
    const log = (kind: EventKind, payload: unknown) =>
      ledger.append(sessionId, {
        kind,
        author: kind === "message.agent" ? req.agent : { kind: "system", id: "loxomi" },
        payload,
      });
    const all = ledger.branch(sessionId);
    // The turn's input: a person's or peer's message.user, or a host Queue wake.
    const request = [...all].reverse().find((e) => e.kind === "message.user" || e.kind === QUEUE_WAKE)!;
    const wake = queueWakeOf(request);
    // The board news this turn starts with. The loop records it right after the input.
    const opening = all.slice(all.indexOf(request));
    const news = opening.map(boardNewsOf).find((n) => n);
    // The people and their work as this turn starts. Older ones are out of date, so no handoff has them.
    const team = opening.map(teamNowOf).find((t) => t);
    const teamInput = team ? team + "\n\n" : "";
    // A delegated job has its own conversation, so nothing from the worker's
    // other jobs fills its context. Reopening the job continues that one. Each
    // scheduled check starts clean, and everything else continues the main one.
    const thread = threadOf(request) ?? null;
    const own = () => turnsByThread(ledger.branch(sessionId), request.id).filter((t) => t.thread === thread);
    const history = () => own().flatMap((t) => t.events);
    const mine = own(), start = mine.flatMap((t) => t.events);
    // The main conversation has not seen the jobs done since its last turn.
    const turns = turnsByThread(all, request.id);
    const since = turns.slice(0, -1).map((t) => t.thread).lastIndexOf(null);
    const elsewhere = thread === null && !wake ? [...new Set(turns.slice(since + 1, -1).map((t) => t.thread))].filter((t) => typeof t === "number") : [];
    // A failed start or interrupted turn is not a session change. Preserve
    // the last successful binding through older failed-start handoff events.
    // Binding, role, model, account and branch checks below still apply.
    const lastStop = [...start].reverse().find(e => e.kind === "turn.completed");
    // A host that was killed closed nothing. Its last turn here still names the native session it ran in.
    // So does a turn whose CLI ended early. Twice in a row, that session itself may be the reason, so it is left.
    const before = mine.at(-2)?.events;
    const cut = (events?: LedgerEvent[]) => !!events?.some((e) => e.kind === ENGINE_CUT);
    const killed = before && (cut(before) ? !cut(mine.at(-3)?.events) : !before.some((e) => e.kind === "turn.completed")) ? new Set(before) : undefined;
    // A session that goes on still has the message that its author took back since its last answer.
    const answered = start.map((e) => e.kind === "turn.completed" && (e.payload as { stopReason?: string }).stopReason === "end").lastIndexOf(true);
    const back = start.slice(answered + 1).filter((e) => e.kind === TAKEN_BACK).map((e) => takenBack(start, e)).filter(Boolean).join("\n");
    const recovering = !!killed || ["aborted", "error"].includes((lastStop?.payload as {stopReason?: string})?.stopReason ?? "");
    const previous = [...start]
      .reverse()
      .find(
        (e) =>
          e.kind === "ext.engine.saved" ||
          (e.kind === "ext.engine.session" && !!killed?.has(e)) ||
          (e.kind === "session.compacted" && (!recovering || (e.payload as {reason?: string}).reason !== "session change")) ||
          (e.kind === "ext.engine.started" && !recovering) ||
          e.kind === "branch.merged" ||
          e.kind === "ext.agent.configured" ||
          e.kind === "ext.agent.idle",
      );
    // A worker can be reconfigured during an active turn. Its late save
    // must not revive the old skill when the next assignment starts.
    const roleRevision = [...all].reverse().find((e) => e.kind === "ext.agent.configured")?.id;
    const prior = previous?.kind === "ext.engine.saved" || previous?.kind === "ext.engine.session" ? (previous.payload as Saved) : undefined;
    const saved = prior?.roleRevision === roleRevision ? prior : undefined;
    const lastStarted = [...start].reverse().find((e) => e.kind === "ext.engine.started") ??
      [...all].reverse().find((e) => e.kind === "ext.engine.started" && !(e.payload as { chosen?: boolean }).chosen);
    const sticky = (lastStarted?.payload as { account?: string } | undefined)?.account;
    const initiator = author.kind === "user" ? author : req.initiator;
    const apart = !!req.apart || (!!initiator && initiator.id !== this.opts.owner);
    const personal = !apart && initiator?.id === this.opts.owner ? req.nativeTools : undefined;
    const workspaceTools = new Set(["bash", "read", "ls", "write", "edit"]);
    const wanted = req.account;
    const { choices, tried, nobody } = await this.choose({ sessionId, author, initiator }, { sticky, wanted });
    if (!choices.length) throw nobody();
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    const result: TurnResult = {
      text: "",
      stopReason: "aborted",
      usage,
      toolRounds: 0,
      autoContinues: 0,
    };
    // How much of each native session is counted already. A turn that failed or was cut off has its last count here too.
    const counted = new Map<string, NonNullable<Meter["counted"]>>();
    for (const e of all) {
      const known = e.kind === "ext.engine.usage" ? (e.payload as Meter).counted : undefined;
      if (known) counted.set(known.session, known);
    }
    let last = sticky;
    let reason = "selection";
    const handoff = (events: LedgerEvent[], why: string) => {
      const summary = checkpoint(events);
      // A summary that carries machine-turn content is itself internal, even
      // when a human turn triggers it.
      if (events.length) ledger.append(sessionId, {
        kind: "session.compacted", author: { kind: "system", id: "loxomi" },
        payload: { summary, cutEventId: events.at(-1)!.id, reason: why },
        ...(events.some((e) => e.internal) ? { internal: true as const } : {}),
      });
      return summary;
    };
    const attempted = new Set<string>();
    // Whether the model did anything in this turn, and whether an empty one was already tried again.
    let worked = false, again = false;
    const notes = () =>
      ledger.branch(sessionId).filter((e) => e.kind === "message.user" || e.kind === "message.agent" || e.kind === "tool.result");
    const recall = {
      name: "recall_session",
      description:
        "Look up original user instructions, replies and tool results omitted from the handoff. Pass a search term, or an event ID and optional character offset.",
      inputSchema: {
        type: "object",
        properties: { search: { type: "string" }, id: { type: "string" }, offset: { type: "integer" } },
      },
    };
    // A session whose tool list changed since it was saved starts fresh on a
    // provider that cannot gain tools, with the usual ledger handoff.
    // Read again every turn, so an edit reaches running agents without a restart.
    const rules = loadInstructions(cwd, { projectOnly: apart });
    const rulesKey = createHash("sha256").update(instructionsBlock(rules)).digest("hex").slice(0, 32);
    const text = createHash("sha256").update(req.instructions.join("\n\n")).digest("hex").slice(0, 32);
    const memories = req.memories ?? [];
    outer: for (const account of choices) {
      if (signal.aborted) break;
      if (attempted.has(account.name)) continue;
      attempted.add(account.name);
      // Adapters with a native offline benchmark profile. Others keep the dispatcher.
      const dispatcher = !!account.lent || account.name.startsWith("team-") || account.name.startsWith("sub-");
      const nativeTools = dispatcher || (this.opts.benchmark && !NATIVE_BENCHMARK.has(account.provider)) ? undefined : personal;
      const scope = (this.opts.scope ?? "main") +
        (!nativeTools ? "" : this.opts.benchmark ? ":native-benchmark" : ":native-workspace") +
        // Each person's sessions on a shared account are their own, apart from the holder's.
        (account.lent ? ":lent:" + (initiator?.id ?? "") : "") +
        // Never one that the owner's own turns filled with their setup, nor one with what LM remembers of another teammate.
        (apart ? ":apart:" + (initiator?.id ?? "") : "");
      // A coordination-only turn continues the native session with the CLI's own tools off.
      const builtins = nativeTools?.off ? undefined : nativeTools;
      // A CLI with its own tools reads its own rules file, except Claude Code in a benchmark, which loads
      // no settings. Give it the others, so agents on either CLI follow the same rules.
      const reads = builtins && !(this.opts.benchmark && account.provider === "claude") ? account.provider : undefined;
      const projectRules = instructionsBlock(rules.filter(f => !reads || !f.readBy?.includes(reads)));
      // Native and dispatcher sessions must never resume one another.
      const specs = nativeTools ? req.tools.filter(t => !workspaceTools.has(t.name)) : req.tools;
      const deferred = nativeTools ? req.deferredTools?.filter(t => !workspaceTools.has(t.name)) : req.deferredTools;
      const tools = toolsFingerprint([...specs, recall, ...(deferred ?? [])]);
      let resume =
        saved &&
        account.name === saved.account &&
        saved.provider === account.provider &&
        saved.cwd === cwd &&
        saved.scope === scope &&
        (!FIXED_AT_START.has(account.provider) || (saved.tools === tools && (saved.rules ?? rulesKey) === rulesKey))
          ? saved.session
          : undefined;
      let selectedModel = resume ? saved?.model : undefined;
      // A turn that was cut off may never have read what it was told.
      let told = resume && !recovering ? saved?.told : undefined, heard = resume ? saved?.text : undefined;
      /** LM's own lines, which open the input. A session that is new hears everything. */
      const opening = () => {
        const lines = [req.facts && turnNote(req.facts, told), memoryNote(memories, told)].filter(Boolean).join("\n");
        told = nowTold(req.facts, memories, told);
        return lines && lines + "\n\n";
      };
      const afresh = () => { told = heard = undefined; return opening(); };
      const prefix = start.slice(0, start.findIndex((e) => e.id === request.id));
      // What the person in this turn didn't write themselves. It comes before their message (Attempt.prelude).
      let prelude = (reason === "selection" ? opening() : "") + quoted(
        (reason !== "selection" || resume || !prefix.some((e) => e.kind === "message.user" || e.kind === QUEUE_WAKE)
          ? resume && back ? back + "\n\n" : ""
          : handoff(prefix, "session change") + "\n\n") +
        (elsewhere.length
          ? "Since your last turn here you worked on Queue tasks " + elsewhere.map((id) => "#" + id).join(", ") +
            " in their own conversations. Read them with factory_task when they matter.\n\n"
          : "") +
        teamInput +
        (news ? boardInput(news) + "\n\n" : ""));
      let prompt = prelude + (wake ? quoted(wakePrompt(wake)) : withFilesManifest(attributedRequest(author, request.payload), request));
      if (author.kind !== "user") prelude = prompt;
      // A wake turn's prompt is host-written throughout: the reference, plus any
      // handoff of earlier history, the people's open work and labelled board news. A steering continuation is checked again below.
      // A scheduled wake-up carries an agent's own words and a message over MCP those of an agent outside LM. They go out
      // the same way: never as something a person typed.
      let wakeInput = !!wake || (author.kind === "agent" && author.id.startsWith("monitor:")) || fromOutside(author);
      // The wake events this attempt's prompt carries, for the channel trace.
      let wakeIds = wake ? [request.id] : [];
      if (reason !== "selection") {
        resume = undefined;
        prelude = afresh() + quoted(teamInput + handoff(history(), reason));
        prompt = prelude += "\nContinue request " + request.id + " (retrieve with recall_session if shortened).";
      }
      for (;;) {
        if (signal.aborted) break outer;
        log("ext.engine.started", {
          provider: account.provider,
          account: account.name,
          tags: account.tags,
          ...(account.holder ? { holder: account.holder } : {}),
          ...(account.lent ? { lent: true } : {}),
          ...(wanted ? { chosen: true } : {}),
          reason,
          from: last,
          // An old session, or one that somebody's edit reached. The provider reads this conversation again at full price.
          ...(resume && heard !== text ? { instructions: "changed" } : {}),
        });
        last = account.name;
        let limits: Limits | undefined;
        let meter: Meter | undefined;
        let preparedForQuota = false;
        // Never let an old partial response stand in for the new engine's answer.
        result.text = "";
        const binding = (session: string): Saved => ({
          account: account.name, provider: account.provider, session, ...(selectedModel ? { model: selectedModel } : {}),
          cwd, scope, tools, rules: rulesKey,
          // A turn that did nothing may have ended before the new instructions were in.
          text: resume && !worked ? heard : text, ...(told ? { told } : {}),
          ...(roleRevision ? { roleRevision } : {}),
        });
        let named: string | undefined;
        const effort = nativeEffort(req.settings ?? (req.effort ? { shared: req.effort } : {}))[account.provider];
        // Wakes mixed with a person's or peer's steer go out as plain text with them.
        if (!wakeInput && wakeIds.length)
          log(QUEUE_WAKE_CHANNEL, { wakes: wakeIds, provider: account.provider, channel: "text", reason });
        const count = () => {
          for (const key of ["inputTokens", "cachedInputTokens", "outputTokens"] as const) usage[key] += meter?.[key] ?? 0;
        };
        const running = adapters[account.provider].run({
          account,
          ...(apart ? { apart: true as const } : {}),
          ...(initiator ? { initiator } : {}),
          turn: { id: request.id, agent: req.agent.id },
          cwd,
          prompt,
          ...(prelude ? { prelude: prelude.length } : {}),
          ...(wakeInput ? {
            wake: true,
            // The trace of what the model received for this host input.
            ...(wakeIds.length ? { inputChannel: (channel: "synthetic" | "text") =>
              log(QUEUE_WAKE_CHANNEL, { wakes: wakeIds, provider: account.provider, channel, reason }) } : {}),
          } : {}),
          instructions: [...(projectRules ? [projectRules] : []), ...req.instructions].join("\n\n"),
          ...(builtins ? { nativeTools: {
            ...(this.opts.benchmark ? { benchmark: true } : {}),
            job: req.sessionId,
            ...(builtins.noEdits ? { noEdits: true } : {}),
            confirm: builtins.confirm,
            ...(builtins.workdir ? { workdir: builtins.workdir } : {}),
            ...(builtins.checked ? { checked: builtins.checked } : {}),
            trace(callId, tool, phase, step, command) {
              worked = true;
              if (phase === "started") result.toolRounds++;
              builtins.trace(callId, tool, phase, step, command);
            },
          } } : {}),
          tools: [...specs, recall],
          ...(deferred ? { deferredTools: deferred } : {}),
          signal,
          ...(resume ? { resume, ...(heard !== text ? { changed: true as const } : {}) } : {}),
          ...(resume && counted.has(resume) ? { counted: counted.get(resume)! } : {}),
          ...(resume && selectedModel ? { resumeModel: selectedModel } : {}),
          ...(effort ? { effort } : {}),
          ...(req.images?.length && !(resume && reason === "steering") ? { images: req.images } : {}),
          ...(req.previewSteering ? { previewSteering: req.previewSteering } : {}),
          ...(req.onSteering ? { onSteering: req.onSteering } : {}),
          call: async (call, callSignal) => {
            if (nativeTools && workspaceTools.has(call.tool)) return "denied: use the CLI's native workspace tools";
            if (signal.aborted || callSignal?.aborted) return "denied: interrupted";
            worked = true;
            result.toolRounds++;
            if (call.tool === "recall_session") {
              const originals = notes();
              const query = (call.input ?? {}) as { search?: string; id?: string; offset?: number };
              const original = (e: LedgerEvent) =>
                e.kind === "tool.result" ? String((e.payload as { output: string }).output) : String(e.payload);
              if (query.id) {
                const match = originals.find((e) => e.id === query.id);
                const offset = Math.max(0, Math.trunc(query.offset ?? 0));
                return match ? original(match).slice(offset, offset + 8000) : "event not found";
              }
              const term = String(query.search ?? "").toLowerCase();
              return JSON.stringify(
                originals
                  .filter((e) => (term ? original(e).toLowerCase().includes(term) : e.kind === "message.user"))
                  .slice(-20)
                  .map((e) => ({ id: e.id, author: e.author.kind === "user" ? { kind: "user", id: inPrompt(e.author.id) } : e.author, kind: e.kind, preview: original(e).slice(0, 240) })),
              );
            }
            let output = await req.call(call, callSignal);
            if (callSignal?.aborted) return "denied: interrupted";
            // Trim only the wire copy. Both ends of a stack trace are useful,
            // and the model can still page through the original without rerunning it.
            if (output.length > 24000) {
              const event = notes()
                .reverse()
                .find((e) => e.kind === "tool.result" && (e.payload as { callId: string }).callId === call.id);
              if (event) {
                output =
                  output.slice(0, 12000) +
                  "\n[Middle omitted. " +
                  output.length +
                  " characters. Use recall_session with id " +
                  event.id +
                  " and offset 12000 for the next 8000 characters.]\n" +
                  output.slice(-8000);
              }
            }
            // Preserve tool data. Unacknowledged input gets its own continuation below.
            return output;
          },
          model(model, state) {
            if (state === "selected") selectedModel = model;
            log("ext.engine.model", { model, state });
          },
          compacted() { told = undefined; },
          nativeSession(id) {
            if (id !== named) log("ext.engine.session", binding(named = id));
          },
          effortResult(requested, sent, why) {
            log("ext.engine.effort", { provider: account.provider, requested, sent, ...(why ? { reason: why } : {}) });
          },
          text(value) {
            if (value) {
              worked = true;
              result.text = value;
              log("message.agent", value);
            }
          },
          usage(value) {
            meter = value;
            if (value.counted) counted.set(value.counted.session, value.counted);
            log("ext.engine.usage", value);
          },
          quota(value) {
            limits = value;
            pool.record(account.name, value);
            log("ext.engine.quota", { account: account.name, ...value });
            if (value.used >= 90 && !preparedForQuota) {
              preparedForQuota = true;
              const events = history();
              log("ext.engine.checkpoint", { summary: checkpoint(events), cutEventId: events.at(-1)?.id });
            }
          },
        });
        let attempt: Awaited<typeof running>;
        try { attempt = await running; } catch (e) {
          count();
          if (e instanceof EngineCut) log(ENGINE_CUT, { provider: account.provider, ...e.how });
          throw failedTurn(e, usage);
        }
        count();
        if (usage.outputTokens) worked = true;
        if (signal.aborted || attempt.outcome === "aborted") {
          const session = attempt.session ?? resume;
          if (session) log("ext.engine.saved", binding(session));
          log("turn.completed", { ...result, text: undefined, requestedBy: author });
          return result;
        }
        if (attempt.outcome === "resume" && resume) {
          reason = "native session unavailable";
          resume = undefined;
          prelude = afresh() + quoted(teamInput + handoff(history(), reason));
          prompt = prelude += "\nContinue request " + request.id + ".";
          continue;
        }
        if (attempt.outcome === "limit" || attempt.outcome === "auth") {
          reason = attempt.outcome === "limit" ? "quota exhausted" : "login unavailable";
          tried.set(account.name, attempt.outcome);
          if (attempt.outcome === "auth") knownOf(pool).failed.set(account.name, Date.now());
          if (attempt.outcome === "limit") {
            // Its last figures say when it has room again only if they show the window that is full (task 1494).
            const last = limits as Limits | undefined, reset = last && last.used >= 100 ? last.resetsAt ?? 0 : 0;
            pool.record(account.name, reset > Date.now() ? { used: 100, resetsAt: reset } : { used: 100, resetsAt: Date.now() + 300_000, guess: true });
          }
          log("ext.engine.unavailable", { account: account.name, reason });
          continue outer;
        }
        if (attempt.outcome !== "end" && attempt.outcome !== "context") throw failedTurn(new Error("Could not open session."), usage);
        // The engine closed the turn before the model did anything, so the message is still unhandled.
        // Try it once more, away from the native session that swallowed it. Never repeat a turn that worked.
        if (attempt.outcome === "end" && !worked) {
          if (again)
            throw failedTurn(new NoModelOutput("The model gave no output for this message, also after a retry in a fresh session. " +
              "Nothing was done. Send the message again, or check the " + account.provider + " account."), usage);
          again = true;
          reason = "no model output";
          resume = undefined;
          prelude = afresh() + quoted(teamInput + handoff(history(), reason));
          prompt = prelude += "\nContinue request " + request.id + ".";
          continue;
        }
        // Both CLIs compact in place. Keep the native ID even if the CLI rejects
        // an oversized turn, so the next request can resume without replaying it.
        resume = attempt.session ?? resume;
        heard = text;
        const waiting = attempt.outcome === "end" ? req.steering() : [];
        if (waiting.length) {
          const said = waiting.filter((s) => typeof s === "string"), others = waiting.filter((s) => typeof s !== "string");
          prelude = (resume ? "" : afresh()) + [...(resume ? [] : [checkpoint(history())]), ...others.map((s) => s.text)].map(quoted).join("\n") + (said.length && (!resume || others.length) ? "\n" : "");
          prompt = prelude + said.join("\n");
          // Host input only if every joined input is a Queue wake reference or board news.
          wakeInput = waiting.every((s) => typeof s !== "string" && !("agent" in s));
          wakeIds = waiting.flatMap((s) => (typeof s !== "string" && "wake" in s ? [s.id] : []));
          reason = "steering";
          continue;
        }
        if (resume) log("ext.engine.saved", binding(resume));
        if (attempt.outcome === "context")
          throw failedTurn(new Error("The provider reached its context limit. Loxomi did not retry the request. Try a shorter message."), usage);
        result.stopReason = "end";
        break outer;
      }
    }
    if (!signal.aborted && result.stopReason !== "end") {
      handoff(history(), reason);
      throw failedTurn(nobody(), usage);
    }
    log("turn.completed", { ...result, text: undefined, requestedBy: author });
    return result;
  }
}
