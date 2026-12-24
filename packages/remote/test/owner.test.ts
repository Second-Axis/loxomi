// The owner's remote path (#1970): local binding by single-use handle, the
// connector's owner requests through the console's REAL bridge() dispatch,
// NDJSON history/live/resume, revocation of open streams, member isolation,
// excluded ops, redaction, the protocol header and replacement exit signals.
// Disposable fakes only: a fake relay socket, a fake lm host, local tokens.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connector, TEAM_APP } from "../src/connector";
import { googleVerifier, type Identity } from "../src/google";
import { approveOwner, checkCode, isOwner, OwnerError, ownerState, PENDING_MAX, PENDING_TTL_MS, requestOwner, revokeOwner } from "../src/owner";
import { ownerDispatch } from "../src/ownerBridge";
import { OWNER_OPS, ownerOp, publicOp, relayOp, REMOTE_OPS } from "../src/policy";
import type { ToRelay } from "../src/wire";
import { CLIENT_ID, DOMAIN, issuer, OWNER_TOKEN } from "./fixtures";
import { scratch } from "./tmp";

const W1 = "a".repeat(64), W2 = "b".repeat(64);
const OWNER = "owner@" + DOMAIN, OTHER = "member@" + DOMAIN;
const SECRET = "connector-secret-0123456789abcdef-0123456789";
const id = (email: string): Identity => ({ email, sub: "sub-" + email, hd: DOMAIN });
const code = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return e instanceof OwnerError ? e.status + " " + e.code : String(e); } };
const mine = (dir: string, email: string, ws = W1, now = Date.now()) => ownerState(ws, dir, now).pending.find((p) => p.email === email)!;

