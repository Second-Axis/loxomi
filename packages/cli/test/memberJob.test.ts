// A verified non-owner member directs a real Factory job: the HTTP route, the
// host's durable queue, delivery re-check, AutoEngine and the team pool. Capacity
// is the member's own Codex subscription (device sign-in, faked); API keys are
// never used. No provider is contacted; the adapter records which account it got.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Pool, type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import { TeamStore, teamSettingsApi, type LoginClient } from "../src/teamCredentials";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const KEY = "sk-" + "ant-" + "api03-" + "T".repeat(40); // fake, split for secret scanners

/** Device sign-in that completes immediately for one ChatGPT account. */
class FakeLogin implements LoginClient {
  async start(home: string) {
    writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) };
  }
  async probe() {
    return { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" };
  }
}
type Call = (token: string | null, method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
/** The member connects their own subscription through the HTTP device flow. */
async function connect(call: Call, token: string, base: string) {
  const login = (await call(token, "POST", base + "/subscriptions/logins", { provider: "codex", label: "kabir-plus" })).json.login;
  for (let i = 0; i < 100; i++) {
    const status = (await call(token, "GET", base + "/subscriptions/logins/" + login.id)).json.login;
    if (status.status === "completed") return status.subscription.id as string;
    await Bun.sleep(5);
  }
  throw new Error("sign-in did not complete");
}

function keys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.name); },
  } as unknown as typeof Bun.secrets;
}
const ownerPool: Pool = {
  async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; },
  limits() { return undefined; },
  record() {},
};

