/**
 * Compact tool activity for the terminal.
 *
 * A turn that edits nine files used to print eighteen rows: a call and a
 * result for each. This reducer folds consecutive similar calls into one
 * group. The group is shown live in the status line ("Edited 4 files · 9
 * changes") and printed as a single row when the run ends, because the next
 * thing to say is an assistant message, an approval, a question, an error or
 * the end of the turn.
 *
 * Only presentation changes. Every call and result stays on the ledger, and
 * `SECONDAXIS_TOOL_ROWS=full` restores one row per call and result.
 */
import type { LedgerEvent } from "@secondaxis/core";
import * as ui from "./ui";

type Category = "edit" | "read" | "search" | "shell" | "message" | "other";

interface Group {
  category: Category;
  /** Tool label, only meaningful for "other". */
  tool: string;
  calls: number;
  changes: number;
  files: Set<string>;
  failed: number;
  pending: Set<string>;
  last: string;
}

/** The tool name without MCP or engine prefixes, lowercased. */
export function baseToolName(tool: string): string {
  const name = String(tool ?? "");
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
  return tail.replace(/^loxomi_/, "").toLowerCase();
}

function categorise(tool: string): Category {
  const name = baseToolName(tool);
  if (/^(?:edit|write|multiedit|multi_edit|apply_patch|str_replace_based_edit_tool|notebookedit|create_file)$/.test(name))
    return "edit";
  if (/^(?:read|view|read_file|cat)$/.test(name)) return "read";
  if (/^(?:ls|grep|glob|find|search|list_dir|list_files|rg)$/.test(name)) return "search";
  if (/^(?:bash|shell|exec_command|run_command|local_shell)$/.test(name)) return "shell";
  if (name === "message") return "message";
  return "other";
}

const field = (o: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  return "";
};

/** Files touched by one edit-like call and how many changes it makes. */
function editEffect(input: unknown): { files: string[]; changes: number } {
  const o = (input ?? {}) as Record<string, unknown>;
  const patch = field(o, "patch", "input");
  if (patch.includes("*** ")) {
    const files = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1]!.trim());
    const hunks = (patch.match(/^@@/gm) ?? []).length;
    return { files, changes: Math.max(hunks, files.length, 1) };
  }
  const path = field(o, "path", "file_path", "filePath", "notebook_path");
  const edits = Array.isArray(o.edits) ? o.edits.length : 0;
  return { files: path ? [path] : [], changes: Math.max(edits, 1) };
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function detailOf(tool: string, input: unknown): string {
  const o = (input ?? {}) as Record<string, unknown>;
  return ui.safeText(field(o, "command", "cmd", "path", "file_path", "pattern", "query", "name")).replace(/\s+/g, " ");
}

/** One line describing a group. Pure, so tests can assert exact counts. */
export function describeGroup(g: Group): string {
  let text: string;
  switch (g.category) {
    case "edit": {
      const only = g.files.size === 1 ? [...g.files][0]! : "";
      text = only ? `Edited ${only}` : `Edited ${plural(g.files.size || g.calls, "file")}`;
      text += ` · ${plural(g.changes, "change")}`;
      break;
    }
    case "read":
      text = g.files.size === 1 ? `Read ${[...g.files][0]}` : `Read ${plural(g.files.size || g.calls, "file")}`;
      break;
    case "search":
      text = g.calls === 1 && g.last ? `Searched ${g.last}` : `Searched ${plural(g.calls, "time")}`;
      break;
    case "shell":
      text = g.calls === 1 && g.last ? `Ran ${g.last}` : `Ran ${plural(g.calls, "command")}`;
      break;
    case "message":
      // Recipients only. The message body and delivery receipts stay on the ledger.
      text = g.files.size === 1 ? `Messaged ${[...g.files][0]}`
        : g.files.size ? `Messaged ${plural(g.files.size, "agent")}` : `Messaged ${plural(g.calls, "agent")}`;
      if (g.calls > g.files.size && g.files.size) text += ` · ${plural(g.calls, "message")}`;
      break;
    default: {
      const name = g.tool.replaceAll("_", " ");
      text = g.calls === 1 ? (g.last ? `${name} · ${g.last}` : name) : `${name} ×${g.calls}`;
    }
  }
  if (g.failed) text += ` · ${g.failed} failed`;
  return text;
}

export interface ActivityOptions {
  /** One row per call and result, as before. */
  full?: boolean;
  /** Terminal width; read lazily so resizes apply. */
  cols?: () => number;
}

export function fullToolRows(): boolean {
  const v = process.env.SECONDAXIS_TOOL_ROWS ?? process.env.SAH_TOOL_ROWS;
  return v === "full" || v === "verbose";
}

export class ToolActivity {
  private groups = new Map<string, Group>();
  private calls = new Map<string, { stream: string; label: string }>();
  readonly full: boolean;
  private cols: () => number;

  constructor(opts: ActivityOptions = {}) {
    this.full = opts.full ?? fullToolRows();
    this.cols = opts.cols ?? ui.termWidth;
  }

  /** Text for the live status line, or "" when no tool run is open. */
  live(streamId = "main"): string {
    const g = this.groups.get(streamId);
    if (!g) return "";
    return ui.truncateVisible(describeGroup(g) + (g.pending.size ? " …" : ""), Math.max(16, this.cols() - 40));
  }

