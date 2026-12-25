// Plain sessions next to Factory agents on one host (#727, #1025). A plain
// (non-agent) chat sends exactly what it has, as before #727: no level when
// nothing is set, its own pick, an older saved level unchanged, or the host's
// --effort. Factory agents keep the four-choice rules and their Factory
// default. The real Claude and Codex adapters run fake binaries, so every
// assertion is on the actual Claude argv and Codex turn/start params.
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, WorkspaceManager, type EffortChoice } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import { Roles } from "../src/roles";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);
const owner = { kind: "user", id: "owner" } as const;
const all = ["low", "medium", "high", "xhigh", "max", "ultra"];
const agentSpec = (name: string) => ({ name, description: "Effort fixture.", instructions: "Reply.", mode: "on-demand" });

type Sent = { engine: "claude"; argv: string[] } | { engine: "codex"; params: Record<string, unknown> };

/** Real adapters on fake binaries that record what each turn actually received. */
function engines(root: string) {
  const log = join(root, "sent.jsonl");
  const efforts = join(root, "efforts.json");
  writeFileSync(efforts, JSON.stringify(all));
  const bin = (name: string, program: string) => {
    const path = join(root, name);
    writeFileSync(path, "#!" + process.execPath + "\nconst send = (x) => console.log(JSON.stringify(x));\n" +
      "const { appendFileSync, readFileSync } = require(\"node:fs\");\n" + program, { mode: 0o700 });
    return path;
  };
  const claude = bin("claude", `
if (process.argv.includes("--version")) { console.log("2.1.321 (Claude Code)"); process.exit(0); }
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ engine: "claude", argv: process.argv.slice(2) }) + "\\n");
for await (const line of console) {
  send({ type: "system", subtype: "init", session_id: "s" });
  send({ type: "result", subtype: "success", session_id: "s", result: "ok" });
  break;
}`);
  const codex = bin("codex", `
const efforts = JSON.parse(readFileSync(${JSON.stringify(efforts)}, "utf8")).map((reasoningEffort) => ({ reasoningEffort }));
for await (const line of console) {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") reply({});
  if (m.method === "account/read") reply({ account: { type: "chatgpt" } });
  if (m.method === "account/rateLimits/read") reply({});
  if (m.method === "model/list") reply({ data: [{ model: "gpt-x", isDefault: true, supportedReasoningEfforts: efforts }] });
  if (m.method === "thread/start" || m.method === "thread/resume") reply({ model: "gpt-x", thread: { id: "t" } });
  if (m.method === "turn/start") {
    const { input, ...params } = m.params;
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ engine: "codex", params }) + "\\n");
    reply({ turn: { id: "u" } });
    send({ method: "item/completed", params: { threadId: "t", item: { type: "agentMessage", text: "ok" } } });
    send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } });
  }
}`);
  const store = new Accounts(root);
  store.token = async () => "fake-oauth";
  const sent = (): Sent[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { claude: new Claude(store, claude), codex: new Codex(store, codex), sent, advertise: (l: string[]) => writeFileSync(efforts, JSON.stringify(l)) };
}

/** One host as main.ts wires it: a Factory role's session gets the agent rules
 *  and the Factory default; every other session gets neither. */
function host(root: string, e: ReturnType<typeof engines>, hostEffort?: EffortChoice) {
  const ledger = new Ledger(join(root, "events.db"));
  const roles = new Roles(ledger, root, root, { orchestrator: { accepts: [], ask: [], deny: [], playbook: "/missing" } });
  const engine = { current: "claude" as "claude" | "codex" };
  const server = new HarnessServer({
    ledger, owner, agents: roles, broker: new CapabilityBroker(),
    makeLoop: (sessionId, l, broker) => {
      const role = roles.forSession(sessionId, root);
      const effortDefault = role ? roles.effortDefault() : undefined;
      const provider = new AutoEngine({
        owner: owner.id, cwd: root, scope: role?.name ?? "main", ...(role ? { accepts: role.accepts } : {}),
        route: { preferred: "claude" }, adapters: { claude: e.claude, codex: e.codex },
        pool: { accounts: async () => [{ name: "demo", tags: [], provider: engine.current }], limits: () => undefined, record() {} },
      });
      return new AgentLoop({
        provider, owner, ledger: l, sessionId, broker, tools: [],
        agent: { kind: "agent", id: role?.name ?? "main" },
        ...(hostEffort ? { effort: hostEffort } : {}),
        ...(effortDefault ? { effortDefault } : {}),
        ...(role ? { factoryAgent: true } : {}),
        workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected attach"); }),
      });
    },
  });
  roles.bind(server, 0, false);
  const call = async (method: string, path: string, body?: unknown, token = server.ownerToken) => {
    const response = await server["route"](new Request("http://localhost" + path, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    }), { upgrade: () => false });
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  };
  /** Run one owner turn on an engine (a Queue wake turn with `wake`); returns what that engine received. */
  const turn = async (session: string, on: "claude" | "codex", wake = false) => {
    engine.current = on;
    const before = e.sent().length;
    await server.submit(session, owner, "go", "main", [], wake
      ? { wake: { eventId: crypto.randomUUID(), task: 1, revision: 1, reason: "assigned" }, initiator: owner } : {}).done;
    const done = [...ledger.events(session)].reverse().find((x) => x.kind === "turn.completed")!.payload as Record<string, unknown>;
    const got = e.sent().slice(before);
    return { done, sent: got.at(-1) };
  };
  /** The effort level each engine actually received in one turn on each. */
  const levels = async (session: string, wake = false) => {
    const c = (await turn(session, "claude", wake)).sent as { argv: string[] } | undefined;
    const x = (await turn(session, "codex", wake)).sent as { params: Record<string, unknown> } | undefined;
    const i = c ? c.argv.indexOf("--effort") : -1;
    return {
      claude: c ? (i < 0 ? "no --effort" : "--effort " + c.argv[i + 1]) : "no turn",
      codex: x ? ("effort" in x.params ? "effort " + String(x.params.effort) : "no effort") : "no turn",
    };
  };
  const agents = async () => {
    const r = await call("GET", "/agents");
    return Object.fromEntries((r.body as unknown as { name: string; effort: Record<string, unknown> }[]).map((a) => [a.name, a.effort]));
  };
  const prefs = (session: string) => ledger.events(session).filter((x) => x.kind === "ext.effort.preference").length;
  return { ledger, roles, server, call, turn, levels, agents, prefs, close: () => { server.stop(); ledger.close(); } };
}

