/**
 * The "agent is working" indicator, as data.
 *
 * This exists as its own module because the same indicator has to be correct
 * in two very different places: the host's chat loop, which knows directly
 * when a turn starts and ends, and an attached client, which knows nothing
 * except what comes down the event stream. Sharing the reducer is what keeps
 * a guest's terminal saying the same thing as the host's.
 *
 * It replaces `ui.Spinner`, which wrote at the cursor — fine when the cursor
 * sat at the end of the output, wrong once the input became a bottom dock,
 * because the cursor is now *inside the field the user types into*.
 */

/** One full rotation is 10 frames; 8fps is fast enough to read as motion. */
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const FPS = 8;

export function spinnerFrame(elapsedMs: number): string {
  const i = Math.floor((Math.max(0, elapsedMs) / 1000) * FPS) % FRAMES.length;
  return FRAMES[i]!;
}

/**
 * Whether the agent is working, given an event kind off the stream.
 *
 * Returns the unchanged state for events that say nothing about turn
 * progress, so a caller can pipe every event through it.
 *
 * `question.asked` deliberately clears busy: the agent is blocked on a human,
 * and showing "working" while it waits for *you* to type is a lie that reads
 * as a hang — which is exactly the complaint that started this.
 */
export function busyAfter(kind: string, current: boolean): boolean {
  switch (kind) {
    case "message.user":
    case "approval.resolved":
    case "question.answered":
      return true;
    case "turn.completed":
    case "approval.requested":
    case "question.asked":
      return false;
    default:
      return current;
  }
}

/** The footer text, or "" when idle. `hint` is appended when interruptible. */
export function statusLine(opts: { busy: boolean; elapsedMs: number; label?: string; hint?: string }): string {
  if (!opts.busy) return "";
  const secs = (Math.max(0, opts.elapsedMs) / 1000).toFixed(0);
  const bits = [`${spinnerFrame(opts.elapsedMs)} ${opts.label ?? "working"} ${secs}s`];
  if (opts.hint) bits.push(opts.hint);
  return bits.join(" · ");
}

export const steerNotice = "Steering the current turn at the next tool or response boundary";

export function queueNotice(position: number): string {
  return `queued at position ${position} · checked after each tool call or when the turn ends`;
}

/** How often to repaint so the glyph actually animates. */
export const TICK_MS = Math.floor(1000 / FPS);

// One stream can park several tool calls. Closing the native process may
// resolve outstanding approvals *after* turn.completed. A late resolution
// must never start another spinner, including during history replay.
export class TurnActivity {
  private running = false;
  private waits = new Set<string>();

  get busy() {
    return this.running && this.waits.size === 0;
  }

  observe(kind: string, payload: unknown) {
    const p = payload as { approvalId?: string; id?: string } | null;
    const key = kind.startsWith("approval.") ? "approval/" + p?.approvalId : "question/" + p?.id;
    if (kind === "turn.completed") {
      this.running = false;
      this.waits.clear();
    } else if (kind === "approval.requested" || kind === "question.asked") {
      this.waits.add(key);
    } else if (kind === "approval.resolved" || kind === "question.answered" || kind === "question.cancelled") {
      this.waits.delete(key);
    } else {
      this.running = busyAfter(kind, this.running);
    }
  }
}
