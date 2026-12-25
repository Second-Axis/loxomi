// The same compact readout is used by chat, attached sessions, and the
// CLI listings. Everything is measured in terminal cells.
import { banner, c, paint, safeText, termWidth, truncateVisible, width } from "./ui";
import { CLI } from "./commandName";

const muted = (s: string) => paint(s, c.gray);
const dot = muted("  ·  ");
const key = (k: string, hint: string) => paint(k, c.bold) + " " + muted(hint);
const pad = (s: string, n: number) => truncateVisible(s, n) + " ".repeat(Math.max(0, n - width(s)));
const title = (s: string) => paint(s, c.bold);
export const terminal = () => !!process.stdout.isTTY && process.env.TERM !== "dumb";

export function meter(value: number, size = 8) {
  const pct = Math.round(Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0)));
  const count = Math.round((pct * size) / 100);
  const tone = pct >= 90 ? c.red : pct >= 75 ? c.gold : c.teal;
  return (
    (size ? paint("━".repeat(count), tone) + muted("┄".repeat(size - count)) + " " : "") + paint(pct + "%", tone)
  );
}

export type Connection = "Connecting" | "Connected" | "Reconnecting";

export function footer(
  opts: {
    name: string;
    model: string;
    account?: string;
    context?: number | undefined;
    branch?: string;
    connection?: Connection;
  },
  cols = process.stdout.columns || 80,
) {
  const { name, model, account, context, branch, connection } = opts;
  const space = Math.max(12, cols - 5);
  const link = connection === "Connected"
    ? paint("● Connected", c.teal)
    : connection ? paint("○ " + connection + "…", c.gold) : "";
  const usage = context === undefined ? "" : meter(context, cols < 56 ? 0 : 8) + muted(cols < 40 ? "" : " ctx");
  const right = [usage, link].filter(Boolean).join(cols < 40 ? " " : dot) || muted("Ready");
  const leftSpace = Math.max(0, space - width(right) - 2);
  const bits = [paint(name, c.teal, c.bold)];
  for (const part of [
    model ? title(model) : "",
    account ? muted(account) : "",
    branch ? muted("⑂ " + branch) : "",
    key("Ctrl J", "newline"),
    connection ? key("Ctrl D", "detach") : "",
  ]) {
    if (part && width([...bits, part].join(dot)) <= leftSpace) bits.push(part);
  }
  const left = truncateVisible(bits.join(dot), leftSpace);
  return "  " + left + " ".repeat(Math.max(1, space - width(left) - width(right))) + right;
}

