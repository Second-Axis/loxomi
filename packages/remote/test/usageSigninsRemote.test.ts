// Sign in with Claude over the remote paths (#2137, #1828 r44, task 38), end to end: the
// connector's ownerDispatch (ownerBridge.ts) → the console's REAL bridge()
// (apps/factory-ui/lib, this checkout) → a real loopback fixture host serving
// teamSettingsApi with LM's own sign-in. The host is the layer that refuses:
// x-loxomi-remote, forwarded by the bridge, only ever narrows.
//
// The bridge's forward of x-loxomi-remote to the host and its forwarding of
// team {open, passive} are accounts-ui's (#2442: d3c5f35, 1bc0184). Until they
// land here, the test copies this checkout's lib and applies exactly those
// lines to the copy (STUBS below); once the checkout has them, nothing is
// applied and the checkout's own bridge is what runs. Disposable fakes only: a
// fake OAuth server, local tokens, a loopback host. No real sign-in or provider call.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Principal } from "../../core/src/index";
import { ClaudeLogins } from "../../cli/src/claudeSignin/login";
import { ClaudeSignins } from "../../cli/src/claudeSignin/store";
import { TeamStore, teamSettingsApi } from "../../cli/src/teamCredentials";
import { FakeClaudeOAuth, memoryKeys } from "../../cli/test/fakeClaudeOAuth";
import { ownerDispatch, uiLib, type Connect } from "../src/ownerBridge";
import { settingsDispatch, settingsRoute } from "../src/settings";
import { scratch } from "./tmp";

const W1 = "a".repeat(64);
const FACTORY = "software-factory";
const OWNER_BEARER = "owner-bearer-usage-signins-0123456789";
const MEMBER_BEARER = "member-bearer-usage-signins-0123456789";
const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const EMAIL = "a@example.test";
const CODE_PAGE = "https://claude.com/cai/oauth/authorize?";
const SIGNIN_OPS = ["usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel", "usage-signin-remove"];

// ---- the checkout's bridge, with accounts-ui's pending lines applied only where missing ----------------------
/** What was applied to the copy. Empty once #2442 has landed in this checkout. */
const STUBS: string[] = [];
function bridgeLib(o: { mark?: boolean } = {}) {
  const lib = scratch("usage-signin-lib-");
  cpSync(uiLib(), lib, { recursive: true });
  const file = join(lib, "bridge.ts");
  let src = readFileSync(file, "utf8");
  const swap = (from: string, to: string, name: string) => {
    if (src.split(from).length !== 2) throw new Error("bridge.ts changed: no single anchor for " + name);
    src = src.replace(from, to);
    STUBS.push(name);
  };
  // 1bc0184: owner team reads forward open/passive (boolean true only) as ?open=1 / ?passive=1.
  if (src.includes('team: ["factory"],'))
    swap('team: ["factory"],', 'team: ["factory", "open", "passive"],', "team-open");
  if (src.includes("routes.team(factory))"))
    swap("routes.team(factory))", 'routes.team(factory) + (b.open === true ? "?open=1" : b.passive === true ? "?passive=1" : ""))', "team-open-route");
  // d3c5f35: a relayed request marks every host request made for it x-loxomi-remote: 1.
  if (o.mark !== false && !src.includes('headers.set("x-loxomi-remote", "1")'))
    swap("transport: Transport = fetch, store: Sessions = sessions()) {\n",
      "transport: Transport = fetch, store: Sessions = sessions()) {\n" +
      '  if (req.headers.has("x-loxomi-remote")) { const send = transport; transport = (url, init) => { const headers = new Headers(init.headers); headers.set("x-loxomi-remote", "1"); return send(url, { ...init, headers }); }; }\n',
      "remote-mark");
  writeFileSync(file, src);
  return lib;
}

