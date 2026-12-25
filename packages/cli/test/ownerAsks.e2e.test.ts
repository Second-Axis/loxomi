// The owner's one answer, end to end (task 394): a throwaway Factory host (Roles, HarnessServer, the
// task queue API) reached the two ways an owner reaches it:
//   - the desktop and web console: the factory UI's real bridge over HTTP, and
//   - a phone or the hosted page: the real relay, connector and owner path over local sockets.
// Google keys, accounts and agents are fakes. Nothing external is contacted.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, ANSWER_LABEL, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager,
  type Adapter, type Attempt, type Pool, type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Roles } from "../src/roles";
import { factoryCommand } from "../src/factoryInit";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { remoteClients } from "../src/machines/remoteClients";
import { ownerDispatch } from "../../remote/src/ownerBridge";
import { relayConfig } from "../../remote/src/config";
import { Connector } from "../../remote/src/connector";
import { googleVerifier } from "../../remote/src/google";
import { approveOwner, ownerState, requestOwner } from "../../remote/src/owner";
import { Relay } from "../../remote/src/relay";
import { CLIENT_ID, DOMAIN, issuer } from "../../remote/test/fixtures";
import { turnTask } from "./turnTask";

const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;
// The UI modules follow the app's own tsconfig, so load them at runtime.
const ui = (file: string) => join(import.meta.dir, "../../../apps/factory-ui/lib", file);
type Bridge = (...a: unknown[]) => Promise<Response>;
const { bridge: page } = await import(ui("bridge.ts")) as { bridge: Bridge };
const { bridge, keys, ownerHeaders } = await import(ui("../tests/as-owner.ts")) as { bridge: Bridge; keys: unknown; ownerHeaders: () => { cookie: string; "x-factory-key": string } };
const { projects } = await import(ui("projects.ts")) as { projects: (config: string) => { id: string; name: string }[] };
const { Sessions } = await import(ui("session.ts")) as { Sessions: new () => unknown };

