// A project's host with a setup agent, an owner and teammates, whose agents follow a script instead of a model (task 981).
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, type Account, type Adapter, type Attempt, type Contribution, type ContributionView, type FactoryRuntime, type Pool, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { contributionsApi } from "../../src/contributionsApi";
import { localPermissions } from "../../src/engines";
import { factoryCommand } from "../../src/factoryInit";
import { loadDeveloperPolicy } from "../../src/policyImport";
import { Roles } from "../../src/roles";
import { ownerOnlyTools } from "../../src/teamChat";
import { factoryRoutes, queueRole, taskQueueApi } from "../../src/taskQueueApi";
import { TeamStore, teamSettingsApi } from "../../src/teamCredentials";
import { opensWakes } from "../opensWakes";

export const OWNER: Principal = { kind: "user", id: "olivia" };
export type Call = (tool: string, input?: object) => Promise<any>;
export type Script = (agent: string, t: Attempt, call: Call) => Promise<string | void>;
/** One agent that runs on a real program instead of the script, with more tools beside LM's, as a real host gives it. */
export type RealAgent = { agent: string; account: Account; adapter: Adapter; tools: ConstructorParameters<typeof AgentLoop>[0]["tools"] };
const ownerPool: Pool = { async accounts() { return [{ provider: "codex", name: "owner-codex", tags: [] }]; }, limits() { return undefined; }, record() {} };
function keys() {
  const map = new Map<string, string>();
  return { async get(o: { name: string }) { return map.get(o.name) ?? null; }, async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); } } as unknown as typeof Bun.secrets;
}

export type BringTestHost = Awaited<ReturnType<typeof bringHost>>;
const homes = new Set<string>(), live = new Set<BringTestHost>();
export function cleanHosts() {
  for (const h of live) h.stop();
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes.clear();
}

