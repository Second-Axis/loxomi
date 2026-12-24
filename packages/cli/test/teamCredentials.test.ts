// Factory team capacity: two verified members, an outsider, a second Factory,
// holder-only subscriptions (no API keys), the owner's host accounts and their
// usage, restart and revocation.
// Every secret below is a fake with the right shape. No provider is contacted.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  AutoEngine,
  CapabilityBroker,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  candidates,
  type Account,
  type Adapter,
  type Attempt,
  type Pool,
  type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { Claude, claudeCredential } from "../src/claude";
import { HostAccountsSource, type HostAccount, type HostAccounts } from "../src/hostAccounts";
import { Codex, codexLaunch } from "../src/codex";
import { TeamPool, TeamStore, codexClient, teamSettingsApi, type LoginClient, type Probe } from "../src/teamCredentials";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const riya: Principal = { kind: "user", id: "riya" };
const outsider: Principal = { kind: "user", id: "mallory" };
const FACTORY = "software-factory";
const ANT = "sk-" + "ant-"; // split so secret scanners keep the fixture intact
const KEY_A = ANT + "api03-" + "A".repeat(40);
const KEY_K = ANT + "api03-" + "K".repeat(40);
const OPENAI_KEY = "sk-proj-" + "O".repeat(40);
const SETUP_TOKEN = ANT + "oat01-" + "S".repeat(40);

function fakeKeys() {
  const map = new Map<string, string>();
  return {
    map,
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets & { map: Map<string, string> };
}
class FakeLogin implements LoginClient {
  finish?: (ok: boolean) => void;
  probes = new Map<string, Probe>();
  next: Probe = {};
  async start(home: string) {
    // The real client writes login material only into this private home.
    writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
    return {
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGH",
      done: new Promise<boolean>((resolve) => (this.finish = resolve)),
    };
  }
  async probe(home: string) {
    return this.probes.get(home) ?? this.next;
  }
}
const personalPool = (names: string[]): Pool => ({
  async accounts() { return names.map((name) => ({ provider: "claude" as const, name, tags: [] })); },
  limits() { return undefined; },
  record() {},
});

// Some sandboxes strip the environment of child processes. The launch
// contract is then proven by the pure helpers below; full child runs are
// skipped (and reported) rather than passing vacuously.
const envPassThrough = (() => {
  const probe = join(mkdtempSync(join(tmpdir(), "loxomi-env-probe-")), "probe");
  writeFileSync(probe, "#!/usr/bin/env bun\nconsole.log(process.env.LOXOMI_ENV_PROBE)\n", { mode: 0o700 });
  const env = { LOXOMI_ENV_PROBE: "1", ...(process.env.PATH ? { PATH: process.env.PATH } : {}) };
  return new TextDecoder().decode(Bun.spawnSync([probe], { env }).stdout).trim() === "1";
})();

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function rig(opts: { dir?: string; factory?: string; keys?: ReturnType<typeof fakeKeys>; login?: FakeLogin; now?: () => number; jobs?: (a: string, p: Principal, t: string) => Response; host?: HostAccounts } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "loxomi-team-"));
  const keys = opts.keys ?? fakeKeys();
  const login = opts.login ?? new FakeLogin();
  const store = new TeamStore(dir, opts.factory ?? FACTORY, owner, {
    keys, codex: login, ...(opts.now ? { now: opts.now } : {}),
    configuredModels: () => [{ provider: "claude", id: "claude-opus-5-5" }],
    ...(opts.jobs ? { jobs: opts.jobs } : {}),
    ...(opts.host ? { host: opts.host } : {}),
  });
  cleanup.push(() => store.close());
  return { dir, keys, login, store, factory: opts.factory ?? FACTORY };
}

/** A team key row as stored before capacity became subscriptions only.
 *  Written directly: the API no longer accepts keys. */
function legacyKey(r: { dir: string; keys: ReturnType<typeof fakeKeys>; factory: string }, contributor: string, provider: "claude" | "codex", label: string) {
  const id = "tc_" + Math.random().toString(16).slice(2, 14).padEnd(12, "0");
  const db = new Database(join(r.dir, "team.db"));
  const at = new Date().toISOString();
  db.query(`INSERT INTO team_credentials (id, factory, contributor, provider, kind, label, enabled, status, sealed, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?)`)
    .run(id, r.factory, contributor, provider, provider === "claude" ? "anthropic-api-key" : "openai-api-key", label, "c2VhbGVk", at, at);
  db.close();
  r.keys.map.set("dev.loxomi.team-credentials/" + id, "wrapping-key");
  return id;
}
/** Connects a member's Codex subscription through the (fake) device flow. */
async function connect(store: TeamStore, login: FakeLogin, who: Principal, email: string) {
  login.next = { type: "chatgpt", email, plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" };
  const started = await store.startLogin(who, FACTORY, { provider: "codex", label: who.id + "-plus" });
  login.finish!(true);
  await Bun.sleep(10);
  const done = store.loginStatus(who, FACTORY, started.id);
  expect(done.status).toBe("completed");
  return done.subscription!.id;
}
class FakeHost implements HostAccounts {
  accounts: HostAccount[] = [{ key: "claude:main", provider: "claude", label: "main", source: "setup-token", state: "connected", windows: null, checkedAt: null }];
  vars: { provider: "claude" | "codex"; variable: string }[] = [];
  refreshed: string[] = [];
  lists = 0;
  async list() { this.lists++; return this.accounts; }
  async refresh(key: string) {
    if (!this.accounts.some((a) => a.key === key)) throw new Error("Unknown account");
    this.refreshed.push(key);
  }
  env() { return this.vars; }
}

function serve(store: TeamStore) {
  const ledger = new Ledger(":memory:");
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker({}), identity: store.verifier(), factories: teamSettingsApi(store),
    makeLoop: (sessionId, l, b, awaitApproval) =>
      new AgentLoop({ ledger: l, provider: new FakeProvider([FakeProvider.text("ok")]), tools: [], broker: b, sessionId,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(tmpdir())),
        agent: { kind: "agent", id: "main" }, onApprovalNeeded: awaitApproval }),
  });
  const { url } = server.start();
  cleanup.push(() => server.stop());
  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : null };
  };
  return { server, url, call };
}

