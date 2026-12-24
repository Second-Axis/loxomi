import { nativePreview, visibleText, type LedgerEvent } from "@secondaxis/core";
import type { Frame } from "./lineEditor";
import * as ui from "./ui";

export type Decision = "approved" | "denied";
export type Approval = {
  id: string;
  sessionId: string;
  stream: string;
  tool: string;
  reason: string;
  detail: string;
  /** A worker's approval mirrored into this chat by the host. */
  relay?: string;
};
type Tool = { tool: string; input: unknown; callId: string };
type Request = {
  approvalId: string;
  callId?: string;
  tool: string;
  owner: { id: string; kind: string };
  intent?: string;
  relay?: { worker?: unknown; name?: unknown; preview?: unknown };
  capability?: string;
  confirmation?: boolean;
  input?: unknown;
};
type Event = Pick<LedgerEvent, "sessionId" | "streamId" | "kind" | "payload">;

// Only accept an unambiguous target from the session in front of the user.
export function pickApproval<T extends { id: string; sessionId: string }>(
  items: T[],
  sessionId: string,
  prefix = "",
) {
  const matches = items.filter((a) => a.sessionId === sessionId && a.id.startsWith(prefix));
  if (matches.length > 1) throw new Error("Multiple pending requests. Use /approvals and enter a unique ID.");
  return matches[0];
}

function preview(tool: Tool | undefined) {
  if (!tool) return "Tool arguments unavailable";
  const args = tool.input as Record<string, unknown> | null;
  const text =
    tool.tool === "bash" && typeof args?.command === "string" && Object.keys(args).length === 1
      ? args.command
      : JSON.stringify(
          tool.input ?? {},
          (name, value) =>
            /^(?:token|password|api[_-]?key|authorization|secret)$/i.test(name) ? "[hidden]" : value,
          2,
        );
  return ui.safeText(visibleText(text));
}

// Use the existing session events. No tool input needs to be added to the
// cross-session approval endpoint. Older servers did not send callId on requests.
export class ApprovalQueue {
  private calls = new Map<string, Tool>();
  private active = new Map<string, Approval>();
  constructor(private readonly user: string) {}
  current(sessionId: string, stream = "main") {
    return [...this.active.values()].find((a) => a.sessionId === sessionId && a.stream === stream);
  }
  /** Treat requests the host relayed into this chat as part of this session. */
  here<T extends { id: string; sessionId: string }>(items: T[], sessionId: string): T[] {
    return items.map(a => this.active.get(a.id)?.relay && this.active.get(a.id)?.sessionId === sessionId
      ? { ...a, sessionId } : a);
  }
  remove(id: string) {
    this.active.delete(id);
  }
  observe(event: Event) {
    const { sessionId, kind } = event;
    const stream = event.streamId ?? "main";
    const prefix = sessionId + "\0" + stream + "\0";
    if (kind === "tool.call") {
      const tool = event.payload as Tool;
      this.calls.set(prefix + tool.callId, tool);
    } else if (kind === "tool.result") {
      this.calls.delete(prefix + (event.payload as Tool).callId);
    } else if (kind === "approval.requested" || kind === "ext.approval.relayed") {
      const p = event.payload as Request;
      if ((kind === "ext.approval.relayed") !== !!p.relay) return;
      if (p.owner?.kind !== "user" || p.owner.id !== this.user) return;
      const matches = [...this.calls].filter(
        ([id, t]) => id.startsWith(prefix) && t.tool === p.tool && (!p.callId || p.callId === t.callId),
      );
      const relay = p.relay && typeof p.relay.worker === "string" ? p.relay : undefined;
      // A native CLI action has no tool.call here; its request carries the host-built preview.
      const native = !relay && typeof p.capability === "string"
        ? nativePreview({ capability: p.capability, confirmation: p.confirmation === true, toolCall: { tool: p.tool, input: p.input } }) : undefined;
      this.active.set(p.approvalId, {
        id: p.approvalId,
        sessionId,
        stream,
        tool: ui.safeText(p.tool),
        reason: ui.safeText(p.intent || "Review the requested action before it runs.").replace(/\s+/g, " "),
        detail: relay
          ? ui.safeText(typeof relay.preview === "string" ? relay.preview : "Tool arguments unavailable")
          : native !== undefined ? ui.safeText(native) : preview(matches.length === 1 ? matches[0]![1] : undefined),
        ...(relay ? { relay: ui.safeText(String(relay.name ?? relay.worker)) } : {}),
      });
    } else if (kind === "approval.resolved" || kind === "ext.approval.relay.resolved") {
      this.active.delete((event.payload as Request).approvalId);
    } else if (kind === "turn.completed") {
      for (const key of this.calls.keys()) if (key.startsWith(prefix)) this.calls.delete(key);
      // A relayed request belongs to the worker's turn, not this chat's.
      for (const [id, a] of this.active)
        if (a.sessionId === sessionId && a.stream === stream && !a.relay) this.active.delete(id);
    }
  }
}

