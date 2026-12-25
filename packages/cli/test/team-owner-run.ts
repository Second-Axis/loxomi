// The owner's Mac for apps/desktop/test/team-e2e.ts (task 993), in a throwaway HOME: a real LM host with a Factory, the real relay and
// connector, and the team's page. Fakes: Google (packages/remote/test/fakeGoogle.ts), the model (a scripted adapter), the sign-ins of
// Claude (fakeClaudeOAuth.ts) and ChatGPT, and the secret store. Everything listens on 127.0.0.1 and nothing leaves this Mac.
//
//   HOME=<empty dir> bun packages/cli/test/team-owner-run.ts <info file>
//
// LM_REAL_GOOGLE=<remote.local.json of a deployment>: Google itself and that deployment's two clients in place of the stand-in, for a
// person who signs in with their own account. The invitation is for their address. Nothing but the sign-in and Google's keys leaves this Mac.
//
// The teammate's LM.app reaches the relay through a small proxy here, so the test can cut its network and nothing else. The
// info file has the address of the control server, which does what the owner does, and what goes wrong.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, coreTools, Ledger, LocalWorkspace, WorkspaceManager, type Adapter, type Pool, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { workspaceId } from "../src/agentStore";
import { factoryCommand } from "../src/factoryInit";
import { Roles } from "../src/roles";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { TeamStore, teamSettingsApi, type LoginClient } from "../src/teamCredentials";
import { relayConfig } from "../../remote/src/config";
import { Connector } from "../../remote/src/connector";
import { StoredEnrollments } from "../../remote/src/enrollment";
import { googleVerifier } from "../../remote/src/google";
import { memberDispatch, ownerDispatch } from "../../remote/src/ownerBridge";
import { Relay } from "../../remote/src/relay";
import { fakeGoogle } from "../../remote/test/fakeGoogle";
import { CLIENT_ID, DOMAIN } from "../../remote/test/fixtures";
import { remotesOf } from "../../../apps/factory-ui/lib/team/checkout";
import { encodeInvite } from "../../../apps/factory-ui/lib/team/invite";
import { FakeClaudeOAuth } from "./fakeClaudeOAuth";

const HOME = homedir(), infoFile = process.argv[2]!;
if (!infoFile || HOME === "/Users/" + userInfo().username || !(HOME + "/").includes(tmpdir().replace(/^\/private|\/$/g, ""))) { console.error("Set HOME to a throwaway directory, and give the info file."); process.exit(2); }

