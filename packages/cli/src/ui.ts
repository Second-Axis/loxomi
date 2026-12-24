// Terminal presentation for the secondaxis CLI. Everything here degrades
// gracefully: no colour when NO_COLOR is set or stdout is not a TTY, no
// spinner when output is piped, no box drawing when the terminal is narrow.
// The harness must look the same in a screenshot and in a CI log, minus the
// paint.

import { withoutLinks } from "@secondaxis/core";
import { parseTable, columnWidths, type Table } from "./markdownTable";

const isTty = Boolean(process.stdout.isTTY);
const useColor = isTty && !process.env.NO_COLOR && process.env.TERM !== "dumb";

const esc = (code: string) => (useColor ? `\x1b[${code}m` : "");
export const c = {
  reset: esc("0"),
  teal: esc("38;5;37"),
  violet: esc("38;5;99"),
  gold: esc("38;5;172"),
  focus: esc("7"),
  bold: esc("1"),
  dim: esc("2"),
  italic: esc("3"),
  red: esc("31"),
  green: esc("32"),
  yellow: esc("33"),
  blue: esc("34"),
  magenta: esc("35"),
  cyan: esc("36"),
  gray: esc("90"),
  brightCyan: esc("96"),
  brightWhite: esc("97"),
  bgBlue: esc("44"),
};

export const paint = (text: string, ...codes: string[]) =>
  useColor ? `${codes.join("")}${text}${c.reset}` : text;

// Keep control sequences from model-provided tool arguments out of the
// terminal. Make hidden controls visible, preserve line boundaries and mask
// common credential values even when embedded in a shell command.
export function stripControls(text: string): string {
  return text.replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b\u202a-\u202e\u2066-\u2069]/g,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
export function safeText(text: string): string {
  return stripControls(text)
    .replace(/\b(sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|sah_[a-z0-9_-]{16,})\b/gi, "[hidden]")
    .replace(
      /(\bBearer\s+|(?:[\w-]*(?:token|password|secret|api[_-]?key))\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s&;]+)/gi,
      "$1[hidden]",
    );
}

/** Terminal cells, including wide glyphs and combined characters. */
export const width = (text: string) => Bun.stringWidth(text);
export function truncateVisible(text: string, max: number): string {
  if (max <= 0) return "";
  return width(text) <= max ? text : Bun.sliceAnsi(text, 0, max, { ellipsis: "…" });
}

/**
 * Word-wrap to `width` visible cells, counting ANSI escapes as zero-width.
 *
 * Without this we emitted one long line per paragraph and let the terminal
 * hard-wrap wherever it ran out of room — which splits words down the middle
 * ("...Here's th" / "e high-level verdict") and restarts every continuation
 * at column 0, so the left edge goes ragged and the text is hard to scan.
 */
export function wrapVisible(text: string, max: number): string[] {
  if (max <= 0) return [text];
  const lines: string[] = [];
  let current = "";
  let used = 0;
  for (const word of text.split(" ")) {
    const w = width(word);
    if (used === 0) {
      current = word;
      used = w;
    } else if (used + 1 + w > max) {
      lines.push(current);
      current = word;
      used = w;
    } else {
      current += ` ${word}`;
      used += 1 + w;
    }
  }
  lines.push(current);
  return lines;
}

/** Hard wrap without splitting a grapheme or counting the colour codes. */
export function chunkVisible(text: string, max: number): string[] {
  if (max <= 0 || width(text) <= max) return [text];
  return Bun.wrapAnsi(text, max, { hard: true, trim: false, wordWrap: false }).split("\n");
}

export function termWidth(): number {
  // `columns` is 0 — not undefined — on a pty whose size was never set, and
  // `?? 80` sails right past that, leaving everything wrapped at the 40-col
  // floor. Treat any falsy value as "unknown" and fall back to 80.
  const cols = process.stdout.columns || 80;
  return Math.min(Math.max(cols, 40), 100);
}

export const symbols = {
  user: "›",
  agent: "◆",
  tool: "·",
  result: "↳",
  memory: "☰",
  thinking: "⋯",
  workspace: "⌂",
  approval: "◇",
  error: "✗",
  ok: "✓",
  bullet: "•",
  branch: "⑂",
};

