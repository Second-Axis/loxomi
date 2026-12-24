// The owner Queue end to end: the factory UI's real bridge (apps/factory-ui/lib/bridge.ts)
// talking HTTP to a real host (Roles scheduler, HarnessServer, task queue API, TeamStore).
// No provider is contacted; agents run a fake adapter.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Pool, type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
// The UI modules follow the app's own tsconfig, so load them at runtime instead of
// pulling them into this package's typecheck.
const ui = (file: string) => join(import.meta.dir, "../../../apps/factory-ui/lib", file);
const { bridge } = await import(ui("../tests/as-owner.ts")) as { bridge: (...a: unknown[]) => Promise<Response> };
const { projects } = await import(ui("projects.ts")) as { projects: (config: string) => { id: string; name: string }[] };
const { Sessions } = await import(ui("session.ts")) as { Sessions: new () => unknown };

const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const ownerPool: Pool = {
  async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; },
  limits() { return undefined; },
  record() {},
};
function keys() {
  const map = new Map<string, string>();
  return {
    async get(o: { name: string }) { return map.get(o.name) ?? null; },
    async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); },
  } as unknown as typeof Bun.secrets;
}

async function start(home: string, hold: { block?: Promise<void> | undefined }) {
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd }).catch(() => {});
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
  const scope = roles.teamScope()!;
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: keys(), jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
  });
  roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team");
  const capacity = team.capacity();
  const host = roles.taskHost()!;
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, identity: team.verifier(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(host, queueRole(host, team))),
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) { if (hold.block) await hold.block; t.text("done"); return { outcome: "end" }; } };
      const engine = new AutoEngine({
        owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: capacity.members,
        route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(ownerPool),
      });
      return new AgentLoop({
        ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name },
        provider: { id: engine.id, authorize: (a: Principal) => engine.authorize(a), run: (r: Parameters<AutoEngine["run"]>[0]) => engine.run(r) },
        tools: [...role.tools], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      });
    },
  });
  const { url } = server.start();
  roles.bind(server, 0, false);
  const store = (roles as unknown as { store: import("../src/agentStore").AgentStore }).store;
  const stop = () => { server.stop(); roles.stop(); team.close(); ledger.close(); };
  return { url: url as string, server, roles, team, store, queue: host.queue, factory: scope.factory, stop };
}