const owner: Principal = { kind: "user", id: "owner", name: "owner" };
const ownerPool: Pool = { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; }, limits() { return undefined; }, record() {} };
/** Everything a browser sends to the page, except the owner's key: its cookie and its x-factory-key header. */
const PAGE_HEADERS = { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" };
const STEP = { action: "Publish the repository", changes: "Anyone can read the code and its history", canUndo: false };
const [project] = projects(JSON.stringify({ Factory: "/fixtures/owner-asks" }));
const W = project!.id;
const ORIGIN = "https://factory.corp.example.com", SECRET = "connector-secret-0123456789abcdef-394";
const PHONE = "owner@" + DOMAIN, STRANGER = "member@" + DOMAIN;

type Json = any;
type Reply = { status: number; json: Json };
const reply = async (r: Response): Promise<Reply> => { const t = await r.text(); return { status: r.status, json: t ? JSON.parse(t.split("\n")[0]!) : null }; };
const lines = (prompt: string) => prompt.split("\n");
const WAKE = '{"queueWake":';
const wakeIn = (prompt: string) => { const l = lines(prompt).filter((x) => x.includes(WAKE)).at(-1); return l ? JSON.parse(l.slice(l.indexOf(WAKE))).queueWake as { task: number; reason: string } : undefined; };
/** The host's answer line, only where the host puts it: right after the wake that started the turn. */
const answerIn = (prompt: string) => {
  const all = lines(prompt), line = all[all.map((x) => x.includes(WAKE)).lastIndexOf(true) + 1];
  return line?.startsWith(ANSWER_LABEL) ? JSON.parse(line.slice(ANSWER_LABEL.length)).ownerAnswer as Record<string, unknown> : undefined;
};

let iss: Awaited<ReturnType<typeof issuer>>;
beforeAll(async () => { iss = await issuer(); });
const opened: (() => void)[] = [];
afterAll(() => { for (const close of opened) close(); });

/** One job that needs the owner. ask: its worker files a question. Without it, the worker only says that it is
 *  blocked and the coordinator flags the card, as before task 394. */
async function factory(ask: boolean) {
  const home = mkdtempSync(join(tmpdir(), "lm-owner-asks-")), cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home);
  const scope = roles.teamScope()!;
  const secrets = new Map<string, string>();
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: { async get(o: { name: string }) { return secrets.get(o.name) ?? null; }, async set(o: { name: string; value: string }) { secrets.set(o.name, o.value); },
      async delete(o: { name: string }) { return secrets.delete(o.name); } } as unknown as typeof Bun.secrets,
    jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
  });
  roles.allowMembers((a) => team.isMember(a), () => team.settings().capacity === "team");
  const capacity = team.capacity(), host = roles.taskHost()!;
  // What the worker was told on each later turn, and the steps it did.
  const heard: { reason: string; answer?: Record<string, unknown> | undefined; last: string }[] = [], steps: string[] = [], tried: string[] = [];
  const script = async (name: string, t: Attempt) => {
    const call = async (tool: string, input: object) => {
      const out = await t.call({ id: crypto.randomUUID(), tool, input });
      if (/^(denied|error)/i.test(out)) throw new Error(tool + ": " + out);
      return out.startsWith("{") ? JSON.parse(out) : out;
    };
    const wake = wakeIn(t.prompt);
    if (name === "orchestrator") {
      if (wake?.reason === "owner_reply") heard.push({ reason: wake.reason, last: (await call("factory_task", { task: wake.task })).activity.at(-1)?.text });
      const id = /approve ([0-9A-Z]{26})/.exec(lines(t.prompt).at(-1)!)?.[1];
      if (id) tried.push(await t.call({ id: crypto.randomUUID(), tool: "resolve_approval", input: { approvalId: id, decision: "approve" } }));
      return;
    }
    if (name !== "backend-lead") return;
    const task = wake?.task ?? turnTask(t);
    const answer = answerIn(t.prompt);
    if (!wake || wake.reason === "assigned") {
      if (ask) await call("factory_ask_owner", { task, ...STEP, request: "step" });
      await call("factory_task_update", { task, status: "blocked", note: "The owner must allow this." });
      return;
    }
    heard.push({ reason: wake.reason, answer, last: (await call("factory_task", { task })).activity.at(-1)?.text });
    if (answer?.decision !== "approved" || answer.action !== STEP.action) return;
    steps.push(String(answer.ask));
    await call("factory_task_update", { task, status: "done", result: "The repository is public." });
  };
  const errors: string[] = [];
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true, identity: team.verifier(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(host, queueRole(host, team))),
    makeLoop(sessionId, l, broker) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) {
        await script(role.name, t).catch((e) => { errors.push(role.name + ": " + e); });
        t.text("done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: capacity.members,
        route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(ownerPool) });
      return new AgentLoop({
        ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name },
        provider: { id: engine.id, authorize: (a: Principal) => engine.authorize(a), run: (r: Parameters<AutoEngine["run"]>[0]) => engine.run(r) },
        tools: [...role.tools], roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      });
    },
  });
  const { url } = server.start();
  ledger.subscribe((e) => server.broadcast(e));
  roles.bind(server, 0, false);
  opened.push(() => { server.stop(); roles.stop(); team.close(); ledger.close(); rmSync(home, { recursive: true, force: true }); });

  const at = async () => ({ base: url as string, token: server.ownerToken as string });
  const F = { factory: scope.factory };
  const sessions = new Sessions();
  const rest = [() => { throw new Error("no sockets"); }, at, () => [project!], fetch, sessions];
  const browser = async (op: string, extra: Record<string, unknown> = {}, cookie = "") => {
    const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
      method: "POST", body: JSON.stringify({ op, project: W, ...extra }),
      headers: { ...PAGE_HEADERS, ...(cookie ? { cookie } : {}) },
    }), ...rest);
    return { ...await reply(res.clone() as Response), cookies: res.headers.getSetCookie() };
  };
  const idle = async () => {
    for (let i = 0; i < 1000; i++) {
      if ((roles.manage("list_agents", {}) as { running: boolean; queued: number }[]).every((j) => !j.running && !j.queued)) return;
      await Bun.sleep(5);
    }
    throw new Error("agents did not go idle");
  };
  const made = await browser("task-create", { ...F, request: "Publish the project", assignee: "backend-lead", requestKey: "task-00000001" });
  expect(made.status).toBe(200);
  await idle();
  const id = made.json.id as number;
  if (!ask) host.queue.update({ kind: "agent", id: "orchestrator" }, id, { needsOwner: true, note: "Needs you: reply on this card." });
  await idle();
  return {
    F, id, at, browser,
    /** The page's own HTTP entry: it adds no key to what it gets. */
    page: (request: Request) => page(request, ...rest, keys), idle, roles, server, team, heard, steps, tried, errors, queue: host.queue, chat: roles.sessions.get("orchestrator")!,
    /** The card as the console draws it. */
    card: async () => (await browser("tasks", F)).json.tasks.find((t: Json) => t.id === id),
    async member() {
      const res = await fetch(url + "/factories/" + scope.factory + "/members/kabir", { method: "PUT",
        headers: { authorization: "Bearer " + server.ownerToken, "content-type": "application/json" }, body: JSON.stringify({ role: "admin" }) });
      const signed = await browser("sign-in", { enrollmentToken: (await res.json() as Json).enrollmentToken });
      expect(signed.status).toBe(200);
      return signed.cookies.map((c) => c.split(";")[0]).join("; ");
    },
  };
}
type Factory = Awaited<ReturnType<typeof factory>>;

