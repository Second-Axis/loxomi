// Contract discovery, signing, and — with a persist hook — authoring as
// tools (progressive disclosure, same pattern as skills): the prompt carries
// only a marker on locked tools; the model queries the book for terms when
// it actually needs a tool, signs with a restatement, and the tool unlocks
// for the session. Discovery and signing are intent-exempt and never
// themselves contract-gated; contract_bind is deliberately neither — binding
// a rule that governs everyone in the session is a consequential act, so it
// carries intent and can itself be policy-gated ("contract_bind": {"*":
// "ask"} puts contract creation behind a human confirmation).

import { type Contract, type ContractBook, type ContractChecker, type ContractMode } from "../policy/contracts";
import type { ToolDef } from "./tools";

export interface ContractToolsOpts {
  /** Persist a newly bound contract (the project book file). Providing this
   *  is what enables contract_bind: a bind must outlive the process, and a
   *  live-only bind that silently vanished on restart would be worse than no
   *  tool at all. */
  persist?: (contract: Contract) => void | Promise<void>;
  /** Remove a contract from the project book file — enables contract_unbind.
   *  Must throw for contracts the project book does not own (personal book,
   *  org book): those are removable only by a human, at their source. */
  unpersist?: (id: string) => void | Promise<void>;
}

const MODES: ContractMode[] = ["inject", "sign", "verify"];

function validateChecker(raw: unknown): ContractChecker | undefined | { error: string } {
  if (raw === undefined || raw === null) return undefined;
  const c = raw as Partial<ContractChecker> & { kind?: string };
  if (c.kind === "regex") {
    if (typeof (c as { pattern?: unknown }).pattern !== "string") return { error: "a regex checker needs a string `pattern`" };
    try {
      new RegExp((c as { pattern: string }).pattern, (c as { flags?: string }).flags);
    } catch (e) {
      return { error: `invalid checker pattern: ${e instanceof Error ? e.message : e}` };
    }
    return c as ContractChecker;
  }
  if (c.kind === "judge") {
    if (typeof (c as { prompt?: unknown }).prompt !== "string") return { error: "a judge checker needs a string `prompt`" };
    return c as ContractChecker;
  }
  return { error: "checker.kind must be 'regex' or 'judge'" };
}