test("two verified members authenticate with their own identity; outsiders and removed members cannot", async () => {
  const { store } = rig();
  const { server, url, call } = serve(store);
  const ownerToken = server.ownerToken;

  // Admin-only enrollment issues a one-time identity token.
  const added = await call(ownerToken, "PUT", "/factories/" + FACTORY + "/members/kabir", { role: "user" });
  expect(added.status).toBe(200);
  expect(added.json.member).toMatchObject({ principal: "user:kabir", role: "user", status: "active", addedBy: "user:aakash" });
  const enrollment = added.json.enrollmentToken as string;
  expect(enrollment).toMatch(/^sau_/);
  // Re-saving the role does not mint another token.
  expect((await call(ownerToken, "PUT", "/factories/" + FACTORY + "/members/kabir", { role: "user" })).json.enrollmentToken).toBeUndefined();

  const auth = await call(null, "POST", "/auth", { identityToken: enrollment });
  expect(auth.status).toBe(200);
  expect(auth.json.principal).toMatchObject({ kind: "user", id: "kabir" });
  const kabirBearer = auth.json.token as string;
  expect(kabirBearer).not.toBe(ownerToken);
  // Enrollment is single-use. A re-issue invalidates any unused earlier token.
  expect((await call(null, "POST", "/auth", { identityToken: enrollment })).status).toBe(401);
  const first = (await call(ownerToken, "PUT", "/factories/" + FACTORY + "/members/kabir", { role: "user", reissue: true })).json.enrollmentToken;
  const second = (await call(ownerToken, "PUT", "/factories/" + FACTORY + "/members/kabir", { role: "user", reissue: true })).json.enrollmentToken;
  expect(first).toMatch(/^sau_/);
  expect((await call(null, "POST", "/auth", { identityToken: first })).status).toBe(401);
  expect((await call(null, "POST", "/auth", { identityToken: second })).status).toBe(200);
  expect((await call(null, "POST", "/auth", { identityToken: second })).status).toBe(401);
  // A member cannot re-issue anyone's enrollment.
  expect((await call(kabirBearer, "PUT", "/factories/" + FACTORY + "/members/kabir", { role: "user", reissue: true })).status).toBe(403);

  const team = await call(kabirBearer, "GET", "/factories/" + FACTORY + "/team");
  expect(team.status).toBe(200);
  expect(team.json.viewer).toEqual({ principal: "user:kabir", role: "user" });
  expect((await call(kabirBearer, "GET", "/factories")).json).toEqual({ factories: [{ id: FACTORY, role: "user", owner: { name: "Aakash" },
    you: { id: "user:kabir", name: "Kabir" }, remotes: [] }] });
  expect((await call(ownerToken, "GET", "/factories/" + FACTORY + "/team")).json.viewer).toEqual({ principal: "user:aakash", role: "owner" });

  // A second member, Admin.
  const riyaToken = (await call(ownerToken, "PUT", "/factories/" + FACTORY + "/members/riya", { role: "admin" })).json.enrollmentToken;
  const riyaBearer = (await call(null, "POST", "/auth", { identityToken: riyaToken })).json.token;
  expect((await call(riyaBearer, "GET", "/factories/" + FACTORY + "/team")).json.viewer.role).toBe("admin");

  // Outsider: unknown token, and no way in via the query string or body fields.
  expect((await call(null, "POST", "/auth", { identityToken: "sau_unknown" })).status).toBe(401);
  expect((await call(null, "GET", "/factories/" + FACTORY + "/team")).status).toBe(401);
  const viaQuery = await fetch(url + "/factories/" + FACTORY + "/team?token=" + kabirBearer);
  expect(viaQuery.status).toBe(401);

  // Removal revokes enrollment and the existing bearer loses all Factory rights.
  expect((await call(kabirBearer, "DELETE", "/factories/" + FACTORY + "/members/riya")).json.code).toBe("forbidden");
  expect((await call(riyaBearer, "DELETE", "/factories/" + FACTORY + "/members/kabir")).json.member.status).toBe("removed");
  expect((await call(null, "POST", "/auth", { identityToken: enrollment })).status).toBe(401);
  const after = await call(kabirBearer, "GET", "/factories/" + FACTORY + "/team");
  expect(after.status).toBe(404);
  expect(after.json.code).toBe("factory_not_found");
  // A teammate may leave, whatever their role, and only by their own name (task 993). It ends their bearer like a removal.
  const noah = (await call(ownerToken, "PUT", "/factories/" + FACTORY + "/members/noah", { role: "user" })).json.enrollmentToken;
  const noahBearer = (await call(null, "POST", "/auth", { identityToken: noah })).json.token;
  expect((await call(noahBearer, "PUT", "/factories/" + FACTORY + "/members/noah", { role: "admin" })).json.code).toBe("forbidden");
  expect((await call(noahBearer, "DELETE", "/factories/" + FACTORY + "/members/riya")).json.code).toBe("forbidden");
  expect((await call(noahBearer, "DELETE", "/factories/" + FACTORY + "/members/noah")).json.member.status).toBe("removed");
  expect((await call(noahBearer, "GET", "/factories/" + FACTORY + "/team")).status).toBe(404);
  // The owner can never be removed or demoted.
  expect((await call(ownerToken, "DELETE", "/factories/" + FACTORY + "/members/aakash")).status).toBe(403);
  expect((await call(riyaBearer, "DELETE", "/factories/" + FACTORY + "/members/aakash")).status).toBe(403);
  expect((await call(riyaBearer, "PUT", "/factories/" + FACTORY + "/members/aakash", { role: "user" })).status).toBe(403);
});

test("member IDs: usernames and lowercase Workspace emails with + and %, decoded once, never conflated", async () => {
  const { store } = rig();
  const { server, call } = serve(store);
  const o = server.ownerToken;
  const m = (seg: string) => "/factories/" + FACTORY + "/members/" + seg;
  const put = (seg: string, body: unknown = { role: "user" }) => call(o, "PUT", m(seg), body);
  const enc = encodeURIComponent;

  // Accepted forms; the principal is exactly the decoded ID.
  const accepted: [string, string][] = [
    ["kabir", "kabir"],
    ["Build.Bot-2", "Build.Bot-2"], // usernames keep their case
    [enc("kabir@corp.example.com"), "kabir@corp.example.com"],
    [enc("kabir+ops@corp.example.com"), "kabir+ops@corp.example.com"],
    ["kabir+qa@corp.example.com", "kabir+qa@corp.example.com"], // raw "+" is a literal plus
    [enc("a%b@corp.example.com"), "a%b@corp.example.com"],
    [enc("first.last-x_y@sub.corp.example.com"), "first.last-x_y@sub.corp.example.com"],
  ];
  const codes = new Map<string, string>();
  for (const [seg, id] of accepted) {
    const r = await put(seg);
    expect([seg, r.status]).toEqual([seg, 200]);
    expect(r.json.member.principal).toBe("user:" + id);
    codes.set(id, r.json.enrollmentToken);
  }
  // A single "user:" prefix names the same principal; it never creates a second member.
  const prefixed = await put(enc("user:kabir@corp.example.com"));
  expect(prefixed.json.member.principal).toBe("user:kabir@corp.example.com");
  expect(prefixed.json.enrollmentToken).toBeUndefined();

  // Rejected: no case folding, no tag stripping, no second decode, no malformed escapes.
  const rejected = [
    enc("Kabir@corp.example.com"), enc("kabir@corp"), enc("a@b@corp.example.com"), enc("a b@corp.example.com"),
    enc("user:user:kabir"), "kabir%2540corp.example.com", "%E0%A4%A", ".hidden", "-x", enc("a/b"),
    enc("a".repeat(64) + "@" + ("b".repeat(60) + ".").repeat(4) + "com"), enc("a".repeat(65) + "@corp.example.com"),
    enc("a\u0000@corp.example.com"), enc("kabir@corp.example.com\n"),
  ];
  for (const seg of rejected) {
    const r = await put(seg);
    expect([seg, r.status, r.json?.code]).toEqual([seg, 400, "invalid"]);
  }
  // An encoded dot segment is resolved by URL parsing before routing, so it never names a member.
  expect((await put("%2E%2E")).status).toBe(404);
  for (const id of ["..", ".", "user:..", ""]) expect(() => store.setMember(owner, FACTORY, id, "user")).toThrow("Invalid member ID");
  const ids = (await call(o, "GET", "/factories/" + FACTORY + "/team")).json.members.map((x: { principal: string }) => x.principal);
  expect(ids).not.toContain("user:Kabir@corp.example.com");
  expect(ids).not.toContain("user:kabir%40corp.example.com");
  expect(ids.filter((x: string) => x === "user:kabir@corp.example.com")).toHaveLength(1);

  // Each email signs in as itself only: a tagged address is a different principal.
  const plus = await call(null, "POST", "/auth", { identityToken: codes.get("kabir+ops@corp.example.com") });
  expect(plus.json.principal).toMatchObject({ kind: "user", id: "kabir+ops@corp.example.com" });
  const plain = await call(null, "POST", "/auth", { identityToken: codes.get("kabir@corp.example.com") });
  expect(plain.json.principal.id).toBe("kabir@corp.example.com");
  expect((await call(plus.json.token, "GET", "/factories/" + FACTORY + "/team")).json.viewer).toEqual({ principal: "user:kabir+ops@corp.example.com", role: "user" });
  // Replay of a used code fails.
  expect((await call(null, "POST", "/auth", { identityToken: codes.get("kabir+ops@corp.example.com") })).status).toBe(401);

  // Removing the tagged address leaves the plain one untouched, and revocation applies on the next request.
  expect((await call(o, "DELETE", m(enc("user:kabir+ops@corp.example.com")))).json.member.status).toBe("removed");
  expect((await call(plus.json.token, "GET", "/factories/" + FACTORY + "/team")).json.code).toBe("factory_not_found");
  expect((await call(plain.json.token, "GET", "/factories/" + FACTORY + "/team")).status).toBe(200);
  // Re-adding mints a fresh code; the old bearer stays dead and capacity is not silently restored.
  const again = await put(enc("kabir+ops@corp.example.com"));
  expect(again.json.enrollmentToken).toMatch(/^sau_/);
  // The old bearer stays dead even with no host wiring: it was verified before the removal.
  expect((await call(plus.json.token, "GET", "/factories/" + FACTORY + "/team")).json.code).toBe("factory_not_found");
  expect((await call(null, "POST", "/auth", { identityToken: again.json.enrollmentToken })).json.principal.id).toBe("kabir+ops@corp.example.com");

  // Another Factory: its host does not know this member's code or bearer.
  const other = serve(rig({ factory: "other-factory" }).store);
  expect((await other.call(null, "POST", "/auth", { identityToken: codes.get("a%b@corp.example.com") })).status).toBe(401);
  expect((await other.call(plain.json.token, "GET", "/factories/other-factory/team")).status).toBe(401);
  expect((await call(plain.json.token, "GET", "/factories/other-factory/team")).json.code).toBe("factory_not_found");
  // A malformed Factory segment is a client error, not a server error.
  expect((await call(o, "GET", "/factories/%E0%A4%A/team")).status).toBe(400);
});