const plainSession = (h: ReturnType<typeof host>, legacy?: Record<string, string>) => {
  const id = h.ledger.createSession();
  if (legacy) h.ledger.append(id, { kind: "ext.effort.preference", author: { kind: "system", id: "effort" }, payload: { settings: legacy, changedBy: owner.id } });
  h.server.adopt(id);
  return id;
};
const options = [
  { value: "high", sends: { claude: "high", codex: "high" } },
  { value: "xhigh", sends: { claude: "xhigh", codex: "xhigh" } },
  { value: "max", sends: { claude: "max", codex: "max" } },
  { value: "ultra", sends: { claude: "ultracode", codex: "ultra" } },
];

test("one host: a plain chat sends no level until its owner picks one, older levels as before, and agents and @* never touch it", async () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-plain-effort-"));
  const e = engines(root);
  let h = host(root, e);
  let plain = "", legacy = "", perProvider = "";
  try {
    h.roles.manage("create_agent", agentSpec("ci-agent"));
    h.roles.manage("create_agent", agentSpec("docs"));
    plain = plainSession(h);
    legacy = plainSession(h, { shared: "low" });
    perProvider = plainSession(h, { shared: "low", claude: "max" });

    // (a) Nothing set: no level reaches either engine (as on dev), and the view says so.
    expect(await h.levels(plain)).toEqual({ claude: "no --effort", codex: "no effort" });
    expect((await h.call("GET", "/session/" + plain + "/effort?stream=main")).body).toEqual({
      effort: { scope: "session", value: null, source: "unset", options, lastSent: null },
    });
    expect(h.server.effort(plain, owner, "main", "")).toContain("No effort level is sent; Claude and Codex use their provider default");

    // (b) The owner's pick is sent; an older saved level is sent exactly as before.
    const picked = await h.call("POST", "/session/" + plain + "/effort", { streamId: "main", value: "max" });
    expect(picked).toMatchObject({ status: 200, body: { effort: { scope: "session", value: "max", source: "session", options } } });
    expect(await h.levels(plain)).toEqual({ claude: "--effort max", codex: "effort max" });
    expect(await h.levels(legacy)).toEqual({ claude: "--effort low", codex: "effort low" });
    expect(await h.levels(perProvider)).toEqual({ claude: "--effort max", codex: "effort low" });
    expect((await h.call("GET", "/session/" + legacy + "/effort")).body.effort).toMatchObject({
      scope: "session", value: null, source: "legacy", current: { claude: "low", codex: "low" },
      lastSent: { provider: "codex", requested: "low", sent: "low" } });

    // (c) A Factory agent runs the Factory default (xhigh). The agent view keeps its exact shape.
    expect(await h.levels(h.roles.sessions.get("ci-agent")!)).toEqual({ claude: "--effort xhigh", codex: "effort xhigh" });
    const listed = await h.agents();
    for (const name of ["ci-agent", "docs"]) expect(Object.keys(listed[name]!).sort()).toEqual(["default", "lastSent", "options", "source", "value"]);
    expect(listed["docs"]).toEqual({ value: "xhigh", default: "xhigh", source: "default", options, lastSent: null });
    expect(listed["ci-agent"]).toMatchObject({ value: "xhigh", default: "xhigh", source: "default", lastSent: { provider: "codex", requested: "xhigh", sent: "xhigh" } });

    // (d) /effort @* max: every agent sends max; the plain chats are untouched.
    const plainBefore = (await h.call("GET", "/session/" + plain + "/effort")).body.effort as Record<string, unknown>;
    const reply = h.server.effort(h.roles.sessions.get("orchestrator")!, owner, "main", "@* max");
    expect(reply).toContain("Factory default for agents: max");
    expect(reply).not.toContain("@main");
    for (const name of ["ci-agent", "docs"]) expect(await h.levels(h.roles.sessions.get(name)!)).toEqual({ claude: "--effort max", codex: "effort max" });
    // A Queue wake turn uses the agent's effort exactly as any agent turn does.
    const woken = h.roles.sessions.get("docs")!;
    expect(await h.levels(woken, true)).toEqual({ claude: "--effort max", codex: "effort max" });
    expect(h.ledger.events(woken).filter((x) => x.kind === "ext.queue.wake").length).toBe(2);
    expect(Object.values(await h.agents()).map((v) => [v.value, v.source])).toEqual([["max", "agent"], ["max", "agent"], ["max", "agent"]]);
    expect(h.prefs(plain)).toBe(1);
    expect(h.prefs(legacy)).toBe(1);
    expect((await h.call("GET", "/session/" + plain + "/effort")).body.effort).toMatchObject({ value: plainBefore.value, source: plainBefore.source });
    expect(await h.levels(legacy)).toEqual({ claude: "--effort low", codex: "effort low" });
  } finally { h.close(); }

  // (e) After a restart over the same ledger, all of it still holds.
  h = host(root, e);
  try {
    for (const id of [plain, legacy, perProvider]) h.server.adopt(id);
    const fresh = plainSession(h);
    expect(await h.levels(fresh)).toEqual({ claude: "no --effort", codex: "no effort" });
    expect((await h.call("GET", "/session/" + plain + "/effort")).body.effort).toMatchObject({ value: "max", source: "session" });
    expect(await h.levels(plain)).toEqual({ claude: "--effort max", codex: "effort max" });
    expect(await h.levels(legacy)).toEqual({ claude: "--effort low", codex: "effort low" });
    expect(await h.levels(perProvider)).toEqual({ claude: "--effort max", codex: "effort low" });
    expect(await h.levels(h.roles.sessions.get("docs")!)).toEqual({ claude: "--effort max", codex: "effort max" });
    expect(h.roles.effortDefault()).toEqual({ shared: "max" });
    expect((await h.agents())["docs"]).toMatchObject({ value: "max", default: "max", source: "agent" });
  } finally { h.close(); }
});

