// Task 38 in Settings: the one "Sign in with Claude" runs LM's own login flow
// through the usage sign-in routes task 33 opened to the relayed owner. Rows of
// LM-held sign-ins are agent accounts for the owner only, without the email on a relayed read; remove stays local.
// Everything runs against FakeClaudeOAuth. No real credential or endpoint is used.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@secondaxis/core";
import { ClaudeLogins } from "../src/claudeSignin/login";
import { ClaudeSignins } from "../src/claudeSignin/store";
import { TeamStore, teamSettingsApi, type AccountView } from "../src/teamCredentials";
import { FakeClaudeOAuth, memoryKeys } from "./fakeClaudeOAuth";

const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const stranger: Principal = { kind: "user", id: "nobody" };
const FACTORY = "software-factory";
const remote = { "x-loxomi-remote": "1" };

let fake: FakeClaudeOAuth;
beforeAll(() => { fake = new FakeClaudeOAuth({ lifetimeMs: 60_000 }); });
afterAll(() => fake.stop());
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

function teamKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets;
}

function world() {
  const root = mkdtempSync(join(tmpdir(), "lm-signin-settings-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  // skew moves this host's clock past a token's freshness, so the next use refreshes it.
  const clock = { skew: 0 };
  const signins = new ClaudeSignins(join(root, "claude-signins"), { keys: memoryKeys(), oauth: fake.client(), now: () => Date.now() + clock.skew });
  const logins = new ClaudeLogins(signins);
  const store = new TeamStore(join(root, "team"), FACTORY, owner, { keys: teamKeys(), claudeSignins: { store: signins, logins } });
  cleanup.push(() => store.close());
  store.setMember(owner, FACTORY, "kabir", "user");
  const api = teamSettingsApi(store);
  const call = async (who: Principal, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const res = await api(new Request("http://host/factories/" + FACTORY + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }),
      who, "/factories/" + FACTORY + path.split("?")[0]);
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const held = async (who: Principal = owner, headers: Record<string, string> = {}) =>
    ((await call(who, "GET", "/team", undefined, headers)).json.accounts as AccountView[]).filter((a) => a.source === "claude-signin");
  /** Start, approve in the fake "browser", paste the code. */
  const signIn = async (label: string, email: string, o: { replace?: string; headers?: Record<string, string> } = {}) => {
    const started = await call(owner, "POST", "/usage-signins", { label, ...(o.replace ? { replace: o.replace } : {}) }, o.headers);
    expect(started.status).toBe(202);
    const s = started.json.signin;
    const done = await call(owner, "POST", "/usage-signins/" + s.id + "/code", { code: fake.approve(s.url, email).pasted }, o.headers);
    expect(done.status).toBe(200);
    expect(done.json.signin.state).toBe("signed_in");
    return done.json.signin.account as string;
  };
  /** The login is revoked at the token endpoint; the next refresh learns it. */
  const revoke = async (id: string, email: string) => {
    fake.revoke(fake.familyOf(email)!.id);
    clock.skew += 120_000;
    await signins.refresh(id).catch(() => {});
  };
  return { root, signins, logins, store, call, held, signIn, revoke };
}

test("Settings offers one Sign in with Claude, and it runs LM's own flow; the row is the local owner's agent account", async () => {
  const w = world();
  // Offered without the Agent SDK or a Claude Code binary, to the owner only.
  expect((await w.call(owner, "GET", "/team")).json.canAdd.usageSignin).toEqual({ method: "signin" });
  expect((await w.call(kabir, "GET", "/team")).json.canAdd.usageSignin).toBeUndefined();

  const started = await w.call(owner, "POST", "/usage-signins", { label: "Work" });
  expect(started.status).toBe(202);
  const s = started.json.signin;
  expect(s).toMatchObject({ label: "Work", state: "waiting" });
  expect(s.id).toMatch(/^cl_[0-9a-f]{16}$/);
  // A local request also gets the loopback page; the code page works from any browser.
  expect(new URL(s.url).searchParams.get("redirect_uri")).toBe(fake.client().codeRedirectUri);
  expect(new URL(s.localUrl).searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/callback$/);
  // Progress through the routes; a relayed read never gets the loopback page.
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id)).json.signin.localUrl).toBeDefined();
  expect((await w.call(owner, "GET", "/usage-signins/" + s.id, undefined, remote)).json.signin.localUrl).toBeUndefined();
  const done = await w.call(owner, "POST", "/usage-signins/" + s.id + "/code", { code: fake.approve(s.url, "work@example.com").pasted });
  expect(done.json.signin).toEqual({ id: s.id, label: "Work", state: "signed_in", account: expect.stringMatching(/^signin-[0-9a-f]{16}$/) });
  const id = done.json.signin.account;

  // The only new row is LM's own sign-in, agent capacity for the owner.
  const rows = await w.held();
  expect(rows).toEqual([expect.objectContaining({
    id, provider: "claude", label: "Work", source: "claude-signin", state: "connected", pool: { eligible: true },
    account: { email: "work@example.com", plan: null }, canDisconnect: false, canRefresh: false,
  })]);
  expect((await w.call(owner, "GET", "/team")).json.accounts).toHaveLength(1);
  // Never to a member. A relayed read lists it for the owner (task 370), but the email stays on this Mac.
  expect(await w.held(kabir)).toEqual([]);
  expect(await w.held(kabir, remote)).toEqual([]);
  expect(await w.held(owner, remote)).toEqual([expect.objectContaining({ id, label: "Work", state: "connected", account: null })]);
  expect(JSON.stringify((await w.call(owner, "GET", "/team")).json)).not.toMatch(/fake-(at|rt)-/);
});