// ------------------------------------------------------------------ banner

export interface BannerRow {
  label: string;
  value: string;
}

/** Three interlocking links in two terminal inks. Compact on a narrow TTY. */
export function banner(title: string, subtitle: string, rows: BannerRow[]): string {
  const wide = rows.length > 0 && isTty && process.env.TERM !== "dumb" && (process.stdout.columns || 80) >= 66;
  const mark = [" ▄██▄  ▄██▄ ", "██  ▀██▀  ██", " ▀██▀  ▀██▀ "];
  const word = paint("Loxomi", c.teal, c.bold);
  const header =
    word + paint("  /  ", c.gray) + paint(title, c.bold) + (subtitle ? paint("   " + subtitle, c.violet) : "");
  const labelWidth = Math.max(0, ...rows.map((row) => width(row.label)));
  const details = rows.map((row) => paint(row.label.padEnd(labelWidth) + "  ", c.gray) + row.value);
  const lines = [header, ...details];
  if (wide) while (lines.length < 3) lines.push("");
  return (
    "\n" +
    lines
      .map((line, i) => {
        const pattern = mark[i] ?? " ".repeat(12);
        const logo = paint(pattern.slice(0, 6), c.teal) + paint(pattern.slice(6), c.violet);
        return "  " + (wide ? logo + "   " : "") + line;
      })
      .join("\n") +
    "\n"
  );
}

export function divider(): string {
  return paint("  " + "─".repeat(termWidth() - 4), c.gray);
}

// ------------------------------------------------------- markdown rendering

const INDENT = "  ";

/**
 * Render a useful subset of markdown for a terminal: fenced code blocks,
 * headings, bullets, numbered lists, inline code, bold and italic. Anything
 * unrecognised passes through untouched, so the agent's text is never
 * mangled by our formatting.
 */
/**
 * Push `text` wrapped to the terminal measure, with `first` before the first
 * line and `rest` before every continuation — so a wrapped bullet lines up
 * under its own text rather than restarting at the left edge.
 */
function emit(out: string[], text: string, first: string, rest: string): void {
  const measure = termWidth() - width(rest);
  const [head, ...tail] = wrapVisible(text, Math.max(measure, 20));
  out.push(`${first}${head ?? ""}`);
  for (const line of tail) out.push(`${rest}${line}`);
}

function tableLines(table: Table): string[] {
  // appendAbove reserves the final terminal column to avoid deferred wrap.
  const room = Math.max(4, Math.min((process.stdout.columns || 80) - 1, 120) - width(INDENT));
  const all = [table.header, ...table.rows].map((row) => row.map((cell) => inline(cell)));
  const preferred = table.header.map(() => 3);
  for (const row of all)
    row.forEach((cell, i) => {
      preferred[i] = Math.max(preferred[i]!, width(cell));
    });
  const widths = columnWidths(preferred, room - 3 * preferred.length - 1);
  const lines: string[] = [];
  const wrap = (cell: string, size: number) => Bun.wrapAnsi(cell, size, { hard: true, trim: true }).split("\n");
  if (!widths) {
    // Keep every value readable even in a split terminal with many columns.
    for (const [index, row] of all.slice(1).entries()) {
      if (index) lines.push(INDENT + paint("─".repeat(room), c.gray));
      row.forEach((cell, i) => {
        const label = all[0]![i];
        const text = (label ? paint(label, c.teal, c.bold) + "  " : "") + (cell || "—");
        for (const part of wrap(text, room)) lines.push(INDENT + part);
      });
    }
    if (!lines.length) for (const part of wrap(all[0]!.join("  "), room)) lines.push(INDENT + part);
    return lines;
  }
  const edge = (left: string, mid: string, right: string) =>
    INDENT + paint(left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right, c.gray);
  const bar = paint("│", c.gray);
  lines.push(edge("╭", "┬", "╮"));
  for (const [i, row] of all.entries()) {
    const cells = row.map((cell, j) => wrap(cell, widths[j]!));
    const height = Math.max(...cells.map((cell) => cell.length));
    for (let k = 0; k < height; k++) {
      const fields = cells.map((column, j) => {
        const value = column[k] ?? "";
        const slack = Math.max(0, widths[j]! - width(value));
        const align = table.alignment[j];
        const left = align === "right" ? slack : align === "center" ? Math.floor(slack / 2) : 0;
        const body = i === 0 ? paint(value, c.bold, c.teal) : value;
        return " ".repeat(left + 1) + body + " ".repeat(slack - left + 1);
      });
      lines.push(INDENT + bar + fields.join(bar) + bar);
    }
    if (!i && table.rows.length) lines.push(edge("├", "┼", "┤"));
  }
  lines.push(edge("╰", "┴", "╯"));
  return lines;
}