describe("owner binding (owner.ts)", () => {
  test("an explicit request records one pending request; local approval by handle, email and workspace binds exactly that identity", () => {
    const dir = scratch("owner-");
    expect(isOwner(id(OWNER), W1, dir)).toBe(false);
    expect(ownerState(W1, dir, 1_000).pending).toEqual([]);
    const receipt = requestOwner(id(OWNER), W1, dir, 1_000);
    expect(receipt).toEqual({ at: 1_000, expiresAt: 1_000 + PENDING_TTL_MS, check: expect.stringMatching(/^\d{6}$/) });
    const [pending] = ownerState(W1, dir, 1_000).pending;
    expect(pending).toMatchObject({ email: OWNER, workspace: W1, check: receipt.check });
    expect(pending!.handle).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes
    expect(JSON.stringify(receipt)).not.toContain(pending!.handle); // the handle never leaves the Mac
    expect(statSync(join(dir, "owner-pending.json")).mode & 0o777).toBe(0o600);
    // Swapped handle, wrong email, wrong workspace, or the display code as a handle: refused, nothing bound.
    for (const bad of [{ handle: "x".repeat(43), email: OWNER, workspace: W1 }, { handle: pending!.handle, email: OTHER, workspace: W1 },
      { handle: pending!.handle, email: OWNER, workspace: W2 }, { handle: receipt.check, email: OWNER, workspace: W1 }])
      expect(code(() => approveOwner(bad, dir, 2_000))).toBe("409 pending_changed");
    expect(isOwner(id(OWNER), W1, dir, 2_000)).toBe(false);
    const binding = approveOwner({ handle: pending!.handle, email: OWNER, workspace: W1 }, dir, 2_000);
    expect(binding).toMatchObject({ email: OWNER, approvedAt: 2_000 });
    expect(statSync(join(dir, "owner.json")).mode & 0o777).toBe(0o600);
    // Single use.
    expect(code(() => approveOwner({ handle: pending!.handle, email: OWNER, workspace: W1 }, dir, 2_500))).toBe("409 pending_changed");
    // Authority needs sub AND email AND workspace, unexpired.
    expect(isOwner(id(OWNER), W1, dir, 3_000)).toBe(true);
    expect(isOwner({ ...id(OWNER), sub: "sub-someone-else" }, W1, dir, 3_000)).toBe(false);
    expect(isOwner({ ...id(OTHER), sub: "sub-" + OWNER }, W1, dir, 3_000)).toBe(false);
    expect(isOwner(id(OWNER), W2, dir, 3_000)).toBe(false);
    expect(isOwner(id(OWNER), W1, dir, binding!.expiresAt)).toBe(false);
    expect(ownerState(W1, dir, 3_000)).toEqual({ binding: { email: OWNER, approvedAt: 2_000, expiresAt: binding!.expiresAt }, pending: [] });
    revokeOwner(dir);
    expect(isOwner(id(OWNER), W1, dir, 3_000)).toBe(false);
  });

  test("a second identity can't displace the first; both are listed; each approves only its own; a repeat returns the same request; full → 429", () => {
    const dir = scratch("owner-");
    const a = requestOwner(id(OWNER), W1, dir, 0);
    const b = requestOwner(id(OTHER), W1, dir, 10_000); // long after any interval: still no replacement
    expect(ownerState(W1, dir, 10_000).pending.map((p) => p.email)).toEqual([OWNER, OTHER]);
    expect(requestOwner(id(OWNER), W1, dir, 20_000)).toEqual(a);
    expect(requestOwner(id(OTHER), W1, dir, 20_000)).toEqual(b);
    const ha = mine(dir, OWNER, W1, 20_000).handle, hb = mine(dir, OTHER, W1, 20_000).handle;
    expect(ha).not.toBe(hb);
    expect(a.check).toBe(checkCode(ha));
    // Each handle approves only its own identity.
    expect(code(() => approveOwner({ handle: ha, email: OTHER, workspace: W1 }, dir, 30_000))).toBe("409 pending_changed");
    expect(code(() => approveOwner({ handle: hb, email: OWNER, workspace: W1 }, dir, 30_000))).toBe("409 pending_changed");
    // Bounded: a third subject fits, a fourth is refused, and nobody already waiting is pushed out.
    expect(PENDING_MAX).toBe(3);
    requestOwner(id("third@" + DOMAIN), W1, dir, 30_000);
    expect(code(() => requestOwner(id("fourth@" + DOMAIN), W1, dir, 30_000))).toBe("429 too_many_requests");
    expect(ownerState(W1, dir, 30_000).pending.map((p) => p.email)).toEqual([OWNER, OTHER, "third@" + DOMAIN]);
    // Approving B binds B only; A's request is untouched and still its own.
    approveOwner({ handle: hb, email: OTHER, workspace: W1 }, dir, 40_000);
    expect([isOwner(id(OTHER), W1, dir, 40_000), isOwner(id(OWNER), W1, dir, 40_000)]).toEqual([true, false]);
    expect(mine(dir, OWNER, W1, 40_000).handle).toBe(ha);
  });

  test("expired requests are refused with 410 and drop out of the list; asking again gets a new handle", () => {
    const dir = scratch("owner-");
    requestOwner(id(OWNER), W1, dir, 0);
    const first = mine(dir, OWNER, W1, 0);
    expect(code(() => approveOwner({ handle: first.handle, email: OWNER, workspace: W1 }, dir, PENDING_TTL_MS))).toBe("410 pending_expired");
    expect(ownerState(W1, dir, PENDING_TTL_MS).pending).toEqual([]);
    requestOwner(id(OWNER), W1, dir, PENDING_TTL_MS + 1);
    expect(mine(dir, OWNER, W1, PENDING_TTL_MS + 1).handle).not.toBe(first.handle);
    // Expired requests don't count toward the cap.
    requestOwner(id("b@" + DOMAIN), W1, dir, 0); requestOwner(id("c@" + DOMAIN), W1, dir, 0);
    expect(code(() => requestOwner(id("d@" + DOMAIN), W1, dir, PENDING_TTL_MS + 2))).toBe("ok");
  });

  test("a binding file that is not 0600 grants nothing; an unsafe pending file refuses new requests", () => {
    const dir = scratch("owner-");
    requestOwner(id(OWNER), W1, dir, 0);
    approveOwner({ handle: mine(dir, OWNER, W1, 0).handle, email: OWNER, workspace: W1 }, dir, 1);
    chmodSync(join(dir, "owner.json"), 0o644);
    expect(isOwner(id(OWNER), W1, dir, 2)).toBe(false);
    requestOwner(id(OTHER), W1, dir, 3);
    chmodSync(join(dir, "owner-pending.json"), 0o644);
    expect(code(() => requestOwner(id("x@" + DOMAIN), W1, dir, 4))).toBe("500 owner_file_unsafe");
  });

  test("op sets come from policy.ts: owner ops exclude every local-only and binding op; owner-request is public only", () => {
    for (const op of ["projects", "session", "owner-request", "sign-in", "sign-out", "remote-owner", "remote-owner-approve", "remote-owner-revoke"])
      expect([op, OWNER_OPS.has(op), ownerOp(op)]).toEqual([op, false, false]);
    expect([publicOp("session"), publicOp("owner-request"), relayOp("owner-request"), relayOp("remote-owner-approve")]).toEqual([true, true, true, false]);
    // Every member op the console bridge also serves is an owner op. enroll is member pairing; credential-add has no console route;
    // mcp-*: a teammate's own MCP servers, which the host refuses to the owner (task 317).
    // bring-agents: a teammate's agents for the owner's Factory (task 981).
    const memberOnly = ["enroll", "credential-add", "mcp-list", "mcp-add", "mcp-remove", "bring-agents"];
    for (const op of REMOTE_OPS) expect([op, OWNER_OPS.has(op)]).toEqual([op, !memberOnly.includes(op)]);
  });
});

