// An isolated LM host for testing the iOS app. It runs the real HarnessServer, Roles,
// TeamStore, AgentLoop and AutoEngine. A scripted fake adapter stands in for the model,
// so no provider is contacted. Modeled on packages/cli/test/taskQueue.host.test.ts.
//
//   HOME=$(mktemp -d) bun apps/ios/TestSupport/test-host.ts --port 4610 [--project Atlas] [--no-seed] [--signin-port 4612] [--workers 14]
//
// Everything lives under the throwaway HOME: the project folder, the ledger and
// $HOME/.loxomi (servers/<workspace>.json is where the bridge and the connector look the host up).
// --tickets fills the Queue with one ticket of every kind instead: working, waiting, waiting for the owner, for an
// approval, done and cancelled, with and without a text for the owner. An agent answers a reply on one after about 4 s.
// --teammates adds two people, kabir.singh@corp.example.com and riya@corp.example.com, each with an account of their own
// and work on the Queue, so that every kind of ticket of a project with several people is there. Kabir also has an MCP
// server of their own, "calendar", which runs here. local-relay.ts --teammates signs them in.
// --slept: the Mac slept last night and once more today, while jobs were open.
// It refuses to run with your real home directory. On a throwaway machine (the Docker SSH test
// machine), set LM_TEST_DISPOSABLE_MACHINE=1 to run it in that machine's own home, where LM's
// remote helpers find it.
//
// What the fake orchestrator does with an owner message:
//   contains "approv"/"publish" -> assigns "Publish the docs site" to frontend-lead, whose
//                                approval-gated `confirm` call waits for the owner
//   contains "open source"      -> assigns "Make the repository public" to backend-lead, which asks
//                                the owner and finishes the task only on the owner's own Approve
//   "my calendar"               -> assigns "Read the calendar" to backend-lead. In that one chat a `confirm` call waits for the
//                                owner, and a call to the teammate's own calendar server waits for that teammate
//   "Paint the sign-in button"  -> assigns it to backend-lead, which asks whoever wrote this which colour it should have
//   "approve <ask id>"          -> passes the owner's answer on (resolve_approval)
//   "a switch for dark mode"    -> assigns it to backend-lead, which sends the orchestrator a note after 3 s and finishes
//                                after 6 s. About the note the orchestrator says nothing to the owner. About the end it
//                                tells them in the chat (chat_tell), without a message from them in between
//   "a switch for sounds"       -> the same, but the orchestrator's turn about the end fails, and the owner sees that
//   contains "slow"/"long"      -> keeps running for about 90 s (ends early on Stop), and answers
//                                messages sent while it runs
//   "Show the table", "Show everything" -> TestSupport/messages/table.md or everything.md, the Markdown both apps
//                                must show alike
//   "Hand out the jobs"         -> gives 14 jobs to general workers, each listed by its name with its job under it. The host
//                                has 4 such workers at most unless --workers says otherwise
//   "Link <agent id or name>", "Link #<task>", "Link card #<task>" -> asks the owner to go there, with chat_link's link
//                                or its error
//   "Hire <agent id>", "Retire <agent id>" -> adds an agent of that id, or retires it
//   "Fill the board"            -> the agents' message board gets posts and long threads (TestSupport/test-board.ts), one
//                                of whose authors has left since
//   "Post <title>"              -> a new post on the message board
//   "Bring in the teammates"    -> Riya joins and asks for a job. Kabir Singh joins, gets an answer in their chat and leaves
//   "Say <text>"                -> exactly that text, such as a link whose words name another agent
//   a message with images       -> says how many images it got; their exact bytes are written to $HOME/agent-images
//   anything else               -> a short reply after about a second
// A direct chat with a worker about publishing raises the approval in that conversation.
//
// Sign in with Claude runs LM's own login flow (ClaudeLogins, task 38) against a FAKE Claude
// OAuth endpoint (packages/cli/test/fakeClaudeOAuth.ts); no real Claude page or endpoint is ever
// contacted. The sign-in link the host hands out has Claude's host, so the console bridge passes it
// on, but nothing ever opens it: the app's Debug launch argument -LMSigninBrowser sends it to the
// fake code page below instead (--signin-port, default port + 2), which approves the login as
// owner@example.com and shows the code to paste, as Claude's code page does.
//
// Settings › Accounts starts with stub accounts (task 370), unless --no-seed: a setup token a run reported on, one
// whose token is missing, a Sign in with Claude account and Codex's own login. Their usage comes from the fake
// endpoint and a fake Codex client, read once at startup as if someone opened Accounts on the Mac.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  AgentLoop, ANSWER_LABEL, AttachmentStore, AutoEngine, CapabilityBroker, CHOICE_LABEL, Ledger, LocalWorkspace, TEAMMATE_ANSWER_LABEL, WorkspaceManager,
  type Adapter, type Attempt, type Pool, type Principal, type ToolDef,
} from "../../../packages/core/src/index.ts";
import { HarnessServer } from "../../../packages/server/src/server.ts";
import { Roles } from "../../../packages/cli/src/roles.ts";
import { factoryCommand } from "../../../packages/cli/src/factoryInit.ts";
import { AgentStore, workspaceId } from "../../../packages/cli/src/agentStore.ts";
import { TeamStore, teamSettingsApi, type LoginClient, type Probe } from "../../../packages/cli/src/teamCredentials.ts";
import { Accounts } from "../../../packages/cli/src/accounts.ts";
import { HostAccountsSource } from "../../../packages/cli/src/hostAccounts.ts";
import { Subscriptions } from "../../../packages/cli/src/subscriptions.ts";
import { factoryRoutes, queueRole, taskQueueApi } from "../../../packages/cli/src/taskQueueApi.ts";
import { factoryRoute } from "../../../packages/cli/src/machines/remoteClients.ts";
import { ClaudeLogins } from "../../../packages/cli/src/claudeSignin/login.ts";
import { ClaudeSignins } from "../../../packages/cli/src/claudeSignin/store.ts";
import { FakeClaudeOAuth } from "../../../packages/cli/test/fakeClaudeOAuth.ts";
import { fillBoard } from "./test-board.ts";

