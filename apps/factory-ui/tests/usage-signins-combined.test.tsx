// #2442 combined check against the #2137 host. Two parts, both through this app's real bridge and decoders:
// 1. The host's committed contract fixture (packages/cli/test/fixtures/usageSignins.json): every op reply, row and
//    error goes through bridge() and team(), and each field the UI decodes differently from the host is listed.
// 2. The real host: TeamStore + teamSettingsApi with UsageSignins on a loopback server, driven by the backend's fake
//    `claude` (auth login prints a sign-in URL and finishes on a pasted code). Local owner, relayed owner
//    (x-loxomi-remote) and member, from start to remove. Nothing is copied or written in the host tree; stores live in
//    fresh temp dirs. No real sign-in, browser, provider or account.
//
//   bun tests/usage-signins-combined.test.tsx [--backend=<tree>] [--tmp=<dir>]   (BACKEND_TREE also works; default: this checkout;
//   stores go under .next/usage-signins-combined and are removed after)
// Skips, and says so, when the tree has no #2137 host, so `npm test` stays runnable on branches without it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import Accounts from "../app/accounts";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { account, team, type Team } from "../lib/settings";

const arg = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const TREE = resolve(arg("backend") ?? process.env.BACKEND_TREE ?? join(import.meta.dir, "../../.."));
const FIXTURE = join(TREE, "packages/cli/test/fixtures/usageSignins.json");
if (!["packages/cli/src/usageSignins.ts", "packages/cli/test/fakeClaudeCli.ts", "packages/cli/test/fixtures/usageSignins.json"]
  .every(f => existsSync(join(TREE, f)))) {
  console.log("SKIP usage-signins combined: no #2137 host at " + TREE);
  process.exit(0);
}
async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }

type Raw = Record<string, any>;
const FACTORY = "software-factory";
const OWNER_BEARER = "owner-bearer-usage-combined-0123456789";
const MEMBER_BEARER = "member-bearer-usage-combined-0123456789";
const EMAIL = "work@example.test";
const CODE = "code-" + EMAIL; // the fake CLI finishes the login as EMAIL on this code
const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const fx = JSON.parse(readFileSync(FIXTURE, "utf8")) as Raw;
const html = (v: Team) => renderToStaticMarkup(<UIProvider><Accounts view={v} factory={FACTORY} pending={null}
  mutate={async () => undefined} refresh={() => {}} project="p" opened={Date.now()}/></UIProvider>).replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const card = (page: string) => {
  const i = page.indexOf('<section aria-labelledby="accounts-usage-signins"');
  return i < 0 ? "" : page.slice(i, page.indexOf("</section>", i) + 10);
};

// One bridge call. transport is the host side; headers and cookie are the browser request's.
async function call(transport: (url: string, init: RequestInit) => Promise<Response>, base: string, op: string, extra: Raw = {},
  o: { headers?: Record<string, string>; cookie?: string; store?: Sessions } = {}) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project: alpha.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
      ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers },
  }), (() => { throw new Error("no event stream here"); }) as never, async () => ({ base, token: OWNER_BEARER }), () => [alpha],
  transport as never, o.store ?? new Sessions());
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Raw };
}

// Every field the UI decodes differently from the host, as "path: host → ui" lines. Times are epoch ms in the UI.
function differences(host: unknown, ui: unknown, path = ""): string[] {
  if (host && typeof host === "object" && !Array.isArray(host)) {
    const h = host as Raw, u = (ui && typeof ui === "object" ? ui : {}) as Raw;
    return [...new Set([...Object.keys(h), ...Object.keys(u)])].flatMap(k => differences(h[k], u[k], path ? path + "." + k : k));
  }
  if (Array.isArray(host)) return host.flatMap((v, i) => differences(v, Array.isArray(ui) ? ui[i] : undefined, path + "[" + i + "]"));
  if (typeof host === "string" && typeof ui === "number" && Date.parse(host) === ui) return [path + ": ISO time → epoch ms"];
  return JSON.stringify(host) === JSON.stringify(ui) ? [] : [path + ": " + JSON.stringify(host) + " → " + JSON.stringify(ui)];
}