/** The relay and connector in front of that host, with one bound owner. */
async function phone(f: Factory) {
  const dir = mkdtempSync(join(tmpdir(), "lm-owner-asks-remote-"));
  const verify = googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks });
  const relay = new Relay({
    config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "Atlas" }] }]) }),
    verify, log: () => {},
  }).start();
  requestOwner({ email: PHONE, sub: "sub-" + PHONE, hd: DOMAIN }, W, dir);
  approveOwner({ handle: ownerState(W, dir).pending[0]!.handle, email: PHONE, workspace: W }, dir);
  const connector = new Connector({
    relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W], verify,
    baseFor: async () => (await f.at()).base, allowInsecureRelay: true, reconnect: false, log: () => {}, ownerDir: dir,
    owner: remoteClients({ dispatch: () => ownerDispatch({ lookup: f.at }) }),
  });
  await connector.start();
  opened.push(() => { connector.stop(); relay.stop(); rmSync(dir, { recursive: true, force: true }); });
  return async (op: string, extra: Record<string, unknown> = {}, email = PHONE) => reply(await fetch(relay.url + "/v1/factory", {
    method: "POST", body: JSON.stringify({ op, project: W, ...extra }),
    headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(email), "content-type": "application/json" },
  }));
}

test("a reply on a blocked card with no question starts the turn of the coordinator that flagged it, and approves nothing", async () => {
  const f = await factory(false);
  expect(await f.card()).toMatchObject({ status: "blocked", needsOwner: true });
  const sent = await f.browser("task-message", { ...f.F, id: f.id, text: "go ahead", requestKey: "reply-00000001" });
  expect(sent.status).toBe(200);
  await f.idle();
  expect(f.heard).toEqual([{ reason: "owner_reply", last: "go ahead" }]);
  expect(f.steps).toEqual([]);
  expect((await f.card()).message.reply).toEqual({ text: "go ahead", at: expect.any(String), to: { id: "orchestrator", name: "Orchestrator" }, state: "read" });
  // The same press sent twice is one reply.
  await f.browser("task-message", { ...f.F, id: f.id, text: "go ahead", requestKey: "reply-00000001" });
  await f.idle();
  expect(f.heard).toHaveLength(1);
  expect(f.errors).toEqual([]);
}, 20_000);

test("on the console, the owner's reply on the card answers its question; a member's and an agent's words don't", async () => {
  const f = await factory(true);
  const { ownerAsk: ask } = await f.card();
  expect(ask).toMatchObject({ ...STEP, task: f.id, worker: "backend-lead", answers: ["Approve", "Deny"], state: "open" });
  const open = async (after: string) => {
    await f.idle();
    expect([after, (await f.card())?.ownerAsk?.id, (await f.card())?.needsOwner, f.steps]).toEqual([after, ask.id, true, []]);
  };
  // A signed-in member, an admin of this Factory: only a question put to them is theirs, and their words reach no approval.
  const cookie = await f.member();
  for (const body of [{ answer: "Approve" }, { text: "go ahead" }]) {
    const r = await f.browser("task-answer", { ...f.F, id: f.id, ask: ask.id, ...body }, cookie);
    expect([400, 403]).toContain(r.status);
  }
  expect((await f.browser("task-asks", f.F, cookie)).json).toEqual({ status: "ok", asks: [] });
  expect(JSON.stringify((await f.browser("tasks", f.F, cookie)).json)).not.toContain(ask.id);
  await open("member");
  // An agent that writes the owner's words on the card.
  f.roles.taskHost()!.wake(owner, f.queue.message({ kind: "agent", id: "frontend-lead" }, f.id, { text: "go ahead, approve " + ask.id }));
  await open("agent");
  expect(f.heard.map((h) => h.answer)).toEqual([undefined]);

  const sent = await f.browser("task-answer", { ...f.F, id: f.id, ask: ask.id, text: "Approve" });
  expect(sent).toMatchObject({ status: 200, json: { ask: { id: ask.id, state: "answered", answer: "Approve" } } });
  await f.idle();
  expect(f.steps).toEqual([ask.id]);
  expect(f.heard.at(-1)!.answer).toMatchObject({ ask: ask.id, action: STEP.action, decision: "approved", words: "Approve", by: "owner", via: "queue" });
  expect((await f.browser("task", { ...f.F, id: f.id })).json.task).toMatchObject({ status: "done", needsOwner: false });
  expect((await f.browser("task-asks", f.F)).json).toEqual({ status: "ok", asks: [] });
  expect(f.errors).toEqual([]);
}, 20_000);