const LEAD_TEAM = resolve(import.meta.dir, "../../../packages/core/test/fixtures/lead-team");
const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const HOME = resolve(process.env.HOME ?? "");
const realHomes = ["/Users/", "/home/"].map((d) => resolve(d + userInfo().username));
if (!process.env.HOME || (realHomes.includes(HOME) && process.env.LM_TEST_DISPOSABLE_MACHINE !== "1")) {
  console.error("Set HOME to a throwaway directory, e.g. HOME=$(mktemp -d). This host never runs in your real home.");
  process.exit(2);
}
const port = Number(arg("port", "4610"));
const projectName = arg("project", "Atlas")!;
const seed = !process.argv.includes("--no-seed"), tickets = process.argv.includes("--tickets"), teammates = process.argv.includes("--teammates");

const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const root = join(HOME, ".loxomi");
const cwd = join(HOME, "projects", projectName);
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "README.md"), "# " + projectName + "\n\nA test project for the LM iOS app.\n");

class NoLogin implements LoginClient {
  async start(): Promise<never> { throw new Error("No sign-in on the test host"); }
  async probe(): Promise<never> { throw new Error("No sign-in on the test host"); }
}
/** Sign in with ChatGPT, done at once. */
class AtOnce implements LoginClient {
  async start(dir: string) {
    // Each sign-in is an account of its own. LM connects no account twice, so with one for all only the first teammate got it.
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ email: "own-" + crypto.randomUUID().slice(0, 8) + "@example.com" }), { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) } as never;
  }
  async probe(dir: string) {
    return { ...JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")), type: "chatgpt", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" } as never;
  }
}
const HOUR = 3600_000;
/** Codex's own login with fixed figures. */
class StubCodex extends NoLogin {
  override async probe(): Promise<never> {
    const probe: Probe = { type: "chatgpt", email: "owner@example.com", plan: "pro", used: 0.64, windows: [
      { name: "primary", usedPercent: 36, windowMinutes: 300, resetsAt: Date.now() + 3 * HOUR },
      { name: "secondary", usedPercent: 64, windowMinutes: 10_080, resetsAt: Date.now() + 100 * HOUR }] };
    return probe as never;
  }
}
function memoryKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { name: string }) { return map.get(o.name) ?? null; },
    async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); },
  } as unknown as typeof Bun.secrets;
}
const pool: Pool = {
  async accounts() { return [{ provider: "claude", name: "test-engine", tags: [] }]; },
  limits() { return undefined; },
  record() {},
};

// A restart on the same HOME keeps the Factory it made before.
try {
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root, cwd });
} catch (e) {
  if (!/already exists/.test(String((e as Error).message))) throw e;
}
const ledger = new Ledger(join(root, "test-host-" + projectName + ".db"));
const slept = process.argv.includes("--slept");
if (slept) {
  const store = new AgentStore(root, cwd), ago = (minutes: number) => Date.now() - minutes * 60_000;
  store.saveSetting("pauses", [{ from: ago(22 * 60), to: ago(14 * 60) }, { from: ago(80), to: ago(25) }]);
  store.close();
}
const roles = new Roles(ledger, cwd, root, undefined, { parallelWorkers: Number(arg("workers", "4")), unattended: false, ownerIntake: "chat",
  ...(slept ? { lastSleep: async () => undefined } : {}) });