describe("ownerDispatch (ownerBridge.ts)", () => {
  test("marks every in-process request x-loxomi-remote: 1 and refuses non-owner ops before the bridge is called", async () => {
    const lib = scratch("owner-lib-");
    writeFileSync(join(lib, "bridge.ts"), `export async function relayedOwner(req) { globalThis.__ownerStubCalls = (globalThis.__ownerStubCalls ?? 0) + 1;
      return Response.json({ headers: Object.fromEntries(req.headers), body: await req.json() }); }`);
    writeFileSync(join(lib, "projects.ts"), "export async function connection() { throw new Error('unused'); }");
    const g = globalThis as { __ownerStubCalls?: number };
    const dispatch = ownerDispatch({ lib, lookup: async () => ({ base: "http://127.0.0.1:9", token: "unused" }) });
    const ok = await (await dispatch({ op: "directory", project: W2 }, W1, new AbortController().signal)).json();
    expect(ok.headers).toMatchObject({ "x-loxomi-remote": "1", "x-factory": "1", origin: "http://127.0.0.1:3410", host: "127.0.0.1:3410" });
    expect(ok.body).toEqual({ op: "directory", project: W1 }); // the workspace comes from the verified request, never the body
    const calls = g.__ownerStubCalls;
    for (const op of ["remote-owner", "remote-owner-approve", "remote-owner-revoke", "remote-connector", "remote-connector-set", "projects", "sign-in", "session", "owner-request"])
      expect([op, (await dispatch({ op }, W1, new AbortController().signal)).status]).toEqual([op, 403]);
    expect(g.__ownerStubCalls).toBe(calls);
  });
});

// ---- The connector's owner path, end to end over a fake relay socket.