test("the relayed owner can sign in through the code page; members can't; remove is local only", async () => {
  const w = world();
  const started = await w.call(owner, "POST", "/usage-signins", { label: "Phone" }, remote);
  expect(started.status).toBe(202);
  expect(started.json.signin.localUrl).toBeUndefined();
  expect((await w.call(kabir, "POST", "/usage-signins", { label: "Mine" })).status).toBe(403);
  expect((await w.call(kabir, "GET", "/usage-signins/" + started.json.signin.id)).status).toBe(403);
  const done = await w.call(owner, "POST", "/usage-signins/" + started.json.signin.id + "/code",
    { code: fake.approve(started.json.signin.url, "phone@example.com").pasted }, remote);
  expect(done.json.signin.state).toBe("signed_in");
  const id = done.json.signin.account;

  expect(await w.call(owner, "DELETE", "/usage-signins/" + id, undefined, remote)).toMatchObject({ status: 403, json: { code: "local_only" } });
  expect(w.signins.list().map((v) => v.id)).toEqual([id]);
  expect(await w.call(owner, "DELETE", "/usage-signins/" + id)).toEqual({ status: 200, json: { id, removed: true } });
  expect(w.signins.list()).toEqual([]);
  expect(await w.held()).toEqual([]);
});

test("every sign-in request asks who it is first: a member 403, an outsider 404, a relayed remove 403 local_only; an id this host doesn't know is 404", async () => {
  const w = world();
  const id = await w.signIn("Work", "work@example.com");
  const waiting = (await w.call(owner, "POST", "/usage-signins", { label: "Waiting" })).json.signin.id;
  const requests = (login: string, account: string) => [
    ["POST", "/usage-signins", { label: "Mine" }], ["GET", "/usage-signins/" + login, undefined], ["POST", "/usage-signins/" + login + "/code", { code: "abc#def" }],
    ["POST", "/usage-signins/" + login + "/cancel", {}], ["DELETE", "/usage-signins/" + account, undefined],
  ] as const;
  for (const [method, path, body] of requests(waiting, id)) {
    const seen = { method, path };
    expect({ ...seen, ...(await w.call(kabir, method, path, body)) }).toMatchObject({ ...seen, status: 403, json: { code: "forbidden" } });
    expect({ ...seen, ...(await w.call(kabir, method, path, body, remote)) })
      .toMatchObject({ ...seen, status: 403, json: { code: method === "DELETE" ? "local_only" : "forbidden" } });
    expect({ ...seen, status: (await w.call(stranger, method, path, body)).status }).toEqual({ ...seen, status: 404 });
  }
  expect((await w.call(kabir, "POST", "/accounts/" + id + "/refresh")).status).toBe(404);
  // None of it touched the owner's sign-in or the login that waits.
  expect(w.signins.list().map((v) => v.id)).toEqual([id]);
  expect((await w.call(owner, "GET", "/usage-signins/" + waiting)).json.signin.state).toBe("waiting");
  // us_…: a usage sign-in's id from before task 38.
  for (const old of ["us_00000000000000a1", "cl_0000000000000000"]) for (const [method, path, body] of requests(old, old).slice(1))
    expect({ path, ...(await w.call(owner, method, path, body)) }).toMatchObject({ path, status: 404, json: { code: "not_found" } });
  for (const headers of [{}, remote])
    expect(await w.call(owner, "POST", "/accounts/us_00000000000000a1/refresh", undefined, headers)).toMatchObject({ status: 404, json: { code: "not_found" } });
});

