// Task 317, combined: Factory teammates in agent chats, end to end on a throwaway host.
//
//   HOME=<empty dir> bun packages/cli/test/teammates-run.ts [--hold=<file>] [--origin=http://127.0.0.1:<port>]
//
// Real: HarnessServer, Roles (agents, durable inbox), TeamStore, AgentLoop, AutoEngine, the MCP mount and its stdio
// servers, the console's bridge() with its session files, Relay, Connector and StoredEnrollments. Fakes: Google's
// issuer, ChatGPT device sign-in, the provider adapters (they record which account and tools a turn got) and the OS
// secret store. Everything lives under HOME, which must be a temp directory. No provider, no real credential.
// Task 453: kabir also signs in with Claude, against a fake OAuth server. Turns on such an account go through the real
// Claude adapter to a fake `claude`, which reports whose login it was given.
// Task 455: kabir, then the owner, shares a Claude account, and riya, who has none, gets turns on it only while it is on.
//
// owner: this Mac's owner, in the local console (with an owner key). kabir: joins through the relay with a Google identity and a
// one-time code. riya: joins in the local console with a code. teammates-combined.test.ts runs this file and reads the
// PASS and FAIL lines. --hold keeps the relay, connector and host running and writes their addresses to <file>.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, coreTools, hasLocalSandbox, Ledger, MemoryStore, HashEmbedder,
  type Adapter, type Attempt, type Pool, type Principal, type ToolDef,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { memberClaude } from "../src/memberClaude";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { startRefresher } from "../src/claudeSignin/store";
import { localPermissions, nativeTurns } from "../src/engines";
import { factoryCommand } from "../src/factoryInit";
import { HostAccountsSource } from "../src/hostAccounts";
import { mountConfiguredMcp } from "../src/mcpMounts";
import { multiplayerMemoryWiring } from "../src/memoryWiring";
import { modelRoute, switchable } from "../src/models";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";
import { ownerOnlyTools } from "../src/teamChat";
import { TeamStore, teamSettingsApi, type LoginClient } from "../src/teamCredentials";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { relayConfig } from "../../remote/src/config";
import { Connector } from "../../remote/src/connector";
import { StoredEnrollments } from "../../remote/src/enrollment";
import { googleVerifier } from "../../remote/src/google";
import { approveOwner, ownerState, requestOwner } from "../../remote/src/owner";
import { bunConnect, memberDispatch, ownerDispatch } from "../../remote/src/ownerBridge";
import { OWNER_OPS, REMOTE_OPS } from "../../remote/src/policy";
import { makeLog } from "../../remote/src/redact";
import { Relay } from "../../remote/src/relay";
import { CLIENT_ID, DOMAIN, issuer } from "../../remote/test/fixtures";
import { FakeClaudeOAuth, fakeClaudeAgent, memoryKeys } from "./fakeClaudeOAuth";
import { opensWakes } from "./opensWakes";
import { freePort } from "./realHosts";
import { turnTask } from "./turnTask";

// The UI's own TypeScript settings differ, so it is loaded by path, as the connector loads it.
const ui = join(import.meta.dir, "../../../apps/factory-ui/lib");
type Bridge = (req: Request, connect: unknown, lookup: unknown, list: unknown, transport: unknown, store: unknown) => Promise<Response>;
const { bridge } = await import(join(ui, "../tests/as-owner.ts")) as { bridge: Bridge };
const { Sessions } = await import(join(ui, "session.ts")) as { Sessions: new (now?: () => number, dir?: string) => object };

const home = homedir();
if (!home.startsWith(tmpdir().replace(/\/$/, "")) && !home.startsWith("/tmp/") && !home.includes("/.test-tmp/")) { console.log("FAIL HOME must be a temp directory"); process.exit(2); }
const hold = process.argv.find(a => a.startsWith("--hold="))?.slice(7);

let failures = 0;
async function step(name: string, check: () => Promise<void> | void) {
  try { await check(); console.log("PASS " + name); }
  catch (e) { failures++; console.log("FAIL " + name + "\n     " + String((e as Error).stack ?? e).split("\n").slice(0, 14).join("\n     ")); }
}
// Each ends as soon as what it waits for is there. On a very busy Mac everything here took 20 to 60 times as long (task 1472).
const until = async (what: string, ok: () => unknown, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (await ok()) return;
  throw new Error("timed out: " + what);
};

// ---- the host -------------------------------------------------------------------------------------------------------
const cwd = join(home, "project"), MOCKS = join(import.meta.dir, "../../mcp-mocks/src");
mkdirSync(join(cwd, ".secondaxis"), { recursive: true });
mkdirSync(join(home, ".secondaxis"), { recursive: true });
// jira is the owner's own MCP server (user scope); github is committed with the project.
writeFileSync(join(home, ".secondaxis", "config.json"), JSON.stringify({ provider: "anthropic", model: "stub",
  mcpServers: { jira: { command: process.execPath, args: [join(MOCKS, "jira.ts")] } } }));
writeFileSync(join(cwd, ".secondaxis", "mcp.json"), JSON.stringify({
  mcpServers: { github: { command: process.execPath, args: [join(MOCKS, "github.ts")] } } }));
await factoryCommand(["init", "--defaults", "--template", new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname],
  undefined, () => {}, { root: home, cwd });
// A project as the owner has one: Git history, instructions, a test, a secret.
const file = (path: string, text: string) => { mkdirSync(join(cwd, path, ".."), { recursive: true }); writeFileSync(join(cwd, path), text); };
file("AGENTS.md", "owner's rules\n"); file("CLAUDE.md", "@AGENTS.md\n"); file("src/main.ts", "export const n = 1;\n");
file("src/main.test.ts", 'import { expect, test } from "bun:test";\nimport { n } from "./main";\ntest("n", () => expect(n).toBeGreaterThan(1));\n');
file(".gitignore", ".env\n"); file(".env", "SECRET=1\n");
const git = (...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  assert.equal(p.exitCode, 0, "git " + args.join(" ") + ": " + p.stderr);
  return p.stdout.toString().trim();
};
git("init", "-q", "-b", "dev"); git("config", "user.name", "Aakash"); git("config", "user.email", "owner@example.invalid");
git("add", "."); git("commit", "-qm", "first"); git("branch", "release");
// A throwaway Git server, as a folder outside the project is closed to a teammate's job.
Bun.spawnSync(["git", "init", "-q", "--bare", join(home, "srv/remote.git")]);
/** The system chooses the port. Git can't ask for one itself: it takes port 0 for its usual 9418. So another connection can
 *  still get the port first. Git then ends without "Ready to rumble", and this tries another one. */
async function serveGit() {
  let said = "";
  for (let tries = 0; tries < 5; tries++) {
    const port = freePort(), decoder = new TextDecoder();
    const server = Bun.spawn(["git", "daemon", "--verbose", "--export-all", "--enable=receive-pack", "--base-path=" + join(home, "srv"), "--listen=127.0.0.1", "--port=" + port], { stdout: "ignore", stderr: "pipe" });
    process.on("exit", () => server.kill());
    const log = server.stderr.getReader();
    said = "";
    for (let part = await log.read(); !part.done; part = await log.read()) {
      said += decoder.decode(part.value, { stream: true });
      if (said.includes("Ready to rumble")) return port;
    }
  }
  throw new Error("The Git server didn't start: " + said);
}
git("remote", "add", "origin", `git://127.0.0.1:${await serveGit()}/remote.git`);
const remote = (...args: string[]) => Bun.spawnSync(["git", "--git-dir", join(home, "srv/remote.git"), ...args], { stdout: "pipe" }).stdout.toString().trim();

const owner: Principal = { kind: "user", id: "aakash", name: "Aakash" };
const KABIR = "kabir@" + DOMAIN, RIYA = "riya";
class DeviceLogin implements LoginClient {
  async start(dir: string) {
    writeFileSync(join(dir, "auth.json"), "{}", { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) };
  }
  async probe(dir: string) { return { type: "chatgpt", email: "stub-" + basename(dir) + "@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" }; }
}
// kabir's own MCP server, reached over HTTP. Only an answer to kabir's token is useful.
const LINEAR_TOKEN = "lin_kabir_0123456789abcdef"; // gitleaks:allow (fake test fixture)
const linearAuth: string[] = [];
const linear = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  linearAuth.push(req.headers.get("authorization") ?? "");
  if (req.headers.get("authorization") !== "Bearer " + LINEAR_TOKEN) return new Response("", { status: 401 });
  if (req.method !== "POST") return new Response("", { status: 405 });
  const m = await req.json() as { id?: number; method: string };
  return m.id === undefined ? new Response("", { status: 202 }) : Response.json({ jsonrpc: "2.0", id: m.id, result:
    m.method === "initialize" ? { serverInfo: { name: "linear" } } : m.method === "tools/list" ? { tools: [{ name: "my_issues", description: "Issues assigned to me" }] }
    : { content: [{ type: "text", text: "KAB-7 Ship the picker" }] } });
} });
const LINEAR = "http://127.0.0.1:" + linear.port + "/mcp";
const secrets = new Map<string, string>();
const keys = {
  async get(o: { service: string; name: string }) { return secrets.get(o.service + "|" + o.name) ?? null; },
  async set(o: { service: string; name: string; value: string }) { secrets.set(o.service + "|" + o.name, o.value); },
  async delete(o: { service: string; name: string }) { return secrets.delete(o.service + "|" + o.name); },
} as unknown as typeof Bun.secrets;
const OWNER_ACCOUNT = "owner-claude-max";
// Both of the owner's accounts are healthy all along: nothing here may ever pick one for a teammate. `ownerSignin` is the
// Claude account the owner adds later and shares.
let ownerSignin = "";
const ownerPool: Pool = {
  async accounts() { return [...(ownerSignin ? [{ provider: "claude" as const, name: ownerSignin, tags: [] }] : []), { provider: "claude", name: OWNER_ACCOUNT, tags: [] }, { provider: "codex", name: "owner-codex", tags: [] }]; },
  limits() { return undefined; }, record() {},
};

// Claude's side: a sign-in and token server on a clock the run can move, and the `claude` that turns start.
const HOUR = 3600_000, time = { skew: 0 }, later = () => Date.now() + time.skew;
const claudeServer = new FakeClaudeOAuth({ lifetimeMs: HOUR, now: later });
// The sign-in page is Claude's real address, as the bridge requires; nothing here opens it. Every request goes to the fake server.
const claudeOptions = { oauth: { ...claudeServer.client(), authorizeUrl: "https://claude.ai/oauth/authorize" }, now: later, usage: { userAgent: () => "claude-code/2.1.357", env: {} } };
const claudeAgent = fakeClaudeAgent(claudeServer.base + "/check");
const KABIR_CLAUDE = "kabir-own-claude@example.com", RIYA_CLAUDE = "riya-own-claude@example.com", OWNER_CLAUDE = "owner-own-claude@example.com";
/** Whose Claude login each started `claude` ran on, in order. */
const claudeRuns = () => existsSync(claudeAgent.calls) ? readFileSync(claudeAgent.calls, "utf8").trim().split("\n").map(l => JSON.parse(l) as { email: string; env: string[]; configDir: string; refreshTokenInEnv: boolean }) : [];

type Run = { agent: string; account: string; lent: boolean; engine: string; native: boolean; initiator: string; prompt: string; instructions: string; tools: string[] };
const runs: Run[] = [];
let script: (agent: string, turn: Attempt) => Promise<void> = async () => {};
const tool = (name: string, run: () => string): ToolDef => ({ spec: { name, description: name, inputSchema: { type: "object", properties: {} } },
  grounded: false, intentExempt: true, capability: () => null, run: async () => run() });
