// Task 702: the bridge's `agent-settings` op reads and changes the owner's "Maximum agents" with the owner bearer, the relay
// and connector gates pass it for the owner only, and the Queue keeps the host's reason for a waiting job. Synthetic host only.
import assert from "node:assert/strict";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions, signedIn } from "../lib/session";
import { agentSettingsView, agentsWorking, parseMaxAgents } from "../lib/agent-settings";
import { decodeBoard } from "../lib/tasks";
import { REMOTE_OPS, ownerOp, relayOp, remoteOp } from "../../../packages/remote/src/policy";

let failures = 0, passes = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 6).join("\n   ")); }
}
const [alpha, beta] = projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta" }));
const OWNER = "sah_owner_agent_settings_fixture", OLD = "sah_old_host_fixture", MEMBER = "sah_member_agent_settings_fixture";
const calls: { path: string; method: string; body: unknown }[] = [];
let max = 999, fixed = false, dreaming: object | undefined, awake: object | undefined;
async function transport(url: string, init: RequestInit) {
  const req = new Request(url, init), u = new URL(req.url), auth = req.headers.get("authorization");
  const body = req.method === "GET" ? undefined : await req.json();
  calls.push({ path: u.pathname, method: req.method, body });
  if (auth === "Bearer " + OLD) return Response.json({ error: "not found" }, { status: 404 });
  if (auth !== "Bearer " + OWNER) return Response.json({ error: "Owner required" }, { status: 403 });
  if (u.pathname !== "/agents/settings") return Response.json({ error: "not found" }, { status: 404 });
  if (fixed && req.method === "PATCH") return Response.json({ error: "This host was started with --parallel-workers 4, which sets the number.", code: "conflict" }, { status: 409 });
  if (req.method === "PATCH") max = (body as { maxAgents?: number }).maxAgents ?? max;
  if (dreaming && req.method === "PATCH") {
    const { dreaming: own, dreamingAll: all } = { ...dreaming, dreaming: (dreaming as { own?: boolean | null }).own, dreamingAll: (dreaming as { all?: boolean }).all, ...body as object } as { dreaming?: boolean | null; dreamingAll?: boolean };
    dreaming = { ...dreaming, on: own ?? !!all, ...(all === undefined ? {} : { own, all }) };
  }
  return Response.json({ version: 1, maxAgents: max, defaultMaxAgents: 999, working: 9, ...(fixed ? { fixed: true } : {}), ...(dreaming ? { dreaming } : {}), ...(awake ? { awake } : {}), token: OWNER });
}
const hosts: Record<string, string> = { [alpha.id]: OWNER, [beta.id]: OLD };
const store = new Sessions();
async function run(body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  calls.length = 0;
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op: "agent-settings", project: alpha.id, ...body }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...headers },
  }), () => { throw new Error("no sockets"); }, async p => ({ base: "http://127.0.0.1:4310", token: hosts[p.id]! }),
  () => [alpha, beta], transport, store);
  return { status: res.status, json: await res.json() };
}

await test("the owner reads the maximum and changes it, and gets nothing else", async () => {
  assert.deepEqual(await run(), { status: 200, json: { status: "ok", maxAgents: 999, defaultMaxAgents: 999, fixed: false, working: 9 } });
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "GET", body: undefined }]);
  assert.deepEqual((await run({ maxAgents: 3 })).json, { status: "ok", maxAgents: 3, defaultMaxAgents: 999, fixed: false, working: 9 });
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "PATCH", body: { maxAgents: 3 } }]);
});

await test("anything but a whole number from 1 up is refused before the host is asked", async () => {
  for (const maxAgents of [0, -1, 2.5, "9", null, 1e300]) {
    assert.equal((await run({ maxAgents })).status, 400, String(maxAgents));
    assert.deepEqual(calls, []);
  }
  assert.equal((await run({ session: "s_1" })).status, 400);
  assert.deepEqual(["7", " 12 ", "999"].map(parseMaxAgents), [7, 12, 999]);
  assert.deepEqual(["", "0", "2.5", "-4", "1e3", "x"].map(parseMaxAgents), Array(6).fill(undefined));
});

await test("the owner keeps the Mac awake, and the page gets only what it shows", async () => {
  awake = { on: true, battery: false, holding: false, waits: "This Mac runs on battery now, so it may go to sleep.", secret: OWNER };
  const shown = { on: true, battery: false, holding: false, waits: "This Mac runs on battery now, so it may go to sleep." };
  assert.deepEqual((await run({ keepAwake: true })).json.awake, shown);
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "PATCH", body: { keepAwake: true } }]);
  await run({ keepAwakeOnBattery: false });
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "PATCH", body: { keepAwakeOnBattery: false } }]);
  for (const bad of [{ keepAwake: "on" }, { keepAwakeOnBattery: 1 }, { keepAwake: null }]) {
    assert.equal((await run(bad)).status, 400);
    assert.deepEqual(calls, []);
  }
  awake = undefined;
  assert.equal("awake" in (await run()).json, false);
});

