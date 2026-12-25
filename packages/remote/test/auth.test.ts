import { describe, expect, test } from "bun:test";
import { ConfigError, relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import { MemoryEnrollments, principalKey } from "../src/enrollment";
import { isMemberId, memberFor, plainId } from "../src/memberid";
import { AuthError, googleVerifier } from "../src/google";
import { REMOTE_OPS, remoteOp } from "../src/policy";
import { settingsRoute } from "../src/settings";
import { CLIENT_ID, DOMAIN, issuer } from "./fixtures";

const W1 = "a".repeat(64);
const goodEnv = {
  REMOTE_WORKSPACE_DOMAIN: DOMAIN,
  REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID,
  REMOTE_ALLOWED_ORIGIN: "https://factory.corp.example.com",
  REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: "a".repeat(64), workspaces: [{ id: W1, name: "Loxomi" }] }]),
};
const withHash = (h: string) => ({ ...goodEnv, REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: h, workspaces: [{ id: W1, name: "Loxomi" }] }]) });

describe("relay config fails closed", () => {
  test("accepts a complete config", () => { expect(relayConfig(goodEnv).connectors[0]!.id).toBe("home"); });
  for (const k of Object.keys(goodEnv)) {
    test(`missing ${k} refuses to start`, () => { expect(() => relayConfig({ ...goodEnv, [k]: undefined })).toThrow(ConfigError); });
  }
  test("connector hash must be exactly 64 lowercase hex: raw secret, 63, 65, uppercase all refused", () => {
    for (const h of ["my-raw-secret", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64)])
      expect(() => relayConfig(withHash(h))).toThrow(/64 lowercase hex/);
  });
  test("http origin and origin with a path are refused", () => {
    expect(() => relayConfig({ ...goodEnv, REMOTE_ALLOWED_ORIGIN: "http://factory.corp.example.com" })).toThrow(/https/);
    expect(() => relayConfig({ ...goodEnv, REMOTE_ALLOWED_ORIGIN: "https://x.example.com/app" })).toThrow(/bare origin/);
  });
  test("empty connector list, missing or duplicate workspaces are refused", () => {
    expect(() => relayConfig({ ...goodEnv, REMOTE_CONNECTORS: "[]" })).toThrow(ConfigError);
    expect(() => relayConfig({ ...goodEnv, REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: "a".repeat(64), workspaces: [] }]) })).toThrow(/workspaces/);
    expect(() => relayConfig({ ...goodEnv, REMOTE_CONNECTORS: JSON.stringify([
      { id: "a", secretSha256: "a".repeat(64), workspaces: [{ id: W1, name: "x" }] },
      { id: "b", secretSha256: "b".repeat(64), workspaces: [{ id: W1, name: "y" }] }]) })).toThrow(/unique/);
  });
  test("there is no membership setting: the host is the only membership store", () => {
    expect(Object.keys(relayConfig(goodEnv))).not.toContain("membersFile");
  });
});

describe("google workspace verification", async () => {
  const iss = await issuer();
  const verify = googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks });
  const rejects = async (t: Promise<string>, why: RegExp) => {
    const err = await verify(await t).catch(e => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(String(err.message)).toMatch(why);
  };
  test("accepts a verified workspace identity", async () => { expect((await verify(await iss.token("a@" + DOMAIN))).email).toBe("a@" + DOMAIN); });
  test("consumer account (no hd) rejected", () => rejects(iss.token("x@gmail.com", { hd: undefined }), /workspace/));
  test("another workspace rejected", () => rejects(iss.token("x@other.example.com"), /workspace/));
  test("hd matches but email domain differs rejected", () => rejects(iss.token("x@other.example.com", { hd: DOMAIN }), /workspace/));
  test("unverified email rejected", () => rejects(iss.token("a@" + DOMAIN, { email_verified: false }), /verified/));
  test("wrong audience rejected", () => rejects(iss.token("a@" + DOMAIN, { aud: "evil.apps.googleusercontent.com" }), /audience/));
  test("wrong issuer rejected", () => rejects(iss.token("a@" + DOMAIN, { iss: "https://evil.example" }), /issuer/));
  test("expired rejected", () => rejects(iss.token("a@" + DOMAIN, { exp: Math.floor(Date.now() / 1000) - 3600 }), /expired/));
  test("signature by another key rejected", () => rejects(iss.sign({ iss: "accounts.google.com", aud: CLIENT_ID, email: "a@" + DOMAIN, email_verified: true, hd: DOMAIN, sub: "s", exp: 9e9 }, { key: iss.otherKey }), /signature/));
  test("alg none rejected", () => rejects(iss.sign({}, { alg: "none" }), /algorithm/));
  test("unknown kid rejected", () => rejects(iss.sign({}, { kid: "nope" }), /signing key/));
  test("garbage rejected", async () => { expect(await verify("not.a.jwt").catch(e => e)).toBeInstanceOf(AuthError); });
});

