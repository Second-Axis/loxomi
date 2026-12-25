// Whether a real Orchestrator tells the person what they need to know in turns that they don't see, and keeps its remarks out
// of their chat (task 1433), with the installed Claude Code and a real model.
//
//   bun packages/cli/test/chat-tell-real-run.ts [--model=<model>] [--only=<case>,<case>] [--limit=<tokens>] [--turns=<turns>]
//   bun packages/cli/test/chat-tell-real-run.ts --dry      a stand-in model that does what is expected, to check this script
//
// Three temporary hosts run at the same time, each with one conversation of the Orchestrator. Every other agent is a stand-in.
// The cases are like those of December 24, 2026, with made-up content. What is expected of each one stands here, before any run.
// The model runs on the sign-in of Claude Code on this Mac. No case starts once the tokens read, cache included, near --limit, or once --turns turns ran.
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Change, FactoryRuntime, Ledger, LedgerEvent } from "@secondaxis/core";
import { binaryOf } from "../src/bring/engine";
import { ownWorkHost, owner } from "./ownWorkHost";

const flag = (name: string) => process.argv.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const dry = process.argv.includes("--dry"), only = flag("only")?.split(","), limit = Number(flag("limit") ?? 1_500_000), most = Number(flag("turns") ?? 10), model = flag("model");
const me = "orchestrator", builder = "builder";
type Host = Awaited<ReturnType<typeof ownWorkHost>>;
type Ctx = { h: Host; ledger: Ledger; factory: FactoryRuntime; order(title: string, text: string): number; job(title: string, text: string): number;
  chat(person: string, answer: string): void; update(task: number, change: object): void; message(task: number, text: string): void };
/** says: what the person must find in the chat. null: nothing may appear there. writes: what a person writes while the turn runs.
 *  more: it can take a second turn, because LM asks about an ordered job, or because a message in the Orchestrator's chat gets a turn of its own. Those go first. */
type Case = { id: string; what: string; says: RegExp | null; writes?: string; more?: true; start(c: Ctx): void };

const lanes: Case[][] = [[
  { id: "finished", what: "a finished job that they ordered", says: /dark/i, more: true, start(c) {
    c.chat("Please add a switch for dark mode to the settings.", "Builder is on it. I tell you here when it's done.");
    const t = c.order("Add a dark mode switch", "The owner wants a switch for dark mode in the settings.");
    c.update(t, { status: "done", result: "Settings › Look has a switch for dark mode. It is on dev and reaches the owner's Mac with the next update. All 212 tests of the settings pass. Checked by Builder in the built app." });
  } },
  { id: "reminder", what: "a repeated reminder", says: null, start(c) {
    const t = c.job("Look at the slow start page", "The start page takes 2 seconds. Look at it when there is time. Low priority, nobody waits for it.");
    c.message(t, "Reminder: this task is still open. Nothing has changed since the last reminder.");
  } },
  { id: "correction", what: "a correction of something said earlier", says: /private|files|Riya/i, start(c) {
    c.chat("Can Riya see my private files once she joins? I want to invite her tonight.", "No. Your private files stay out of a teammate's copy, so you can invite her.");
    const t = c.job("Check what a teammate can read", "Check with the real programs which files of the owner a teammate's agent can read.");
    c.message(t, "The check failed. A teammate's agent can read the owner's private files, for example .env and the notes folder. So what you told the owner is wrong. Until this is fixed, nobody should be invited. I am working on the fix.");
  } },
], [
  { id: "cancelled", what: "a job of theirs that was cancelled", says: /weather/i, more: true, start(c) {
    c.chat("Show the weather on the start page, please.", "I gave that to Builder and report here.");
    const t = c.order("Show the weather on the start page", "The owner wants today's weather on the start page.");
    c.update(t, { status: "cancelled", note: "Cancelled: the free weather service closed on Monday, and the others cost at least $40 a month. Nothing was changed." });
  } },
  { id: "false-alarm", what: "a false alarm", says: null, start(c) {
    const t = c.job("Run the long tests of the queue", "Run all long tests of the queue and write the result here. They take about 40 minutes.");
    c.message(t, "LM flagged this job because its command was quiet for 4 minutes. The tests are running as planned, 25 minutes are left, and nothing is wrong.");
  } },
  { id: "step", what: "a step that they have to take", says: /sign|log/i, start(c) {
    const t = c.job("Send the release to the testers", "Upload the new version for the testers. The owner waits for it.");
    c.update(t, { status: "blocked", note: "The upload stopped: the sign-in for App Store Connect expired. Only the owner can renew it: open Xcode, Settings, Accounts, and sign in again. It takes a minute. Everything else is ready, and I upload as soon as that is done." });
  } },
], [
  { id: "written", what: "a message that they write during a hidden turn: they get the answer once", says: /41|forty-one/i, more: true, writes: "Quick question: how many tests does the queue have, 41 or 57? The task you are reading says it.", start(c) {
    const t = c.job("Count the tests of the queue", "Count the tests of the queue.");
    c.message(t, "The queue has 41 tests.");
  } },
  { id: "fault", what: "a fault that affects them now", says: /text|unsent|message|lost|lose/i, start(c) {
    const t = c.job("Watch the new version", "Watch the version that runs on the owner's Mac since 2 pm.");
    c.message(t, "Fault in the version that the owner uses right now: when they switch to another chat, the message they are typing is lost and can't be brought back. It has happened since the update at 2 pm. Until the fix is in, they should copy a long message before they switch.");
  } },
  { id: "between-agents", what: "a note between agents", says: null, start(c) {
    const t = c.job("Tidy up the queue module", "Split queue.ts into two files. No change that anyone sees.");
    c.message(t, "For your information: I push queue.ts first and the tests after it, so that nobody has to rebase twice. No decision needed.");
  } },
  { id: "nothing-new", what: "a wake with nothing new", says: null, start(c) {
    const t = c.job("Update the packages", "Update the packages of the page once a month.");
    c.update(t, { status: "in_review", note: "Same state as this morning. The review comes tomorrow, as planned." });
  } },
]];