test("remove then re-add: old bearers, sockets, codes and retries stay dead; only a fresh sign-in works; the owner is untouched", async () => {
  const { store, keys: rigKeys } = rig();
  const { server, url, call } = serve(store);
  const revoked: number[] = [];
  store.onMemberRemoved((p) => revoked.push(server.revokePrincipal(p))); // same wiring as cmdServe
  const o = server.ownerToken;
  const m = "/factories/" + FACTORY + "/members/kabir";
  const signIn = async (code: string) => (await call(null, "POST", "/auth", { identityToken: code })).json.token as string;

  const code1 = (await call(o, "PUT", m, { role: "admin" })).json.enrollmentToken;
  const bearerA = await signIn(code1);
  const reissued = (await call(o, "PUT", m, { role: "admin", reissue: true })).json.enrollmentToken;
  const bearerB = await signIn(reissued); // two live sessions for one member
  const unused = (await call(o, "PUT", m, { role: "admin", reissue: true })).json.enrollmentToken; // issued, never used
  legacyKey({ dir: store.dir, keys: rigKeys, factory: FACTORY }, "user:kabir", "claude", "k");
  // A live event socket on a session the member created.
  const session = (await call(bearerA, "POST", "/session", {})).json.sessionId as string;
  expect(session).toBeTruthy();
  const ws = new WebSocket(url.replace("http", "ws") + "/session/" + session + "/events?token=" + bearerA);
  const closed = new Promise<number>((resolve) => { ws.onclose = (e) => resolve(e.code); });
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("ws failed")); });

  // An Admin's request that is in flight when removal lands is still judged on arrival.
  expect((await call(bearerA, "GET", "/factories/" + FACTORY + "/team")).status).toBe(200);
  expect((await call(o, "DELETE", m)).json.member.status).toBe("removed");
  expect(revoked).toEqual([2]);
  expect(await closed).toBe(4401);
  for (const b of [bearerA, bearerB]) {
    expect((await call(b, "GET", "/factories/" + FACTORY + "/team")).status).toBe(401);
    expect((await call(b, "GET", "/sessions")).status).toBe(401);
  }

  // Re-add the same ID. Nothing old comes back: bearers, used, reissued or unused codes, or retries.
  const fresh = (await call(o, "PUT", m, { role: "admin" })).json.enrollmentToken as string;
  expect(fresh).toMatch(/^sau_/);
  for (const b of [bearerA, bearerB]) {
    for (let retry = 0; retry < 3; retry++) {
      expect((await call(b, "GET", "/factories/" + FACTORY + "/team")).status).toBe(401);
      expect((await call(b, "POST", "/factories/" + FACTORY + "/credentials", { kind: "anthropic-api-key", label: "x", secret: KEY_A })).status).toBe(401);
    }
  }
  for (const c of [code1, reissued, unused]) expect((await call(null, "POST", "/auth", { identityToken: c })).status).toBe(401);
  const late = new WebSocket(url.replace("http", "ws") + "/session/" + session + "/events?token=" + bearerA);
  expect(await new Promise<string>((resolve) => { late.onopen = () => resolve("open"); late.onclose = () => resolve("refused"); late.onerror = () => {}; })).toBe("refused");
  // A legacy key contributed before removal stays disabled after re-add.
  expect(store.team(owner, FACTORY).credentials.every((c) => !c.enabled)).toBe(true);

  // Only the fresh code works, once.
  const bearerC = await signIn(fresh);
  expect((await call(bearerC, "GET", "/factories/" + FACTORY + "/team")).json.viewer).toEqual({ principal: "user:kabir", role: "admin" });
  expect((await call(null, "POST", "/auth", { identityToken: fresh })).status).toBe(401);

  // The owner token, and the owner's own view, are unaffected by any of this.
  expect(server.revokePrincipal(owner)).toBe(0);
  expect((await call(o, "GET", "/factories/" + FACTORY + "/team")).json.viewer).toEqual({ principal: "user:aakash", role: "owner" });
  expect((await call(o, "DELETE", "/factories/" + FACTORY + "/members/aakash")).status).toBe(403);
  expect((await call(o, "GET", "/sessions")).status).toBe(200);
});

test("org identity IDs outside a Factory keep their original rule", async () => {
  const { IdentityRegistry } = await import("@secondaxis/gateway");
  const r = new IdentityRegistry({ org: "acme" });
  expect(() => r.addUser("kabir@corp.example.com")).not.toThrow();
  expect(() => r.addUser("kabir+ops@corp.example.com")).toThrow("invalid user id");
});