export async function bringHost(script: Script, from?: { home: string; secrets: typeof Bun.secrets; clock: { now: number } }, real?: RealAgent) {
  const home = from?.home ?? mkdtempSync(join(tmpdir(), "lm-bring-host-")), cwd = join(home, "project"), secrets = from?.secrets ?? keys();
  homes.add(home);
  mkdirSync(cwd, { recursive: true });
  if (!from) await factoryCommand(["init", "--defaults"], undefined, () => {}, { root: home, cwd });
  const clock = from?.clock ?? { now: Date.now() };
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { now: () => clock.now, setup: false, parallelWorkers: 12 });
  const scope = roles.teamScope()!;
  let probes = 0;
  const team = new TeamStore(scope.dir, scope.factory, OWNER as Extract<Principal, { kind: "user" }>, {
    remotes: () => ["example.invalid/acme/shop"],
    keys: secrets, jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
    codex: {
      async start(dir: string) { writeFileSync(join(dir, "auth.json"), "{}", { mode: 0o600 }); return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) }; },
      async probe() { return { type: "chatgpt", email: "member" + ++probes + "@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" }; },
    },
  });
  // As main.ts wires it.
  roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team", (a) => team.enginesFor(a).length > 0, () => team.joinedMembers());
  const capacity = team.capacity(), taskHost = roles.taskHost()!, role = queueRole(taskHost, team);
  const runs: { agent: string; account: string; prompt: string; instructions: string; tools: string[] }[] = [], errors: string[] = [];
  const server = new HarnessServer({
    ledger, owner: OWNER, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, identity: team.verifier(), grants: team.grants(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, role), contributionsApi(roles.bringHost()!, role)),
    makeLoop(sessionId, l, broker, awaitApproval) {
      const own = roles.forSession(sessionId), name = own?.name ?? "main", live = real?.agent === name ? real : undefined;
      const adapter: Adapter = { async run(t) {
        runs.push({ agent: name, account: t.account.name, prompt: t.prompt, instructions: t.instructions, tools: t.tools.map((x) => x.name) });
        t.text((await script(name, t, async (tool, input = {}) => {
          const output = await t.call({ id: crypto.randomUUID(), tool, input });
          if (/^(denied|error)/i.test(output)) { errors.push(name + " " + tool + ": " + output); throw new Error(output); }
          return JSON.parse(output);
        })) ?? "done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: OWNER.id, cwd, scope: name, ...(own ? { accepts: own.accepts } : {}), members: capacity.members,
        route: live ? { preferred: live.account.provider, only: live.account.provider } : { preferred: "codex" }, adapters: { claude: live?.adapter ?? opensWakes(adapter), codex: live?.adapter ?? opensWakes(adapter) },
        pool: capacity.pool(live ? { ...ownerPool, async accounts() { return [live.account]; } } : ownerPool) });
      return new AgentLoop({ ledger: l, sessionId, broker, agent: { kind: "agent", id: name }, provider: engine,
        ...(own ? { roleInstructions: own.instructions, turnPolicy: own.turnPolicy, turnFacts: own.turnFacts, factoryAgent: true, othersWork: own.othersWork, ownerOnlyTools: ownerOnlyTools() } : {}), tools: [...(own?.tools ?? []), ...(live?.tools ?? [])],
        ...localPermissions(OWNER.id, cwd, loadDeveloperPolicy(cwd, OWNER.id, home), l, sessionId, undefined, own), onApprovalNeeded: awaitApproval } as ConstructorParameters<typeof AgentLoop>[0]);
    },
  });
  const { url } = server.start();
  ledger.subscribe((e) => server.broadcast(e));
  roles.bind(server, 0, false);
  team.onMemberRemoved((p) => { server.revokePrincipal(p); roles.dropMemberJobs(p); roles.memberLeft(p); });
  team.onMemberJoined((p) => roles.memberJoined(p));
  const O = server.ownerToken, base = "/factories/" + scope.factory;
  const http = async (token: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const until = async (what: string, ready: () => unknown) => {
    for (let i = 0; i < 1000; i++) { if (await ready()) return; await Bun.sleep(5); }
    throw new Error("Waited too long for " + what);
  };
  const h = {
    home, cwd, secrets, clock, ledger, roles, team, server, runs, errors, http, until, O, base, url,
    factory: (roles as unknown as { factory: FactoryRuntime }).factory, monitors: (roles as unknown as { monitors: { list(agent: string): { reason: string; scheduleText: string }[] } }).monitors,
    queue: taskHost.queue,
    idle: () => until("agents idle", () => (roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every((j) => !j.running && !j.queued)),
    async tick(ms = 0) { clock.now += ms; roles.tick(clock.now); await Bun.sleep(5); await h.idle(); },
    async join(id: string) {
      const token = (await http(O, "PUT", base + "/members/" + id, { role: "user", reissue: true })).json.enrollmentToken;
      return (await http(null, "POST", "/auth", { identityToken: token })).json.token as string;
    },
    /** A teammate with an account of their own. */
    async teammate(id: string) {
      const token = await h.join(id), login = (await http(token, "POST", base + "/subscriptions/logins", { provider: "codex", label: "own" })).json.login;
      await until("the sign-in of " + id, async () => (await http(token, "GET", base + "/subscriptions/logins/" + login.id)).json.login.status === "completed");
      await http(O, "PATCH", base + "/settings", { capacity: "team" });
      return token;
    },
    send: async (token: string, contribution: Contribution | object) => { const r = await http(token, "POST", base + "/contributions", { contribution }); await h.idle(); return r; },
    states: async (token: string) => (await http(token, "GET", base + "/contributions")).json.contributions as ContributionView[],
    /** The owner's open card, and the owner's answer to it. */
    card: () => taskHost.queue.openAsks()[0],
    async answer(answer: string, text = false) {
      const ask = h.card()!, r = await http(O, "POST", base + "/tasks/" + ask.task + "/asks/" + ask.id + "/answer", text ? { text: answer } : { answer });
      await h.idle();
      return r;
    },
    say: (token: string, session: string, text: string) => http(token, "POST", "/session/" + session + "/message", { text, requestKey: crypto.randomUUID() }),
    stop() { live.delete(h); roles.stop(); server.stop(); team.close(); ledger.close(); },
  };
  live.add(h);
  return h;
}
/** The next host in the same home. killed: it finds the files as they were, without anything this one does as it stops. */
export async function nextHost(h: BringTestHost, script: Script, killed = false) {
  const copy = h.home + "-killed";
  if (killed) cpSync(h.home, copy, { recursive: true });
  h.stop();
  if (killed) { rmSync(h.home, { recursive: true }); renameSync(copy, h.home); }
  return bringHost(script, h);
}