// ---------------------------------------------------------------- the project and its host
const cwd = join(HOME, "projects", "atlas"), root = join(HOME, ".loxomi");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "README.md"), "# Atlas\n\nThe team's project.\n");
const git = (...args: string[]) => { const p = Bun.spawnSync(["git", "-c", "user.name=lm-e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd, stdin: "ignore" }); if (p.exitCode) throw new Error("git " + args[0]); };
git("init", "-q", "-b", "main"); git("remote", "add", "origin", "https://github.com/acme/atlas.git"); git("add", "."); git("commit", "-qm", "Start");
await factoryCommand(["init", "--defaults", "--template", join(import.meta.dir, "../../core/test/fixtures/lead-team")], undefined, () => {}, { root, cwd });

const memoryKeys = () => {
  const map = new Map<string, string>(), at = (o: { service?: string; name: string }) => o.service + "|" + o.name;
  return { get: async (o: { name: string }) => map.get(at(o)) ?? null, set: async (o: { name: string; value: string }) => { map.set(at(o), o.value); },
    delete: async (o: { name: string }) => map.delete(at(o)) } as unknown as typeof Bun.secrets;
};
/** ChatGPT's device sign-in, approved by itself after a moment, so the code can be seen. */
class DeviceLogin implements LoginClient {
  async start(dir: string) {
    writeFileSync(join(dir, "auth.json"), "{}", { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Bun.sleep(1500).then(() => true) };
  }
  async probe(dir: string) { return { type: "chatgpt", email: "stub-" + basename(dir) + "@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" }; }
}
const claude = new FakeClaudeOAuth({ lifetimeMs: 3600_000 });
const owner: Principal = { kind: "user", id: "sam", name: "Sam" };
const ledger = new Ledger(join(root, "host.db")), roles = new Roles(ledger, cwd, root), scope = roles.teamScope()!;
const team = new TeamStore(scope.dir, scope.factory, owner, { keys: memoryKeys(), codex: new DeviceLogin(), remotes: () => remotesOf(cwd),
  memberClaude: { oauth: { ...claude.client(), authorizeUrl: "https://claude.ai/oauth/authorize" }, usage: { userAgent: () => "claude-code/2.1.357", env: {} } },
  mcp: { allowed: async () => {} }, jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents() });
roles.allowMembers(a => team.isMember(a), () => team.settings().capacity === "team", a => team.enginesFor(a).length > 0, () => team.joinedMembers());
const capacity = team.capacity(), pool: Pool = { async accounts() { return [{ provider: "claude", name: "sams-claude", tags: [] }]; }, limits() { return undefined; }, record() {} };
/** Whose account answered, as the test reads it. */
const turns: { agent: string; by: string; account: string }[] = [];
const server: HarnessServer = new HarnessServer({
  ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, identity: team.verifier(), grants: team.grants(), ...team.hooks(),
  factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(roles.taskHost()!, queueRole(roles.taskHost()!, team))), factoryId: team.factory,
  makeLoop(sessionId, l, broker, awaitApproval) {
    const role = roles.forSession(sessionId)!;
    const adapter: Adapter = { async run(turn) {
      const by = turn.initiator?.id.split("@")[0] ?? "nobody";
      turns.push({ agent: role.name, by, account: turn.account.name });
      await Bun.sleep(600);
      if (turn.wake) turn.inputChannel?.("synthetic");
      turn.text("Hi " + by + ", this is the Orchestrator on Sam's Mac. The login page is in review, and nothing waits for you.");
      return { outcome: "end", session: "native-" + turns.length };
    } };
    return new AgentLoop({ ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name }, owner,
      provider: new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: capacity.members, route: { preferred: "claude" },
        adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(pool) }),
      tools: [...role.tools, ...coreTools()], roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, onApprovalNeeded: awaitApproval,
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)), hostDir: cwd });
  },
});
team.onMemberRemoved(p => { server.revokePrincipal(p); roles.dropMemberJobs(p); roles.memberLeft(p); });
team.onMemberJoined(p => roles.memberJoined(p));
roles.knowPeople(() => team.people(who => server.isHere(who)), () => team.everyone());
const host = server.start();
ledger.subscribe(e => server.broadcast(e));
roles.bind(server, 0, false);
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(host.url + "/factories/" + scope.factory + path, { method, headers: { authorization: "Bearer " + server.ownerToken, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!res.ok) throw new Error(method + " " + path + " " + res.status + " " + await res.text());
  return await res.json() as Record<string, any>;
}
await api("PATCH", "/settings", { capacity: "team" });
const queue = roles.taskHost()!.queue, lead: Principal = { kind: "agent", id: "orchestrator" };
for (const [title, ownerText, change] of [
  ["Fix the login page", "People can sign in from Safari again.", { status: "in_progress", note: "Reproduced in Safari." }],
  ["Write the release notes", "The notes for version 2.4 are written.", undefined],
] as const) {
  const { id } = queue.create(lead, { title, text: title + ".", assignee: null, source: "agent", ownerText }).task;
  if (change) queue.update(lead, id, change);
}

// ---------------------------------------------------------------- the relay, the connector and the page
const W = workspaceId(cwd), SECRET = randomBytes(24).toString("hex"), remoteDir = join(root, "remote"), quiet = () => {};
mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
type Clients = { googleClientId: string; workspaceDomain: string; nativeClientId: string; nativeClientSecret: string };
const real = process.env.LM_REAL_GOOGLE ? JSON.parse(readFileSync(process.env.LM_REAL_GOOGLE, "utf8")) as Clients : undefined;
if (real && !(real.googleClientId && real.workspaceDomain && real.nativeClientId && real.nativeClientSecret)) throw new Error("These settings have no Google client for LM.app (packages/remote/scripts/mac-client.ts)");
const { googleClientId: WEB_CLIENT, workspaceDomain: TEAM_DOMAIN, nativeClientId: MAC_CLIENT, nativeClientSecret: MAC_SECRET } = real
  ?? { googleClientId: CLIENT_ID, workspaceDomain: DOMAIN, nativeClientId: "7-desktop.apps.googleusercontent.com", nativeClientSecret: "stand-in" };
const google = real ? undefined : await fakeGoogle({ clientId: MAC_CLIENT, secret: MAC_SECRET });
const verify = googleVerifier({ clientId: WEB_CLIENT, nativeClientId: MAC_CLIENT, domain: TEAM_DOMAIN, ...(google ? { fetchJwks: google.iss.jwks as never } : {}) });
let config: Record<string, unknown> = {};
const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new URL(req.url).pathname === "/config.js"
  ? new Response("window.LOXOMI_REMOTE = Object.freeze(" + JSON.stringify(config) + ");\n") : new Response("", { status: 404 }) });