// No pre-selected permission. A choice only takes effect on a separate Enter.
export type Choice = { id: string; selected: Decision | null; page: number; editing: boolean; sending: boolean };
export const newChoice = (id: string, editing = false): Choice => ({
  id,
  selected: null,
  page: 0,
  editing,
  sending: false,
});
export function approvalKey(choice: Choice, key: string): Decision | "edit" | undefined {
  if (choice.sending) return;
  if (key === "\t" || key === "/" || key === "\x1b") {
    choice.selected = null;
    choice.editing = true;
    return "edit";
  }
  if (key === "1") choice.selected = "approved";
  if (key === "2") choice.selected = "denied";
  if (key === "\x1b[A" || key === "\x1b[B") {
    choice.selected = choice.selected
      ? choice.selected === "approved"
        ? "denied"
        : "approved"
      : key === "\x1b[A"
        ? "denied"
        : "approved";
  }
  if (key === "\x1b[C" || key === "\x1b[6~") choice.page++;
  if (key === "\x1b[D" || key === "\x1b[5~") choice.page = Math.max(0, choice.page - 1);
  if (key === "\r" && choice.selected) {
    choice.sending = true;
    return choice.selected;
  }
}

// The card temporarily occupies the input area, leaving the transcript
// scrollable. Paginate the actual arguments instead of clipping the tail.
export function approvalFrame(a: Approval, choice: Choice, cols: number, height: number): Frame {
  const width = Math.max(16, Math.min(cols - 1, 100));
  const inner = width - 4;
  const accent = (s: string) => ui.paint(s, ui.c.gold);
  const box = (s: string) => {
    const body = ui.truncateVisible(s, inner);
    return accent("│ ") + body + " ".repeat(Math.max(0, inner - ui.width(body))) + accent(" │");
  };
  const title = ui.truncateVisible(
    (width < 40 ? " Review · " : " ◇ Approval required  ·  ") + a.tool + " ",
    width - 4,
  );
  const body = [
    ...ui.chunkVisible(a.reason, inner).map((t) => ui.paint(t, ui.c.bold)),
    ...a.detail
      .split("\n")
      .flatMap((line) =>
        ui
          .chunkVisible(line, inner - 2)
          .map((part, i) => ui.paint(i === 0 ? (a.tool === "bash" ? "$ " : "› ") : "  ", ui.c.cyan) + part),
      ),
  ];
  const available = Math.max(1, Math.min(12, height - 7));
  const pages = Math.ceil(body.length / available);
  choice.page = Math.min(pages - 1, choice.page);
  const slice = body.slice(choice.page * available, (choice.page + 1) * available);
  while (slice.length < Math.min(available, body.length)) slice.push("");
  const option = (id: Decision, key: string, label: string) => {
    const picked = choice.selected === id;
    return box(
      picked ? ui.paint("❯ " + key + "  " + label + " ", ui.c.bold, ui.c.focus) : "  " + key + "  " + label,
    );
  };
  const pagesHint = pages > 1 ? `←→ ${choice.page + 1}/${pages}  ` : "";
  const help = choice.sending
    ? "Sending decision…"
    : pagesHint + (width - pagesHint.length < 42 ? "1/2 ↵  Tab" : "↑↓ choose   Enter confirm   Tab input");
  const lines = [
    accent("╭─" + title + "─".repeat(width - ui.width(title) - 3) + "╮"),
    ...slice.map(box),
    option("approved", "1", "Allow once"),
    option("denied", "2", "Deny"),
    accent("╰" + "─".repeat(width - 2) + "╯"),
    ui.paint(ui.truncateVisible(" " + help, width), ui.c.gray),
  ];
  const regionBottom = height - lines.length;
  return {
    rows: new Map(lines.map((s, i) => [regionBottom + 1 + i, s])),
    cursorRow: height,
    cursorCol: 1,
    regionBottom,
  };
}