const scope = roles.teamScope()!;
// Sign in with Claude against the fake OAuth endpoint. Its authorize page carries Claude's host only so
// the bridge's link allowlist passes it on; that page is never loaded (see the header).
const fakeOAuth = new FakeClaudeOAuth({ lifetimeMs: 60 * 60_000 });
const signins = new ClaudeSignins(join(root, "claude-signins"), {
  keys: memoryKeys(), oauth: { ...fakeOAuth.client(), authorizeUrl: "https://claude.ai/oauth/authorize" },
  usage: { userAgent: () => "claude-code/0.0.0", env: {} },
});
const window = (utilization: number, hours: number) => ({ utilization, resets_at: new Date(Date.now() + hours * HOUR).toISOString() });
fakeOAuth.usage.set("studio@example.com", { five_hour: window(23, 2), seven_day: window(81, 60), seven_day_sonnet: window(12, 60), limits: [] });
fakeOAuth.usage.set("owner@example.com", { five_hour: window(0, 5), seven_day: window(9, 150), limits: [] });
const logins = new ClaudeLogins(signins);
// Stub accounts of this Mac. No token exists for either setup token.
const stubs = seed ? new Accounts(join(root, "stub-accounts"), memoryKeys()) : undefined;
const hostAccounts = stubs && new HostAccountsSource(stubs, { accounts: async () => [
  { provider: "claude", name: "ci-runner", tags: [] }, { provider: "claude", name: "old-laptop", tags: [] },
  { provider: "codex", name: "codex-local", local: true, tags: [] },
] }, new StubCodex(), { hasSecret: async (name) => name !== "old-laptop", cwd: join(root, "stub-accounts"), env: {}, claudeLogin: async () => false });
if (stubs) {
  mkdirSync(join(root, "stub-accounts"), { recursive: true });
  new Subscriptions(stubs, false).record("ci-runner",
    { used: 0.4, utilization: 40, exact: true, kind: "seven_day", status: "allowed", resetsAt: Date.now() + 48 * HOUR });
}
const signinPort = Number(arg("signin-port", String(port + 2)));
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
// The fake code page: GET /signin?url=<the host's sign-in link> approves it and shows the code to paste.
Bun.serve({ hostname: "127.0.0.1", port: signinPort, fetch(req) {
  const u = new URL(req.url);
  if (u.pathname !== "/signin") return new Response("Not found", { status: 404 });
  let pasted: string;
  try { pasted = fakeOAuth.approve(u.searchParams.get("url") ?? "", "owner@example.com").pasted; }
  catch { return new Response("<!doctype html><title>Sign-in link refused</title><h1>That sign-in link isn't valid.</h1>", { status: 400, headers: { "content-type": "text/html" } }); }
  return new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>" +
    "<title>Fake Claude sign-in</title><body style='font:17px -apple-system;margin:2em'>" +
    "<h1>Authentication code</h1><p>Fake Claude sign-in for owner@example.com. Paste this code into LM:</p>" +
    "<p id=code style='font:15px ui-monospace,monospace;word-break:break-all;padding:12px;background:#eee;border-radius:8px'>" + escape(pasted) + "</p>",
  { headers: { "content-type": "text/html; charset=utf-8" } });
} });

const team = new TeamStore(scope.dir, scope.factory, owner, {
  keys: memoryKeys(), codex: teammates ? new AtOnce() : new NoLogin(),
  // Kabir's calendar server is on this machine, which the real rule refuses.
  ...(teammates ? { mcp: { allowed: async () => {} } } : {}),
  jobs: (agent, author, text) => roles.memberJob(agent, author, text),
  agents: () => roles.factoryAgents(),
  ...(hostAccounts ? { host: hostAccounts } : {}),
  claudeSignins: { store: signins, logins },
});
/** People who are in the project without an invitation. */
const mates = new Set<string>();
roles.allowMembers((a) => team.isMember(a) || mates.has(a.id), () => team.settings().capacity === "team",
  ...(teammates ? [(a: Principal) => team.enginesFor(a).length > 0, () => team.joinedMembers()] as const : []));
const capacity = team.capacity();
const taskHost = roles.taskHost()!;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});
/** A sample message: Markdown as agents write it. */
const message = (name: string) => readFileSync(join(import.meta.dir, "messages", name + ".md"), "utf8");
/** The owner's newest words in a chat prompt. The host hands a fresh session the history as
 *  ["user","owner","text"] lines; a resumed session gets the text alone. */
function said(prompt: string, most = 140) {
  const last = prompt.trim().split("\n").filter((l) => l.trim()).at(-1)?.trim() ?? "";
  try {
    const row = JSON.parse(last);
    if (Array.isArray(row) && typeof row.at(-1) === "string") return String(row.at(-1)).slice(0, most);
  } catch { /* plain text */ }
  return last.slice(0, most);
}
const debug = (...a: unknown[]) => { if (process.env.LM_TEST_DEBUG) console.error(...a); };

const confirmTool: ToolDef = {
  spec: { name: "confirm", description: "Owner-approved action", inputSchema: { type: "object", properties: { action: { type: "string" } } } },
  grounded: false, capability: () => null,
  run: async (input) => "Done: " + String((input as { action?: string }).action ?? "the action"),
};
/** The answer to this agent's question: the line that the host put on this turn right after its wake. */
function choice(prompt: string) {
  const line = prompt.split("\n").findLast((l) => l.startsWith(CHOICE_LABEL) || l.startsWith(TEAMMATE_ANSWER_LABEL));
  return line && Object.values(JSON.parse(line.slice(line.indexOf("{"))) as Record<string, { answer: string; words: string }>)[0];
}
/** The owner's answer the host put on this turn: the line right after its wake. */
function ownerAnswer(prompt: string) {
  const lines = prompt.split("\n"), line = lines[lines.map((l) => l.includes('{"queueWake":')).lastIndexOf(true) + 1];
  return line?.startsWith(ANSWER_LABEL) ? JSON.parse(line.slice(ANSWER_LABEL.length)).ownerAnswer as { action: string; decision: string; words: string } : undefined;
}
const PUBLIC = { action: "Make the repository public", changes: "Anyone can read the code and its whole history.", canUndo: false };
const denied = (out: string) => /^(denied|error)/i.test(out) || /\bdenied\b/i.test(out);