test("API keys are not accepted: 409 subscriptions_only, nothing stored or echoed; legacy keys stay listed unusable and withdrawable", async () => {
  const r = rig();
  const { store, keys } = r;
  const { server, call } = serve(store);
  const enroll = async (id: string, role: string) => {
    const t = (await call(server.ownerToken, "PUT", "/factories/" + FACTORY + "/members/" + id, { role })).json.enrollmentToken;
    return (await call(null, "POST", "/auth", { identityToken: t })).json.token as string;
  };
  const k = await enroll("kabir", "user");
  const ad = await enroll("riya", "admin");
  const base = "/factories/" + FACTORY;
  const before = keys.map.size;
  for (const [token, body] of [
    [k, { provider: "claude", kind: "anthropic-api-key", label: "kabir-key", secret: KEY_K }],
    [server.ownerToken, { kind: "anthropic-api-key", label: "team-key", secret: KEY_A }],
    [ad, { provider: "codex", kind: "openai-api-key", label: "openai", secret: OPENAI_KEY }],
    [k, { kind: "anthropic-api-key", label: "personal", secret: SETUP_TOKEN }],
  ] as const) {
    const res = await call(token, "POST", base + "/credentials", body);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("subscriptions_only");
    for (const secret of [KEY_A, KEY_K, OPENAI_KEY, SETUP_TOKEN]) expect(res.text).not.toContain(secret.slice(-8));
  }
  expect(keys.map.size).toBe(before);
  expect(store.team(owner, FACTORY).credentials).toEqual([]);
  // Outsiders are still refused before anything else.
  expect((await call(null, "POST", base + "/credentials", { kind: "anthropic-api-key", label: "x", secret: KEY_A })).status).toBe(401);

  // A key stored before this change is shown as unusable and can still be removed.
  const mine = legacyKey(r, "user:kabir", "claude", "kabir-key");
  const ownerKey = legacyKey(r, "user:aakash", "claude", "team-key");
  const view = await call(k, "GET", base + "/team");
  expect(view.json.credentials.map((c: { label: string; usable: boolean; reason: string; canManage: boolean }) => [c.label, c.usable, c.reason, c.canManage]))
    .toEqual([["kabir-key", false, "api_keys_not_used", true], ["team-key", false, "api_keys_not_used", false]]);
  expect((await call(k, "DELETE", base + "/credentials/" + ownerKey)).status).toBe(403);
  expect((await call(k, "DELETE", base + "/credentials/" + mine)).json.credential).toMatchObject({ status: "withdrawn", usable: false });
  expect(keys.map.has("dev.loxomi.team-credentials/" + mine)).toBe(false);
  expect((await call(ad, "DELETE", base + "/credentials/" + ownerKey)).json.credential.status).toBe("revoked");
  expect(store.teamAccounts()).toEqual([]);
  // Roles and capacity are unchanged.
  expect((await call(k, "PUT", base + "/members/someone", { role: "user" })).status).toBe(403);
  expect((await call(k, "PATCH", base + "/settings", { capacity: "team" })).status).toBe(403);
  expect((await call(ad, "PATCH", base + "/settings", { capacity: "pooled" })).status).toBe(403);
  expect((await call(server.ownerToken, "PATCH", base + "/settings", { capacity: "team", revision: 0 })).json.settings).toEqual({ capacity: "team", revision: 1 });
  expect((await call(server.ownerToken, "PATCH", base + "/settings", { capacity: "pooled", revision: 0 })).status).toBe(409);
});

test("another Factory cannot see accounts, subscriptions or keys, and IDs do not cross", async () => {
  const keys = fakeKeys();
  const login = new FakeLogin();
  const a = rig({ keys, login });
  const b = rig({ keys, login, dir: a.dir, factory: "other-factory" });
  a.store.setMember(owner, FACTORY, "kabir", "user");
  const cred = legacyKey(a, "user:kabir", "claude", "k");
  const sub = await connect(a.store, login, kabir, "kabir@example.test");

  expect(() => b.store.team(kabir, "other-factory")).toThrow("Factory not found");
  expect(() => a.store.team(kabir, "other-factory")).toThrow("Factory not found");
  expect(() => b.store.team(owner, FACTORY)).toThrow("Factory not found");
  expect(() => b.store.setCredentialEnabled(owner, "other-factory", cred, false)).toThrow("Credential not found");
  expect(() => b.store.disconnectAccount(owner, "other-factory", sub)).toThrow();
  await expect(b.store.refreshAccount(owner, "other-factory", sub)).rejects.toThrow();
  const other = b.store.team(owner, "other-factory");
  expect(other.credentials).toEqual([]);
  expect(other.accounts).toEqual([]);
  expect(b.store.subscriptionAccounts(kabir)).toEqual([]);
  expect(b.store.isMember(kabir)).toBe(false);
});

test("state persists across restart; withdrawal destroys the stored key", async () => {
  const keys = fakeKeys();
  const login = new FakeLogin();
  const first = rig({ keys, login });
  first.store.setMember(owner, FACTORY, "kabir", "admin");
  first.store.setCapacity(owner, FACTORY, "team");
  const kept = legacyKey(first, "user:kabir", "claude", "kept");
  const gone = legacyKey(first, "user:aakash", "claude", "gone");
  const sub = await connect(first.store, login, kabir, "kabir@example.test");
  await first.store.removeCredential(owner, FACTORY, gone);
  first.store.close();

  const second = new TeamStore(first.dir, FACTORY, owner, { keys, codex: login });
  cleanup.push(() => second.close());
  const team = second.team(kabir, FACTORY);
  expect(team.viewer.role).toBe("admin");
  expect(team.settings).toEqual({ capacity: "team", revision: 1 });
  expect(team.credentials.map((c) => [c.id, c.status, c.usable])).toEqual([[kept, "active", false], [gone, "withdrawn", false]]);
  expect(team.accounts.map((x) => [x.id, x.holder, x.state, x.pool.eligible])).toEqual([[sub, "user:kabir", "connected", true]]);
  expect([...keys.map.keys()].some((k) => k.endsWith(gone))).toBe(false);
  expect(readFileSync(join(first.dir, "members.json"), "utf8")).not.toContain("sau_");
});