// ---- a real host with one Claude sign-in ---------------------------------------------------------------------
let host: ReturnType<typeof Bun.serve>;
let base = "";
let fake: FakeClaudeOAuth;
let signins: ClaudeSignins;
let store: TeamStore;
/** The sign-in this host already has. */
let held = "";
/** Moves the host's clock. Its last usage read is then old enough for an open to read again. */
let skew = 0;
const lib = bridgeLib();
type Body = Record<string, any>;
/** Every request the host served: path, whether it was marked, and the JSON it answered. */
const served: { path: string; marked: string | null; status: number; body: Body }[] = [];

beforeAll(async () => {
  fake = new FakeClaudeOAuth({ lifetimeMs: 3_600_000 });
  // The bridge passes on Claude's own page only; the fake reads nothing but its parameters.
  const oauth = { ...fake.client(), authorizeUrl: CODE_PAGE.slice(0, -1) };
  signins = new ClaudeSignins(scratch("claude-signins-"), { keys: memoryKeys(), oauth, now: () => Date.now() + skew,
    usage: { userAgent: () => "claude-code/2.1.357", env: {} } });
  store = new TeamStore(scratch("usage-signin-team-"), FACTORY, owner, { keys: memoryKeys(), claudeSignins: { store: signins, logins: new ClaudeLogins(signins) } });
  store.setMember(owner, FACTORY, "kabir", "user");
  const api = teamSettingsApi(store);
  const bearers: Record<string, Principal> = { [OWNER_BEARER]: owner, [MEMBER_BEARER]: kabir };
  host = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (req) => {
      const who = bearers[(req.headers.get("authorization") ?? "").replace(/^Bearer /, "")];
      if (!who) return Response.json({ error: "unauthorized" }, { status: 401 });
      const url = new URL(req.url);
      const res = await api(req, who, url.pathname);
      const text = await res.text();
      served.push({ path: url.pathname + url.search, marked: req.headers.get("x-loxomi-remote"), status: res.status, body: JSON.parse(text) });
      return new Response(text, { status: res.status, headers: res.headers });
    },
  });
  base = "http://127.0.0.1:" + host.port;
  const local = await localOwner();
  const s = (await local({ op: "usage-signin-start", label: "Work" })).body;
  held = (await local({ op: "usage-signin-code", id: s.id, code: fake.approve(s.url, EMAIL).pasted })).body.account;
  expect(held).toMatch(/^signin-[0-9a-f]{16}$/);
  // A new sign-in reads its usage once by itself. Only reads after that one, once it is saved, count below.
  await usageReads(1);
  await until(() => signins.usage.view(held).checkedAt !== null, "a saved read");
});
afterAll(() => { host?.stop(true); store?.close(); fake?.stop(); });

const until = async (ok: () => boolean, what: string) => {
  for (const end = Date.now() + 4000; !ok(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("timed out: " + what);
};
/** Waits until the usage endpoint was asked this often. */
const usageReads = (n: number) => until(() => fake.stats.usage >= n, n + " usage reads");
const noSocket: Connect = () => { throw new Error("no event stream in this test"); };
const signal = () => AbortSignal.timeout(10_000);
const signinRows = (b: Body) => ((b.accounts ?? []) as { id: string; source?: string }[]).filter((a) => a.source === "claude-signin");
const servedSince = (n: number) => served.slice(n);
const PATH = "/factories/" + FACTORY;
const answer = async (r: Response) => { const text = await r.text(); return { status: r.status, text, body: JSON.parse(text) as Body }; };

/** The owner through the relay: the connector's dispatch. */
function remoteOwner() {
  const dispatch = ownerDispatch({ lib, lookup: async () => ({ base, token: OWNER_BEARER }), connect: noSocket });
  return async (body: Body) => answer(await dispatch({ factory: FACTORY, ...body }, W1, signal()));
}
/** The owner on this Mac's own page: the same bridge, no relay mark. */
async function localOwner() {
  const { bridge } = await import(join(lib, "bridge.ts")) as { bridge: (req: Request, connect: Connect, lookup?: () => Promise<{ base: string; token: string }>,
    list?: () => { id: string; name: string; path: string }[], transport?: typeof fetch, store?: undefined, keys?: unknown) => Promise<Response> };
  const { OwnerKeys, ownerCookie, KEY_HEADER } = await import(join(lib, "owner-keys.ts")) as typeof import("../../../apps/factory-ui/lib/owner-keys");
  const keys = new OwnerKeys(scratch("owner-keys-")), key = keys.issue(3410);
  return async (body: Body) => answer(await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ factory: FACTORY, ...body, project: W1 }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
      cookie: ownerCookie(3410) + "=" + key.cookie, [KEY_HEADER]: key.page },
  }), noSocket, async () => ({ base, token: OWNER_BEARER }), () => [{ id: W1, name: "local", path: "" }], fetch, undefined, keys));
}

