// Projections: pure functions of a branch (root→leaf event path).
// Deterministic given (branch, opts) — the property the whole multiplayer and
// crash-recovery story rests on (DESIGN.md §4.2, TESTING.md layer 1).

import type { LedgerEvent, Principal } from "./types";
import type { ImageAttachment } from "./agent/images";
import { BOARD_NEWS, boardInput, boardNewsOf } from "./agent/board";
import { inPrompt } from "./factory/people";
import { TEAM_NOW, teamNowOf } from "./agent/team";
import { QUEUE_WAKE, queueWakeOf, wakeInput } from "./agent/wake";
import { withFilesManifest } from "./agent/files";

export interface ContextMessage {
  role: "user" | "assistant" | "system";
  /** Attributed rendering, e.g. "[alice]: ..." for multi-user sessions. */
  text: string;
  images?: ImageAttachment[];
  toolCall?: { id: string; tool: string; input: unknown; author: Principal };
  toolResult?: { callId: string; output: string };
}

export interface CompactionPayload {
  summary: string;
  /** Events at or before this id are replaced by the summary. */
  cutEventId: string;
}

export interface ProjectionOpts {
  /** Private to the current turn. Neither history nor replay stores image bytes. */
  imagesByEvent?: ReadonlyMap<string, ImageAttachment[]>;
  /** Standing per-principal memory blocks re-emitted after every compaction
   *  (DESIGN.md §4.3 — pins must survive compaction by construction). */
  identityCards?: string[];
}

function authorLabel(p: Principal): string {
  if (p.kind === "user") return inPrompt(p.name ?? p.id);
  if (p.kind === "agent" && p.agentId) return `agent ${p.id} (${p.agentId})`;
  if (p.kind === "agent") return p.onBehalfOf ? `agent(for ${p.onBehalfOf})` : "agent";
  return `system:${p.id}`;
}

/**
 * Render a branch into the message array sent to the model.
 * - user/agent/system messages become attributed messages
 * - tool.call / tool.result pairs stay adjacent
 * - the LAST session.compacted event on the branch folds everything at or
 *   before its cut into a single summary message, followed by identity cards
 * - memory.injected becomes a system block (the injection is in the ledger,
 *   so "what did the model actually see" is always answerable)
 */
export function contextProjection(branch: LedgerEvent[], opts: ProjectionOpts = {}): ContextMessage[] {
  // Find the last compaction whose cut point is on this branch.
  let cutIndex = -1;
  let summary: string | null = null;
  for (let i = branch.length - 1; i >= 0; i--) {
    const evt = branch[i]!;
    if (evt.kind !== "session.compacted") continue;
    const payload = evt.payload as CompactionPayload;
    const idx = branch.findIndex((e) => e.id === payload.cutEventId);
    if (idx !== -1) {
      // Never cut between a tool call and its result: if the cut lands on a
      // tool.call whose result comes after, retreat the cut before the call.
      let safeIdx = idx;
      const cutEvt = branch[idx]!;
      if (cutEvt.kind === "tool.call") safeIdx = idx - 1;
      cutIndex = safeIdx;
      summary = payload.summary;
      break;
    }
  }

  const out: ContextMessage[] = [];
  if (summary !== null) {
    out.push({ role: "system", text: `<conversation-summary>\n${summary}\n</conversation-summary>` });
    for (const card of opts.identityCards ?? []) {
      out.push({ role: "system", text: card });
    }
  }

  // What a tool wrote into the chat while it ran comes after its result, so that the pair stays adjacent.
  const open = new Set<string>(), said: ContextMessage[] = [];
  for (let i = cutIndex + 1; i < branch.length; i++) {
    const evt = branch[i]!;
    switch (evt.kind) {
      case "message.user": {
        const images = opts.imagesByEvent?.get(evt.id);
        out.push({ role: "user", text: withFilesManifest(`[${authorLabel(evt.author)}]: ${String(evt.payload)}`, evt),
          ...(images?.length ? { images } : {}) });
        break;
      }
      case QUEUE_WAKE: {
        // A host Queue reference rides as system context, never as a person's words.
        const wake = queueWakeOf(evt);
        if (wake) out.push({ role: "system", text: wakeInput(wake) });
        break;
      }
      case BOARD_NEWS: {
        // Other agents' words are labelled data, never system context.
        const news = boardNewsOf(evt);
        if (news) out.push({ role: "user", text: boardInput(news) });
        break;
      }
      case TEAM_NOW: {
        const team = teamNowOf(evt);
        if (team) out.push({ role: "user", text: team });
        break;
      }
      case "message.agent":
        (open.size ? said : out).push({ role: "assistant", text: String(evt.payload) });
        break;
      case "message.system":
        out.push({ role: "system", text: String(evt.payload) });
        break;
      case "tool.call": {
        const p = evt.payload as { tool: string; input: unknown; callId?: string };
        if (p.callId) open.add(p.callId);
        out.push({
          role: "assistant",
          text: "",
          toolCall: { id: p.callId ?? evt.id, tool: p.tool, input: p.input, author: evt.author },
        });
        break;
      }
      case "tool.result": {
        const p = evt.payload as { callId?: string; output?: unknown };
        out.push({
          role: "user",
          text: "",
          toolResult: { callId: p.callId ?? "", output: String(p.output ?? "") },
        });
        open.delete(p.callId ?? "");
        if (!open.size) out.push(...said.splice(0));
        break;
      }
      case "memory.injected":
        out.push({ role: "system", text: String(evt.payload) });
        break;
      case "branch.started": {
        // Awareness without noise: the main conversation learns WHO started
        // a parallel stream and on what — never the stream's transcript.
        const p = evt.payload as { by: string; task: string };
        out.push({ role: "system", text: `[${p.by} started a parallel stream: ${p.task}]` });
        break;
      }
      case "branch.merged": {
        const p = evt.payload as { by: string; summary: string; mergeOk: boolean; mergeOutput?: string };
        out.push({
          role: "system",
          text:
            `[${p.by}'s parallel stream merged. Summary: ${p.summary}]` +
            (p.mergeOk ? "" : `\n[file merge FAILED, needs human resolution: ${p.mergeOutput ?? "conflicts"}]`),
        });
        break;
      }
      case "presence.joined": {
        // The agent must KNOW who is in the room: an ask_user addressed to a
        // guest is only possible if their arrival is part of the context.
        // Timeline-only presence meant the model reasoned from the roster as
        // of its last message and denied that new joiners existed.
        const p = evt.payload as { role?: string };
        const who = authorLabel(evt.author);
        out.push({
          role: "system",
          text: `[${who} joined the session${p?.role ? ` as ${p.role}` : ""} — they are present now and can be addressed directly, e.g. ask_user(of: "${evt.author.kind === "user" ? inPrompt(evt.author.id) : who}")]`,
        });
        break;
      }
      case "presence.left":
        out.push({ role: "system", text: `[${authorLabel(evt.author)} left the session]` });
        break;
      case "session.compacted":
        break; // handled above; older compactions are superseded
      default:
        break; // drafts, grants etc. are timeline-only
    }
  }
  out.push(...said);
  return out;
}

/** Timeline projection: everything clients render, from a cursor. */
export function timelineProjection(events: LedgerEvent[], afterId?: string): LedgerEvent[] {
  if (!afterId) return events;
  return events.filter((e) => e.id > afterId);
}