test("queued jobs from a removed member never run, even after the member is re-added", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-member-requeue-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
  const scope = roles.teamScope()!;
  const runs: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: keys(), codex: new FakeLogin(), jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
  });
  roles.allowMembers((a) => team.isMember(a));
  const capacity = team.capacity();
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    identity: team.verifier(), factories: teamSettingsApi(team),
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) { runs.push("run"); await gate; t.text("done"); return { outcome: "end" }; } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: capacity.members,
        route: { preferred: "codex" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(ownerPool) });
      const provider = { id: engine.id, authorize: (a: Principal) => engine.authorize(a),
        run: (req: Parameters<AutoEngine["run"]>[0]) => engine.run(req) };
      return new AgentLoop({ ledger: l, sessionId, provider, broker, agent: { kind: "agent", id: role.name }, tools: [],
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)) });
    },
  });
  team.onMemberRemoved((p) => { server.revokePrincipal(p); roles.dropMemberJobs(p); }); // same wiring as cmdServe
  const { url } = server.start();
  roles.bind(server, 0, false);
  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}),
      "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const base = "/factories/" + scope.factory;
  const list = () => (roles.manage("list_agents", {}) as { name: string; running: boolean; queued: number; failed: number }[])
    .find((a) => a.name === "backend-lead")!;
  try {
    await call(server.ownerToken, "PATCH", base + "/settings", { capacity: "team" });
    const code = (await call(server.ownerToken, "PUT", base + "/members/kabir", { role: "user" })).json.enrollmentToken;
    const kabir = (await call(null, "POST", "/auth", { identityToken: code })).json.token as string;
    await connect(call, kabir, base);
    expect((await call(kabir, "POST", base + "/jobs", { agent: "backend-lead", text: "first" })).status).toBe(202);
    for (let i = 0; i < 400 && runs.length === 0; i++) await Bun.sleep(5);
    expect(runs).toHaveLength(1); // the first job is running and holds the agent
    for (const text of ["queued-1", "queued-2"])
      expect((await call(kabir, "POST", base + "/jobs", { agent: "backend-lead", text })).status).toBe(202);
    expect(list().queued).toBe(2);

    await call(server.ownerToken, "DELETE", base + "/members/kabir");
    expect(list().queued).toBe(0);
    const again = (await call(server.ownerToken, "PUT", base + "/members/kabir", { role: "user" })).json.enrollmentToken;
    expect(again).toMatch(/^sau_/);
    release();
    for (let i = 0; i < 400 && list().running; i++) await Bun.sleep(5);
    await Bun.sleep(20);
    expect(runs).toHaveLength(1); // neither queued job ran after the re-add
    expect(list().failed).toBeGreaterThanOrEqual(2);
    expect((await call(kabir, "POST", base + "/jobs", { agent: "backend-lead", text: "old bearer" })).status).toBe(401);
  } finally {
    release();
    server.stop();
    team.close();
    ledger.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("an enrolled member signs in, connects their own subscription and directs a job that runs on it only; removal stops the next job", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-member-job-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
  const scope = roles.teamScope()!;
  expect(scope.factory).toMatch(/^factory-/); // a unique instance ID per initialized Factory
  const runs: { agent: string; account: string; prompt: string; author?: string }[] = [];
  let lastAuthor: Principal | undefined;
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: keys(),
    codex: new FakeLogin(),
    jobs: (agent, author, text) => roles.memberJob(agent, author, text),
    agents: () => roles.factoryAgents(),
  });
  roles.allowMembers((a) => team.isMember(a));
  team.onMemberRemoved((member) => { roles.dropMemberJobs(member); }); // As main.ts does.
  const capacity = team.capacity();
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    identity: team.verifier(), factories: teamSettingsApi(team),
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) {
        runs.push({ agent: role.name, account: t.account.name, prompt: t.prompt, ...(lastAuthor ? { author: lastAuthor.id } : {}) });
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({
        owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: capacity.members,
        route: { preferred: "codex" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(ownerPool),
      });
      const provider = { id: engine.id, authorize: (a: Principal) => engine.authorize(a),
        run: (req: Parameters<AutoEngine["run"]>[0]) => { lastAuthor = req.author; return engine.run(req); } };
      return new AgentLoop({
        ledger: l, sessionId, provider, broker, agent: { kind: "agent", id: role.name }, tools: [],
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      });
    },
  });
  const { url } = server.start();
  roles.bind(server, 0, false);
  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}),
      "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : null };
  };
  const idle = async () => {
    for (let i = 0; i < 400; i++) {
      const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number }[];
      if (jobs.every((j) => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw new Error("agents did not go idle");
  };
  /** Nobody works. A job may wait. */
  const still = async () => {
    for (let quiet = 0, i = 0; quiet < 6 && i < 400; i++) { quiet = (roles.manage("list_agents", {}) as { running: boolean }[]).some((j) => j.running) ? 0 : quiet + 1; await Bun.sleep(5); }
  };
  const base = "/factories/" + scope.factory;
  try {
    // Sign-in with a host-issued enrollment, never the owner token.
    const enrollment = (await call(server.ownerToken, "PUT", base + "/members/kabir", { role: "user" })).json.enrollmentToken;
    const kabir = (await call(null, "POST", "/auth", { identityToken: enrollment })).json.token as string;
    const team1 = (await call(kabir, "GET", base + "/team")).json;
    expect(team1.viewer).toEqual({ principal: "user:kabir", role: "user" });
    expect(team1.agents.map((a: { name: string }) => a.name)).toContain("orchestrator");

    // Not on team capacity yet: refused before anything is queued.
    expect((await call(kabir, "POST", base + "/jobs", { agent: "orchestrator", text: "hello" })).json.code).toBe("capacity_not_team");
    await call(server.ownerToken, "PATCH", base + "/settings", { capacity: "team" });
    // Team capacity but an empty pool: the job is accepted and waits, without a run, until they have an account (task 1494).
    expect((await call(kabir, "POST", base + "/jobs", { agent: "orchestrator", text: "empty pool" })).status).toBe(202);
    await still();
    expect(runs).toEqual([]);

    // API keys are refused; nothing is stored or echoed.
    const refused = await call(kabir, "POST", base + "/credentials", { kind: "anthropic-api-key", label: "kabir-team", secret: KEY });
    expect([refused.status, refused.json.code]).toEqual([409, "subscriptions_only"]);
    expect(refused.text).not.toContain(KEY.slice(-8));

    // Kabir connects their own subscription and directs a job. It runs as Kabir on it, not the owner's account.
    const subId = await connect(call, kabir, base);
    expect((await call(kabir, "POST", base + "/jobs", { agent: "orchestrator", text: "please build it" })).status).toBe(202);
    await idle();
    // The first job goes on by itself, in its order.
    expect(runs).toHaveLength(2);
    expect([runs[0]!.prompt.includes("empty pool"), runs[1]!.prompt.includes("please build it")]).toEqual([true, true]);
    expect(runs.map((r) => [r.author, r.account])).toEqual(Array(2).fill(["kabir", "sub-" + subId.slice(3)]));
    // An order for the owner's Orchestrator goes to Kabir's own. Nothing of it is in the owner's chat.
    expect(runs[0]!.agent).toBe("orchestrator-kabir");
    expect(runs[0]!.author).toBe("kabir");
    expect(runs[0]!.account).toBe("sub-" + subId.slice(3));
    const session = roles.sessions.get("orchestrator-kabir")!;
    expect(ledger.events(roles.sessions.get("orchestrator")!).filter((e) => e.kind === "message.user")).toEqual([]);
    expect(ledger.events(session).some((e) => e.kind === "message.user" && e.author.kind === "user" && e.author.id === "kabir")).toBe(true);
    expect(JSON.stringify(ledger.events(session))).not.toContain(KEY);

    // Unknown agents and outsiders are refused.
    expect((await call(kabir, "POST", base + "/jobs", { agent: "nobody", text: "x" })).json.code).toBe("not_found");
    expect((await call(null, "POST", "/auth", { identityToken: "sau_forged" })).status).toBe(401);

    // Disconnecting it (Accounts route): the next job fails closed, still never the owner's account.
    expect((await call(kabir, "DELETE", base + "/accounts/" + subId)).json.account).toMatchObject({ id: subId, reason: "disconnected" });
    await call(kabir, "POST", base + "/jobs", { agent: "orchestrator", text: "after disconnect" });
    await still();
    expect(runs).toHaveLength(2);

    // Removal: sign-in and the existing bearer stop working; nothing new runs, even with a live subscription.
    const subId2 = await connect(call, kabir, base);
    await call(server.ownerToken, "DELETE", base + "/members/kabir");
    expect((await call(null, "POST", "/auth", { identityToken: enrollment })).status).toBe(401);
    expect((await call(kabir, "POST", base + "/jobs", { agent: "orchestrator", text: "x" })).json.code).toBe("factory_not_found");
    expect(roles.memberJob("orchestrator", { kind: "user", id: "kabir" }, "direct").status).toBe(403);
    await idle(); // Their job that waited is dropped with them.
    expect(runs).toHaveLength(2);
    expect(runs.some((r) => r.account === "owner-max")).toBe(false);

    // Re-adding the same ID never revives the old bearer; only a fresh sign-in can direct work.
    const again = (await call(server.ownerToken, "PUT", base + "/members/kabir", { role: "user" })).json.enrollmentToken;
    expect((await call(kabir, "POST", base + "/jobs", { agent: "orchestrator", text: "retry with old bearer" })).status).toBe(404);
    const kabir2 = (await call(null, "POST", "/auth", { identityToken: again })).json.token as string;
    // Removal disabled the subscription; the holder turns it back on deliberately.
    expect((await call(kabir2, "PATCH", base + "/subscriptions/" + subId2, { enabled: true })).json.subscription.enabled).toBe(true);
    expect((await call(kabir2, "POST", base + "/jobs", { agent: "orchestrator", text: "fresh" })).status).toBe(202);
    await idle();
    expect(runs).toHaveLength(3);
    expect(runs[2]!.author).toBe("kabir");
    expect(runs[2]!.account).toBe("sub-" + subId2.slice(3));
  } finally {
    server.stop();
    team.close();
    ledger.close();
    rmSync(home, { recursive: true, force: true });
  }
});