type Ev = { id: string; ts: number; kind: string; streamId: string; sessionId: string; author: { kind: string; id: string }; payload: unknown };
const SID = "s-1";
function lmHost() {
  const history: Ev[] = [1, 2, 3].map((n) => ({ id: "e" + n, ts: n, kind: n === 2 ? "message.agent" : "message.user", streamId: "main", sessionId: SID,
    author: n === 2 ? { kind: "agent", id: "main" } : { kind: "user", id: "owner" }, payload: "history " + n }));
  const calls: string[] = [];
  const sockets = new Set<ServerWebSocket<{ after: string }>>();
  const server: Server<{ after: string }> = Bun.serve<{ after: string }>({
    hostname: "127.0.0.1", port: 0,
    fetch(req, s) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== "Bearer " + OWNER_TOKEN) return Response.json({ error: "no" }, { status: 401 });
      calls.push(req.method + " " + url.pathname + url.search);
      if (url.pathname === "/session/" + SID + "/events") return s.upgrade(req, { data: { after: url.searchParams.get("after") ?? "" } }) ? undefined : new Response("x", { status: 400 });
      if (url.pathname === "/sessions") return Response.json({ sessions: [{ id: SID, title: "Existing chat", role: "owner", token: OWNER_TOKEN }] });
      if (url.pathname === "/agents") return Response.json([]);
      if (url.pathname === "/session/" + SID) return Response.json({ sessionId: SID, role: "owner", streams: [] });
      if (url.pathname === "/session/" + SID + "/message" && req.method === "POST") return Response.json({ ok: true, echo: OWNER_TOKEN });
      if (url.pathname === "/session/" + SID + "/images" && req.method === "POST")
        return req.json().then((b: { images: { mediaType: string; data: string }[] }) => Response.json({ ok: true, images: b.images.map((i) => i.mediaType + ":" + i.data.length) }));
      return Response.json({ error: "not found" }, { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const start = ws.data.after ? history.findIndex((e) => e.id === ws.data.after) + 1 : 0;
        for (const e of history.slice(start)) ws.send(JSON.stringify({ type: "event", event: e }));
        ws.send(JSON.stringify({ type: "live" }));
      },
      message() {},
      close(ws) { sockets.delete(ws); },
    },
  });
  const live = (n: number) => {
    const e: Ev = { id: "e" + n, ts: n, kind: "message.agent", streamId: "main", sessionId: SID, author: { kind: "agent", id: "main" }, payload: "live " + n };
    history.push(e);
    for (const ws of sockets) ws.send(JSON.stringify({ type: "event", event: e }));
  };
  return { server, base: "http://127.0.0.1:" + server.port, calls, live, open: () => sockets.size };
}

type Reply = { status?: number; kind?: string; chunks: string[]; ended: boolean };
let iss: Awaited<ReturnType<typeof issuer>>;
let host: ReturnType<typeof lmHost>;
type Hs = { headers: Record<string, string> };
let relay: Server<Hs>;
let sock: ServerWebSocket<Hs> | null = null;
let handshake: Record<string, string> = {};
const replies = new Map<string, Reply>();
const frames: string[] = [];
let connector: Connector;
let dir: string;
const replaced: number[] = [];

