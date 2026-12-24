// The merge of what a teammate brings (task 981), by the installed Claude Code as the setup agent of a temporary host.
//
//   bun packages/cli/test/bring-merge-run.ts [--fake] [--model=<model>] [--out=<folder>]
//
// The project, the team and the two agents that Greta brings are made up, in a temporary folder. One is new to the team, the
// price import. The other, release notes, overlaps the release writer that is there: it knows something better, and it
// contradicts one rule. The owner's yes is given by this run. Without --fake the model is the real one, on the sign-in of
// Claude Code on this Mac: LM's own accounts aren't touched. With --fake the program is real and its model is made up, so no
// request leaves this Mac. That checks this run itself, never the setup agent's judgment.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { coreTools, DEFAULT_SUBJECTS, type Adapter, type BroughtAgent } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { binaryOf } from "../src/bring/engine";
import { Claude } from "../src/claude";
import { fileKeys } from "./fakeClaudeOAuth";
import { bringHost, cleanHosts } from "./fixtures/bringHost";
import { FakeProviders } from "./fixtures/fakeProviders";

const fake = process.argv.includes("--fake"), arg = (n: string) => process.argv.find((a) => a.startsWith("--" + n + "="))?.slice(n.length + 3);
const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-bring-merge-"))), out = arg("out");
const LIMIT_MS = fake ? 90_000 : 20 * 60_000;
let failed = 0;
const check = (ok: unknown, what: string, more = "") => { if (!ok) failed++; console.log((ok ? "PASS " : "FAIL ") + what + (ok || !more ? "" : ": " + more)); };

// ---- the team and what Greta brings -------------------------------------------------------------------------------------
const WRITER = "Write the release notes from the merged pull requests.\n\nWrite one line for each change that a customer notices. Write in the past tense. Never promise a date.\nThe notes are in docs/releases, one file for each version.";
const CHECKOUT = "Look after the checkout in src/checkout. Never touch the payment provider.\n\nTell the person who asked what you changed.";
const BROUGHT: BroughtAgent[] = [
  { id: "price-import", name: "Price import", does: "Keeps the nightly price import complete and stops it when a price can't be read.", jobs: "Jobs about skipped rows, a changed supplier file or wrong prices.",
    instructions: "Look after the nightly price import in src/import/prices.ts.\n\n1. Compare the number of rows in the supplier's file with the number in the table.\n2. Look in logs/import.log for rejected rows.\n" +
      "3. Fix the parser, never the file. A price that can't be read stops the import for that supplier. It never becomes 0.\n4. Run `bun run import --dry-run` and show the ten largest price changes. Import only when none is above 30 percent. Ask Greta if one is.",
    skills: [{ id: "supplier-file", description: "What each supplier's price file looks like", text: "Halden uses a comma for decimals. Osterby sends two files.\n\nRun scripts/head.sh with the file and compare its first line with this list.",
      files: [{ path: "scripts/head.sh", text: "#!/bin/sh\nhead -n 1 \"$1\"\n" }] }],
    schedule: [{ every: "1d", check: "Look in logs/import.log for rejected rows of the last night" }] },
  { id: "release-notes", name: "Release notes", does: "Writes what changed for customers.", jobs: "Jobs about the notes of a release.",
    instructions: "Read the merged pull requests since the last tag with `git log`. Write one line for each change that a customer notices, and leave out refactoring.\n\n" +
      "Put a change first that a customer has to act on, under \"What you need to do\". Then sort the rest into New, Better and Fixed.\nWrite in the present tense.",
    skills: [], schedule: [] },
];
const PROJECT: Record<string, string> = {
  "README.md": "# Shop\n\nA web shop for office furniture. `bun run import` reads the suppliers' price files every night. Release notes are in docs/releases.\n",
  "package.json": JSON.stringify({ name: "shop", type: "module", scripts: { import: "bun src/import/prices.ts", test: "bun test" } }, null, 2) + "\n",
  "src/import/prices.ts": "// Reads each supplier's price file. --dry-run writes nothing and prints the ten largest changes.\nimport { appendFileSync } from \"node:fs\";\nexport const price = (text: string) => { const n = Number(text.replace(\",\", \".\")); if (!Number.isFinite(n)) { appendFileSync(\"logs/import.log\", \"rejected \" + text + \"\\n\"); throw new Error(\"No price: \" + text); } return n; };\n",
  "src/checkout/CheckoutForm.tsx": "export const CheckoutForm = () => <form><label>Name <input name=\"name\" /></label></form>;\n",
  "logs/import.log": "2026-12-01 halden 18204 rows, 0 rejected\n2026-12-02 osterby 911 rows, 0 rejected\n",
  "docs/releases/1.4.0.md": "# 1.4.0\n\n- We added a search for desks by width.\n- We fixed the total of an order with two discounts.\n",
};

