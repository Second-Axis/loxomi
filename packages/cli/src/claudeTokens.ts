import type { Tokens } from "@secondaxis/core";

// What a Claude turn used, from Claude Code's stream-json events (task 1095, seen on 2.1.358):
// - An assistant event is one block of a message, not a whole one. Each block repeats the message's id and the numbers
//   from its start, when almost nothing is written. The final ones come in the message_delta of --include-partial-messages,
//   and never for a helper (subagent).
// - A result says what the main agent used since the last result (`usage`) and what the session used, helpers included
//   (`modelUsage`). The second goes on counting in a resumed session, so it holds earlier turns too.
// - A Claude Code that is stopped sends no result.
type Json = Record<string, any>;
const NONE: Tokens = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
const KEYS = ["inputTokens", "outputTokens", "cachedInputTokens"] as const;
const each = (f: (key: (typeof KEYS)[number]) => number): Tokens => ({ inputTokens: f("inputTokens"), outputTokens: f("outputTokens"), cachedInputTokens: f("cachedInputTokens") });
const plus = (a: Tokens, b: Tokens) => each((k) => a[k] + b[k]);
const minus = (a: Tokens, b: Tokens) => each((k) => a[k] - b[k]);
const most = (a: Tokens, b: Tokens) => each((k) => Math.max(a[k], b[k]));
const n = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
const ofUsage = (u: Json | null | undefined): Tokens => ({ cachedInputTokens: n(u?.cache_read_input_tokens), outputTokens: n(u?.output_tokens),
  inputTokens: n(u?.input_tokens) + n(u?.cache_creation_input_tokens) + n(u?.cache_read_input_tokens) });
const ofModels = (models: Json): Tokens => Object.values(models).map((m: Json) => ({ cachedInputTokens: n(m?.cacheReadInputTokens), outputTokens: n(m?.outputTokens),
  inputTokens: n(m?.inputTokens) + n(m?.cacheCreationInputTokens) + n(m?.cacheReadInputTokens) })).reduce(plus, NONE);

export class ClaudeTokens {
  /** Messages since the last result, by id. `helper` is the call that started it, or "" for the main agent. */
  private live = new Map<string, { helper: string; used: Tokens }>();
  /** Messages that a result has counted. */
  private closed = new Set<string>();
  private settled = NONE;
  /** The message each agent writes now, and the helpers that have ended. */
  private writing = new Map<string, string>();
  private ended = new Set<string>();
  /** The size of the main agent's conversation at its last message. */
  context = 0;

  /** `before`: what LM has counted of this session in earlier turns. Undefined if it doesn't know. */
  constructor(private before: Tokens | undefined) {}

  /** What the turn used so far. After a result it is Claude Code's own total. */
  get turn(): Tokens { return [...this.live.values()].reduce((sum, m) => plus(sum, m.used), this.settled); }
  /** What LM has now counted of the whole session, for the next turn's `before`. */
  get session(): Tokens | undefined { return this.before && plus(this.before, this.turn); }

  /** Takes one event. Says whether it changed anything. */
  read(m: Json): boolean {
    const helper: string = m.parent_tool_use_id ?? "";
    if (m.type === "assistant") return this.message(m.message?.id ?? crypto.randomUUID(), helper, m.message?.usage);
    if (m.type === "stream_event" && m.event?.type === "message_start") {
      const id = m.event.message?.id ?? crypto.randomUUID();
      this.writing.set(helper, id);
      return this.message(id, helper, m.event.message?.usage);
    }
    if (m.type === "stream_event" && m.event?.type === "message_delta") {
      const id = this.writing.get(helper);
      return !!id && this.message(id, helper, m.event.usage);
    }
    if (m.type === "system" && m.subtype === "task_notification" && m.tool_use_id) this.ended.add(m.tool_use_id);
    if (m.type !== "result") return false;
    this.result(m);
    return true;
  }

  private message(id: string, helper: string, usage: Json | undefined): boolean {
    if (this.closed.has(id)) return false;
    const old = this.live.get(id)?.used ?? NONE, used = most(old, ofUsage(usage));
    if (KEYS.every((k) => used[k] === old[k])) return false;
    this.live.set(id, { helper, used });
    // A helper has a conversation of its own.
    if (!helper) this.context = used.inputTokens + used.outputTokens;
    return true;
  }

  private result(m: Json) {
    const main = ofUsage(m.usage), all = Object.keys(m.modelUsage ?? {}).length ? ofModels(m.modelUsage) : undefined;
    const turn = all && this.before && minus(all, this.before), least = plus(this.settled, main);
    if (turn && KEYS.every((k) => turn[k] >= least[k])) {
      this.settled = turn;
      this.close(() => true);
      return;
    }
    // LM doesn't know what the session's total held before this turn, or Claude Code lost a part of it when it was killed.
    // Then the main agent's own total counts, and of the helpers what they reported. The message a helper still writes
    // stays open, because this result may not hold it yet.
    const last = new Map([...this.live].map(([id, { helper }]) => [helper, id]));
    const done = (id: string, helper: string) => !helper || this.ended.has(helper) || last.get(helper) !== id;
    const sum = (of: (id: string, helper: string) => boolean) => [...this.live].filter(([id, { helper }]) => of(id, helper)).reduce((s, [, { used }]) => plus(s, used), NONE);
    this.settled = plus(plus(this.settled, most(main, sum((_, helper) => !helper))), sum((id, helper) => !!helper && done(id, helper)));
    if (all) this.before = most(minus(all, this.settled), NONE);
    this.close(done);
  }

  private close(which: (id: string, helper: string) => boolean) {
    for (const [id, { helper }] of this.live) if (which(id, helper)) { this.live.delete(id); this.closed.add(id); }
  }
}