/** What the orchestrator writes for itself in a turn that no person started. The owner never sees it. */
const REMARK = "Noted for myself.";
/** News from the Queue. The owner hears how a switch ended that they ordered. */
async function news(t: Attempt) {
  const wake = t.prompt.match(/\{"queueWake":\{[^}]*\}\}/g)?.at(-1), { task: id } = wake ? JSON.parse(wake).queueWake as { task?: number } : {};
  if (!id) return;
  const { task } = JSON.parse(await t.call({ id: crypto.randomUUID(), tool: "factory_task", input: { task: id } }));
  const what = /^Add a switch for (.+)$/.exec(task?.title ?? "")?.[1];
  if (!what || task.status !== "done") return;
  if (what === "sounds") throw new Error("The model had a fault.");
  await t.call({ id: crypto.randomUUID(), tool: "chat_tell", input: { text: "The switch for **" + what + "** is in. You find it in Settings › Look." } });
}

/** The orchestrator only coordinates: an action that needs approval goes to a worker as a task. */
async function orchestrator(t: Attempt) {
  const text = said(t.prompt);
  // The host says whether a wake started this turn. A fresh session also gets the history, with earlier wakes in it. A turn
  // with no output is an error.
  if (t.wake) { await news(t); t.text(REMARK); return; }
  debug("orchestrator", JSON.stringify(text));
  const sample = /\bshow (?:the )?(table|everything)\b/i.exec(text)?.[1];
  if (sample) { t.text(message(sample.toLowerCase())); return; }
  const call = (tool: string, input: object) => t.call({ id: crypto.randomUUID(), tool, input });
  if (/^hand out the jobs/i.test(text)) {
    const out = JSON.parse(await call("factory_dispatch", { request: "jobs-" + crypto.randomUUID(), jobs: JOBS.map((title) =>
      ({ title, outcome: title + ".", history: "None.", coordination: "None.", verify: "Say what you checked.", candidates: [] })), _intent: "Hand out the jobs" }));
    t.text("I handed out " + out.assignments.length + " jobs.");
    return;
  }
  if (/^fill the board/i.test(text)) {
    const id = "search-helper-for-the-documentation";
    await call("factory_spawn", { id, name: "Search helper for the documentation", instructions: "Look after the search.", _intent: "Add an agent" });
    fillBoard(taskHost, id);
    await call("factory_retire", { id, reason: "The search is done" });
    t.text("The board is full.");
    return;
  }
  if (/^bring in the teammates/i.test(text)) {
    const [riya, kabir] = ["riya@example.com", "kabir.singh@example.com"].map((id) => ({ kind: "user" as const, id }));
    for (const who of [riya!, kabir!]) { mates.add(who.id); roles.memberJoined(who); }
    const { id } = taskHost.queue.create(riya!, { title: "Show the opening hours", text: "Show the opening hours on the first page.", assignee: null, source: "api" }).task;
    taskHost.queue.stampInitiator(id, { kind: "user", id: riya!.id }, scope.factory);
    const chat = (await http("GET", "/agents")).find((a: { name: string }) => a.name === "orchestrator-kabir-singh").agentId;
    await http("POST", "/session/" + chat + "/message", { text: "Say The export is done. You find it in the shared folder." });
    await sleep(2500, t.signal);
    mates.delete(kabir!.id);
    roles.memberLeft(kabir!);
    t.text("Riya is in. Kabir Singh was here and left.");
    return;
  }
  const [, order, what] = /^(link|hire|retire|say|post) (.+)$/is.exec(said(t.prompt, 4000)) ?? [];
  if (order && what) {
    if (order.toLowerCase() === "say") { t.text(what); return; }
    if (order.toLowerCase() === "post") {
      await call("factory_board_write", { action: "post", title: what, text: "Just now.", topic: "tips", _intent: "Tell the others" });
      t.text("Posted.");
      return;
    }
    if (order.toLowerCase() === "hire") {
      t.text(await call("factory_spawn", { id: what, name: what, instructions: "Look after " + what + ".", _intent: "Add an agent" }));
      return;
    }
    if (order.toLowerCase() === "retire") { t.text(await call("factory_retire", { id: what, reason: "The test asked for it" })); return; }
    const task = /^(card )?#(\d+)$/i.exec(what);
    const link = await call("chat_link", task ? { task: Number(task[2]), ...(task[1] ? { card: true } : {}) } : { agent: what });
    t.text(link.startsWith("[") ? "Please go to " + link + " and answer its question. Everything else is on track." : link);
    return;
  }
  if (t.images?.length) {
    const dir = join(HOME, "agent-images");
    mkdirSync(dir, { recursive: true });
    const got = t.images.map((image) => {
      const bytes = Buffer.from(image.data, "base64"), sha = createHash("sha256").update(bytes).digest("hex");
      const n = String(readdirSync(dir).length + 1).padStart(2, "0");
      writeFileSync(join(dir, n + "-" + sha.slice(0, 12) + "." + image.mediaType.slice("image/".length)), bytes);
      return image.mediaType + " " + sha.slice(0, 12);
    });
    await sleep(600, t.signal);
    t.text("I got " + got.length + (got.length === 1 ? " image: " : " images: ") + got.join(", "));
    return;
  }
  const ask = /^approve ([0-9A-Z]{26})$/.exec(text)?.[1];
  if (ask) {
    const out = await t.call({ id: crypto.randomUUID(), tool: "resolve_approval", input: { approvalId: ask, decision: "approve" } });
    t.text(out.startsWith("answered") ? "Passed your answer on. backend-lead continues with it." : out);
    return;
  }
  const wanted = /a switch for (dark mode|sounds)/i.exec(text)?.[1]!;
  if (wanted) {
    t.text("backend-lead builds the switch for " + wanted + ". I tell you here when it's done.");
    await call("factory_task_create", { title: "Add a switch for " + wanted, text: "Add a switch for " + wanted + " to the settings.",
      assignee: "backend-lead", request: "switch-" + crypto.randomUUID(), _intent: "Hand the switch to backend-lead" });
    return;
  }
  if (/sign-in button/i.test(text)) {
    t.text("I've asked backend-lead to paint the sign-in button. It asks you if it needs a decision.");
    await t.call({ id: crypto.randomUUID(), tool: "factory_task_create", input: {
      title: "Paint the sign-in button", text: "Paint the sign-in button. Ask for the colour first.",
      assignee: "backend-lead", request: "paint-" + crypto.randomUUID(), _intent: "Hand the button to backend-lead" } });
    return;
  }
  if (/my calendar/i.test(text)) {
    t.text("I've asked backend-lead to read your calendar. Reading it is yours to allow, in the chat with backend-lead.");
    await t.call({ id: crypto.randomUUID(), tool: "factory_task_create", input: {
      title: "Read the calendar", text: "Read the calendar and put today on the team page.",
      assignee: "backend-lead", request: "calendar-" + crypto.randomUUID(), _intent: "Hand the calendar to backend-lead" } });
    return;
  }
  if (/open source/i.test(text)) {
    t.text("I've asked backend-lead to make the repository public. Only the owner can allow that step, so it asks the owner first.");
    await t.call({ id: crypto.randomUUID(), tool: "factory_task_create", input: {
      title: "Make the repository public", text: "Prepare the repository and make it public. Ask the owner before that step.",
      assignee: "backend-lead", request: "public-" + crypto.randomUUID(), _intent: "Hand the release to backend-lead" } });
    return;
  }
  if (/approv|publish/i.test(text)) {
    t.text("I've asked frontend-lead to publish the docs site to staging. It needs your approval before it goes ahead.");
    await t.call({ id: crypto.randomUUID(), tool: "factory_task_create", input: {
      title: "Publish the docs site", text: "Publish the docs site to staging. Ask the owner for approval first.",
      // A fresh key each time: a restarted host must not replay an earlier run's task.
      assignee: "frontend-lead", request: "docs-" + crypto.randomUUID(), _intent: "Hand the publish to frontend-lead" } });
    return;
  }
  if (/\b(slow|long)\b/i.test(text)) {
    t.text("Checking every open task with its agent now. This takes a minute or so.");
    // Like a real engine between steps: take what the owner sends while this runs.
    for (let waited = 0; waited < 90_000 && !t.signal.aborted; waited += 500) {
      const steer = t.previewSteering?.();
      if (steer?.text) {
        steer.accept();
        t.text("Noted: “" + said(steer.text) + "”. I'll fold that in.");
      }
      await sleep(500, t.signal);
    }
    if (!t.signal.aborted) t.text("All four tasks are where the board says they are.");
    return;
  }
  await sleep(1200, t.signal);
  if (t.signal.aborted) return;
  t.text("Got it: “" + text + "”. One task is in progress, one is blocked on the pricing copy, and nothing needs your approval right now.");
}