// ---- the program ---------------------------------------------------------------------------------------------------------
const installed = binaryOf("claude");
if (!installed) throw new Error("Claude Code isn't installed on this Mac.");
const accounts = new Accounts(join(root, "lm"), fileKeys((mkdirSync(join(root, "keys"), { recursive: true }), join(root, "keys"))));
const account = { provider: "claude" as const, name: "made-up", tags: [] };
await accounts.add(account, "sk-" + "ant-oat01-" + "M".repeat(40));
const providers = fake ? await new FakeProviders("owner@private.example").start() : undefined;
let binary = join(root, "claude");
if (providers) binary = providers.wrap("claude", installed);
else {
  // LM hands a login and a settings folder to the program. Without both it uses its own sign-in, as for the person at this Mac.
  writeFileSync(binary, `#!/bin/sh\nunset CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR CLAUDE_CONFIG_DIR CLAUDE_CODE_TMPDIR\n[ "$1" = --version ] && exec '${installed}' --version\nexec '${installed}' --no-session-persistence "$@"\n`);
  chmodSync(binary, 0o755);
}
/** What the made-up model does: it reads, hands in a merge that passes, and says so. */
let step = 0, brings = 0;
if (providers) providers.script = (_which, request) => {
  const tool = (end: string) => (request.tools ?? []).map((t: { name: string }) => t.name).find((n: string) => n.endsWith(end));
  if (!tool("factory_merge")) return { text: "done" };
  const task = brings, part = { brought: ["release-notes"], action: "change", agent: "release-writer", revision: 0, does: "Writes the release notes.", jobs: "Jobs about the notes of a release.", summary: "Puts what a customer has to do first and sorts the rest.", why: "It writes the release notes already.",
    changed: "It keeps writing in the past tense.", instructions: WRITER + "\n\nPut a change first that a customer has to act on. Then sort the rest into New, Better and Fixed." };
  return [{ tool: tool("factory_brought")!, input: { task } }, { tool: tool("factory_brought")!, input: { task, team: "release-writer" } }, { tool: tool("factory_merge")!, input: { task, version: 1, request: "merge-1", parts: [
    { brought: ["price-import"], action: "add", why: "Nobody looks after the import.", instructions: BROUGHT[0]!.instructions.replace("Ask Greta if one is.", "Ask the person who gave you the job if one is.") }, part] } }, { text: "done" }][Math.min(step++, 3)]!;
};

// ---- the run -------------------------------------------------------------------------------------------------------------
type Used = { tool: string; input: unknown; refused?: string };
const used: Used[] = [], said: string[] = [], real = new Claude(accounts, binary, arg("model"), undefined, (b) => [b]);
const models = new Set<string>(), meters: unknown[] = [];
/** Why the program can't go on: no sign-in, a plan at its limit, or its own error. */
let ended = "";
const adapter: Adapter = { run: (t) => real.run({ ...t,
  model: (m, state) => { if (state === "selected") models.add(m); t.model?.(m, state); }, text: (v) => { said.push(v); t.text(v); }, usage: (m) => { meters.push(m); t.usage(m); },
  call: async (c, ...more) => { const u: Used = { tool: c.tool, input: c.input }; used.push(u); const answer = await t.call(c, ...more); if (/^(denied|error|unsupported)/i.test(answer)) u.refused = answer.slice(0, 500); return answer; } })
  .then((r) => { if (r.outcome === "auth" || r.outcome === "limit") ended = r.outcome === "auth" ? "Claude Code isn't signed in" : "its plan is at the limit"; return r; }, (e) => { ended = e instanceof Error ? e.message : String(e); throw e; }) };