beforeAll(async () => {
  iss = await issuer();
  host = lmHost();
  dir = scratch("owner-e2e-");
  relay = Bun.serve<Hs>({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, s) => {
      const headers = Object.fromEntries(["x-connector-protocol", "x-connector-id"].map((k) => [k, req.headers.get(k) ?? ""]));
      return s.upgrade(req, { data: { headers } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open: (ws) => { sock = ws; handshake = ws.data.headers; },
      message: (_ws, raw) => {
        frames.push(String(raw));
        const f = JSON.parse(String(raw)) as ToRelay;
        const cur = replies.get(f.id) ?? { chunks: [], ended: false };
        if (f.t === "head") { cur.status = f.status; cur.kind = f.kind; }
        if (f.t === "data") cur.chunks.push(f.chunk);
        if (f.t === "end") cur.ended = true;
        replies.set(f.id, cur);
      },
    },
  });
  connector = new Connector({
    relayUrl: "ws://127.0.0.1:" + relay.port + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
    baseFor: async () => host.base, allowInsecureRelay: true, reconnect: false, log: () => {},
    owner: ownerDispatch({ lookup: async () => ({ base: host.base, token: OWNER_TOKEN }) }),
    ownerDir: dir, ownerRecheckMs: 100, onReplaced: (code) => replaced.push(code),
  });
  await connector.start();
});
afterAll(() => { connector?.stop(); relay?.stop(true); host?.server.stop(true); });

let n = 0;
async function ask(email: string, body: Record<string, unknown>, o: { wait?: (r: Reply) => boolean; workspace?: string; claims?: Record<string, unknown> } = {}) {
  const rid = "r" + ++n;
  sock!.send(JSON.stringify({ t: "req", id: rid, workspace: o.workspace ?? W1, idToken: await iss.token(email, o.claims), body: { project: o.workspace ?? W1, ...body } }));
  const done = o.wait ?? ((r: Reply) => r.ended);
  for (let i = 0; i < 300; i++) {
    const r = replies.get(rid);
    if (r && done(r)) return { rid, ...r, json: () => JSON.parse(r.chunks.join("")), lines: () => r.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
    await Bun.sleep(10);
  }
  throw new Error("no reply for " + JSON.stringify(body));
}
const bind = () => { approveOwner({ handle: mine(dir, OWNER).handle, email: OWNER, workspace: W1 }, dir); };

describe("the connector's owner path", () => {
  test("handshake announces protocol 2", () => {
    expect(handshake).toEqual({ "x-connector-protocol": "2", "x-connector-id": "home" });
  });

  test("session creates nothing; an explicit owner-request → 202 with a check code; after local approval, session is owner; another identity never is", async () => {
    const first = await ask(OWNER, { op: "session" });
    expect([first.status, first.json()]).toEqual([200, { mode: "signed-out", reason: "enrollment_required", owner: "none", app: TEAM_APP }]);
    expect(existsSync(join(dir, "owner-pending.json"))).toBe(false);
    const before = host.calls.length;
    const refused = await ask(OWNER, { op: "approvals" });
    expect([refused.status, refused.json()]).toEqual([403, { error: "That action needs this Mac's owner.", code: "owner_required" }]);
    // A teammate's op (task 317) from someone who hasn't paired: only an enrollment code opens it.
    const unpaired = await ask(OWNER, { op: "directory" });
    expect([unpaired.status, unpaired.json().code]).toEqual([403, "enrollment_required"]);
    expect(host.calls.length).toBe(before);
    const req = await ask(OWNER, { op: "owner-request" });
    expect([req.status, req.json()]).toEqual([202, { code: "owner_binding_pending", at: expect.any(Number), expiresAt: expect.any(Number), check: expect.stringMatching(/^\d{6}$/) }]);
    const listed = mine(dir, OWNER);
    expect(listed.check).toBe(req.json().check);
    expect(frames.join("\n")).not.toContain(listed.handle); // the handle never leaves the Mac
    const again = await ask(OWNER, { op: "owner-request" });
    expect(again.json()).toEqual(req.json());
    const waiting = await ask(OWNER, { op: "session" });
    expect(waiting.json()).toEqual({ mode: "signed-out", reason: "enrollment_required", owner: "pending", app: TEAM_APP, expiresAt: listed.expiresAt });
    bind();
    const owner = await ask(OWNER, { op: "session" });
    expect(owner.json()).toEqual({ mode: "owner", workspace: W1, expiresAt: expect.any(Number) });
    expect(owner.json().expiresAt).toBeGreaterThan(Date.now() + 29 * 24 * 3_600_000);
    // Another verified identity in the same domain: unpaired → signed-out; owner ops and streams refused; its own request grants nothing.
    const other = await ask(OTHER, { op: "session" });
    expect([other.status, other.json().owner]).toEqual([200, "none"]);
    expect((await ask(OTHER, { op: "directory" })).status).toBe(403);
    expect((await ask(OTHER, { op: "events", session: SID }, { wait: (r) => r.ended })).status).toBe(403);
    expect((await ask(OTHER, { op: "owner-request" })).status).toBe(202);
    expect((await ask(OTHER, { op: "directory" })).status).toBe(403);
    expect(host.calls.length).toBe(before);
    expect(isOwner(id(OTHER), W1, dir)).toBe(false);
  });

  test("owner: existing chats, ordered history, live frames, send, resume with after= and no duplicates; the owner token never leaves", async () => {
    const dirReply = await ask(OWNER, { op: "directory" });
    expect(dirReply.status).toBe(200);
    expect(dirReply.json().sessions.map((s: { id: string }) => s.id)).toEqual([SID]);

    const stream = await ask(OWNER, { op: "events", session: SID }, { wait: (r) => r.chunks.join("").includes('"live"') });
    expect([stream.status, stream.kind]).toEqual([200, "ndjson"]);
    host.live(4);
    const withLive = await ask(OWNER, { op: "events", session: SID, after: "e3" }, { wait: (r) => r.chunks.join("").includes('"live"') });
    const sent = await ask(OWNER, { op: "send", session: SID, text: "from my phone", requestKey: "k1" });
    expect(sent.status).toBe(200);
    expect(host.calls).toContain("POST /session/" + SID + "/message");
    for (let i = 0; i < 100 && !replies.get(stream.rid)!.chunks.join("").includes("live 4"); i++) await Bun.sleep(10);
    const lines = replies.get(stream.rid)!.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.type === "event").map((l) => l.event.id)).toEqual(["e1", "e2", "e3", "e4"]);
    expect(lines.findIndex((l) => l.type === "live")).toBe(3);
    // Each data frame is whole NDJSON lines.
    for (const c of replies.get(stream.rid)!.chunks) expect(c.endsWith("\n")).toBe(true);
    // Resume after e3: only what came after, no duplicates.
    expect(withLive.lines().filter((l: { type: string }) => l.type === "event").map((l: { event: { id: string } }) => l.event.id)).toEqual(["e4"]);
    expect(host.calls).toContain("GET /session/" + SID + "/events?after=e3");
    // Nothing sent to the relay carries the owner bearer or the connector secret.
    const all = frames.join("\n");
    expect(all).not.toContain(OWNER_TOKEN);
    expect(all).not.toContain(SECRET);
  });

  test("local-only and binding ops are refused for the owner and never reach the host", async () => {
    const before = host.calls.length;
    for (const op of ["projects", "sign-in", "sign-out", "remote-owner", "remote-owner-approve", "remote-owner-revoke", "unknown-op"])
      expect([op, (await ask(OWNER, { op, handle: "x", email: OWNER })).status]).toEqual([op, 403]);
    expect((await ask(OWNER, { op: "directory" }, { workspace: W2 })).status).toBe(403);
    expect(host.calls.length).toBe(before);
    expect(isOwner(id(OWNER), W1, dir)).toBe(true);
  });

  test("owner attachments go through the bridge's own image checks to the host's images route", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
    const ok = await ask(OWNER, { op: "send", session: SID, text: "photo", images: [{ mediaType: "image/png", data: png }] });
    expect([ok.status, ok.json().images]).toEqual([200, ["image/png:" + png.length]]);
    expect(host.calls).toContain("POST /session/" + SID + "/images");
    const bad = await ask(OWNER, { op: "send", session: SID, text: "x", images: [{ mediaType: "application/x-sh", data: png }] });
    expect(bad.status).toBe(400);
  });

  test("an open owner stream ends when the sign-in token expires; a fresh token resumes with after=", async () => {
    const soon = Math.floor(Date.now() / 1000) + 1;
    const stream = await ask(OWNER, { op: "events", session: SID }, { claims: { exp: soon }, wait: (r) => r.chunks.join("").includes('"live"') });
    expect(stream.status).toBe(200);
    for (let i = 0; i < 300 && !replies.get(stream.rid)!.ended; i++) await Bun.sleep(10);
    expect(replies.get(stream.rid)!.ended).toBe(true);
    const lines = replies.get(stream.rid)!.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.at(-1)).toEqual({ type: "error", code: "session_expired" });
    expect(isOwner(id(OWNER), W1, dir)).toBe(true); // the binding is untouched
    const resumed = await ask(OWNER, { op: "events", session: SID, after: "e4" }, { wait: (r) => r.chunks.join("").includes('"live"') });
    expect(resumed.lines().filter((l: { type: string }) => l.type === "event")).toEqual([]);
  });

  test("revoke ends an already open owner stream, and the next request is no longer owner", async () => {
    const stream = await ask(OWNER, { op: "events", session: SID }, { wait: (r) => r.chunks.join("").includes('"live"') });
    expect(replies.get(stream.rid)!.ended).toBe(false);
    revokeOwner(dir);
    for (let i = 0; i < 100 && !replies.get(stream.rid)!.ended; i++) await Bun.sleep(10);
    expect(replies.get(stream.rid)!.ended).toBe(true);
    const lines = replies.get(stream.rid)!.chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.at(-1)).toEqual({ type: "error", code: "owner_revoked" });
    for (let i = 0; i < 100 && host.open() > 0; i++) await Bun.sleep(10);
    expect(host.open()).toBe(0);
    const after = await ask(OWNER, { op: "directory" });
    expect(after.status).toBe(403);
    const session = await ask(OWNER, { op: "session" });
    expect(session.json()).toEqual({ mode: "signed-out", reason: "enrollment_required", owner: "none", app: TEAM_APP });
  });

  test("relay close 4001 stops the connector with the duplicate signal; no reconnect", async () => {
    sock!.close(4001, "duplicate");
    for (let i = 0; i < 100 && replaced.length === 0; i++) await Bun.sleep(10);
    expect(replaced).toEqual([4001]);
    await Bun.sleep(150);
    expect(existsSync(dir)).toBe(true);
  });
});

