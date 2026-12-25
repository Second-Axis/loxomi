// The real host (Roles, the Queue, the team store and the HTTP server) with an owner and teammates on stand-in accounts,
// wired as main.ts wires it. The tests of tasks 865 and 874 share it. No provider is contacted.
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager, type Adapter, type Attempt, type Engine, type Limits, type Pool, type Principal, type ToolDef, type TurnFor } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { memberCapability } from "../src/memberMcps";
import { fakeChatgptLogin } from "./fixtures/fakeProviders";
import { opensWakes } from "./opensWakes";

const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
export const owner: Principal & { kind: "user" } = { kind: "user", id: "owner", name: "owner" };
export type Call = (tool: string, input: object) => Promise<any>;
export type Script = (agent: string, t: Attempt, call: Call) => Promise<void>;

function keys() {
  const map = new Map<string, string>();
  return {
    async get(o: { name: string }) { return map.get(o.name) ?? null; },
    async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); },
  } as unknown as typeof Bun.secrets;
}
const ownerPool: Pool = { async accounts() { return [{ provider: "codex", name: "owner-codex", tags: [] }]; }, limits() { return undefined; }, record() {} };
/** Until when the plan of this person's work on this account is used up. */
export type Full = (person: string, account: string) => number | undefined;

export type Own = (person: string, input: unknown) => string;
type Wire = (agent: string, t: Attempt) => ReturnType<Adapter["run"]>;
type More = { engine?: Engine; pool?: (pool: Pool) => Pool; full?: Full };
export type Host = Awaited<ReturnType<typeof host>>;
const homes = new Set<string>(), live = new Set<Host>();
/** For afterEach of the test file. */
export function cleanup() {
  for (const h of live) h.stop();
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes.clear();
}

/** wire: takes the turn on after the script, for a test that sends it through a real engine's adapter.
 *  own: the tools of a teammate's own MCP server, called "linear". Without it nobody has one.
 *  engine: whose accounts all stand-ins are. pool: what the engine gets instead of the team's pool.
 *  full: the engine refuses a turn of someone whose plan is used up. */
