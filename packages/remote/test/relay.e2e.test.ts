// End to end over real sockets on 127.0.0.1: browser -> relay -> outbound
// connector -> fake backend-v2 host. Google keys and the host are fakes.
// Members pair once with their own single-use code (host POST /auth). The
// connector re-verifies every Google ID token itself. Nothing external.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import { MemoryEnrollments } from "../src/enrollment";
import { googleVerifier } from "../src/google";
import { makeLog, redactText } from "../src/redact";
import { Relay } from "../src/relay";
import { MAX_BODY, type ToRelay } from "../src/wire";
import { CLIENT_ID, DOMAIN, OWNER_TOKEN, fakeHost, issuer } from "./fixtures";

const ORIGIN = "https://factory.corp.example.com";
const SECRET = "connector-secret-0123456789abcdef-XYZ";
const W1 = "a".repeat(64), W2 = "b".repeat(64);
const A = "a@" + DOMAIN, B = "b@" + DOMAIN, C = "c@" + DOMAIN, D = "d@" + DOMAIN, OUT = "outsider@" + DOMAIN;
const u = (e: string) => "user:" + e;
// A stand-in team key, assembled at runtime so it doesn't look like a literal credential.
const TEAM_KEY = ["fake", "team", "key", "0123456789abcdef"].join("-"); // gitleaks:allow (fake test fixture)

const logs: string[] = [];
const usedCodes: string[] = [];
const idTokens: string[] = [];
let relay: Relay, connector: Connector, host: ReturnType<typeof fakeHost>, iss: Awaited<ReturnType<typeof issuer>>;
const enrollments = new MemoryEnrollments();

beforeAll(async () => {
  iss = await issuer();
  // Two Factories on the host: A admin and B user of fac1; C admin of fac2 only.
  host = fakeHost({ fac1: { [u(A)]: "admin", [u(B)]: "user" }, fac2: { [u(C)]: "admin" } });
  const config = relayConfig({
    REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
    REMOTE_CONNECTORS: JSON.stringify([
      { id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W1, name: "Loxomi" }] },
      { id: "laptop", secretSha256: "c".repeat(64), workspaces: [{ id: W2, name: "Offline" }] },
    ]),
  });
  relay = new Relay({ config, verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
    log: makeLog(() => [], l => logs.push("relay " + l)) }).start();
  connector = new Connector({
    relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), // its own verifier and JWKS cache
    credentials: enrollments, baseFor: async () => host.base, allowInsecureRelay: true, reconnect: false,
    log: makeLog(() => [SECRET], l => logs.push("connector " + l)),
  });
  await connector.start();
});
afterAll(() => { connector?.stop(); relay?.stop(); host?.server.stop(true); });

async function call(email: string | null, body?: unknown, o: { origin?: string | null; token?: string; claims?: Record<string, unknown> } = {}) {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  const tok = o.token ?? (email ? await iss.token(email, o.claims) : "");
  if (tok) { headers.authorization = "Bearer " + tok; idTokens.push(tok); }
  if (body) headers["content-type"] = "application/json";
  const r = await fetch(relay.url + (body ? "/v1/factory" : "/v1/session"), { method: body ? "POST" : "GET", headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json };
}
const op = (o: Record<string, unknown>) => ({ project: W1, ...o });
const pair = (email: string, code: string, claims?: Record<string, unknown>) => { usedCodes.push(code); return call(email, op({ op: "enroll", enrollmentToken: code }), claims ? { claims } : {}); };

describe("pairing by one-time code, bound to the verified identity", () => {
  test("unpaired: every op answers 403 enrollment_required", async () => {
    const r = await call(A, op({ op: "factories" }));
    expect([r.status, r.json.code]).toEqual([403, "enrollment_required"]);
  });
  test("mismatch: A presenting C's code binds nothing; the single-use code is consumed (fails closed)", async () => {
    const cCode = host.codeOf(u(C));
    const r = await pair(A, cCode);
    expect([r.status, r.json.code]).toEqual([403, "enrollment_mismatch"]);
    expect(enrollments.size).toBe(0);
    const replay = await pair(C, cCode);
    expect([replay.status, replay.json.code]).toEqual([403, "enrollment_invalid"]);
    expect((await pair(C, host.reissue(u(C)))).status).toBe(200); // owner re-issues; C pairs
  });
  test("A and B pair with their own codes; replaying a used code is refused", async () => {
    const aCode = host.codeOf(u(A));
    expect((await pair(A, aCode)).json).toEqual({ mode: "member", principal: u(A) });
    expect((await pair(B, host.codeOf(u(B)))).json).toEqual({ mode: "member", principal: u(B) });
    const replay = await pair(A, aCode);
    expect([replay.status, replay.json.code]).toEqual([403, "enrollment_invalid"]);
    expect(enrollments.size).toBe(3);
  });
  test("pairing is pinned to the Google subject: same email, different account, gets nothing", async () => {
    const r = await call(A, op({ op: "factories" }), { claims: { sub: "a-recreated-account" } });
    expect([r.status, r.json.code]).toEqual([403, "enrollment_required"]);
    // That dropped A's binding; A pairs again with a re-issued code.
    expect((await pair(A, host.reissue(u(A)))).status).toBe(200);
  });
  test("outsider: no code, made-up codes are invalid, and attempts are rate limited", async () => {
    expect((await call(OUT, op({ op: "factories" }))).json.code).toBe("enrollment_required");
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await pair(OUT, "sau_made-up-code-" + i)).json.code);
    expect(codes).toEqual(["enrollment_invalid", "enrollment_invalid", "enrollment_invalid", "enrollment_invalid", "enrollment_invalid", "enrollment_rate_limited"]);
  });
});

