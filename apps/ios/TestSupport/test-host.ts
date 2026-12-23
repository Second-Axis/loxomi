// An isolated LM host for testing the iOS app. It runs the real HarnessServer, Roles,
// TeamStore, AgentLoop and AutoEngine. A scripted fake adapter stands in for the model,
// so no provider is contacted. Modeled on packages/cli/test/taskQueue.host.test.ts.
//
//   HOME=$(mktemp -d) bun apps/ios/TestSupport/test-host.ts --port 4610 [--project Atlas] [--no-seed] [--signin-port 4612]
//
// Everything lives under the throwaway HOME: the project folder, the ledger and
// $HOME/.loxomi (servers/<workspace>.json is where the bridge and the connector look the host up).
// It refuses to run with your real home directory. On a throwaway machine (the Docker SSH test
// machine), set LM_TEST_DISPOSABLE_MACHINE=1 to run it in that machine's own home, where LM's
// remote helpers find it.
//
// What the fake orchestrator does with an owner message:
//   contains "approv"/"publish" -> assigns "Publish the docs site" to frontend-lead, whose
//                                approval-gated `confirm` call waits for the owner
//   contains "slow"/"long"      -> keeps running for about 90 s (ends early on Stop), and answers
//                                messages sent while it runs
//   anything else               -> a short reply after about a second
// A direct chat with a worker about publishing raises the approval in that conversation.
//
// Sign in with Claude runs LM's own login flow (ClaudeLogins, task 38) against a FAKE Claude
// OAuth endpoint (packages/cli/test/fakeClaudeOAuth.ts); no real Claude page or endpoint is ever
// contacted. The sign-in link the host hands out has Claude's host, so the console bridge passes it
// on, but nothing ever opens it: the app's Debug launch argument -LMSigninBrowser sends it to the
// fake code page below instead (--signin-port, default port + 2), which approves the login as
// owner@example.com and shows the code to paste, as Claude's code page does.
import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Attempt, type Pool, type Principal, type ToolDef,
} from "../../../packages/core/src/index.ts";
import { HarnessServer } from "../../../packages/server/src/server.ts";
import { Roles } from "../../../packages/cli/src/roles.ts";
import { factoryCommand } from "../../../packages/cli/src/factoryInit.ts";
import { workspaceId } from "../../../packages/cli/src/agentStore.ts";
import { TeamStore, teamSettingsApi, type LoginClient } from "../../../packages/cli/src/teamCredentials.ts";
import { factoryRoutes, queueRole, taskQueueApi } from "../../../packages/cli/src/taskQueueApi.ts";
import { factoryRoute } from "../../../packages/cli/src/machines/remoteClients.ts";
import { ClaudeLogins } from "../../../packages/cli/src/claudeSignin/login.ts";
import { ClaudeSignins } from "../../../packages/cli/src/claudeSignin/store.ts";
import { FakeClaudeOAuth } from "../../../packages/cli/test/fakeClaudeOAuth.ts";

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
const seed = !process.argv.includes("--no-seed");

const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const root = join(HOME, ".loxomi");
const cwd = join(HOME, "projects", projectName);
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "README.md"), "# " + projectName + "\n\nA test project for the LM iOS app.\n");

