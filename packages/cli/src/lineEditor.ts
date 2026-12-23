// A minimal raw-mode line editor, so the slash menu can appear the moment
// you type "/" instead of after you press Enter.
//
// Bun's line-at-a-time stdin can't do this: it hands over a string only once
// Enter is pressed, so nothing can react to a partial line. Raw mode gives us
// each keystroke, at the cost of owning redraw, backspace, and cursor
// movement ourselves — that is what this file is.
//
// Only used when stdin is a TTY. Piped input (tests, CI, `echo ... |`) keeps
// the simple line reader, so behaviour there is unchanged.

import * as ui from "./ui";
import { turn } from "./dashboard";
import { approvalFrame, approvalKey, newChoice, type Approval, type Choice, type Decision } from "./approval";
import { PasteDecoder } from "./paste";

/** One row of the block rendered under the input. */
export interface HintRow {
  /** The line, already coloured, without leading indent. */
  text: string;
  /** Buffer to adopt when this row is chosen. Absent → not selectable
   *  (group headings, notices). */
  value?: string;
  /** Choosing this row submits the line rather than continuing to edit —
   *  true for commands that take no arguments. */
  submit?: boolean;
}

export interface EditorOpts {
  initial?: string;
  insertDrop?: (buffer: string, pasted: string) => string | undefined;
  /** The prompt, already coloured. Rendered before the buffer. */
  prompt: string;
  /**
   * Rows to render *below* the input for the current buffer — the live menu.
   * Returning [] hides the block entirely.
   */
  hint?: (buffer: string) => HintRow[];
  /**
   * Tab completion: given the buffer, return the buffer it should become,
   * or null to leave it alone.
   */
  complete?: (buffer: string) => string | null;
  /** Esc pressed. Used to interrupt whatever the agent is doing. */
  onEscape?: () => void;
  /** A temporary picker closes without submitting or aborting the agent. */
  cancelOnEscape?: boolean;
  /** Is a turn in flight? Decides whether ctrl+C stops work or exits. */
  busy?: () => boolean;
  /** Rendered to the right of the prompt — e.g. "working…", "1 queued". */
  status?: () => string;
  /** The footer line under the input: workspace, model, context use. */
  footer?: () => string;
  placeholder?: string;
  approval?: () => Approval | undefined;
  decide?: (id: string, decision: Decision) => Promise<void>;
}

const ESC = "\x1b";

// ── Bottom-docked input ────────────────────────────────────────────────
//
// The prompt lives in rows reserved at the bottom of the screen while agent
// output scrolls in the region above it, so the input never moves and never
// has to be erased and redrawn around each write. That's done with DECSTBM:
// `ESC[top;bottom r` confines scrolling to a range of rows, leaving the rows
// below it untouched by anything printed.
//
// The dock is: a rule, the input (which GROWS as you type), a second rule,
// the footer, and a blank margin row. Everything but the input is fixed, so
// the block's height is 4 + however many rows the input currently needs.
const DOCK_CHROME_ROWS = 4;
// A long input shouldn't swallow the screen. opencode sizes this to the
// terminal rather than a constant — max(6, height/3) — so a tall window gets
// a roomy composer and a short one still leaves transcript visible. Past the
// cap the input scrolls internally.
const maxInputRows = (rows: number) => Math.max(6, Math.floor(rows / 3));
// Keep the caret this far from either edge while the input scrolls, so you
// can see context around what you're typing (opencode uses 0.2).
const SCROLL_MARGIN = 0.2;
const MIN_ROWS_FOR_DOCK = 8;

const termRows = () => process.stdout.rows || 0;
/** Rows the dock occupies right now — chrome plus the input's current height. */
let dockRows = DOCK_CHROME_ROWS + 1;
const termCols_ = () => process.stdout.columns || 80;

/** Can we dock? A short or size-less terminal keeps the inline prompt. */
export function canDock(): boolean {
  return (
    Boolean(process.stdout.isTTY) &&
    process.env.TERM !== "dumb" &&
    termRows() >= MIN_ROWS_FOR_DOCK &&
    termCols_() >= 24
  );
}

let docked = false;

let realLog: typeof console.log | null = null;
let realError: typeof console.error | null = null;

/**
 * Append text into the scroll region, above the dock.
 *
 * Module-level on purpose: output happens between reads too — a slash command
 * runs after the editor has resolved, when there is no active editor. Hanging
 * this off the editor meant that output fell back to a raw write at the
 * cursor, which sits inside the dock and is painted over by the next frame.
 * That is why `/serve` and `/invite` looked like they did nothing.
 */
function appendAbove(text: string): void {
  if (!docked) {
    realLog?.(text);
    return;
  }
  const regionBottom = Math.max(1, termRows() - dockRows);
  let out = `${ESC}7${ESC}[${regionBottom};1H`;
  // A newline on the region's last row scrolls the region and returns the
  // cursor there, so the append point never has to be tracked.
  for (const line of text.split("\n")) {
    for (const part of ui.chunkVisible(line, termCols_() - 1)) {
      out += `${ESC}[2K${part}\r\n${ESC}[${regionBottom};1H`;
    }
  }
  out += `${ESC}8`;
  process.stdout.write(out);
  // The scroll region excludes the dock. Preserve its frame to avoid
  // rewriting the full input box for every line of streamed output.
  active?.redraw();
}