// ---- Relay recovery: retry until connected, liveness by ping/pong, replacement signals.

type Lab = { port: number; opens: number; pings: number; sockets: ServerWebSocket<undefined>[]; got: Map<string, Reply>; server: Server<undefined> };
function fakeRelay(o: { port?: number; pong?: boolean } = {}): Lab {
  const lab = { opens: 0, pings: 0, sockets: [], got: new Map() } as unknown as Lab;
  lab.server = Bun.serve({ hostname: "127.0.0.1", port: o.port ?? 0,
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: { open: (ws) => { lab.sockets.push(ws); lab.opens++; }, message: (ws, raw) => {
      const f = JSON.parse(String(raw)) as ToRelay | { t: "ping" };
      if (f.t === "ping") { lab.pings++; if (o.pong !== false) ws.send(JSON.stringify({ t: "pong" })); return; }
      const cur = lab.got.get(f.id) ?? { chunks: [], ended: false };
      if (f.t === "head") cur.status = f.status; if (f.t === "data") cur.chunks.push(f.chunk); if (f.t === "end") cur.ended = true;
      lab.got.set(f.id, cur);
    } } });
  lab.port = lab.server.port!;
  return lab;
}
const until = async (ok: () => boolean, ms = 3_000) => { for (let t = 0; t < ms && !ok(); t += 10) await Bun.sleep(10); return ok(); };
function labConnector(port: number, d: string, extra: Partial<ConstructorParameters<typeof Connector>[0]> = {}) {
  const events: string[] = [];
  const c = new Connector({
    relayUrl: "ws://127.0.0.1:" + port + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), baseFor: async () => host.base,
    allowInsecureRelay: true, log: (ev) => { events.push(ev); }, owner: ownerDispatch({ lookup: async () => ({ base: host.base, token: OWNER_TOKEN }) }), ownerDir: d,
    retryMs: 40, ...extra,
  });
  return { c, events };
}
const bound = () => {
  const d = scratch("owner-rc-");
  requestOwner(id(OWNER), W1, d);
  approveOwner({ handle: mine(d, OWNER).handle, email: OWNER, workspace: W1 }, d);
  return d;
};