class NoLogin implements LoginClient {
  async start(): Promise<never> { throw new Error("No sign-in on the test host"); }
  async probe(): Promise<never> { throw new Error("No sign-in on the test host"); }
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
const roles = new Roles(ledger, cwd, root, undefined, { parallelWorkers: 4, unattended: false, ownerIntake: "chat" });
const scope = roles.teamScope()!;
// Sign in with Claude against the fake OAuth endpoint. Its authorize page carries Claude's host only so
// the bridge's link allowlist passes it on; that page is never loaded (see the header).
const fakeOAuth = new FakeClaudeOAuth({ lifetimeMs: 60 * 60_000 });
const signins = new ClaudeSignins(join(root, "claude-signins"), {
  keys: memoryKeys(), oauth: { ...fakeOAuth.client(), authorizeUrl: "https://claude.ai/oauth/authorize" },
});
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
  keys: memoryKeys(), codex: new NoLogin(),
  jobs: (agent, author, text) => roles.memberJob(agent, author, text),
  agents: () => roles.factoryAgents(),
  claudeSignins: { store: signins, logins: new ClaudeLogins(signins) },
});
roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team");
const capacity = team.capacity();
const taskHost = roles.taskHost()!;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});
const isWake = (prompt: string) => /\{"queueWake":/.test(prompt);
/** The owner's newest words in a chat prompt. The host hands a fresh session the history as
 *  ["user","owner","text"] lines; a resumed session gets the text alone. */
function said(prompt: string) {
  const last = prompt.trim().split("\n").filter((l) => l.trim()).at(-1)?.trim() ?? "";
  try {
    const row = JSON.parse(last);
    if (Array.isArray(row) && typeof row.at(-1) === "string") return String(row.at(-1)).slice(0, 140);
  } catch { /* plain text */ }
  return last.slice(0, 140);
}
const debug = (...a: unknown[]) => { if (process.env.LM_TEST_DEBUG) console.error(...a); };

const confirmTool: ToolDef = {
  spec: { name: "confirm", description: "Owner-approved action", inputSchema: { type: "object", properties: { action: { type: "string" } } } },
  grounded: false, capability: () => null,
  run: async (input) => "Done: " + String((input as { action?: string }).action ?? "the action"),
};
const denied = (out: string) => /^(denied|error)/i.test(out) || /\bdenied\b/i.test(out);

/** The orchestrator only coordinates: an action that needs approval goes to a worker as a task. */
async function orchestrator(t: Attempt) {
  if (isWake(t.prompt)) return;
  const text = said(t.prompt);
  debug("orchestrator", JSON.stringify(text));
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

const touched = new Set<number>();
/** A worker on an assigned task: publishing waits on the owner's approval; anything else just starts. */
async function worker(name: string, t: Attempt) {
  const call = async (tool: string, input: object) => t.call({ id: crypto.randomUUID(), tool, input });
  const task = Number(/"task":(\d+)/.exec(t.prompt)?.[1] ?? /queue task (\d+)/i.exec(t.instructions)?.[1] ?? NaN);
  debug(name, task, JSON.stringify(t.prompt.slice(-200)));
  if (!Number.isFinite(task) || touched.has(task)) return;
  touched.add(task);
  const detail = JSON.parse(await call("factory_task", { task }));
  const request = String(detail.request?.text ?? "") + " " + said(t.prompt);
  const chat = (detail.task?.tags ?? []).includes("conversation");
  if (/approv|publish/i.test(request)) {
    if (!chat) await call("factory_task_update", { task, status: "in_progress", note: "Built the docs site. Waiting for approval to publish.", _intent: "Record progress" });
    const out = await call("confirm", { action: "Publish the docs site to staging", _intent: "Publish the docs site to staging" });
    const done = denied(out) ? "Publishing was denied, so nothing changed on staging." : "Published. The docs site is live on staging.";
    if (chat) t.text(done);
    else await call("factory_task_update", { task, status: "done", result: done, _intent: "Report the result" });
    return;
  }
  if (chat) { t.text("On it. I'll report back on the task when it's done."); return; }
  await call("factory_task_update", { task, status: "in_progress", note: "Reproduced it in Safari. Fixing the cookie path now.", _intent: "Record progress" });
}

const server = new HarnessServer({
  ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, port,
  identity: team.verifier(),
  factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, queueRole(taskHost, team))),
  // Remote clients' POST /factory (machines and routing to any project), as main.ts wires it.
  factory: (req) => factoryRoute(workspaceId(cwd))(req),
  makeLoop(sessionId, l, broker, awaitApproval) {
    const role = roles.forSession(sessionId)!;
    const adapter: Adapter = { async run(t) {
      if (t.wake) t.inputChannel?.("synthetic");
      if (role.name === "orchestrator") await orchestrator(t);
      else await worker(role.name, t);
      // A native session id, as a real engine returns, so later turns resume it.
      return { outcome: t.signal.aborted ? "aborted" : "end", session: "test-" + role.name };
    } };
    const engine = new AutoEngine({
      owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: capacity.members,
      route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(pool),
    });
    return new AgentLoop({
      ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role.name },
      tools: [...role.tools, confirmTool], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      owner, onApprovalNeeded: awaitApproval, policy: { confirm: { "*": "ask" as const } },
    });
  },
});
const { url } = server.start();
ledger.subscribe((evt) => server.broadcast(evt));
roles.bind(server, port, false);

const token = server.ownerToken;
const base = "/factories/" + scope.factory;
async function http(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  if (!res.ok) throw new Error(method + " " + path + " -> " + res.status + " " + text);
  return text ? JSON.parse(text) : null;
}
if (seed) {
  const create = async (title: string, request: string, extra: Record<string, unknown> = {}) =>
    (await http("POST", base + "/tasks", { title, request, requestKey: "seed-" + title, ...extra })).task;
  const patch = async (task: { id: number }, change: Record<string, unknown>) => {
    const now = (await http("GET", base + "/tasks/" + task.id)).task;
    return (await http("PATCH", base + "/tasks/" + task.id, { revision: now.revision, ...change })).task;
  };
  await create("Write the release notes", "Draft release notes for 2.4 from the merged changes.");
  await create("Fix the login redirect", "After sign-in, Safari users land on a blank page. Send them back to where they started.",
    { assignee: "backend-lead", urgency: "high" });
  const pricing = await create("Update the pricing page copy", "Rewrite the pricing page with the new tiers.");
  await patch(pricing, { status: "blocked", note: "Waiting for the final prices from you.", needsOwner: true });
  const settings = await create("Migrate the settings store", "Move user settings from the JSON file to SQLite.");
  await patch(settings, { status: "done", result: "Settings now live in SQLite. Existing files are imported on first launch." });
}

const info = { base: url, token, workspace: workspaceId(cwd), factory: scope.factory, project: projectName, cwd,
  signinPage: "http://127.0.0.1:" + signinPort + "/signin" };
writeFileSync(join(HOME, "lm-test-host-" + projectName + ".json"), JSON.stringify(info, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ ...info, token: token.slice(0, 6) + "…" }));
console.log("Test host ready. Details with the owner token: " + join(HOME, "lm-test-host-" + projectName + ".json"));

const shutdown = () => { roles.stop?.(); server.stop(); team.close(); ledger.close(); fakeOAuth.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
