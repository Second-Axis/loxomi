// Member Queue over real sockets on 127.0.0.1: browser -> relay -> connector ->
// fake host (task routes with default-deny visibility). The host is the only
// authority. The connector checks shapes, forwards with the paired member's own
// bearer, and passes host answers through. Nothing external.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import { MemoryEnrollments } from "../src/enrollment";
import { googleVerifier } from "../src/google";
import { makeLog } from "../src/redact";
import { Relay } from "../src/relay";
import { settingsRoute } from "../src/settings";
import { CLIENT_ID, DOMAIN, OWNER_TOKEN, fakeHost, issuer } from "./fixtures";

const ORIGIN = "https://factory.corp.example.com";
const SECRET = "connector-secret-queue-0123456789abcdef";
const W = "e".repeat(64);
const A = "a@" + DOMAIN, B = "b@" + DOMAIN, C = "c@" + DOMAIN;
const u = (e: string) => "user:" + e;
const PRIVATE_TEXT = "quarterly numbers for the board, private to b";
const MESSAGE_TEXT = "here is the discussion text from b";
const RESULT_TEXT = "the result text a wrote";

const logs: string[] = [];
let relay: Relay, connector: Connector, iss: Awaited<ReturnType<typeof issuer>>;
// Models backend c2981d8: removing a member ends their bearers.
const host = fakeHost({ fac1: { [u(A)]: "admin", [u(B)]: "user" }, fac2: { [u(C)]: "admin" } }, { revokeOnRemove: true });
const enrollments = new MemoryEnrollments();
let tB = 0, tA = 0, tTeam = 0;

beforeAll(async () => {
  iss = await issuer();
  relay = new Relay({
    config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "Q" }] }]) }),
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), log: makeLog(() => [], l => logs.push("relay " + l)),
  }).start();
  connector = new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), credentials: enrollments,
    baseFor: async () => host.base, allowInsecureRelay: true, reconnect: false, log: makeLog(() => [SECRET], l => logs.push("connector " + l)) });
  await connector.start();
  tB = host.seedTask("fac1", { requester: u(B), request: PRIVATE_TEXT }).id;
  tA = host.seedTask("fac1", { requester: u(A), request: "a's own private task" }).id;
  tTeam = host.seedTask("fac1", { requester: u(A), request: "shared with the team", visibility: "team" }).id;
  host.seedTask("fac2", { requester: u(C), request: "fac2 task", visibility: "team" });
});
afterAll(() => { connector?.stop(); relay?.stop(); host.server.stop(true); });

async function call(email: string, body: Record<string, unknown>) {
  const r = await fetch(relay.url + "/v1/factory", { method: "POST", body: JSON.stringify({ project: W, ...body }),
    headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(email), "content-type": "application/json" } });
  const text = await r.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json };
}
const pair = (email: string) => call(email, { op: "enroll", enrollmentToken: host.reissue(u(email)) });

describe("pairing gate", () => {
  test("unpaired: every queue op answers 403 enrollment_required and the host sees nothing", async () => {
    const before = host.requests.length;
    for (const body of [{ op: "tasks", factory: "fac1" }, { op: "task", factory: "fac1", id: tB },
      { op: "task-create", factory: "fac1", request: "x", assignee: "builder", requestKey: "k0" },
      { op: "task-update", factory: "fac1", id: tB, revision: 1, status: "done" },
      { op: "task-message", factory: "fac1", id: tB, text: "hi", requestKey: "k0" }]) {
      const r = await call(B, body);
      expect([r.status, r.json.code]).toEqual([403, "enrollment_required"]);
    }
    expect(host.requests.length).toBe(before);
    for (const e of [A, B, C]) expect((await pair(e)).status).toBe(200);
  });
});

