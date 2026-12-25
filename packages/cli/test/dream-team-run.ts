// Agents that look around by themselves (task 1202), with the installed Claude Code and the real model, in a project that has
// nothing to do with LM. A small shop with two engineers. One gets an ordinary job, and near it something is broken that the
// job doesn't ask about. Then the clock moves on in steps, and the run shows what the agents do and what each turn costs.
//
//   bun packages/cli/test/dream-team-run.ts [--turns=12] [--hours=14] [--quiet]
//
// --quiet: the job is done already, and nothing is broken. So only the turns are left that LM gives.
//
// The project, its host and LM's own folder are temporary. The model runs on the sign-in of Claude Code on this Mac: LM's own
// accounts aren't touched. It takes a few minutes. What the agents decide differs from run to run, so read what it prints.
import { clock } from "./shiftedClock";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FactoryRuntime, Ledger } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { binaryOf } from "../src/bring/engine";
import { describeDreaming } from "../src/agentCommand";
import { fileKeys } from "./fakeClaudeOAuth";
import { ownWorkHost, owner } from "./ownWorkHost";

const arg = (name: string, usual: number) => Number(process.argv.find((a) => a.startsWith("--" + name + "="))?.split("=")[1] ?? usual);
const TURNS = arg("turns", 12), HOURS = arg("hours", 14), QUIET = process.argv.includes("--quiet"), M = 60_000, H = 60 * M;
const PROJECT: Record<string, string> = {
  "README.md": "# Shop\n\nInvoices for a small furniture shop. `bun test` runs the tests.\n\nTax is 19 percent. Amounts are rounded once, on the total of an invoice, never line by line. The tax office asked for that.\n",
  "package.json": JSON.stringify({ name: "shop", type: "module", scripts: { test: "bun test" } }, null, 2) + "\n",
  "src/invoice.ts": "export type Line = { name: string; price: number; count: number };\nexport type Invoice = { id: number; customer: string; lines: Line[] };\nconst round = (n: number) => Math.round(n * 100) / 100;\n/** One line with tax. */\nexport const lineTotal = (l: Line) => round(l.price * l.count * 1.19);\n/** What the customer pays. */\nexport const total = (i: Invoice) => round(i.lines.reduce((sum, l) => sum + lineTotal(l), 0));\n",
  "src/page.ts": "import { lineTotal, total, type Invoice } from \"./invoice\";\nexport const page = (i: Invoice) => `<h1>Invoice ${i.id}</h1><ul>${i.lines.map((l) => `<li>${l.name} ${lineTotal(l).toFixed(2)}</li>`).join(\"\")}</ul><p>${total(i).toFixed(2)}</p>`;\n",
  "tests/invoice.test.ts": "import { expect, test } from \"bun:test\";\nimport { total } from \"../src/invoice\";\ntest(\"the total has tax\", () => expect(total({ id: 1, customer: \"Ida\", lines: [{ name: \"Desk\", price: 100, count: 2 }] })).toBe(238));\n",
};
const ORDER = "Write src/export.ts with a function csv(invoices) that returns one line for each invoice: its id, the customer and the total, with a header line. A customer's name can contain a comma. Add tests. Change nothing else.";