const PAGE = "http://127.0.0.1:" + page.port;
const relay = new Relay({ config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: TEAM_DOMAIN, REMOTE_GOOGLE_CLIENT_ID: WEB_CLIENT, REMOTE_GOOGLE_NATIVE_CLIENT_ID: MAC_CLIENT, REMOTE_ALLOWED_ORIGIN: PAGE, PORT: "0",
  REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "atlas" }] }]) },
  { allowInsecureOrigin: true }), verify, log: quiet }).start();
const enrollments = new StoredEnrollments(remoteDir, { keys: memoryKeys() });
let connector: Connector | undefined;
const connect = async () => {
  connector = new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W], verify, allowInsecureRelay: true,
    credentials: enrollments, member: memberDispatch(), owner: ownerDispatch({ lookup: async () => ({ base: host.url, token: server.ownerToken }) }), ownerDir: remoteDir,
    baseFor: async () => host.url, ownerRecheckMs: 50, log: quiet });
  await connector.start();
};
await connect();

// What the teammate's Mac sees of the relay. off: no network there. newer: the factory needs a later LM.app.
let newer = false, off = false, cut = new AbortController();
const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
  // Bun can't refuse a connection and keep its port, so a cut line is an answer that breaks off.
  if (off) return new Response(new ReadableStream({ start(c) { c.error(new Error("cut")); } }));
  const url = new URL(req.url), headers = new Headers(req.headers), body = req.body ? await req.text() : undefined;
  headers.delete("host"); headers.delete("content-length"); headers.set("accept-encoding", "identity");
  const res = await fetch(relay.url + url.pathname, { method: req.method, headers, ...(body === undefined ? {} : { body }), signal: AbortSignal.any([req.signal, cut.signal]) });
  if (newer && body?.includes('"op":"session"')) return Response.json({ ...await res.json() as object, app: 99 }, { status: res.status });
  return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
} });
config = { relayUrl: "http://127.0.0.1:" + proxy.port, clientId: WEB_CLIENT, domain: TEAM_DOMAIN, nativeClientId: MAC_CLIENT, nativeClientSecret: MAC_SECRET };

/** The teammate's own MCP server. */
const mcp = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  if (req.method !== "POST") return new Response("", { status: 405 });
  const m = await req.json() as { id?: number; method: string };
  return m.id === undefined ? new Response("", { status: 202 }) : Response.json({ jsonrpc: "2.0", id: m.id,
    result: m.method === "initialize" ? { serverInfo: { name: "linear" } } : { tools: [{ name: "my_issues", description: "Issues assigned to me" }] } });
} });

// ---------------------------------------------------------------- what the test asks for
const member = (email: string) => "/members/" + encodeURIComponent(email);
const does: Record<string, (b: any) => unknown> = {
  async invite({ email }) {
    const known = team.isMember({ kind: "user", id: email });
    const r = await api("PUT", member(email), { role: "user", ...(known ? { reissue: true } : {}) });
    return { invite: encodeInvite({ page: PAGE, workspace: W, code: r.enrollmentToken, email }) };
  },
  remove: ({ email }) => api("DELETE", member(email), { confirm: email }),
  google: b => { Object.assign(google!.state, b); return {}; },
  endGoogle: () => { google!.endAll(); return {}; },
  /** Claude's own page: the person signs in there and gets a code to paste. */
  claude: ({ url, email }) => ({ code: claude.approve(url, email).pasted }),
  network: ({ up }) => { off = !up; if (off) { cut.abort(); cut = new AbortController(); } return {}; },
  newer: ({ on }) => { newer = on; return {}; },
  async mac({ up }) { if (up) await connect(); else { connector?.stop(); connector = undefined; } return {}; },
  state: async () => ({ ownersChat: roles.sessions.get("orchestrator"), turns, members: (await api("GET", "/team")).members, sessions: roles.sessions.size, workers: (roles.manage("list_agents", {}) as unknown[]).length,
    tasks: queue.list({ scope: "all" }).map(t => ({ title: t.title, by: t.requester.id })) }),
};
const control = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  try { const b = await req.json() as { do: string }; return Response.json(await does[b.do]!(b) ?? {}); }
  catch (e) { return Response.json({ error: String((e as Error).stack ?? e) }, { status: 500 }); }
} });
writeFileSync(infoFile, JSON.stringify({ control: "http://127.0.0.1:" + control.port, ...(google ? { google: google.endpoints } : {}), mcp: "http://127.0.0.1:" + mcp.port + "/mcp", domain: TEAM_DOMAIN, page: PAGE, cwd, host: host.url }), { mode: 0o600 });
console.log("The owner's Mac is ready.");
const end = () => { claude.stop(); connector?.stop(); relay.stop(); server.stop(); team.close(); ledger.close(); process.exit(0); };
process.on("SIGTERM", end); process.on("SIGINT", end);