let invalidateFrame: () => void = () => {};

// What the terminal PHYSICALLY has right now: the dock's top row and the
// scroll region's bottom, as of the last paint. Module-level, not per-editor:
// every prompt read builds a fresh closure, and the dock's critical
// transitions (submit → busy, busy → idle) straddle that boundary. When this
// memory was closure-scoped, the busy dock's first paint had no idea the
// region used to be one row taller — so it shrank the region without
// scrolling, the user's just-echoed message ended up on the region's new
// bottom row, and the next append's [2K erased it. That is how user messages
// were disappearing from the transcript.
let physTop: number | null = null;
let physRegionBottom: number | null = null;

/** Reserve the bottom rows and confine scrolling to everything above them. */
function openDock(): void {
  if (docked || !canDock()) return;
  dockRows = DOCK_CHROME_ROWS + 1;
  const bottom = termRows() - dockRows;
  // Scroll region, then park the cursor on its last row so appended output
  // scrolls the region rather than overwriting the dock.
  process.stdout.write(`${ESC}[?2004h${ESC}[1;${bottom}r${ESC}[${bottom};1H`);
  docked = true;
  physRegionBottom = bottom;
  physTop = null;

  // While the dock owns the screen, EVERY console.log has to land above it.
  // Wrapping individual call sites doesn't scale — a `/invite` that printed
  // "not serving yet" straight to the cursor drew inside the dock and was
  // repainted over, so the command looked like it did nothing. Patching the
  // console once means every existing caller is correct by default.
  realLog = console.log;
  realError = console.error;
  const route = (...args: unknown[]) => {
    appendAbove(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  console.log = route;
  console.error = route;
}

/**
 * Hand the terminal back. A scroll region left set outlives the process and
 * makes the user's shell unusable, so this must run on every exit path.
 */
export function closeDock(): void {
  if (!docked) return;
  docked = false;
  if (realLog) console.log = realLog;
  if (realError) console.error = realError;
  realLog = null;
  realError = null;
  const rows = termRows();
  // Reset the region, clear the dock, and leave the cursor below it.
  process.stdout.write(`${ESC}[?2004l${ESC}[r${ESC}[${Math.max(1, rows - dockRows + 1)};1H${ESC}[0J`);
  physRegionBottom = null;
  physTop = null;
}

// Handing the terminal back on every exit path, including the abrupt ones.
//
// Registering a SIGINT listener REPLACES the default terminate-on-Ctrl-C
// behaviour, so a handler that only tidies up leaves the process running and
// the shell apparently wedged. Each signal handler must therefore exit too.
// Importing the CLI in a background host must not install editor handlers
// that exit before the server has cancelled its active turns.
let cleanupInstalled = false;
function installEditorCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on("exit", closeDock);
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
}

/**
 * The editor currently drawing a prompt, if any.
 *
 * Anything that prints while a prompt is on screen would otherwise land
 * *after* it, leaving a stale prompt above the new text and no live one
 * below — the terminal looks frozen until the next keystroke forces a
 * redraw. In a served session that happens constantly, because other
 * people's turns render while you're sitting at the prompt.
 */
let active: { erase: () => void; redraw: () => void; emitAbove: (text: string) => void } | null = null;

/** Wipe the transcript area, leaving the dock intact. */
export function clearAbove(): void {
  if (!docked) {
    process.stdout.write(`${ESC}[2J${ESC}[H`);
    active?.redraw();
    return;
  }
  const bottom = Math.max(1, termRows() - dockRows);
  // Clear only the scroll region; a full-screen erase would take the dock
  // with it and leave the input drawn over blank rows.
  let out = `${ESC}7`;
  for (let row = 1; row <= bottom; row++) out += `${ESC}[${row};1H${ESC}[2K`;
  out += `${ESC}[${bottom};1H${ESC}8`;
  process.stdout.write(out);
  invalidateFrame();
  active?.redraw();
}

/** Redraw the live prompt in place — for when its status text changed. */
export function refreshPrompt(): void {
  active?.redraw();
}

/**
 * Print above the live prompt.
 *
 * When docked, the writes go into the scroll region and the input is
 * physically outside it — nothing to erase or restore. Undocked, we fall back
 * to erase → write → redraw. Either way callers just console.log as usual, so
 * stdout is captured here rather than pushed onto every call site.
 */
export function printAbove(write: () => void): void {
  // console.log is already routed above the dock while it is open, so this is
  // just "run it" — kept as the explicit form for callers that want to be
  // clear about intent, and as the fallback when undocked.
  if (docked || !active) {
    write();
    return;
  }
  active.erase();
  try {
    write();
  } finally {
    active?.redraw();
  }
}

/**
 * A frame: what every reserved row should contain, and where the caret goes.
 *
 * The dock is built declaratively as data and then diffed against the last
 * frame, rather than composed from escape sequences at each call site. Every
 * dock bug so far was an imperative one — a row written without clearing it
 * first (stale chrome trailing off an agent line), the scroll region set
 * after the caret (DECSTBM homes the cursor), a row clipped instead of
 * wrapped. A frame cannot forget to clear a row, because rows are values.
 *
 * The transcript above stays append-only and is NOT part of the frame: it is
 * a projection of an append-only ledger, so the terminal's own scrollback is
 * the right store for it. That is the whole reason to keep the normal buffer
 * instead of an alternate-screen full repaint.
 */
export interface Frame {
  /** Screen row (1-based) → exact content for that row. */
  rows: Map<number, string>;
  cursorRow: number;
  cursorCol: number;
  /** Last row of the scrolling region. */
  regionBottom: number;
}

/** Build the dock's frame from the layout — pure, so it is testable as data. */
export function buildFrame(o: {
  layout: DockLayout;
  hintLines: string[];
  rule: string;
  footer: string;
  promptWidth: number;
  /** The working line, drawn ABOVE the top rule — under the agent's output. */
  status?: string;
}): Frame {
  const { layout, hintLines, rule, footer } = o;
  const rows = new Map<number, string>();
  // Order: status, rule, input, rule, hints, footer, margin. The menu sits
  // BELOW the input — opening it pushes the input up rather than shoving the
  // list between the transcript and the field you are typing in.
  if (o.status !== undefined) rows.set(layout.ruleRow - 1, o.status);
  rows.set(layout.ruleRow, rule);
  layout.inputLines.forEach((line, i) => rows.set(layout.ruleRow + 1 + i, line));
  let row = layout.ruleRow + layout.inputLines.length + 1;
  rows.set(row++, rule);
  hintLines.slice(0, layout.hintCount).forEach((line) => rows.set(row++, line));
  rows.set(row++, footer);
  rows.set(row, ""); // bottom margin, kept blank on purpose
  return {
    rows,
    cursorRow: layout.ruleRow + 1 + layout.caretRow,
    cursorCol: layout.caretCol + 1,
    regionBottom: layout.regionBottom,
  };
}

/** Diff a frame against the previous one and emit only what changed. */
export function paintFrame(next: Frame, prev: Frame | null, prevTop?: number, prevRegionBottom?: number): string {
  let out = "";
  // A growing dock claims rows FROM the transcript — and the region's bottom
  // row holds the most recent line, which on a turn start is precisely the
  // user's just-echoed message. Claiming the row without vacating it first
  // painted the status over that message; when the dock later shrank, the
  // row was cleared — the message was simply destroyed.
  //
  // So before shrinking the region, scroll it up by the stolen rows while the
  // OLD region is still in effect: content moves up (top lines go to
  // scrollback, the region's top is row 1), the bottom rows come up blank,
  // and only then does the dock take them.
  const oldBottom = prev?.regionBottom ?? prevRegionBottom;
  if (oldBottom !== undefined && oldBottom > next.regionBottom) {
    out += `${ESC}[${oldBottom - next.regionBottom}S`;
  }
  // The region must be set before any positioning: DECSTBM homes the cursor.
  if (!prev || prev.regionBottom !== next.regionBottom) {
    out += `${ESC}[1;${next.regionBottom}r`;
  }
  const top = Math.min(...next.rows.keys());
  if (prev) {
    // Rows the previous frame drew that this one doesn't — clear them, or the
    // dock leaves debris behind when it shrinks.
    for (const row of prev.rows.keys()) {
      if (!next.rows.has(row)) out += `${ESC}[${row};1H${ESC}[2K`;
    }
  } else {
    // No previous frame to diff against (first paint, or the region just
    // scrolled under us). Wipe from the top of the dock downward, otherwise
    // whatever was there survives — e.g. menu rows still on screen after the
    // "/" that summoned them was deleted.
    out += `${ESC}[${top};1H${ESC}[0J`;
    // ...but `[0J` only reaches DOWNWARD, and a dock that just shrank vacated
    // rows ABOVE its new top. Submitting is exactly that case: echoing the
    // line invalidates the frame, and the buffer clearing collapses a
    // multi-row input back to one. Without this the old input stayed painted
    // between its old rules — the same text appearing on screen twice.
    if (prevTop !== undefined) {
      for (let row = prevTop; row < top; row++) out += `${ESC}[${row};1H${ESC}[2K`;
    }
  }
  for (const [row, text] of next.rows) {
    if (prev?.rows.get(row) === text) continue;
    out += `${ESC}[${row};1H${ESC}[2K${text}`;
  }
  // Caret last, so nothing moves it afterwards.
  out += `${ESC}[${next.cursorRow};${next.cursorCol}H`;
  return out;
}

/** The dock's geometry for a given input and terminal — pure, so the layout
 *  rules are testable without a terminal. */
export interface DockLayout {
  /** The input, wrapped; always at least one row. */
  inputLines: string[];
  /** Caret position, relative to the first input row and column 0. */
  caretRow: number;
  caretCol: number;
  /** Total rows the dock occupies (chrome + input). */
  dockRows: number;
  /** Last row of the scrolling region — everything above the dock. */
  regionBottom: number;
  /** Screen row of the upper rule. */
  ruleRow: number;
  /** Hint rows actually shown (clamped to what fits). */
  hintCount: number;
}

export function dockLayout(o: {
  prompt: string;
  buffer: string;
  cursor: number;
  cols: number;
  rows: number;
  hints?: number;
  maxInputRows?: number;
  /** 1 while a turn is running: a status row above the dock's top rule. */
  statusRows?: number;
}): DockLayout {
  const cols = Math.max(o.cols, 1);
  const maxInput = Math.max(
    1,
    Math.min(o.maxInputRows ?? maxInputRows(o.rows), o.rows - DOCK_CHROME_ROWS - (o.statusRows ?? 0) - 2),
  );

  // The buffer may contain newlines (ctrl+J / shift+enter), and each logical
  // line then hard-wraps at the terminal width. Hard wrap, not word wrap: the
  // caret is located by column arithmetic, so rows must break exactly at the
  // edge — and a pasted path has no spaces to break on anyway.
  const logical = o.buffer.split("\n");
  const all: string[] = [];
  let caretRowAll = 0;
  let caretCol = 0;
  let seen = 0;
  logical.forEach((line, i) => {
    const withPrompt = i === 0 ? `${o.prompt}${line}` : line;
    const wrapped = ui.chunkVisible(withPrompt, cols);
    // Does the caret fall on this logical line?
    const lineStart = seen;
    const lineEnd = seen + line.length;
    if (o.cursor >= lineStart && o.cursor <= lineEnd) {
      const prefix = (i === 0 ? o.prompt : "") + line.slice(0, o.cursor - lineStart);
      const before = ui.chunkVisible(prefix, cols);
      caretRowAll = all.length + before.length - 1;
      caretCol = ui.width(before.at(-1) ?? "");
      if (caretCol === cols) {
        caretRowAll++;
        caretCol = 0;
        if (wrapped.length === before.length) wrapped.push("");
      }
    }
    all.push(...wrapped);
    seen = lineEnd + 1; // +1 for the newline itself
  });

  const shown = Math.min(all.length, maxInput);
  // Keep the caret away from the edges of the scrolled window.
  const margin = Math.min(Math.max(1, Math.floor(shown * SCROLL_MARGIN)), Math.floor((shown - 1) / 2));
  let firstRow = Math.max(0, Math.min(all.length - shown, caretRowAll - shown + 1 + margin));
  if (caretRowAll < firstRow + margin) firstRow = Math.max(0, caretRowAll - margin);
  const inputLines = all.slice(firstRow, firstRow + shown);
  const statusRows = o.statusRows ?? 0;
  const dockRows = DOCK_CHROME_ROWS + inputLines.length;
  const hintCount = Math.min(o.hints ?? 0, Math.max(0, o.rows - dockRows - statusRows - 2));
  // Hints and the status row live inside the dock, so they add to its height
  // and the scroll region shrinks by exactly that much.
  const totalRows = dockRows + hintCount + statusRows;
  return {
    inputLines,
    caretRow: caretRowAll - firstRow,
    caretCol,
    dockRows: totalRows,
    regionBottom: o.rows - totalRows,
    // The status row (when present) sits ON TOP of the rule, directly under
    // the transcript — where the work is happening, matching Claude Code.
    ruleRow: o.rows - totalRows + 1 + statusRows,
    hintCount,
  };
}

// Keep a spare physical column to avoid terminal auto-wrap on the right
// border. Only the text area participates in wrapping and caret movement.
export function composer(o: {
  cols: number;
  height: number;
  prompt: string;
  buffer: string;
  cursor: number;
  hintLines: string[];
  selected?: number;
  status: string;
  footer: string;
  placeholder: string;
}): Frame {
  const width = o.cols - 1;
  const inside = width - 4;
  const layout = dockLayout({
    prompt: o.prompt,
    buffer: o.buffer,
    cursor: o.cursor,
    cols: inside,
    rows: o.height,
    hints: Math.min(7, o.hintLines.length),
    statusRows: o.status ? 1 : 0,
  });
  const edge = (s: string) => ui.paint(s, ui.c.gray);
  const rule = edge("╭" + "─".repeat(width - 2) + "╮");
  const first = Math.max(
    0,
    Math.min(o.hintLines.length - layout.hintCount, (o.selected ?? -1) - layout.hintCount + 1),
  );
  const visible = o.hintLines.slice(first, first + layout.hintCount);
  const menu = ui.paint(
    `  ↑↓ select   Tab complete   ↵ choose     ${first + 1}–${first + visible.length} / ${o.hintLines.length}`,
    ui.c.gray,
  );
  const frame = buildFrame({
    layout,
    rule,
    hintLines: visible,
    footer: ui.truncateVisible(visible.length ? menu : o.footer, width),
    promptWidth: ui.width(o.prompt),
    ...(o.status ? { status: ui.truncateVisible(o.status, width) } : {}),
  });
  layout.inputLines.forEach((line, i) => {
    if (!o.buffer && !i) line += edge(ui.truncateVisible(o.placeholder, inside - ui.width(line)));
    frame.rows.set(
      layout.ruleRow + 1 + i,
      edge("│ ") + line + " ".repeat(Math.max(0, inside - ui.width(line))) + edge(" │"),
    );
  });
  frame.rows.set(layout.ruleRow + 1 + layout.inputLines.length, edge("╰" + "─".repeat(width - 2) + "╯"));
  frame.cursorCol += 2;
  return frame;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function adjacent(text: string, cursor: number, direction: 1 | -1) {
  const hit = graphemes.segment(text).containing(direction === 1 ? cursor : cursor - 1);
  return hit ? hit.index + (direction === 1 ? hit.segment.length : 0) : cursor;
}

// ── macOS-style editing ─────────────────────────────────────────────────
// Line operations act on the current logical line of a multiline draft, so
// deleting a line never touches the lines around it.
const words = new Intl.Segmenter(undefined, { granularity: "word" });
export const lineStart = (text: string, cursor: number) => (cursor > 0 ? text.lastIndexOf("\n", cursor - 1) + 1 : 0);
export function lineEnd(text: string, cursor: number) {
  const nl = text.indexOf("\n", cursor);
  return nl < 0 ? text.length : nl;
}
export function wordLeft(text: string, cursor: number) {
  let target = 0;
  for (const s of words.segment(text)) {
    if (s.index >= cursor) break;
    if (s.isWordLike) target = s.index;
  }
  return target;
}
export function wordRight(text: string, cursor: number) {
  for (const s of words.segment(text)) {
    const end = s.index + s.segment.length;
    if (end > cursor && s.isWordLike) return end;
  }
  return text.length;
}

export type EditAction =
  | "lineStart" | "lineEnd" | "wordLeft" | "wordRight"
  | "deleteLine" | "deleteWordLeft" | "deleteWordRight" | "killToEnd";

/**
 * Byte sequences terminals send for editing keys. Command keys reach the
 * program only when the terminal maps them (iTerm2's Natural Text Editing,
 * Ghostty's defaults or a kitty/WezTerm keymap); the control-key form is
 * what those mappings send, so both are listed.
 */
export const EDIT_SEQUENCES: ReadonlyArray<readonly [string, EditAction]> = [
  // Command+Backspace, Ctrl+U, and kitty-protocol Super+Backspace.
  ["\x15", "deleteLine"], ["\x1b[127;9u", "deleteLine"],
  // Option+Backspace (Esc DEL / Esc BS), Ctrl+W, kitty Alt/Ctrl+Backspace.
  ["\x1b\x7f", "deleteWordLeft"], ["\x1b\b", "deleteWordLeft"], ["\x17", "deleteWordLeft"],
  ["\x1b[127;3u", "deleteWordLeft"], ["\x1b[127;5u", "deleteWordLeft"],
  // Option+Fn+Delete / Alt+D.
  ["\x1bd", "deleteWordRight"], ["\x1b[3;3~", "deleteWordRight"], ["\x1b[3;5~", "deleteWordRight"],
  // Option+Left/Right in Esc-b/f, xterm modifier and legacy iTerm2 forms.
  ["\x1bb", "wordLeft"], ["\x1b[1;3D", "wordLeft"], ["\x1b[1;5D", "wordLeft"], ["\x1b[1;9D", "wordLeft"], ["\x1b\x1b[D", "wordLeft"],
  ["\x1bf", "wordRight"], ["\x1b[1;3C", "wordRight"], ["\x1b[1;5C", "wordRight"], ["\x1b[1;9C", "wordRight"], ["\x1b\x1b[C", "wordRight"],
  // Command+Left/Right (as Ctrl+A/E), Home/End in CSI, SS3 and rxvt forms.
  ["\x01", "lineStart"], ["\x1b[H", "lineStart"], ["\x1b[1~", "lineStart"], ["\x1b[7~", "lineStart"], ["\x1bOH", "lineStart"],
  ["\x05", "lineEnd"], ["\x1b[F", "lineEnd"], ["\x1b[4~", "lineEnd"], ["\x1b[8~", "lineEnd"], ["\x1bOF", "lineEnd"],
  ["\x0b", "killToEnd"],
];

/** The edit sequence at the start of `input`, longest match first. */
export function matchEdit(input: string): readonly [string, EditAction] | undefined {
  let best: readonly [string, EditAction] | undefined;
  for (const entry of EDIT_SEQUENCES) if (input.startsWith(entry[0]) && (!best || entry[0].length > best[0].length)) best = entry;
  return best;
}

/** Apply one editing action. Pure, so every key path is testable. */
export function applyEdit(action: EditAction, buffer: string, cursor: number): { buffer: string; cursor: number } {
  switch (action) {
    case "lineStart": return { buffer, cursor: lineStart(buffer, cursor) };
    case "lineEnd": return { buffer, cursor: lineEnd(buffer, cursor) };
    case "wordLeft": return { buffer, cursor: wordLeft(buffer, cursor) };
    case "wordRight": return { buffer, cursor: wordRight(buffer, cursor) };
    case "killToEnd": return { buffer: buffer.slice(0, cursor) + buffer.slice(lineEnd(buffer, cursor)), cursor };
    case "deleteWordLeft": {
      const to = wordLeft(buffer, cursor);
      return { buffer: buffer.slice(0, to) + buffer.slice(cursor), cursor: to };
    }
    case "deleteWordRight": {
      const to = wordRight(buffer, cursor);
      return { buffer: buffer.slice(0, cursor) + buffer.slice(to), cursor };
    }
    case "deleteLine": {
      const start = lineStart(buffer, cursor);
      const end = lineEnd(buffer, cursor);
      if (end > start) return { buffer: buffer.slice(0, start) + buffer.slice(end), cursor: start };
      // Already empty: remove the line itself, keeping its neighbours.
      if (start > 0) return { buffer: buffer.slice(0, start - 1) + buffer.slice(end), cursor: start - 1 };
      if (end < buffer.length) return { buffer: buffer.slice(end + 1), cursor: 0 };
      return { buffer, cursor };
    }
  }
}

const inputHistory: string[] = [];
export const pasteText = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

/** Read one line with live hints. Resolves null on EOF (Ctrl-D on empty). */
export function readLineRaw(opts: EditorOpts): Promise<string | null> {
  installEditorCleanup();
  const stdin = process.stdin;
  return new Promise((resolve) => {
    let buffer = opts.initial ?? "";
    let cursor = buffer.length; // index into buffer
    const paste = new PasteDecoder();
    let pendingEsc: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    // Rows below the block's first line where the cursor ended last render.
    // Everything else is measured from that anchor.
    let cursorRowOffset = 0;
    // -1 means "no row picked" — Enter then submits what was typed.
    let selected = -1;
    let rows: HintRow[] = [];
    let useDock = canDock();
    let choice: Choice | undefined;
    let historyIndex = inputHistory.length;
    let savedDraft = "";
    let lastHeight = termRows(),
      lastWidth = termCols_();
    let lastFrame: Frame | null = null;

    const promptWidth = ui.width(opts.prompt);
    const termCols = termCols_;
    const selectable = () => rows.map((r, i) => (r.value !== undefined ? i : -1)).filter((i) => i >= 0);

    /**
     * Redraw the prompt, the buffer, and the hint block.
     *
     * Wrapping is the whole difficulty here. A line longer than the terminal
     * occupies several physical rows, so `\r` lands at the start of the LAST
     * row and clearing from there leaves the earlier rows on screen — which
     * is why a long line used to stamp a fresh copy of itself on every
     * keystroke. So we track how far down the cursor ended and walk back up
     * to the top of the block before clearing anything.
     */
    const render = () => {
      const resized = lastHeight !== termRows() || lastWidth !== termCols_();
      if (resized) {
        const oldHeight = lastHeight;
        lastHeight = termRows();
        lastWidth = termCols_();
        if (docked && !canDock()) closeDock();
        useDock = canDock();
        if (useDock) {
          openDock();
          // Window changes can reset DECSTBM and reflow the old footer.
          // Never diff the new dock against coordinates from the old size.
          const start = Math.max(1, Math.min(physTop ?? lastHeight, lastHeight - dockRows + 1, oldHeight));
          process.stdout.write(`${ESC}[r${ESC}[${start};1H${ESC}[0J`);
          lastFrame = null;
          physTop = null;
          physRegionBottom = null;
        }
      }
      if (useDock) return renderDocked();
      rows = opts.hint ? opts.hint(buffer) : [];
      if (selected >= rows.length || (selected >= 0 && rows[selected]?.value === undefined)) selected = -1;

      const cols = termCols();
      const lineWidth = promptWidth + ui.width(buffer);
      const endRow = Math.floor(lineWidth / cols);
      const endCol = lineWidth % cols;
      const cursorWidth = promptWidth + ui.width(buffer.slice(0, cursor));
      const curRow = Math.floor(cursorWidth / cols);
      const curCol = cursorWidth % cols;

      let out = "";
      if (cursorRowOffset > 0) out += `${ESC}[${cursorRowOffset}A`;
      out += `\r${ESC}[0J`;
      out += opts.prompt + buffer;
      // A line that exactly fills its last row leaves the terminal in a
      // deferred wrap: the cursor is still on that row until one more cell is
      // written. Emit a space so our row arithmetic matches the screen.
      if (lineWidth > 0 && endCol === 0) out += " ";

      if (rows.length > 0) {
        // Clip each hint to the terminal so it occupies exactly one row —
        // a wrapped hint would throw the same arithmetic off again.
        const lines = rows.map((r, i) =>
          ui.truncateVisible(
            i === selected ? `${ui.paint("❯", ui.c.cyan)} ${ui.paint(r.text, ui.c.bold)}` : `  ${r.text}`,
            cols - 1,
          ),
        );
        out += `\n${lines.join("\n")}`;
      }

      // Walk back up from the bottom of the block to the cursor's row.
      const up = endRow + rows.length - curRow;
      if (up > 0) out += `${ESC}[${up}A`;
      out += "\r";
      if (curCol > 0) out += `${ESC}[${curCol}C`;

      cursorRowOffset = curRow;
      process.stdout.write(out);
    };

    /** Move the highlight; `dir` is +1 (down) or -1 (up). */
    const move = (dir: 1 | -1) => {
      const picks = selectable();
      if (picks.length === 0) return;
      if (selected === -1) {
        selected = dir === 1 ? picks[0]! : picks[picks.length - 1]!;
        return;
      }
      const at = picks.indexOf(selected);
      const next = at + dir;
      // Walking off the top drops back to the raw input, which is how you get
      // out of the menu without deleting what you typed.
      selected = next < 0 ? -1 : next >= picks.length ? picks[picks.length - 1]! : picks[next]!;
    };

    /**
     * Draw the dock: rule, input, footer. Absolute positioning, so agent
     * output scrolling above cannot disturb it.
     */
    const renderDocked = () => {
      rows = opts.hint ? opts.hint(buffer) : [];
      if (selected >= rows.length || (selected >= 0 && rows[selected]?.value === undefined)) selected = -1;

      const cols = termCols_();
      const approval = opts.approval?.();
      if (!approval) choice = undefined;
      else if (choice?.id !== approval.id) choice = newChoice(approval.id, buffer.length > 0);
      const hintLines = rows.map((r, i) =>
        ui.truncateVisible(
          i === selected
            ? ui.paint(" ❯ " + r.text.replace(/\x1b\[[0-9;]*m/g, "") + " ", ui.c.bold, ui.c.focus)
            : "   " + r.text,
          cols - 1,
        ),
      );
      const frame =
        approval && choice && !choice.editing
          ? approvalFrame(approval, choice, cols, termRows())
          : composer({
              cols,
              height: termRows(),
              prompt: opts.prompt,
              buffer,
              cursor,
              hintLines,
              selected,
              placeholder: opts.placeholder ?? "Ask anything  ·  / for commands",
              status: approval
                ? ui.paint("  Approval pending  ·  Tab to review", ui.c.yellow)
                : (opts.status?.() ?? ""),
              footer: opts.footer?.() ?? "",
            });
      dockRows = termRows() - frame.regionBottom;
      const output = paintFrame(frame, lastFrame, physTop ?? undefined, physRegionBottom ?? undefined);
      if (!lastFrame || output !== `${ESC}[${frame.cursorRow};${frame.cursorCol}H`) process.stdout.write(output);
      lastFrame = frame;
      physRegionBottom = frame.regionBottom;
      physTop = Math.min(...frame.rows.keys());
    };

    /** Append text into the scroll region, above the dock. */
    const emitAbove = (text: string) => {
      if (!useDock) {
        erase();
        process.stdout.write(text);
        render();
        return;
      }
      appendAbove(text);
    };

    /** Wipe the whole block and leave the cursor at its top-left. */
    const erase = () => {
      let out = "";
      if (cursorRowOffset > 0) out += `${ESC}[${cursorRowOffset}A`;
      out += `\r${ESC}[0J`;
      cursorRowOffset = 0;
      process.stdout.write(out);
    };

    const finish = (value: string | null) => {
      finished = true;
      if (pendingEsc) clearTimeout(pendingEsc);
      if (opts.insertDrop) process.stdout.write("\x1b[?2004l");
      active = null;
      invalidateFrame = () => {};
      process.stdout.off("resize", render);
      process.off("SIGWINCH", render);
      stdin.off("data", onData);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      resolve(value);
    };

    const insert = (text: string) => {
      buffer = buffer.slice(0, cursor) + text + buffer.slice(cursor);
      cursor += text.length;
      selected = -1;
    };
    const keys = (chunk: string) => {
      const approval = opts.approval?.();
      if (useDock && choice && approval?.id === choice.id) {
        if (choice.editing && chunk === "\t" && !buffer.startsWith("/")) {
          choice.editing = false;
          render();
          return;
        }
        // Tab still edits a draft. A lone Esc belongs to the active turn
        // (or the model picker), even while a confirmation is visible.
        if (!choice.editing && chunk !== "\x04" && chunk !== "\x03" && chunk !== ESC) {
          const current = choice;
          const decision = approvalKey(current, chunk);
          render();
          if (decision === "approved" || decision === "denied") {
            void opts
              .decide?.(current.id, decision)
              .catch((e) => {
                current.sending = false;
                current.selected = null;
                printAbove(() => console.error(ui.errorLine(e instanceof Error ? e.message : String(e))));
              })
              .finally(refreshPrompt);
          }
          if (chunk !== "/" || decision !== "edit") return;
        }
      }
      let i = 0;
      while (i < chunk.length) {
        const ch = chunk[i]!;

        // ── escape sequences: arrows and friends ────────────────────────
        if (ch === ESC) {
          const rest = chunk.slice(i);
          // Only a standalone Esc interrupts. Alt chords and application
          // cursor keys (SS3) also start with Esc.
          if (rest.startsWith("\x1b\r")) {
            insert("\n");
            i += 2;
            continue;
          }
          if (rest.length === 1) {
            if (opts.cancelOnEscape) {
              if (!useDock) erase();
              finish("");
              return;
            }
            opts.onEscape?.();
            i += 1;
            continue;
          }
          const edit = matchEdit(rest);
          if (edit) {
            ({ buffer, cursor } = applyEdit(edit[1], buffer, cursor));
            selected = -1;
            i += edit[0].length;
            continue;
          }
          if (rest[1] === "O") {
            // Application-mode cursor keys. Up/down stay inert here.
            if (rest[2] === "C" || rest[2] === "D") cursor = adjacent(buffer, cursor, rest[2] === "C" ? 1 : -1);
            i += 3;
            continue;
          }
          if (rest[1] !== "[") {
            i++;
            continue;
          }
          const newline = rest.match(/^\x1b\[(?:13;2u|27;2;13~)/);
          if (newline) {
            insert("\n");
            i += newline[0].length;
            continue;
          }
          const forwardDelete = rest.match(/^\x1b\[3~/);
          if (forwardDelete) {
            buffer = buffer.slice(0, cursor) + buffer.slice(adjacent(buffer, cursor, 1));
            i += forwardDelete[0].length;
            continue;
          }
          const m = rest.match(/^\x1b\[([ABCD])/);
          if (m) {
            if (m[1] === "C" || m[1] === "D") cursor = adjacent(buffer, cursor, m[1] === "C" ? 1 : -1);
            else if (selectable().length) move(m[1] === "A" ? -1 : 1);
            else if (opts.placeholder && inputHistory.length) {
              if (historyIndex === inputHistory.length) savedDraft = buffer;
              historyIndex = Math.max(0, Math.min(inputHistory.length, historyIndex + (m[1] === "A" ? -1 : 1)));
              buffer = inputHistory[historyIndex] ?? savedDraft;
              cursor = buffer.length;
            }
            i += 3;
            continue;
          }
          // Unknown sequence — skip the whole chunk rather than echo junk.
          break;
        }

        // ── control characters ──────────────────────────────────────────
        // Ctrl+A/E/K/U/W, also what mapped Command keys send.
        const control = ch < " " ? matchEdit(chunk.slice(i)) : undefined;
        if (control) {
          ({ buffer, cursor } = applyEdit(control[1], buffer, cursor));
          selected = -1;
          i += control[0].length;
          continue;
        }
        if (ch === "\n") {
          // Ctrl+J, and shift/alt+enter on terminals that distinguish them:
          // a newline in the buffer, not a submit.
          buffer = buffer.slice(0, cursor) + "\n" + buffer.slice(cursor);
          cursor++;
          selected = -1;
          i++;
          continue;
        }
        if (ch === "\r") {
          // A highlighted row wins over the raw buffer. Commands that take
          // arguments fill the line and keep editing; the rest run now.
          if (selected >= 0) {
            const row = rows[selected]!;
            buffer = row.value ?? buffer;
            cursor = buffer.length;
            selected = -1;
            // Fall through to the loop's own render rather than drawing twice.
            if (!row.submit) {
              i++;
              continue;
            }
          }
          const line = buffer;
          if (
            opts.placeholder &&
            line.trim() &&
            !line.startsWith("/") &&
            inputHistory.at(-1) !== line &&
            ui.safeText(line) === line
          ) {
            inputHistory.push(line);
            if (inputHistory.length > 100) inputHistory.shift();
          }
          if (useDock) {
            // Echo the submitted line into the scroll region and clear the
            // input; the dock itself stays put.
            buffer = "";
            cursor = 0;
            selected = -1;
            if (line)
              emitAbove(
                opts.placeholder && !line.startsWith("/")
                  ? turn("You", "  " + ui.safeText(line).split("\n").join("\n  "), true)
                  : `${opts.prompt}${line}`,
              );
          } else {
            erase();
            process.stdout.write(`${opts.prompt}${line}\n`);
          }
          finish(line);
          return;
        }
        if (ch === "\x7f" || ch === "\b") {
          selected = -1;
          if (cursor > 0) {
            const prev = adjacent(buffer, cursor, -1);
            buffer = buffer.slice(0, prev) + buffer.slice(cursor);
            cursor = prev;
          }
          i++;
          continue;
        }
        if (ch === "\x03") {
          // Ctrl-C, in the order people expect: clear what you typed, else
          // stop what the agent is doing, else leave.
          if (buffer.length > 0) {
            buffer = "";
            cursor = 0;
            selected = -1;
            i++;
            continue;
          }
          if (opts.onEscape && opts.busy?.()) {
            opts.onEscape();
            i++;
            continue;
          }
          if (useDock) closeDock();
          else erase();
          finish(null);
          return;
        }
        if (ch === "\x04") {
          // Ctrl-D on an empty line is EOF; mid-line it does nothing.
          if (buffer.length === 0) {
            if (useDock) closeDock();
            else erase();
            finish(null);
            return;
          }
          i++;
          continue;
        }
        if (ch === "\t") {
          if (selected >= 0) {
            buffer = rows[selected]!.value ?? buffer;
            cursor = buffer.length;
            selected = -1;
            i++;
            continue;
          }
          const completed = opts.complete?.(buffer);
          if (completed !== null && completed !== undefined) {
            buffer = completed;
            cursor = buffer.length;
          }
          i++;
          continue;
        }
        // Any other control char: ignore.
        if (ch < " ") {
          i++;
          continue;
        }

        // ── printable input (may be a paste of many chars) ──────────────
        // The list is about to change under the highlight; drop it.
        selected = -1;
        buffer = buffer.slice(0, cursor) + ch + buffer.slice(cursor);
        cursor++;
        i++;
      }
      render();
    };

    const onData = (chunk: string, flush = false) => {
      if (pendingEsc) clearTimeout(pendingEsc);
      for (const part of paste.push(chunk, flush)) {
        if (finished) return;
        const dropped = (part.paste || part.text.length > 1) && !/[\r\n\x1b]/.test(part.text)
          ? opts.insertDrop?.(buffer, part.text) : undefined;
        if (choice && (part.paste || dropped !== undefined)) choice.editing = true;
        if (dropped !== undefined) {
          buffer = dropped;
          cursor = buffer.length;
        } else if (part.paste) {
          insert(pasteText(part.text));
        } else {
          keys(part.text);
          continue;
        }
        selected = -1;
        render();
      }
      // A lone Esc still cancels, but allow a split CSI marker to arrive.
      if (!finished && paste.incompleteKey) pendingEsc = setTimeout(() => onData("", true), 35);
    };

    if (stdin.isTTY) stdin.setRawMode(true);
    if (opts.insertDrop) process.stdout.write("\x1b[?2004h");
    stdin.resume();
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    process.stdout.on("resize", render);
    process.on("SIGWINCH", render);
    if (useDock) openDock();
    invalidateFrame = () => {
      lastFrame = null;
    };
    active = { erase, redraw: render, emitAbove };
    render();
  });
}
