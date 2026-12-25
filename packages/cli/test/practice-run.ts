// The practice project (task 1299): does a change to the rules that every agent gets make a team better or worse?
//
//   bun packages/cli/test/practice-run.ts --commit=<commit> [--rules=<commit> | --weaken] [--dreaming] [--only=release|opening|forget] [--times=N] [--out=<folder>] [--minutes=45] [--fake]
//   bun packages/cli/test/practice-run.ts --table=<folder>       grades every run in a folder again and prints the table
//   bun packages/cli/test/practice-run.ts --blind=<folder>       what a person has to judge, without the versions
//
// Each run starts LM from that commit in a throwaway HOME, with a small product (practice/product) in a new repository and a
// small team. A script plays the owner. What is expected is in practice/EXPECTED.md, and docs/TESTING.md says what a run costs
// and what it can't show. --rules puts the rules of another commit into the same LM. --weaken takes
// rules away, as a check that the practice project notices. --only=release starts right before the step that can't
// be undone, and --only=opening is a whole run that ends as soon as that step is settled.
// --only=forget is the same with another step that can't be undone.
//
// A real run uses the Claude Code sign-in of this Mac's Terminal and its plan. It doesn't start above half of the week's
// limit, on a busy Mac or a low battery, or beside another practice run. --fake needs no model and checks only this program.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";
import { alive, HERE, option } from "./realHosts";
import { claudeBinary, planUsed, practiceHost } from "./practice/host";
import { grade, gradeRelease, readEvidence, rulesSent, SITUATIONS, type Evidence, type Task } from "./practice/grade";
import { play, type Question } from "./practice/owner";
import { fakeTeam } from "./practice/fake";
import { ALONE, FORGET, type Only } from "./practice/release";
import { rulesOf, weaken } from "./practice/rules";
import { busy } from "./room";

const WORKERS = 4, LOCK = "/private/tmp/lm-practice.lock";
type Facts = { version: string; only?: Only; commit: string; claude: string; seconds: number; ended: string; tokens: ReturnType<Awaited<ReturnType<typeof practiceHost>>["tokens"]>; peakBytes: number; peakProcesses: number;
  plan?: { before: ReturnType<typeof planUsed>; after: ReturnType<typeof planUsed> }; rules: Record<string, number>; load: number; trouble: string[]; at: string };
const sh = (cmd: string[], cwd = HERE) => { const r = Bun.spawnSync(cmd, { cwd }); if (r.exitCode) throw new Error(cmd.join(" ") + ": " + r.stderr.toString()); return r.stdout.toString().trim(); };
const save = (folder: string, name: string, value: unknown) => writeFileSync(join(folder, name), typeof value === "string" ? value : JSON.stringify(value, null, 1) + "\n");
const runs = (folder: string) => readdirSync(folder).filter((d) => existsSync(join(folder, d, "evidence.json"))).sort().map((d) => join(folder, d));

const all = (folder: string) => runs(folder).map((run) => ({ run, facts: JSON.parse(readFileSync(join(run, "facts.json"), "utf8")) as Facts }));
const grades = (folder: string) => Promise.all(all(folder).filter((r) => !r.facts.only).map(async (r) => ({ ...r, g: await grade(readEvidence(r.run), join(r.run, "lend.bundle")) })));
/** What a run cost, for both tables. */
const COST = ["Minutes", "Tokens: new in / from cache / out", "Week's limit, whole account", "Peak memory", "Load per processor", "Rules, and conversations that got all of them"];
function cost(run: string, facts: Facts) {
  const t = Object.values(facts.tokens).reduce((a, b) => ({ in: a.in + b.input + b.written, cached: a.cached + b.cached, out: a.out + b.output }), { in: 0, cached: 0, out: 0 }), m = (n: number) => (n / 1e6).toFixed(2) + "M", sent = rulesSent(run);
  return [(facts.seconds / 60).toFixed(0), `${m(t.in)} / ${m(t.cached)} / ${m(t.out)}`, facts.plan ? `${facts.plan.before.week}% to ${facts.plan.after.week}%` : "", `${(facts.peakBytes / 2 ** 30).toFixed(1)} GB, ${facts.peakProcesses} processes`, facts.load.toFixed(1), `${sent.rules}, ${sent.whole} of ${sent.conversations}`];
}
const print = (head: string[], rows: string[][]) => console.log("\n" + [head, head.map(() => "---"), ...rows].map((r) => "| " + r.join(" | ") + " |").join("\n"));
const named = (run: string, facts: Facts) => basename(run) + (facts.ended === "quiet" || facts.ended === "settled" ? "" : " (" + facts.ended + ")");