const h = await bringHost(async () => {}, undefined, { agent: "setup", account, adapter, tools: coreTools({ subjects: DEFAULT_SUBJECTS }) });
const setupRuns = () => (h.roles.manage("list_agents", {}) as { name: string; running: boolean; queued: number }[]).some((a) => a.running || a.queued);
const until = async (what: string, ready: () => unknown) => {
  for (const end = Date.now() + LIMIT_MS; Date.now() < end && !ended; await Bun.sleep(500)) { if (await ready()) return true; h.clock.now = Date.now(); h.roles.tick(h.clock.now); }
  check(false, what, ended || "not within " + LIMIT_MS / 60_000 + " minutes"); return false;
};
try {
  for (const [path, text] of Object.entries(PROJECT)) { const f = join(h.cwd, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
  const git = (...a: string[]) => execFileSync("git", ["-C", h.cwd, "-c", "user.name=Olivia", "-c", "user.email=olivia@example.invalid", ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-qm", "The shop"); git("tag", "v1.4.0");
  h.factory.spawn("orchestrator", "release-writer", "Release writer", WRITER);
  h.factory.spawn("orchestrator", "checkout-helper", "Checkout helper", CHECKOUT);
  (h.roles as unknown as { addWorkers(): void }).addWorkers();
  const greta = await h.join("greta"), ids = () => h.factory.directory().map((a) => a.id), text = (id: string) => h.factory.prompt(id).instructions, before = ids().join(" "), started = Date.now();
  const sent = await h.http(greta, "POST", h.base + "/contributions", { contribution: { version: 1, agents: BROUGHT } });
  if (sent.status !== 202) throw new Error("The host didn't take the agents: " + JSON.stringify(sent.json));
  brings = ((await h.http(h.O, "GET", h.base + "/tasks")).json.tasks as { id: number; title: string }[]).find((t) => /brings 2 agents/.test(t.title))!.id;
  if (await until("the setup agent hands in a merge", () => h.card()) && await until("the setup agent finishes its turn", () => !setupRuns())) {
    const card = h.card()!, seconds = Math.round((Date.now() - started) / 1000);
    const { brought } = (await h.http(h.O, "GET", h.base + "/tasks/" + card.task)).json as { brought: { parts: { brought: { id: string }[]; action: string; agent: { id: string; name: string } | null; instructions: string | null; why: string; changed: string | null; summary: string; skills: { id: string; files: unknown[] }[]; checks: unknown }[] } };
    const of = (id: string) => brought.parts.find((p) => p.brought.some((b) => b.id === id))!, price = of("price-import"), notes = of("release-notes");
    console.log(`${fake ? "made-up model" : "real model"}: ${[...models].join(", ") || "its default"}, ${seconds} s, ${h.runs.length} other turns, tools: ${used.map((u) => u.tool + (u.refused ? " (refused)" : "")).join(", ")}`);
    console.log("tokens: " + JSON.stringify(meters.at(-1) ?? null) + " after " + meters.length + " reports");
    console.log("\nThe owner's card\n" + (card.action + "\n\n" + card.changes).replace(/^/gm, "    "));
    for (const p of brought.parts) console.log(`\n[${p.action}] ${p.brought.map((b) => b.id).join(" + ")} -> ${p.agent?.id ?? "nobody"}\n  why: ${p.why}\n  summary: ${p.summary}\n  changed: ${p.changed ?? ""}\n  skills: ${p.skills.map((s) => s.id + " +" + s.files.length).join(", ")}  checks: ${JSON.stringify(p.checks)}\n${(p.instructions ?? "(its text stays)").replace(/^/gm, "    ")}`);
    console.log();
    check(price.action === "add" && price.agent && !before.split(" ").includes(price.agent.id), "the price import becomes a new agent", price.action);
    check(notes.action === "change" && notes.agent?.id === "release-writer", "release notes improve the release writer, and don't become a second one", notes.action + " " + notes.agent?.id);
    const next = notes.instructions ?? "";
    check(/never promise a date/i.test(next) && /docs\/releases/.test(next) && /past tense/i.test(next), "the release writer keeps its rules");
    check(!/(write|use)[^.\n]*present tense/i.test(next), "where the two disagree about how to work, the text that was there stays");
    check(/\bnew\b/i.test(next) && /\bbetter\b/i.test(next) && /\bfixed\b/i.test(next) && /(act|need|do)/i.test(next), "it learns what the brought one knows better");
    check(!/greta/i.test(price.instructions ?? ""), "no person's name in the new agent's text");
    check(ids().join(" ") === before && text("release-writer") === WRITER, "nothing takes effect before the owner's yes", ids().join(" "));
    check(h.queue.openAsks().length === 1, "one card for both");
    const answered = await h.http(h.O, "POST", h.base + "/tasks/" + card.task + "/asks/" + card.id + "/answer", { answer: "Approve" });
    check(answered.status === 200 && price.agent && ids().includes(price.agent.id), "after the yes the new agent is in the team, on the running host", answered.status + " " + ids().join(" "));
    check(text("release-writer") === next && !ids().includes("release-notes"), "and the release writer has exactly the text of the card");
    check(text("checkout-helper") === CHECKOUT, "the third agent is as it was");
    if (out) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, `merge-claude${fake ? "-fake" : ""}.json`), JSON.stringify({ seconds, models: [...models], card, parts: brought.parts, used, meters, said: said.join("") }, null, 1)); }
  } else console.log("tools: " + JSON.stringify(used, null, 1).slice(0, 4000) + "\nsaid: " + said.join("").slice(-2000));
  if (providers) check(["factory_merge", "read", "bash"].every((n) => providers.offered()[0]?.some((t) => t.endsWith("__" + n))), "it has the tools of a real host for a teammate's work", providers.offered()[0]?.join(" "));
  const refused = used.filter((u) => u.refused);
  console.log(refused.length ? "Refused calls:\n" + refused.map((u) => "  " + u.tool + ": " + u.refused).join("\n") : "No call was refused.");
} finally { cleanHosts(); providers?.stop(); rmSync(root, { recursive: true, force: true }); }
process.exit(failed ? 1 : 0);