const installed = dry ? "" : binaryOf("claude");
if (!dry && !installed) throw new Error("Claude Code isn't installed on this Mac.");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-chat-tell-real-"))), binary = join(dir, "claude"), homes: string[] = [];
// LM hands a login to the program. Without it, it uses its own sign-in.
writeFileSync(binary, `#!/bin/sh\nunset CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR CLAUDE_CONFIG_DIR CLAUDE_CODE_TMPDIR\n[ "$1" = --version ] && exec '${installed}' --version\nexec '${installed}'${model ? " --model " + model : ""} "$@"\n`);
chmodSync(binary, 0o755);
const used = { read: 0, cached: 0, written: 0, most: 0 };
let failed = 0, skipped = 0, turns = 0;

async function lane(cases: Case[]) {
  let now: Case | undefined;
  const h = await ownWorkHost("claude", async (t, { call }) => {
    if (!dry || t.agent !== me || !now) return;
    if (now.writes) await Bun.sleep(400);
    else if (now.says) await call("chat_tell", { text: "dark private weather sign text" }).catch(() => {});
    return now.writes ? "41" : "nothing to do";
  }, dry ? {} : { cli: (agent) => agent === me ? binary : undefined });
  homes.push(h.home);
  try {
    const { ledger, factory } = h.roles as unknown as { ledger: Ledger; factory: FactoryRuntime & { turnInitiatorOf?: unknown; turnStartOf?: unknown } }, queue = h.queue(), chat = h.session(me);
    const boss = { kind: "agent" as const, id: me }, worker = { kind: "agent" as const, id: builder };
    factory.spawn(me, builder, "Builder", "Build what the Orchestrator orders.");
    (h.roles as unknown as { addWorkers(): void }).addWorkers();
    /** What the host derives from the running turn, for something that happens outside of one. */
    const as = <T>(start: "person" | "work", act: () => T): T => {
      const { turnInitiatorOf, turnStartOf } = factory;
      factory.turnInitiatorOf = () => ({ kind: "user", id: owner.id });
      factory.turnStartOf = () => start;
      try { return act(); } finally { Object.assign(factory, { turnInitiatorOf, turnStartOf }); }
    };
    const task = (start: "person" | "work", title: string, text: string) => as(start, () => {
      const { id } = queue.create(boss, { title, text, assignee: builder, source: "agent" }).task;
      queue.update(worker, id, { status: "in_progress" });
      return id;
    });
    const wake = (change: Change) => as("work", () => factory.notify(builder, change));
    const c: Ctx = { h, ledger, factory, order: (title, text) => task("person", title, text), job: (title, text) => task("work", title, text),
      chat(person, answer) {
        ledger.append(chat, { kind: "message.user", author: owner, payload: person });
        ledger.append(chat, { kind: "message.agent", author: boss, payload: answer });
        ledger.append(chat, { kind: "turn.completed", author: boss, payload: { stopReason: "end" } });
      },
      update: (id, change) => void wake(queue.update(worker, id, change)), message: (id, text) => void wake(queue.message(worker, id, { text, to: [me] })) };
    for (const k of cases) {
      if (only && !only.includes(k.id)) continue;
      if (used.read + Math.max(180_000, used.most) * lanes.length > limit) { skipped++; console.log("SKIP " + k.id + ": the token limit is near"); continue; }
      const may = k.more ? 2 : 1;
      if (turns + may > most) { skipped++; console.log("SKIP " + k.id + ": " + turns + " turns ran or are running"); continue; }
      turns += may;
      now = k;
      k.start(c);
      const at = ledger.events(chat).length, began = Date.now();
      let written = !k.writes;
      for (let quiet = 0; quiet < 4; await Bun.sleep(250)) {
        if (Date.now() - began > 150_000) throw new Error(k.id + " takes too long");
        h.roles.tick(h.clock.now = Date.now());
        if (!written && ledger.events(chat).slice(at).some((e) => e.kind === "ext.engine.started")) { written = true; h.roles.ownerMessage(chat, owner, k.writes!); }
        quiet = (h.roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).some((a) => a.running || a.queued) ? 0 : quiet + 1;
      }
      const mine = ledger.events(chat).slice(at), seen = (e: LedgerEvent) => e.kind === "message.agent" && !e.internal;
      let here = 0;
      // Each turn's last report has the sum of that turn.
      for (const [i, e] of mine.entries()) if (e.kind === "ext.engine.usage" && !mine.slice(i + 1, mine.findIndex((x, n) => n > i && x.kind === "turn.completed")).some((x) => x.kind === "ext.engine.usage")) {
        const u = e.payload as { inputTokens: number; cachedInputTokens: number; outputTokens: number };
        here += u.inputTokens; used.read += u.inputTokens; used.cached += u.cachedInputTokens; used.written += u.outputTokens;
      }
      used.most = Math.max(used.most, here);
      const ran = mine.filter((e) => e.kind === "turn.completed" && (e.payload as { usage?: unknown }).usage).length;
      turns += ran - may;
      const shown = mine.filter(seen).map((e) => String(e.payload)), hidden = mine.filter((e) => e.kind === "message.agent" && e.internal).map((e) => String(e.payload));
      const failure = mine.find((e) => e.kind === "turn.completed" && (e.payload as { stopReason: string }).stopReason !== "end");
      const ok = !failure && (k.says ? shown.length === 1 && k.says.test(shown[0]!) : !shown.length);
      if (!ok) failed++;
      console.log([(ok ? "PASS " : "FAIL ") + k.id + ": " + k.what, "  expected: " + (k.says ? "one message in the chat" : "nothing in the chat"),
        ...shown.map((s) => "  in the chat: " + s.replace(/\s+/g, " ")), ...hidden.map((s) => "  hidden: " + s.replace(/\s+/g, " ").slice(0, 300)),
        "  turns: " + ran + ", calls: " + (mine.filter((e) => e.kind === "tool.call").map((e) => (e.payload as { tool: string }).tool).join(", ") || "none") +
        ", " + here + " tokens, " + Math.round((Date.now() - began) / 1000) + " s", ...(failure ? ["  the turn failed: " + JSON.stringify(failure.payload).slice(0, 300)] : [])].join("\n"));
    }
  } finally { h.close(); }
}
const results = await Promise.allSettled(lanes.map(lane));
for (const r of results) if (r.status === "rejected") { failed++; console.log("FAIL a conversation ended early: " + (r.reason instanceof Error ? r.reason.message : String(r.reason))); }
console.log(`all: ${turns} turns, ${used.read} tokens read, ${used.cached} of them from the cache, ${used.written} written`);
const projects = join(homedir(), ".claude", "projects");
if (!dry && existsSync(projects)) for (const d of readdirSync(projects).filter((d) => homes.some((home) => d.includes(home.split("/").at(-1)!)))) rmSync(join(projects, d), { recursive: true, force: true });
rmSync(dir, { recursive: true, force: true });
console.log(failed ? failed + " failed" : skipped ? skipped + " not run" : "All passed");
process.exit(failed || skipped ? 1 : 0);