try {
  // ---------- 1. The host's contract fixture through the bridge ----------
  {
    const base = "http://127.0.0.1:4391";
    let next: { status: number; json: unknown } = { status: 500, json: {} };
    const sent: { method: string; path: string }[] = [];
    const fake = async (url: string, init: RequestInit) => {
      sent.push({ method: String(init.method), path: new URL(url).pathname });
      return Response.json(next.json, { status: next.status });
    };
    const via = async (op: string, extra: Raw, reply: { status: number; json: unknown }, headers?: Record<string, string>) => {
      next = reply; sent.length = 0;
      return { ...(await call(fake, base, op, { factory: FACTORY, ...extra }, { headers })), reached: sent.length };
    };
    const ID = fx.start.json.signin.id as string;

    await test("fixture: start, code, status and cancel replies pass the bridge field for field; remove's reply too", async () => {
      for (const [key, op, extra] of [["start", "usage-signin-start", { label: "Work" }], ["code", "usage-signin-code", { id: ID, code: CODE }],
        ["status", "usage-signin-status", { id: ID }], ["cancel", "usage-signin-cancel", { id: fx.cancel.json.signin.id }]] as const) {
        const r = await via(op, extra, fx[key]);
        assert.equal(r.status, 200, key);
        assert.deepEqual(differences(fx[key].json.signin, r.json), [], key + " decoded differently");
      }
      const removed = await via("usage-signin-remove", { id: ID, confirm: ID }, fx.remove);
      assert.deepEqual(removed.json, fx.remove.json);
      assert.equal(fx.start.status, 202, "the host answers start with 202; the bridge answers the browser with 200");
    });

    await test("fixture: canAdd.usageSignin is kept by presence; the rows decode with only the expected differences", async () => {
      const t = team({ factory: FACTORY, viewer: { principal: "user:aakash", role: "owner" }, canAdd: fx.canAdd,
        accounts: [fx.rowBeforeRead] });
      assert.equal(t.canAdd.usageSignin, true);
      assert.deepEqual(t.accounts, [], "never an agent account");
      const found: Record<string, string[]> = {};
      for (const key of ["rowBeforeRead", "row", "rowRefused"]) found[key] = differences(fx[key], account(fx[key]));
      // The only differences: kind isn't kept (the UI keys on source "usage-signin"), and host ISO times are epoch ms.
      for (const [key, lines] of Object.entries(found))
        for (const line of lines) assert.match(line, /^kind: "usage_signin" → undefined$|: ISO time → epoch ms$/, key + " " + line);
      assert.ok(found.row.includes("kind: \"usage_signin\" → undefined") && found.row.includes("checkedAt: ISO time → epoch ms"));
      console.log("  row differences: " + [...new Set(Object.values(found).flat())].join("; "));
    });

    await test("fixture rows on the page: before a read, after a read, and after a refused account check", async () => {
      const page = (row: Raw) => html(team({ factory: FACTORY, viewer: { principal: "user:aakash", role: "owner" }, canAdd: fx.canAdd, accounts: [row] }));
      const pages = [fx.rowBeforeRead, fx.row, fx.rowRefused].map(page);
      const [before, read, refused] = pages.map(card);
      for (const [i, c] of [before, read, refused].entries()) {
        assert.match(c, />Work<\/span><span[^>]*>Usage only</);
        assert.match(c, /data-signed-in="">work@example\.test · max</, "account line (provisional)");
        assert.match(c, /aria-label="Check usage for Work"/, "Refresh: canRefresh");
        // Task 38: the usage card only lists; the page's one way to add is Sign in with Claude, in the Claude Code card.
        assert.doesNotMatch(c, /Add usage sign-in|<button[^>]*>[^<]*(Add|Sign in with Claude)/, "the usage card never adds");
        assert.equal(pages[i].split("Sign in with Claude</button>").length - 1, 1, "one Sign in with Claude on the page");
      }
      const used = fx.row.windows[0].usedPercent as number;
      assert.match(read, new RegExp('aria-valuenow="' + (100 - used) + '"[^>]*role="meter"'), "the window as a meter");
      assert.doesNotMatch(before, /role="meter"/);
      assert.doesNotMatch(refused, /role="meter"/);
      const words = (c: string) => c.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      console.log("  before a read: " + words(before).replace(/^.*?Usage only/, "").slice(0, 140));
      console.log("  refused check: " + words(refused).replace(/^.*?Usage only/, "").slice(0, 140));
    });

    await test("fixture errors: what reaches the browser for each", async () => {
      const lines: string[] = [];
      const cases: [string, string, Raw, Record<string, string>?][] = [
        ["secondStart", "usage-signin-start", { label: "Fourth" }], ["invalidCode", "usage-signin-code", { id: ID, code: "two words" }],
        ["notWaiting", "usage-signin-code", { id: ID, code: CODE }], ["notFound", "usage-signin-status", { id: "us_00000000000000ff" }],
        ["remote", "usage-signin-remove", { id: ID, confirm: ID }, { "x-loxomi-remote": "1" }],
        ["remoteRefresh", "account-refresh", { id: ID }, { "x-loxomi-remote": "1" }],
        // 585a4a2 on: no Agent SDK on the host. start and code answer 409 unsupported.
        ...(fx.errors.sdkMissing ? [["sdkMissing", "usage-signin-start", { label: "Mine" }], ["sdkMissing", "usage-signin-code", { id: ID, code: CODE }]] as typeof cases : []),
      ];
      for (const [key, op, extra, headers] of cases) {
        const host = fx.errors[key] as { status: number; json: Raw };
        const r = await via(op, extra, host, headers);
        const same = r.status === host.status && r.json.error === host.json.error && r.json.code === host.json.code;
        lines.push(key + (key === "sdkMissing" ? " (" + op + ")" : "") + ": "
          + (same ? "as the host" : "bridge " + r.status + " " + JSON.stringify(r.json) + (r.reached ? "" : " (host not asked)")));
        if (["secondStart", "notWaiting", "notFound", "remoteRefresh", "sdkMissing"].includes(key)) assert.ok(same, key + " " + op + " passes as the host's");
      }
      // Refused by the bridge first, by design: a code that fails the rule (never sent), and a relayed remove (task 33: the
      // steps of a sign-in are relayed; removing one stays on the Mac).
      assert.match(lines[1], /^invalidCode: bridge 400 .*"code":"invalid".*host not asked/);
      assert.match(lines[4], /^remote: bridge 403 .*Usage sign-ins are managed on this Mac only\..*host not asked/);
      console.log("  " + lines.join("\n  "));
    });
  }

  // ---------- 2. The real host on loopback ----------
  {
    const { TeamStore, teamSettingsApi } = await import(join(TREE, "packages/cli/src/teamCredentials.ts"));
    const { Accounts: HostAccounts } = await import(join(TREE, "packages/cli/src/accounts.ts"));
    const { HostAccountsSource } = await import(join(TREE, "packages/cli/src/hostAccounts.ts"));
    const { usageSigninReader } = await import(join(TREE, "packages/cli/src/usageSigninRead.ts"));
    const { UsageSignins } = await import(join(TREE, "packages/cli/src/usageSignins.ts"));
    const { fakeClaude, usage } = await import(join(TREE, "packages/cli/test/fakeClaudeCli.ts"));
    const owner = { kind: "user", id: "aakash", name: "aakash" }, kabir = { kind: "user", id: "kabir" };
    const temp = resolve(arg("tmp") ?? join(import.meta.dir, "../.next/usage-signins-combined")); // as the other combined tests
    mkdirSync(temp, { recursive: true });
    // The host makes each login's working directory under os.tmpdir(). Where that is denied (some sandboxes strip TMPDIR,
    // leaving /tmp), point it at this scratch directory; elsewhere the host's own default stands.
    try { rmSync(mkdtempSync(join(tmpdir(), "usage-combined-probe-")), { recursive: true }); } catch { process.env.TMPDIR = temp; }
    const home = mkdtempSync(join(temp, "usage-combined-home-")), teamDir = mkdtempSync(join(temp, "usage-combined-team-"));
    const claude = fakeClaude(home);
    claude.figures(EMAIL, usage([{ kind: "weekly_all", group: "weekly", percent: 25, resets_at: "2026-12-21T09:00:00.000Z", severity: "normal", is_active: true }]));
    // backend's reader over the fake claude, with every usage read counted (r33: open → 1, poll → 0 more, Refresh → 1 more).
    const realReader = usageSigninReader({ binary: claude.bin, env: {} });
    let reads = 0;
    // sdk: the Agent SDK as this host's reader finds it (585a4a2's resolve-only check), switched off by the last case.
    let sdk = true;
    const reader = { ...realReader, sdkPresent: () => sdk,
      read: (dir: string, email: string, signal?: AbortSignal) => { reads++; return realReader.read(dir, email, signal); } };
    const signins = new UsageSignins(join(home, "lm-root", "claude-usage"), reader, { urlWaitMs: 4000 });
    const keys = new Map<string, string>();
    const hostAccounts = new HostAccountsSource(new HostAccounts(join(home, "lm-root")), { accounts: async () => [{ provider: "claude", name: "claude-agent", tags: [] }] },
      { async start() { throw new Error("not used"); }, async probe() { return { type: "chatgpt", windows: [] }; } },
      { hasSecret: async () => true, cwd: home, env: {}, claudeLogin: async () => true });
    const store = new TeamStore(teamDir, FACTORY, owner, { refreshWait: 6000, usageSignins: signins, host: hostAccounts, keys: {
      async get(o: Raw) { return keys.get(o.service + "/" + o.name) ?? null; }, async set(o: Raw) { keys.set(o.service + "/" + o.name, o.value); },
      async delete(o: Raw) { return keys.delete(o.service + "/" + o.name); } } });
    store.setMember(owner, FACTORY, "kabir", "user");
    const api = teamSettingsApi(store);
    const bearers: Record<string, unknown> = { [OWNER_BEARER]: owner, [MEMBER_BEARER]: kabir };
    const served: { method: string; path: string; marked: string | null; status: number; body: Raw; sent: string }[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
      const who = bearers[(req.headers.get("authorization") ?? "").replace(/^Bearer /, "")];
      if (!who) return Response.json({ error: "unauthorized" }, { status: 401 });
      const url = new URL(req.url), sent = req.method === "GET" || req.method === "DELETE" ? "" : await req.clone().text();
      const res = await api(req, who, url.pathname);
      const text = await res.text();
      served.push({ method: req.method, path: url.pathname + url.search, marked: req.headers.get("x-loxomi-remote"), status: res.status, body: JSON.parse(text), sent });
      return new Response(text, { status: res.status, headers: res.headers });
    } });
    const base = "http://127.0.0.1:" + server.port;
    const sessions = new Sessions();
    const member = sessions.create({ project: alpha.id, base, token: MEMBER_BEARER, principal: "user:kabir", factories: [FACTORY] });
    const local = (op: string, extra: Raw = {}) => call(fetch, base, op, { factory: FACTORY, ...extra });
    const relayed = (op: string, extra: Raw = {}) => call(fetch, base, op, { factory: FACTORY, ...extra }, { headers: { "x-loxomi-remote": "1" } });
    const asMember = (op: string, extra: Raw = {}) => call(fetch, base, op, { factory: FACTORY, ...extra }, { cookie: "lxf_member=" + member.id, store: sessions });
    // The browser gets the bridge's reply already decoded (lib/bridge.ts team()); it is used as is, never decoded twice.
    const seen = (r: { json: Raw }) => r.json as unknown as Team;
    const until = async (check: () => Promise<boolean>, what: string) => {
      for (let end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(50)) if (await check()) return;
      throw new Error("timed out: " + what);
    };
    const logged: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const saved = methods.map(m => console[m]);
    const capture = () => { for (const m of methods) console[m] = (...a: unknown[]) => { logged.push(a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")); }; };
    const restore = () => methods.forEach((m, i) => { console[m] = saved[i]; });
    let id = "";
    try {
      await test("host: the owner sees canAdd.usageSignin, locally and relayed (task 33); a member never does", async () => {
        const mine = await local("team", { passive: true });
        assert.equal(mine.status, 200);
        assert.equal(seen(mine).canAdd.usageSignin, true, "local owner: Sign in with Claude is offered");
        // Task 38: Sign in with Claude, once, in the Claude Code card; no usage card before there are rows, and no second flow.
        const page = html(seen(mine));
        assert.equal(page.split("Sign in with Claude</button>").length - 1, 1, "one Sign in with Claude");
        assert.doesNotMatch(page, /accounts-usage-signins|Add usage sign-in/, "no usage card without rows, and no second flow");
        const before = served.length;
        const remote = await relayed("team");
        assert.equal(remote.status, 200);
        assert.equal(served.at(-1)!.marked, "1", "the host saw the mark");
        assert.deepEqual(served.at(-1)!.body.canAdd?.usageSignin, { method: "signin" }, "the owner may add one remotely");
        assert.equal(seen(remote).canAdd.usageSignin, true);
        assert.deepEqual(seen(remote).usageSignins, [], "but no rows remotely");
        assert.equal(served.length, before + 1);
        const theirs = await asMember("team");
        assert.equal(theirs.status, 200);
        assert.equal(seen(theirs).canAdd.usageSignin, undefined);
        assert.doesNotMatch(html(seen(theirs)), /accounts-usage-signins|Add usage sign-in|Sign in with Claude/, "never a member");
      });

      await test("host: start → waiting with an allowed link → the pasted code → signed in; every reply equals the host's", async () => {
        capture();
        try {
          const start = await local("usage-signin-start", { label: "Work" });
          assert.equal(start.status, 200, start.text);
          assert.equal(served.at(-1)!.status, 202);
          assert.deepEqual(differences(served.at(-1)!.body.signin, start.json), [], "start");
          assert.equal(start.json.state, "waiting");
          assert.match(start.json.url, /^https:\/\/claude\.ai\//, "the fake CLI's link passes the allowlist");
          id = start.json.id;
          const code = await local("usage-signin-code", { id, code: "  " + CODE + " " });
          assert.equal(code.status, 200, code.text);
          assert.deepEqual(differences(served.at(-1)!.body.signin, code.json), [], "code");
          assert.equal(served.filter(s => s.sent.includes(CODE)).length, 1, "the code reached the host in one request");
          assert.equal(JSON.parse(served.at(-1)!.sent).code, CODE, "trimmed");
          assert.ok(!code.text.includes(CODE), "and never came back");
          let last: Raw = {};
          await until(async () => { last = (await local("usage-signin-status", { id })).json; return last.state !== "waiting"; }, "sign-in to finish");
          assert.deepEqual(last, { id, label: "Work", state: "signed_in" });
          assert.equal(reads, 0, "signing in reads no usage");
          assert.deepEqual(differences(served.at(-1)!.body.signin, last), [], "status");
        } finally { restore(); }
        assert.ok(!logged.some(l => l.includes(CODE)), "the code was never logged");
      });

      await test("host: the new row is a usage sign-in only; the open reads it; Refresh works; it renders in its own card", async () => {
        const opened = await local("team", { open: true });
        let t = seen(opened);
        assert.deepEqual(t.usageSignins!.map(a => a.id), [id]);
        assert.ok(!t.accounts!.some(a => a.id === id), "never an agent account");
        const row = t.usageSignins![0];
        assert.equal(row.canRefresh, row.live, "canRefresh is live (r8)");
        assert.equal(row.canRefresh, true, "a live row offers Refresh (a false here goes to backend-lead as a host issue)");
        await until(async () => !signins.checks.checking(id), "the open's read");
        assert.equal(reads, 1, "the open read it once");
        for (let i = 0; i < 3; i++) t = seen(await local("team", { passive: true }));
        assert.equal(reads, 1, "three polls read nothing more");
        const read = t.usageSignins![0];
        assert.ok(!read.checking);
        assert.deepEqual(read.windows!.map(w => [w.kind, w.usedPercent]), [["seven_day", 25]]);
        assert.equal(read.lastCheck?.ok, true);
        const refreshed = await local("account-refresh", { id });
        assert.equal(refreshed.status, 200, refreshed.text);
        assert.equal(refreshed.json.source, "usage-signin");
        assert.equal(reads, 2, "Refresh read it once more");
        assert.deepEqual(refreshed.json.windows.map((w: Raw) => [w.kind, w.usedPercent]), [["seven_day", 25]], "the same figures after Refresh");
        assert.equal(seen(await local("team", { passive: true })).usageSignins![0].windows!.length, 1);
        assert.equal(reads, 2, "and the poll after it reads nothing");
        const c = card(html(t));
        assert.match(c, />Work<\/span><span[^>]*>Usage only</);
        assert.match(c, /aria-valuenow="75"[^>]*role="meter"/);
        assert.match(c, /aria-label="Check usage for Work"/);
        console.log("  account on the row: " + JSON.stringify(read.account ?? null));
      });

      await test("host: relayed owner and member get no rows; a relayed owner runs the sign-in on the code page only; relayed remove and a member's remove stop at the bridge, and this host refuses a member's sign-in; a relayed us_ refresh is the host's 403", async () => {
        const remote = seen(await relayed("team", {}));
        assert.deepEqual(remote.usageSignins, [], "no rows remotely");
        assert.ok(!remote.accounts!.some(a => a.id === id));
        assert.deepEqual(seen(await asMember("team")).usageSignins, [], "no rows for a member");
        // Task 453: a member's own Claude sign-in is the host's to offer. This one doesn't, and says 403 to each step.
        for (const op of ["usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel"]) {
          const extra = op === "usage-signin-start" ? { label: "X", accept: true } : op === "usage-signin-code" ? { id, code: CODE } : { id };
          assert.equal((await asMember(op, extra)).status, 403, op + " member");
        }
        const before = served.length;
        assert.equal((await asMember("usage-signin-remove", { id, confirm: id })).status, 403, "remove member");
        const removing = await relayed("usage-signin-remove", { id, confirm: id });
        assert.deepEqual([removing.status, removing.json.error], [403, "Usage sign-ins are managed on this Mac only."], "remove relayed");
        assert.equal(served.length, before, "none of them reached the host");
        // Task 33: a relayed owner's start reaches the host marked, and gets the code page only.
        const started = await relayed("usage-signin-start", { label: "From phone" });
        assert.equal(started.status, 200);
        assert.equal(served.at(-1)!.marked, "1");
        assert.deepEqual(Object.keys(started.json).sort(), ["id", "label", "state", "url"], "no loopback page for a browser elsewhere");
        const status = await relayed("usage-signin-status", { id: started.json.id });
        assert.equal(status.json.localUrl, undefined);
        assert.equal((await relayed("usage-signin-cancel", { id: started.json.id })).json.state, "cancelled");
        const refresh = await relayed("account-refresh", { id });
        assert.deepEqual([refresh.status, refresh.json.code], [403, "local_only"], "the host refuses a relayed us_ refresh");
        assert.equal(served.at(-1)!.marked, "1");
      });

      await test("host: cancel, and the host's own refusals", async () => {
        const later = await local("usage-signin-start", { label: "Later" });
        assert.equal(later.json.state, "waiting");
        const second = await local("usage-signin-start", { label: "Third" });
        assert.deepEqual([second.status, second.json.code], [409, "conflict"], "one sign-in at a time");
        const dup = await local("usage-signin-cancel", { id: later.json.id });
        assert.deepEqual(dup.json, { id: later.json.id, label: "Later", state: "cancelled" });
        assert.deepEqual(differences(served.at(-1)!.body.signin, dup.json), []);
        const again = await local("usage-signin-code", { id: later.json.id, code: CODE });
        assert.deepEqual([again.status, again.json.code], [409, "conflict"], "not waiting");
        const nameTaken = await local("usage-signin-start", { label: "work" });
        assert.deepEqual([nameTaken.status, nameTaken.json.code], [409, "conflict"], "duplicate name");
        const unknown = await local("usage-signin-status", { id: "us_00000000000000ff" });
        assert.deepEqual([unknown.status, unknown.json.code], [404, "not_found"]);
        assert.equal((await local("usage-signin-remove", { id, confirm: "us_other" })).status, 400, "confirm mismatch, host not asked");
      });

      // #2442 r27/r28: a host without the Agent SDK (585a4a2). Older hosts have no such state; there it only removes.
      await test("host without the Agent SDK: no Sign in with Claude; start and code 409 unsupported; status and cancel still work; the row is inert; Remove works", async () => {
        const guarded = typeof UsageSignins.prototype.sdkPresent === "function";
        let pending = "";
        if (!guarded) console.log("  BRANCH host before 585a4a2: no missing-SDK state, so only Remove is checked here");
        else {
          pending = (await local("usage-signin-start", { label: "Pending" })).json.id;
          sdk = false;
          const t = seen(await local("team", { open: true }));
          assert.equal(t.canAdd.usageSignin, undefined, "no Sign in with Claude offered");
          const row = t.usageSignins!.find(a => a.id === id)!;
          assert.deepEqual([row.live, row.canRefresh, row.usage, row.windows], [false, false, "unsupported", null], "the row is inert");
          const page = html(t), c = card(page);
          assert.doesNotMatch(page, /Sign in with Claude<\/button>|Add usage sign-in/, "no Sign in with Claude (task 38)");
          assert.doesNotMatch(c, /Check usage for|role="meter"|\d+% left/, "no Refresh or figures");
          assert.match(c, />This Mac can't read usage for this sign-in\.</);
          assert.equal(reads, 2, "the open read nothing");
          const NEEDS = "Usage sign-ins need an update on this Mac.";
          const start = await local("usage-signin-start", { label: "Another" });
          assert.deepEqual([start.status, start.json], [409, { error: NEEDS, code: "unsupported" }], "start: the host's sentence, through the bridge");
          const code = await local("usage-signin-code", { id: pending, code: CODE });
          assert.deepEqual([code.status, code.json], [409, { error: NEEDS, code: "unsupported" }], "code: the same");
          assert.deepEqual((await local("usage-signin-status", { id: pending })).json, { id: pending, label: "Pending", state: "waiting",
            url: served.at(-1)!.body.signin.url, localUrl: served.at(-1)!.body.signin.localUrl }, "status still works");
          assert.deepEqual((await local("usage-signin-cancel", { id: pending })).json, { id: pending, label: "Pending", state: "cancelled" }, "cancel too");
        }
        const removed = await local("usage-signin-remove", { id, confirm: id });
        assert.deepEqual([removed.status, removed.json], [200, { id, removed: true }]);
        assert.ok(claude.logouts().length >= 1, "the host signed it out");
        assert.deepEqual(seen(await local("team", { passive: true })).usageSignins, [], "gone");
        sdk = true;
      });
    } finally {
      restore();
      server.stop(true);
      store.close();
      rmSync(home, { recursive: true, force: true }); rmSync(teamDir, { recursive: true, force: true });
    }
  }
} catch (error) {
  console.error(error);
  process.exit(1);
}
process.exit(0);