test("selection is holder-only and follows the initiator: members and their agents get only the member's subscriptions, owner work the owner's accounts, keys never", async () => {
  const r = rig();
  const { store, login } = r;
  store.setMember(owner, FACTORY, "kabir", "user");
  store.setMember(owner, FACTORY, "riya", "user");
  legacyKey(r, "user:aakash", "claude", "team");
  await connect(store, login, riya, "riya@example.test");

  const pool = new TeamPool(store, personalPool(["aakash-max", "team-legacy", "sub-foreign"]));
  // A refusal is reported, never an empty list that falls through to someone else.
  const names = async (who?: Principal, initiator?: Principal) =>
    pool.accounts(who, initiator as never).then((a) => a.map((x) => x.name), (e: Error) => "refused: " + e.message);
  const agent: Principal = { kind: "agent", id: "backend-lead" };
  const riyaSubs = store.subscriptionAccounts(riya).map((a) => a.name);
  expect(riyaSubs).toHaveLength(1);
  for (const capacity of ["personal", "team", "pooled"] as const) {
    store.setCapacity(owner, FACTORY, capacity);
    expect(await names(owner)).toEqual(["aakash-max"]);
    expect(await names(undefined)).toEqual(["aakash-max"]);
    // Agent work runs for whoever started it. Without a verified initiator it does not run.
    expect(await names(agent, owner)).toEqual(["aakash-max"]);
    expect(await names(agent)).toMatch(/^refused: This agent work has no verified initiator/);
    expect(await names(agent, riya)).toEqual(capacity === "team" ? riyaSubs : expect.stringMatching(/^refused: Member capacity is off/));
    expect(await names(agent, outsider)).toMatch(/^refused: .* not an active member/);
    expect(await names(outsider)).toMatch(/^refused: .* not an active member/);
    // Members run only on team capacity, and only on their own subscription.
    expect(await names(kabir)).toMatch(capacity === "team" ? /^refused: kabir has no connected subscription/ : /^refused: Member capacity is off/);
    expect(await names(riya)).toEqual(capacity === "team" ? riyaSubs : expect.stringMatching(/^refused: Member capacity is off/));
    // A person's own turn cannot name someone else as payer.
    expect(await names(riya, owner)).toMatch(/^refused: A person's turn cannot be billed/);
  }
  // A subscription home is never handed out for another member.
  const sub = store.subscriptionAccounts(riya)[0]!;
  expect(store.subscriptionHome(sub, kabir)).toBeUndefined();
  expect(store.subscriptionHome(sub, riya)).toBeDefined();
});

test("a Codex account the owner connects in Settings runs the owner's work, on any capacity, and never a member's (task 361)", async () => {
  const { store, login } = rig();
  store.setMember(owner, FACTORY, "kabir", "user");
  const agent: Principal = { kind: "agent", id: "main" };
  const names = async (pool: TeamPool, who?: Principal, initiator?: Principal) =>
    pool.accounts(who, initiator as never).then((a) => a.map((x) => x.name), (e: Error) => "refused: " + e.message);
  // A new Mac: nothing on the host, so nothing can run until the owner connects an account.
  const fresh = new TeamPool(store, personalPool([]));
  expect(await names(fresh, owner)).toEqual([]);
  const id = await connect(store, login, owner, "owner@example.test");
  const mine = "sub-" + id.slice(3);
  await connect(store, login, kabir, "kabir@example.test");
  const kabirs = store.subscriptionAccounts(kabir)[0]!;
  for (const capacity of ["personal", "team", "pooled"] as const) {
    store.setCapacity(owner, FACTORY, capacity);
    expect(await names(fresh, owner)).toEqual([mine]);
    expect(await names(fresh, agent, owner)).toEqual([mine]);
    // The host's accounts stay, first.
    expect(await names(new TeamPool(store, personalPool(["aakash-max"])), owner)).toEqual(["aakash-max", mine]);
    // A member's work never runs on it, and the owner's never on a member's.
    expect(await names(fresh, kabir)).toEqual(capacity === "team" ? [kabirs.name] : expect.stringMatching(/^refused: Member capacity is off/));
    // Settings says the same.
    expect(store.team(owner, FACTORY).accounts.find((a) => a.id === id)!.pool).toEqual({ eligible: true });
  }
  const account = store.subscriptionAccounts(owner)[0]!;
  expect(store.subscriptionHome(account, owner)).toBeDefined();
  expect(store.subscriptionHome(account, kabir)).toBeUndefined();
  // Disconnected: gone from the next selection.
  store.removeSubscription(owner, FACTORY, id);
  expect(await names(fresh, owner)).toEqual([]);
});

test("launch credentials: personal Claude gets exactly its token; any team key candidate fails closed in both adapters", async () => {
  const r = rig();
  const { store } = r;
  store.setMember(owner, FACTORY, "kabir", "user");
  const claudeId = legacyKey(r, "user:kabir", "claude", "c");
  const codexId = legacyKey(r, "user:kabir", "codex", "o");
  const claudeAcct: Account = { provider: "claude", name: "team-" + claudeId.slice(3), tags: ["team"] };
  const codexAcct: Account = { provider: "codex", name: "team-" + codexId.slice(3), tags: ["team"] };
  const accounts = new Accounts(mkdtempSync(join(tmpdir(), "loxomi-acct-")));
  accounts.token = async () => "personal-oauth";

  expect(await store.secret(claudeAcct)).toBeUndefined();
  expect(await claudeCredential(claudeAcct, accounts, store)).toBeUndefined();
  expect(await codexLaunch(codexAcct, accounts, store)).toBeUndefined();
  expect(await codexLaunch(codexAcct, accounts)).toBeUndefined();
  expect((await claudeCredential({ provider: "claude", name: "aakash-max", tags: [] }, accounts, store))!.env)
    .toEqual({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" });
  const personal = (await codexLaunch({ provider: "codex", name: "work", tags: [] }, accounts, store))!;
  expect(personal).toMatchObject({ provider: "openai", home: accounts.home("work") });
  expect(personal.apiKey).toBeUndefined();
  // The adapters fail closed before launching anything (the binaries do not exist).
  const turn = (account: Account): Attempt => ({
    account, cwd: tmpdir(), prompt: "go", instructions: "", tools: [], signal: AbortSignal.timeout(5000),
    call: async () => "", text() {}, usage() {}, quota() {},
  });
  expect(await new Claude(accounts, "/nonexistent/claude", undefined, store).run(turn(claudeAcct))).toEqual({ outcome: "auth" });
  expect(await new Codex(accounts, "/nonexistent/codex", undefined, [], store).run(turn(codexAcct))).toEqual({ outcome: "auth" });
});

test("AutoEngine admits verified members and runs them only on their own subscription", async () => {
  const r = rig();
  const { store, login } = r;
  store.setMember(owner, FACTORY, "kabir", "user");
  store.setCapacity(owner, FACTORY, "team");
  legacyKey(r, "user:aakash", "claude", "team");
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const used: string[] = [];
  const adapter: Adapter = { async run(turn) { used.push(turn.account.name); turn.text("done"); return { outcome: "end", session: "x" }; } };
  const capacity = store.capacity();
  const engine = new AutoEngine({
    owner: owner.id, cwd: tmpdir(), pool: capacity.pool(personalPool(["aakash-max"])), route: { preferred: "codex" },
    adapters: { claude: adapter, codex: adapter }, members: capacity.members,
  });
  expect(engine.authorize(kabir)).toBe(true);
  expect(engine.authorize(outsider)).toBe(false);
  const ask = async (author: Principal) => {
    ledger.append(sessionId, { kind: "message.user", author, payload: "hi" });
    return engine.run({ sessionId, ledger, author, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
      instructions: [], tools: [], call: async () => "", steering: () => [] });
  };
  // No subscription of their own: fail closed, even though the owner has an account and a legacy key exists.
  await expect(ask(kabir)).rejects.toThrow("kabir has no connected subscription available");
  expect(used).toEqual([]);
  await connect(store, login, kabir, "kabir@example.test");
  await ask(kabir);
  expect(used).toEqual([store.subscriptionAccounts(kabir)[0]!.name]);
});

test("Codex device sign-in: only the initiator sees the code; complete, duplicate, cancel, expiry and revoke", async () => {
  let now = 1_800_000_000_000;
  const { store, login, dir } = rig({ now: () => now });
  store.setMember(owner, FACTORY, "kabir", "user");
  store.setMember(owner, FACTORY, "riya", "admin");
  login.next = {
    type: "chatgpt", email: "Kabir@Example.test", plan: "plus", models: ["gpt-x", "gpt-y"], defaultModel: "gpt-x", used: 18,
    resetsAt: now + 3_600_000,
    windows: [{ name: "primary", usedPercent: 18, windowMinutes: 300, resetsAt: now + 3_600_000 },
      { name: "secondary", usedPercent: 4, windowMinutes: 10080, resetsAt: null }],
  };
  const started = await store.startLogin(kabir, FACTORY, { provider: "codex", label: "kabir-plus" });
  expect(started).toMatchObject({ status: "pending", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH" });
  expect(() => store.loginStatus(riya, FACTORY, started.id)).toThrow("Sign-in not found");
  expect(() => store.loginStatus(owner, FACTORY, started.id)).toThrow("Sign-in not found");
  await expect(store.startLogin(kabir, FACTORY, { provider: "codex", label: "again" })).rejects.toThrow("current sign-in");
  login.finish!(true);
  await Bun.sleep(10);
  const done = store.loginStatus(kabir, FACTORY, started.id);
  expect(done.status).toBe("completed");
  expect(done.userCode).toBeUndefined();

  const team = store.team(riya, FACTORY);
  const text = JSON.stringify(team);
  expect(text.toLowerCase()).not.toContain("kabir@example.test");
  expect(text).not.toContain(dir);
  expect(team.subscriptions[0]).toMatchObject({ member: "user:kabir", status: "active", plan: "plus", mine: false, canManage: true, models: ["gpt-x", "gpt-y"] });
  expect(team.subscriptions[0]!.windows![1]).toEqual({ name: "secondary", usedPercent: 4, windowMinutes: 10080, resetsAt: null });
  expect(team.models.find((m) => m.id === "gpt-x")).toMatchObject({ provider: "codex", default: true, available: true });
  expect(team.models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({ provider: "claude", available: true });

  // The same ChatGPT account cannot be connected twice, even by another member.
  login.next = { ...login.next, email: "kabir@example.test" };
  const dup = await store.startLogin(riya, FACTORY, { provider: "codex", label: "riya-dup" });
  login.finish!(true);
  await Bun.sleep(10);
  expect(store.loginStatus(riya, FACTORY, dup.id).status).toBe("duplicate");

  const cancelled = await store.startLogin(riya, FACTORY, { provider: "codex", label: "riya-two" });
  expect(store.cancelLogin(riya, FACTORY, cancelled.id)).toMatchObject({ status: "cancelled" });
  expect(store.cancelLogin(riya, FACTORY, cancelled.id).verificationUrl).toBeUndefined();
  const expiring = await store.startLogin(riya, FACTORY, { provider: "codex", label: "riya-three" });
  now += 16 * 60_000;
  expect(store.loginStatus(riya, FACTORY, expiring.id).status).toBe("expired");
  expect(readdirSync(join(dir, "logins"))).toEqual([]);

  // A user cannot revoke someone else's subscription; the holder or Admin can.
  const subId = team.subscriptions[0]!.id;
  store.setMember(owner, FACTORY, "dev", "user");
  expect(() => store.removeSubscription({ kind: "user", id: "dev" }, FACTORY, subId)).toThrow("Only the subscriber");
  expect(existsSync(join(dir, "subscriptions", subId, "auth.json"))).toBe(true);
  expect(store.removeSubscription(riya, FACTORY, subId).status).toBe("revoked");
  expect(existsSync(join(dir, "subscriptions", subId))).toBe(false);
  expect(store.subscriptionAccounts(kabir)).toEqual([]);
  // After revocation the same account may be connected again.
  login.next = { ...login.next, email: "kabir@example.test" };
  const again = await store.startLogin(kabir, FACTORY, { provider: "codex", label: "kabir-plus-2" });
  login.finish!(true);
  await Bun.sleep(10);
  expect(store.loginStatus(kabir, FACTORY, again.id).status).toBe("completed");
});

test("member jobs require team capacity and carry the verified member as author", () => {
  const seen: [string, Principal, string][] = [];
  const { store } = rig({ jobs: (agent, author, text) => { seen.push([agent, author, text]); return Response.json({ accepted: true }, { status: 202 }); } });
  store.setMember(owner, FACTORY, "kabir", "user");
  expect(() => store.submitJob(kabir, FACTORY, { agent: "backend-lead", text: "fix it" })).toThrow("team capacity");
  store.setCapacity(owner, FACTORY, "team");
  expect(store.submitJob(kabir, FACTORY, { agent: "backend-lead", text: "fix it", author: "user:aakash" }).status).toBe(202);
  expect(seen).toEqual([["backend-lead", kabir, "fix it"]]);
  expect(() => store.submitJob(outsider, FACTORY, { agent: "backend-lead", text: "x" })).toThrow("Factory not found");
});

test("members see targetable agents; a device login pointing anywhere but the provider is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loxomi-team-"));
  const login = new FakeLogin();
  login.start = async () => ({ verificationUrl: "https://evil.example/codex/device", userCode: "ABCD-EFGH", done: new Promise<boolean>(() => {}) });
  const store = new TeamStore(dir, FACTORY, owner, {
    keys: fakeKeys(), codex: login,
    jobs: () => Response.json({ accepted: true }, { status: 202 }),
    agents: () => [{ name: "orchestrator", description: "Coordinates" }],
  });
  cleanup.push(() => store.close());
  store.setMember(owner, FACTORY, "kabir", "user");
  expect(store.team(kabir, FACTORY).agents).toEqual([{ name: "orchestrator", description: "Coordinates" }]);
  await expect(store.startLogin(kabir, FACTORY, { provider: "codex", label: "k" })).rejects.toThrow("Could not start ChatGPT sign-in");
  expect(readdirSync(join(dir, "logins"))).toEqual([]);
});

test("Codex client reads the device code and account metadata from the official CLI surfaces", async () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-fake-codex-"));
  const bin = join(root, "codex");
  // The fake CLI runs on this test's own Bun by absolute path, so it starts even
  // when the child PATH has no bun (some sandboxes). The client's environment is unchanged.
  writeFileSync(bin, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--device-auth") {
  console.log("\\u001b[1mFollow these steps\\u001b[0m");
  console.log("1. Open https://auth.openai.com/codex/device");
  console.log("2. Enter this one-time code \\u001b[94mWXYZ-12345\\u001b[0m");
  await Bun.sleep(30);
  process.exit(0);
}
const send = (x) => console.log(JSON.stringify(x));
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: {} });
  if (m.method === "account/read") send({ id: m.id, result: { account: { type: "chatgpt", email: "a@b.test", planType: "pro" } } });
  if (m.method === "account/rateLimits/read") send({ id: m.id, result: { rateLimits: { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1800000000 } } } });
  if (m.method === "model/list") send({ id: m.id, result: { data: [{ model: "m1", isDefault: false }, { model: "m2", isDefault: true }] } });
}`, { mode: 0o700 });
  const client = codexClient(bin, (codex) => [codex]);
  const home = mkdtempSync(join(tmpdir(), "loxomi-codex-home-"));
  const started = await client.start(home, new AbortController().signal);
  expect(started.verificationUrl).toBe("https://auth.openai.com/codex/device");
  expect(started.userCode).toBe("WXYZ-12345");
  expect(await started.done).toBe(true);
  expect(await client.probe(home)).toEqual({
    type: "chatgpt", email: "a@b.test", plan: "pro", used: 42, resetsAt: 1_800_000_000_000,
    windows: [{ name: "primary", usedPercent: 42, windowMinutes: 300, resetsAt: 1_800_000_000_000 }],
    models: ["m1", "m2"], defaultModel: "m2",
  });
});

test("accounts view: owner sees host accounts and env names; members see holders read-only; nothing secret leaves", async () => {
  const host = new FakeHost();
  host.accounts = [
    { key: "claude:aakash-max", provider: "claude", label: "aakash-max", source: "setup-token", state: "connected",
      windows: [{ name: "observed", usedPercent: 0, windowMinutes: null, resetsAt: 1_900_000_000_000 }], checkedAt: "2026-12-13T10:00:00.000Z" },
    { key: "claude:aakash-old", provider: "claude", label: "aakash-old", source: "setup-token", state: "unavailable", reason: "missing_secret", windows: null, checkedAt: null },
    { key: "claude:aakash-copy", provider: "claude", label: "aakash-copy", source: "setup-token", state: "connected", reason: "duplicate", windows: null, checkedAt: null },
    { key: "codex:local", provider: "codex", label: "local", source: "codex-login", state: "connected", reason: "not_checked", windows: null, checkedAt: null },
  ];
  host.vars = [{ provider: "claude", variable: "CLAUDE_CODE_OAUTH_TOKEN" }];
  const { store: team, login, dir } = rig({ host });
  team.setMember(owner, FACTORY, "kabir", "user");
  team.setMember(owner, FACTORY, "riya", "admin");
  const sub = await connect(team, login, kabir, "kabir@example.test");
  await team.syncHost();

  const mine = team.team(owner, FACTORY);
  const byLabel = Object.fromEntries(mine.accounts.map((a) => [a.label, a]));
  // A setup token has no usage read, so Refresh could add nothing (#1147).
  expect(byLabel["aakash-max"]).toMatchObject({ holder: "user:aakash", mine: true, source: "setup-token", state: "connected", pool: { eligible: true }, canRefresh: false, canDisconnect: false });
  expect(byLabel["local"]).toMatchObject({ canRefresh: true });
  // A real zero is a number; unknown is null.
  expect(byLabel["aakash-max"]!.windows![0]!.usedPercent).toBe(0);
  expect(byLabel["aakash-old"]).toMatchObject({ state: "unavailable", reason: "missing_secret", pool: { eligible: false, reason: "unavailable" } });
  expect(byLabel["aakash-copy"]).toMatchObject({ reason: "duplicate", pool: { eligible: false, reason: "duplicate" } });
  expect(byLabel["local"]).toMatchObject({ reason: "not_checked", windows: null });
  expect(byLabel["CLAUDE_CODE_OAUTH_TOKEN"]).toMatchObject({ source: "env", state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false } });
  // Member accounts are holder-only and eligible only on team capacity.
  expect(mine.accounts.find((a) => a.id === sub)).toMatchObject({ holder: "user:kabir", mine: false, source: "device-login", pool: { eligible: false, reason: "capacity_not_team" } });
  team.setCapacity(owner, FACTORY, "team");
  expect(team.team(owner, FACTORY).accounts.find((a) => a.id === sub)!.pool).toEqual({ eligible: true });
  expect(mine.canAdd).toMatchObject({ claude: { method: "cli" }, codex: { method: "device" } });

  // Members see who holds what, but never env names, and cannot refresh or disconnect the owner's accounts.
  const theirs = team.team(kabir, FACTORY);
  expect(theirs.accounts.some((a) => a.source === "env")).toBe(false);
  expect(theirs.accounts.filter((a) => a.holder === "user:aakash").every((a) => !a.mine && !a.canRefresh && !a.canDisconnect)).toBe(true);
  expect(theirs.accounts.find((a) => a.id === sub)).toMatchObject({ mine: true, canRefresh: true, canDisconnect: true });
  expect(theirs.canAdd).toEqual({ codex: { method: "device" } });
  const ownerAcc = byLabel["aakash-max"]!.id;
  expect(ownerAcc).toMatch(/^acc_[0-9a-f]{16}$/);
  // A setup token has no usage read for anyone (409); the owner's Codex is holder-only (403).
  await expect(team.refreshAccount(kabir, FACTORY, ownerAcc)).rejects.toMatchObject({ status: 409, code: "refresh_unsupported" });
  await expect(team.refreshAccount(kabir, FACTORY, byLabel["local"]!.id)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  // Task 343: the owner's alone, whatever a member's role. This fake host can't delete, so the owner is told who manages it.
  for (const who of [kabir, riya]) await expect(team.deleteAccount(who, FACTORY, ownerAcc, true)).rejects.toThrow("Account not found");
  await expect(team.deleteAccount(owner, FACTORY, ownerAcc, true)).rejects.toMatchObject({ status: 409, code: "managed_on_host" });
  await expect(team.deleteAccount(owner, FACTORY, "env_claude_3", true)).rejects.toMatchObject({ status: 409, code: "managed_on_host" });
  await expect(team.deleteAccount(riya, FACTORY, "acc_nope", true)).rejects.toThrow("Account not found");
  expect(() => team.disconnectAccount(outsider, FACTORY, sub)).toThrow("Factory not found");
  // The owner's Refresh on a setup token is refused before the host is asked (#1294).
  await expect(team.refreshAccount(owner, FACTORY, ownerAcc)).rejects.toMatchObject({ status: 409, code: "refresh_unsupported" });
  expect(host.refreshed).toEqual([]);
  // Owner refresh of the Codex login reaches the host source by its internal key only.
  expect((await team.refreshAccount(owner, FACTORY, byLabel["local"]!.id)).id).toBe(byLabel["local"]!.id);
  expect(host.refreshed).toEqual(["codex:local"]);
  await expect(team.refreshAccount(owner, FACTORY, "acc_0000000000000000")).rejects.toThrow("Account not found");
  // The holder (or an Admin) disconnects a member subscription.
  expect(team.disconnectAccount(kabir, FACTORY, sub)).toMatchObject({ id: sub, state: "unavailable", reason: "disconnected" });
  expect(team.subscriptionAccounts(kabir)).toEqual([]);

  // Host keys never leave; nothing in any view looks like a host path.
  for (const text of [JSON.stringify(mine), JSON.stringify(theirs)]) {
    expect(text).not.toContain("claude:aakash");
    expect(text).not.toContain("codex:local");
    expect(text).not.toContain(dir);
  }
});

test("GET team: outsiders are refused before any host read; the host snapshot is reused within a minute", async () => {
  let now = 1_800_000_000_000;
  const host = new FakeHost();
  const dir = mkdtempSync(join(tmpdir(), "loxomi-team-"));
  const store = new TeamStore(dir, FACTORY, owner, { keys: fakeKeys(), host, now: () => now });
  cleanup.push(() => store.close());
  const { call, server } = serve(store);
  expect((await call(null, "GET", "/factories/" + FACTORY + "/team")).status).toBe(401);
  expect(host.lists).toBe(0);
  expect((await call(server.ownerToken, "GET", "/factories/" + FACTORY + "/team")).status).toBe(200);
  expect((await call(server.ownerToken, "GET", "/factories/" + FACTORY + "/team")).status).toBe(200);
  expect(host.lists).toBe(1);
  now += 61_000;
  await call(server.ownerToken, "GET", "/factories/" + FACTORY + "/team");
  expect(host.lists).toBe(2);
  // The routes exist and keep their permission checks.
  const id = (await call(server.ownerToken, "GET", "/factories/" + FACTORY + "/team")).json.accounts[0].id;
  // The only host row is a setup token: refused as unsupported, and the host is never asked.
  const refused = await call(server.ownerToken, "POST", "/factories/" + FACTORY + "/accounts/" + id + "/refresh");
  expect(refused.status).toBe(409);
  expect(refused.json.code).toBe("refresh_unsupported");
  expect(host.refreshed).toEqual([]);
  expect((await call(server.ownerToken, "DELETE", "/factories/" + FACTORY + "/accounts/" + id)).json.code).toBe("managed_on_host");
});

test("host accounts: setup-token presence, observed usage with age, expired windows dropped, legacy zero unknown, duplicates, Codex probes", async () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-host-"));
  const accounts = new Accounts(root);
  let now = 1_800_000_000_000;
  const tokens: Record<string, string> = { max: SETUP_TOKEN, copy: SETUP_TOKEN, pro: ANT + "oat01-" + "P".repeat(40) };
  accounts.token = async (name: string) => { const t = tokens[name]; if (!t) throw new Error("missing"); return t; };
  const list: Account[] = [
    { provider: "claude", name: "max", tags: [] }, { provider: "claude", name: "copy", tags: [] },
    { provider: "claude", name: "pro", tags: [] }, { provider: "claude", name: "gone", tags: [] },
    { provider: "claude", name: "legacy", tags: [] },
    { provider: "codex", name: "work", tags: [] }, { provider: "codex", name: "work2", tags: [] }, { provider: "codex", name: "out", tags: [] },
    { provider: "claude", name: "team-x", tags: ["team"] }, { provider: "codex", name: "sub-y", tags: ["subscription"] },
  ];
  const login = new FakeLogin();
  login.probes.set(accounts.home("work"), { type: "chatgpt", email: "Me@Example.test", windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: now + 1000 }] });
  login.probes.set(accounts.home("work2"), { type: "chatgpt", email: "me@example.test" });
  login.probes.set(accounts.home("out"), {});
  const src = new HostAccountsSource(accounts, { accounts: async () => list }, login, {
    now: () => now, hasSecret: async (n) => n !== "gone", cwd: root,
    env: { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN, OPENAI_API_KEY: "", PATH: "/usr/bin" },
  });
  const quota = (name: string, data: object) => {
    mkdirSync(join(root, "quotas"), { recursive: true });
    writeFileSync(join(root, "quotas", name + ".json"), JSON.stringify(data));
  };
  quota("max", { used: 0, resetsAt: now + 3_600_000, exact: true, observedAt: now - 120_000 });
  quota("pro", { used: 40, resetsAt: now - 1, exact: true, observedAt: now - 120_000 });
  quota("legacy", { used: 0, resetsAt: now + 3_600_000 });

  expect(src.env()).toEqual([{ provider: "claude", variable: "CLAUDE_CODE_OAUTH_TOKEN", where: "environment" }]);
  let view = Object.fromEntries((await src.list()).map((a) => [a.label, a]));
  expect(Object.keys(view)).toEqual(["max", "copy", "pro", "gone", "legacy", "work", "work2", "out"]);
  expect(view.max).toMatchObject({ source: "setup-token", state: "connected", checkedAt: new Date(now - 120_000).toISOString(),
    windows: [{ name: "observed", usedPercent: 0, windowMinutes: null, resetsAt: now + 3_600_000 }] });
  expect(view.pro!.windows).toBeNull(); // the window already reset
  expect(view.legacy!.windows![0]!.usedPercent).toBeNull(); // pre-"exact" record: unknown, not zero
  expect(view.gone).toMatchObject({ state: "unavailable", reason: "missing_secret" });
  expect(view.work).toMatchObject({ state: "connected", reason: "not_checked", windows: null, checkedAt: null });

  for (const key of ["claude:max", "codex:work", "codex:work2", "codex:out"]) await src.refresh(key);
  await expect(src.refresh("codex:nobody")).rejects.toThrow();
  view = Object.fromEntries((await src.list()).map((a) => [a.label, a]));
  expect(view.max!.reason).toBeUndefined();
  expect(view.copy!.reason).toBe("duplicate");
  expect(view.pro!.reason).toBeUndefined();
  expect(view.work).toMatchObject({ state: "connected", checkedAt: new Date(now).toISOString(),
    windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: now + 1000 }] });
  expect(view.work!.reason).toBeUndefined();
  // Read, nothing reported: an empty list, not "never checked".
  expect(view.work2).toMatchObject({ reason: "duplicate", windows: [], usage: "not_reported", lastCheck: { ok: true } });
  expect(view.out).toMatchObject({ state: "unavailable", reason: "signed_out" });
  login.probe = async () => { throw new Error("boom"); };
  await src.refresh("codex:work");
  // A failed check keeps the account's state and its last good usage (#1147).
  expect((await src.list()).find((a) => a.label === "work")).toMatchObject({ state: "connected", checkedAt: new Date(now).toISOString(),
    windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: now + 1000 }], lastCheck: { ok: false, code: "probe_failed" } });
  const text = JSON.stringify(await src.list());
  for (const secret of [SETUP_TOKEN, tokens.pro!]) expect(text).not.toContain(secret.slice(-8));
  expect(text.toLowerCase()).not.toContain("me@example.test");
});

test("discovery tells a dotenv-only entry, a loaded dotenv entry, an exported variable and Claude Code's own sign-in apart, by name only", async () => {
  const cwd = "/srv/project";
  const FILE_VALUE = ANT + "api03-" + "F".repeat(40);
  const LOADED_VALUE = ANT + "oat01-" + "L".repeat(40);
  // In memory: the host reads <cwd>/.env and the other files Bun loads; only .env exists here.
  const files: Record<string, string> = { [cwd + "/.env"]: [
    "# provider names only are looked at", `ANTHROPIC_API_KEY="${FILE_VALUE}"`, `export CLAUDE_CODE_OAUTH_TOKEN=${LOADED_VALUE}`,
    "OPENAI_API_KEY=from-file", "UNRELATED=x", "CODEX_API_KEY=",
  ].join("\n") };
  const read = (path: string) => { const text = files[path]; if (text === undefined) throw new Error("ENOENT"); return text; };
  const accounts = new Accounts(mkdtempSync(join(tmpdir(), "loxomi-dotenv-acc-")));
  let signedIn = true;
  const src = new HostAccountsSource(accounts, { accounts: async () => [] }, undefined, {
    cwd, nodeEnv: "test", read, claudeLogin: async () => signedIn,
    // Bun loaded the token from .env; the shell exported a different OpenAI key and an Anthropic auth token.
    env: { CLAUDE_CODE_OAUTH_TOKEN: LOADED_VALUE, OPENAI_API_KEY: "exported-differs", ANTHROPIC_AUTH_TOKEN: "exported" },
  });
  const vars = src.env();
  expect(vars).toEqual([
    { provider: "claude", variable: "ANTHROPIC_API_KEY", where: "file", file: ".env", loaded: false },
    { provider: "claude", variable: "ANTHROPIC_AUTH_TOKEN", where: "environment" },
    { provider: "claude", variable: "CLAUDE_CODE_OAUTH_TOKEN", where: "file", file: ".env", loaded: true },
    { provider: "codex", variable: "OPENAI_API_KEY", where: "environment" },
  ]);
  // No value, or anything derived from one, is reported.
  expect(JSON.stringify(vars)).not.toContain(FILE_VALUE);
  expect(JSON.stringify(vars)).not.toContain(LOADED_VALUE);
  expect(await src.logins()).toEqual([{ provider: "claude", source: "claude-code-login", state: "signed_in" }]);
  signedIn = false;
  expect(await src.logins()).toEqual([{ provider: "claude", source: "claude-code-login", state: "not_detected" }]);

  // Settings: the owner sees each with a supported next step; none is eligible; members see none.
  signedIn = true;
  const { store } = rig({ host: src });
  store.setMember(owner, FACTORY, "kabir", "user");
  await store.syncHost(0);
  const rows = store.team(owner, FACTORY).accounts;
  expect(rows.map((a) => [a.source, a.label, a.env ?? null])).toEqual([
    ["claude-code-login", "Claude Code sign-in on this host", null],
    ["env", "ANTHROPIC_API_KEY", { where: "file", file: ".env", loaded: false }],
    ["env", "ANTHROPIC_AUTH_TOKEN", { where: "environment" }],
    ["env", "CLAUDE_CODE_OAUTH_TOKEN", { where: "file", file: ".env", loaded: true }],
    ["env", "OPENAI_API_KEY", { where: "environment" }],
  ]);
  for (const a of rows) expect(a).toMatchObject({ state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false }, canDisconnect: false });
  expect(rows.find((a) => a.label === "CLAUDE_CODE_OAUTH_TOKEN")!.hint).toContain("lm accounts enroll <name>");
  expect(rows.find((a) => a.source === "claude-code-login")!.hint).toContain("claude setup-token");
  expect(rows.find((a) => a.label === "OPENAI_API_KEY")!.hint).toContain("subscriptions only");
  expect(JSON.stringify(store.team(owner, FACTORY))).not.toContain(LOADED_VALUE);
  expect(store.team(kabir, FACTORY).accounts.filter((a) => a.source === "env" || a.source === "claude-code-login")).toEqual([]);
});