test("the session route: agent sessions are refused with agent_session, non-owners and invalid values change nothing, the args form still works, and an unsupported pick is kept", async () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-plain-effort-"));
  const e = engines(root);
  const h = host(root, e);
  try {
    h.roles.manage("create_agent", agentSpec("ci-agent"));
    const agent = h.roles.sessions.get("ci-agent")!;
    const plain = plainSession(h);
    const path = (id: string) => "/session/" + id + "/effort";

    // A Factory agent's session is never read or written here.
    const agentBefore = (await h.agents())["ci-agent"];
    expect(await h.call("GET", path(agent))).toMatchObject({ status: 409, body: { code: "agent_session", agent: "ci-agent" } });
    expect(await h.call("POST", path(agent), { streamId: "main", value: "max" })).toMatchObject({ status: 409, body: { code: "agent_session", agent: "ci-agent" } });
    expect(h.prefs(agent)).toBe(0);
    expect((await h.agents())["ci-agent"]).toEqual(agentBefore);

    // Non-owners and invalid values: refused, nothing written.
    const invite = h.server.mintInvite(plain, "driver");
    const guest = (await h.call("POST", "/join/" + invite, { name: "guest" })).body.token as string;
    expect((await h.call("GET", path(plain), undefined, guest)).status).toBe(403);
    expect((await h.call("POST", path(plain), { streamId: "main", value: "max" }, guest)).status).toBe(403);
    for (const bad of ["medium", "low", "ultracode", "default", "", null, 3])
      expect(await h.call("POST", path(plain), { streamId: "main", value: bad })).toMatchObject({ status: 400, body: { code: "invalid" } });
    expect((await h.call("POST", path(plain), { streamId: "nope", value: "max" })).status).toBe(404);
    for (const junk of [3, "max", ["max"]]) expect((await h.call("POST", path(plain), junk)).status).toBe(400);
    expect((await h.call("GET", path(plain) + "?stream=nope")).status).toBe(404);
    expect(h.prefs(plain)).toBe(0);
    expect((await h.call("GET", path(plain))).body.effort).toMatchObject({ value: null, source: "unset" });

    // The CLI/attach args form still works, and now also returns the view.
    const args = await h.call("POST", path(plain), { streamId: "main", args: "high" });
    expect(args).toMatchObject({ status: 200, body: { message: expect.stringContaining("Claude high · Codex high · from the next turn"),
      effort: { scope: "session", value: "high", source: "session" } } });
    expect((await h.call("POST", path(plain), { streamId: "main", args: "codex xhigh" })).status).toBe(400);
    expect((await h.call("POST", path(agent), { streamId: "main", args: "" })).body).not.toHaveProperty("effort");

    // An engine that cannot run the pick ends the turn with effort_unsupported; the pick is kept.
    await h.call("POST", path(plain), { streamId: "main", value: "max" });
    e.advertise(["low", "medium", "high", "xhigh"]);
    const before = e.sent().length;
    const refused = await h.turn(plain, "codex");
    expect(refused.done).toMatchObject({ stopReason: "error", code: "effort_unsupported" });
    expect(e.sent().length).toBe(before);
    expect((await h.call("GET", path(plain))).body.effort).toMatchObject({
      value: "max", source: "session", lastSent: { provider: "codex", requested: "max", sent: null, reason: "unsupported: gpt-x offers low, medium, high, xhigh" } });
  } finally { h.close(); }
});

test("a host started with --effort xhigh: a plain chat reports source host and sends it", async () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-plain-effort-"));
  const e = engines(root);
  const h = host(root, e, "xhigh");
  try {
    const plain = plainSession(h);
    expect((await h.call("GET", "/session/" + plain + "/effort")).body.effort).toMatchObject({ scope: "session", value: "xhigh", source: "host", lastSent: null });
    expect(await h.levels(plain)).toEqual({ claude: "--effort xhigh", codex: "effort xhigh" });
  } finally { h.close(); }
});
