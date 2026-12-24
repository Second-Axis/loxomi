// #595 over the hosted member path against the REAL host: browser -> relay ->
// connector -> HarnessServer with Roles, TeamStore and the task queue API, all on
// 127.0.0.1. Members pair with the host's own enrollment code, and the connector
// forwards with that member's bearer only. The relay checks shapes; the host alone
// decides what a member sees and may change. No provider is contacted.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { relayConfig } from "../../remote/src/config";
import { Connector } from "../../remote/src/connector";
import { MemoryEnrollments } from "../../remote/src/enrollment";
import { googleVerifier } from "../../remote/src/google";
import { makeLog } from "../../remote/src/redact";
import { Relay } from "../../remote/src/relay";
import { CLIENT_ID, DOMAIN, issuer } from "../../remote/test/fixtures";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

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

const ORIGIN = "https://factory.corp.example.com";
const SECRET = "connector-secret-realhost-0123456789abcdef";
const W = "f".repeat(64);
const A = "anna@" + DOMAIN, B = "bo@" + DOMAIN;

const home = mkdtempSync(join(tmpdir(), "lm-relay-realhost-"));
let ledger: Ledger, roles: Roles, team: TeamStore, server: HarnessServer, url = "", base = "";
let relay: Relay, connector: Connector, iss: Awaited<ReturnType<typeof issuer>>;
const logs: string[] = [];

beforeAll(async () => {
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  ledger = new Ledger(join(home, "ledger.db"));
  roles = new Roles(ledger, cwd, home);
  const scope = roles.teamScope()!;
  team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: keys(), jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
  });
  roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team");
  const capacity = team.capacity();
  const taskHost = roles.taskHost()!;
  server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, identity: team.verifier(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(taskHost, queueRole(taskHost, team))),
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) { t.text("done"); return { outcome: "end" }; } };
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
  url = server.start().url as string;
  roles.bind(server, 0, false);
  base = "/factories/" + scope.factory;

  iss = await issuer();
  relay = new Relay({
    config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "Real" }] }]) }),
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), log: makeLog(() => [], (l) => logs.push("relay " + l)),
  }).start();
  connector = new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), credentials: new MemoryEnrollments(),
    baseFor: async () => url, allowInsecureRelay: true, reconnect: false, log: makeLog(() => [SECRET], (l) => logs.push("connector " + l)) });
  await connector.start();
});
afterAll(() => {
  connector?.stop();
  relay?.stop();
  server?.stop();
  roles?.stop();
  team?.close();
  ledger?.close();
  rmSync(home, { recursive: true, force: true });
});