export async function host(script: Script, from?: { home: string; secrets: typeof Bun.secrets }, wire?: Wire, own?: Own, { engine: provider = "codex", pool: other = (p) => p, full }: More = {}) {
  const home = from?.home ?? mkdtempSync(join(tmpdir(), "lm-chats-")), cwd = join(home, "project"), secrets = from?.secrets ?? keys();
  homes.add(home);
  mkdirSync(cwd, { recursive: true });
  if (!from) await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { parallelWorkers: 12 });
  const scope = roles.teamScope()!;
  let probes = 0, logins = 0;
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: secrets, jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
    codex: {
      async start(dir: string) {
        writeFileSync(join(dir, "auth.json"), JSON.stringify(fakeChatgptLogin("member" + ++logins + "@example.test", { user: "user-" + logins })), { mode: 0o600 });
        return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) };
      },
      async probe() { return { type: "chatgpt", email: "member" + ++probes + "@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" }; },
    },
  });
  // As main.ts wires it.
  roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team", (a) => team.enginesFor(a).length > 0, () => team.joinedMembers());
  const capacity = team.capacity(), taskHost = roles.taskHost()!, used = new Map<string, Limits>();
  const teamPool = capacity.pool(full ? { ...ownerPool, limits: (name) => used.get(name), record: (name, l) => { used.set(name, l); } } : ownerPool);
  const pool = other({ accounts: async (author, initiator) => (await teamPool.accounts(author, initiator)).map((a) => ({ ...a, provider })),
    limits: (name) => teamPool.limits(name), record: (name, limits) => teamPool.record(name, limits), look: async (accounts) => teamPool.look?.(accounts) });
  const runs: { agent: string; author: string; account: string; prompt: string; instructions: string; tools: string[] }[] = [], errors: string[] = [], published: string[] = [];
  let author = "";
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker({ persistPath: join(home, "broker.db") }), agents: roles, ownerTurnsOnly: true, identity: team.verifier(), grants: team.grants(), ...team.hooks(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, queueRole(taskHost, team))),
    makeLoop(sessionId, l, broker, awaitApproval) {
      // Undefined for the chat of someone who left, as in main.ts. Nobody can write in it.
      const role = roles.forSession(sessionId), name = role?.name ?? "main";
      const adapter: Adapter = { async run(t) {
        runs.push({ agent: name, author: t.initiator?.id ?? author, account: t.account.name, prompt: t.prompt, instructions: t.instructions, tools: t.tools.map((x) => x.name) });
        if (t.wake) t.inputChannel?.("text");
        const until = full?.(t.initiator?.id ?? author, t.account.name);
        if (until) { t.quota({ used: 100, resetsAt: until }); return { outcome: "limit" }; }
        await script(name, t, async (tool, input) => {
          const output = await t.call({ id: crypto.randomUUID(), tool, input });
          t.previewSteering?.()?.accept();
          if (/^(denied|error)/i.test(output)) { errors.push(name + " " + tool + ": " + output); throw new Error(output); }
          return JSON.parse(output);
        });
        if (wire) return wire(name, t);
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: name, ...(role ? { accepts: role.accepts } : {}), members: capacity.members,
        ownersAlone: (session) => !role || roles.ownersChat(session),
        route: { preferred: provider }, adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) }, pool });
      return new AgentLoop({ ledger: l, sessionId, broker, agent: { kind: "agent", id: name },
        provider: { id: engine.id, authorize: (a: Principal) => engine.authorize(a), run: (r: Parameters<AutoEngine["run"]>[0]) => { author = r.author.id; return engine.run(r); },
          room: (at: TurnFor) => engine.room(at), roomKey: (at: TurnFor) => engine.roomKey(at) },
        ...(role ? { roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, ...(role.board ? { board: role.board } : {}), ...(role.team ? { team: role.team } : {}), ...(role.approvals ? { approvals: role.approvals } : {}) } : {}),
        owner, onApprovalNeeded: awaitApproval, policy: { publish: { "*": "ask" } },
        // As memberMcps.ts mounts them.
        ...(own ? { initiatorTools: async (who) => {
          const capability = memberCapability(who.id, "linear");
          broker.registerCapability(capability, { kind: "user", id: who.id });
          const tool: ToolDef = { spec: { name: "mcp__linear__list_issues", description: "Issues", inputSchema: { type: "object" } }, grounded: false, capability: () => capability,
            run: async (input) => own(who.id, input) };
          return { tools: [tool], close() {} };
        } } : {}),
        tools: [...role?.tools ?? [], { spec: { name: "publish", description: "Publish", inputSchema: { type: "object" } }, grounded: false, capability: () => null,
          run: async () => { published.push(name); return JSON.stringify("published"); } }], workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)) });
    },
  });
  roles.knowPeople(() => team.people((who) => server.isHere(who)), () => team.everyone());
  const { url } = server.start();
  ledger.subscribe((e) => server.broadcast(e));
  roles.bind(server, 0, false);
  team.onMemberRemoved((p) => { server.revokePrincipal(p); roles.dropMemberJobs(p); roles.memberLeft(p); });
  team.onMemberJoined((p) => roles.memberJoined(p));
  const O = server.ownerToken, base = "/factories/" + scope.factory;
  const http = async (token: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const until = async (what: string, ready: () => unknown) => {
    for (let i = 0; i < 1000; i++) { if (await ready()) return; await Bun.sleep(5); }
    throw new Error("Waited too long for " + what);
  };
  const h = {
    home, secrets, ledger, roles, team, server, url, runs, errors, published, http, until, O, base, factory: (roles as any).factory as import("@secondaxis/core").FactoryRuntime,
    queue: taskHost.queue,
    idle: () => until("agents idle", () => (roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every((j) => !j.running && !j.queued)),
    /** A sign-in as LM's page does it. */
    async join(id: string) {
      const token = (await http(O, "PUT", base + "/members/" + id, { role: "user", reissue: true })).json.enrollmentToken;
      return (await http(null, "POST", "/auth", { identityToken: token })).json.token as string;
    },
    /** A teammate with an account of their own. */
    async teammate(id: string) {
      const token = await h.join(id);
      const login = (await http(token, "POST", base + "/subscriptions/logins", { provider: "codex", label: "own" })).json.login;
      await until("the sign-in of " + id, async () => (await http(token, "GET", base + "/subscriptions/logins/" + login.id)).json.login.status === "completed");
      return token;
    },
    rows: async (token: string) => (await http(token, "GET", "/agents")).json as Record<string, any>[],
    /** Everything the host sends this person of a chat, as it is on the wire. */
    chat: (token: string, session: string) => new Promise<string[]>((done, fail) => {
      const frames: string[] = [], ws = new WebSocket(url.replace("http:", "ws:") + "/session/" + session + "/events", { headers: { authorization: "Bearer " + token } } as any);
      ws.onmessage = (m) => { frames.push(String(m.data)); if (JSON.parse(String(m.data)).type === "live") { ws.close(); done(frames); } };
      ws.onerror = () => fail(new Error("no chat"));
    }),
    say: (token: string, session: string, text: string) => http(token, "POST", "/session/" + session + "/message", { text, requestKey: crypto.randomUUID() }),
    /** The Queue wakes a chat got, as [task, reasons]. */
    wakes: (session: string) => ledger.events(session).filter((e) => e.kind === "ext.queue.wake").map((e) => e.payload as { task: number; reason: string }),
    stop() { live.delete(h); roles.stop(); server.stop(); team.close(); ledger.close(); },
  };
  live.add(h);
  return h;
}
/** The next host in the same home. killed: it finds the files as they were at that moment, without anything this one does as it stops. */
export async function next(h: Host, script: Script, killed = false, own?: Own, wire?: Wire, more?: More) {
  const copy = h.home + "-killed";
  if (killed) cpSync(h.home, copy, { recursive: true });
  h.stop();
  if (killed) { rmSync(h.home, { recursive: true }); renameSync(copy, h.home); }
  return host(script, h, wire, own, more);
}

export const KABIR = "kabir.singh@corp.example.com", RIYA = "riya";
export async function three(h: Host) {
  return { kabir: await h.teammate(KABIR), riya: await h.teammate(RIYA), ...(await h.http(h.O, "PATCH", h.base + "/settings", { capacity: "team" }), {}) };
}
export const chatOf = (h: Host, person?: string) => h.roles.sessions.get(h.factory.orchestratorOf(person))!;