const JOBS = ["Fix the login page", "Write the release notes", "Keep every invoice line in exports with two currencies", "Translate the help pages", "Check the backups",
  "Update the price list", "Test sign-in on Safari", "Clean up old images", "Move the blog", "Add dark mode", "Draft the newsletter",
  "Review the contracts", "Fix the export button", "Plan the launch event"];

/** The owner wrote on a ticket: any agent answers there. */
async function answerReply(t: Attempt, lead: boolean) {
  const wake = /\{"queueWake":\{[^}]*\}\}/g, last = t.prompt.match(wake)?.at(-1);
  const w = last && JSON.parse(last).queueWake as { task: number; reason: string };
  // A host that stopped while the agent had the reply wakes it again to go on.
  if (!w || !/owner_reply|restart/.test(w.reason)) return false;
  await sleep(4000, t.signal);
  const { task, activity } = JSON.parse(await t.call({ id: crypto.randomUUID(), tool: "factory_task", input: { task: w.task } }));
  const words = activity.findLast((a: { kind: string }) => a.kind === "message")?.text;
  if (!words) return false;
  await t.call({ id: crypto.randomUUID(), tool: "factory_task_update", input: { task: w.task, _intent: "Answer the owner",
    ...(task.needsOwner && lead ? { needsOwner: false } : {}), ownerText: "Thank you, I have it: “" + String(words).slice(0, 120) + "” I go on with that now." } });
  return true;
}
const touched = new Set<number>();
/** A worker on an assigned task: publishing waits on the owner's approval; anything else just starts. */
async function worker(name: string, t: Attempt) {
  const call = async (tool: string, input: object) => t.call({ id: crypto.randomUUID(), tool, input });
  const task = Number(/"task":(\d+)/.exec(t.prompt)?.[1] ?? NaN);
  debug(name, task, JSON.stringify(t.prompt.slice(-200)));
  const answer = ownerAnswer(t.prompt);
  if (answer) {
    const yes = answer.decision === "approved" && answer.action === PUBLIC.action;
    await call("factory_task_update", { task, status: yes ? "done" : "blocked", _intent: "Act on the owner's answer",
      ...(yes ? { result: "The repository is public. You approved it: “" + answer.words + "”." } : { note: "The owner said: " + answer.words }) });
    return;
  }
  const chosen = choice(t.prompt);
  if (chosen) {
    await call("factory_task_update", { task, status: "done", result: "The sign-in button is painted. You said: “" + chosen.words + "”.", _intent: "Act on the answer" });
    return;
  }
  if (!Number.isFinite(task) || touched.has(task)) return;
  touched.add(task);
  const detail = JSON.parse(await call("factory_task", { task }));
  if (detail.task?.status === "blocked") return;
  const request = String(detail.request?.text ?? "") + " " + said(t.prompt);
  const chat = (detail.task?.tags ?? []).includes("conversation");
  if (/^add a switch for/i.test(request)) {
    await call("factory_task_update", { task, status: "in_progress", _intent: "Record progress" });
    await sleep(3000, t.signal);
    await call("factory_task_message", { task, text: "Half of it is done. No decision is needed.", to: ["orchestrator"], request: "half-" + task, _intent: "Tell the orchestrator" });
    await sleep(3000, t.signal);
    await call("factory_task_update", { task, status: "done", result: "The switch is in Settings, Look.", _intent: "Report the result" });
    return;
  }
  if (/ask for the colour/i.test(request)) {
    await call("factory_task_update", { task, status: "in_progress", note: "The new button is ready. Only its colour is open.", _intent: "Record progress" });
    await call("factory_ask_owner", { task, question: "Which colour should the sign-in button have?", answers: ["Blue", "Green"], request: "colour-" + task, _intent: "Ask for the colour" });
    return;
  }
  if (/read the calendar/i.test(request)) {
    await call("factory_task_update", { task, status: "in_progress", note: "Reading the calendar.", _intent: "Record progress" });
    const [page, today] = await Promise.all([
      call("confirm", { action: "Change the team page", _intent: "Change the team page" }),
      call("mcp__calendar__today", { _intent: "Read today's calendar" }).then(async (out) => {
        await call("factory_task_update", { task, note: "Read the calendar.", ownerText: "On your calendar today: " + out + ".", _intent: "Record progress" });
        return out;
      }),
    ]);
    const done = denied(page) ? "The team page stays as it was." : "The team page shows it now.";
    await call("factory_task_update", { task, status: "done", result: "Today: " + today + ". " + done, _intent: "Report the result" });
    return;
  }
  if (/make it public/i.test(request)) {
    await call("factory_task_update", { task, status: "in_progress", note: "The repository is ready: no secrets, and the license is in.", _intent: "Record progress" });
    await call("factory_ask_owner", { task, ...PUBLIC, request: "public-" + task, _intent: "Ask the owner" });
    return;
  }
  if (/approv|publish/i.test(request)) {
    if (!chat) await call("factory_task_update", { task, status: "in_progress", note: "Built the docs site. Waiting for approval to publish.", _intent: "Record progress" });
    const out = await call("confirm", { action: "Publish the docs site to staging", _intent: "Publish the **docs site** to `staging`" });
    const done = denied(out) ? "Publishing was denied, so nothing changed on staging." : "Published. The docs site is live on staging.";
    if (chat) t.text(done);
    else await call("factory_task_update", { task, status: "done", result: done, _intent: "Report the result" });
    return;
  }
  if (chat) { t.text("On it. I'll report back on the task when it's done."); return; }
  await call("factory_task_update", { task, status: "in_progress", note: "Reproduced it in Safari. Fixing the cookie path now.", _intent: "Record progress" });
}