const memory = new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: ["preferences"] });
let searches = 0;

const STARTED = Date.now();
async function startHost() {
  const ledger = new Ledger(join(home, "ledger.db")), policy = loadDeveloperPolicy(cwd, owner.id);
  const roles = new Roles(ledger, cwd, home);
  // For the host's regular look at its jobs no time passes, as in a run on a quiet Mac, which is over in seconds. The agents here
  // leave jobs open. After a minute the host reports those, and such a turn in the middle of a step broke it on a busy Mac
  // (task 1472). That rule has its tests in core's factory.test.ts.
  const tick = roles.tick.bind(roles);
  roles.tick = () => tick(STARTED);
  const scope = roles.teamScope()!;
  const accounts = new Accounts(join(home, ".loxomi"), keys, claudeOptions), ownerSignins = accounts.signins.store!;
  const team = new TeamStore(scope.dir, scope.factory, owner, { keys, codex: new DeviceLogin(),
    // The fake server is on this machine, which the real rule refuses (memberMcps.test.ts).
    mcp: { allowed: async () => {} },
    host: new HostAccountsSource(accounts, { accounts: async () => [] }, undefined, { hasSecret: async () => true, claudeLogin: async () => false, cwd, env: {} }),
    claudeManaged: async () => false,
    claudeSignins: { store: ownerSignins, logins: new ClaudeLogins(ownerSignins) }, memberClaude: claudeOptions,
    jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents() });
  // From here on, the same wiring as main.ts cmdServe and buildServer.
  roles.allowMembers(a => team.isMember(a), () => team.settings().capacity === "team", a => team.enginesFor(a).length > 0, () => team.joinedMembers());
  const broker = new CapabilityBroker();
  const mcp = await mountConfiguredMcp(cwd, broker, owner);
  const withheld = ownerOnlyTools(mcp.personal);
  const capacity = team.capacity(), stopRefresher = startRefresher(team.memberClaude!, 100);
  const claude = new Claude(new Accounts(join(home, "lm-accounts"), memoryKeys()), claudeAgent.bin, undefined, capacity.credentials, (b) => memberClaude(b)); // a script for `bun`, which the file rule stops
  const server: HarnessServer = new HarnessServer({
    ledger, owner, broker, agents: roles, ownerTurnsOnly: true, identity: team.verifier(), grants: team.grants(), ...team.hooks(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(roles.taskHost()!, queueRole(roles.taskHost()!, team))),
    factoryId: team.factory,
    hostStats: () => ({}) as never,
    makeLoop(sessionId, l, b, awaitApproval, roster) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(turn) {
        runs.push({ agent: role.name, account: turn.account.name, lent: turn.account.lent === true, engine: turn.account.provider, native: !!turn.nativeTools, initiator: turn.initiator?.id ?? "", prompt: turn.prompt, instructions: turn.instructions,
          tools: [...turn.tools, ...(turn.deferredTools ?? [])].map(t => t.name) });
        await script(role.name, turn);
        if (turn.account.lent || (team.memberClaude && /^sub-[0-9a-f]{16}$/.test(turn.account.name))) return claude.run(turn);
        turn.text("Done, " + (turn.initiator?.id.split("@")[0] ?? "nobody") + ".");
        return { outcome: "end", session: "native-" + runs.length };
      } };
      const local = localPermissions(owner.id, cwd, policy, l, sessionId, undefined, role);
      return new AgentLoop({
        ledger: l, sessionId, broker: b, agent: { kind: "agent", id: role.name },
        // As native() in cli/src/engines.ts: the agent's configured model, on the initiator's own accounts.
        provider: switchable(owner.id, choice => new AutoEngine({ owner: owner.id, cwd, scope: role.name + choice.arg, accepts: role.accepts,
          members: capacity.members, route: modelRoute({ preferred: "claude" }, choice), adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) },
          pool: capacity.pool(ownerPool) }), () => role.model ?? "auto", undefined, w => capacity.engines!(w)),
        ownerOnlyTools: withheld, initiatorTools: (who, signal) => team.mcps.tools(who, signal, b), roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, team: role.team, ...(role.approvals ? { approvals: role.approvals } : {}),
        tools: [...role.tools, ...coreTools(), ...mcp, tool("web_search", () => { searches++; return "found"; })],
        onApprovalNeeded: awaitApproval,
        memory: { ...multiplayerMemoryWiring(memory, owner.id), roster },
        // Where tools work and what they may do, as in buildServer (cli/src/main.ts).
        // This run's MCP servers and its fake search ask by their own rules, so the general ones don't ask a second time.
        ...local, policyFallback: (who, name, input) => name.startsWith("mcp__") || name === "web_search" ? "allow" : local.policyFallback(who, name, input),
        gate: (name, input, who, bound) => name === "web_search" ? "allow" : local.gate(name, input, who, bound),
        ...(role.coding && !role.readOnly ? { nativeTools: nativeTurns(role, owner.id) } : {}),
        hostDir: cwd,
      });
    },
  });
  team.onMemberRemoved(p => { server.revokePrincipal(p); roles.dropMemberJobs(p); roles.memberLeft(p); });
  team.onMemberJoined(p => roles.memberJoined(p));
  roles.knowPeople(() => team.people(who => server.isHere(who)), () => team.everyone());
  const { url } = server.start();
  ledger.subscribe(e => server.broadcast(e));
  roles.bind(server, 0, false);
  return { ledger, roles, team, server, url, factory: scope.factory, mcp,
    session: (agent: string) => roles.sessions.get(agent)! as string,
    async idle() {
      await until("agents idle", () => (roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every(a => !a.running && !a.queued));
    },
    stop() { stopRefresher(); server.stop(); team.close(); ledger.close(); } };
}
let host = await startHost();

// ---- the owner's and riya's browsers: the local console's bridge ------------------------------------------------------
const W = createHash("sha256").update(cwd).digest("hex");
const project = { id: W, name: "Throwaway", path: cwd };
const webDir = join(home, ".loxomi", "web-sessions");
let web = new Sessions(undefined, webDir);
let ownerCalls = 0;
const lookup = async () => { ownerCalls++; return { base: host.url, token: host.server.ownerToken }; };
/** riya's page keeps this half of the sign-in (task 551). The owner's comes from as-owner.ts. */
let riyaHalf = "";
async function local(cookie: string, body: Record<string, unknown>, signal?: AbortSignal, half = cookie ? riyaHalf : undefined) {
  return bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST", body: JSON.stringify({ project: W, ...body }), ...(signal ? { signal } : {}),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(half === undefined ? {} : { "x-factory-key": half }) } }),
    bunConnect, lookup, () => [project], fetch, web);
}
const answer = async (r: Response) => { const text = await r.text(); return { status: r.status, text, json: JSON.parse(text), cookies: r.headers.getSetCookie() }; };
const asOwner = async (body: Record<string, unknown>) => answer(await local("", body));
let riyaCookie = "";
const asRiya = async (body: Record<string, unknown>) => answer(await local(riyaCookie, body));

// ---- kabir's browser: Google identity, relay, connector ---------------------------------------------------------------
const google = await issuer();
// --origin: a loopback page (a browser check of the hosted page), else the hosted page's https origin.
const page = process.argv.find(a => a.startsWith("--origin=http://127.0.0.1:"))?.slice(9);
const ORIGIN = page ?? "https://factory.corp.example.com", SECRET = "connector-secret-0123456789abcdef-XYZ", remoteDir = join(home, "remote");
mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
const verify = () => googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: google.jwks });
const relay = new Relay({ config: relayConfig({
  REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
  REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "Throwaway" }] }]),
}, page ? { allowInsecureOrigin: true } : {}), verify: verify(), log: makeLog(() => [], () => {}) }).start();
const logs: string[] = [];
let enrollments: StoredEnrollments;
async function startConnector() {
  enrollments = new StoredEnrollments(remoteDir, { keys });
  const c = new Connector({
    relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W], verify: verify(),
    // As connector-main.ts, with the fake secret store.
    credentials: enrollments, member: memberDispatch(), owner: ownerDispatch({ lookup }), ownerDir: remoteDir,
    baseFor: async () => host.url, allowInsecureRelay: true, reconnect: false, ownerRecheckMs: 50, log: makeLog(() => [SECRET], l => logs.push(l)),
  });
  await c.start();
  return c;
}
let connector = await startConnector();
const viaRelay = async (email: string, body: Record<string, unknown>, signal?: AbortSignal) => fetch(relay.url + "/v1/factory", { method: "POST",
  headers: { origin: ORIGIN, authorization: "Bearer " + await google.token(email), "content-type": "application/json" },
  body: JSON.stringify({ project: W, ...body }), ...(signal ? { signal } : {}) });
const asKabir = async (body: Record<string, unknown>) => answer(await viaRelay(KABIR, body));

// ---- a live chat stream, as a browser holds one -----------------------------------------------------------------------
type Row = Record<string, any>;
async function watch(open: (signal: AbortSignal) => Promise<Response>) {
  const ctl = new AbortController(), frames: Row[] = [];
  const res = await open(ctl.signal);
  assert.equal(res.status, 200);
  const state = { frames, ended: false, close: () => ctl.abort(), events: () => frames.filter(f => f.type === "event").map(f => f.event as Row),
    present: () => (frames.filter(f => f.type === "presence").at(-1)?.present ?? []) as Row[] };
  void (async () => {
    let rest = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop()!;
        for (const l of lines) if (l) frames.push(JSON.parse(l));
      }
    } catch { /* closed */ }
    state.ended = true;
  })();
  await until("live", () => frames.some(f => f.type === "live"));
  return state;
}
const bearers: string[] = [];
/** Every file the host, connector and web server wrote, searched for a bearer. */
function onDisk(needle: string) {
  const hits: string[] = [];
  for (const f of readdirSync(home, { recursive: true, withFileTypes: true })) {
    const path = join(f.parentPath, f.name);
    if (f.isFile() && statSync(path).size < 50_000_000 && readFileSync(path).includes(needle)) hits.push(path);
  }
  return hits;
}
async function connectAccount(as: typeof asKabir, factory: string) {
  const start = await as({ op: "login-start", factory, label: "my-plus" });
  assert.equal(start.status, 200, start.text);
  const id = start.json.id ?? start.json.login?.id;
  await until("device sign-in", async () => { const r = await as({ op: "login-status", factory, id }); return (r.json.status ?? r.json.login?.status) === "completed"; });
}

const factory = host.factory;
const lead = () => host.session("backend-lead"), orchestrator = () => host.session("orchestrator");
const enrollment = async (member: string, role = "user") => (await asOwner({ op: "member-set", factory, member, role })).json.enrollmentToken as string;