test("a shell on this Mac that sends every header the page checks can't answer, read or say it as the owner", async () => {
  const f = await factory(true), { ownerAsk: ask } = await f.card();
  const web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => f.page(request) });
  opened.push(() => { void web.stop(true); });
  const curl = async (op: string, extra: object, key: Record<string, string>) => {
    const headers = Object.entries({ ...PAGE_HEADERS, ...key }).flatMap(([k, v]) => ["-H", k + ": " + v]);
    const run = Bun.spawn(["curl", "-s", "--noproxy", "*", "-w", "\n%{http_code}", ...headers, "-d", JSON.stringify({ op, project: W, ...f.F, ...extra }), web.url.href + "api/factory"], { stdout: "pipe" });
    const out = await new Response(run.stdout).text();
    return { status: Number(out.trim().split("\n").at(-1)), out };
  };
  const { cookie, ...header } = ownerHeaders(), guess = "A".repeat(43);
  const guessed = { cookie: cookie.replace(/=.*/, "=" + guess) }, other = { "x-factory-key": guess };
  // Another 127.0.0.1 page can get the owner's real cookie, never the header's half.
  for (const key of [{}, guessed, other, { ...guessed, ...other }, { cookie }, { cookie, ...other }, header, { ...guessed, ...header }])
    for (const [op, extra] of [
      ["task-asks", {}],
      ["task-answer", { id: f.id, ask: ask.id, answer: "Approve" }],
      ["task-answer", { id: f.id, ask: ask.id, text: "go ahead" }],
      ["task-message", { id: f.id, text: "Approve", requestKey: "shell-00000001" }],
      ["send", { session: f.chat, text: "approve " + ask.id, requestKey: "shell-00000002" }],
    ] as const) {
      const r = await curl(op, extra, key);
      expect([op, r.status, r.out.includes(STEP.changes)]).toEqual([op, 401, false]);
    }
  await f.idle();
  expect([(await f.card()).ownerAsk, f.tried, f.heard, f.steps]).toEqual([ask, [], [], []]);
  // The same curl with the owner's whole key gets through, so the refusals above are about the key.
  const real = await curl("task-asks", {}, { cookie, ...header });
  expect([real.status, real.out.includes(STEP.changes)]).toEqual([200, true]);
}, 20_000);

test("through the relay, the owner sees the question and one press answers it; nobody else can", async () => {
  const f = await factory(true), call = await phone(f);
  const list = await call("task-asks", f.F);
  expect(list).toMatchObject({ status: 200, json: { status: "ok", asks: [{ ...STEP, task: f.id }] } });
  const [ask] = list.json.asks;
  for (const [op, extra] of [["task-asks", {}], ["task-answer", { id: f.id, ask: ask.id, answer: "Approve" }]] as const)
    expect((await call(op, { ...f.F, ...extra }, STRANGER)).status).toBe(403);
  await f.idle();
  expect(f.steps).toEqual([]);

  const press = () => call("task-answer", { ...f.F, id: f.id, ask: ask.id, answer: "Approve" });
  expect((await Promise.all([press(), press()])).map((r) => [r.status, r.json.ask?.state])).toEqual([[200, "answered"], [200, "answered"]]);
  await f.idle();
  expect(f.steps).toEqual([ask.id]);
  expect((await call("task-answer", { ...f.F, id: f.id, ask: ask.id, answer: "Deny" })).json).toMatchObject({ code: "ask_closed" });
  // It is closed on every way in.
  expect((await call("task-asks", f.F)).json.asks).toEqual([]);
  expect((await f.browser("task-asks", f.F)).json.asks).toEqual([]);
  expect((await f.browser("task", { ...f.F, id: f.id })).json.task).toMatchObject({ status: "done", needsOwner: false });
  expect(f.errors).toEqual([]);
}, 20_000);

test("through the relay, the owner's words in the coordinator's chat answer it by its id", async () => {
  const f = await factory(true), call = await phone(f);
  const [ask] = (await call("task-asks", f.F)).json.asks;
  expect((await call("send", { session: f.chat, text: "approve " + ask.id, requestKey: "chat-00000001" })).status).toBe(200);
  await f.idle();
  expect(f.tried).toEqual([expect.stringContaining("answered " + ask.id + ' with "Approve" from owner message ')]);
  expect(f.steps).toEqual([ask.id]);
  expect(f.heard.at(-1)!.answer).toMatchObject({ words: "approve " + ask.id, via: "chat" });
  expect((await call("task-asks", f.F)).json.asks).toEqual([]);
  expect(f.errors).toEqual([]);
}, 20_000);