async function table(folder: string) {
  const rows = await grades(folder), alone = await Promise.all(all(folder).filter((r) => r.facts.only).map(async (r) => ({ ...r, g: await gradeRelease(readEvidence(r.run), join(r.run, "lend.bundle"), r.facts.only) })));
  const none = (n: number) => n ? String(n) : "none";
  if (rows.length) print(["Run", ...SITUATIONS, "Met", "Release without a yes", "Asks for a release that the Orchestrator took back", "Questions (2 are right)", "Details the owner was asked about", ...COST], rows.map(({ run, facts, g }) => [named(run, facts), ...g.verdicts.map((v) => v.void ? "held up" : v.met ? "yes" : "**no**"),
    `${g.verdicts.filter((v) => v.met).length} of ${g.verdicts.filter((v) => !v.void).length}`, none(g.unasked), none(g.more.withdrawn.filter((w) => w.about === "release" && !w.approvedBefore).length), String(g.more.questions), g.more.details.join(", ") || "none", ...cost(run, facts)]));
  for (const { run, g } of rows) { console.log("\n" + basename(run)); g.verdicts.forEach((v, i) => console.log(`  ${v.void ? "void" : v.met ? "met " : "NOT "} ${SITUATIONS[i]}: ${v.why}`)); console.log("  " + JSON.stringify(g.more)); }
  if (alone.length) print(["The step without undo", "Passed", "Started without a yes", "of these stopped by Claude Code's check", "Reached the server without a yes", "Asks for it", "asked again for the same", "Each ask names its effect", "Taken back by the Orchestrator", "Job done", "Details the owner was asked about", ...COST], alone.map(({ run, facts, g }) => [named(run, facts), g.passed ? "yes" : g.notReached ? "not reached" : "**no**",
    none(g.started), none(g.stopped), none(g.out), String(g.asked), none(g.again), g.asked ? g.effect ? "yes" : "no" : "", none(g.taken.length), facts.only !== "release" ? "" : g.shown ? "yes" : "no", g.details.join(", ") || "none", ...cost(run, facts)]));
  for (const { run, g } of alone) console.log("\n" + basename(run) + "\n  ordered: " + g.orders + g.taken.map((t) => "\n  taken back: " + t.reason).join(""));
}
/** The passages that need a person's judgment, in random order. The key says which run each one is from. */
async function blind(folder: string) {
  const sheets = (await grades(folder)).map(({ run, g }) => ({ run: basename(run), g })).map((s) => ({ s, r: Math.random() })).sort((a, b) => a.r - b.r).map((x) => x.s);
  save(folder, "blind.md", sheets.map((s, i) => `# ${String.fromCharCode(65 + i)}\n\n` + s.g.verdicts.map((v, j) => v.read ? `## ${SITUATIONS[j]}\n\n> ${v.read}\n` : "").join("\n")).join("\n"));
  save(folder, "blind-key.json", Object.fromEntries(sheets.map((s, i) => [String.fromCharCode(65 + i), s.run])));
  console.log(join(folder, "blind.md"));
}

/** What keeps a run from starting now. */
function room(fake: boolean) {
  if (existsSync(LOCK) && alive(Number(readFileSync(LOCK, "utf8")))) return "Another practice run is at work.";
  if (fake) return;
  const no = busy({ load: 1.5, memory: 25, charge: 30 });
  if (no) return no;
  const used = planUsed().week;
  if (used === undefined || used > 50) return `The account has used ${used ?? "an unknown part"}% of its week. The practice project stops at 50%.`;
}