test("a host without Claude sign-ins offers none and answers the owner 404", async () => {
  const root = mkdtempSync(join(tmpdir(), "lm-signin-none-"));
  const store = new TeamStore(root, FACTORY, owner, { keys: teamKeys() });
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const api = teamSettingsApi(store), path = "/factories/" + FACTORY;
  const call = (method: string, at: string, body?: object) =>
    api(new Request("http://host" + path + at, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), owner, path + at);
  expect(((await (await call("GET", "/team")).json()) as Record<string, any>).canAdd.usageSignin).toBeUndefined();
  expect((await call("POST", "/usage-signins", { label: "Work" })).status).toBe(404);
  expect((await call("DELETE", "/usage-signins/signin-0000000000000000")).status).toBe(404);
});

test("a revoked login shows Sign in again; signing in again through Settings keeps the account's id", async () => {
  const w = world();
  const id = await w.signIn("Work", "work@example.com");
  await w.revoke(id, "work@example.com");
  expect(await w.held()).toEqual([expect.objectContaining({
    id, state: "unavailable", reason: "sign_in_again", pool: { eligible: false, reason: "sign_in_again" },
  })]);
  // A second "Work" without replace is refused; replace signs the same account in again.
  expect((await w.call(owner, "POST", "/usage-signins", { label: "Work" })).status).toBe(409);
  expect(await w.signIn("Work", "work@example.com", { replace: id })).toBe(id);
  expect(await w.held()).toEqual([expect.objectContaining({ id, state: "connected", pool: { eligible: true } })]);
  // Another account can't take this sign-in's place.
  await w.revoke(id, "work@example.com");
  const again = await w.call(owner, "POST", "/usage-signins", { label: "Work", replace: id });
  const other = await w.call(owner, "POST", "/usage-signins/" + again.json.signin.id + "/code",
    { code: fake.approve(again.json.signin.url, "someone-else@example.com").pasted });
  expect(other.json.signin).toMatchObject({ state: "failed", error: "conflict" });
  expect(w.signins.list()[0]).toMatchObject({ id, email: "work@example.com", state: "resignin" });
  // An unknown replace target is 404, not a new sign-in.
  expect((await w.call(owner, "POST", "/usage-signins", { label: "X", replace: "signin-0000000000000000" })).status).toBe(404);
});

test("a wrong pasted code fails that login with invalid_code and leaves nothing behind", async () => {
  const w = world();
  const started = await w.call(owner, "POST", "/usage-signins", { label: "Work" });
  const bad = await w.call(owner, "POST", "/usage-signins/" + started.json.signin.id + "/code", { code: "abc#not-this-state" });
  expect(bad.json.signin).toMatchObject({ state: "failed", error: "invalid_code" });
  expect(w.signins.list()).toEqual([]);
  // Cancel through the route.
  const next = await w.call(owner, "POST", "/usage-signins", { label: "Work" });
  expect((await w.call(owner, "POST", "/usage-signins/" + next.json.signin.id + "/cancel", {})).json.signin.state).toBe("cancelled");
});
