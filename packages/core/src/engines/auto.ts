import { instructionsBlock, loadInstructions } from "../agent/instructions";
import type { TurnResult } from "../agent/loop";
import type { EventKind, LedgerEvent, Principal } from "../types";
import { InitiatorRefused, NoModelOutput, type Account, type Adapter, type Engine, type Limits, type Meter, type SessionEngine, type SessionRequest, type UserPrincipal } from "./session";
import { createHash } from "node:crypto";
import { nativeEffort } from "../agent/effort";
import { attributedRequest, checkpoint, fromOutside } from "./continuity";
import { withFilesManifest } from "../agent/files";
import { boardInput, boardNewsOf } from "../agent/board";
import { teamNowOf } from "../agent/team";
import { inPrompt } from "../factory/people";
import { QUEUE_WAKE, QUEUE_WAKE_CHANNEL, queueWakeOf, threadOf, turnsByThread, wakeInput as wakeText } from "../agent/wake";

export interface Pool {
  /** The requester lets a pool restrict capacity to what that principal may
   *  spend. `initiator` is the host-derived human the work is billed to; for
   *  an agent author it is the only basis for choosing capacity. A pool that
   *  cannot verify it throws a message the turn reports. Pools that ignore
   *  both keep the host's single-owner behavior. */
  accounts(author?: Principal, initiator?: UserPrincipal): Promise<Account[]>;
  limits(name: string): Limits | undefined;
  record(name: string, limits: Limits): void;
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
type Saved = { account: string; provider: Engine; session: string; model?: string; cwd: string; scope: string; roleRevision?: string; tools?: string; rules?: string };
// Providers whose native session registers its tool list and its own rules file
// once, at thread start. Codex's thread/resume accepts no tools, so a resumed
// thread would keep a stale list. Claude rebuilds both every run.
const NATIVE_BENCHMARK = new Set<string>(["codex", "claude"]);
const FIXED_AT_START: ReadonlySet<Engine> = new Set(["codex"]);
function toolsFingerprint(tools: { name: string; inputSchema?: unknown }[]) {
  const entries = tools.map((t) => [t.name, t.inputSchema ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 32);
}

export function candidates(accounts: Account[], pool: Pool, route: Routing, last?: string, now = Date.now()) {
  const used = (a: Account) => {
    const state = pool.limits(a.name);
    if (!state || (state.resetsAt && state.resetsAt <= now)) return 0;
    return state.used;
  };
  return accounts
    .filter(
      (a) =>
        (!route.only || a.provider === route.only) &&
        (!route.pin || a.name === route.pin) &&
        route.tags?.every((tag) => a.tags.includes(tag)) !== false &&
        used(a) < 100,
    )
    .sort(
      (a, b) =>
        // A person's own accounts first, whatever the engine. One shared with them only when none of theirs is left.
        Number(!!a.lent) - Number(!!b.lent) ||
        Number(b.provider === route.preferred) - Number(a.provider === route.preferred) ||
        Number(b.name === last) - Number(a.name === last) ||
        used(a) - used(b),
    );
}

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
      // The host can check the actual delivery, not just the displayed role name.
      accepts?: (id: string, author: Principal) => boolean;
      // Verified human Factory members. The pool decides which capacity they may spend.
      members?: (author: Principal) => boolean;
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
    const before = mine.at(-2)?.events;
    const killed = before && !before.some((e) => e.kind === "turn.completed") ? new Set(before) : undefined;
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
      [...all].reverse().find((e) => e.kind === "ext.engine.started");
    const sticky = (lastStarted?.payload as { account?: string } | undefined)?.account;
    const initiator = author.kind === "user" ? author : req.initiator;
    const apart = !!req.apart || (!!initiator && initiator.id !== this.opts.owner);
    const personal = !apart && initiator?.id === this.opts.owner ? req.nativeTools : undefined;
    const workspaceTools = new Set(["bash", "read", "ls", "write", "edit"]);
    const offered = await pool.accounts(author, initiator);
    const choices = candidates(offered, pool, route, sticky);
    if (!choices.length)
      throw initiator && initiator.id !== this.opts.owner
        ? new InitiatorRefused(offered.some((a) => a.lent)
          ? `No account ${initiator.id} can use is available for this work (quota or provider), so it was not run.`
          : `No subscription of ${initiator.id} is available for this work (quota or provider). It was not run on another account.`)
        : new Error(pool.unavailable?.() ?? "No matching subscription available. Check lm accounts list and quota resets.");
    const result: TurnResult = {
      text: "",
      stopReason: "aborted",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      toolRounds: 0,
      autoContinues: 0,
    };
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
        // Never one that the owner's own turns filled with their setup.
        (apart ? ":apart" : "");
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
      const prefix = start.slice(0, start.findIndex((e) => e.id === request.id));
      // What the person in this turn didn't write themselves. It comes before their message (Attempt.prelude).
      let prelude =
        (reason !== "selection" || resume || !prefix.some((e) => e.kind === "message.user" || e.kind === QUEUE_WAKE)
          ? ""
          : handoff(prefix, "session change") + "\n\n") +
        (elsewhere.length
          ? "Since your last turn here you worked on Queue tasks " + elsewhere.map((id) => "#" + id).join(", ") +
            " in their own conversations. Read them with factory_task when they matter.\n\n"
          : "") +
        teamInput +
        (news ? boardInput(news) + "\n\n" : "");
      let prompt = prelude + (wake ? wakeText(wake) : withFilesManifest(attributedRequest(author, request.payload), request));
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
        prelude = teamInput + handoff(history(), reason);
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
          reason,
          from: last,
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
          ...(roleRevision ? { roleRevision } : {}),
        });
        let named: string | undefined;
        const effort = nativeEffort(req.settings ?? (req.effort ? { shared: req.effort } : {}))[account.provider];
        // Wakes mixed with a person's or peer's steer go out as plain text with them.
        if (!wakeInput && wakeIds.length)
          log(QUEUE_WAKE_CHANNEL, { wakes: wakeIds, provider: account.provider, channel: "text", reason });
        const attempt = await adapters[account.provider].run({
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
            trace(callId, tool, phase, step, command) {
              worked = true;
              if (phase === "started") result.toolRounds++;
              builtins.trace(callId, tool, phase, step, command);
            },
          } } : {}),
          tools: [...specs, recall],
          ...(deferred ? { deferredTools: deferred } : {}),
          signal,
          ...(resume ? { resume } : {}),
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
        const usage = meter as Meter | undefined;
        if (usage)
          for (const key of ["inputTokens", "cachedInputTokens", "outputTokens"] as const)
            result.usage[key] += usage[key];
        if (result.usage.outputTokens) worked = true;
        if (signal.aborted || attempt.outcome === "aborted") {
          const session = attempt.session ?? resume;
          if (session) log("ext.engine.saved", binding(session));
          log("turn.completed", { ...result, text: undefined, requestedBy: author });
          return result;
        }
        if (attempt.outcome === "resume" && resume) {
          reason = "native session unavailable";
          resume = undefined;
          prelude = teamInput + handoff(history(), reason);
          prompt = prelude += "\nContinue request " + request.id + ".";
          continue;
        }
        if (attempt.outcome === "limit" || attempt.outcome === "auth") {
          reason = attempt.outcome === "limit" ? "quota exhausted" : "login unavailable";
          if (attempt.outcome === "limit") {
            const reset = (limits as Limits | undefined)?.resetsAt ?? 0;
            pool.record(account.name, { used: 100, resetsAt: reset > Date.now() ? reset : Date.now() + 300_000 });
          }
          log("ext.engine.unavailable", { account: account.name, reason });
          continue outer;
        }
        if (attempt.outcome !== "end" && attempt.outcome !== "context") throw new Error("Could not open session.");
        // The engine closed the turn before the model did anything, so the message is still unhandled.
        // Try it once more, away from the native session that swallowed it. Never repeat a turn that worked.
        if (attempt.outcome === "end" && !worked) {
          if (again)
            throw new NoModelOutput("The model gave no output for this message, also after a retry in a fresh session. " +
              "Nothing was done. Send the message again, or check the " + account.provider + " account.");
          again = true;
          reason = "no model output";
          resume = undefined;
          prelude = teamInput + handoff(history(), reason);
          prompt = prelude += "\nContinue request " + request.id + ".";
          continue;
        }
        // Both CLIs compact in place. Keep the native ID even if the CLI rejects
        // an oversized turn, so the next request can resume without replaying it.
        resume = attempt.session ?? resume;
        const waiting = attempt.outcome === "end" ? req.steering() : [];
        if (waiting.length) {
          const said = waiting.filter((s) => typeof s === "string"), others = waiting.filter((s) => typeof s !== "string");
          prelude = [...(resume ? [] : [checkpoint(history())]), ...others.map((s) => s.text)].join("\n") + (said.length && (!resume || others.length) ? "\n" : "");
          prompt = prelude + said.join("\n");
          // Host input only if every joined input is a Queue wake reference or board news.
          wakeInput = waiting.every((s) => typeof s !== "string" && !("agent" in s));
          wakeIds = waiting.flatMap((s) => (typeof s !== "string" && "wake" in s ? [s.id] : []));
          reason = "steering";
          continue;
        }
        if (resume) log("ext.engine.saved", binding(resume));
        if (attempt.outcome === "context")
          throw new Error("The provider reached its context limit. Loxomi did not retry the request. Try a shorter message.");
        result.stopReason = "end";
        break outer;
      }
    }
    if (!signal.aborted && result.stopReason !== "end") {
      handoff(history(), reason);
      throw new Error((reason === "login unavailable" && pool.unavailable?.()) ||
        "No available subscription left (" + reason + "). Work saved to the session.");
    }
    log("turn.completed", { ...result, text: undefined, requestedBy: author });
    return result;
  }
}