const attachments = new AttachmentStore(join(root, "attachments"));
const server = new HarnessServer({
  attachments, ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, port,
  identity: team.verifier(), grants: team.grants(), ...team.hooks(),
  factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, queueRole(taskHost, team))),
  // Remote clients' POST /factory (machines and routing to any project), as main.ts wires it.
  factory: (req) => factoryRoute(workspaceId(cwd))(req),
  makeLoop(sessionId, l, broker, awaitApproval) {
    // A plain session of the owner has no role. It answers as the orchestrator does.
    const role = roles.forSession(sessionId), name = role?.name ?? "orchestrator";
    const adapter: Adapter = { async run(t) {
      if (t.wake) t.inputChannel?.("synthetic");
      if (tickets && await answerReply(t, name === "orchestrator")) t.text("Answered on the ticket.");
      else if (name.startsWith("orchestrator")) await orchestrator(t);
      else await worker(name, t);
      // A native session id, as a real engine returns, so later turns resume it.
      return { outcome: t.signal.aborted ? "aborted" : "end", session: "test-" + name };
    } };
    const engine = new AutoEngine({
      owner: owner.id, cwd, scope: name, ...(role ? { accepts: role.accepts } : {}), members: capacity.members,
      route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(pool),
    });
    return new AgentLoop({
      ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role?.name ?? "main" },
      tools: [...(role?.tools ?? []), confirmTool], ...(role ? { roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts } : {}),
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      owner, onApprovalNeeded: awaitApproval, policy: { confirm: { "*": "ask" as const } },
      initiatorTools: (who, signal) => team.mcps.tools(who, signal, broker),
      ...(role?.approvals ? { approvals: role.approvals } : {}),
    });
  },
});
const { url } = server.start();
ledger.subscribe((evt) => server.broadcast(evt));
if (teammates) roles.knowPeople(() => team.people((who) => server.isHere(who)), () => team.everyone());
roles.bind(server, port, false);
team.onMemberJoined((p) => roles.memberJoined(p));