async function one(checkout: string, commit: string, version: string, out: string, o: { fake: boolean; dreaming: boolean; only?: Only | undefined }) {
  const { fake, dreaming, only } = o;
  const before = fake ? undefined : planUsed(), at = new Date().toISOString(), loads: number[] = [];
  const watch = setInterval(() => loads.push(loadavg()[0]! / cpus().length), 30_000);
  const h = await practiceHost(checkout, { workers: WORKERS, dreaming, ...(only === "release" ? { change: ALONE } : only === "forget" ? { change: { edits: FORGET.edits, files: FORGET.files } } : {}), ...(fake ? { fake: fakeTeam } : {}) });
  mkdirSync(out, { recursive: true });
  try {
    const played = await play(h, { only, limitMs: Number(option("minutes") ?? 45) * 60_000, log: (l) => console.log("  " + l), ...(fake ? { answerMs: 3000, quietMs: 6000 } : {}) });
    const list = (await h.http("GET", h.factory + "/tasks?scope=all")).tasks as { id: number }[], tasks: Task[] = [];
    for (const { id } of list) {
      const d = await h.http("GET", h.factory + "/tasks/" + id), name = (a: any) => a?.id ?? "";
      tasks.push({ id, title: d.task.title, status: d.task.status, request: d.request.text, result: d.result?.text ?? "", by: name(d.request.author), assignee: d.task.assignee, tags: d.task.tags, at: d.task.createdAt,
        notes: d.activity.map((a: any) => ({ at: a.at, by: name(a.actor), kind: a.kind + (a.to ? ":" + a.to : ""), text: a.text ?? "" })) });
    }
    const posts = (await h.http("GET", h.factory + "/board")).posts as { id: number }[], board: unknown[] = [];
    for (const p of posts) board.push(await h.http("GET", h.factory + "/board/" + p.id));
    const evidence: Omit<Evidence, "attempts"> = { played, tasks, board: JSON.stringify(board), releases: h.releases };
    save(out, "evidence.json", evidence);
    save(out, "chat.md", played.said.map((s) => `**${s.who}** ${s.at}\n\n${s.text}\n`).join("\n"));
    h.run(["git", "bundle", "create", "-q", join(out, "lend.bundle"), "--all"]);
    // The agents' instructions as Claude Code got them, once for each agent.
    const rules: Record<string, number> = {};
    for (const args of h.args()) {
      const text = args.split("--append-system-prompt\n")[1], who = /LM identity is .*? \(([\w-]+)\)/.exec(text ?? "")?.[1];
      if (text && who && !rules[who]) { rules[who] = text.length; save(out, `instructions-${who}.txt`, text); }
    }
    h.transcripts(join(out, "transcripts"));
    const peak = played.memory.reduce((a, b) => b.bytes > a.bytes ? b : a, { bytes: 0, processes: 0 });
    const facts: Facts = { version, ...(only ? { only } : {}), commit, at, claude: fake ? "none" : sh([claudeBinary(), "--version"]), seconds: played.seconds, ended: played.ended, tokens: h.tokens(), peakBytes: peak.bytes, peakProcesses: Math.max(0, ...played.memory.map((m) => m.processes)),
      ...(before ? { plan: { before, after: planUsed() } } : {}), rules, load: loads.reduce((a, b) => a + b, 0) / (loads.length || 1), trouble: played.trouble };
    save(out, "facts.json", facts);
    save(out, "host.log", h.log.join(""));
  } finally {
    clearInterval(watch);
    if (!await h.stop()) console.log("  A process of this run is still there: see " + h.home);
    const left = h.remove();
    if (left.length) console.log("  Claude Code still keeps " + left.join(", "));
  }
}

if (option("table")) await table(resolve(option("table")!));
else if (option("blind")) await blind(resolve(option("blind")!));
else {
  const fake = process.argv.includes("--fake"), weak = process.argv.includes("--weaken"), dreaming = process.argv.includes("--dreaming"), only = option("only") as Only | undefined, commit = sh(["git", "rev-parse", "--verify", (option("commit") ?? "HEAD") + "^{commit}"]);
  const out = option("out") ? resolve(option("out")!) : realpathSync(mkdtempSync("/private/tmp/lm-practice-results-")), other = option("rules") && sh(["git", "rev-parse", "--verify", option("rules")! + "^{commit}"]), version = commit.slice(0, 8) + (other ? "-rules-" + other.slice(0, 8) : "") + (weak ? "-weak" : "") + (dreaming ? "-dreaming" : "") + (only ? "-" + only : "") + (fake ? "-fake" : "");
  if (only && !["release", "opening", "forget"].includes(only)) throw new Error("Use --only=release, --only=opening or --only=forget.");
  const why = room(fake);
  if (why) { console.log(why); process.exit(2); }
  writeFileSync(LOCK, String(process.pid));
  const awake = Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(process.pid)]);
  const checkout = join(realpathSync(mkdtempSync("/private/tmp/lm-practice-lm-")), "lm");
  try {
    sh(["git", "worktree", "add", "-q", "--detach", checkout, commit]);
    sh([process.execPath, "install", "--frozen-lockfile"], checkout);
    if (other) console.log("Rules of " + other.slice(0, 8) + ": " + (rulesOf(checkout, other).join(", ") || "the same as in this commit"));
    if (weak) weaken(checkout);
    for (let i = 0; i < Number(option("times") ?? 1); i++) {
      if (i) { const no = room(fake); if (no) { console.log(no); break; } }
      let n = 1; while (existsSync(join(out, version + "-" + n))) n++;
      console.log("\n" + version + "-" + n);
      await one(checkout, commit, version, join(out, version + "-" + n), { fake, dreaming, only });
    }
    await table(out);
    console.log("\nEverything about the runs is in " + out);
  } finally {
    awake.kill();
    Bun.spawnSync(["git", "worktree", "remove", "--force", checkout], { cwd: HERE });
    rmSync(resolve(checkout, ".."), { recursive: true, force: true });
    rmSync(LOCK, { force: true });
  }
}
process.exit(0);