describe("Sign in with Claude over the remote paths (bridge stubs: " + (STUBS.join(", ") || "none") + ")", () => {
  test("remote owner: team reads list the sign-in without its email and start no usage read; the offer is there; remove is refused before the host", async () => {
    skew += 180_000;
    const owner = remoteOwner(), from = served.length, reads = fake.stats.usage;
    for (const body of [{ op: "team" }, { op: "team", open: true }, { op: "team", passive: true }]) {
      const r = await owner(body);
      expect({ body, status: r.status }).toEqual({ body, status: 200 });
      expect(r.text).not.toContain(EMAIL);
      expect(r.body.canAdd.usageSignin).toBe(true);
    }
    // Its usage is read on this Mac alone: Refresh on the row is refused.
    expect((await owner({ op: "account-refresh", id: held })).status).toBe(409);
    await Bun.sleep(200);
    expect(fake.stats.usage).toBe(reads);
    // What the host itself answered: every request marked, the open really sent, the row without the account.
    const seen = servedSince(from);
    expect(seen.map((s) => [s.path, s.marked, s.status])).toEqual([
      [PATH + "/team", "1", 200], [PATH + "/team?open=1", "1", 200], [PATH + "/team?passive=1", "1", 200],
      [PATH + "/accounts/" + held + "/refresh", "1", 409],
    ]);
    for (const s of seen.slice(0, 3)) {
      expect(signinRows(s.body)).toEqual([expect.objectContaining({ id: held, label: "Work", account: null })]);
      expect(s.body.canAdd.usageSignin).toEqual({ method: "signin" }); // task 33: the owner may add one from anywhere
      expect(JSON.stringify(s.body)).not.toContain(EMAIL);
    }
    expect((await owner({ op: "usage-signin-remove", id: held, confirm: held })).status).toBe(403);
    expect(servedSince(from).length).toBe(4);
    expect(signins.list().map((v) => v.id)).toEqual([held]);
  });

  test("remote owner: the sign-in runs through the relay on Claude's code page only, from start to a new account", async () => {
    const owner = remoteOwner(), from = served.length;
    const { body: started } = await owner({ op: "usage-signin-start", label: "From phone" });
    expect(started).toEqual({ id: expect.stringMatching(/^cl_/), label: "From phone", state: "waiting", url: expect.stringContaining(CODE_PAGE) });
    expect((await owner({ op: "usage-signin-status", id: started.id })).body).toEqual(started);
    expect((await owner({ op: "usage-signin-cancel", id: started.id })).body).toEqual({ id: started.id, label: "From phone", state: "cancelled" });
    // Every one reached the host marked as relayed, and the host itself named no loopback page.
    expect(servedSince(from).map((s) => [s.path.replace(started.id, "ID"), s.marked, s.status, s.body.signin.localUrl])).toEqual([
      [PATH + "/usage-signins", "1", 202, undefined],
      [PATH + "/usage-signins/ID", "1", 200, undefined],
      [PATH + "/usage-signins/ID/cancel", "1", 200, undefined],
    ]);
    const { body: again } = await owner({ op: "usage-signin-start", label: "From phone" });
    const reads = fake.stats.usage;
    const done = await owner({ op: "usage-signin-code", id: again.id, code: fake.approve(again.url, "phone@example.test").pasted });
    expect(done.body).toEqual({ id: again.id, label: "From phone", state: "signed_in", account: expect.stringMatching(/^signin-/) });
    expect(signinRows((await owner({ op: "team" })).body).map((a) => a.id)).toEqual([held, done.body.account]);
    await usageReads(reads + 1);
    await signins.remove(done.body.account);
  });

  test("remote member (settingsDispatch, the member's bearer): no rows, no offer, and no sign-in op exists; a host that sent them would have them dropped", async () => {
    const t = await settingsDispatch({ op: "team", factory: FACTORY }, { base, token: MEMBER_BEARER }, signal());
    expect(t.status).toBe(200);
    const body = t.body as Body;
    expect(signinRows(body)).toEqual([]);
    expect(body.canAdd).toEqual({ codex: { method: "device" } });
    expect(JSON.stringify(body)).not.toContain(EMAIL);
    // The member path has no account-refresh, and a subscription refresh of the sign-in's id is just not found.
    for (const op of ["account-refresh", ...SIGNIN_OPS])
      expect(() => settingsRoute({ op, factory: FACTORY, id: held })).toThrow("Unknown operation.");
    expect((await settingsDispatch({ op: "subscription-refresh", factory: FACTORY, id: held }, { base, token: MEMBER_BEARER }, signal())).status).toBe(404);
    // Defence in depth: the owner's own answer, and a usage sign-in as an older host lists it.
    const from = served.length;
    await (await localOwner())({ op: "team" });
    const theirs = served[from]!.body;
    expect(signinRows(theirs)).toHaveLength(1);
    const old = { id: "us_00000000000000a1", provider: "claude", label: "Old", source: "usage-signin", kind: "usage_signin", account: { email: EMAIL, plan: "max" } };
    const relayed = await settingsDispatch({ op: "team", factory: FACTORY }, { base, token: MEMBER_BEARER }, signal(),
      (async () => Response.json({ ...theirs, accounts: [...theirs.accounts, old] })) as unknown as typeof fetch);
    expect((relayed.body as Body).accounts).toEqual([]);
    expect((relayed.body as Body).canAdd.usageSignin).toBeUndefined();
    expect(JSON.stringify(relayed.body)).not.toContain(EMAIL);
  });

  test("local owner through the same bridge, no mark: the loopback page is offered, the row names its email, an open reads its usage, and remove deletes it", async () => {
    skew += 180_000;
    const owner = await localOwner(), from = served.length, reads = fake.stats.usage;
    expect((await owner({ op: "team", open: true })).status).toBe(200);
    await usageReads(reads + 1);
    expect(servedSince(from).map((s) => [s.path, s.marked])).toEqual([[PATH + "/team?open=1", null]]);
    expect(signinRows(served[from]!.body)).toEqual([expect.objectContaining({ id: held, account: { email: EMAIL, plan: null } })]);

    const { body: s } = await owner({ op: "usage-signin-start", label: "Second" });
    expect(new URL(s.localUrl).searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    const { body: done } = await owner({ op: "usage-signin-code", id: s.id, code: fake.approve(s.url, "second@example.test").pasted });
    expect(done.state).toBe("signed_in");
    expect((await owner({ op: "usage-signin-remove", id: done.account, confirm: "signin-0000000000000000" })).status).toBe(400);
    expect((await owner({ op: "usage-signin-remove", id: done.account, confirm: done.account })).body).toEqual({ id: done.account, removed: true });
    expect(signinRows((await owner({ op: "team" })).body).map((a) => a.id)).toEqual([held]);
  });
});