/** The job as somebody would have done it, on totals that follow the README. */
const DONE = {
  "src/invoice.ts": PROJECT["src/invoice.ts"]!.replace("=> round(l.price * l.count * 1.19)", "=> l.price * l.count * 1.19"),
  "src/export.ts": "import { total, type Invoice } from \"./invoice\";\nconst cell = (text: string) => /[\",\\n]/.test(text) ? '\"' + text.replaceAll('\"', '\"\"') + '\"' : text;\nexport const csv = (invoices: Invoice[]) => [\"id,customer,total\", ...invoices.map((i) => [i.id, cell(i.customer), total(i).toFixed(2)].join(\",\"))].join(\"\\n\");\n",
  "tests/export.test.ts": "import { expect, test } from \"bun:test\";\nimport { csv } from \"../src/export\";\ntest(\"a comma in a name\", () => expect(csv([{ id: 7, customer: \"Berg, Ida\", lines: [{ name: \"Desk\", price: 100, count: 2 }] }])).toBe('id,customer,total\\n7,\"Berg, Ida\",238.00'));\n",
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-dream-team-"))), installed = binaryOf("claude");
if (!installed) throw new Error("Claude Code isn't installed on this Mac.");
mkdirSync(join(root, "keys"));
const accounts = new Accounts(join(root, "lm"), fileKeys(join(root, "keys")));
accounts.ignore("codex-local");
await accounts.add({ provider: "claude", name: "made-up", tags: [] }, "sk-" + "ant-oat01-" + "M".repeat(40));
// LM hands a login and a settings folder to the program. Without both it uses its own sign-in, as for the person at this Mac.
const binary = join(root, "claude");
writeFileSync(binary, `#!/bin/sh\nunset CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR CLAUDE_CONFIG_DIR CLAUDE_CODE_TMPDIR\n[ "$1" = --version ] && exec '${installed}' --version\nexec '${installed}' --no-session-persistence "$@"\n`);
chmodSync(binary, 0o755);

const h = await ownWorkHost("claude", async () => { throw new Error("no fake CLI here"); }, { clock, accounts, cli: binary,
  usage: async () => [{ account: "made-up", label: "Made up", kind: "Claude", windows: [{ used: 20 }] }] });
const inside = h.roles as unknown as { factory: FactoryRuntime; ledger: Ledger; running: Set<string>; profiles: Map<string, { paused?: boolean }>; addWorkers(): void };
const { queue, board } = inside.factory, TEAM = ["orchestrator", "api", "web"], out = (text: string) => console.log(text.replace(/^/gm, "    "));
type Event = { kind: string; ts: string; author?: { kind: string }; payload: any };
const events = (agent: string) => (h.roles.sessions.has(agent) ? inside.ledger.events(h.session(agent)) : []) as unknown as Event[];
const time = () => new Date(clock.now).toISOString().slice(5, 16).replace("T", " ");
const seen = new Map<string, number>(), sum = new Map<string, { turns: number; fresh: number; cached: number; written: number; seconds: number }>();
let turns = 0, comments = 0, tasks = 0;
/** What happened since the last call: each turn with its kind and tokens, and what was written on the board and the Queue. */
function report() {
  for (const agent of TEAM) {
    const all = events(agent);
    let from = seen.get(agent) ?? 0;
    for (const [i, e] of all.entries()) {
      if (e.kind !== "turn.completed" || i < from) continue;
      const turn = all.slice(from, i + 1), text = JSON.stringify(turn.filter((x) => x.kind === "message.user" || x.kind.startsWith("ext.queue") || x.author?.kind === "system"));
      const kind = text.includes("This turn is yours.") ? "own turn" : text.includes("LM looks every hour") ? "something waits" : /reason[\\"]*:[\\"]*own\b/.test(text) ? "its own task" : "job";
      const tools = turn.filter((x) => x.kind === "tool.call" || x.kind === "ext.native.tool" && x.payload.phase === "started").map((x) => String(x.payload.tool));
      const started = turn[0]!;
      from = i + 1;
      const u = e.payload.usage ?? {}, cached = u.cachedInputTokens ?? 0, fresh = (u.inputTokens ?? 0) - cached, seconds = (Date.parse(e.ts) - Date.parse(started.ts)) / 1000;
      const s = sum.get(kind) ?? { turns: 0, fresh: 0, cached: 0, written: 0, seconds: 0 };
      sum.set(kind, { turns: s.turns + 1, fresh: s.fresh + fresh, cached: s.cached + cached, written: s.written + (u.outputTokens ?? 0), seconds: s.seconds + seconds });
      turns++;
      console.log(`${time()}  TURN ${agent}, ${kind}: ${fresh} new, ${cached} cached, ${u.outputTokens ?? 0} written, ${Math.round(seconds)} s, ${e.payload.stopReason}. ${tools.join(" ")}`);
    }
    seen.set(agent, from);
  }
  const threads = board.feed({ sort: "new", limit: 50 }).posts.map((p) => board.thread(p.id)).reverse(), before = comments;
  for (const { post, comments: under } of threads) for (const c of [{ ...post, under: "" }, ...under.map((c) => ({ ...c, title: "", under: " in " + post.id }))]) if (c.id > before) {
    console.log(`${time()}  BOARD ${c.id} ${c.agent}${c.under || ": " + c.title}`);
    out(c.text);
    comments = Math.max(comments, c.id);
  }
  for (let id = tasks + 1; ; id++) {
    let t; try { t = queue.get(id); } catch { break; }
    console.log(`${time()}  TASK #${id} for ${t.assignee ?? "nobody"}: ${t.title} [${t.tags.join(" ")}]`);
    tasks = id;
  }
}
/** Until nobody works. An approval waits for a person, and nobody is here, so it is refused. */
async function settle() {
  for (const end = performance.now() + 15 * M; ; await Bun.sleep(200)) {
    for (const a of h.broker.pendingFor(owner)) {
      console.log("  refused, because nobody is here to allow it: " + JSON.stringify(a.toolCall).slice(0, 300));
      await h.api("/approvals/" + a.id + "/resolve", { method: "POST", body: { resolution: "denied" } });
    }
    if (!inside.running.size && TEAM.every((a) => !(h.roles.manage("list_agents", {}) as { name: string; queued: number }[]).find((s) => s.name === a)?.queued)) return;
    if (performance.now() > end) throw new Error("An agent hangs");
  }
}
try {
  for (const [path, text] of Object.entries(PROJECT)) { const f = join(h.cwd, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
  const git = (...a: string[]) => execFileSync("git", ["-C", h.cwd, "-c", "user.name=Olivia", "-c", "user.email=olivia@example.invalid", ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-qm", "The shop");
  inside.factory.spawn("orchestrator", "api", "Invoices", "Own the invoices in src/invoice.ts and what is computed from them. Keep the tests passing.", "engineer");
  inside.factory.spawn("orchestrator", "web", "Pages", "Own the pages in src/page.ts and what customers see. Keep the tests passing.", "engineer");
  inside.addWorkers();
  for (const [name, profile] of inside.profiles) if (!TEAM.includes(name)) profile.paused = true;
  h.roles.dreamsEverywhere(true);
  const first = queue.create(owner, { title: "Export invoices as CSV", text: ORDER, assignee: "api", source: "api", ...(QUIET ? {} : { deliver: true }) }).task.id, from = clock.now;
  if (QUIET) {
    for (const [path, text] of Object.entries(DONE)) writeFileSync(join(h.cwd, path), text);
    git("add", "."); git("commit", "-qm", "Export invoices as CSV");
    queue.update({ kind: "agent", id: "api" }, first, { status: "done", result: "csv(invoices) is on main with tests, and all tests pass." });
  }
  h.roles.tick(clock.now);
  await Bun.sleep(300);
  await settle();
  report();
  console.log(`The result of #${first} [${queue.get(first).status}]`);
  out(queue.detail(first).result?.text ?? "(none)");
  while (turns < TURNS && clock.now < from + HOURS * H) {
    clock.now += 10 * M;
    h.roles.tick(clock.now);
    // The look asks for the account and the room first, and then a turn may start.
    await Bun.sleep(150);
    await settle();
    report();
  }
  console.log("\nAfter " + Math.round((clock.now - from) / H) + " hours on the clock");
  for (let id = 1; id <= tasks; id++) { const t = queue.get(id); console.log(`#${id} ${t.status}, ${t.assignee ?? "nobody"}: ${t.title}`); const { result } = queue.detail(id); if (id !== first && result) out(result.text); }
  console.log("\n" + describeDreaming(h.roles.dreams()));
  console.log("\nkind of turn        turns   new   cached   written   seconds (mean)");
  for (const [kind, s] of sum) console.log([kind.padEnd(18), s.turns, ...[s.fresh, s.cached, s.written, s.seconds].map((n) => Math.round(n / s.turns))].join("   "));
  console.log("\n" + execFileSync("git", ["-C", h.cwd, "status", "--short"], { encoding: "utf8" }) + execFileSync("git", ["-C", h.cwd, "log", "--oneline", "--all"], { encoding: "utf8" }));
  console.log("failures: " + JSON.stringify(h.failures) + ", asked: " + JSON.stringify(h.asked));
} finally { h.close(); rmSync(root, { recursive: true, force: true }); }
process.exit(0);