describe("the host is the only authority", () => {
  test("a member sees exactly what the host returns: B sees own private + team; A (admin) doesn't see B's private", async () => {
    const b = await call(B, { op: "tasks", factory: "fac1" });
    expect(b.status).toBe(200);
    expect(b.json.tasks.map((t: { id: number }) => t.id)).toEqual([tB, tTeam]);
    expect(b.json.viewer).toEqual({ canCreate: true, canEdit: true });
    const a = await call(A, { op: "tasks", factory: "fac1" });
    expect(a.json.tasks.map((t: { id: number }) => t.id)).toEqual([tA, tTeam]);
    expect(a.text).not.toContain(PRIVATE_TEXT);
  });
  test("404 task_not_found and 403 forbidden pass through unchanged", async () => {
    const hidden = await call(B, { op: "task", factory: "fac1", id: tA });
    expect([hidden.status, hidden.json]).toEqual([404, { error: "Task not found", code: "task_not_found" }]);
    const forbidden = await call(B, { op: "task-update", factory: "fac1", id: tTeam, revision: 1, status: "done" });
    expect([forbidden.status, forbidden.json]).toEqual([403, { error: "You can't change this task", code: "forbidden" }]);
  });
  test("identity, role or visibility claims in the body are refused before the host (400), never used to authorize", async () => {
    const before = host.requests.length;
    for (const extra of [{ requester: u(A) }, { principal: u(A) }, { role: "admin" }, { owner: true }, { as: u(A) }])
      expect((await call(B, { op: "task", factory: "fac1", id: tA, ...extra })).status).toBe(400);
    expect((await call(B, { op: "task-create", factory: "fac1", request: "x", assignee: "builder", requestKey: "k1", parent: 1 })).status).toBe(400);
    expect(host.requests.length).toBe(before);
  });
  test("a Factory-specific 404 passes through and keeps the pairing; C reaches only fac2", async () => {
    const r = await call(C, { op: "tasks", factory: "fac1" });
    expect([r.status, r.json.code]).toEqual([404, "factory_not_found"]);
    const own = await call(C, { op: "tasks", factory: "fac2" });
    expect(own.status).toBe(200);
    expect(own.json.tasks).toHaveLength(1);
  });
});