export function renderMarkdown(text: string): string {
  const out: string[] = [];
  let inFence = "";
  let fenceLang = "";

  const source = text.split("\n");
  for (let i = 0; i < source.length; i++) {
    const rawLine = source[i]!;
    const line = rawLine.replace(/\s+$/, "");
    const fence = line.trimStart().match(/^(`{3,}|~{3,})/)?.[0];

    if (fence && (!inFence || fence.startsWith(inFence))) {
      if (!inFence) {
        inFence = fence;
        fenceLang = line.trimStart().slice(fence.length).trim();
        out.push(`${INDENT}${paint("╭─ " + (fenceLang || "code"), c.violet)}`);
      } else {
        out.push(INDENT + paint("╰─", c.gray));
        inFence = "";
        fenceLang = "";
      }
      continue;
    }
    if (inFence) {
      out.push(`${INDENT}${paint("│ ", c.gray)}${paint(line, c.cyan)}`);
      continue;
    }
    if (line.trim().length === 0) {
      out.push("");
      continue;
    }

    const table = line.includes("|") ? parseTable(source, i) : undefined;
    if (table) {
      out.push(...tableLines(table));
      i = table.next - 1;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      emit(out, paint(inline(heading[2]!), c.bold, c.violet), INDENT, INDENT);
      continue;
    }

    const bullet = line.match(/^(\s*)[-*•]\s+(.*)$/);
    if (bullet) {
      const depth = Math.floor(bullet[1]!.length / 2);
      const pad = `${INDENT}${"  ".repeat(depth)}`;
      emit(out, inline(bullet[2]!), `${pad}${paint(symbols.bullet, c.cyan)} `, `${pad}  `);
      continue;
    }

    const numbered = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (numbered) {
      const depth = Math.floor(numbered[1]!.length / 2);
      const pad = `${INDENT}${"  ".repeat(depth)}`;
      const marker = `${numbered[2]}. `;
      emit(
        out,
        inline(numbered[3]!),
        `${pad}${paint(`${numbered[2]}.`, c.cyan)} `,
        `${pad}${" ".repeat(marker.length)}`,
      );
      continue;
    }

    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      emit(
        out,
        paint(inline(quote[1]!), c.italic),
        `${INDENT}${paint("│ ", c.gray)}`,
        `${INDENT}${paint("│ ", c.gray)}`,
      );
      continue;
    }

    emit(out, inline(line), INDENT, INDENT);
  }
  return out.join("\n");
}

/** Inline spans: `code`, **bold**, *italic*. */
function inline(source: string): string {
  const text = withoutLinks(source); // A terminal can't open a chat in LM, so its link shows as the chat's name.
  if (!useColor) return text;
  return text
    .replace(/`([^`]+)`/g, (_m, code: string) => paint(code, c.cyan))
    .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => paint(b, c.bold))
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, (_m, pre: string, i: string) => `${pre}${paint(i, c.italic)}`);
}

// -------------------------------------------------------------- event lines

export const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ");

export function toolLine(tool: string, input: unknown): string {
  const detail = safeText(summariseInput(tool, input));
  const name = tool === "bash" ? "Shell" : tool.replaceAll("_", " ");
  const right = detail
    ? "  " + paint(truncateVisible(oneLine(detail), Math.max(12, termWidth() - width(name) - 10)), c.gray)
    : "";
  return INDENT + paint("╭ ", c.gray) + paint(name, c.teal, c.bold) + right;
}

function summariseInput(tool: string, input: unknown): string {
  const o = (input ?? {}) as Record<string, unknown>;
  if (typeof o.command === "string") return o.command;
  if (typeof o.path === "string") return o.path;
  if (typeof o.query === "string") return o.query;
  if (typeof o.name === "string") return o.name;
  if (typeof o.content === "string") return `${o.content.length} chars`;
  const json = JSON.stringify(input ?? {}, (key, value) =>
    /^(?:token|password|api[_-]?key|authorization|secret)$/i.test(key) ? "[hidden]" : value,
  );
  return json === "{}" ? "" : json;
}

/** New tool results can carry their own status. For older events and
 *  text-only tools, match only the harness's failure prefixes. */
export function toolResultFailed(output: string, isError?: boolean): boolean {
  return isError ?? /^(?:error:|denied(?::| by )|exit -?[1-9]\d*(?:\r?\n|$))/.test(output);
}

export function resultLine(output: string, isError = false): string {
  const body = truncateVisible(oneLine(safeText(output.trim())), termWidth() - 12);
  return (
    INDENT +
    paint("╰ ", c.gray) +
    paint(isError ? "× " : "✓ ", isError ? c.red : c.green) +
    paint(body || "Done", isError ? c.red : c.gray)
  );
}

export function metaLine(symbol: string, text: string, color = c.gray): string {
  return `${INDENT}${paint(`${symbol} ${text}`, color)}`;
}

/**
 * A meta line that wraps, with continuations hanging under the text.
 *
 * `metaLine` emits one long line and lets the terminal hard-wrap it, which
 * splits words in half — fine for a short status, wrong for anything the
 * user has to read, like a question from the agent.
 */
export function wrappedMetaLine(symbol: string, text: string, color = c.gray): string {
  const first = `${INDENT}${paint(`${symbol} `, color)}`;
  const rest = `${INDENT}  `;
  const lines = wrapVisible(text, Math.max(termWidth() - width(rest), 20));
  return lines.map((l, i) => `${i === 0 ? first : rest}${paint(l, color)}`).join("\n");
}

export function errorLine(text: string): string {
  return `${INDENT}${paint(`${symbols.error} ${text}`, c.red)}`;
}

export function statusLine(parts: string[]): string {
  return `${INDENT}${paint(parts.join(paint(" · ", c.gray)), c.gray)}`;
}

// ----------------------------------------------------------------- spinner

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** A spinner that exists only on a TTY; a no-op when piped. */
export class Spinner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private frame = 0;
  private label: string;
  private startedAt = 0;

  constructor(label = "thinking") {
    this.label = label;
  }

  start(label?: string): void {
    if (label) this.label = label;
    if (!isTty || this.timer) return;
    this.startedAt = Date.now();
    this.timer = setInterval(() => {
      const elapsed = ((Date.now() - this.startedAt) / 1000).toFixed(1);
      const f = FRAMES[this.frame++ % FRAMES.length]!;
      process.stdout.write(`\r${INDENT}${paint(`${f} ${this.label} ${elapsed}s`, c.gray)}\x1b[K`);
    }, 80);
  }

  update(label: string): void {
    this.label = label;
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    process.stdout.write(`\r\x1b[K`);
  }
}

// ------------------------------------------------------------------ prompt

// Everyone rendered green made a served session unreadable: you could not
// tell your own turns from a teammate's. You stay green; everyone else gets a
// stable colour from their name, so the same person looks the same all session
// and across restarts.
const PEER_COLOURS = [c.magenta, c.yellow, c.blue, c.cyan, c.red];

export function peerColour(user: string): string {
  let hash = 0;
  for (const ch of user) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PEER_COLOURS[hash % PEER_COLOURS.length]!;
}

export function promptPrefix(user: string, opts: { self?: boolean } = {}): string {
  const colour = opts.self === false ? peerColour(user) : c.green;
  return `${paint(user, colour, c.bold)} ${paint(symbols.user, c.gray)} `;
}

export function agentPrefix(): string {
  return `${INDENT}${paint(symbols.agent, c.magenta)} `;
}