const token = server.ownerToken;
const base = "/factories/" + scope.factory;
async function http(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  if (!res.ok) throw new Error(method + " " + path + " -> " + res.status + " " + text);
  return text ? JSON.parse(text) : null;
}
if (seed && tickets) {
  const q = taskHost.queue, by = (id: string): Principal => ({ kind: "agent", id });
  const lead = by("orchestrator"), back = by("backend-lead"), front = by("frontend-lead"), system: Principal = { kind: "system", id: "loxomi" };
  const add = (title: string, assignee: string | null, about?: string, extra: object = {}) => {
    const { id } = q.create(lead, {
      title, text: "Outcome\n" + title + ".\nHistory\nFound in the review of 83cbd76. See packages/core/src/factory/queue.ts.\nVerification\nRun the suites on the final commit.",
      assignee, source: "agent", ownerText: about, ...extra }).task;
    // Work for the owner. Without this the host holds a task as soon as it has to wake its agent.
    q.stampInitiator(id, { kind: "user", id: owner.id }, scope.factory);
    return id;
  };
  const quiet = "The worker went idle without a result or blocker. Check the last activity and any unanswered question before resuming. Do not repeat work blindly.";
  // Tasks from before there was a text for the owner, as they stood on 2026-12-23.
  const copies = add("Teammates' jobs stay in their own project copy", "backend-lead", undefined, { urgency: "high" });
  q.update(back, copies, { status: "in_progress", note: "Rebased on 8a17e39. The restart run is next." });
  const asks = add("Jobs can ask the owner; one yes is enough", "frontend-lead");
  q.update(front, asks, { status: "in_progress", note: "Review findings are in." });
  const npm = add("LM installs from npm with one command", "ci-management");
  q.update(by("ci-management"), npm, { status: "blocked", waitingFor: [asks],
    note: "WAITING FOR part A of task 504 (the owner's key for the local web app). No decision is needed." });
  q.update(by("ci-management"), npm, { waitingFor: [copies], note: "Still waiting. Part A of 504 (f629aed) is on main." });
  const approval = add("A job that waits for approval says so", "frontend-lead");
  q.update(system, approval, { status: "blocked", note: quiet });
  q.update(lead, approval, { waitingFor: [asks] });
  const release = add("Prepare the page and relay release for teammates", "backend-lead");
  q.update(back, release, { status: "blocked", waitingFor: [asks, copies], note: "READY TO RELEASE, NOTHING RELEASED. It needs task 469's verdict." });
  const old = add("Reviews of pull requests are posted by themselves", "backend-lead");
  q.update(back, old, { status: "blocked", note: "Fix accepted from task 431." });
  q.update(lead, old, { needsOwner: true, note: "Decisions, 11:20 AM PT Dec 23: 1. Poll every minute. 2. Post as the app. 3. No approvals. 4. One review per commit." });
  const paused = add("Clean up old branches", "ci-management");
  q.update(lead, paused, { status: "paused", note: "Paused, not stuck." });
  add("Names for agents", null);
  // Tasks with a text for the owner.
  const start = add("LM opens faster", "backend-lead", "LM opens in one second instead of five, also with many projects.");
  q.update(back, start, { status: "in_progress", ownerText: "The slow part is found: LM read every project's history at the start. Now it reads only the one you look at." });
  const page = add("Show prices on the website", "frontend-lead", "The website shows what each plan costs.");
  q.update(front, page, { status: "blocked", waitingFor: [start], ownerText: "The finished page goes up together with the faster start. That way you announce both at once." });
  const alarm = add("Somebody hears about outages", "backend-lead", "When the website goes down, a person gets an email within a minute.", { urgency: "high" });
  q.update(back, alarm, { status: "blocked", note: "Subscription is pending confirmation." });
  q.update(lead, alarm, { needsOwner: true, note: "Needs you: confirm the subscription.",
    ownerText: "Open the email “AWS Notification - Subscription Confirmation” in your inbox and click Confirm. Only the person who owns the address can do it, and until then nobody hears about an outage." });
  const open = add("Make the repository public", "backend-lead", "Everyone can read and use the code.");
  q.update(back, open, { status: "in_progress", note: "No secrets, and the license is in." });
  q.ask(back, open, { ...PUBLIC });
  q.update(back, open, { ownerText: "The code is clean and has a license. Making it public can't be taken back, so it is your call." });
  const name = add("The app has a name in the store", "frontend-lead", "People find the app in the App Store.");
  q.update(front, name, { status: "in_progress" });
  q.ask(front, name, { question: "Which name should the app have in the store?", answers: ["LM", "LM for iPhone"] });
  const done = add("Settings survive an update", "frontend-lead", "Your settings stay as they are when LM updates.");
  q.update(front, done, { status: "done", result: "Merged as 4d5ff85. 214 unit tests pass.\nImport of a 2.3 file: every setting kept.",
    ownerText: "Your settings now stay when LM updates. Nothing changes for you, and old settings were taken over." });
  const cancelled = add("A second design for the start page", "frontend-lead");
  q.update(owner, cancelled, { status: "cancelled" }, { owner: true });
  // The owner's own request that the host had to stop. Nobody else goes on with it.
  const mine = q.create(owner, { title: "Tidy up the photo folder", text: "Sort the photos by year.", assignee: "ci-management", source: "api" }).task.id;
  q.update(system, mine, { status: "blocked", note: "The subscription has reached its limit. Retry this when it has room again." });
}
if (seed && !tickets) {
  // One Sign in with Claude account, then the Mac's own open of Accounts, which reads Codex's figures.
  const signin = await logins.start({ label: "Studio Max" });
  await logins.code(signin.id, fakeOAuth.approve(signin.url!, "studio@example.com").pasted);
  await http("GET", base + "/team?open=1");
  const create = async (title: string, request: string, extra: Record<string, unknown> = {}) =>
    (await http("POST", base + "/tasks", { title, request, requestKey: "seed-" + title, ...extra })).task;
  const patch = async (task: { id: number }, change: Record<string, unknown>) => {
    const now = (await http("GET", base + "/tasks/" + task.id)).task;
    return (await http("PATCH", base + "/tasks/" + task.id, { revision: now.revision, ...change })).task;
  };
  await create("Write the release notes", "Draft release notes for 2.4 from the merged changes.");
  await create("Fix the login redirect", "After sign-in, Safari users land on a blank page. Send them back to where they started.",
    { assignee: "backend-lead", urgency: "high" });
  // A sub-task that waits for the owner: the Queue shows it in Needs you although its parent is open.
  const launch = await create("Launch the new pricing", "Get the new tiers live.");
  const pricing = await create("Update the pricing page copy", "Rewrite the pricing page with the new tiers.", { parent: launch.id });
  await patch(pricing, { status: "blocked", assignee: "frontend-lead", needsOwner: true,
    note: "Needs you: open the frontend-lead chat and type the final prices. The rest of the page is ready." });
  const settings = await create("Migrate the settings store", "Move user settings from the JSON file to SQLite.");
  await patch(settings, { status: "done", result: "Settings now live in **SQLite**.\nExisting files are imported on first launch.\n\n" +
    "| Check | Result |\n|---|---|\n| Unit tests | 214 passed |\n| Import of a `2.3` file | every setting kept |" });
}
if (teammates) {
  const as = async (token: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(method + " " + path + " -> " + res.status + " " + await res.text());
    return res.json() as Promise<any>;
  };
  await http("PATCH", base + "/settings", { capacity: "team" });
  const calendar = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method !== "POST") return new Response("", { status: 405 });
    const m = await req.json() as { id?: number; method: string };
    if (m.id === undefined) return new Response("", { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { serverInfo: { name: "calendar" } }
      : m.method === "tools/list" ? { tools: [{ name: "today" }] } : { content: [{ type: "text", text: "Photo shoot at 2 PM" }] } });
  } });
  const [kabir, riya] = await Promise.all(["kabir.singh@corp.example.com", "riya@corp.example.com"].map(async (id) => {
    const { enrollmentToken } = await http("PUT", base + "/members/" + encodeURIComponent(id), { role: "user", reissue: true });
    const { token } = await as(null, "POST", "/auth", { identityToken: enrollmentToken });
    // Without an account of their own, a teammate's messages would be posted and never answered.
    const { login } = await as(token, "POST", base + "/subscriptions/logins", { provider: "codex", label: "own" });
    for (let i = 0; (await as(token, "GET", base + "/subscriptions/logins/" + login.id)).login.status !== "completed"; i++) {
      if (i > 200) throw new Error(id + " has no account of their own: " + JSON.stringify(await as(token, "GET", base + "/subscriptions/logins/" + login.id)));
      await Bun.sleep(50);
    }
    if (id.startsWith("kabir")) await as(token, "POST", base + "/mcp", { name: "calendar", url: "http://127.0.0.1:" + calendar.port + "/" });
    return { kind: "user" as const, id };
  }));
  const q = taskHost.queue, agent = (id: string): Principal => ({ kind: "agent", id });
  const add = (by: Principal, title: string, assignee: string | null, extra: object = {}) => {
    const { id } = q.create(by, { title, text: title + ".", assignee, source: "api", deliver: false, ...extra }).task;
    q.stampInitiator(id, { kind: "user", id: by.id }, scope.factory);
    return id;
  };
  // Riya's job asks her. The owner's job has a part that Kabir asked for. Everyone may write on one of Kabir's.
  const hours = add(riya!, "Show the opening hours", "frontend-lead");
  q.update(agent("frontend-lead"), hours, { status: "in_progress" });
  q.ask(agent("frontend-lead"), hours, { question: "Where should the opening hours stand?", answers: ["At the top", "At the bottom"], askedOf: riya!.id });
  const shop = add(owner, "Open the shop", "frontend-lead");
  q.update(agent("frontend-lead"), shop, { status: "in_progress" });
  const photos = add(kabir!, "Take new photos for the shop", "ci-management", { parent: shop });
  q.update(agent("ci-management"), photos, { status: "in_progress" });
  q.update(owner, photos, { visibility: "team" }, { owner: true });
}

const info = { base: url, token, workspace: workspaceId(cwd), factory: scope.factory, project: projectName, cwd,
  signinPage: "http://127.0.0.1:" + signinPort + "/signin" };
writeFileSync(join(HOME, "lm-test-host-" + projectName + ".json"), JSON.stringify(info, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ ...info, token: token.slice(0, 6) + "…" }));
console.log("Test host ready. Details with the owner token: " + join(HOME, "lm-test-host-" + projectName + ".json"));

const shutdown = () => { roles.stop?.(); server.stop(); team.close(); ledger.close(); fakeOAuth.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