/** The owner, straight to the host (setup only; the owner bearer never goes near the connector). */
async function ownerHttp(method: string, path: string, body?: unknown) {
  const res = await fetch(url + path, { method, headers: { authorization: "Bearer " + server.ownerToken, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
/** A member, through the hosted path: Google ID token to the relay, the connector forwards with their own bearer. */
async function call(email: string, body: Record<string, unknown>) {
  const r = await fetch(relay.url + "/v1/factory", { method: "POST", body: JSON.stringify({ project: W, ...body }),
    headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(email), "content-type": "application/json" } });
  const text = await r.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}
async function addAndPair(email: string) {
  const added = await ownerHttp("PUT", base + "/members/" + encodeURIComponent(email), { role: "user" });
  expect(added.status).toBe(200);
  const paired = await call(email, { op: "enroll", enrollmentToken: added.json.enrollmentToken });
  expect([paired.status, paired.json.principal]).toEqual([200, "user:" + email]);
}
const factory = () => base.slice("/factories/".length);

test("#595 closed history through the relay: {tasks, next} pages, following next returns the rest with no repeats, the same for every member", async () => {
  // Member work runs only on team capacity (the host's rule).
  expect((await ownerHttp("PATCH", base + "/settings", { capacity: "team" })).status).toBe(200);
  await addAndPair(A);
  await addAndPair(B);
  const F = { factory: factory() };
  const mine: number[] = [];
  for (let i = 0; i < 5; i++) {
    const made = await call(A, { op: "task-create", ...F, request: "Anna closed item " + i, assignee: "backend-lead", requestKey: "anna-closed-" + i });
    expect(made.status).toBe(201);
    mine.push(made.json.task.id);
  }
  const bos = await call(B, { op: "task-create", ...F, request: "Bo's own item", assignee: "backend-lead", requestKey: "bo-closed-0" });
  expect(bos.status).toBe(201);
  // The owner closes them on the host (members never resolve).
  for (const id of [...mine, bos.json.task.id]) {
    const rev = (await ownerHttp("GET", base + "/tasks/" + id)).json.task.revision;
    expect((await ownerHttp("PATCH", base + "/tasks/" + id, { revision: rev, status: "done" })).status).toBe(200);
    await Bun.sleep(2); // distinct updated stamps keep the newest-first order observable
  }
  const seen: number[] = [];
  let next: string | null = null;
  const pages: number[] = [];
  for (let i = 0; i < 10; i++) {
    const page = await call(A, { op: "tasks", ...F, scope: "closed", limit: 2, ...(next ? { before: next } : {}) });
    expect(page.status).toBe(200);
    expect(Object.keys(page.json).sort()).toEqual(["next", "tasks"]);
    pages.push(page.json.tasks.length);
    seen.push(...page.json.tasks.map((t: { id: number }) => t.id));
    next = page.json.next;
    if (next === null) break;
    expect(typeof next).toBe("string");
    expect(next).toMatch(/^[A-Za-z0-9_-]{1,256}$/); // the relay's cursor shape accepts what the host emits
  }
  expect(pages).toEqual([2, 2, 2]);
  expect(new Set(seen).size).toBe(seen.length); // no repeats
  const all = [...mine, bos.json.task.id].reverse();
  expect(seen).toEqual(all); // newest first, with Bo's: everyone in the project reads the whole Queue (task 874)
  const bo = await call(B, { op: "tasks", ...F, scope: "closed" });
  expect(bo.json.tasks.map((t: { id: number }) => t.id)).toEqual(all);
  // Reading is all: Anna can't change what Bo asked for.
  expect(bo.json.tasks.map((t: { caps: { canEdit: boolean } }) => t.caps.canEdit)).toEqual([true, ...mine.map(() => false)]);
  // A bad page shape is the relay's 400, before the host.
  expect((await call(A, { op: "tasks", ...F, scope: "closed", limit: 0 })).status).toBe(400);
  expect((await call(A, { op: "tasks", ...F, scope: "open", before: "abc" })).status).toBe(400);
});

test("#595 retitle through the relay: a member renames their own task (explicit), someone else's is the host's 403 forbidden", async () => {
  const F = { factory: factory() };
  const made = await call(A, { op: "task-create", ...F, request: "Anna request to rename", assignee: "backend-lead", requestKey: "anna-rename-0" });
  expect(made.status).toBe(201);
  const id = made.json.task.id as number;
  expect(made.json.task.titleSource).toBe("derived");
  const rev = async () => (await call(A, { op: "task", ...F, id })).json.task.revision as number;

  const own = await call(A, { op: "task-update", ...F, id, revision: await rev(), title: "  Anna's   clearer outcome " });
  expect(own.status).toBe(200);
  expect(own.json.task).toMatchObject({ id, title: "Anna's clearer outcome", titleSource: "explicit" });
  // The host's 5–120 rule, not the relay's, refuses a short title.
  const short = await call(A, { op: "task-update", ...F, id, revision: await rev(), title: "abc" });
  expect([short.status, short.json.code]).toEqual([400, "invalid"]);

  // Bo reads Anna's task, and the host refuses the rename, also once the owner lets everyone reply on it.
  const first = await call(B, { op: "task-update", ...F, id, revision: await rev(), title: "Bo renames Anna's task" });
  expect([first.status, first.json.code]).toEqual([403, "forbidden"]);
  expect((await ownerHttp("PATCH", base + "/tasks/" + id, { revision: await rev(), visibility: "team" })).status).toBe(200);
  const other = await call(B, { op: "task-update", ...F, id, revision: await rev(), title: "Bo renames Anna's task" });
  expect([other.status, other.json.code]).toEqual([403, "forbidden"]);
  expect((await ownerHttp("GET", base + "/tasks/" + id)).json.task).toMatchObject({ title: "Anna's clearer outcome", titleSource: "explicit" });

  // Links stay off the relay entirely.
  const link = await call(A, { op: "task-update", ...F, id, revision: await rev(), related: [id] });
  expect([link.status, link.json.error]).toEqual([400, "Unexpected field."]);
  // The member bearer never leaves the connector; logs carry no task text.
  const all = logs.join("\n");
  for (const s of ["Anna's clearer outcome", "Anna request to rename", "Anna closed item"]) expect(all).not.toContain(s);
});