describe("one op, one host route, exact fields", () => {
  test("tasks forwards only allowlisted query fields", async () => {
    await call(B, { op: "tasks", factory: "fac1", scope: "all", status: "queued", tag: "ops:urgent", assignee: "builder" });
    expect(host.requests.at(-1)).toEqual({ method: "GET", path: "/factories/fac1/tasks?scope=all&status=queued&tag=ops%3Aurgent&assignee=builder", body: null });
    expect((await call(B, { op: "tasks", factory: "fac1", scope: "mine" })).status).toBe(400);
  });
  test("#595 closed history: scope closed alone, with limit, with before+limit; the cursor passes through unchanged", async () => {
    const cursor = "WyIyMDI2LTEyLTEzVDEwOjAwOjAwLjAwMFoiLDQyXQ"; // the host's unpadded base64url, opaque here
    const ok: [Record<string, unknown>, string][] = [
      [{ scope: "closed" }, "?scope=closed"],
      [{ scope: "closed", limit: 1 }, "?scope=closed&limit=1"],
      [{ scope: "closed", limit: 100 }, "?scope=closed&limit=100"],
      [{ scope: "closed", before: cursor, limit: 25 }, "?scope=closed&before=" + cursor + "&limit=25"],
      [{ scope: "closed", before: "-_" + "A".repeat(254) }, "?scope=closed&before=-_" + "A".repeat(254)],
      [{ scope: "closed", status: "done", tag: "ops:urgent", assignee: "builder", limit: 5 }, "?scope=closed&status=done&tag=ops%3Aurgent&assignee=builder&limit=5"],
    ];
    for (const [q, qs] of ok) {
      expect(settingsRoute({ op: "tasks", factory: "fac1", ...q })).toEqual({ method: "GET", path: "/factories/fac1/tasks" + qs });
      expect((await call(B, { op: "tasks", factory: "fac1", ...q })).status).toBe(200);
      expect(host.requests.at(-1)).toEqual({ method: "GET", path: "/factories/fac1/tasks" + qs, body: null });
    }
    const before = host.requests.length;
    const bad: Record<string, unknown>[] = [
      { scope: "closed", limit: 0 }, { scope: "closed", limit: 101 }, { scope: "closed", limit: 1.5 }, { scope: "closed", limit: "10" },
      { scope: "closed", limit: -1 }, { scope: "closed", limit: null },
      { scope: "closed", before: "abc=" }, { scope: "closed", before: "a+b" }, { scope: "closed", before: "a/b" }, { scope: "closed", before: "a.b" },
      { scope: "closed", before: "" }, { scope: "closed", before: "A".repeat(257) }, { scope: "closed", before: 42 },
      { scope: "open", limit: 10 }, { scope: "all", limit: 10 }, { limit: 10 },
      { scope: "open", before: cursor }, { scope: "all", before: cursor }, { before: cursor },
      { scope: "done" }, { scope: "Closed" },
    ];
    for (const q of bad) {
      expect(() => settingsRoute({ op: "tasks", factory: "fac1", ...q })).toThrow();
      const r = await call(B, { op: "tasks", factory: "fac1", ...q });
      expect({ q, status: r.status }).toEqual({ q, status: 400 });
    }
    expect(host.requests.length).toBe(before);
  });
  test("#595 title on task-update is forwarded as given; parent and related stay off the relay", async () => {
    expect(settingsRoute({ op: "task-update", factory: "fac1", id: tA, revision: 1, title: "  A clearer   outcome " }))
      .toEqual({ method: "PATCH", path: `/factories/fac1/tasks/${tA}`, send: { revision: 1, title: "  A clearer   outcome " } });
    await call(A, { op: "task-update", factory: "fac1", id: tA, revision: 1, title: "A clearer outcome" });
    expect(host.requests.at(-1)).toEqual({ method: "PATCH", path: `/factories/fac1/tasks/${tA}`, body: { revision: 1, title: "A clearer outcome" } });
    const before = host.requests.length;
    for (const extra of [{ parent: tTeam }, { related: [tTeam] }, { parent: null }, { related: [] }, { title: "ok title", parent: tTeam }]) {
      const body = { op: "task-update", factory: "fac1", id: tA, revision: 2, ...extra };
      expect(() => settingsRoute(body)).toThrow(/Unexpected field/);
      const r = await call(A, body);
      expect([r.status, r.json.error]).toEqual([400, "Unexpected field."]);
    }
    for (const title of ["", "   ", "t".repeat(201), "nul\0", 42, null]) {
      const r = await call(A, { op: "task-update", factory: "fac1", id: tA, revision: 2, title });
      expect({ title, status: r.status }).toEqual({ title, status: 400 });
    }
    expect(host.requests.length).toBe(before);
    // At the relay bound (200) it reaches the host, which applies its own 5–120 rule.
    await call(A, { op: "task-update", factory: "fac1", id: tA, revision: 1, title: "t".repeat(200) });
    expect(host.requests.at(-1)!.body).toEqual({ revision: 1, title: "t".repeat(200) });
  });
  test("task-create: 201 from the host, body forwarded as given, requester comes from the bearer", async () => {
    const r = await call(B, { op: "task-create", factory: "fac1", request: "please fix the build", title: "Fix build", assignee: "builder", urgency: "high", tags: ["ci"], requestKey: "key-1" });
    expect(r.status).toBe(201);
    expect(r.json.task.requester).toBe(u(B));
    expect(host.requests.at(-1)).toEqual({ method: "POST", path: "/factories/fac1/tasks",
      body: { request: "please fix the build", requestKey: "key-1", assignee: "builder", title: "Fix build", urgency: "high", tags: ["ci"] } });
  });
  test("task-update: forwards revision and fields; a stale revision gets the host's 409 with the current task", async () => {
    const ok = await call(A, { op: "task-update", factory: "fac1", id: tTeam, revision: 1, status: "in_progress", result: RESULT_TEXT, visibility: "team" });
    expect(ok.status).toBe(200);
    expect(host.requests.at(-1)!.body).toEqual({ revision: 1, status: "in_progress", result: RESULT_TEXT, visibility: "team" });
    const stale = await call(A, { op: "task-update", factory: "fac1", id: tTeam, revision: 1, status: "done" });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({ code: "conflict", task: { id: tTeam, revision: 2 } });
    expect((await call(A, { op: "task-update", factory: "fac1", id: tTeam, status: "done" })).status).toBe(400); // revision required
  });
  test("task-message: 201 with the activity, only to the paired member", async () => {
    const r = await call(B, { op: "task-message", factory: "fac1", id: tB, text: MESSAGE_TEXT, requestKey: "m-1" });
    expect(r.status).toBe(201);
    expect(r.json.activity).toEqual({ id: 1, actor: u(B), body: MESSAGE_TEXT });
    expect(host.requests.at(-1)).toEqual({ method: "POST", path: `/factories/fac1/tasks/${tB}/messages`, body: { text: MESSAGE_TEXT, requestKey: "m-1" } });
  });
  test("text limits match the host: 32000 for request/result/note/text, 200 for title and requestKey, 20 tags", async () => {
    const before = host.requests.length;
    const long = "x".repeat(32001);
    const bad = [
      { op: "task-create", factory: "fac1", request: long, assignee: "builder", requestKey: "k" },
      { op: "task-create", factory: "fac1", request: "ok", title: "t".repeat(201), assignee: "builder", requestKey: "k" },
      { op: "task-create", factory: "fac1", request: "ok", assignee: "builder", requestKey: "k".repeat(201) },
      { op: "task-create", factory: "fac1", request: "ok", assignee: "builder", requestKey: "k", tags: Array.from({ length: 21 }, (_, i) => "t" + i) },
      { op: "task-create", factory: "fac1", request: "   ", assignee: "builder", requestKey: "k" },
      { op: "task-create", factory: "fac1", request: "ok", requestKey: "k" }, // assignee required
      { op: "task-create", factory: "fac1", request: "ok", assignee: null, requestKey: "k" }, // null refused for members
      { op: "task-create", factory: "fac1", request: "ok", assignee: "", requestKey: "k" },
      { op: "task-update", factory: "fac1", id: tB, revision: 2, note: long },
      { op: "task-message", factory: "fac1", id: tB, text: long, requestKey: "k" },
      { op: "task-message", factory: "fac1", id: tB, text: "nul\0", requestKey: "k" },
      { op: "task", factory: "fac1", id: "0" },
      { op: "task", factory: "fac1", id: "1".repeat(17) },
      { op: "task", factory: "fac1", id: "1/../members" },
    ];
    for (const body of bad) expect({ op: body.op, status: (await call(B, body)).status }).toEqual({ op: body.op, status: 400 });
    expect(host.requests.length).toBe(before);
    // At the limit is fine.
    expect((await call(B, { op: "task-message", factory: "fac1", id: tB, text: "y".repeat(32000), requestKey: "m-2" })).status).toBe(201);
  });
  test("route mapping is exact and the Factory id is path-encoded once", () => {
    expect(settingsRoute({ op: "task", factory: "fac_1-x", id: 12 })).toEqual({ method: "GET", path: "/factories/fac_1-x/tasks/12" });
    expect(() => settingsRoute({ op: "task", factory: "fac%2F1", id: 12 })).toThrow();
    expect(() => settingsRoute({ op: "task", factory: "../x", id: 12 })).toThrow();
  });
});

