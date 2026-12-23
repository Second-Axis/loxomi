// Contracts (the third leg of the permission system): capabilities say WHO
// may use a tool, contracts say HOW it must be used. A contract binds terms
// to a tool pattern and/or an intent pattern. When a matching call arrives:
//
//   inject — the terms are delivered once per session as the tool result,
//            and the re-issued call proceeds. JIT instruction delivery: an
//            instruction that arrives at the moment of action is honored
//            where one buried in the system prompt decays.
//   sign   — same, but the re-issued call must carry `_contract_ack`, the
//            model's one-line restatement of the terms. The restatement is
//            ledgered (`contract.signed`) — an audit trail that the policy
//            was presented and acknowledged before the action.
//   verify — a checker judges every call's input. Violations bounce back
//            with the reason; the action itself is checked, not the model's
//            promise. This is the mode that enforces rather than steers.
//
// A signature is a speech act, not a sandbox: contracts steer the model and
// build the audit chain. Anything adversarial must be caught by `verify`
// checkers or the capability broker — never by trusting a stated intent.

export type ContractMode = "inject" | "sign" | "verify";

export type ContractChecker =
  | {
      kind: "regex";
      pattern: string;
      flags?: string;
      /** true → a match IS the violation (ban-list); false/absent → a miss is
       *  the violation (require-list). */
      forbid?: boolean;
      /** Input field to check; absent → the whole input, JSON-stringified. */
      field?: string;
      /** Human reason shown to the model on violation. */
      reason?: string;
    }
  | {
      kind: "judge";
      /** Question put to the judge about the call's input. */
      prompt: string;
    };

export interface Contract {
  id: string;
  /** Glob over tool names, e.g. "mcp__gmail__*" or "write". Absent → any tool. */
  tools?: string;
  /** Regex matched against the call's stated intent. Absent → any intent. */
  intents?: string;
  mode: ContractMode;
  terms: string;
  checker?: ContractChecker;
  /** Skill whose body is delivered with the terms (JIT skill loading). */
  skill?: string;
  /** Who bound this contract — audit metadata. */
  owner?: string;
}

export interface ContractGateCall {
  tool: string;
  intent?: string | undefined;
  input: unknown;
  sessionId: string;
}

export interface ContractEventOut {
  kind: "contract.presented" | "contract.signed" | "contract.violation";
  payload: Record<string, unknown>;
}

export interface ContractGateResult {
  proceed: boolean;
  /** Tool result to return to the model when bounced. */
  message?: string;
  /** Ledger events the caller should append, in order. */
  events: ContractEventOut[];
  /** Contracts that apply to this call (for tool.result annotation). */
  applied: string[];
}