await test("the owner switches Dreaming, and the page gets only what it shows", async () => {
  dreaming = { on: false, today: 2, most: 12, last: 1, waits: "The account is 72% used.", secret: OWNER };
  const shown = { today: 2, most: 12, waits: "The account is 72% used." };
  assert.deepEqual((await run()).json.dreaming, { on: false, ...shown });
  assert.deepEqual((await run({ dreaming: true })).json, { status: "ok", maxAgents: 3, defaultMaxAgents: 999, fixed: false, working: 9, dreaming: { on: true, ...shown } });
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "PATCH", body: { dreaming: true } }]);
  for (const bad of ["on", 1]) {
    assert.equal((await run({ dreaming: bad })).status, 400);
    assert.deepEqual(calls, []);
  }
  dreaming = { on: true, today: 2, most: 6, less: "LM can't see how much of the account is used.", secret: OWNER };
  assert.deepEqual((await run()).json.dreaming, { on: true, today: 2, most: 6, less: "LM can't see how much of the account is used." });
  dreaming = undefined;
  assert.equal("dreaming" in (await run()).json, false);
});

await test("Dreaming in all projects, and this project's own choice", async () => {
  const more = { today: 2, most: 48, each: 12, next: 1_800_000_000_000, jobs: { started: 3, finished: 2 } };
  dreaming = { on: false, own: null, all: false, last: 1, secret: OWNER, ...more };
  assert.deepEqual((await run()).json.dreaming, { on: false, own: null, all: false, ...more });
  assert.deepEqual((await run({ dreamingAll: true })).json.dreaming, { on: true, own: null, all: true, ...more });
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "PATCH", body: { dreamingAll: true } }]);
  assert.deepEqual((await run({ dreaming: false })).json.dreaming, { on: false, own: false, all: true, ...more });
  // Null goes back to the choice for all projects.
  assert.deepEqual((await run({ dreaming: null })).json.dreaming, { on: true, own: null, all: true, ...more });
  assert.deepEqual(calls, [{ path: "/agents/settings", method: "PATCH", body: { dreaming: null } }]);
  for (const bad of ["on", 1, null]) {
    assert.equal((await run({ dreamingAll: bad })).status, 400);
    assert.deepEqual(calls, []);
  }
  dreaming = { on: true, own: true, all: false, ...more, next: null, waits: "It is 90% used.", since: 5, until: 9, less: 4, jobs: "many" };
  assert.deepEqual((await run()).json.dreaming, { on: true, own: true, all: false, today: 2, most: 48, each: 12, waits: "It is 90% used.", since: 5, until: 9 });
  dreaming = undefined;
});

await test("an older host is unsupported, and the host's own refusal keeps its words", async () => {
  assert.deepEqual((await run({ project: beta.id })).json, { status: "unsupported" });
  fixed = true;
  assert.equal((await run()).json.fixed, true);
  const refused = await run({ maxAgents: 9 });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /--parallel-workers 4/);
  fixed = false;
  assert.equal(agentSettingsView({ maxAgents: 0 }), undefined);
});

await test("a teammate never reaches it: not through the page, the relay or the connector", async () => {
  const session = store.create({ project: alpha.id, base: "http://127.0.0.1:4310", token: MEMBER, principal: "user:kabir", factories: ["software-factory"] });
  const cookie = signedIn(session).map(c => c.split(";")[0]).join("; ");
  for (const body of [{}, { maxAgents: 5 }]) {
    assert.equal((await run(body, { cookie })).status, 403);
    assert.deepEqual(calls, []);
  }
  assert.deepEqual([ownerOp("agent-settings"), relayOp("agent-settings"), remoteOp("agent-settings"), REMOTE_OPS.has("agent-settings")], [true, true, false, false]);
});

await test("the Queue keeps how many agents work and why a job waits; an older host sends neither", () => {
  const task = { id: 7, revision: 1, title: "Fix the login page", status: "queued", waiting: "Waiting for room on this Mac: memory 93% used." };
  const board = decodeBoard({ viewer: { canCreate: true, canEdit: true }, workers: [], tasks: [task, { ...task, id: 8, waiting: 5 }],
    agents: { working: 12, max: 999, problem: "LM can't measure this Mac's memory." } });
  assert.ok(board.access === "ready");
  assert.deepEqual(board.agents, { working: 12, problem: "LM can't measure this Mac's memory." });
  assert.deepEqual(board.tasks.map(t => t.waiting), [task.waiting, undefined]);
  // The page server sends it decoded already. Decoding again keeps both.
  assert.deepEqual(decodeBoard(board), board);
  const old = decodeBoard({ viewer: {}, workers: [], tasks: [] });
  assert.ok(old.access === "ready" && !("agents" in old));
  assert.deepEqual([0, 1, 12].map(agentsWorking), ["No agents working", "1 agent working", "12 agents working"]);
});

console.log(passes + " passed, " + failures + " failed");
if (failures) process.exit(1);