  /**
   * Lines to print for one event, in order. `rendered` is what the full
   * renderer would have printed for it (null when the event is silent).
   */
  handle(evt: LedgerEvent, rendered: string | null): string[] {
    if (this.full) return rendered ? [rendered] : [];
    const stream = evt.streamId ?? "main";
    switch (evt.kind) {
      case "tool.call": {
        const p = evt.payload as { tool: string; input: unknown; callId?: string };
        const category = categorise(p.tool);
        const tool = baseToolName(p.tool);
        const out: string[] = [];
        let g = this.groups.get(stream);
        if (g && (g.category !== category || (category === "other" && g.tool !== tool))) {
          out.push(...this.flush(stream));
          g = undefined;
        }
        if (!g) {
          g = { category, tool, calls: 0, changes: 0, files: new Set(), failed: 0, pending: new Set(), last: "" };
          this.groups.set(stream, g);
        }
        g.calls++;
        g.last = detailOf(p.tool, p.input);
        if (category === "edit") {
          const { files, changes } = editEffect(p.input);
          for (const f of files) g.files.add(ui.safeText(f));
          g.changes += changes;
        } else if (category === "message") {
          const to = field((p.input ?? {}) as Record<string, unknown>, "to");
          if (to) g.files.add(ui.safeText(to).replace(/\s+/g, " ").slice(0, 60));
          g.last = "";
        } else if (category === "read") {
          const path = field((p.input ?? {}) as Record<string, unknown>, "path", "file_path");
          if (path) g.files.add(ui.safeText(path));
        }
        if (p.callId) {
          g.pending.add(p.callId);
          this.calls.set(p.callId, { stream, label: tool.replaceAll("_", " ") + (g.last ? " " + g.last : "") });
        }
        return out;
      }
      case "tool.result": {
        const p = evt.payload as { callId?: string; output: unknown; isError?: boolean };
        const call = p.callId ? this.calls.get(p.callId) : undefined;
        if (p.callId) this.calls.delete(p.callId);
        const g = this.groups.get(call?.stream ?? stream);
        if (p.callId) g?.pending.delete(p.callId);
        const output = String(p.output ?? "");
        if (!ui.toolResultFailed(output, p.isError)) return [];
        if (g) g.failed++;
        // Errors and denials are printed at once, never folded away.
        const label = call ? ui.truncateVisible(call.label, 40) + ": " : "";
        return [ui.resultLine(label + output, true)];
      }
      case "message.thinking":
        return [];
      case "turn.completed": {
        const p = evt.payload as { stopReason?: string };
        const out = this.flush(stream, p.stopReason === "aborted" ? "interrupted" : p.stopReason === "error" ? "stopped" : "");
        return rendered ? [...out, rendered] : out;
      }
      case "message.user":
        return rendered ? [...this.flush(stream), rendered] : this.flush(stream);
      default:
        return rendered ? [...this.flush(stream), rendered] : [];
    }
  }

  /** Close the open group for a stream and return its row. */
  flush(streamId = "main", ending = ""): string[] {
    const g = this.groups.get(streamId);
    if (!g) return [];
    this.groups.delete(streamId);
    for (const id of g.pending) this.calls.delete(id);
    let text = describeGroup(g);
    if (ending && g.pending.size) text += ` · ${ending}`;
    const body = ui.truncateVisible(text, Math.max(16, this.cols() - 6));
    const failed = g.failed > 0 || (ending !== "" && g.pending.size > 0);
    return ["  " + ui.paint("• ", failed ? ui.c.yellow : ui.c.gray) + ui.paint(body, ui.c.gray)];
  }

  /** Forget open groups, e.g. before replaying history on reconnect. */
  reset(): void {
    this.groups.clear();
    this.calls.clear();
  }
}

/** A compact row in the same style as a folded tool run. */
export function activityRow(text: string, warn = false, cols = ui.termWidth()): string {
  const body = ui.truncateVisible(ui.safeText(text).replace(/\s+/g, " "), Math.max(16, cols - 6));
  return "  " + ui.paint("• ", warn ? ui.c.yellow : ui.c.gray) + ui.paint(body, ui.c.gray);
}

const agentName = (value: unknown) => ui.safeText(String(value ?? "agent")).replace(/\s+/g, " ").slice(0, 60);

/**
 * Agent-to-agent traffic as one short row per logical message. Returns
 * undefined for events this does not own, null for redundant receipts.
 * Only presentation: the ledger, transport and what agents receive are
 * unchanged, and replay renders the same rows.
 */
export function agentEventRow(evt: LedgerEvent, cols = ui.termWidth()): string | null | undefined {
  switch (evt.kind) {
    // The send is already shown as "Messaged X"; the reply as "Received from X".
    case "ext.agent.sent":
    case "ext.agent.delivered":
      return null;
    case "ext.agent.idle":
      return activityRow("Received from " + agentName((evt.payload as { target?: unknown })?.target), false, cols);
    case "message.user": {
      const author = evt.author;
      if (author.kind !== "agent") return undefined;
      const [, wake, subject] = /^(report|approval|hook|watch|timer):(.*)$/.exec(author.id) ?? [];
      if (wake === "report") {
        // The idle receipt above is the visible reply. Show only a failed end.
        const body = String(evt.payload ?? "");
        let reason = "";
        try { reason = String((JSON.parse(body.slice(body.indexOf("{"))) as { reason?: unknown }).reason ?? ""); } catch { /* older text */ }
        return reason && reason !== "end" ? activityRow(agentName(subject) + " stopped · " + agentName(reason), true, cols) : null;
      }
      // The approval prompt is the actionable row for this notice.
      if (wake === "approval") return null;
      if (wake === "timer") return activityRow("Scheduled check", false, cols);
      if (wake) return activityRow("Event received for " + agentName(subject), false, cols);
      return activityRow("Received from " + agentName(author.id), false, cols);
    }
    default:
      return undefined;
  }
}
