// Usage sign-ins over the remote paths (#2137, #1828 r44), end to end: the
// connector's ownerDispatch (ownerBridge.ts) → the console's REAL bridge()
// (apps/factory-ui/lib, this checkout) → a real loopback fixture host serving
// teamSettingsApi with usage sign-ins wired, whose reader counts every read and
// account check, with Bun.spawn spied. The host is the layer that refuses:
// x-loxomi-remote, forwarded by the bridge, only ever narrows.
//
// The bridge's forward of x-loxomi-remote to the host and its forwarding of
// team {open, passive} are accounts-ui's (#2442: d3c5f35, 1bc0184). Until they
// land here, the test copies this checkout's lib and applies exactly those
// lines to the copy (STUBS below); once the checkout has them, nothing is
// applied and the checkout's own bridge is what runs. Disposable fakes only: a
// fake `claude`, local tokens, a loopback host. No real sign-in or provider call.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Account, Principal } from "../../core/src/index";
import { Accounts } from "../../cli/src/accounts";
import { HostAccountsSource } from "../../cli/src/hostAccounts";
import { TeamStore, teamSettingsApi, type LoginClient, type Probe } from "../../cli/src/teamCredentials";
import { usageSigninReader, type UsageSigninReader } from "../../cli/src/usageSigninRead";
import { UsageSignins } from "../../cli/src/usageSignins";
import { fakeClaude, usage, type FakeClaude } from "../../cli/test/fakeClaudeCli";
import { ownerDispatch, uiLib, type Connect } from "../src/ownerBridge";
import { settingsDispatch, settingsRoute } from "../src/settings";
import { scratch } from "./tmp";

const W1 = "a".repeat(64);
const FACTORY = "software-factory";
const OWNER_BEARER = "owner-bearer-usage-signins-0123456789";
const MEMBER_BEARER = "member-bearer-usage-signins-0123456789";
const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const US = "us_00000000000000a1";
const EMAIL = "a@example.test";
const R7 = "2026-12-18T09:00:00.000Z";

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

// ---- a real host with one usage sign-in, a counting reader, a spied Bun.spawn -------------------------------
class FakeCodex implements LoginClient {
  async start(): Promise<never> { throw new Error("not used"); }
  async probe(): Promise<Probe> { return { type: "chatgpt", windows: [] }; }
}
function fakeKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  } as unknown as typeof Bun.secrets;
}

let host: ReturnType<typeof Bun.serve>;
let base = "";
let claude: FakeClaude;
let signins: UsageSignins;
let store: TeamStore;
const lib = bridgeLib();
const counts = { read: 0, account: 0 };
/** Every request the host served: path, whether it was marked, and the JSON it answered. */
const served: { path: string; marked: string | null; status: number; body: Record<string, any> }[] = [];
let spawn: { mock: { calls: unknown[] }; mockRestore(): void };

beforeAll(() => {
  const home = scratch("usage-signin-host-");
  claude = fakeClaude(home);
  claude.figures(EMAIL, usage([{ kind: "weekly_all", group: "weekly", percent: 25, resets_at: R7, severity: "normal", is_active: true }]));
  // One usage sign-in, as an earlier local add left it: its directory signed in to EMAIL, its index row.
  const root = join(home, "lm-root", "claude-usage");
  mkdirSync(join(root, US), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, US, ".credentials.json"), JSON.stringify({ email: EMAIL }));
  writeFileSync(join(root, "index.json"), JSON.stringify({ version: 1, rows: [{ id: US, label: "Work", createdAt: "2026-12-14T09:00:00.000Z", email: EMAIL }] }));
  const real = usageSigninReader({ binary: claude.bin, env: {} });
  const reader: UsageSigninReader = { ...real,
    account: (dir, signal) => { counts.account++; return real.account(dir, signal); },
    read: (dir, email, signal) => { counts.read++; return real.read(dir, email, signal); } };
  signins = new UsageSignins(root, reader);
  const list: Account[] = [{ provider: "claude", name: "claude-agent", tags: [] }];
  const hostAccounts = new HostAccountsSource(new Accounts(join(home, "lm-root")), { accounts: async () => list }, new FakeCodex(), {
    hasSecret: async () => true, cwd: home, env: {}, claudeLogin: async () => true,
  });
  store = new TeamStore(scratch("usage-signin-team-"), FACTORY, owner, { keys: fakeKeys(), host: hostAccounts, refreshWait: 6000, usageSignins: signins });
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
  spawn = spyOn(Bun, "spawn");
});
afterAll(() => { spawn?.mockRestore(); host?.stop(true); store?.close(); });

