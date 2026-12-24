// The agent asking a human a question mid-turn.
//
// Multiplayer changes what this tool is. In a single-player harness "ask the
// user" has exactly one meaning; here a session can have several people in
// it, and the useful question is often for a specific one of them — the
// person who owns the credential, wrote the code, or made the decision. So
// the tool takes WHO alongside WHAT, the ledger records both, and the CLI
// routes the prompt to that person.
//
// Pure: asking a question never leases a workspace.

import { inPrompt, personName } from "../factory/people";
import type { Principal } from "../types";
import type { ToolDef } from "./tools";

export interface AskRequest {
  question: string;
  /** Who the agent wants an answer from. Absent → whoever is driving. */
  of?: string;
  /** Suggested answers, when the question is a choice rather than open. */
  options?: string[];
}

export interface AskOpts {
  /**
   * Deliver the question and resolve with the answer. The caller owns
   * routing: a terminal prompts locally, a server routes to that participant
   * and waits.
   */
  ask: (req: AskRequest, signal?: AbortSignal) => Promise<{ answer: string; from: Principal }>;
  /** Who is in the session, so the model knows who it may address. */
  roster?: () => Principal[];
  /** Only a turn that a person started may ask. An agent working on a job decides itself. */
  chatOnly?: boolean;
  /** Passes the question on when an agent outside LM started this turn (task 884). It returns what the asking agent
   *  reads, without waiting for the answer. Undefined: the question is for a person here. */
  outside?: (question: string, author: Principal) => string | undefined;
}

export function askUserTool(opts: AskOpts): ToolDef {
  return {
    spec: {
      name: "ask_user",
      description: [
        "Ask a person ONE question and wait for their answer.",
        "Use it when you genuinely cannot proceed without a human decision — a missing credential, an ambiguous requirement, a choice only they can make.",
        "Ask exactly one thing: a single sentence, no numbered sub-questions. Several decisions means several calls, which lets each one be answered separately and by different people.",
        "Whenever the answer is one of a known set, pass `options` — they render as a pick-list the person selects with arrow keys, which is faster and less ambiguous than free text.",
        "Do not use it to narrate progress or to ask permission for work you were already asked to do.",
        "`of` names the participant best placed to answer; omit it to ask whoever is driving.",
      ].join(" "),
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string", description: "A single question, in one sentence. Never a numbered list of questions." },
          of: { type: "string", description: "Which participant to ask, by name." },
          options: {
            type: "array",
            items: { type: "string" },
            description:
              "The possible answers, when they are a known set. Rendered as a selectable list. Keep each one short — a few words, not a sentence.",
          },
        },
        required: ["question"],
      },
    },
    grounded: false,
    intentExempt: true,
    capability: () => null,
    run: async (input, ctx) => {
      const { question, of, options } = input as AskRequest;
      const choices = Array.isArray(options) && options.length ? "\nPossible answers: " + options.join(" · ") : "";
      const passed = typeof question === "string" && question.trim() ? opts.outside?.(question.trim() + choices, ctx.author) : undefined;
      if (passed !== undefined) return passed;
      if (opts.chatOnly && ctx.author.kind !== "user")
        return "error: nobody is waiting in this turn. Decide yourself within what you may do and record the decision on the task, or mark it blocked with the question for your coordinator. For a step only the owner can allow, use factory_ask_owner.";
      if (typeof question !== "string" || question.trim().length === 0) {
        return "error: question is required";
      }
      // A model that batches "(1) … (2) … (3) …" into one call produces an
      // unanswerable wall of text and forces one reply to cover three
      // decisions. Refuse it here so the guidance is enforced, not merely
      // suggested.
      if (/\(\s*[23]\s*\)|\b[23]\.\s/.test(question)) {
        return "error: ask one question per call. Split the numbered parts into separate ask_user calls so each can be answered on its own — and by a different person if that suits.";
      }
      const known = (opts.roster?.() ?? []).filter((p) => p.kind === "user").map((p) => p.id);
      // Case-insensitive, because the model addresses people the way prose
      // does ("Kabir") while ids are lowercase ("kabir"). Resolve to the
      // canonical id so routing downstream matches the roster exactly.
      const canonical = of ? known.find((k) => [k, inPrompt(k), personName(k)].some((name) => name.toLowerCase() === of.toLowerCase())) : undefined;
      if (of && known.length > 0 && canonical === undefined) {
        // Better to say who IS here than to silently ask the wrong person.
        return `error: nobody called '${of}' is in this session. Present: ${known.map(inPrompt).join(", ")}`;
      }
      const { answer, from } = await opts.ask({
        question: question.trim(),
        ...(canonical ?? of ? { of: canonical ?? of } : {}),
        ...(Array.isArray(options) && options.length > 0 ? { options } : {}),
      }, ctx.signal);
      // Attribute the answer: in a shared session, who replied is part of the
      // answer, and the model must not assume it was the person it asked.
      return `${from.kind === "user" ? inPrompt(from.id) : "system"} answered: ${answer}`;
    },
  };
}