type AgentRow = {
  name: string;
  mode: string;
  running: boolean;
  paused: boolean;
  queued: number;
  failed: number;
  interrupted: number;
  intervalMinutes: number | null;
  description?: string;
  general?: boolean;
  job?: { title: string };
  /** What people call it, and the job a general worker has or had last. Absent from an older host. */
  label?: string;
  jobTitle?: string;
  jobOpen?: boolean;
};
export function roster(rows: AgentRow[], cols = termWidth()) {
  const called = (r: AgentRow) => safeText(r.label ?? r.name);
  const cap = cols - 4;
  const col = Math.max(
    10,
    Math.min(26, Math.floor(cap * 0.4), Math.max(...rows.map((r) => width(called(r))), 5) + 3),
  );
  const working = rows.filter((r) => r.running).length;
  const lines = [
    "",
    paint("  ◆  Agents", c.teal, c.bold) + dot + muted(working + " working  /  " + rows.length + " total"),
    "",
  ];
  for (const a of rows) {
    const status = a.running ? "Working" : a.paused ? "Paused" : "Ready";
    const mode =
      a.mode === "interval" ? "Every " + a.intervalMinutes + "m" : a.mode === "webhook" ? "Webhook" : "On demand";
    const stats = [
      a.queued ? `${a.queued} queued` : "",
      a.interrupted ? `${a.interrupted} interrupted` : "",
      a.failed ? `${a.failed} failed` : "",
    ].filter(Boolean);
    const line =
      paint(a.running ? "◉ " : a.paused ? "◌ " : "● ", a.running ? c.teal : a.paused ? c.gold : c.green) +
      title(pad(called(a), col)) +
      pad(status, 10) +
      muted(mode);
    lines.push("  " + truncateVisible(line, cap));
    const job = a.jobTitle ? (a.jobOpen ? "on: " : "last: ") + a.jobTitle : a.job?.title ?? (a.general && !a.label ? a.description : "");
    if (job) lines.push("    " + truncateVisible(muted(safeText(job)), cap - 2));
    if (stats.length) lines.push("    " + paint(stats.join("   "), c.gold));
  }
  return [...lines, "", muted("  lm attach <agent>   ·   lm agents status")].join("\n");
}
type AccountRow = { provider: string; name: string; tags: string[]; used?: number; resetsAt?: number; guess?: true };
export function accountList(rows: AccountRow[], cols = termWidth()) {
  const col = Math.min(24, Math.max(10, ...rows.map((a) => width(a.name))) + 2);
  const lines = [""];
  for (const a of rows) {
    const usage =
      a.used === undefined ? muted("Usage unknown") : meter(a.used, cols >= 56 ? 8 : 0) + muted(" used");
    const reset = a.resetsAt && !a.guess ? "resets " + new Date(a.resetsAt).toLocaleString() : "";
    lines.push("  " + paint(pad(a.provider, 9), c.teal) + title(pad(a.name, col)) + usage);
    const details = [a.tags.length ? "#" + a.tags.join("  #") : "", reset].filter(Boolean);
    if (details.length) lines.push("           " + muted(details.join("   ·   ")));
  }
  return lines.join("\n");
}

export function turn(author: string, text: string, own = false) {
  const name = own ? "You" : safeText(author);
  const badge = paint(own ? "❯ " : "◆ ", own ? c.teal : c.violet) + title(name);
  return "\n  " + badge + "\n" + text;
}

export function working(label: string) {
  return label ? paint("  " + label, c.teal) : "";
}

/** `cli` is the command the user ran (`lm` unless they ran another link or path). */
export function help(cli = CLI) {
  const sections = [
    [
      "Start",
      ["lm", "Open a chat in this folder"],
      ["lm -c", "Continue your last chat"],
      ['lm run -p "…"', "Run one prompt"],
      ["lm --version", "Show the installed version"],
    ],
    [
      "Factory",
      ["lm factory init", "Set up this workspace and choose agent models"],
      ["lm agents start", "Start a local agent host"],
      ["lm web open [--print] [--json]", " LM's page in your browser, signed in as you"],
      ["lm web status|start|stop|restart|sign-out [--json]", " This project's Factory UI, run by the LM host"],
      ["lm remote local start|stop|status", " Remote access from this machine, behind your own https address"],
      ["lm agents list", "See agents and wake modes"],
      ["lm attach orchestrator", "Join the orchestrator"],
      ["lm agents --help", "Manage roles and schedules"],
      ["lm agents prompt NAME", "Show or change an agent's instructions"],
      ["lm agents stop", "Interrupt work and stop the local host"],
      ["lm agents reset --all", "Back up and reset this workspace’s agents"],
    ],
    [
      "Accounts",
      ["lm accounts list", "Check routing and usage"],
      ["lm accounts setup", "Add Claude Code subscriptions"],
      ["lm accounts add codex", "Sign in to Codex"],
    ],
  ] as const;
  const output = [banner("Commands", "", [])];
  for (const [label, ...items] of sections) {
    output.push("  " + paint(label, c.violet, c.bold));
    for (const [cmd, detail] of items) output.push("  " + paint(cmd.replace(/^lm\b/, () => cli).padEnd(25 + cli.length), c.teal) + detail);
    output.push("");
  }
  return output.join("\n") + muted("  Type / in a session to browse commands.");
}
