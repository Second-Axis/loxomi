// Dreams on an account whose usage LM can't see (tasks 1037 and 1202), with the real Claude Code or the real Codex. The host, the
// account store and the router are LM's own, in this process. Only the model behind the CLI is a stand-in
// (fixtures/fakeProviders.ts). It says about limits what the test wants, and the CLI passes it on in its own way.
//
//   bun packages/cli/test/dream-real-run.ts claude|codex      LM_SHOW=1 prints what the CLI reported about limits
//
// A throwaway HOME, no account, no login, no Keychain, and nothing leaves this Mac. It takes about half a minute.
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryRuntime, Ledger } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { describeDreaming } from "../src/agentCommand";
import { DAY, DREAM_TOOLS, MOST, UNSEEN_MAX } from "../src/dreaming";
import { memoryKeys } from "./fakeClaudeOAuth";
import { FakeProviders, fakeChatgptLogin } from "./fixtures/fakeProviders";
import { ownWorkHost, owner } from "./ownWorkHost";
import { SEALED } from "./sealed";
import { clock } from "./shiftedClock";

const engine = process.argv[2] as "claude" | "codex";
if (engine !== "claude" && engine !== "codex") throw new Error("Say claude or codex");
if (!process.env.LM_DREAM_RUN) {
  // Again in a HOME of its own, where macOS refuses the network and the Keychain to everything it starts.
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-dream-real-"))), cli = realpathSync(Bun.which(engine)!);
  const profile = SEALED + `(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/security") (literal "/usr/bin/osascript"))
`;
  const run = Bun.spawn(["/usr/bin/sandbox-exec", "-p", profile, process.execPath, import.meta.path, engine], { stdout: "inherit", stderr: "inherit", stdin: "ignore",
    env: { HOME: home, TMPDIR: home, USER: "owner", PATH: process.env.PATH!, LM_DREAM_RUN: cli, ...(process.env.LM_SHOW ? { LM_SHOW: "1" } : {}) } });
  const code = await run.exited;
  rmSync(home, { recursive: true, force: true });
  process.exit(code);
}

let failed = 0;
const check = (what: string, ok: boolean, more = "") => { console.log((ok ? "PASS " : "FAIL ") + what + (ok || !more ? "" : ": " + more)); if (!ok) failed++; };
const H = 3600_000, claude = engine === "claude", providers = await new FakeProviders().start();
const accounts = new Accounts(join(process.env.HOME!, "accounts"), memoryKeys());
accounts.ignore("codex-local");
for (const name of ["one", "two"]) await accounts.add({ provider: engine, name, tags: [] }, claude ? "sk-ant-oat01-" + "dummy".repeat(10) // gitleaks:allow (fake)
  : async (home) => { writeFileSync(join(home, "auth.json"), JSON.stringify(fakeChatgptLogin("owner@private.example")), { mode: 0o600 }); });