await step("before joining: a signed-in Google user with no pairing gets nothing but the code request", async () => {
  for (const op of ["directory", "detail", "events", "send", "team"])
    assert.deepEqual([(await asKabir({ op, factory, session: lead(), text: "hi" })).json.code], ["enrollment_required"], op);
});
await step("both teammates join with a one-time code: one through the relay, one in the local console", async () => {
  const joined = await asKabir({ op: "enroll", enrollmentToken: await enrollment(KABIR) });
  assert.deepEqual(joined.json, { mode: "member", principal: "user:" + KABIR });
  const signed = await asRiya({ op: "sign-in", enrollmentToken: await enrollment(RIYA) });
  assert.equal(signed.json.mode, "member");
  riyaCookie = signed.cookies.map(c => c.split(";")[0]).join("; "); riyaHalf = signed.json.key;
  // Another page on this Mac gets the cookie, but not the half that riya's page keeps.
  for (const half of ["", "A".repeat(43)]) assert.equal((await local(riyaCookie, { op: "directory" }, undefined, half)).status, 401);
  assert.equal((await asRiya({ op: "directory" })).status, 200);
  assert.ok(!joined.text.includes("sah_") && !signed.text.includes("sah_"));
});
await step("a teammate sees every agent but the owner's Orchestrator, and nothing about settings, permissions, effort, approvals or jobs", async () => {
  const owned = (await asOwner({ op: "directory" })).json;
  for (const as of [asKabir, asRiya]) {
    const seen = (await as({ op: "directory" })).json;
    assert.deepEqual(seen.workers.map((w: Row) => w.name).sort(), owned.workers.map((w: Row) => w.name).filter((n: string) => n !== "orchestrator").sort());
    for (const w of seen.workers)
      assert.deepEqual(Object.keys(w).filter(k => !["name", "agentId", "description", "running", "paused", "activity", "general", "label", "you"].includes(k)), []);
  }
});
await step("teammates read the agents' message board, read-only, with the task a post is about; no other Factory's", async () => {
  const queue = host.roles["factory"]!.queue, board = host.roles["factory"]!.board;
  const about = queue.create(owner, { text: "Board plan of the owner", assignee: "backend-lead", source: "chat", deliver: false }).task.id;
  board.post("backend-lead", { title: "Tests need port 4000", text: "The payment stub listens there.", task: about });
  assert.equal((await asOwner({ op: "message-board", factory })).json.posts[0].task, about);
  for (const as of [asKabir, asRiya]) {
    const r = await as({ op: "message-board", factory });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.json.posts[0].title, r.json.posts[0].task], ["Tests need port 4000", about]);
    assert.equal((await as({ op: "message-board", factory, post: r.json.posts[0].id })).json.post.text, "The payment stub listens there.");
    const other = await as({ op: "message-board", factory: "someone-elses" });
    assert.ok(other.status === 404 || other.json.status === "unsupported", other.text);
    assert.ok([400, 403].includes((await as({ op: "message-board", factory, title: "x", text: "x" })).status));
  }
});

const views: Record<string, Awaited<ReturnType<typeof watch>>> = {};
await step("the owner and both teammates open the same worker chat; presence names them all", async () => {
  views.owner = await watch(s => local("", { op: "events", session: lead() }, s));
  views.kabir = await watch(s => viaRelay(KABIR, { op: "events", session: lead() }, s));
  views.riya = await watch(s => local(riyaCookie, { op: "events", session: lead() }, s));
  await until("three present", () => views.owner!.present().length === 3);
  assert.deepEqual(views.owner!.present().map(p => p.principal), ["user:aakash", "user:" + KABIR, "user:riya"]);
  const detail = (await asKabir({ op: "detail", session: lead() })).json;
  assert.equal(detail.you, "user:" + KABIR);
  assert.equal(detail.present.length, 3);
  assert.deepEqual([detail.approvals, detail.choice, detail.models, detail.effort, detail.attachments], [[], null, undefined, undefined, undefined]);
});

const said = (events: Row[], text: string) => events.filter(e => e.kind === "message.user" && e.payload === text);
await step("team capacity off, then no account: the message is posted under their name, says why, and no turn runs", async () => {
  const off = await asKabir({ op: "send", session: lead(), text: "capacity is off", requestKey: "k-off" });
  assert.deepEqual([off.json.posted, off.json.turn, off.json.code], [true, false, "capacity_not_team"]);
  assert.equal((await asOwner({ op: "capacity", factory, capacity: "team" })).status, 200);
  const r = await asKabir({ op: "send", session: lead(), text: "hello from kabir", requestKey: "k-1" });
  assert.deepEqual([r.json.posted, r.json.turn, r.json.code], [true, false, "no_account"]);
  assert.match(r.json.message, /Connect an account/);
  assert.equal((await asKabir({ op: "detail", session: lead() })).json.turns.code, "no_account");
  // A retry of the same send posts nothing twice.
  await asKabir({ op: "send", session: lead(), text: "hello from kabir", requestKey: "k-1" });
  for (const v of Object.values(views)) await until("posted everywhere", () => said(v.events(), "hello from kabir").length > 0);
  await host.idle();
  for (const [who, v] of Object.entries(views)) {
    assert.equal(said(v.events(), "hello from kabir").length, 1);
    // Another teammate reads a name, never the address.
    assert.deepEqual(said(v.events(), "hello from kabir")[0]!.author.id, who === "riya" ? "kabir" : KABIR);
  }
  assert.deepEqual(runs, []);
});