describe("remote surface and routes", () => {
  test("a member's remote ops are Settings, team jobs, the Queue, the questions put to them, agent chats, their own MCP servers, sharing their own accounts, the message board, their own Claude sign-in, the agents they bring, a program's sign-in and their own connections from outside; owner operations are not", () => {
    for (const op of ["directory", "detail", "events", "send", "queued", "unsend", "send-now", "answer", "resolve", "message-board", "mcp-list", "mcp-add", "mcp-remove", "account-share", "account-uses", "task-asks", "task-answer",
      "usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel", "bring-agents", "connect-choices", "connect-approve",
      "connections", "connection-add", "connection-change", "connection-remove"]) expect(remoteOp(op)).toBe(true);
    for (const op of ["steer", "new", "branch", "approvals", "approval-decide", "host-stats", "stop", "model", "effort", "create", "configure", "merge", "sign-in", "projects", "session", "usage-signin-remove"])
      expect(remoteOp(op)).toBe(false);
    expect(remoteOp("enroll")).toBe(true);
    expect(REMOTE_OPS.size).toBe(49);
  });
  test("each Settings op maps to exactly one backend v2 route; unknown fields rejected", () => {
    expect(settingsRoute({ op: "team", factory: "fac1" })).toEqual({ method: "GET", path: "/factories/fac1/team" });
    expect(settingsRoute({ op: "member-set", factory: "fac1", member: "user:b@" + DOMAIN, role: "user" }).path).toBe("/factories/fac1/members/b%40corp.example.com");
    // Task 1338: an admin's "New sign-in code". Without the field the host makes no new code.
    const set = { op: "member-set", factory: "fac1", member: "b", role: "user" };
    expect(settingsRoute(set).send).toEqual({ role: "user" });
    expect(settingsRoute({ ...set, reissue: true }).send).toEqual({ role: "user", reissue: true });
    for (const reissue of [false, "true", 1]) expect(() => settingsRoute({ ...set, reissue })).toThrow();
    expect(settingsRoute({ op: "job", factory: "fac1", agent: "builder", text: "hi" })).toEqual({ method: "POST", path: "/factories/fac1/jobs", send: { agent: "builder", text: "hi" } });
    // A teammate's agents (task 981). The host reads the contribution itself.
    const contribution = { version: 1, agents: [] };
    expect(settingsRoute({ op: "bring-agents", factory: "fac1", action: "state" })).toEqual({ method: "GET", path: "/factories/fac1/contributions" });
    expect(settingsRoute({ op: "bring-agents", factory: "fac1", action: "send", contribution })).toEqual({ method: "POST", path: "/factories/fac1/contributions", send: { contribution } });
    expect(settingsRoute({ op: "bring-agents", factory: "fac1", action: "withdraw", id: 3 })).toEqual({ method: "DELETE", path: "/factories/fac1/contributions/3" });
    for (const bad of [{}, { action: "approve" }, { action: "send" }, { action: "send", contribution: "x" }, { action: "send", contribution, id: 1 }, { action: "send", contribution, person: "bo" },
      { action: "send", contribution: { version: 1, agents: ["x".repeat(330_000)] } }, { action: "state", id: 1 }, { action: "withdraw" }, { action: "withdraw", id: "3/../4" }])
      expect(() => settingsRoute({ op: "bring-agents", factory: "fac1", ...bad })).toThrow();
    expect(settingsRoute({ op: "mcp-list", factory: "fac1" })).toEqual({ method: "GET", path: "/factories/fac1/mcp" });
    // Their connections for agents outside LM (task 884). A client on the host's own computer is its owner's alone.
    expect(settingsRoute({ op: "connection-add", factory: "fac1", name: "CI", via: "key", agent: "orchestrator" })).toEqual({ method: "POST", path: "/mcp/connections", send: { name: "CI", via: "key", agent: "orchestrator" } });
    expect(() => settingsRoute({ op: "connection-add", factory: "fac1", name: "CI", via: "local", agent: "orchestrator" })).toThrow();
    expect(() => settingsRoute({ op: "connection-remove", factory: "fac1", id: "0123456789abcdef", confirm: "" })).toThrow();
    expect(settingsRoute({ op: "mcp-add", factory: "fac1", name: "linear", url: "https://mcp.example.com/mcp", token: "t" }))
      .toEqual({ method: "POST", path: "/factories/fac1/mcp", send: { name: "linear", url: "https://mcp.example.com/mcp", token: "t" } });
    expect(settingsRoute({ op: "mcp-remove", factory: "fac1", id: "mm_1", confirm: "mm_1" })).toEqual({ method: "DELETE", path: "/factories/fac1/mcp/mm_1" });
    expect(() => settingsRoute({ op: "mcp-remove", factory: "fac1", id: "mm_1" })).toThrow(/Confirm/);
    expect(settingsRoute({ op: "account-share", factory: "fac1", id: "ms_1", shared: true })).toEqual({ method: "PATCH", path: "/factories/fac1/accounts/ms_1", send: { shared: true } });
    expect(settingsRoute({ op: "account-uses", factory: "fac1", id: "ms_1" })).toEqual({ method: "GET", path: "/factories/fac1/accounts/ms_1/uses" });
    expect(() => settingsRoute({ op: "account-share", factory: "fac1", id: "ms_1" })).toThrow();
    expect(() => settingsRoute({ op: "account-share", factory: "fac1", id: "../x", shared: true })).toThrow();
    expect(() => settingsRoute({ op: "team", factory: "fac1", path: "/etc" })).toThrow(/Unexpected field/);
    expect(() => settingsRoute({ op: "team", factory: "../x" })).toThrow();
    expect(() => settingsRoute({ op: "credential-add", factory: "f", provider: "claude", kind: "claude-setup-token", label: "x", secret: "xxxxxxxxxx", consent: true })).toThrow(/can't be shared/);
  });
  test("connector needs its own Google verifier; rejects a malformed credential source; defaults to in-memory pairing", () => {
    const base = { relayUrl: "wss://r.example/v1/connect", connectorId: "home", secret: "s".repeat(40), workspaces: [W1], baseFor: async () => "" };
    const verify = async () => ({ email: "a@" + DOMAIN, sub: "s", hd: DOMAIN });
    expect(() => new Connector({ ...base } as never)).toThrow(/verifier/);
    expect(() => new Connector({ ...base, verify, credentials: {} as never })).toThrow(/credential source/);
    expect(() => new Connector({ ...base, verify })).not.toThrow();
  });
});

describe("member ids (backend task 134)", () => {
  test("username and lowercase email forms; a single user: prefix; exact", () => {
    for (const ok of ["kabir", "build.bot-2", "kabir@corp.example.com", "kabir+ops@corp.example.com", "a%b@corp.example.com"]) expect(isMemberId(ok)).toBe(true);
    for (const bad of ["Kabir@corp.example.com", "kabir@corp", "a@b@corp.example.com", "a b@corp.example.com", "..", ".hidden", "x".repeat(250) + "@a.com"]) expect(isMemberId(bad)).toBe(false);
    expect(plainId("user:kabir@corp.example.com")).toBe("kabir@corp.example.com");
    expect(plainId("user:user:kabir")).toBeNull();
    expect(memberFor("Kabir+Ops@Corp.Example.com")).toBe("user:kabir+ops@corp.example.com");
    expect(principalKey({ kind: "user", id: "a@corp.example.com" })).toBe("user:a@corp.example.com");
    expect(principalKey({ kind: "agent", id: "a" })).toBeNull();
    expect(settingsRoute({ op: "member-remove", factory: "f", member: "user:kabir+ops@corp.example.com", confirm: "user:kabir+ops@corp.example.com" }).path)
      .toBe("/factories/f/members/kabir%2Bops%40corp.example.com");
  });
});

describe("pairing store", () => {
  const authReply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const base = "http://127.0.0.1:4100";
  const sig = new AbortController().signal;
  const A = { member: "user:a@" + DOMAIN, sub: "sub-a" };
  const ok = { token: "sah_" + "1".repeat(32), principal: { kind: "user", id: "a@" + DOMAIN } };
  test("binds only when the host principal equals the verified member, pinned to the Google sub, per workspace", async () => {
    const e = new MemoryEnrollments(authReply(200, ok));
    await expect(e.enroll({ member: "user:b@" + DOMAIN, sub: "sub-b" }, W1, "sau_xxxxxxxxxxxx", base, sig)).rejects.toMatchObject({ status: 403, code: "enrollment_mismatch" });
    expect(e.size).toBe(0);
    expect(await e.enroll(A, W1, "sau_xxxxxxxxxxxx", base, sig)).toEqual({ principal: A.member });
    expect(await e.bearer(A, W1)).toBe(ok.token);
    expect(await e.bearer(A, "b".repeat(64))).toBeNull();
    expect(await e.bearer({ ...A, sub: "someone-else" }, W1)).toBeNull(); // same email, different Google account
    expect(await e.bearer(A, W1)).toBeNull(); // and that binding is gone
  });
  test("codes: rejected -> 403 enrollment_invalid (never 401); malformed host replies 502; non-loopback 503", async () => {
    for (const s of [400, 401, 403]) await expect(new MemoryEnrollments(authReply(s, { error: "x" })).enroll(A, W1, "sau_xxxxxxxxxxxx", base, sig)).rejects.toMatchObject({ status: 403, code: "enrollment_invalid" });
    await expect(new MemoryEnrollments(authReply(200, { token: "short", principal: ok.principal })).enroll(A, W1, "sau_xxxxxxxxxxxx", base, sig)).rejects.toMatchObject({ status: 502 });
    await expect(new MemoryEnrollments(authReply(200, ok)).enroll(A, W1, "sau_xxxxxxxxxxxx", "http://10.0.0.5:4100", sig)).rejects.toMatchObject({ status: 503 });
    await expect(new MemoryEnrollments(authReply(200, ok)).enroll(A, W1, "bad code", base, sig)).rejects.toMatchObject({ status: 403, code: "enrollment_invalid" });
  });
  test("attempts are limited per member and per workspace, then the window resets", async () => {
    let t = 0;
    const e = new MemoryEnrollments(authReply(401, {}), { perMember: 2, perWorkspace: 3, windowMs: 1000 }, () => t);
    const tryA = () => e.enroll(A, W1, "sau_xxxxxxxxxxxx", base, sig).catch(x => x.code);
    expect([await tryA(), await tryA(), await tryA()]).toEqual(["enrollment_invalid", "enrollment_invalid", "enrollment_rate_limited"]);
    expect(await e.enroll({ member: "user:b@" + DOMAIN, sub: "b" }, W1, "sau_xxxxxxxxxxxx", base, sig).catch(x => x.code)).toBe("enrollment_invalid");
    expect(await e.enroll({ member: "user:c@" + DOMAIN, sub: "c" }, W1, "sau_xxxxxxxxxxxx", base, sig).catch(x => x.code)).toBe("enrollment_rate_limited");
    t = 5000;
    expect(await tryA()).toBe("enrollment_invalid");
  });
});