/** What the provider says about the plan with each answer. */
let says: "allowed" | "allowed_warning" | "rejected" = "allowed", percent = 5, reset = Math.floor((Date.now() + 5 * H) / 1000);
const inner = providers as unknown as { answer(q: IncomingMessage, r: ServerResponse): Promise<void> }, usual = inner.answer.bind(providers);
inner.answer = async (q, r) => {
  const path = q.url ?? "/";
  const json = (status: number, body: unknown, headers = {}) => { q.resume(); r.writeHead(status, { "content-type": "application/json", ...headers }); r.end(JSON.stringify(body)); };
  if (path.startsWith("/api/claude_code/policy_limits")) return json(404, {});
  if (claude && q.method === "POST" && /^\/v1\/messages(\?|$)/.test(path)) {
    const u = "anthropic-ratelimit-unified-", share = { allowed: "0.12", allowed_warning: "0.92", rejected: "1" }[says];
    const limits = { [u + "status"]: says, [u + "reset"]: String(reset), [u + "representative-claim"]: "five_hour", [u + "5h-status"]: says, [u + "5h-utilization"]: share, [u + "5h-reset"]: String(reset),
      ...(says === "allowed_warning" ? { [u + "5h-surpassed-threshold"]: "0.9" } : {}) };
    if (says === "rejected") return json(429, { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." } }, limits);
    const write = r.writeHead.bind(r) as (status: number, headers: object) => ServerResponse;
    r.writeHead = ((status: number, headers: object) => write(status, { ...headers, ...limits })) as typeof r.writeHead;
  }
  if (!claude && /\/wham\/usage/.test(path)) {
    const window = { used_percent: percent, limit_window_seconds: 18_000, reset_after_seconds: reset - Math.floor(Date.now() / 1000), reset_at: reset };
    return json(200, { plan_type: "pro", rate_limit: { allowed: percent < 100, limit_reached: percent >= 100, primary_window: window, secondary_window: null } });
  }
  // Codex reads the plan from each answer too.
  if (!claude && q.method === "POST" && /\/responses(\?|$)/.test(path)) {
    const write = r.writeHead.bind(r) as (status: number, headers: object) => ServerResponse, x = "x-codex-primary-";
    r.writeHead = ((status: number, headers: object) => write(status, { ...headers, [x + "used-percent"]: String(percent), [x + "window-minutes"]: "300", [x + "reset-at"]: String(reset) })) as typeof r.writeHead;
  }
  return usual(q, r);
};

const h = await ownWorkHost(engine, async () => { throw new Error("no fake CLI here"); }, { clock, accounts, cli: providers.wrap(engine, process.env.LM_DREAM_RUN), model: claude ? "opus" : "sol-6.2" });
const inside = h.roles as unknown as { factory: FactoryRuntime; ledger: Ledger; running: Set<string>; profiles: Map<string, { paused?: boolean }>; dreamLog: { open: Database } }, me = "orchestrator", queue = inside.factory.queue;
// Only one agent dreams here, so every turn is accounted for.
for (const [name, profile] of inside.profiles) if (name !== me) profile.paused = true;
const events = (kind: string) => inside.ledger.events(h.session(me)).filter((e) => e.kind === kind);
const settle = async () => { for (const end = Date.now() + 60_000; inside.running.size; await Bun.sleep(20)) if (Date.now() > end) throw new Error("the turn hangs"); };
/** The requests to the model that belong to a dream. */
const dreams = () => providers.seen.filter((s) => s.method === "POST" && s.body.includes("Nobody ordered this turn, and it approves nothing.")).length;
let n = 0;
/** A job is done, and it is long ago for the host's clock, which runs a day ahead. So the agent may dream, once. */
async function days() {
  inside.dreamLog.open.exec("DELETE FROM dreams");
  const before = events("turn.completed").length, { id } = queue.create(owner, { title: "Job " + ++n, text: "Do it.", assignee: me, source: "api" }).task;
  queue.update({ kind: "agent", id: me }, id, { status: "done", result: "Done." });
  for (let i = 0; i < 3; i++) { h.roles.tick(h.clock.now += 15 * 60_000); await Bun.sleep(300); await settle(); }
  return events("turn.completed").slice(before).map((e) => (e.payload as { stopReason: string }).stopReason);
}
/** Real work: the owner writes, and the model answers. */
const work = async () => {
  const before = events("turn.completed").length;
  h.roles.ownerMessage(h.session(me), owner, "How is it going?");
  for (const end = Date.now() + 60_000; events("turn.completed").length === before; await Bun.sleep(20)) if (Date.now() > end) throw new Error("no answer");
  await settle();
};
const line = () => describeDreaming(h.roles.dreams());
try {
  h.roles.dreams(true);
  h.clock.now += DAY;
  reset = Math.floor((h.clock.now + 5 * H) / 1000);
  providers.callTool = "factory_board";
  const first = await days(), offered = (providers.offered().at(-1) ?? []).filter((t) => /factory|bash|edit|write|monitor/i.test(t)).map((t) => t.replace(/^.*(factory_)/, "$1"));
  providers.callTool = "";
  check("with nothing known about the account an agent dreams through the real " + engine, first.length === 1 && first[0] === "end" && dreams() > 0, JSON.stringify(first));
  check("it reads the board there", events("tool.result").length > 0);
  if (claude) check("and has only the board, the Queue and wake-ups", offered.length > 0 && offered.every((t) => DREAM_TOOLS.works.has(t.replace(/^.*__/, ""))), offered.join(" "));
  const quota = () => events("ext.engine.quota").map((e) => e.payload as { account: string; used: number; exact?: boolean; status?: string });
  if (process.env.LM_SHOW) console.log("·", JSON.stringify(quota()));
  if (claude) {
    check("Claude Code says that a turn may go on, and keeps the 12% to itself that the provider told it", quota().length > 0 && quota().every((q) => q.status === "allowed" && q.exact === false), JSON.stringify(quota()));
    check("so the lower maximum holds, and the command says so", h.roles.dreams().most === UNSEEN_MAX && line().includes("LM can't see how much of the account is used, so agents stop at 6 turns in 24 hours"), line());
    says = "allowed_warning";
    await work();
    check("a warning in real work reaches LM, with a figure", quota().at(-1)?.status === "allowed_warning" && quota().at(-1)?.used === 92, JSON.stringify(quota().at(-1)));
    const before = dreams(), quiet = async () => !(await days()).length && dreams() === before && /Nobody dreams now, since .*for real work.* it is 92% used and is close to a limit\./.test(line());
    check("and nobody dreams", await quiet(), line());
    says = "allowed";
    await work();
    check("nor after a turn without a warning in the same window", await quiet(), line());
    reset += 5 * 3600;
    await work();
    const turns = await days();
    check("in the next window they do again", turns.length === 1 && turns[0] === "end" && dreams() > before && line().includes("LM can't see"), JSON.stringify(turns) + line());
  } else {
    check("Codex reports a figure with the first turn, so from then on the usual maximum holds", quota().at(-1)?.used === 5 && (await days()).length === 1 && h.roles.dreams().most === MOST && !line().includes("LM can't see"), JSON.stringify(quota().at(-1)) + line());
    percent = 60;
    await work();
    const ran = () => events("ext.engine.started").map((e) => (e.payload as { account: string }).account), real = ran().at(-1);
    check("at 60% early in its five hours an account is left to real work, and the next dream runs on the other one", (await days()).length === 1 && ran().at(-1) !== real, JSON.stringify(ran()));
    const before = dreams();
    check("with both at 60% nobody dreams, and the command says until when", !(await days()).length && dreams() === before && /Nobody dreams now, since .* it is 60% used, after \d+% of its 5 hours\. That ends around /.test(line()), line());
    percent = 5;
    await work();
  }
  // The account refuses in the middle of a dream.
  if (claude) says = "rejected"; else percent = 100;
  const started = events("ext.engine.started").length, turns = await days(), ran = events("ext.engine.started").slice(started).map((e) => (e.payload as { account: string }).account);
  if (process.env.LM_SHOW) console.log("·", JSON.stringify(quota().slice(-2)), JSON.stringify(ran), JSON.stringify(turns));
  check("a dream that is refused ends there and doesn't move on to the other account", new Set(ran).size === 1 && turns.length > 0 && turns.every((t) => t === "aborted"), JSON.stringify([ran, turns]));
  if (claude) check("and nobody dreams on the other one either", ran.length === 1 && line().includes("one of your Claude accounts has reached a limit"), line());
} finally {
  if (process.env.LM_SHOW && failed) for (const e of inside.ledger.events(h.session(me))) console.log("·", e.kind, JSON.stringify(e.payload).slice(0, 240));
  h.close();
  providers.stop();
}
console.log(failed ? failed + " failed" : "all passed");
process.exit(failed ? 1 : 0);