describe("identity and Google session", () => {
  test("session lists configured workspaces and which are online; no role from the relay", async () => {
    expect((await call(A)).json).toEqual({ email: A, workspaces: [{ id: W1, name: "Loxomi", online: true }, { id: W2, name: "Offline", online: false }] });
  });
  test("A (admin) and B (user) see fac1 with the host's role", async () => {
    expect((await call(A, op({ op: "factories" }))).json).toMatchObject({ factories: [{ id: "fac1", role: "admin" }] });
    expect((await call(B, op({ op: "factories" }))).json).toMatchObject({ factories: [{ id: "fac1", role: "user" }] });
    expect((await call(B, op({ op: "team", factory: "fac1" }))).json.viewer).toEqual({ principal: u(B), role: "user" });
  });
  test("every request needs a live Google session: an expired token is 401 and the pairing survives it", async () => {
    const expired = await call(A, op({ op: "factories" }), { claims: { exp: Math.floor(Date.now() / 1000) - 120 } });
    expect(expired.status).toBe(401);
    expect((await call(A, op({ op: "factories" }))).status).toBe(200);
  });
  test("consumer Gmail, no token, wrong or missing origin are refused before anything is forwarded", async () => {
    const before = host.calls.length;
    expect((await call(null, undefined, { token: await iss.token("someone@gmail.com", { hd: undefined }) })).status).toBe(401);
    expect((await call(null)).status).toBe(401);
    expect((await call(A, undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call(A, undefined, { origin: null })).status).toBe(403);
    expect(host.calls.length).toBe(before);
  });
  test("separate Factories: A isn't in fac2 (404), and that doesn't unpair A; C reaches only fac2", async () => {
    const r = await call(A, op({ op: "team", factory: "fac2" }));
    expect([r.status, r.json.code]).toEqual([404, "factory_not_found"]);
    expect((await call(A, op({ op: "factories" }))).status).toBe(200);
    expect((await call(C, op({ op: "factories" }))).json).toMatchObject({ factories: [{ id: "fac2", role: "admin" }] });
    expect((await call(C, op({ op: "team", factory: "fac1" }))).status).toBe(404);
  });
  test("unknown or offline workspace", async () => {
    expect((await call(A, { op: "factories", project: "f".repeat(64) })).status).toBe(404);
    expect((await call(A, { op: "factories", project: W2 })).status).toBe(503);
  });
});

describe("roles enforced by the host with the member's own bearer", () => {
  test("user B can't add members; admin A can, gets D's one-time code, and D pairs with it", async () => {
    expect((await call(B, op({ op: "member-set", factory: "fac1", member: D, role: "user" }))).status).toBe(403);
    const r = await call(A, op({ op: "member-set", factory: "fac1", member: D, role: "user" }));
    expect(r.status).toBe(200);
    expect(r.json.member).toEqual({ principal: u(D), role: "user", status: "active" });
    expect(r.json.enrollmentToken).toBe(host.codeOf(u(D)));
    expect((await pair(D, r.json.enrollmentToken)).status).toBe(200);
    expect((await call(D, op({ op: "factories" }))).json).toMatchObject({ factories: [{ id: "fac1", role: "user" }] });
  });
  test("capacity is owner-only, even for admin A", async () => {
    expect((await call(A, op({ op: "capacity", factory: "fac1", capacity: "pooled" }))).status).toBe(403);
  });
  test("a team job runs as the member", async () => {
    expect((await call(B, op({ op: "job", factory: "fac1", agent: "builder", text: "fix it" }))).json).toEqual({ accepted: true, queued: true, position: 2 });
  });
  test("owner-bearer operations are refused at the relay and never reach the home machine", async () => {
    const before = host.calls.length;
    for (const o of ["directory", "events", "detail", "send", "resolve", "stop", "model", "create", "configure", "merge", "sign-in"])
      expect((await call(A, op({ op: o, session: "s1" }))).status).toBe(403);
    expect(host.calls.length).toBe(before);
  });
});

describe("revocation and host restart", () => {
  test("A removes B: B's next request is refused, the pairing is dropped, and B's codes are revoked", async () => {
    const bNext = host.codeOf(u(B)); // B's current (unused, re-issued) code, if any
    expect((await call(A, op({ op: "member-remove", factory: "fac1", member: u(B), confirm: u(B) }))).status).toBe(200);
    const r = await call(B, op({ op: "team", factory: "fac1" }));
    expect([r.status, r.json.code]).toEqual([404, "factory_not_found"]);
    expect((await call(B, op({ op: "factories" }))).json.code).toBe("enrollment_required");
    if (bNext) expect((await pair(B, bNext)).json.code).toBe("enrollment_invalid");
  });
  test("host restart: bearers are forgotten, members get enrollment_required (never 401), and re-pair with a re-issued code", async () => {
    host.restart();
    const r = await call(A, op({ op: "factories" }));
    expect([r.status, r.json.code]).toEqual([403, "enrollment_required"]);
    expect((await call(A, op({ op: "factories" }))).json.code).toBe("enrollment_required");
    expect((await pair(A, host.reissue(u(A)))).status).toBe(200);
    expect((await call(A, op({ op: "factories" }))).status).toBe(200);
  });
});

describe("credentials and redaction", () => {
  test("the host only ever sees member bearers (or none, on /auth), never the owner bearer", () => {
    for (const h of host.seen) expect(h === "" || /^Bearer sah_[0-9a-f]+$/.test(h)).toBe(true);
    expect(host.seen.join(" ")).not.toContain(OWNER_TOKEN);
  });
  test("no bearer or credential-named host field crosses the relay", async () => {
    const team = await call(A, op({ op: "team", factory: "fac1" }));
    expect(team.text).not.toMatch(/keyHash|should-not-leave|sah_/);
    for (const b of host.bearers()) expect(team.text).not.toContain(b);
  });
  test("a contributed key echoed by the host is redacted", async () => {
    const r = await call(A, op({ op: "credential-add", factory: "fac1", provider: "claude", kind: "anthropic-api-key", label: "mine", secret: TEAM_KEY, consent: true }));
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(TEAM_KEY);
    expect(r.text).toContain("[redacted]");
  });
  test("only the answer to a new connection keeps its key, and only a key of that form", () => {
    const key = "lmk_0123456789abcdef_" + "a".repeat(43), line = (k: string) => 'x --header "Authorization: Bearer ' + k + '"', hidden = line("[redacted]");
    expect(redactText(line(key), [], "connection-add")).toBe(line(key));
    for (const [text, op] of [[line(key), "connections"], [line(key), undefined], [line("lma" + key.slice(3)), "connection-add"], [line(key + "a"), "connection-add"]] as const)
      expect(redactText(text, [], op)).toBe(hidden);
    expect(redactText(line(key), [key], "connection-add")).toBe(hidden);
  });
  test("logs carry member ids and outcomes, but no ID token, bearer, code, key or connector secret", () => {
    const all = logs.join("\n");
    for (const s of [SECRET, OWNER_TOKEN, TEAM_KEY, ...host.bearers(), ...usedCodes, ...idTokens]) expect(all).not.toContain(s);
    expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\.|sah_|sau_/);
    for (const e of ["op.refused", "member.enrolled", "member.unpaired", "member.dropped", "enrollment_mismatch"]) expect(all).toContain(e);
    expect(all).toContain(u(A)); // documented: logs record member ids
  });
  test("JWKS is fetched once per verifier and then cached", () => {
    expect(iss.fetches()).toBeLessThanOrEqual(2);
  });
});