const noSocket: Connect = () => { throw new Error("no event stream in this test"); };
const signal = () => AbortSignal.timeout(10_000);
const settle = async () => {
  const end = Date.now() + 8000;
  while (signins.checks.checking(US)) { if (Date.now() > end) throw new Error("read did not finish"); await Bun.sleep(10); }
};
/** Reads, account checks, fake SDK /usage sends and Bun.spawn calls so far. */
const tally = () => ({ reads: counts.read, accounts: counts.account, sent: claude.usageRuns().length, spawns: spawn.mock.calls.length });
const signinRows = (b: Record<string, any>) => ((b.accounts ?? []) as { kind?: string; source?: string }[])
  .filter((a) => a.kind === "usage_signin" || a.source === "usage-signin");
const servedSince = (n: number) => served.slice(n);

describe("usage sign-ins over the remote paths (bridge stubs: " + (STUBS.join(", ") || "none") + ")", () => {
  test("remote owner (ownerDispatch → bridge → host): team reads and account-refresh on the us_ row start nothing; no rows; canAdd.usageSignin (task 33); refresh 403 local_only", async () => {
    const dispatch = ownerDispatch({ lib, lookup: async () => ({ base, token: OWNER_BEARER }), connect: noSocket });
    const before = tally();
    const from = served.length;
    for (const body of [{ op: "team", factory: FACTORY }, { op: "team", factory: FACTORY, open: true }, { op: "team", factory: FACTORY, passive: true }]) {
      const r = await dispatch(body, W1, signal());
      expect({ body, status: r.status }).toEqual({ body, status: 200 });
      expect(await r.text()).not.toContain(EMAIL);
    }
    const refresh = await dispatch({ op: "account-refresh", factory: FACTORY, id: US }, W1, signal());
    expect(refresh.status).toBe(403);
    expect(await refresh.json()).toMatchObject({ code: "local_only" });
    await Bun.sleep(200);
    expect(tally()).toEqual(before); // zero reads, account checks, /usage sends and spawns
    // What the host itself answered: every request marked, the open really sent, no row and no offer.
    const seen = servedSince(from);
    expect(seen.map((s) => [s.path, s.marked, s.status])).toEqual([
      ["/factories/" + FACTORY + "/team", "1", 200],
      ["/factories/" + FACTORY + "/team?open=1", "1", 200],
      ["/factories/" + FACTORY + "/team?passive=1", "1", 200],
      ["/factories/" + FACTORY + "/accounts/" + US + "/refresh", "1", 403],
    ]);
    for (const s of seen.slice(0, 3)) {
      expect(signinRows(s.body)).toEqual([]);
      expect(s.body.canAdd.usageSignin).toEqual({ method: "signin" }); // task 33: the owner may add one from anywhere
      expect(JSON.stringify(s.body)).not.toContain(EMAIL);
    }
    expect(seen[3]!.body).toEqual({ error: "Usage sign-ins are managed on this Mac only.", code: "local_only" });
    // The bridge refuses a relayed remove before the host is asked.
    const removing = await dispatch({ op: "usage-signin-remove", factory: FACTORY, id: US, confirm: US }, W1, signal());
    expect(removing.status).toBe(403);
    expect(servedSince(from).length).toBe(4);
    expect(tally()).toEqual(before);
  });

  test("task 33, remote owner: the sign-in runs through the relay on Claude's code page only; nothing opens on the Mac", async () => {
    const dispatch = ownerDispatch({ lib, lookup: async () => ({ base, token: OWNER_BEARER }), connect: noSocket });
    const from = served.length;
    const started = await (await dispatch({ op: "usage-signin-start", factory: FACTORY, label: "From phone" }, W1, signal())).json() as Record<string, unknown>;
    expect(started).toEqual({ id: started.id, label: "From phone", state: "waiting", url: "https://claude.ai/oauth/authorize?code=true&client_id=synthetic&state=s1" });
    const status = await (await dispatch({ op: "usage-signin-status", factory: FACTORY, id: started.id }, W1, signal())).json() as Record<string, unknown>;
    expect(status.localUrl).toBeUndefined();
    expect(claude.systemOpens()).toEqual([]);
    const cancelled = await (await dispatch({ op: "usage-signin-cancel", factory: FACTORY, id: started.id }, W1, signal())).json() as Record<string, unknown>;
    expect(cancelled).toEqual({ id: started.id, label: "From phone", state: "cancelled" });
    // Every one reached the host marked as relayed.
    expect(servedSince(from).map((s) => [s.path.replace(String(started.id), "ID"), s.marked, s.status])).toEqual([
      ["/factories/" + FACTORY + "/usage-signins", "1", 202],
      ["/factories/" + FACTORY + "/usage-signins/ID", "1", 200],
      ["/factories/" + FACTORY + "/usage-signins/ID/cancel", "1", 200],
    ]);
  });

  test("remote member (settingsDispatch, the member's bearer): no rows, no canAdd, no read, no spawn; no account-refresh or usage sign-in op exists", async () => {
    const before = tally();
    const from = served.length;
    const t = await settingsDispatch({ op: "team", factory: FACTORY }, { base, token: MEMBER_BEARER }, signal());
    expect(t.status).toBe(200);
    const body = t.body as Record<string, any>;
    expect(signinRows(body)).toEqual([]);
    expect(body.canAdd).toEqual({ codex: { method: "device" } });
    expect(JSON.stringify(body)).not.toContain(EMAIL);
    // The member path has no account-refresh, and a subscription refresh of the us_ id is just not found.
    for (const op of ["account-refresh", "usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel", "usage-signin-remove"])
      expect(() => settingsRoute({ op, factory: FACTORY, id: US })).toThrow("Unknown operation.");
    expect((await settingsDispatch({ op: "subscription-refresh", factory: FACTORY, id: US }, { base, token: MEMBER_BEARER }, signal())).status).toBe(404);
    await Bun.sleep(200);
    expect(tally()).toEqual(before);
    expect(signinRows(servedSince(from)[0]!.body)).toEqual([]);
  });

  test("local owner through the same bridge, no header: open → 1 read, Refresh → 1 read; the host sends the row and canAdd.usageSignin", async () => {
    const { bridge } = await import(join(lib, "bridge.ts")) as { bridge: (req: Request, connect: Connect, lookup?: () => Promise<{ base: string; token: string }>,
      list?: () => { id: string; name: string; path: string }[], transport?: typeof fetch, store?: undefined, keys?: unknown) => Promise<Response> };
    const { OwnerKeys, ownerCookie, KEY_HEADER } = await import(join(lib, "owner-keys.ts")) as typeof import("../../../apps/factory-ui/lib/owner-keys");
    const keys = new OwnerKeys(scratch("owner-keys-")), key = keys.issue(3410);
    const local = (body: Record<string, unknown>) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
      method: "POST", body: JSON.stringify({ ...body, project: W1 }),
      headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
        cookie: ownerCookie(3410) + "=" + key.cookie, [KEY_HEADER]: key.page },
    }), noSocket, async () => ({ base, token: OWNER_BEARER }), () => [{ id: W1, name: "local", path: "" }], fetch, undefined, keys);
    const before = tally();
    const from = served.length;
    expect((await local({ op: "team", factory: FACTORY, open: true })).status).toBe(200);
    await settle();
    const opened = tally();
    expect({ reads: opened.reads - before.reads, sent: opened.sent - before.sent }).toEqual({ reads: 1, sent: 1 });
    expect(opened.spawns).toBeGreaterThan(before.spawns); // auth status in that directory (and the version, once)
    const refreshed = await local({ op: "account-refresh", factory: FACTORY, id: US });
    expect(refreshed.status).toBe(200);
    expect({ reads: tally().reads - opened.reads, sent: tally().sent - opened.sent }).toEqual({ reads: 1, sent: 1 });
    const seen = servedSince(from);
    expect(seen.map((s) => [s.path, s.marked, s.status])).toEqual([
      ["/factories/" + FACTORY + "/team?open=1", null, 200],
      ["/factories/" + FACTORY + "/accounts/" + US + "/refresh", null, 200],
    ]);
    expect(signinRows(seen[0]!.body)).toEqual([expect.objectContaining({ id: US, kind: "usage_signin", account: { email: EMAIL, plan: null } })]);
    expect(seen[0]!.body.canAdd.usageSignin).toEqual({ method: "signin" });
    expect(seen[1]!.body.account).toMatchObject({ id: US, kind: "usage_signin", account: { email: EMAIL, plan: "max" }, lastCheck: { ok: true } });
    expect(seen[1]!.body.account.windows).toHaveLength(1);
  });
});