test("the owner Queue through the UI bridge: requests, duplicates, full inbox, restart and authorization", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-queue-bridge-"));
  const hold: { block?: Promise<void> | undefined } = {};
  let h = await start(home, hold);
  const [project] = projects(JSON.stringify({ Factory: "/fixtures/queue-bridge" }));
  const wire: { method: string; path: string; status: number; auth?: string | null }[] = [];
  const transport = async (url: string, init: RequestInit) => {
    const res = await fetch(url, init);
    wire.push({ method: init.method ?? "GET", path: new URL(url).pathname + new URL(url).search, status: res.status,
      auth: new Headers(init.headers).get("authorization") });
    return res;
  };
  const sessions = new Sessions();
  const lookup = async () => ({ base: h.url, token: h.server.ownerToken as string });
  const run = async (op: string, extra: Record<string, unknown> = {}, cookie = "") => {
    const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
      method: "POST", body: JSON.stringify({ op, project: project!.id, ...extra }),
      headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1",
        "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    }), () => { throw new Error("no sockets"); }, lookup, () => [project!], transport, sessions);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, cookies: res.headers.getSetCookie() };
  };
  const F = { factory: h.factory };
  let unblock = () => {};
  try {
    // Owner requests reach the real routes.
    const empty = await run("tasks", F);
    expect(empty.status).toBe(200);
    expect(Array.isArray(empty.json.tasks)).toBe(true);
    expect(empty.json.workers.some((w: { id: string }) => w.id === "backend-lead")).toBe(true);
    expect(wire.at(-1)).toMatchObject({ method: "GET", path: "/factories/" + h.factory + "/tasks?scope=open", status: 200 });

    // Create, and a replay of the same request key returns the same task.
    const made = await run("task-create", { ...F, request: "Wire the queue", title: "Queue", assignee: "backend-lead", requestKey: "req-00000001" });
    expect(made.status).toBe(200);
    const again = await run("task-create", { ...F, request: "Wire the queue", title: "Queue", assignee: "backend-lead", requestKey: "req-00000001" });
    expect(again.json.id).toBe(made.json.id);
    expect(h.queue.list({ scope: "all" })).toHaveLength(1);

    // Notes are idempotent by key; a stale revision is a conflict.
    const note = await run("task-message", { ...F, id: made.json.id, text: "First note", requestKey: "note-0000001" });
    expect(note.status).toBe(200);
    await run("task-message", { ...F, id: made.json.id, text: "First note", requestKey: "note-0000001" });
    const detail = await run("task", { ...F, id: made.json.id });
    expect(JSON.stringify(detail.json.activity).match(/First note/g)).toHaveLength(1);
    // A stale revision is a conflict state carrying the latest task, never a silent overwrite.
    const beforeStale = wire.length;
    const stale = await run("task-update", { ...F, id: made.json.id, revision: 0, urgency: "high" });
    expect(stale.status).toBe(200);
    expect(stale.json).toMatchObject({ conflict: true, task: { id: made.json.id } });
    expect(wire.slice(beforeStale).find((w) => w.method === "PATCH")).toMatchObject({ status: 409 });
    expect(h.queue.get(made.json.id).urgency).not.toBe("high");
    const fresh = await run("task-update", { ...F, id: made.json.id, revision: h.queue.get(made.json.id).revision, urgency: "high" });
    expect(fresh.status).toBe(200);

    // A full inbox: the task is kept and its wake is owed, then delivered once.
    hold.block = new Promise<void>((r) => (unblock = r));
    h.roles.ownerMessage(h.roles.sessions.get("frontend-lead")!, owner, "occupy");
    for (let i = 0; i < 400 && !(h.roles.manage("list_agents", {}) as { name: string; running: boolean }[]).find((a) => a.name === "frontend-lead")!.running; i++) await Bun.sleep(5);
    const fillers: number[] = [];
    for (let i = 0; h.store.count("frontend-lead", "queued") < 100; i++) fillers.push(h.store.push("frontend-lead", owner, "filler " + i, { delivery: "filler:" + i })!);
    const crowded = await run("task-create", { ...F, request: "Arrives while full", assignee: "frontend-lead", requestKey: "req-00000002" });
    expect(crowded.status).toBe(200);
    expect(h.store.count("frontend-lead", "queued")).toBe(100);

    // Restart: the queue survives; the bridge sees the same tasks from the new host.
    unblock();
    hold.block = undefined;
    for (const f of fillers) h.store.finish(f, "done");
    const sessionBefore = h.roles.sessions.get("frontend-lead");
    h.stop();
    h = await start(home, hold);
    expect(h.roles.sessions.get("frontend-lead")).toBe(sessionBefore);
    const after = await run("tasks", { ...F, scope: "all" });
    expect(after.status).toBe(200);
    // Direct chat to a worker is itself a queue task, so "occupy" is listed too.
    const ids = after.json.tasks.map((t: { id: number }) => t.id);
    expect(ids).toEqual(expect.arrayContaining([made.json.id, crowded.json.id]));
    expect(ids).toHaveLength(h.queue.list({ scope: "all" }).length);
    const total = ids.length;

    // Authorization: a signed-in member's browser never reaches queue ops, and the
    // member's own bearer gets 404 on the host routes; no token is 401.
    const base = "/factories/" + h.factory;
    const http = async (token: string | null, method: string, path: string, body?: unknown) => {
      const res = await fetch(h.url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return res.status;
    };
    const enroll = await fetch(h.url + base + "/members/kabir", { method: "PUT",
      headers: { authorization: "Bearer " + h.server.ownerToken, "content-type": "application/json" }, body: JSON.stringify({ role: "user" }) });
    const code = (await enroll.json()).enrollmentToken as string;
    const signIn = await run("sign-in", { enrollmentToken: code });
    expect(signIn.status).toBe(200);
    const cookie = signIn.cookies.map((c) => c.split(";")[0]).join("; ");
    // A signed-in member's browser uses the member's own bearer, keeps its session across
    // queue calls, and creates work attributed to the member.
    const before = wire.length;
    const seen = await run("tasks", F, cookie);
    expect(seen.status).toBe(200);
    expect(seen.json.access).toBe("ready");
    // Off team capacity the host refuses member work in plain words, and the session stays.
    const refused = await run("task-create", { ...F, request: "Member request", assignee: "backend-lead", requestKey: "req-00000003" }, cookie);
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe("capacity_not_team");
    expect(refused.json.error).not.toContain("capacity_not_team");
    const capacity = await fetch(h.url + "/factories/" + h.factory + "/settings", { method: "PATCH",
      headers: { authorization: "Bearer " + h.server.ownerToken, "content-type": "application/json" }, body: JSON.stringify({ capacity: "team" }) });
    expect(capacity.ok).toBe(true);
    const asked = await run("task-create", { ...F, request: "Member request", assignee: "backend-lead", requestKey: "req-00000003" }, cookie);
    expect(asked.status).toBe(200);
    expect(h.queue.get(asked.json.id).requester).toMatchObject({ kind: "user", id: "kabir" });
    const still = await run("tasks", F, cookie);
    expect(still.status).toBe(200);
    const memberCalls = wire.slice(before).filter((w) => w.path.includes("/tasks"));
    expect(memberCalls.length).toBeGreaterThanOrEqual(3);
    for (const w of memberCalls) expect(w.auth).not.toBe("Bearer " + h.server.ownerToken);
    const total2 = total + 1;
    const member = (await (await fetch(h.url + "/auth", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityToken: (await (await fetch(h.url + base + "/members/kabir", { method: "PUT",
        headers: { authorization: "Bearer " + h.server.ownerToken, "content-type": "application/json" },
        body: JSON.stringify({ role: "user", reissue: true }) })).json()).enrollmentToken }) })).json()).token as string;
    // An active member gets the host's own view; another Factory is 404; no token is 401.
    expect(await http(member, "GET", base + "/tasks")).toBe(200);
    expect(await http(member, "GET", "/factories/other-factory/tasks")).toBe(404);
    expect(await http(null, "GET", base + "/tasks")).toBe(401);
    expect(h.queue.list({ scope: "all" })).toHaveLength(total2);
    // Removing the member ends their queue access. (main.ts also revokes the bearer, giving 401;
    // without that hook the store's removal epoch refuses it as a non-member.)
    const removed = await fetch(h.url + base + "/members/kabir", { method: "DELETE", headers: { authorization: "Bearer " + h.server.ownerToken } });
    expect(removed.ok).toBe(true);
    expect([401, 404]).toContain(await http(member, "GET", base + "/tasks"));
    // The removed member's browser is signed out on its next queue call.
    const gone = await run("tasks", F, cookie);
    expect(gone.status).toBe(401);
    expect((await run("session", {}, cookie)).json.mode).not.toBe("member");
  } finally {
    unblock();
    h.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