describe("the connector trusts nothing the relay asserts", () => {
  // A hostile relay: accepts the connector, then sends hand-made frames.
  test("forged or missing tokens are 401; extra identity/role fields are rejected; nothing reaches the host", async () => {
    const replies = new Map<string, { status?: number; body: string }>();
    let sock: ServerWebSocket<undefined> | null = null;
    const evil = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: { open: ws => { sock = ws; }, message: (_ws, raw) => {
        const f = JSON.parse(String(raw)) as ToRelay;
        const cur = replies.get(f.id) ?? { body: "" };
        if (f.t === "head") cur.status = f.status; if (f.t === "data") cur.body += f.chunk;
        replies.set(f.id, cur);
      } } });
    const c = new Connector({ relayUrl: `ws://127.0.0.1:${evil.port}/v1/connect`, connectorId: "home", secret: SECRET, workspaces: [W1],
      verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), credentials: enrollments,
      baseFor: async () => host.base, allowInsecureRelay: true, reconnect: false, log: () => {} });
    await c.start();
    try {
      const before = host.calls.length;
      const send = (id: string, idToken: unknown, body: Record<string, unknown>) => sock!.send(JSON.stringify({ t: "req", id, workspace: W1, idToken, body: { project: W1, ...body } }));
      const forged = await iss.sign({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "sub-" + A, email: A, email_verified: true, hd: DOMAIN, exp: 9e9 }, { key: iss.otherKey });
      send("f1", forged, { op: "factories" });
      send("f2", undefined, { op: "factories" });
      send("f3", await iss.token(A, { aud: "other.apps.googleusercontent.com" }), { op: "factories" });
      send("f4", await iss.token(A), { op: "team", factory: "fac1", principal: u(C), role: "admin" });
      await Bun.sleep(150);
      expect(replies.get("f1")?.status).toBe(401);
      expect(replies.get("f2")?.status).toBe(401);
      expect(replies.get("f3")?.status).toBe(401);
      expect(replies.get("f4")?.status).toBe(400);
      expect(host.calls.length).toBe(before);
    } finally { c.stop(); evil.stop(true); }
  });
});