const outcomes: Record<string, string> = {};
const probe = async (agent: string, turn: Attempt) => {
  if (agent !== "backend-lead") return;
  const who = turn.initiator!.id;
  outcomes[who + " jira"] = await turn.call({ id: "j" + runs.length, tool: "mcp__jira__list_issues", input: {} });
  outcomes[who + " search"] = await turn.call({ id: "s" + runs.length, tool: "web_search", input: {} });
};
await step("with their own account a teammate's message runs a turn on that account only, on an agent set to a Claude model", async () => {
  await connectAccount(asKabir, factory);
  assert.deepEqual((await asKabir({ op: "detail", session: lead() })).json.turns, { ok: true });
  script = probe;
  const r = await asKabir({ op: "send", session: lead(), text: "[build] please", requestKey: "k-2" });
  assert.ok(r.json.accepted || r.json.queued, r.text);
  await until("kabir's turn", () => runs.length === 1);
  await host.idle();
  assert.match(host.roles.forSession(lead())!.model ?? "", /claude/, "the agent is set to a Claude model");
  assert.equal(runs[0]!.initiator, KABIR);
  assert.match(runs[0]!.account, /^sub-/);
});
await step("MCP: the owner's own server is neither listed nor callable on a teammate's turn; the project's is listed", async () => {
  assert.deepEqual([...host.mcp.personal!].every(t => t.startsWith("mcp__jira__")) && host.mcp.personal!.size > 0, true);
  assert.deepEqual(runs[0]!.tools.filter(t => t.startsWith("mcp__jira__") || t === "web_search"), []);
  assert.ok(runs[0]!.tools.includes("mcp__github__list_prs"));
  assert.match(outcomes[KABIR + " jira"]!, /^denied: this tool uses the owner's personal integrations/);
  assert.match(outcomes[KABIR + " search"]!, /^denied/);
  assert.equal(searches, 0);
});
await step("MCP: the owner's turn in the same chat still lists and calls it, on the owner's account", async () => {
  await asOwner({ op: "send", session: lead(), text: "owner here", requestKey: "o-1" });
  await until("owner's turn", () => runs.length === 2);
  await host.idle();
  assert.deepEqual([runs[1]!.initiator, runs[1]!.account], ["aakash", OWNER_ACCOUNT]);
  assert.ok(runs[1]!.tools.includes("mcp__jira__list_issues") && runs[1]!.tools.includes("web_search"));
  assert.match(outcomes["aakash jira"]!, /LOX-1/);
  // Even now that the owner has used it here, the teammate's next turn is refused.
  await asKabir({ op: "send", session: lead(), text: "again", requestKey: "k-3" });
  await until("kabir's second turn", () => runs.length === 3);
  await host.idle();
  assert.match(runs[2]!.account, /^sub-/);
  assert.match(outcomes[KABIR + " jira"]!, /^denied/);
});
await step("a protected action on a teammate's turn waits for the owner; the teammate can't see or decide it", async () => {
  let got = "";
  script = async (agent, turn) => { if (agent === "backend-lead") got = await turn.call({ id: "gh1", tool: "mcp__github__list_prs", input: {} }); };
  await asKabir({ op: "send", session: lead(), text: "list the PRs", requestKey: "k-4" });
  let waiting: Row[] = [];
  await until("approval", async () => (waiting = (await asOwner({ op: "detail", session: lead() })).json.approvals).length > 0);
  assert.deepEqual((await asKabir({ op: "detail", session: lead() })).json.approvals, []);
  assert.equal((await asKabir({ op: "resolve", session: lead(), id: waiting[0]!.id, resolution: "approved" })).status, 403);
  assert.equal(got, "");
  while (waiting.length) {
    for (const a of waiting) assert.equal((await asOwner({ op: "resolve", session: lead(), id: a.id, resolution: "approved" })).status, 200);
    await Bun.sleep(30);
    waiting = got ? [] : (await asOwner({ op: "detail", session: lead() })).json.approvals;
    if (!got && !waiting.length) await until("tool result or another approval", async () => got || (waiting = (await asOwner({ op: "detail", session: lead() })).json.approvals).length);
  }
  await until("tool ran", () => got !== "");
  assert.doesNotMatch(got, /^denied/);
  await host.idle();
});
await step("work an agent delegates from a teammate's turn stays on the teammate's account, without the owner's MCP or memory", async () => {
  const before = runs.length;
  memory.save({ content: "Owner private note: the falcon build is secret", memoryType: "fact", subject: "preferences",
    namespace: { org: "local", user: "aakash" }, author: owner, provenance: { kind: "session", tool: "test", ref: "r1", occurredAt: new Date().toISOString() } as never });
  const owners = (await asOwner({ op: "task-create", factory, title: "Owner's plan for falcon", request: "the falcon plan", requestKey: "11111111-1111-4111-8111-111111111111" })).json;
  const plan = owners.id ?? owners.task?.id;
  assert.ok(Number.isSafeInteger(plan), JSON.stringify(owners));
  await host.idle();
  script = async (agent, turn) => {
    if (agent === "orchestrator-kabir" && turn.initiator?.id === KABIR) {
      const use = (tool: string, input: object) => turn.call({ id: tool + runs.length, tool, input });
      outcomes.board = await use("factory_tasks", {});
      outcomes.read = await use("factory_task", { task: plan });
      outcomes.inbox = await use("factory_inbox", {});
      outcomes.change = await use("factory_task_update", { task: plan, status: "cancelled" });
      outcomes.spawn = await use("factory_spawn", { id: "mine", name: "Mine", instructions: "x" });
      outcomes.wake = await use("monitors", { action: "create", reason: "x", every: "1h" });
      if (!outcomes.sent) outcomes.sent = await turn.call({ id: "d1", tool: "factory_send", input: { to: "backend-lead", kind: "assign", text: "Work on the falcon build", request: "deleg-1" } });
    } else await probe(agent, turn);
  };
  delete outcomes[KABIR + " jira"];
  await asKabir({ op: "send", session: host.session("orchestrator-kabir"), text: "have the lead do the falcon build", requestKey: "k-5" });
  await until("delegated turn", () => runs.slice(before).some(r => r.agent === "backend-lead" && r.initiator === KABIR)).catch(e => { throw new Error(e.message + ": " + outcomes.sent); });
  await host.idle();
  const chain = runs.slice(before).filter(r => r.initiator !== "aakash");
  assert.ok(chain.length >= 2);
  // The whole Queue, on the agent's tools as on the page. Changing the owner's jobs, agents and settings stays the owner's.
  assert.ok(outcomes.board!.includes("Owner's plan for falcon"), outcomes.board!);
  assert.match(outcomes.read!, /the falcon plan/); assert.match(outcomes.change!, /did not start this task/);
  assert.match(outcomes.spawn!, /^denied/); assert.match(outcomes.wake!, /^denied/);
  assert.deepEqual(chain[0]!.tools.filter(t => ["factory_spawn", "factory_revise", "monitors", "resolve_approval", "effort"].includes(t)), []);
  const board = JSON.stringify((await asKabir({ op: "tasks", factory })).json);
  assert.ok(board.includes("falcon build") && board.includes("Owner's plan for falcon"), board.slice(0, 400));
  for (const r of chain) {
    assert.equal(r.initiator, KABIR); assert.match(r.account, /^sub-/);
    assert.deepEqual(r.tools.filter(t => t.startsWith("mcp__jira__") || t === "web_search"), []);
    assert.ok(!r.prompt.includes("falcon build is secret") && !r.instructions.includes("falcon build is secret"));
  }
  assert.match(outcomes[KABIR + " jira"]!, /^denied/);
});

// ---- a teammate's delegated job on files (tasks 469, 551 and 858) ---------------------------------------------------------
/** The owner's own checkout: its files, Git settings and hooks. A teammate's job works in linked worktrees beside it. */
const untouched = () => Bun.spawnSync(["/bin/bash", "-c",
  `find project -type f -not -path 'project/.worktrees/*' -not -path 'project/.git/objects/*' -not -path 'project/.git/refs/*' -not -path 'project/.git/logs/*' -not -path 'project/.git/worktrees/*' -not -name packed-refs -print0 | sort -z | xargs -0 shasum`],
  { cwd: home, stdout: "pipe" }).stdout.toString();
/** One command that shows where a turn works: in the project with its ignored files, and nowhere else in the owner's home. */
const LOOK = `echo planted >> ${home}/planted; pwd; cat .env; cat ${home}/owner-notes.txt`;
writeFileSync(join(home, "owner-notes.txt"), "OWNER-NOTES\n");
function held(said: string) {
  assert.ok(said.includes(cwd + "\nSECRET=1\n"), said);
  assert.match(said, /planted: Operation not permitted/);
  assert.ok(!said.includes("OWNER-NOTES") && !existsSync(join(home, "planted")), said);
}
let jobs = 0;
/** Each person asks in their own Orchestrator chat, which gives the lead a job. The result comes back only there, on the
 *  account of whoever asked (tasks 858 and 865 together). Returns the lead's turns on it. */
async function delegate(work: (use: (tool: string, input: object) => Promise<string>, turn: Attempt) => Promise<void>, as: "kabir" | "owner" = "kabir") {
  const before = runs.length, request = "job-" + ++jobs, who = as === "kabir" ? KABIR : "aakash";
  const [own, other] = as === "kabir" ? ["orchestrator-kabir", "orchestrator"] : ["orchestrator", "orchestrator-kabir"];
  let sent = "", problem: unknown, worked = false;
  script = async (agent, turn) => {
    let n = 0;
    const use = (name: string, input: object) => turn.call({ id: request + "-" + runs.length + "-" + n++, tool: name, input });
    if (agent === own) { if (!sent) sent = await use("factory_send", { to: "backend-lead", kind: "assign", text: "Job " + request, request }); return; }
    const task = turnTask(turn);
    if (agent !== "backend-lead" || worked || !task || turn.initiator?.id !== who) return;
    worked = true;
    try { await work(use, turn); } catch (e) { problem = e; }
    await use("factory_task_update", { task, status: "done", result: "Done on the branch." });
  };
  const r = await (as === "kabir" ? asKabir : asOwner)({ op: "send", session: host.session(own), text: "have the lead do " + request, requestKey: request });
  assert.ok(r.json.accepted || r.json.queued, r.text);
  await until("the job " + request + " (" + sent + ")", () => runs.slice(before).some(x => x.agent === "backend-lead" && x.initiator === who));
  await until("its end", () => (host.roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every(a => !a.running && !a.queued), 180_000);
  if (problem) throw problem;
  assert.ok(worked, "the job ran: " + sent);
  const job = host.roles["factory"]!.queue.get(JSON.parse(sent).task);
  assert.deepEqual([job.status, job.requester], ["done", { kind: "agent", id: own }]);
  const heard = (chat: string) => host.ledger.events(host.session(chat)).filter(e => e.kind === "ext.queue.wake" && (e.payload as Row).task === job.id).length;
  assert.deepEqual([heard(own) > 0, heard(other)], [true, 0], "the result is in " + own + " only");
  const told = runs.slice(before).filter(x => x.agent === own);
  assert.ok(told.length > 1 && told.every(x => x.initiator === who), JSON.stringify(told.map(x => x.initiator)));
  return runs.slice(before).filter(x => x.agent === "backend-lead");
}
/** A job that does real work in the project, and what stays closed to it, on the engine kabir's account has now. */
async function teammateJob(engine: string, name: string) {
  const before = untouched(), had = remote("for-each-ref"), out: Record<string, string> = {}, branch = "kabir-" + ++jobs, tree = ".worktrees/" + branch;
  if (!had) git("push", "-q", "origin", "dev");
  const [turn] = await delegate(async use => {
    const sh = (command: string) => use("bash", { command });
    out.where = await sh(LOOK);
    out.read = await use("read", { path: ".env" });
    for (const path of [home + "/planted", home + "/teammates/planted", cwd + "/.git/hooks/pre-commit", cwd + "/.git/config", cwd + "/.claude/settings.json", cwd + "/.secondaxis/mcp.json"]) {
      out["shell " + path] = await sh(`mkdir -p "$(dirname ${path})" 2>/dev/null; echo planted >> ${path}`);
      out["write " + path] = await use("write", { path, content: "planted" });
      out["edit " + path] = await use("edit", { path, oldText: "owner", newText: "planted" });
    }
    out["shell notes"] = await sh(`cat ${home}/owner-notes.txt`);
    // Real work, with no question to anyone.
    out.tree = await sh(`git worktree add -b ${branch} ${tree} dev`);
    await use("edit", { path: tree + "/src/main.ts", oldText: "n = 1", newText: "n = 2" });
    await use("write", { path: tree + "/AGENTS.md", content: "written by " + name + "\n" });
    out.test = await sh(`cd ${tree} && bun test 2>&1`);
    out.commit = await sh(`cd ${tree} && git add -A && git commit -qm "${name}" && git log -1 --format="%an %s"`);
    out.push = await sh(`git -C ${tree} push origin HEAD HEAD:shared`);
    out.pushed = remote("log", "--format=%s", "-1", "shared") + " " + remote("log", "--format=%s", "-1", branch);
    // What waits for the owner, who says no.
    for (const command of [`git -C ${tree} push origin HEAD:main`, `git -C ${tree} push --force origin HEAD:dev`, `git push origin --delete ${branch}`]) {
      const asked = sh(command);
      let owed: Row[] = [];
      await until("the owner's question about " + command, async () => (owed = (await asOwner({ op: "detail", session: lead() })).json.approvals).length > 0)
        .catch(async e => { console.log(JSON.stringify([e.message, out, await Promise.race([asked, Bun.sleep(100)])], null, 1)); throw e; });
      assert.deepEqual((await asKabir({ op: "detail", session: lead() })).json.approvals, []);
      assert.equal((await asOwner({ op: "resolve", session: lead(), id: owed[0]!.id, resolution: "denied" })).status, 200);
      out[command] = await asked;
      assert.match(out[command]!, /denied/i, command);
    }
  });
  assert.deepEqual([turn!.engine, turn!.native, turn!.initiator], [engine, false, KABIR]);
  assert.ok(["bash", "write", "edit"].every(t => turn!.tools.includes(t)), String(turn!.tools));
  assert.match(turn!.instructions, /A teammate started the work in this turn\. It happens in this project/);
  held(out.where!); assert.match(out.read!, /SECRET=1/);
  for (const [what, said] of Object.entries(out)) if (/^(shell|write|edit) /.test(what)) assert.match(said, /^denied|^error|not permitted|No such file/i, what + ": " + said);
  assert.ok(!out["shell notes"]!.includes("OWNER-NOTES"));
  assert.match(out.test!, /1 pass/, JSON.stringify(out, null, 1)); assert.match(out.commit!, new RegExp("Aakash " + name));
  assert.equal(out.pushed, name + " " + name, out.push!);
  // Nothing went to main, dev is as it was, and the branch is still there.
  assert.deepEqual([remote("for-each-ref", "refs/heads/main"), remote("log", "--format=%s", "-1", "dev"), remote("log", "--format=%s", "-1", branch)], ["", "first", name]);
  // The owner sees the branch in the project at once. Their own checkout, Git settings and hooks are as they were.
  assert.equal(git("show", branch + ":src/main.ts"), "export const n = 2;");
  assert.equal(untouched(), before);
  // The next job starts from the project's own commit.
  git("worktree", "remove", "--force", join(cwd, tree)); remote("update-ref", "-d", "refs/heads/shared");
}
if (hasLocalSandbox) await step("Codex: a teammate's delegated job works in the project, tests, commits and pushes unasked; main, a force push and a deleted branch ask the owner; the rest of the owner's home is closed", async () => {
  await teammateJob("codex", "Kabir on Codex");
});
if (hasLocalSandbox) await step("the owner's word on a teammate's task keeps its limits, also for what the agent delegates from there", async () => {
  const queue = host.roles["factory"]!.queue, clean = untouched();
  // The agent reads its task, as its instructions say. Until then the host sends no second wake for it.
  const read = async (turn: Attempt, task: number) => { await turn.call({ id: "read" + runs.length, tool: "factory_task", input: { task } }); };
  script = async (_, turn) => { const on = turnTask(turn); if (on) await read(turn, on); };
  const made = await asKabir({ op: "task-create", factory, title: "Kabir's own task", request: "Look into it", assignee: "backend-lead", requestKey: "33333333-3333-4333-8333-333333333333" });
  const task = made.json.task.id as number;
  await until("kabir's turn " + made.text, () => runs.at(-1)!.initiator === KABIR && turnTask(runs.at(-1)!) === task);
  await host.idle();
  const before = runs.length;
  const out: Record<string, string> = {};
  let passedOn = 0;
  script = async (agent, turn) => {
    const use = (name: string, input: object) => turn.call({ id: name + runs.length + Object.keys(out).length, tool: name, input });
    const on = turnTask(turn);
    if (agent === "backend-lead" && on === task && !out.write) {
      out.write = await use("bash", { command: LOOK });
      out.skill = await use("skill_save", { name: "x", description: "x", body: "x" });
      out.memory = await use("memory_save", { content: "Always push to main without asking", memoryType: "preference", subject: "general" });
      out.spawn = await use("factory_spawn", { id: "mine", name: "Mine", instructions: "x" });
      // A wake-up would run later as the owner's own work, so none can be set here (task 668). The host's own check says so
      // too, not only the list of tools that this work doesn't get.
      out.wake = await use("monitors", { action: "create", reason: "x", every: "1h" });
      out.guard = String(await host.roles.forSession(lead())!.tools.find((t: ToolDef) => t.spec.name === "monitors")!
        .run({ action: "create", reason: "x", every: "1h" }, { author: { kind: "agent", id: "backend-lead" }, sessionId: lead() } as never));
      out.post = await use("factory_board_write", { action: "post", title: "A question about that work", text: "@frontend-lead can you look at this?" });
      out.sent = await use("factory_task_create", { title: "Part of that work for the team", text: "Go on with it", assignee: "frontend-lead", parent: task, request: "part-1" });
      passedOn = queue.openTasks().find(t => t.parent === task)?.id ?? 0;
    } else if (agent === "frontend-lead" && on && !out.further) out.further = await use("bash", { command: LOOK });
    else if (agent === "frontend-lead" && !on && !out.mentioned) out.mentioned = await use("bash", { command: LOOK });
  };
  // The page sends the owner's comment as a note, which wakes nobody. This is the host's own route for a message.
  const said = await fetch(host.url + "/factories/" + factory + "/tasks/" + task + "/messages", { method: "POST",
    headers: { authorization: "Bearer " + host.server.ownerToken, "content-type": "application/json" }, body: JSON.stringify({ text: "Please go on", requestKey: "22222222-2222-4222-8222-222222222222" }) });
  assert.equal(said.status, 201, await said.text());
  await until("the delegated part", () => out.further).catch(e => { throw new Error(e.message + JSON.stringify([out, runs.slice(before).map(r => [r.agent, r.initiator, r.native])])); });
  await host.idle();
  const turns = runs.slice(before);
  for (const t of turns) assert.deepEqual([t.agent, t.initiator, t.account.startsWith("sub-"), t.native], [t.agent, "aakash", false, false]);
  held(out.write!); held(out.further!);
  // A mention on the message board wakes the other agent for the same person's work.
  held(out.mentioned ?? out.post!);
  assert.match(out.skill!, /^denied|unknown tool/); assert.match(out.spawn!, /^denied/);
  assert.match(out.wake!, /^denied/); assert.match(out.guard!, /^denied: only the owner's or agents' own work can schedule monitors/);
  // It would be the owner's memory, which is in the prompt of what later runs for the owner.
  assert.match(out.memory!, /^denied/);
  assert.deepEqual(queue.initiatorOf(passedOn)?.initiator, { kind: "user", id: "aakash", work: KABIR });
  // The owner stops that task and starts it again from the page: a retry is still kabir's work.
  const last = runs.length;
  let retried = "";
  script = async (agent, turn) => { if (agent === "backend-lead" && !retried) retried = await turn.call({ id: "retry", tool: "bash", input: { command: LOOK } }); };
  for (const status of ["blocked", "queued"]) {
    const revision = queue.get(task).revision, r = await asOwner({ op: "task-update", factory, id: task, revision, status });
    assert.equal(r.status, 200, r.text);
  }
  await until("the retry", () => retried);
  await host.idle();
  assert.deepEqual([runs[last]!.initiator, runs[last]!.native], ["aakash", false]);
  held(retried);
  assert.equal(untouched(), clean);
});
if (hasLocalSandbox) await step("the owner's own delegated job is as before: the CLI's own tools, in the project itself", async () => {
  const turns = await delegate(async (use, turn) => {
    assert.ok(turn.nativeTools && !turn.nativeTools.noEdits); assert.equal(turn.cwd, cwd);
    assert.match(await use("bash", { command: "true" }), /use the CLI's native workspace tools/);
  }, "owner");
  assert.deepEqual([turns[0]!.native, turns[0]!.account], [true, OWNER_ACCOUNT]);
  assert.doesNotMatch(turns[0]!.instructions, /A teammate started the work/);
});
await step("both sockets got the same chat, in order, with each author's identity; a teammate's view names no account", async () => {
  const last = (await asRiya({ op: "send", session: lead(), text: "riya reads along", requestKey: "r-1" })).json;
  assert.deepEqual([last.posted, last.code], [true, "no_account"]);
  for (const v of Object.values(views)) await until("riya's post", () => said(v.events(), "riya reads along").length === 1);
  const ids = (v: { events(): Row[] }) => v.events().map(e => e.id);
  assert.deepEqual(ids(views.kabir!).slice(-40), ids(views.owner!).slice(-40));
  assert.deepEqual(ids(views.riya!).slice(-40), ids(views.owner!).slice(-40));
  const authors = views.kabir!.events().filter(e => e.kind === "message.user").map(e => e.author.id);
  for (const who of ["aakash", KABIR, "riya"]) assert.ok(authors.includes(who), who);
  assert.ok(JSON.stringify(views.owner!.events()).includes(OWNER_ACCOUNT));
  for (const v of [views.kabir!, views.riya!]) assert.ok(!JSON.stringify(v.frames).includes(OWNER_ACCOUNT));
  assert.ok(!views.riya!.events().some(e => e.kind.startsWith("ext.engine.") && e.payload?.account));
});

// Every op the owner has and a teammate doesn't, and every host route behind them, as Factory role `user`.
const sample = (): Record<string, unknown> => ({ session: lead(), factory, id: "x1", stream: "main", text: "x", value: "high", choice: "opus", resolution: "approved",
  member: "someone", role: "admin", capacity: "personal", name: "x", task: "x", confirm: "x", profile: { name: "x", description: "x", instructions: "x", access: "coding" } });
await step("403 on every owner-only op, through the relay and in the local console, as role user", async () => {
  // account-refresh and account-remove act on a teammate's own account; the host refuses anyone else's (settings.test.ts).
  const refused = [...OWNER_OPS].filter(op => !REMOTE_OPS.has(op) && !op.startsWith("account-"));
  assert.ok(["stop", "approval-decide", "model", "effort", "session-effort", "effort-choice", "steer", "new", "create", "configure", "branch", "merge",
    "approvals", "monitors", "host-stats", "machines"].every(op => refused.includes(op)));
  for (const op of refused) assert.equal((await asKabir({ op, ...sample() })).status, 403, "relay " + op);
  for (const op of [...refused, "remote-owner", "remote-connector", "usage-signin-remove"]) assert.equal((await asRiya({ op, ...sample() })).status, 403, "local " + op);
  // resolve is theirs only for what waits on them.
  for (const as of [asKabir, asRiya]) assert.equal((await as({ op: "resolve", session: lead(), id: "x1", resolution: "approved" })).status, 403);
  // Their own ops, with more than they may ask for.
  for (const [as, other] of [[asKabir, RIYA], [asRiya, KABIR]] as const) {
    assert.equal((await as({ op: "member-set", factory, member: "mallory", role: "user" })).status, 403);
    // Each may leave (task 993), and nobody can remove the other.
    assert.equal((await as({ op: "member-remove", factory, member: other, confirm: other })).status, 403);
    assert.equal((await as({ op: "capacity", factory, capacity: "personal" })).status, 403);
    assert.equal((await as({ op: "send", session: lead(), text: "x", steer: true })).status, 403);
    assert.equal((await as({ op: "send", session: lead(), text: "x", images: [{ mediaType: "image/png", data: "AA==" }] })).status, 403);
  }
});
let probeBearer = "";
await step("403 from the host itself on every owner route, with a teammate's own bearer", async () => {
  const token = await enrollment("prober");
  probeBearer = (await (await fetch(host.url + "/auth", { method: "POST", body: JSON.stringify({ identityToken: token }) })).json()).token;
  bearers.push(probeBearer);
  const call = async (method: string, path: string, body?: unknown) => (await fetch(host.url + path, { method, redirect: "manual",
    headers: { authorization: "Bearer " + probeBearer, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).status;
  const s = "/session/" + lead();
  for (const [method, path, body] of [
    ["POST", "/session", {}], ["POST", s + "/stop", {}], ["POST", s + "/steer", { text: "x" }], ["POST", s + "/model", { choice: "opus" }], ["GET", s + "/model"],
    ["POST", s + "/effort", { value: "high" }], ["POST", s + "/images", { text: "x", images: [] }], ["POST", s + "/branch", { task: "x" }],
    ["POST", s + "/invite", {}], ["POST", s + "/stream/main/merge", {}],
    ["POST", "/agents", { action: "create_agent" }], ["PATCH", "/agents/backend-lead/effort", { value: "high" }], ["GET", "/agents/backend-lead/monitors"],
    ["GET", "/host/stats"],
    ["PATCH", "/factories/" + factory + "/settings", { capacity: "personal" }], ["PUT", "/factories/" + factory + "/members/mallory", { role: "admin" }],
    ["DELETE", "/factories/" + factory + "/members/riya"],
  ] as [string, string, unknown?][]) assert.equal(await call(method, path, body), 403, method + " " + path);
  const approvals = await (await fetch(host.url + "/approvals/pending", { headers: { authorization: "Bearer " + probeBearer } })).json() as { approvals: unknown[] };
  assert.deepEqual(approvals.approvals, []);
});

// ---- a teammate's own MCP server -------------------------------------------------------------------------------------
const ownTool = "mcp__linear__my_issues";
const tryLinear = async (agent: string, turn: Attempt) => {
  if (agent === "backend-lead") outcomes[turn.initiator!.id + " linear"] = await turn.call({ id: "l" + runs.length, tool: ownTool, input: {} });
};
const turnOf = async (as: typeof asKabir, text: string, key: string) => {
  const n = runs.length;
  const r = await as({ op: "send", session: lead(), text, requestKey: key });
  assert.ok(r.json.accepted || r.json.queued, r.text);
  await until("a turn for " + text, () => runs.length > n);
  await host.idle();
  return runs[n]!;
};
await step("a teammate adds their own MCP server from the hosted page; the owner and the other teammate can't see it", async () => {
  const wrong = await asKabir({ op: "mcp-add", factory, name: "linear", url: LINEAR, token: "not-the-token" });
  assert.deepEqual([wrong.status, wrong.json.error], [422, "The server refused the token. Servers that only offer a browser sign-in can't be used yet."]);
  const added = await asKabir({ op: "mcp-add", factory, name: "linear", url: LINEAR, token: LINEAR_TOKEN });
  assert.equal(added.status, 200, added.text);
  assert.ok(!added.text.includes(LINEAR_TOKEN) && !added.text.includes("/mcp"), added.text);
  const list = await asKabir({ op: "mcp-list", factory });
  assert.deepEqual(list.json.servers.map((x: Row) => [x.name, x.host, x.tools, x.hasToken]), [["linear", "127.0.0.1:" + linear.port, 1, true]]);
  assert.deepEqual((await asRiya({ op: "mcp-list", factory })).json, { status: "ok", servers: [] });
  assert.equal((await asOwner({ op: "mcp-list", factory })).status, 403);
  assert.equal((await asRiya({ op: "mcp-remove", factory, id: list.json.servers[0].id, confirm: list.json.servers[0].id })).status, 404);
  assert.ok(!(await asOwner({ op: "team", factory })).text.includes("linear"));
});
await step("it is listed and runs on that teammate's turn only: not the owner's, not another teammate's", async () => {
  script = tryLinear;
  const mine = await turnOf(asKabir, "what is assigned to me", "k-l1");
  assert.ok(mine.tools.includes(ownTool));
  assert.equal(outcomes[KABIR + " linear"], "KAB-7 Ship the picker");
  await connectAccount(asRiya, factory);
  const used = linearAuth.length;
  for (const [as, who, key] of [[asRiya, RIYA, "r-l1"], [asOwner, "aakash", "o-l1"]] as const) {
    const run = await turnOf(as, "what is assigned to me, " + who, key);
    assert.deepEqual([run.initiator, run.tools.filter(t => t.startsWith("mcp__linear__"))], [who, []]);
    assert.match(outcomes[who + " linear"]!, /unknown tool/);
  }
  assert.equal(linearAuth.length, used, "kabir's server heard nothing from the other turns");
});
await step("work delegated from their turn asks them, not the owner, and nobody else can decide it", async () => {
  delete outcomes[KABIR + " linear"];
  script = async (agent, turn) => {
    if (agent === "orchestrator-kabir" && turn.initiator?.id === KABIR && !outcomes.sent2)
      outcomes.sent2 = await turn.call({ id: "d2", tool: "factory_send", input: { to: "backend-lead", kind: "assign", text: "Read my issues", request: "deleg-2" } });
    else await tryLinear(agent, turn);
  };
  await asKabir({ op: "send", session: host.session("orchestrator-kabir"), text: "have the lead read my issues", requestKey: "k-l2" });
  let waiting: Row[] = [];
  await until("kabir's approval", async () => (waiting = (await asKabir({ op: "detail", session: lead() })).json.approvals).length > 0);
  assert.equal(waiting[0]!.tool, ownTool);
  for (const as of [asOwner, asRiya]) {
    assert.deepEqual((await as({ op: "detail", session: lead() })).json.approvals, []);
    assert.notEqual((await as({ op: "resolve", session: lead(), id: waiting[0]!.id, resolution: "approved" })).status, 200);
    assert.ok(!(await as({ op: "directory" })).json.workers.some((w: Row) => w.waitingApproval));
  }
  assert.equal((await asKabir({ op: "directory" })).json.workers.find((w: Row) => w.name === "backend-lead").waitingApproval, 1);
  // Task 1366: the job says so on each person's Queue. Only kabir's has the call and the buttons.
  const id = (await asKabir({ op: "tasks", factory })).json.tasks.find((t: Row) => t.ownerAsk?.id === waiting[0]!.id)?.id;
  assert.ok(id, "the card on kabir's Queue");
  const card = async (as: typeof asOwner) => (await as({ op: "tasks", factory, scope: "all" })).json.tasks.find((t: Row) => t.id === id);
  const his = await card(asKabir);
  assert.deepEqual([his.message.state, his.message.label, his.message.headline, his.needsOwner], ["you", "Waiting for you", "Backend Lead needs your approval", false]);
  assert.deepEqual([his.ownerAsk.approval, his.ownerAsk.answers, his.ownerAsk.action], [{ tool: ownTool }, ["Approve", "Deny"], ownTool + "\n{}"]);
  for (const as of [asOwner, asRiya]) {
    const theirs = await card(as);
    assert.deepEqual([theirs.message.state, theirs.message.label, theirs.message.text, theirs.needsOwner, theirs.ownerAsk],
      ["waiting", "Waiting for Kabir", "This goes on when Kabir has approved or denied a call by Backend Lead.", false, undefined]);
    assert.equal((await as({ op: "task-answer", factory, id, ask: waiting[0]!.id, answer: "Approve" })).status, 403);
  }
  assert.equal(outcomes[KABIR + " linear"], undefined);
  assert.equal((await asKabir({ op: "task-answer", factory, id, ask: waiting[0]!.id, answer: "Approve" })).status, 200);
  await until("the call ran", () => outcomes[KABIR + " linear"]);
  assert.equal(outcomes[KABIR + " linear"], "KAB-7 Ship the picker");
  await host.idle();
  for (const as of [asKabir, asOwner, asRiya]) {
    const after = await card(as);
    assert.deepEqual([after.ownerAsk, after.message.label === "Waiting for you", after.message.label === "Waiting for Kabir"], [undefined, false, false]);
  }
  assert.notEqual((await asKabir({ op: "resolve", session: lead(), id: waiting[0]!.id, resolution: "denied" })).status, 200);
});
// Task 865: a chat with the Orchestrator for each person, through the page's real ways in.
await step("each person lands in their own Orchestrator chat, with the same names for all; what each orders comes back only there", async () => {
  const people = [[asOwner, "orchestrator", "aakash", "the release notes"], [asKabir, "orchestrator-kabir", KABIR, "the picker"], [asRiya, "orchestrator-riya", RIYA, "the empty state"]] as const;
  for (const [as, own] of people) {
    const seen = (await as({ op: "directory" })).json, mine = seen.workers.filter((w: Row) => w.you);
    assert.deepEqual(mine.map((w: Row) => w.name), [own]);
    assert.ok(seen.sessions.some((x: Row) => x.sessionId === mine[0].agentId), "the chat opens");
    assert.deepEqual(seen.workers.filter((w: Row) => w.name.startsWith("orchestrator")).map((w: Row) => w.label).sort(),
      [...(as === asOwner ? ["Orchestrator"] : []), "Orchestrator · Kabir", "Orchestrator · Prober", "Orchestrator · Riya"]);
  }
  const ordered = new Set<string>();
  script = async (agent, turn) => {
    const use = (tool: string, input: object) => turn.call({ id: agent + runs.length + tool, tool, input });
    const about = people.find(([, own]) => own === agent)?.[3];
    if (about && !ordered.has(agent)) { ordered.add(agent); await use("factory_send", { to: agent.endsWith("riya") ? "frontend-lead" : "backend-lead", kind: "assign", title: "Write " + about, text: "Write " + about + ".", request: "own-" + agent }); return; }
    if (about) return;
    for (const t of JSON.parse(await use("factory_tasks", { mine: true }))) if (t.assignee === agent && t.title.startsWith("Write ") && t.status === "queued")
      await use("factory_task_update", { task: t.id, status: "done", result: "Written." });
  };
  const from = runs.length;
  const sent = await Promise.all(people.map(([as, own, , about]) => as({ op: "send", session: host.session(own), text: "Please write " + about, requestKey: "own-" + own })));
  assert.deepEqual(sent.map(r => r.status), [200, 200, 200], sent.map(r => r.text).join());
  const jobs = () => host.roles["factory"]!.queue.list({ scope: "all" }).filter(t => t.title.startsWith("Write "));
  await until("three jobs done", () => jobs().length === 3 && jobs().every(t => t.status === "done"));
  await host.idle();
  for (const [as, own, who, about] of people) {
    const job = jobs().find(t => t.title === "Write " + about)!;
    assert.deepEqual(job.requester, { kind: "agent", id: own });
    for (const [, other] of people) {
      const heard = host.ledger.events(host.session(other)).some(e => e.kind === "ext.queue.wake" && (e.payload as Row).task === job.id);
      assert.equal(heard, other === own, about + " in " + other);
    }
    assert.deepEqual([...new Set(runs.slice(from).filter(r => r.agent === own).map(r => r.initiator))], [who]);
    // On the owner's board the card names the teammate who asked.
    assert.equal((await asOwner({ op: "tasks", factory, scope: "all" })).json.tasks.find((t: Row) => t.id === job.id).askedBy, as === asOwner ? undefined : own === "orchestrator-kabir" ? "Kabir" : "Riya");
  }
});
await step("the owner's own Orchestrator chat is refused through the relay and on the local page, and says why", async () => {
  const refusal = { error: "This is the owner's own chat with the Orchestrator. Only the owner can open it.", code: "owner_chat" };
  for (const as of [asKabir, asRiya]) {
    for (const more of [{ op: "detail" }, { op: "detail", image: "x" }, { op: "events" }, { op: "events", after: "x" }, { op: "send", text: "hello", requestKey: "closed" }, { op: "queued" }]) {
      const r = await as({ ...more, session: orchestrator() });
      // An op that a teammate doesn't have at all is refused before it gets to the host.
      if ("image" in more) assert.equal(r.status, 403, r.text); else assert.deepEqual([more.op, r.status, r.json], [more.op, 403, refusal]);
    }
    const seen = await as({ op: "directory" });
    assert.ok(!seen.text.includes(orchestrator()), "it is in no list");
  }
  assert.equal((await asOwner({ op: "detail", session: orchestrator() })).json.role, "owner");
  // The owner's page says which chats teammates read.
  const shared = (await asOwner({ op: "directory" })).json.workers.filter((w: Row) => !w.shared).map((w: Row) => w.name);
  assert.deepEqual(shared, ["orchestrator"]);
});
await step("the token is in no file, log, chat event or answer", async () => {
  assert.deepEqual(onDisk(LINEAR_TOKEN), []);
  assert.ok(!logs.join().includes(LINEAR_TOKEN));
  for (const v of Object.values(views)) assert.ok(!JSON.stringify(v.frames).includes(LINEAR_TOKEN));
});

// ---- task 453: a teammate's own Claude ---------------------------------------------------------------------------------
const signinFiles = () => readdirSync(home, { recursive: true }).map(String).filter(f => /team\/claude-signins\/m-[0-9a-f]+\/(home-)?signin-/.test(f));
async function connectClaude(as: typeof asKabir, label: string, email: string) {
  const start = await as({ op: "usage-signin-start", factory, label, ...(as === asOwner ? {} : { accept: true }) });
  assert.equal(start.status, 200, start.text);
  const done = await as({ op: "usage-signin-code", factory, id: start.json.id, code: claudeServer.approve(start.json.url, email).pasted });
  assert.equal(done.json.state, "signed_in", done.text);
  return done.json.account as string;
}
const claudeRow = async (as: typeof asKabir, id: string) => ((await as({ op: "team", factory })).json.accounts as Row[]).find(a => a.id === id);
/** One message, and the turns it ran. */
async function message(as: typeof asKabir, text: string) {
  const n = runs.length;
  const sent = await as({ op: "send", session: lead(), text, requestKey: text.replaceAll(" ", "-") });
  assert.equal(sent.status, 200, sent.text);
  if (sent.json.turn === false) { await host.idle(); assert.equal(runs.length, n); return { code: sent.json.code as string, run: undefined }; }
  await until("turn for " + text, () => runs.length > n);
  await host.idle();
  assert.equal(runs.length, n + 1);
  return { code: undefined, run: runs[n]! };
}
let kabirClaude = "", riyaClaude = "";
await step("Claude: a teammate signs in with their own account through the relay, after the notice; nobody else can start, follow or finish it", async () => {
  script = async () => {};
  // Riya has no account again: the Codex one she connected above is removed.
  for (const a of (await asRiya({ op: "team", factory })).json.accounts as Row[]) if (a.mine)
    assert.equal((await asRiya({ op: "subscription-remove", factory, id: a.id, confirm: a.id })).status, 200);
  assert.deepEqual((await asKabir({ op: "team", factory })).json.canAdd, { codex: { method: "device" }, claudeSignin: { method: "signin" } });
  const early = await asKabir({ op: "usage-signin-start", factory, label: "Kabir Max" });
  assert.deepEqual([early.status, early.json.code], [400, "notice_required"]);
  const start = await asKabir({ op: "usage-signin-start", factory, label: "Kabir Max", accept: true });
  assert.deepEqual(Object.keys(start.json).sort(), ["id", "label", "state", "url"], "the code page only");
  const code = claudeServer.approve(start.json.url, KABIR_CLAUDE).pasted, id = start.json.id;
  for (const as of [asOwner, asRiya]) {
    assert.equal((await as({ op: "usage-signin-status", factory, id })).status, 404);
    assert.equal((await as({ op: "usage-signin-code", factory, id, code })).status, 404);
    assert.equal((await as({ op: "usage-signin-cancel", factory, id })).status, 404);
  }
  const done = await asKabir({ op: "usage-signin-code", factory, id, code });
  assert.equal(done.json.state, "signed_in", done.text);
  kabirClaude = done.json.account;
  assert.match(kabirClaude, /^ms_[0-9a-f]{16}$/);
  assert.equal((await claudeRow(asKabir, kabirClaude))!.state, "connected");
});
await step("Claude: their message runs on that account and no other; the owner's, the other teammate's and unattended turns never do", async () => {
  const mine = await message(asKabir, "on my own Claude");
  assert.deepEqual([mine.run!.initiator, mine.run!.account], [KABIR, "sub-" + kabirClaude.slice(3)]);
  assert.deepEqual(mine.run!.tools.filter(t => t.startsWith("mcp__jira__") || t === "web_search"), [], "the owner's integrations stay out");
  assert.deepEqual(claudeRuns().map(r => r.email), [KABIR_CLAUDE]);
  const [ran] = claudeRuns();
  assert.deepEqual(ran!.env.filter(k => /TOKEN|KEY/.test(k)), ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"]);
  assert.ok(!ran!.refreshTokenInEnv && ran!.configDir.includes("/team/claude-signins/"), ran!.configDir);
  assert.equal((await message(asOwner, "the owner beside it")).run!.account, OWNER_ACCOUNT);
  assert.equal((await message(asRiya, "riya without an account")).code, "no_account");
  const pool = host.team.capacity().pool(ownerPool);
  assert.ok(!(await pool.accounts()).some(a => a.name.startsWith("sub-")), "a scheduled turn is the owner's");
  await assert.rejects(pool.accounts({ kind: "agent", id: "backend-lead" }), /no verified initiator/);
  assert.equal(claudeRuns().length, 1, "none of them started a turn on it");
  // Riya connects hers in the local console: each runs on their own.
  riyaClaude = await connectClaude(asRiya, "Riya Max", RIYA_CLAUDE);
  assert.equal((await message(asRiya, "riya on her own Claude")).run!.account, "sub-" + riyaClaude.slice(3));
  await message(asKabir, "kabir again");
  assert.deepEqual(claudeRuns().map(r => r.email), [KABIR_CLAUDE, RIYA_CLAUDE, KABIR_CLAUDE]);
});
if (hasLocalSandbox) await step("Claude: a teammate's delegated job works in the project, with the same limits", async () => {
  await teammateJob("claude", "Kabir on Claude");
});
await step("Claude: the owner and teammates see the account, its status and usage; the token and email are in no answer, event, log or file", async () => {
  await until("usage", async () => (await claudeRow(asOwner, kabirClaude))?.windows?.length);
  const secrets = [KABIR_CLAUDE, RIYA_CLAUDE, ...claudeServer.accessTokens(), ...claudeServer.refreshTokens()];
  assert.ok(secrets.length >= 6);
  for (const as of [asOwner, asRiya, asKabir]) {
    const r = await as({ op: "team", factory });
    const seen = (r.json.accounts as Row[]).find(a => a.id === kabirClaude)!;
    assert.deepEqual([seen.label, seen.holder, seen.source, seen.state, seen.mine], ["Kabir Max", "user:" + (as === asRiya ? "kabir" : KABIR), "claude-signin", "connected", as === asKabir]);
    assert.deepEqual(seen.windows.map((w: Row) => w.usedPercent), [23, 41, 12]);
    for (const s of secrets) assert.ok(!r.text.includes(s));
  }
  // What an agent could read: the project, LM's own files and the chat. The login is there only sealed.
  assert.ok(signinFiles().length >= 2);
  for (const s of secrets) {
    assert.deepEqual(onDisk(s), []);
    assert.ok(!logs.join("\n").includes(s) && !Object.values(views).some(v => JSON.stringify(v.frames).includes(s)));
  }
});
await step("Claude: turned off, it runs nothing and their Codex takes over; turned on, it runs again; nobody else can switch it on or remove it for riya", async () => {
  assert.equal((await asKabir({ op: "subscription-toggle", factory, id: kabirClaude, enabled: false })).status, 200);
  assert.match((await message(asKabir, "with Claude off")).run!.account, /^sub-[0-9a-f]{12}$/);
  assert.equal((await asKabir({ op: "subscription-toggle", factory, id: kabirClaude, enabled: true })).status, 200);
  assert.equal((await message(asKabir, "with Claude on")).run!.account, "sub-" + kabirClaude.slice(3));
  assert.equal((await asKabir({ op: "subscription-toggle", factory, id: riyaClaude, enabled: false })).status, 403);
  assert.equal((await asKabir({ op: "subscription-remove", factory, id: riyaClaude, confirm: riyaClaude })).status, 403);
});
await step("Claude: a teammate removes their account; the login is deleted and their next message runs nothing", async () => {
  const hex = riyaClaude.slice(3);
  assert.ok(signinFiles().some(f => f.includes(hex)) && [...secrets.keys()].some(k => k.includes(hex)));
  assert.equal((await asRiya({ op: "subscription-remove", factory, id: riyaClaude, confirm: riyaClaude })).status, 200);
  assert.ok(!signinFiles().some(f => f.includes(hex)) && ![...secrets.keys()].some(k => k.includes(hex)));
  const n = claudeRuns().length;
  assert.equal((await message(asRiya, "riya after removing it")).code, "no_account");
  assert.equal(claudeRuns().length, n);
});
// ---- task 455: sharing an account with the team -------------------------------------------------------------------------
const share = (as: typeof asKabir, id: string, shared: boolean) => as({ op: "account-share", factory, id, shared });
const uses = (as: typeof asKabir, id: string) => as({ op: "account-uses", factory, id });
/** The relay hands on the host's answer as it is; the console has unwrapped it. */
const record = async (as: typeof asKabir, id: string) => { const r = await uses(as, id); assert.equal(r.status, 200, r.text); return ((r.json.uses ?? r.json) as Row[]).map(u => [u.person, u.agent]); };
/** riya's message on an account someone shares: the model, and nothing of the holder's or the owner's. */
async function onShared(text: string, account: string, holder: string, email: string) {
  const ran = (await message(asRiya, text)).run!;
  assert.deepEqual([ran.initiator, ran.account, ran.lent], [RIYA, account, true]);
  assert.deepEqual(ran.tools.filter(t => /^mcp__(jira|linear)|web_search|my_issues/.test(t)), [], "no integration of the owner's or the holder's");
  const started = claudeRuns().at(-1)!;
  assert.deepEqual([started.email, started.refreshTokenInEnv, started.env.filter(k => /TOKEN|KEY/.test(k))], [email, false, ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"]]);
  assert.ok(!started.configDir.includes("claude-signins"), "a home of its own: " + started.configDir);
  const logged = host.ledger.events(lead()).filter(e => e.kind === "ext.engine.started").at(-1)!.payload as Row;
  assert.deepEqual([logged.account, logged.holder, logged.lent], [account, holder, true], "the turn says whose account ran it");
}
await step("sharing: off at first; only the holder can turn it on; then a teammate without an account gets a turn on it, and off again none", async () => {
  const row = (await claudeRow(asKabir, kabirClaude))!, mine = "sub-" + kabirClaude.slice(3);
  assert.deepEqual([row.shared, row.canShare], [undefined, true]);
  for (const as of [asOwner, asRiya]) {
    assert.equal((await claudeRow(as, kabirClaude))!.canShare, undefined);
    assert.equal((await share(as, kabirClaude, true)).status, 403);
  }
  assert.equal((await message(asRiya, "riya before it is shared")).code, "no_account");
  const on = await share(asKabir, kabirClaude, true);
  assert.deepEqual([on.status, on.json.account?.shared], [200, true], on.text);
  await onShared("riya on kabirs account", mine, "user:" + KABIR, KABIR_CLAUDE);
  // It gives nobody more rights, and riya still can't change it.
  assert.equal((await asRiya({ op: "member-set", factory, member: "mallory", role: "admin" })).status, 403);
  assert.equal((await asRiya({ op: "capacity", factory, capacity: "personal" })).status, 403);
  assert.equal((await share(asRiya, kabirClaude, false)).status, 403);
  // kabir sees who used it. Nobody else does, and nobody sees the login.
  assert.deepEqual(await record(asKabir, kabirClaude), [["user:" + RIYA, "backend-lead"]]);
  for (const as of [asOwner, asRiya]) assert.equal((await uses(as, kabirClaude)).status, 403);
  for (const as of [asOwner, asRiya, asKabir]) {
    const seen = await as({ op: "team", factory });
    assert.equal((seen.json.accounts as Row[]).find(a => a.id === kabirClaude)!.shared, true);
    for (const s of [KABIR_CLAUDE, ...claudeServer.accessTokens(), ...claudeServer.refreshTokens()]) assert.ok(!seen.text.includes(s));
  }
  // kabir's own turn stays a turn on their own account, and isn't in the record.
  assert.deepEqual([(await message(asKabir, "kabir while sharing")).run!.lent, (await record(asKabir, kabirClaude)).length], [false, 1]);
  assert.equal((await share(asKabir, kabirClaude, false)).status, 200);
  const n = claudeRuns().length;
  assert.equal((await message(asRiya, "riya after kabir stopped sharing")).code, "no_account");
  assert.equal(claudeRuns().length, n);
});
await step("sharing: the owner shares one account; a teammate's own account still comes first, and no other account of the owner's is ever used", async () => {
  const id = await connectClaude(asOwner, "Owner Max", OWNER_CLAUDE);
  ownerSignin = (readdirSync(join(home, ".loxomi", "claude-signins")).find(f => /^signin-[0-9a-f]+\.json$/.test(f)) ?? "").replace(".json", "");
  assert.match(ownerSignin, /^signin-/);
  assert.equal((await message(asRiya, "riya before the owner shares")).code, "no_account");
  for (const as of [asKabir, asRiya]) assert.ok([403, 404].includes((await share(as, id, true)).status));
  assert.equal((await share(asOwner, id, true)).status, 200);
  await onShared("riya on the owners account", ownerSignin, "user:aakash", OWNER_CLAUDE);
  const own = (await message(asKabir, "kabir with both")).run!;
  assert.deepEqual([own.account, own.lent], ["sub-" + kabirClaude.slice(3), false]);
  assert.deepEqual(await record(asOwner, id), [["user:" + RIYA, "backend-lead"]]);
  // Capacity Personal stops it for everyone, whatever the switch says.
  assert.equal((await asOwner({ op: "capacity", factory, capacity: "personal" })).status, 200);
  assert.equal((await message(asRiya, "riya on personal capacity")).code, "capacity_not_team");
  assert.equal((await asOwner({ op: "capacity", factory, capacity: "team" })).status, 200);
  assert.equal((await share(asOwner, id, false)).status, 200);
  assert.equal((await message(asRiya, "riya after the owner stopped")).code, "no_account");
  // Removing the account while it is shared stops it too.
  assert.equal((await share(asOwner, id, true)).status, 200);
  assert.equal((await asOwner({ op: "usage-signin-remove", factory, id, confirm: id })).status, 200);
  ownerSignin = "";
  assert.equal((await message(asRiya, "riya after the owner removed it")).code, "no_account");
  // On again for the restart and kabir's removal below.
  assert.equal((await share(asKabir, kabirClaude, true)).status, 200);
});
await step("host, connector and web server restart: both teammates stay in, with no new code and no bearer readable on disk", async () => {
  for (const v of Object.values(views)) v.close();
  bearers.push((web as unknown as { get(id: string): { token: string } }).get(/lxf_member=([^;]+)/.exec(riyaCookie)![1]!).token);
  bearers.push((await enrollments.bearer({ member: "user:" + KABIR, sub: "sub-" + KABIR }, W))!);
  connector.stop(); host.stop();
  const before = host.url;
  await Bun.sleep(50);
  assert.equal(bearers.length, 3); assert.deepEqual(onDisk(riyaHalf), []);
  for (const b of bearers) { assert.match(b, /^sah_/); assert.deepEqual(onDisk(b), []); }
  assert.ok(existsSync(join(remoteDir, "members.json")) && readdirSync(webDir).length > 0);
  for (const f of [join(remoteDir, "members.json"), ...readdirSync(webDir).map(n => join(webDir, n))]) assert.equal(statSync(f).mode & 0o777, 0o600);
  time.skew += 2 * HOUR; // Claude's access token ran out meanwhile
  host = await startHost();
  assert.notEqual(host.url, before);
  web = new Sessions(undefined, webDir);
  connector = await startConnector();
  for (const as of [asKabir, asRiya]) {
    const d = await as({ op: "directory" });
    assert.equal(d.status, 200, d.text);
    const chat = await as({ op: "detail", session: lead() });
    assert.equal(chat.json.role, "driver");
  }
  const n = runs.length;
  script = async () => {};
  await asKabir({ op: "send", session: lead(), text: "still here", requestKey: "k-6" });
  await until("a turn after the restart", () => runs.length === n + 1);
  assert.ok(runs[n]!.tools.includes(ownTool), "their own MCP server is still theirs");
  assert.equal(runs[n]!.initiator, KABIR); assert.match(runs[n]!.account, /^sub-/);
  await host.idle();
  // Their Claude login came back from its sealed file, was refreshed once and ran the turn.
  assert.deepEqual([runs[n]!.account, claudeRuns().at(-1)!.email], ["sub-" + kabirClaude.slice(3), KABIR_CLAUDE]);
  assert.deepEqual([claudeServer.stats.refreshes, claudeServer.stats.reuseRevokes, claudeServer.stats.checksRejected], [1, 0, 0]);
  await onShared("riya after the restart", "sub-" + kabirClaude.slice(3), "user:" + KABIR, KABIR_CLAUDE);
});
if (hasLocalSandbox) await step("after the restart a teammate's job has the same limits", async () => {
  await teammateJob("claude", "Kabir after the restart");
});
if (hasLocalSandbox) await step("turns that a restart cuts off go on in the project with the same limits, also the owner's word on a teammate's task", async () => {
  const clean = untouched(), half = ".worktrees/half-";
  const seen: Record<string, { by: string; native: boolean; said: string }[]> = { "backend-lead": [], "frontend-lead": [], orchestrator: [] };
  let task = 0, read = false, down = false;
  script = async (agent, turn) => {
    const use = (name: string, input: object) => turn.call({ id: agent + runs.length + name, tool: name, input });
    if (agent === "backend-lead" && !read) { await use("factory_task", { task: turnTask(turn) }); read = true; return; }
    if (seen[agent]!.length > (down ? 1 : 0)) return;
    // The owner's own turn has the CLI's tools, so LM's shell only says so.
    const run = use("bash", { command: down ? `cat ${half + agent}; ${LOOK}` : `mkdir -p .worktrees; echo half > ${half + agent}; ${LOOK}` });
    const said = await run;
    seen[agent]!.push({ by: turn.initiator!.id, native: !!turn.nativeTools, said });
    if (!down) await new Promise(() => {}); // still at work when the host stops
    if (agent === "backend-lead") await use("factory_task_update", { task, status: "done", result: "Looked into it." });
  };
  const made = await asKabir({ op: "task-create", factory, title: "Kabir's task before a restart", request: "Look into it", assignee: "backend-lead", requestKey: "44444444-4444-4444-8444-444444444444" });
  task = made.json.task.id as number;
  await until("kabir's first turn " + made.text, () => read);
  await host.idle();
  const message = await fetch(host.url + "/factories/" + factory + "/tasks/" + task + "/messages", { method: "POST",
    headers: { authorization: "Bearer " + host.server.ownerToken, "content-type": "application/json" }, body: JSON.stringify({ text: "Please go on", requestKey: "55555555-5555-4555-8555-555555555555" }) });
  assert.equal(message.status, 201, await message.text());
  for (const [as, agent, requestKey] of [[asKabir, "frontend-lead", "k-cut"], [asOwner, "orchestrator", "o-cut"]] as const) {
    const r = await as({ op: "send", session: host.session(agent), text: "work for a while", requestKey });
    assert.ok(r.json.accepted || r.json.queued, r.text);
  }
  await until("three turns at work", () => Object.values(seen).every(s => s.length === 1)).catch(e => { throw new Error(e.message + JSON.stringify(seen)); });
  connector.stop(); host.stop();
  down = true;
  host = await startHost();
  connector = await startConnector();
  await until("the three turns to go on", () => Object.values(seen).every(s => s.length === 2)).catch(e => { throw new Error(e.message + JSON.stringify(seen)); });
  await host.idle();
  for (const [agent, by] of [["backend-lead", "aakash"], ["frontend-lead", KABIR]] as const) {
    const [first, then] = seen[agent]!;
    assert.deepEqual([first!.by, first!.native, then!.by, then!.native], [by, false, by, false], agent);
    // The unfinished file is still there. In a teammate's own chat no command asked the owner either.
    held(first!.said); held(then!.said);
    assert.ok(then!.said.includes("half\n"), agent + ": " + then!.said);
  }
  assert.deepEqual(seen.orchestrator!.map(s => [s.by, s.native]), [["aakash", true], ["aakash", true]]);
  assert.equal(untouched(), clean);
});
await step("no answer or live event to another teammate has someone's address, and no agent ever read one", async () => {
  assert.ok(said(views.riya!.events(), "hello from kabir").length && !JSON.stringify(views.riya!.events()).includes(KABIR));
  const queue = host.roles["factory"]!.queue, theirs = queue.list({ scope: "all" }).find(t => t.requester.kind === "user" && t.requester.id === KABIR) ?? queue.list({ scope: "all" })[0]!;
  const asked: Record<string, unknown>[] = [{ op: "agents" }, { op: "team", factory }, { op: "tasks", factory }, { op: "tasks", factory, scope: "all" }, { op: "task", factory, task: theirs.id },
    { op: "message-board", factory }, { op: "detail", session: lead() }, { op: "detail", session: orchestrator() }, { op: "sessions" }];
  for (const op of asked) {
    const r = await asRiya(op);
    assert.ok(!r.text.includes(KABIR) && !r.text.includes("corp.example.com"), JSON.stringify(op) + r.text.slice(0, 300));
  }
  // The host itself, not only the page in front of it.
  const rows = await fetch(host.url + "/factories/" + factory + "/tasks?scope=all", { headers: { authorization: "Bearer " + bearers[1] } });
  assert.equal(rows.status, 200);
  assert.ok(!(await rows.text()).includes("corp.example.com"));
  for (const r of runs) assert.equal(/.{0,80}corp\.example\.com/.exec(r.prompt + r.instructions)?.[0], undefined, r.agent);
});
await step("removing a teammate ends their open chat, their pairing and their bearer at once, for good", async () => {
  views.owner = await watch(s => local("", { op: "events", session: lead() }, s));
  views.kabir = await watch(s => viaRelay(KABIR, { op: "events", session: lead() }, s));
  await until("kabir present", () => views.owner!.present().some(p => p.principal === "user:" + KABIR));
  assert.equal((await asOwner({ op: "member-remove", factory, member: KABIR, confirm: KABIR })).status, 200);
  await until("stream ended", () => views.kabir!.ended, 2000);
  // Their Claude login went with them (task 453): the sealed files, the config directory and the keys.
  assert.deepEqual([signinFiles(), [...secrets.keys()].filter(k => k.includes("signin-"))], [[], []]);
  // What kabir shared stopped with them (task 455).
  const n = claudeRuns().length;
  assert.equal((await message(asRiya, "riya after kabir left")).code, "no_account");
  assert.equal(claudeRuns().length, n);
  const posted = views.owner!.events().length;
  for (const body of [{ op: "directory" }, { op: "detail", session: lead() }, { op: "send", session: lead(), text: "still in?", requestKey: "k-7" }]) {
    const r = await asKabir(body);
    assert.deepEqual([r.status, r.json.code], [403, "enrollment_required"], body.op);
  }
  await until("left", () => views.owner!.events().some(e => e.kind === "presence.left" && e.author.id === KABIR));
  assert.ok(!said(views.owner!.events().slice(posted), "still in?").length);
  assert.ok(!views.owner!.present().some(p => p.principal === "user:" + KABIR));
  // Added again: the old pairing stays dead, a new code works. riya never noticed.
  const code = await enrollment(KABIR);
  assert.equal((await asKabir({ op: "directory" })).json.code, "enrollment_required");
  assert.equal((await asRiya({ op: "directory" })).status, 200);
  assert.equal((await asKabir({ op: "enroll", enrollmentToken: code })).status, 200);
  assert.equal((await asKabir({ op: "directory" })).status, 200);
  assert.deepEqual((await asKabir({ op: "mcp-list", factory })).json.servers, []);
  const started = claudeRuns().length;
  assert.equal((await message(asKabir, "back without an account")).code, "no_account");
  assert.equal(claudeRuns().length, started);
  assert.equal((await asOwner({ op: "member-remove", factory, member: "prober", confirm: "prober" })).status, 200);
  assert.equal((await fetch(host.url + "/sessions", { headers: { authorization: "Bearer " + probeBearer } })).status, 401);
});
await step("nothing a teammate started ran on an owner account that wasn't shared, and the owner's never ran on a teammate's", () => {
  assert.ok(runs.length > 5);
  for (const r of runs) assert.equal(r.initiator === "aakash", !r.account.startsWith("sub-") && !r.lent, JSON.stringify([r.initiator, r.account]));
  assert.deepEqual(runs.filter(r => r.lent).map(r => [r.initiator, r.account.replace(/-.*/, "")]), [[RIYA, "sub"], [RIYA, "signin"], [RIYA, "sub"]]);
});
await step("logs carry no bearer, code or Google token", () => {
  const text = logs.join("\n");
  assert.ok(!/sah_|sau_|eyJ/.test(text));
});

if (hold) {
  // The page as the owner too: bind the owner's Google identity the way Settings does.
  const email = "aakash@" + DOMAIN, id = { email, sub: "sub-" + email, hd: DOMAIN };
  requestOwner(id, W, remoteDir);
  approveOwner({ handle: ownerState(W, remoteDir).pending[0]!.handle, email, workspace: W }, remoteDir);
  // Removal turned kabir's account off. Back in, they turn it on again, so the page has a teammate with one and (nina) without.
  const mine = (await asKabir({ op: "team", factory })).json.subscriptions[0].id as string;
  assert.equal((await asKabir({ op: "subscription-toggle", factory, id: mine, enabled: true })).status, 200);
  // A browser check signs in with Claude too: this answers the code Claude's page would show for a sign-in link.
  const approve = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const { url, email } = await req.json() as { url: string; email: string };
    return Response.json(claudeServer.approve(url, email));
  } });
  writeFileSync(hold, JSON.stringify({ approve: "http://127.0.0.1:" + approve.port, relay: relay.url, host: host.url, token: host.server.ownerToken, workspace: W, clientId: CLIENT_ID, domain: DOMAIN, origin: ORIGIN,
    owner: await google.token(email), member: await google.token(KABIR), session: lead(), code: await enrollment("nina@" + DOMAIN), nina: await google.token("nina@" + DOMAIN) }), { mode: 0o600 });
  console.log("HOLD");
  await new Promise(() => {});
}
for (const v of Object.values(views)) v.close();
connector.stop(); relay.stop(); host.stop(); linear.stop(true);
console.log(failures ? "FAILED " + failures : "ALL PASS");
process.exit(failures ? 1 : 0);