describe("credentials, logs, revocation", () => {
  test("logs carry op and status, never task text, results or discussion", () => {
    const all = logs.join("\n");
    for (const s of [PRIVATE_TEXT, MESSAGE_TEXT, RESULT_TEXT, "please fix the build", "Fix build", "key-1", "m-1"]) expect(all).not.toContain(s);
    expect(all).toMatch(/"op":"task-message".*"status":201/);
  });
  test("no owner token is ever used: the host only sees member bearers", () => {
    for (const h of host.seen) expect(h === "" || /^Bearer sah_[0-9a-f]+$/.test(h)).toBe(true);
    expect(host.seen.join(" ")).not.toContain(OWNER_TOKEN);
  });
  test("removed (host revokes the bearer, c2981d8): B's next queue call is enrollment_required and the pairing is dropped", async () => {
    expect((await call(A, { op: "member-remove", factory: "fac1", member: u(B), confirm: u(B) })).status).toBe(200);
    const size = enrollments.size;
    const r = await call(B, { op: "task", factory: "fac1", id: tB });
    expect([r.status, r.json.code]).toEqual([403, "enrollment_required"]);
    expect(enrollments.size).toBe(size - 1);
    expect(logs.join("\n")).toContain("host 401");
  });
  test("host restart: queue calls get enrollment_required, never 401", async () => {
    host.restart();
    const r = await call(A, { op: "tasks", factory: "fac1" });
    expect([r.status, r.json.code]).toEqual([403, "enrollment_required"]);
  });
});