describe("reconnect", () => {
  test("after an ordinary relay drop the connector reconnects and the owner path works again", async () => {
    const lab = fakeRelay();
    const { c } = labConnector(lab.port, bound());
    try {
      await c.start();
      lab.sockets[0]!.close(1001, "going away");
      expect(await until(() => lab.opens === 2)).toBe(true);
      lab.sockets[1]!.send(JSON.stringify({ t: "req", id: "x1", workspace: W1, idToken: await iss.token(OWNER), body: { project: W1, op: "session" } }));
      expect(await until(() => !!lab.got.get("x1")?.ended)).toBe(true);
      expect(JSON.parse(lab.got.get("x1")!.chunks.join(""))).toMatchObject({ mode: "owner", workspace: W1 });
    } finally { c.stop(); lab.server.stop(true); }
  });

  test("the relay down for longer than one retry, then back: the connector keeps retrying with backoff and reconnects", async () => {
    const first = fakeRelay();
    const port = first.port;
    const { c, events } = labConnector(port, bound());
    let back: Lab | undefined;
    try {
      await c.start();
      first.server.stop(true); // the relay host goes away: the open socket drops and new connections are refused
      expect(await until(() => events.filter((e) => e === "relay.retry").length >= 3)).toBe(true); // 40, 80, 160 ms: refused attempts are retried too
      for (let i = 0; i < 50 && !back; i++) { try { back = fakeRelay({ port }); } catch { await Bun.sleep(20); } } // the port can take a moment to free
      expect(await until(() => back!.opens === 1)).toBe(true);
      expect(events.filter((e) => e === "relay.open").length).toBe(2);
    } finally { c.stop(); first.server.stop(true); back?.server.stop(true); }
  });

  test("a half-open relay that never answers ping is abandoned and reconnected; a relay that answers pong is kept", async () => {
    const silent = fakeRelay({ pong: false });
    const a = labConnector(silent.port, bound(), { pingMs: 40, pongTimeoutMs: 40 });
    const lively = fakeRelay();
    const b = labConnector(lively.port, bound(), { pingMs: 40, pongTimeoutMs: 40 });
    try {
      await a.c.start(); await b.c.start();
      expect(await until(() => silent.opens >= 2)).toBe(true);
      expect(a.events).toContain("relay.unresponsive");
      await Bun.sleep(300);
      expect(lively.pings).toBeGreaterThanOrEqual(3);
      expect([lively.opens, b.events.includes("relay.unresponsive")]).toEqual([1, false]);
    } finally { a.c.stop(); b.c.stop(); silent.server.stop(true); lively.server.stop(true); }
  });

  test("close 4000 from an older relay stops the connector with that signal and no retry; a first attempt that is refused rejects without retrying", async () => {
    const lab = fakeRelay();
    const replacedBy: number[] = [];
    const { c, events } = labConnector(lab.port, bound(), { onReplaced: (code) => replacedBy.push(code) });
    const closed = fakeRelay(); const deadPort = closed.port; closed.server.stop(true);
    const { c: never, events: neverEvents } = labConnector(deadPort, bound());
    try {
      await c.start();
      lab.sockets[0]!.close(4000, "replaced");
      expect(await until(() => replacedBy.length === 1)).toBe(true);
      await Bun.sleep(200);
      expect([replacedBy, lab.opens, events.includes("relay.retry")]).toEqual([[4000], 1, false]);
      expect(await never.start().then(() => "opened", () => "rejected")).toBe("rejected");
      await Bun.sleep(150);
      expect(neverEvents.includes("relay.retry")).toBe(false);
    } finally { c.stop(); never.stop(); lab.server.stop(true); }
  });
});