export function contractTools(book: ContractBook, opts: ContractToolsOpts = {}): ToolDef[] {
  const bindTool: ToolDef[] = opts.persist
    ? [
        {
          spec: {
            name: "contract_bind",
            description:
              "Bind a NEW contract in this workspace: it takes effect immediately in this session and is persisted to the project contract book (.secondaxis/contracts.json). Append-only — an existing id cannot be replaced or removed; loosening a rule is a human's file edit, never yours. Use when a participant asks for a standing rule on how a tool must be used.",
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", description: "Short kebab-case id, e.g. no-external-email." },
                mode: {
                  type: "string",
                  enum: ["inject", "sign", "verify"],
                  description:
                    "inject: terms delivered once per session at first matching call. sign: tools lock until the terms are signed with a restatement. verify: a checker runs on EVERY matching call.",
                },
                terms: { type: "string", description: "The rule itself, in plain language. This is what gets presented, signed, or enforced." },
                tools: { type: "string", description: "Glob over tool names this binds, e.g. mcp__gmail__* or bash. At least one of tools/intents is required." },
                intents: { type: "string", description: "Regex matched against a call's stated intent, e.g. send|share|post." },
                checker: {
                  type: "object",
                  description:
                    'verify-mode enforcement. STRONGLY prefer regex: deterministic, free, and enforced in every context — {"kind":"regex","pattern":"...","forbid":true,"field":"body","reason":"..."} (forbid=true bans matches, absent requires them; to ban a tool outright, forbid "[\\s\\S]*"). Use a judge ({"kind":"judge","prompt":"..."}) ONLY when the rule is a semantic property of content that no pattern can express — a judge costs a model call per matching invocation, and the judge sees only the call input, never the conversation.',
                },
              },
              required: ["id", "mode", "terms"],
            },
          },
          grounded: false,
          capability: () => null,
          run: async (input, ctx) => {
            const raw = input as {
              id?: string;
              mode?: string;
              terms?: string;
              tools?: string;
              intents?: string;
              checker?: unknown;
            };
            const id = String(raw.id ?? "").trim();
            if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return "error: id must be short kebab-case (letters, digits, dashes)";
            if (book.list().some((c) => c.id === id)) {
              return `error: contract '${id}' already exists — contracts are append-only; pick a new id or ask a human to edit the book`;
            }
            if (!MODES.includes(raw.mode as ContractMode)) return "error: mode must be inject, sign, or verify";
            const terms = String(raw.terms ?? "").trim();
            if (terms.length === 0) return "error: terms are required — a contract with no terms binds nothing";
            if (!raw.tools && !raw.intents) {
              return "error: bind to something — give a `tools` glob and/or an `intents` regex";
            }
            if (raw.intents !== undefined) {
              try {
                new RegExp(String(raw.intents));
              } catch (e) {
                return `error: invalid intents regex: ${e instanceof Error ? e.message : e}`;
              }
            }
            const checker = validateChecker(raw.checker);
            if (checker && "error" in checker) return `error: ${checker.error}`;
            if (raw.mode === "verify" && checker === undefined) {
              return "error: verify mode needs a checker — without one there is nothing to verify";
            }

            const contract: Contract = {
              id,
              mode: raw.mode as ContractMode,
              terms,
              ...(raw.tools !== undefined ? { tools: String(raw.tools) } : {}),
              ...(raw.intents !== undefined ? { intents: String(raw.intents) } : {}),
              ...(checker !== undefined ? { checker } : {}),
              // Attribution: the human whose ask this is, not the agent.
              owner: ctx.author.kind === "user" ? ctx.author.id : (ctx.author as { onBehalfOf?: string }).onBehalfOf ?? ctx.author.id,
            };
            // Persist FIRST: if the file write fails the bind must not exist
            // only in memory, where it would silently die with the process.
            await opts.persist!(contract);
            book.add([contract]);
            return [
              `bound '${id}' [${contract.mode}] — live in this session and persisted to the project book.`,
              contract.tools ? `Binds tools: ${contract.tools}.` : "",
              contract.intents ? `Binds intents: /${contract.intents}/.` : "",
              contract.mode === "sign" ? "Matching tools are now locked until signed (including for you, from the next call)." : "",
            ]
              .filter((s) => s.length > 0)
              .join(" ");
          },
        },
      ]
    : [];

  const unbindTool: ToolDef[] =
    opts.unpersist
      ? [
          {
            spec: {
              name: "contract_unbind",
              description:
                "Remove a contract from this workspace's project book, on a participant's request. Guarded: the harness requires a human confirmation for every unbind, and only the contract's owner may remove their own rule. Contracts from the personal or org book, or merged from another member's profile, cannot be unbound here.",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string", description: "The contract id to remove, e.g. no-external-email." } },
                required: ["id"],
              },
            },
            grounded: false,
            capability: () => null,
            run: async (input, ctx) => {
              const id = String((input as { id?: string }).id ?? "").trim();
              const existing = book.list().find((c) => c.id === id);
              if (!existing) return `error: no contract '${id}' is bound`;
              // Namespaced ids ("kabir/x", "org/x") were merged in from a
              // profile or the org book — owned elsewhere, removed there.
              if (id.includes("/")) {
                return `error: '${id}' was merged from ${id.startsWith("org/") ? "the org book" : "a member's profile"} — it can only be removed at its source, by its owner`;
              }
              const requester = ctx.author.kind === "user" ? ctx.author.id : ((ctx.author as { onBehalfOf?: string }).onBehalfOf ?? "");
              if (existing.owner !== undefined && existing.owner !== requester) {
                return `error: '${id}' is ${existing.owner}'s rule — only they can unbind it. Ask them.`;
              }
              // Unpersist FIRST, mirroring bind: if the file refuses (not the
              // project book's contract), nothing changes in the live book.
              await opts.unpersist!(id);
              book.remove(id);
              return `unbound '${id}' — removed from this session and the project book. Sessions already running elsewhere keep it until they restart.`;
            },
          },
        ]
      : [];

  return [
    ...bindTool,
    ...unbindTool,
    {
      spec: {
        name: "contracts_for",
        description:
          "Look up the contracts bound to a tool (or list every contract when no tool is given). Returns each contract's id, mode, and full terms. Query before first use of a tool marked as contract-bound.",
        inputSchema: {
          type: "object",
          properties: { tool: { type: "string", description: "Tool name, e.g. mcp__gmail__send_email." } },
        },
      },
      grounded: false,
      capability: () => null,
      intentExempt: true,
      run: async (input) => {
        const { tool } = (input ?? {}) as { tool?: string };
        const contracts = tool ? book.forTool(tool) : [...book.list()];
        if (contracts.length === 0) return tool ? `no contracts bound to ${tool}` : "no contracts in this workspace";
        return contracts
          .map((c) =>
            [
              `contract '${c.id}' [${c.mode}]${c.owner ? ` (owner: ${c.owner})` : ""}${c.tools ? ` — binds ${c.tools}` : ""}`,
              c.terms,
              c.mode === "sign" ? `Sign with contract_sign before using the tools it binds.` : "",
            ]
              .filter((s) => s.length > 0)
              .join("\n"),
          )
          .join("\n\n");
      },
    },
    {
      spec: {
        name: "contract_sign",
        description:
          "Sign a contract for this session, unlocking the tools it binds. The restatement must express the terms in your own words — it is recorded on the ledger.",
        inputSchema: {
          type: "object",
          properties: {
            contract: { type: "string", description: "The contract id, e.g. human-voice." },
            restatement: { type: "string", description: "One or two lines: what these terms require of you, in your own words." },
          },
          required: ["contract", "restatement"],
        },
      },
      grounded: false,
      capability: () => null,
      intentExempt: true,
      run: async (input, ctx) => {
        const { contract, restatement } = input as { contract: string; restatement: string };
        const result = book.sign(ctx.sessionId, String(contract ?? ""), String(restatement ?? ""));
        if (!result.ok) return `error: ${result.error}`;
        ctx.emit?.("contract.signed", { contract: result.contract.id, ack: restatement });
        return `signed '${result.contract.id}' for this session — the tools it binds are unlocked`;
      },
    },
  ];
}