describe("relay hardening", () => {
  test("an oversized body without Content-Length is cut off while streaming (413, Connection: close)", async () => {
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (sent > MAX_BODY + chunk.length) return c.close(); sent += chunk.length; c.enqueue(chunk); } });
    // Unpooled: Bun's fetch client can reuse a socket the server stopped reading mid-upload, despite Connection: close.
    const r = await fetch(relay.url + "/v1/factory", { method: "POST", body, duplex: "half", keepalive: false,
      headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(A), "content-type": "application/json" } } as RequestInit);
    expect(r.status).toBe(413);
    expect(r.headers.get("connection")).toBe("close");
    const next = await fetch(relay.url + "/v1/factory", { method: "POST", keepalive: false, body: JSON.stringify(op({ op: "factories" })),
      headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(A), "content-type": "application/json" } });
    expect(next.status).toBe(200);
  });
  test("rate-limit buckets are pruned once they expire", async () => {
    let t = 1_000_000;
    const r2 = new Relay({ config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "x", secretSha256: "d".repeat(64), workspaces: [{ id: W1, name: "x" }] }]) }),
      verify: async tok => ({ email: tok.slice(0, 24).toLowerCase() + "@" + DOMAIN, sub: "s", hd: DOMAIN }), now: () => t, log: () => {} }).start();
    try {
      for (const n of ["aaaaaaaaaaaaaaaaaaaaaaaa1", "bbbbbbbbbbbbbbbbbbbbbbbb2", "cccccccccccccccccccccccc3"])
        await fetch(r2.url + "/v1/session", { headers: { origin: ORIGIN, authorization: "Bearer " + n } });
      expect(r2.bucketCount).toBe(3);
      t += 180_000;
      await fetch(r2.url + "/v1/session", { headers: { origin: ORIGIN, authorization: "Bearer dddddddddddddddddddddddd4" } });
      expect(r2.bucketCount).toBe(1);
    } finally { r2.stop(); }
  });
});

describe("connector channel", () => {
  const mk = (id: string, secret: string) => new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: id, secret, workspaces: [W1],
    verify: async () => { throw new Error("unused"); }, baseFor: async () => host.base, allowInsecureRelay: true, reconnect: false, log: () => {} });
  test("a wrong connector secret and an unknown connector id are refused", async () => {
    await expect(mk("home", "wrong-secret-wrong-secret-wrong-secret").start()).rejects.toThrow(/refused/);
    await expect(mk("ghost", SECRET).start()).rejects.toThrow(/refused/);
    expect(logs.join("\n")).toContain("connector.denied");
  });
  test("the connector refuses a plain ws:// relay outside loopback tests", () => {
    expect(() => new Connector({ relayUrl: "ws://relay.example.com/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1],
      verify: async () => { throw new Error("unused"); }, baseFor: async () => "" })).toThrow(/wss/);
  });
  test("when the connector drops, the workspace answers 503", async () => {
    connector.stop();
    await Bun.sleep(100);
    const r = await call(A, op({ op: "factories" }));
    expect({ status: r.status, text: r.text }).toEqual({ status: 503, text: JSON.stringify({ error: "Factory is offline." }) });
    expect((await call(A)).json.workspaces[0].online).toBe(false);
  });
});