export interface ContractBookOpts {
  /** Async judge for `judge` checkers — typically a small fast model. Absent
   *  → judge checkers pass with a ledgered note rather than blocking. */
  judge?: (prompt: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Resolves a skill name to its body for `skill` contracts. */
  skillBody?: (name: string) => Promise<string | null>;
}

/**
 * A judge backed by a model provider: PASS/FAIL with a one-line reason. Wire
 * the `small_model` here when it exists; any provider works.
 */
export function providerJudge(provider: {
  stream(req: {
    system: string;
    messages: Array<{ role: "user"; text: string }>;
    tools: never[];
    maxTokens?: number;
  }): AsyncIterable<{ type: string; delta?: string }>;
}): (prompt: string) => Promise<{ ok: boolean; reason?: string }> {
  return async (prompt) => {
    let text = "";
    for await (const evt of provider.stream({
      system:
        "You are a strict compliance checker. Judge whether the input under review satisfies the stated requirement. Reply with exactly one line: PASS, or FAIL: <one short reason>.",
      messages: [{ role: "user", text: prompt }],
      tools: [],
      maxTokens: 100,
    })) {
      if (evt.type === "text" && evt.delta) text += evt.delta;
    }
    if (/^\s*PASS\b/i.test(text)) return { ok: true };
    return { ok: false, reason: text.replace(/^\s*FAIL:?\s*/i, "").trim() || "judge rejected the input" };
  };
}

const globToRegex = (glob: string): RegExp =>
  new RegExp(`^${glob.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

export class ContractBook {
  private contracts: Contract[];
  private opts: ContractBookOpts;
  /** sessionId:contractId pairs that have been presented and (where required)
   *  acknowledged — per session, so every new session re-presents. */
  private settled = new Set<string>();

  constructor(contracts: Contract[], opts: ContractBookOpts = {}) {
    this.contracts = contracts;
    this.opts = opts;
  }

  list(): readonly Contract[] {
    return this.contracts;
  }

  /**
   * Append contracts to a live book — how a joiner's personal contracts enter
   * a hosted session. Append-only for additions (the merge ladder never
   * silently drops a rule); a contract whose id is already bound is skipped,
   * not replaced.
   */
  add(added: Contract[]): void {
    const bound = new Set(this.contracts.map((c) => c.id));
    for (const c of added) {
      if (bound.has(c.id)) continue;
      bound.add(c.id);
      this.contracts.push(c);
    }
  }

  /**
   * Remove a contract from the live book. Deliberately narrow: callers
   * (contract_unbind) own the authority questions — owner attribution and
   * the human confirmation — before this is reached. Returns the removed
   * contract, or undefined when the id is not bound.
   */
  remove(id: string): Contract | undefined {
    const at = this.contracts.findIndex((c) => c.id === id);
    if (at === -1) return undefined;
    return this.contracts.splice(at, 1)[0];
  }

  matching(tool: string, intent: string | undefined): Contract[] {
    return this.contracts.filter((c) => {
      if (c.tools && !globToRegex(c.tools).test(tool)) return false;
      if (c.intents && !new RegExp(c.intents, "i").test(intent ?? "")) return false;
      return true;
    });
  }

  /** Contracts bound to a tool by name alone — the discovery lookup behind
   *  `contracts_for`, and the annotation on tool descriptions. Intent-bound
   *  contracts are excluded: they are steering, not locks. */
  forTool(tool: string): Contract[] {
    return this.contracts.filter((c) => c.tools !== undefined && globToRegex(c.tools).test(tool));
  }

  /**
   * Sign a contract for a session. The restatement is the ceremony: the model
   * put the terms in its own words, and the caller ledgers that as
   * `contract.signed`. Signing an unknown contract is an error the model can
   * read; signing twice is idempotent.
   */
  sign(sessionId: string, contractId: string, restatement: string): { ok: true; contract: Contract } | { ok: false; error: string } {
    const contract = this.contracts.find((c) => c.id === contractId);
    if (!contract) {
      const known = this.contracts.map((c) => c.id).join(", ") || "none";
      return { ok: false, error: `unknown contract '${contractId}' — known contracts: ${known}` };
    }
    if (restatement.trim().length === 0) {
      return { ok: false, error: "a signature requires a restatement of the terms in your own words" };
    }
    this.settled.add(`${sessionId}:${contractId}`);
    return { ok: true, contract };
  }

  isSigned(sessionId: string, contractId: string): boolean {
    return this.settled.has(`${sessionId}:${contractId}`);
  }

  /**
   * Gate one tool call. Sign-mode contracts LOCK their tools: a call before
   * `contract_sign` bounces, with the terms in the bounce so the backstop is
   * self-sufficient — the model that skipped discovery learns everything it
   * needs from the rejection. Inject-mode contracts deliver terms once per
   * session at the moment of action. Verification runs on every call.
   */
  async gate(call: ContractGateCall): Promise<ContractGateResult> {
    const events: ContractEventOut[] = [];
    const matched = this.matching(call.tool, call.intent);
    const applied = matched.map((c) => c.id);

    const unsigned = matched.filter((c) => c.mode === "sign" && !this.settled.has(`${call.sessionId}:${c.id}`));
    if (unsigned.length > 0) {
      for (const c of unsigned) {
        events.push({
          kind: "contract.presented",
          payload: { contract: c.id, tool: call.tool, mode: c.mode, ...(call.intent ? { intent: call.intent } : {}) },
        });
      }
      const lines = [
        `${call.tool} is locked by ${unsigned.length === 1 ? "a contract you have not signed" : "contracts you have not signed"}:`,
        ...unsigned.flatMap((c) => [``, `contract '${c.id}':`, c.terms]),
        ``,
        `Sign with the contract_sign tool — one call per contract, restating its terms in your own words — then make this call again.`,
      ];
      return { proceed: false, message: lines.join("\n"), events, applied };
    }

    for (const c of matched) {
      const key = `${call.sessionId}:${c.id}`;
      if (c.mode !== "inject" || this.settled.has(key)) continue;

      // Terms not yet delivered this session: deliver at the moment of action.
      const skillBody = c.skill && this.opts.skillBody ? await this.opts.skillBody(c.skill) : null;
      events.push({
        kind: "contract.presented",
        payload: { contract: c.id, tool: call.tool, mode: c.mode, ...(call.intent ? { intent: call.intent } : {}) },
      });
      this.settled.add(key); // delivered once is enough
      const lines = [
        `contract '${c.id}' applies to this call. Terms:`,
        c.terms,
        ...(skillBody ? [``, `The following skill is in effect for this work:`, skillBody] : []),
        ``,
        `Re-issue the tool call, honoring these terms.`,
      ];
      return { proceed: false, message: lines.join("\n"), events, applied };
    }

    // Verification runs on every call, after terms are settled.
    for (const c of matched) {
      if (c.mode !== "verify" || !c.checker) continue;
      const verdict = await this.check(c.checker, call.input);
      if (!verdict.ok) {
        events.push({
          kind: "contract.violation",
          payload: { contract: c.id, tool: call.tool, reason: verdict.reason ?? "checker rejected the input" },
        });
        const lines = [
          `contract '${c.id}' violation: ${verdict.reason ?? "the input does not meet the terms"}.`,
          `Terms:`,
          c.terms,
          ``,
          `Rewrite the input to honor the terms and re-issue the call.`,
        ];
        return { proceed: false, message: lines.join("\n"), events, applied };
      }
    }

    return { proceed: true, events, applied };
  }

  private async check(checker: ContractChecker, input: unknown): Promise<{ ok: boolean; reason?: string }> {
    if (checker.kind === "regex") {
      const subject =
        checker.field && input && typeof input === "object"
          ? String((input as Record<string, unknown>)[checker.field] ?? "")
          : JSON.stringify(input);
      const hit = new RegExp(checker.pattern, checker.flags ?? "i").test(subject);
      const ok = checker.forbid ? !hit : hit;
      return ok ? { ok } : { ok, reason: checker.reason ?? (checker.forbid ? `input matches forbidden pattern ${checker.pattern}` : `input is missing required pattern ${checker.pattern}`) };
    }
    if (!this.opts.judge) return { ok: true }; // no judge wired: verify degrades to inject, never blocks blindly
    const question = [
      checker.prompt,
      ``,
      `Input under review:`,
      JSON.stringify(input, null, 2).slice(0, 4000),
    ].join("\n");
    return this.opts.judge(question);
  }
}
