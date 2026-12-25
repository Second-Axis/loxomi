// Combined check: this app's real bridge against backend-lead's real HarnessServer and
// TeamStore (task 9), imported read-only by path from their worktree. Nothing is copied or
// written there. Stores live in fresh temp dirs. Keys and the Codex login are fakes with the
// right shape, so no provider, real credential or browser is involved.
//
//   bun tests/combined.test.ts [--backend=<tree; default this repo>] [--tmp=<dir>]   (BACKEND_TREE also sets the tree)
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Accounts, { NotUsedRow } from "../app/accounts";
import Settings from "../app/settings";
import { UIProvider } from "../app/ui";
import { notUsed, team as decodeTeam } from "../lib/settings";
import { control, mount, row as rowOf } from "./hook-host";
import { requireBackend } from "./combined-backend";

const arg = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const TREE = requireBackend("packages/cli/src/teamCredentials.ts");
// A check that returns "skip" is reported as SKIP, never as PASS.
async function test(name: string, check: () => Promise<void | "skip">) { console.log((await check()) === "skip" ? "SKIP" : "PASS", name); }

const tc = await import(join(TREE, "packages/cli/src/teamCredentials.ts"));
const { HarnessServer } = await import(join(TREE, "packages/server/src/server.ts"));
const core = await import(join(TREE, "packages/core/src/index.ts"));
const providers = await import(join(TREE, "packages/providers/src/index.ts"));

type Principal = { kind: "user"; id: string; name?: string };
const owner: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir" };
const ANT = "sk-" + "ant-"; // split so secret scanners leave the fakes alone
const KEY_A = ANT + "api03-" + "A".repeat(40);
const KEY_K = ANT + "api03-" + "K".repeat(40);
const SETUP = ANT + "oat01-" + "S".repeat(40);
const EMAIL = "kabir@example.test";
// Host-side account keys and an env value: none may ever reach the bridge or the browser.
const HOST_KEYS = ["/private/host/claude/work", "/private/host/claude/spare", "/private/host/claude/lost", "/private/host/codex"];
const ENV_VALUE = ANT + "api03-" + "E".repeat(40);
// The observed host's setup tokens (real HostAccountsSource, #1294): never sent anywhere either.
const OBS_TOKENS: Record<string, string> = { "claude-a": ANT + "oat01-" + "a".repeat(40), "claude-b": ANT + "oat01-" + "b".repeat(40), "claude-c": ANT + "oat01-" + "c".repeat(40) };
// The host's contract fixture: the backend's own packages/cli/test/fixtures/accountsUsage.json, the source of truth
// (#1828 r32), so a host that adds fields (#2137 runStatus) is checked against what it ships. Hosts without one (b91aa5a)
// use the #1147/#1294/#1368 copy kept here (@87a5d62, unchanged).
const HOST_FX = join(TREE, "packages/cli/test/fixtures/accountsUsage.json");
const FX = await Bun.file(existsSync(HOST_FX) ? HOST_FX : new URL("./fixtures/accounts-usage-1147.json", import.meta.url)).json();
console.log("BRANCH host fixture: " + (existsSync(HOST_FX) ? "the backend's own accountsUsage.json" : "the @87a5d62 copy (the backend has none)"));
const NO_USAGE_READ = "This account doesn't report usage on request. Figures appear here if a run reports them.";

// Stand-in for the CLI's HostAccountsSource (#383): the owner's existing accounts on this host.
// Two Claude setup tokens (observed 37% and no signal), one with its secret missing, and a Codex
// CLI login at 0% / 64%. Env entries are reported by name only.
// The usage fields (#1147) and open/current are read by hosts that know them and ignored by older ones.
// codex is a fake provider: `provider` is what the next read returns; nothing leaves the process.
class FakeHostAccounts {
  refreshed: string[] = [];
  opened: string[][] = [];
  observed = 37;
  codex = { used: 64, checkedAt: Date.now() - 3 * 60000, checking: false, lastCheck: undefined as { at: string; ok: boolean } | undefined };
  provider = 64;
  due = false; // a check is due: the next open() starts it, as a real host does past its TTL
  snapshot() {
    const at = new Date(Date.now() - 3 * 60000).toISOString(), soon = Date.now() + 2 * 3600_000;
    return [
      { key: HOST_KEYS[0], provider: "claude", label: "claude-work", source: "setup-token", state: "connected",
        windows: [{ name: "observed", usedPercent: this.observed, windowMinutes: null, resetsAt: soon }], checkedAt: at, usage: "reported" },
      { key: HOST_KEYS[1], provider: "claude", label: "claude-spare", source: "setup-token", state: "connected", windows: null, checkedAt: null, usage: "not_reported" },
      { key: HOST_KEYS[2], provider: "claude", label: "claude-lost", source: "setup-token", state: "unavailable", reason: "missing_secret", windows: null, checkedAt: null, usage: "not_reported" },
      { key: HOST_KEYS[3], provider: "codex", label: "host-codex", source: "codex-login", state: "connected",
        windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: soon }, { name: "secondary", usedPercent: this.codex.used, windowMinutes: 10080, resetsAt: soon }],
        checkedAt: new Date(this.codex.checkedAt).toISOString(), usage: "reported",
        ...(this.codex.lastCheck ? { lastCheck: this.codex.lastCheck } : {}), ...(this.codex.checking ? { checking: true } : {}) },
    ];
  }
  async list() { return this.snapshot(); }
  current(account: { key: string }) { return this.snapshot().find(a => a.key === account.key) ?? account; }
  // Opening Accounts: a host that knows open() starts a due check, which stays in flight until settle().
  open(keys: string[]) {
    this.opened.push(keys);
    if (this.due && keys.includes(HOST_KEYS[3])) { this.due = false; this.codex.checking = true; }
  }
  settle() { this.codex = { used: this.provider, checkedAt: Date.now(), checking: false, lastCheck: { at: new Date().toISOString(), ok: true } }; }
  async refresh(key: string) {
    this.refreshed.push(key);
    if (key === HOST_KEYS[0]) this.observed = 41;
    if (key === HOST_KEYS[3]) this.settle();
  }
  // The fake .env holds a value, as a real one would. Only names and where they were found leave the host.
  dotenv = { ANTHROPIC_API_KEY: ENV_VALUE, CLAUDE_CODE_OAUTH_TOKEN: ENV_VALUE, OPENAI_API_KEY: ENV_VALUE };
  env() {
    void this.dotenv;
    return [
      { provider: "claude", variable: "ANTHROPIC_API_KEY", where: "file", file: ".env", loaded: false },
      { provider: "claude", variable: "CLAUDE_CODE_OAUTH_TOKEN", where: "file", file: ".env", loaded: true },
      { provider: "codex", variable: "OPENAI_API_KEY", where: "environment" },
    ];
  }
  async logins() { return [{ provider: "claude", source: "claude-code-login", state: "signed_in" }]; }
}

function fakeKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { service: string; name: string }) { return map.get(o.service + "/" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { map.set(o.service + "/" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return map.delete(o.service + "/" + o.name); },
  };
}
class FakeLogin {
  finish?: (ok: boolean) => void;
  next: Record<string, unknown> = {};
  async start() {
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH",
      done: new Promise<boolean>(r => (this.finish = r)) };
  }
  async probe() { return this.next; }
}

// Some sandboxes allow only a session temp dir and strip env from child processes,
// so it can also be passed as `--tmp=<dir>`.
const TMP = arg("tmp") || process.env.TMPDIR || tmpdir();
const dirs: string[] = [], stops: (() => void)[] = [];
const jobs: { agent: string; author: string; text: string }[] = [];
function host(factory: string, opts: { accounts?: unknown; now?: () => number } = {}) {
  const dir = mkdtempSync(join(TMP, "fl-combined-"));
  dirs.push(dir);
  const login = new FakeLogin();
  const accounts = new FakeHostAccounts();
  const store = new tc.TeamStore(dir, factory, owner, {
    keys: fakeKeys(), codex: login, host: opts.accounts ?? accounts, ...(opts.now ? { now: opts.now } : {}),
    configuredModels: () => [{ provider: "claude", id: "claude-opus-5-5" }],
    agents: () => [{ name: "orchestrator", description: "Coordinates" }],
    // Stand-in for the CLI's roles.memberJob runner (main.ts), which validates agent names.
    jobs: (agent: string, author: Principal, text: string) => {
      if (agent !== "orchestrator") return Response.json({ error: "Unknown agent", code: "not_found" }, { status: 404 });
      jobs.push({ agent, author: author.kind + ":" + author.id, text });
      return Response.json({ accepted: true }, { status: 202 });
    },
  });
  const server = new HarnessServer({
    owner, ledger: new core.Ledger(":memory:"), broker: new core.CapabilityBroker({}),
    identity: store.verifier(), factories: tc.teamSettingsApi(store),
    makeLoop: (sessionId: string, l: unknown, b: unknown, awaitApproval: unknown) => new core.AgentLoop({
      ledger: l, provider: new core.FakeProvider([core.FakeProvider.text("ok")]), tools: [], broker: b, sessionId,
      workspaces: new core.WorkspaceManager("lazy", async () => new core.LocalWorkspace(TMP)),
      agent: { kind: "agent", id: "main" }, onApprovalNeeded: awaitApproval }),
  });
  const { url } = server.start();
  stops.push(() => { server.stop(); store.close(); });
  return { store, server, url: url as string, login, accounts };
}

const A = host("software-factory"), B = host("other-factory");
let C: ReturnType<typeof host> | undefined; // the observed host, built only for hosts with the usage contract
let D: ReturnType<typeof host> | undefined; // #1867's page-open host, built only for hosts with open()
let E: ReturnType<typeof host> | undefined; // #2189's production-wired host (no Claude Code usage reader), same condition
const [alpha, beta, gamma, delta, epsilon] = projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta", Gamma: "/fixtures/gamma",
  Delta: "/fixtures/delta", Epsilon: "/fixtures/epsilon" }));
const lookup = async (p: { id: string }) => p.id === alpha.id ? { base: A.url, token: A.server.ownerToken as string }
  : p.id === gamma.id && C ? { base: C.url, token: C.server.ownerToken as string }
  : p.id === delta.id && D ? { base: D.url, token: D.server.ownerToken as string }
  : p.id === epsilon.id && E ? { base: E.url, token: E.server.ownerToken as string } : { base: B.url, token: B.server.ownerToken as string };

// Every request the bridge makes to a host, with the exact wire auth, body and response.
type Wire = { method: string; path: string; search: string; auth: string | null; body: string; status: number; response: string };
const wire: Wire[] = [];
async function transport(url: string, init: RequestInit) {
  const res = await fetch(url, init);
  const text = await res.clone().text();
  wire.push({ method: init.method ?? "GET", path: new URL(url).pathname, search: new URL(url).search,
    auth: new Headers(init.headers).get("authorization"), body: typeof init.body === "string" ? init.body : "",
    status: res.status, response: text });
  return res;
}
const outputs: { op: string; text: string; cookies: string[] }[] = [];
let store = new Sessions();
const connect = () => { throw new Error("member and settings paths never open sockets"); };
async function run(op: string, extra: Record<string, unknown> = {}, cookie = "", project = alpha) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project: project.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1",
      "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  }), connect, lookup, () => [alpha, beta, gamma, delta, epsilon], transport, store);
  const text = await res.text();
  const cookies = res.headers.getSetCookie();
  outputs.push({ op, text, cookies });
  return { status: res.status, text, json: text ? JSON.parse(text) : null, cookies };
}
const jar = (c: string[]) => c.map(x => x.split(";")[0]).join("; ");
const F = { factory: "software-factory" };
const since = (n: number) => wire.slice(n);
const ownerTokens = () => [A.server.ownerToken as string, B.server.ownerToken as string];

let HAS_ACCOUNTS = true;
const skipIfOlder = () => { if (!HAS_ACCOUNTS) console.log("SKIP: host lacks accounts"); return !HAS_ACCOUNTS; };
const renderAccounts = (json: unknown, now?: number) => renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts,
  { view: decodeTeam(json), factory: "software-factory", pending: null, mutate: async () => undefined, refresh: () => {}, project: "p",
    ...(now === undefined ? {} : { now }) })));
let enroll = "", kabirCookie = "", ownerKeyId = "", loginId = "";
try {
  await test("tests load the candidate backend from its own tree, not from this checkout or dev", async () => {
    for (const spec of ["@secondaxis/core", "@secondaxis/gateway"])
      assert.ok(realpathSync(Bun.resolveSync(spec, join(TREE, "packages/server/src"))).startsWith(realpathSync(TREE)), spec);
    assert.ok(A.url.startsWith("http://127.0.0.1:") && B.url !== A.url);
  });

  await test("owner on the trusted loopback path: real /factories and /team through the bridge", async () => {
    const f = await run("factories");
    assert.deepEqual(f.json, { status: "ok", factories: [{ id: "software-factory", role: "owner" }] });
    const t = await run("team", F);
    assert.equal(t.json.status, "ok");
    assert.deepEqual(t.json.viewer, { principal: "user:aakash", role: "owner" });
    assert.deepEqual(t.json.agents, [{ name: "orchestrator", description: "Coordinates" }]);
    assert.ok(t.json.models.some((m: { id: string }) => m.id === "claude-opus-5-5"));
  });

  await test("owner accounts from the real host: two Claude + Codex, unavailable, unknown vs 0%, env by name, holder-only pool", async () => {
    const t = await run("team", F);
    if (!Array.isArray(t.json.accounts)) { HAS_ACCOUNTS = false; skipIfOlder(); return "skip"; }
    const by = (label: string) => t.json.accounts.find((a: { label: string }) => a.label === label);
    const [work, spare, lost, codex, env] = ["claude-work", "claude-spare", "claude-lost", "host-codex", "ANTHROPIC_API_KEY"].map(by);
    assert.ok(work && spare && lost && codex && env, t.text.slice(0, 400));
    assert.deepEqual([work.provider, work.source, work.state, work.mine, work.holder], ["claude", "setup-token", "connected", true, "user:aakash"]);
    assert.match(work.id, /^acc_[0-9a-f]{16}$/);
    assert.deepEqual(work.windows.map((w: { name: string; usedPercent: number; windowMinutes: null }) => [w.name, w.usedPercent, w.windowMinutes]), [["observed", 37, null]]);
    assert.equal(typeof work.checkedAt, "number");
    assert.equal(spare.windows, null, "unknown Claude usage is null, never 0");
    assert.deepEqual([lost.state, lost.reason, lost.pool.eligible], ["unavailable", "missing_secret", false]);
    assert.deepEqual(codex.windows.map((w: { usedPercent: number }) => w.usedPercent), [0, 64], "0% stays 0");
    assert.deepEqual([env.source, env.state, env.reason, env.pool, env.canDisconnect], ["env", "unavailable", "not_used_by_agents", { eligible: false, reason: "not_used_by_agents" }, false]);
    // #489: where each variable was found, and Claude Code's own host sign-in, all owner-only and not used by agents.
    if (!t.json.accounts.some((a: { env?: unknown }) => a.env)) console.log("SKIP: host lacks #489 env/login fields");
    else {
      const oauth = by("CLAUDE_CODE_OAUTH_TOKEN"), openai = by("OPENAI_API_KEY"), login = by("Claude Code sign-in on this host");
      assert.deepEqual([env.env, oauth.env, openai.env], [{ where: "file", file: ".env", loaded: false }, { where: "file", file: ".env", loaded: true }, { where: "environment" }]);
      assert.deepEqual([login.source, login.reason, login.windows, login.canRefresh, login.canDisconnect], ["claude-code-login", "not_used_by_agents", null, false, false]);
      for (const a of [env, oauth, openai, login]) assert.ok(typeof a.hint === "string" && a.hint.length > 0, a.label);
      const html = renderAccounts(t.json);
      // The env rows stay in the collapsed section. Task 171: the host still sends Claude Code's own sign-in, and the page
      // lists it nowhere (no card, not among the agent accounts, not in the section).
      assert.match(html, /id="accounts-unused"[^>]*aria-expanded="false"[^>]*>Found on this host, not used by agents \(3\)</);
      assert.ok(!/ANTHROPIC_API_KEY|OPENAI_API_KEY|CLAUDE_CODE_OAUTH_TOKEN/.test(html), "collapsed, and never among usable accounts");
      assert.ok(!/accounts-signin|Claude Code sign-in on this host/.test(html), "no Claude Code sign-in card or row");
      const unused = decodeTeam(t.json).accounts!.filter(a => notUsed(a) && a.source !== "claude-code-login");
      const group = renderToStaticMarkup(createElement("ul", null, unused.map(item => createElement(NotUsedRow, { key: item.id, item }))));
      for (const badge of ["In .env only", "From .env (loaded)", "Exported"]) assert.ok(group.includes(badge), badge);
      assert.ok(!/role="meter"|% left/.test(group), "no meter on rows agents don't use");
      // #1867 r11: live:false with no reason from the host reads "Usage not reported"; an older host (no live) keeps today's line.
      const spareAt = html.indexOf('title="claude-spare"'), spareRow = html.slice(html.lastIndexOf("<li", spareAt), html.indexOf("</li>", spareAt));
      const spareLive = decodeTeam(t.json).accounts!.find(a => a.label === "claude-spare")!.live;
      assert.match(spareRow, spareLive === false ? />Usage not reported</ : /No usage reported yet/);
      assert.doesNotMatch(spareRow, spareLive === false ? /No usage reported yet/ : />Usage not reported</);
      assert.match(html, /aria-valuenow="100" aria-valuetext="5-hour: 100% left/, "a true 0% used is a full bar");
      for (const banned of [ENV_VALUE, ...HOST_KEYS, "software-factory"]) assert.ok(!html.includes(banned), "rendered page leaked host material or the Factory id");
    }
    assert.equal(t.json.canAdd.codex.method, "device");
    assert.equal(t.json.canAdd.claude.method, "cli");
    assert.deepEqual(t.json.credentials, [], "this Factory runs with zero API keys");
    ownerKeyId = work.id;
    const refreshControls = (html: string) => [...html.matchAll(/aria-label="Check usage for ([^"]+)"/g)].map(m => m[1]);
    // The branch comes from the host's own contract: rows with a `usage` field (#1147) on a host that enforces
    // canRefresh (#1294). Older hosts keep today's assertions below.
    if ("usage" in codex) {
      console.log("BRANCH usage contract (#1147 + #1294): explicit per-source Refresh, enforced by the host");
      // Claude setup tokens have no usage read, so no Refresh; the holder's Codex login has one.
      assert.deepEqual([work.pool.eligible, work.canRefresh, work.canDisconnect], [true, false, false], "claude-work");
      assert.deepEqual([spare.pool.eligible, spare.canRefresh, spare.canDisconnect], [true, false, false], "claude-spare");
      assert.deepEqual([codex.pool.eligible, codex.canRefresh, codex.canDisconnect], [true, true, false], "host-codex");
      assert.deepEqual([lost.canRefresh, env.canRefresh], [false, false]);
      // The page offers exactly one Refresh: the Codex row's.
      assert.deepEqual(refreshControls(renderAccounts(t.json)), ["host-codex"]);
      // (a) Refresh on a Claude row, the host sign-in or an env entry: 409 refresh_unsupported, never 200, every time,
      // and nothing on the host is touched (no refresh, no open).
      const login = by("Claude Code sign-in on this host");
      const touched = () => [A.accounts.refreshed.length, A.accounts.opened.length];
      const before = touched();
      for (const a of [work, work, work, spare, lost, env, ...(login ? [login] : [])]) {
        const r = await run("account-refresh", { ...F, id: a.id });
        assert.deepEqual([r.status, r.json], [409, { error: NO_USAGE_READ, code: "refresh_unsupported" }], a.label);
      }
      assert.deepEqual(touched(), before, "a refused Refresh never reaches the host accounts");
      assert.deepEqual(FX.refresh.a.body, { error: NO_USAGE_READ, code: "refresh_unsupported" }, "the host fixture says the same");
    } else {
      console.log("BRANCH pre-usage host (b91aa5a): today's assertions, Refresh on every owner row");
      for (const a of [work, spare, codex]) assert.deepEqual([a.pool.eligible, a.canRefresh, a.canDisconnect], [true, true, false]);
      // Refresh re-reads that account on the host.
      const r = await run("account-refresh", { ...F, id: work.id });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(A.accounts.refreshed, [HOST_KEYS[0]]);
      assert.equal(r.json.windows[0].usedPercent, 41);
    }
    // Both: an unknown account is 404, and disconnect is refused for host-managed accounts.
    assert.equal((await run("account-refresh", { ...F, id: "acc_0000000000000000" })).status, 404);
    const keep = await run("account-remove", { ...F, id: work.id, confirm: work.id });
    assert.equal(keep.status, 409);
    assert.equal(keep.json.code, "managed_on_host");
    assert.equal((await run("account-remove", { ...F, id: env.id, confirm: env.id })).json.code, "managed_on_host");
  });

  await test("opening Accounts, then Check usage: fake provider data from the real host to the rendered meters", async () => {
    if (skipIfOlder()) return "skip";
    const meter = (html: string, label: string) => {
      const row = html.slice(html.indexOf('title="' + label + '"'), html.indexOf("</li>", html.indexOf('title="' + label + '"')));
      return [...row.matchAll(/aria-valuenow="(\d+)" aria-valuetext="([^"]*)" role="meter"[^>]*><div[^>]*translateX\(-(\d+)%\)/g)].map(m => [m[2].split(":")[0], Number(m[1]), 100 - Number(m[3])]);
    };
    A.accounts.due = true;
    A.accounts.provider = 70;
    const opened = await run("team", F);
    const codex = opened.json.accounts.find((a: { label: string }) => a.label === "host-codex");
    const contract = "usage" in codex;
    let html = renderAccounts(opened.json);
    assert.deepEqual(meter(html, "host-codex"), [["5-hour", 100, 100], ["This week", 36, 36]], "fill = 100 − used, from the host");
    if (contract) {
      // The host started the due check on open and says so; the last data stays as it was.
      assert.ok(A.accounts.opened.some(keys => keys.includes(HOST_KEYS[3])), "opening Accounts started the check on the host");
      assert.equal(codex.checking, true);
      assert.match(html, /title="host-codex"[\s\S]*?aria-live="polite"[^>]*>Checking…</);
      assert.match(html, /aria-label="Check usage for host-codex"[^>]*aria-disabled="true"/);
      // The check lands; the next read (the UI's 2s loop) shows the new data and stops.
      A.accounts.settle();
      const next = await run("team", F);
      const settled = next.json.accounts.find((a: { label: string }) => a.label === "host-codex");
      assert.ok(!settled.checking);
      assert.deepEqual([settled.lastCheck.ok, settled.usage], [true, "reported"]);
      html = renderAccounts(next.json);
      assert.deepEqual(meter(html, "host-codex"), [["5-hour", 100, 100], ["This week", 30, 30]]);
      assert.doesNotMatch(html, /Checking…/);
    } else console.log("SKIP: host lacks #1147 open/checking; refresh path only");
    // Check usage: the bridge's account-refresh, answered by the real host from the fake provider.
    A.accounts.provider = 75;
    const reads = A.accounts.refreshed.length;
    const r = await run("account-refresh", { ...F, id: codex.id });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.id, codex.id);
    assert.deepEqual(A.accounts.refreshed.slice(reads), [HOST_KEYS[3]], "one host read per Check usage, nothing retried");
    assert.equal(r.json.windows[1].usedPercent, 75);
    html = renderAccounts((await run("team", F)).json);
    assert.deepEqual(meter(html, "host-codex"), [["5-hour", 100, 100], ["This week", 25, 25]]);
    const controls = [...html.matchAll(/aria-label="Check usage for ([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(controls, contract ? ["host-codex"] : ["claude-work", "claude-spare", "claude-lost", "host-codex"],
      contract ? "only the Codex row has Refresh" : "pre-usage host: every owner row has Refresh");
    for (const banned of [ENV_VALUE, ...HOST_KEYS]) assert.ok(!html.includes(banned) && !r.text.includes(banned));
    A.accounts.due = false;
  });

  // #1283: Claude usage for real. A third host runs the backend's own HostAccountsSource, Subscriptions pool and
  // AutoEngine (as hosting-engineer's accountsUsage test does): stream-json rate_limit_event lines from the host
  // fixture go through claudeEventQuota → turn.quota → the pool record that Settings reads, then the real
  // TeamStore, HarnessServer and this bridge. The Codex row has a counting fake app-server client.
  await test("observed usage through the real collection path: a run's rate_limit_event reaches only its own row; Codex Refresh reads once; Claude Refresh is refused untouched", async () => {
    if (skipIfOlder()) return "skip";
    const probe = (await run("team", F)).json.accounts.find((a: { label: string }) => a.label === "host-codex");
    if (!("usage" in probe)) { console.log("SKIP: pre-usage host has no observed-usage contract (BRANCH pre-usage host)"); return "skip"; }
    const cli = {
      accounts: await import(join(TREE, "packages/cli/src/accounts.ts")),
      subs: await import(join(TREE, "packages/cli/src/subscriptions.ts")),
      hosts: await import(join(TREE, "packages/cli/src/hostAccounts.ts")),
      claude: await import(join(TREE, "packages/cli/src/claude.ts")),
    };
    assert.equal(typeof cli.claude.claudeEventQuota, "function", "a usage-contract host parses rate_limit_event (#1294)");
    const T0 = Date.UTC(2026, 11, 14, 9, 0, 0), clock = { now: T0 }, now = () => clock.now, MIN = 60_000, HOUR = 60 * MIN;
    const root = mkdtempSync(join(TMP, "fl-observed-"));
    dirs.push(root);
    const accounts = new cli.accounts.Accounts(root);
    let tokenReads = 0;
    accounts.token = async (name: string) => { tokenReads++; const t = OBS_TOKENS[name]; if (!t) throw new Error("missing"); return t; };
    const list = [{ provider: "claude", name: "claude-a", tags: [] }, { provider: "claude", name: "claude-b", tags: [] },
      { provider: "claude", name: "claude-c", tags: [] }, { provider: "codex", name: "codex-local", local: true, tags: [] }];
    const pool = new cli.subs.Subscriptions(accounts, false, now);
    // A fake Codex app-server: every account/rateLimits/read is counted. Synthetic values only.
    const codexApp = { reads: 0, result: { type: "chatgpt", windows: [{ name: "primary", usedPercent: 10, windowMinutes: 300, resetsAt: T0 + 3 * HOUR }] } as Record<string, unknown>,
      async start() { return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: new Promise<boolean>(() => {}) }; },
      async probe() { this.reads++; return structuredClone(this.result); } };
    const source = new cli.hosts.HostAccountsSource(accounts, { accounts: async () => list }, codexApp, {
      now, hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => true });
    let hostRefreshes = 0;
    const hostRefresh = source.refresh.bind(source);
    source.refresh = (key: string) => { hostRefreshes++; return hostRefresh(key); };
    C = host("observed-factory", { accounts: source, now });
    const G = { factory: "observed-factory" };
    const read = async () => {
      const t = await run("team", G, "", gamma);
      assert.equal(t.status, 200, t.text);
      return { json: t.json, by: (label: string) => t.json.accounts.find((a: { label: string }) => a.label === label) };
    };
    // A real run on one Claude account: each line parsed as the transport does and forwarded as claude.ts does.
    const runOn = async (name: string, lines: string[]) => {
      const adapter = { async run(turn: { quota(q: unknown): void; text(t: string): void }) {
        for (const line of lines) { const quota = cli.claude.claudeEventQuota(JSON.parse(line)); if (quota) turn.quota(quota); }
        turn.text("done");
        return { outcome: "end", session: "s-" + name };
      } };
      const only = { accounts: async () => list.filter(a => a.name === name), limits: (n: string) => pool.limits(n), record: (n: string, l: unknown) => pool.record(n, l) };
      const engine = new core.AutoEngine({ owner: owner.id, cwd: TMP, pool: only, route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter } });
      const ledger = new core.Ledger(":memory:");
      const sessionId = ledger.createSession();
      ledger.append(sessionId, { kind: "message.user", author: owner, payload: "work" });
      await engine.run({ sessionId, ledger, author: owner, agent: { kind: "agent", id: "main" }, signal: AbortSignal.timeout(5000),
        instructions: [], tools: [], call: async () => "", steering: () => [] });
      ledger.close();
    };

    // Before any run: nothing reported, no Refresh on Claude rows; the open starts one Codex read.
    let v = await read();
    for (const name of ["claude-a", "claude-b", "claude-c"])
      assert.deepEqual([v.by(name).source, v.by(name).usage, v.by(name).windows, v.by(name).checkedAt, v.by(name).canRefresh],
        ["setup-token", "not_reported", null, null, false], name);
    const bBefore = v.by("claude-b");
    await Bun.sleep(10);
    assert.equal(codexApp.reads, 1, "opening Accounts reads the Codex row once, and never a setup token (there is no such read)");

    // A's run (the host fixture's real-shaped lines): only A's row gets windows, each with its kind.
    await runOn("claude-a", FX.refresh.b.lines);
    v = await read();
    const a = v.by("claude-a");
    assert.deepEqual(a.windows, FX.refresh.b.row.windows, "five_hour 42; seven_day_opus null + limitReached; seven_day_sonnet 100 + limitReached; got "
      + JSON.stringify({ usage: a.usage, state: a.state, reason: a.reason, windows: a.windows }));
    assert.deepEqual([a.usage, a.canRefresh, a.checkedAt], ["reported", false, T0]);
    assert.deepEqual(v.by("claude-b"), bBefore, "B's row is unchanged");
    // C's run: a rejection that carries a partial measurement (#1368) shows 42 + limitReached.
    await runOn("claude-c", [FX.partialUtilization.line]);
    v = await read();
    assert.deepEqual(v.by("claude-c").windows, FX.partialUtilization.row.windows);
    assert.deepEqual(v.by("claude-a").windows, FX.refresh.b.row.windows, "A unchanged by C's run");
    assert.deepEqual(v.by("claude-b"), bBefore, "B still unchanged");

    // The page: A's bars from its measurements, its reached limits in words, and one Refresh (Codex).
    // Rendered at the host's clock: the fixture's resets (2026-12-17) are in the future there, whatever today is.
    const html = renderAccounts(v.json, clock.now);
    const rowOfHtml = (label: string) => html.slice(html.lastIndexOf("<li", html.indexOf('title="' + label + '"')), html.indexOf("</li>", html.indexOf('title="' + label + '"')));
    const bars = (r: string) => [...r.matchAll(/aria-valuenow="(\d+)" aria-valuetext="([^":]+):[^"]*" role="meter"[^>]*><div[^>]*translateX\(-(\d+)%\)/g)].map(m => [m[2], Number(m[1]), 100 - Number(m[3])]);
    assert.deepEqual(bars(rowOfHtml("claude-a")), [["5-hour", 58, 58], ["This week · Sonnet", 0, 0]]);
    // #1867 r19: the page decodes the run's runStatus exactly as this host sends it (none on hosts before #2137).
    for (const label of ["claude-a", "claude-c"]) assert.deepEqual(
      decodeTeam(v.json).accounts!.find(a => a.label === label)!.windows!.map(w => w.runStatus ?? null),
      v.by(label).windows.map((w: { name: string; runStatus?: string }) => w.name === "observed" ? w.runStatus ?? null : null), label + " runStatus");
    assert.equal(rowOfHtml("claude-a").split(">Limited<").length - 1, 2, "Opus (no track) and Sonnet (reset line)");
    assert.deepEqual(bars(rowOfHtml("claude-c")), [["This week", 58, 58]]);
    assert.match(rowOfHtml("claude-c"), /Limited<\/span><span aria-hidden="true">·<\/span>Resets /);
    // #1867 r11: "Usage not reported" when the host says live:false and gives no reason; an older host keeps today's line.
    assert.match(rowOfHtml("claude-b"), v.by("claude-b").live === false ? />Usage not reported</ : /No usage reported yet/);
    assert.deepEqual([...html.matchAll(/aria-label="Check usage for ([^"]+)"/g)].map(m => m[1]), ["codex-local"]);

    // (a) Claude Refresh, and the host sign-in: 409 refresh_unsupported every time, with no host, probe or token action.
    const counters = () => [hostRefreshes, codexApp.reads, tokenReads];
    let before = counters();
    for (const label of ["claude-a", "claude-a", "claude-a", "claude-b", "Claude Code sign-in on this host"]) {
      const r = await run("account-refresh", { ...G, id: v.by(label).id }, "", gamma);
      assert.deepEqual([r.status, r.json], [FX.refresh.a.status, FX.refresh.a.body], label);
    }
    assert.deepEqual(counters(), before, "refused before any host, probe or token action");
    // (c) Codex Refresh: 200 with the fake read's windows, exactly one account/rateLimits/read.
    clock.now += 2 * MIN;
    codexApp.result = { type: "chatgpt", windows: [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: T0 + 3 * HOUR }] };
    before = counters();
    const c = await run("account-refresh", { ...G, id: v.by("codex-local").id }, "", gamma);
    assert.equal(c.status, 200, c.text);
    assert.deepEqual([c.json.label, c.json.canRefresh, c.json.windows, c.json.lastCheck], ["codex-local", true,
      [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: T0 + 3 * HOUR }], { at: T0 + 2 * MIN, ok: true }]);
    assert.deepEqual(counters(), [before[0] + 1, before[1] + 1, before[2]], "one host refresh, one read (" + FX.refresh.c.codexReads + " in the host fixture)");
    assert.deepEqual(bars(renderAccounts((await read()).json).split('title="codex-local"')[1]!.split("</li>")[0]!), [["5-hour", 88, 88]]);
    for (const secret of Object.values(OBS_TOKENS)) assert.ok(!html.includes(secret) && !c.text.includes(secret));
  });

  // The Accounts page itself (Settings → FactorySettings → useMutate → rpc) mounted with persistent hook state
  // (tests/hook-host.ts), its rpc wired to this bridge and the real host. #1274: a successful check raises no
  // notice. #1283: Refresh pressed on a stale view of a Claude row gets the host's 409; its text shows on that
  // row, the team is re-read and Refresh goes, because canRefresh is false.
  await test("Accounts page on the real host: Check usage adds no notice; a refused check (stale view) is said on its row, which re-reads and loses Refresh", async () => {
    if (skipIfOlder()) return "skip";
    const contract = "usage" in (await run("team", F)).json.accounts.find((a: { label: string }) => a.label === "host-codex");
    const realFetch = globalThis.fetch;
    // Team reads are doctored as an old page would hold them (Refresh on claude-work) until the click. Since #1867 the
    // visit's first read is the open, whose reply the page drops, so every read until then is doctored.
    let stale = contract;
    let teamReads = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "/api/factory") return realFetch(url as string, init);
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      const { op, ...extra } = body;
      const r = await run(String(op), extra, "", alpha);
      if (op === "team") teamReads++;
      if (op === "team" && stale) r.json.accounts.find((a: { label: string }) => a.label === "claude-work").canRefresh = true;
      return new Response(JSON.stringify(r.json), { status: r.status });
    }) as typeof fetch;
    const page = mount(createElement(Settings, { project: alpha.id, workspace: "Alpha" }),
      ["Settings", "FactorySettings", "Accounts", "ProviderGroup", "AccountItem"]);
    const html = () => renderToStaticMarkup(createElement(UIProvider, null, page.tree as never));
    const notices = (h: string) => (h.match(/<[a-z]+ [^>]*>/g) ?? []).filter(tag => /class="[^"]*\bnotice\b/.test(tag));
    const rowHtml = (h: string, label: string) => h.slice(h.lastIndexOf("<li", h.indexOf('title="' + label + '"')), h.indexOf("</li>", h.indexOf('title="' + label + '"')));
    const click = async (label: string, name: string) => {
      const go = control(rowOf(page.tree, label), name);
      assert.ok(go, name + " on " + label);
      go!();
      await page.settle(40);
      return html();
    };
    try {
      await page.settle(40);
      if (contract) {
        // A stale page offers Refresh on claude-work; the host refuses with 409 refresh_unsupported.
        assert.match(rowHtml(html(), "claude-work"), /aria-label="Check usage for claude-work"/);
        const touched = A.accounts.refreshed.length, readsBefore = teamReads;
        stale = false;
        const refused = await click("claude-work", "Check usage for");
        const work = rowHtml(refused, "claude-work");
        assert.match(work, /<p role="alert"[^>]*data-failure=""[\s\S]*?This account doesn&#x27;t report usage on request\. Figures appear here if a run reports them\./);
        assert.deepEqual(notices(refused), [], "the row's error, not a page notice");
        assert.ok(teamReads > readsBefore, "the team was re-read");
        assert.doesNotMatch(work, /Check usage for claude-work/, "Refresh is gone: the host says canRefresh false");
        assert.equal(A.accounts.refreshed.length, touched, "the host accounts were never touched");
        assert.deepEqual([...refused.matchAll(/aria-label="Check usage for ([^"]+)"/g)].map(m => m[1]), ["host-codex"]);
      } else {
        // Pre-usage host: Claude rows refresh, and that success raises no notice either.
        const reads2 = A.accounts.refreshed.length;
        const ok = await click("claude-work", "Check usage for");
        assert.deepEqual(A.accounts.refreshed.slice(reads2), [HOST_KEYS[0]]);
        assert.deepEqual(notices(ok), []);
        assert.doesNotMatch(ok, /Checked claude-work|role="alert"/);
      }
      // #1274 on the real host: Check usage on the Codex row, then only the refreshed row.
      A.accounts.provider = 81;
      const reads = A.accounts.refreshed.length;
      const after = await click("host-codex", "Check usage for");
      assert.deepEqual(A.accounts.refreshed.slice(reads), [HOST_KEYS[3]]);
      assert.match(rowHtml(after, "host-codex"), /aria-valuenow="19" aria-valuetext="This week: 19% left/);
      assert.deepEqual(notices(after), [], "no notice after a successful check");
      assert.doesNotMatch(after, /Checked usage for|Checked host-codex|Refreshed usage/);
      assert.doesNotMatch(rowHtml(after, "host-codex"), /role="alert"/);
    } finally {
      page.unmount();
      globalThis.fetch = realFetch;
    }
  });

  // #1867 (for #1841; trigger per #1867 r10/r11): each visible Accounts entry sends one explicit open (?open=1); every
  // other team read is passive (?passive=1). A fourth host runs the backend's own HostAccountsSource with a counting
  // fake Codex app-server and, on hosts that have one (#1878), a counting fake Claude /usage reader: no provider, no
  // binary, no token read. TeamStore.openUsage is counted. The real Settings page (hook host) talks to it through this
  // bridge; its own 15 s poll and 2 s checking timers are held and fired by hand on a fake host clock.
  // Generations: 28d36e7 ignores both queries, so every team GET is an open and a poll past its 10-minute TTL starts a
  // Codex check (documented old behaviour). a67e61f (#1878) opens on anything but ?passive=1, so ?open=1 is its open.
  await test("#1867 page open on the real host: one ?open=1 per entry; polls, checking re-reads and a change's re-read are passive with zero further Claude reads over 60 s; remount opens again", async () => {
    if (skipIfOlder()) return "skip";
    const n0 = wire.length;
    const plain = await run("team", F), quiet = await run("team", { ...F, passive: true }), opening = await run("team", { ...F, open: true });
    assert.deepEqual(since(n0).map(w => [w.method, w.path, w.search, w.status]), [["GET", "/factories/software-factory/team", "", 200],
      ["GET", "/factories/software-factory/team", "?passive=1", 200], ["GET", "/factories/software-factory/team", "?open=1", 200]],
      "the bridge's queries reach the host, which answers them");
    for (const r of [quiet, opening]) assert.deepEqual(Object.keys(r.json).sort(), Object.keys(plain.json).sort(), "the same view");
    if (typeof tc.TeamStore.prototype.openUsage !== "function") {
      console.log("BRANCH pre-usage host (b91aa5a): no open; ?open=1 and ?passive=1 are ignored and the view is the same");
      return;
    }
    const routeSource = readFileSync(join(TREE, "packages/cli/src/teamCredentials.ts"), "utf8");
    // The route reads ?open=1 as searchParams.get("open") (r2) or, since 42b79df, through its flag("open") helper.
    const GEN = /searchParams\.get\("open"\)|flag\("open"\)/.test(routeSource) ? "r2" : routeSource.includes("passive") ? "a67e61f" : "28d36e7";
    console.log("BRANCH host generation " + GEN + (GEN === "28d36e7" ? ": both queries ignored, every team GET is an open (old behaviour)"
      : GEN === "a67e61f" ? ": ?passive=1 starts nothing, any other GET (so ?open=1) is the open" : ": ?open=1 is the open, plain and ?passive=1 read no Claude usage"));
    const cli = { accounts: await import(join(TREE, "packages/cli/src/accounts.ts")), hosts: await import(join(TREE, "packages/cli/src/hostAccounts.ts")) };
    const T0 = Date.UTC(2026, 11, 14, 9, 0, 0), clock = { now: T0 }, now = () => clock.now, MIN = 60_000, HOUR = 60 * MIN;
    const root = mkdtempSync(join(TMP, "fl-open-"));
    dirs.push(root);
    const accounts = new cli.accounts.Accounts(root);
    let tokenReads = 0;
    accounts.token = async () => { tokenReads++; throw new Error("no token reads in this case"); };
    const list = [{ provider: "codex", name: "codex-local", local: true, tags: [] }];
    const codexApp = { reads: 0,
      async start() { return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: new Promise<boolean>(() => {}) }; },
      async probe() { this.reads++; return { type: "chatgpt", windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: T0 + 3 * HOUR }] }; } };
    // Claude Code's own sign-in: a fake reader (#1878 ClaudeUsageReader) past the version gate. Hosts without it ignore the option.
    // Its plan rows go through the host's own parser (claudeUsageWindows) from documented SDKUsageReport limit rows: a session
    // at 40%, a weekly row with no percent, and Opus at 100%.
    const usageModule = join(TREE, "packages/cli/src/claudeUsage.ts");
    const LIMITS = [
      { kind: "session", group: "session", percent: 40, resets_at: new Date(T0 + 2 * HOUR).toISOString() },
      { kind: "weekly_all", group: "weekly", resets_at: new Date(T0 + 50 * HOUR).toISOString() },
      { kind: "weekly_scoped", group: "weekly", percent: 100, resets_at: new Date(T0 + 50 * HOUR).toISOString(), scope: { model: { display_name: "Opus" } } }];
    const planWindows = existsSync(usageModule) ? (await import(usageModule)).claudeUsageWindows(LIMITS)
      : [{ name: "plan", kind: "five_hour", usedPercent: 40, windowMinutes: 300, resetsAt: T0 + 2 * HOUR }];
    let claudeReads = 0;
    const claudeUsage = { version: () => [2, 1, 300], async read() { claudeReads++; return { ok: true, windows: planWindows }; } };
    const source = new cli.hosts.HostAccountsSource(accounts, { accounts: async () => list }, codexApp, {
      now, hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => true, claudeUsage });
    D = host("open-factory", { accounts: source, now });
    let opens = 0;
    const realOpen = D.store.openUsage.bind(D.store);
    // Every argument goes through: openUsage(p, kind, local) since 42b79df. Forwarding only p made the open a poll.
    D.store.openUsage = ((...a: Parameters<typeof realOpen>) => { opens++; return realOpen(...a); }) as typeof realOpen;
    const G = { factory: "open-factory" };
    const realFetch = globalThis.fetch;
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "/api/factory") return realFetch(url as string, init);
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      sent.push(body);
      const { op, ...extra } = body;
      const r = await run(String(op), extra, "", delta);
      return new Response(JSON.stringify(r.json), { status: r.status });
    }) as typeof fetch;
    // The page's own poll (15 s) and checking re-read (2 s) timers, held and fired by hand.
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    const held = new Map<number, { fn: () => void; ms: number }>();
    let seq = 0;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 15000 || ms === 2000) { const id = -(++seq); held.set(id, { fn, ms }); return id; }
      return realSet(fn, ms, ...rest);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: unknown) => { if (typeof id === "number" && held.delete(id)) return; realClear(id as Parameters<typeof clearTimeout>[0]); }) as typeof clearTimeout;
    const fire = async (ms: number) => {
      const due = [...held].filter(([, t]) => t.ms === ms);
      for (const [id] of due) held.delete(id);
      for (const [, t] of due) t.fn();
      await Bun.sleep(30);
    };
    const kind = (b: Record<string, unknown>) => b.open === true ? "open" : b.passive === true ? "passive" : "plain";
    const team = (from = 0) => sent.slice(from).filter(b => b.op === "team");
    const visit = async () => {
      const page = mount(createElement(Settings, { project: delta.id, workspace: "Delta" }), ["Settings", "FactorySettings", "Accounts", "ProviderGroup", "AccountItem"]);
      await page.settle(60);
      await Bun.sleep(30);
      await page.settle(30);
      return page;
    };
    const NEW = GEN !== "28d36e7";
    try {
      const w0 = wire.length;
      let page = await visit();
      assert.deepEqual(team().map(kind).slice(0, 3), ["passive", "open", "passive"], "Settings' poll, Accounts' one open, the re-read after it");
      assert.equal(team().filter(b => kind(b) === "open").length, 1, "exactly one open");
      assert.equal(team().filter(b => kind(b) === "plain").length, 0, "no unflagged read");
      const gets = since(w0).filter(w => w.path === "/factories/open-factory/team");
      assert.deepEqual(gets.map(w => w.search), team().map(b => ({ open: "?open=1", passive: "?passive=1", plain: "" })[kind(b)]), "each read reaches the host as sent");
      assert.equal(codexApp.reads, 1, "the entry read the Codex row once, through the fake probe");
      assert.equal(claudeReads, NEW ? 1 : 0, NEW ? "and Claude Code's sign-in once, through the fake reader" : "28d36e7 has no Claude read");
      assert.equal(opens, NEW ? 1 : gets.length, NEW ? "one openUsage: passive reads skip it" : "28d36e7: every GET calls openUsage; in-flight and TTL rules keep it to one read");
      // Claude Code's own sign-in as the real host reports it after the open, through the bridge: the host still reads it
      // (40% used, Opus limited). Task 171: the page lists it nowhere and shows none of its figures.
      if (NEW) {
        const read = await run("team", { ...G, passive: true }, "", delta);
        const html = renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts, { view: decodeTeam(read.json), factory: "open-factory",
          pending: null, mutate: async () => undefined, refresh: () => {}, project: "p", now: clock.now + 30_000, opened: T0 })));
        const login = decodeTeam(read.json).accounts!.find(a => a.source === "claude-code-login")!;
        assert.deepEqual(login.windows?.map(w => w.usedPercent), [40, null, 100], "the host read it");
        assert.ok(!/accounts-signin|Claude Code sign-in on this host/.test(html), "not listed");
        assert.ok(!/>60% left</.test(html), "its figures aren't shown");
      }
      // 60 s of fake time: four page polls, the checking loop, and a change's re-read. Passive, no Claude read.
      const before = { claude: claudeReads, codex: codexApp.reads, opens: team().filter(b => kind(b) === "open").length };
      for (let i = 0; i < 4; i++) { clock.now += 15_000; await fire(15000); await fire(2000); }
      assert.ok(team().length >= 7, "the page's own polls ran: " + team().length);
      const refresh = control(rowOf(page.tree, "codex-local"), "Check usage for");
      assert.ok(refresh, "Codex Refresh on the page");
      refresh!();
      await page.settle(40);
      await Bun.sleep(30);
      await fire(2000);
      assert.equal(codexApp.reads, before.codex + 1, "manual Refresh is unchanged: one explicit Codex read");
      assert.equal(claudeReads, before.claude, "zero further Claude reads over 60 s of polls, the checking loop and a change's re-read");
      assert.equal(team().filter(b => kind(b) === "open").length, before.opens, "no further open");
      assert.ok(team().slice(3).every(b => kind(b) === "passive"), "every read after the entry is passive");
      // Past every freshness bound: what a poll does depends on the host generation.
      clock.now += 11 * MIN;
      const codexBefore = codexApp.reads;
      await fire(15000);
      await Bun.sleep(30);
      if (NEW) assert.equal(codexApp.reads, codexBefore, "a passive poll starts no check");
      else assert.equal(codexApp.reads, codexBefore + 1, "28d36e7 ignores ?passive=1: a poll past the TTL still starts a check (old behaviour, documented)");
      assert.equal(claudeReads, before.claude);
      page.unmount();
      // Leaving and coming back is a new entry: one open, one Claude read on hosts that have it, Codex once it's due.
      clock.now += 3 * MIN;
      const s0 = sent.length, c0 = claudeReads, x0 = codexApp.reads;
      page = await visit();
      assert.equal(team(s0).filter(b => kind(b) === "open").length, 1, "the new entry sends one open");
      assert.equal(claudeReads, c0 + (NEW ? 1 : 0), "one Claude read for the new entry");
      assert.equal(codexApp.reads, x0 + (NEW ? 1 : 0), NEW ? "Codex is past #1878's 120 s, so one read" : "28d36e7's 10-minute TTL holds the Codex read");
      page.unmount();
      for (const b of team()) assert.ok(Object.keys(b).every(k => ["op", "project", "factory", "open", "passive"].includes(k)), "no ids on a team read");
      assert.equal(tokenReads, 0, "no token was read: no provider call of any kind");
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });

  await test("#2189 production wiring on the real host: no Claude Code usage reader, so the Mac's sign-in reads nothing on the open or polls, shows no figures and no Refresh, and its Refresh is refused with nothing spawned", async () => {
    if (skipIfOlder()) return "skip";
    // Hosts before the Claude Code sign-in read (#1878) have no read to leave off: b91aa5a (no open) and 28d36e7.
    if (typeof tc.TeamStore.prototype.openUsage !== "function" || !existsSync(join(TREE, "packages/cli/src/claudeUsage.ts"))) {
      console.log("SKIP: this host has no Claude Code sign-in usage read (b91aa5a, 28d36e7), so there is no read to leave off");
      return "skip";
    }
    const cli = { accounts: await import(join(TREE, "packages/cli/src/accounts.ts")), hosts: await import(join(TREE, "packages/cli/src/hostAccounts.ts")) };
    const root = mkdtempSync(join(TMP, "fl-plain-"));
    dirs.push(root);
    const accounts = new cli.accounts.Accounts(root);
    let tokenReads = 0;
    accounts.token = async () => { tokenReads++; throw new Error("no token reads in this case"); };
    // As main.ts wires it since 0d31777: Claude Code's sign-in is detected, and no claudeUsage reader is passed.
    const source = new cli.hosts.HostAccountsSource(accounts, { accounts: async () => [] }, undefined, {
      hasSecret: async () => true, cwd: root, env: {}, claudeLogin: async () => true });
    E = host("plain-factory", { accounts: source });
    const H = { factory: "plain-factory" };
    // Every process the host could start, counted for the whole case: any Claude Code read would be one.
    const real = { spawn: Bun.spawn, spawnSync: Bun.spawnSync };
    let spawned = 0;
    Bun.spawn = ((...a: Parameters<typeof Bun.spawn>) => { spawned++; return real.spawn.apply(Bun, a); }) as typeof Bun.spawn;
    Bun.spawnSync = ((...a: Parameters<typeof Bun.spawnSync>) => { spawned++; return real.spawnSync.apply(Bun, a); }) as typeof Bun.spawnSync;
    try {
      const n0 = wire.length;
      await run("team", { ...H, open: true }, "", epsilon);
      for (let i = 0; i < 3; i++) await run("team", { ...H, passive: true }, "", epsilon);
      const reads = since(n0).filter(w => w.path === "/factories/plain-factory/team");
      assert.deepEqual(reads.map(w => [w.search, w.status]), [["?open=1", 200], ["?passive=1", 200], ["?passive=1", 200], ["?passive=1", 200]],
        "the open and three polls reach the host");
      // The host's own row, before the bridge decodes it.
      const raw = JSON.parse(reads.at(-1)!.response).accounts.find((a: { source?: string }) => a.source === "claude-code-login");
      assert.ok(raw, "the Mac's Claude Code sign-in is listed");
      assert.deepEqual([raw.live, raw.usage, raw.canRefresh, raw.windows, "lastCheck" in raw, "checking" in raw], [false, "unsupported", false, null, false, false]);
      const view = (await run("team", { ...H, passive: true }, "", epsilon)).json;
      const login = view.accounts.find((a: { source?: string }) => a.source === "claude-code-login");
      assert.deepEqual([login.live, login.usage, login.canRefresh, login.windows], [false, "unsupported", false, null], "the browser gets the same");
      // The page as the browser renders the bridge's reply.
      const html = renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts, { view, factory: "plain-factory", pending: null,
        mutate: async () => undefined, refresh: () => {}, project: "p", opened: Date.now() })));
      assert.ok(!/accounts-signin|Claude Code sign-in on this host/.test(html), "task 171: no sign-in card or row");
      const refused = await run("account-refresh", { ...H, id: login.id }, "", epsilon);
      assert.deepEqual([refused.status, refused.json.code], [409, "refresh_unsupported"], "Refresh is refused by the host");
      assert.equal(spawned, 0, "nothing was spawned: not on the open, the polls or the refused Refresh");
      assert.equal(tokenReads, 0, "no token was read");
    } finally {
      Bun.spawn = real.spawn;
      Bun.spawnSync = real.spawnSync;
    }
  });

  await test("no API keys or tokens can be added: refused in the bridge, and the real host answers subscriptions_only", async () => {
    if (skipIfOlder()) return "skip";
    const n = wire.length;
    for (const secret of [KEY_A, SETUP]) {
      const r = await run("credential-add", { ...F, provider: "claude", kind: "anthropic-api-key", label: "team-key", secret, consent: true });
      assert.equal(r.status, 400);
      assert.ok(!r.text.includes(secret));
    }
    assert.equal(since(n).length, 0, "nothing reached the host");
    const direct = await fetch(A.url + "/factories/software-factory/credentials", { method: "POST",
      headers: { authorization: "Bearer " + A.server.ownerToken, "content-type": "application/json" },
      body: JSON.stringify({ provider: "claude", kind: "anthropic-api-key", label: "x", secret: KEY_A }) });
    assert.equal(direct.status, 409);
    assert.equal((await direct.json()).code, "subscriptions_only");
  });

  await test("admin enrollment: the real PUT returns the code once, only to the admin", async () => {
    const n = wire.length;
    const added = await run("member-set", { ...F, member: "kabir", role: "user" });
    assert.equal(added.status, 200, added.text);
    enroll = added.json.enrollmentToken;
    assert.match(enroll, /^\S{16,}$/);
    assert.deepEqual(JSON.parse(since(n)[0]!.body), { role: "user" });
    const again = await run("member-set", { ...F, member: "kabir", role: "user" });
    assert.ok(!("enrollmentToken" in again.json), "an active member gets no new code");
    assert.ok(!(await run("team", F)).text.includes(enroll));
  });

  await test("outsiders: a wrong code is refused by the real /auth, with no session and no owner call", async () => {
    const n = wire.length;
    const bad = await run("sign-in", { enrollmentToken: "sau_" + "x".repeat(32) });
    assert.equal(bad.status, 401);
    assert.equal(bad.cookies.length, 0);
    assert.deepEqual(since(n).map(w => [w.path, w.auth]), [["/auth", null]]);
  });

  await test("member sign-in: real /auth with the enrollment code, no owner bearer, opaque HttpOnly cookie", async () => {
    const n = wire.length;
    const signed = await run("sign-in", { enrollmentToken: enroll });
    assert.equal(signed.status, 200, signed.text);
    assert.deepEqual(signed.json, { mode: "member", principal: "user:kabir", key: signed.json.key });
    assert.match(signed.json.key, /^[A-Za-z0-9_-]{43}$/);
    const calls = since(n);
    assert.deepEqual(calls.map(w => w.path), ["/auth", "/factories"]);
    assert.equal(calls[0]!.auth, null);
    const bearer = JSON.parse(calls[0]!.response).token as string;
    assert.equal(calls[1]!.auth, "Bearer " + bearer);
    assert.ok(signed.cookies.every(c => /HttpOnly/.test(c) && /SameSite=Strict/.test(c)));
    assert.ok(!signed.text.includes(bearer) && !signed.cookies.join().includes(bearer));
    kabirCookie = jar(signed.cookies);
    const t = await run("team", F, kabirCookie);
    assert.deepEqual(t.json.viewer, { principal: "user:kabir", role: "user" });
  });

  await test("role limits come from the real host: a User can't act on others' accounts or capacity", async () => {
    const t = await run("team", F, kabirCookie);
    if (skipIfOlder()) return "skip";
    assert.ok(!t.json.accounts.some((a: { source: string }) => a.source === "env" || a.source === "claude-code-login"),
      "a member's TEAM has no env or Claude Code host sign-in row, from the host itself");
    for (const banned of [ENV_VALUE, "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) assert.ok(!t.text.includes(banned), banned);
    assert.ok(!renderAccounts(t.json).includes("accounts-unused"));
    assert.ok(!/accounts-signin|Claude Code sign-in/.test(renderAccounts(t.json)), "a member's page has no sign-in card");
    const owners = t.json.accounts.filter((a: { holder: string }) => a.holder === "user:aakash");
    assert.equal(owners.length, 4, "teammates see the owner's host accounts, but not env entries");
    assert.ok(owners.every((a: { mine: boolean; canRefresh: boolean; canDisconnect: boolean }) => !a.mine && !a.canRefresh && !a.canDisconnect));
    assert.ok(!("claude" in t.json.canAdd), "only the owner gets the host-side Claude hint");
    if (owners.some((a: object) => "usage" in a)) {
      // Usage contract: a Claude row has no usage read for anyone (409 first); the owner's Codex is holder-only (d).
      const claude = await run("account-refresh", { ...F, id: ownerKeyId }, kabirCookie);
      assert.deepEqual([claude.status, claude.json], [409, { error: NO_USAGE_READ, code: "refresh_unsupported" }]);
      const codexId = owners.find((a: { label: string }) => a.label === "host-codex").id;
      const d = await run("account-refresh", { ...F, id: codexId }, kabirCookie);
      assert.deepEqual([d.status, d.json], [FX.refresh.d.status, FX.refresh.d.body], "(d) a member on the owner's Codex");
    } else assert.equal((await run("account-refresh", { ...F, id: ownerKeyId }, kabirCookie)).status, 403, "pre-usage host: holder check");
    assert.equal((await run("account-remove", { ...F, id: ownerKeyId, confirm: ownerKeyId }, kabirCookie)).status, 404);
    assert.equal((await run("capacity", { ...F, capacity: "pooled" }, kabirCookie)).status, 403);
    assert.equal((await run("member-set", { ...F, member: "riya", role: "admin" }, kabirCookie)).status, 403);
  });

  await test("team job: refused off team capacity, then accepted for the member with the pool selected", async () => {
    const off = await run("job", { ...F, agent: "orchestrator", text: "Fix the build" }, kabirCookie);
    assert.equal(off.status, 409);
    assert.equal(off.json.code, "capacity_not_team");
    assert.equal((await run("capacity", { ...F, capacity: "team" })).json.capacity, "team");
    const n = wire.length;
    const job = await run("job", { ...F, agent: "orchestrator", text: "Fix the build" }, kabirCookie);
    assert.deepEqual(job.json, { accepted: true, queued: false });
    assert.deepEqual(jobs.at(-1), { agent: "orchestrator", author: "user:kabir", text: "Fix the build" });
    assert.ok(!ownerTokens().some(t => since(n)[0]!.auth?.includes(t)));
    const unknown = await run("job", { ...F, agent: "nobody", text: "x" }, kabirCookie); // stub runner's 404
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code, "not_found");
  });

  await test("personal subscription: device code only to its holder, dropped when final, quota per window", async () => {
    const start = await run("login-start", { ...F, label: "kabir-plus" }, kabirCookie);
    assert.equal(start.status, 200, start.text);
    assert.equal(start.json.status, "pending");
    assert.equal(start.json.userCode, "ABCD-EFGH");
    assert.equal(start.json.verificationUrl, "https://auth.openai.com/codex/device");
    loginId = start.json.id;
    const peek = await run("login-status", { ...F, id: loginId }); // the owner is not the initiator
    assert.equal(peek.status, 404);
    assert.ok(!peek.text.includes("ABCD-EFGH"));
    assert.ok(!(await run("team", F)).text.includes("ABCD-EFGH"), "settings polling never carries codes");
    A.login.next = { type: "chatgpt", email: EMAIL, plan: "plus", models: ["gpt-x"],
      windows: [{ name: "primary", usedPercent: 18, windowMinutes: 300, resetsAt: 1765650000000 },
        { name: "secondary", usedPercent: null, windowMinutes: null, resetsAt: null }] };
    A.login.finish!(true);
    let status = start.json;
    for (let i = 0; i < 50 && status.status === "pending"; i++) {
      await Bun.sleep(20);
      status = (await run("login-status", { ...F, id: loginId }, kabirCookie)).json;
    }
    assert.equal(status.status, "completed");
    assert.ok(!("userCode" in status) && !("verificationUrl" in status));
    const t = await run("team", F, kabirCookie);
    const sub = t.json.subscriptions.find((s: { label: string }) => s.label === "kabir-plus");
    assert.equal(sub.member, "user:kabir");
    assert.equal(sub.mine, true);
    assert.equal(sub.plan, "plus");
    assert.deepEqual(sub.windows, [{ name: "primary", usedPercent: 18, windowMinutes: 300, resetsAt: 1765650000000 },
      { name: "secondary", usedPercent: null, windowMinutes: null, resetsAt: null }]);
    const refreshed = await run("subscription-refresh", { ...F, id: sub.id }, kabirCookie);
    assert.equal(refreshed.json.id, sub.id);
    // The same sign-in as an account: the member's own, with controls, eligible for their own jobs.
    if (skipIfOlder()) return "skip";
    const mine = t.json.accounts.find((a: { id: string }) => a.id === sub.id);
    assert.deepEqual([mine.source, mine.mine, mine.holder, mine.pool, mine.canRefresh, mine.canDisconnect],
      ["device-login", true, "user:kabir", { eligible: true }, true, true]);
    assert.equal(mine.windows[0].usedPercent, 18);
    const fresh = await run("account-refresh", { ...F, id: sub.id }, kabirCookie);
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal(fresh.json.id, sub.id);
    const ownerView = (await run("team", F)).json.accounts.find((a: { id: string }) => a.id === sub.id);
    assert.deepEqual([ownerView.mine, ownerView.canRefresh], [false, false], "the owner never refreshes a member's sign-in");
    if ("usage" in mine) {
      // (d) Holder only (#1294): the owner can't refresh a member's subscription on either route.
      for (const op of ["account-refresh", "subscription-refresh"]) {
        const r = await run(op, { ...F, id: sub.id });
        assert.deepEqual([r.status, r.json], [403, { error: "Only the account holder can refresh it", code: "forbidden" }], op);
      }
      // The holder's own subscription turned off: 409 not_connected, saying so, until it's on again.
      assert.equal((await run("subscription-toggle", { ...F, id: sub.id, enabled: false }, kabirCookie)).status, 200);
      const off = await run("account-refresh", { ...F, id: sub.id }, kabirCookie);
      assert.deepEqual([off.status, off.json], [409, { error: "This subscription is turned off. Turn it on to check its usage.", code: "not_connected" }]);
      assert.equal((await run("subscription-toggle", { ...F, id: sub.id, enabled: true }, kabirCookie)).status, 200);
      assert.equal((await run("account-refresh", { ...F, id: sub.id }, kabirCookie)).status, 200, "on again: the holder's refresh works");
    } else {
      // Pre-usage host: today's behaviour, pinned. An owner could refresh a member's subscription.
      assert.equal((await run("subscription-refresh", { ...F, id: sub.id })).status, 200);
    }
    const pool = new tc.TeamPool(A.store, { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; },
      limits() { return undefined; }, record() {} });
    const names = (await pool.accounts(kabir)).map((a: { name: string }) => a.name);
    assert.ok(names.length > 0 && names.every((n: string) => n.startsWith(tc.SUB_PREFIX)), "only the member's own subscription");
    assert.ok(!names.some((n: string) => n.startsWith(tc.TEAM_PREFIX)), "API keys are never selected");
    assert.ok(!names.includes("owner-max"), "a member's job never runs on the owner's personal account");
    // Nothing runs: for a stranger the host refuses, and a member reads that they have no account.
    const nothing = async (who: Principal, code: string) => {
      try { assert.deepEqual(await pool.accounts(who), []); }
      catch (e) { assert.equal((e as { code?: string }).code, code, String(e)); }
    };
    await nothing({ kind: "user", id: "mallory" }, "initiator_refused");
    // A supported team job from a member, with zero API keys in this Factory.
    const teamNow = await run("team", F, kabirCookie);
    assert.deepEqual(teamNow.json.credentials, []);
    const job = await run("job", { ...F, agent: "orchestrator", text: "Ship the accounts tab" }, kabirCookie);
    assert.equal(job.status, 200, job.text);
    assert.deepEqual(jobs.at(-1), { agent: "orchestrator", author: "user:kabir", text: "Ship the accounts tab" });
    // Disconnect: confirmation required, then the sign-in is gone and no longer eligible.
    assert.equal((await run("account-remove", { ...F, id: sub.id }, kabirCookie)).status, 400);
    const gone = await run("account-remove", { ...F, id: sub.id, confirm: sub.id }, kabirCookie);
    assert.equal(gone.status, 200, gone.text);
    assert.notEqual(gone.json.state, "connected");
    assert.equal(gone.json.pool.eligible, false);
    assert.ok(!(await run("team", F, kabirCookie)).json.accounts.some((a: { id: string; state: string }) => a.id === sub.id && a.state === "connected"));
    await nothing(kabir, "no_account"); // nothing left to run the member's jobs
  });

  await test("identity isolation: another workspace, another Factory and foreign IDs", async () => {
    const n = wire.length;
    assert.equal((await run("team", F, kabirCookie, beta)).status, 401);
    assert.equal((await run("team", { factory: "other-factory" }, kabirCookie)).status, 403);
    assert.equal(since(n).length, 0, "refused in the bridge before any host call");
    const foreign = await run("account-refresh", { factory: "other-factory", id: ownerKeyId || "acc_0000000000000000" }, "", beta);
    assert.equal(foreign.status, 404, "another Factory's host doesn't know this account");
    assert.equal((await run("team", F, "", beta)).json.status, "unauthorized");
  });

  await test("member browsers never reach the owner's own sessions or controls", async () => {
    let n = wire.length;
    // Owner controls, and fields a teammate's chat op doesn't take, are refused here with no host call.
    for (const op of ["new", "resolve", "stop", "steer", "model", "effort-choice", "branch", "create", "host-stats"])
      assert.equal((await run(op, { session: "s", text: "hi" }, kabirCookie)).status, 403, op);
    for (const [op, extra] of [["directory", { session: "s" }], ["send", { session: "s", text: "hi", files: [] }], ["send", { session: "s", text: "hi", steer: true }]] as const)
      assert.equal((await run(op, extra, kabirCookie)).status, 403, op);
    assert.equal(since(n).length, 0);
    // Teammates chat with agents (task 317). A session of the owner's that is no agent's stays closed to them, by the host.
    const created = await fetch(A.url + "/session", { method: "POST", body: "{}", headers: { authorization: "Bearer " + A.server.ownerToken, "content-type": "application/json" } });
    const own = (await created.json() as { sessionId: string }).sessionId;
    n = wire.length;
    for (const [op, extra] of [["detail", {}], ["events", {}], ["send", { text: "hi", requestKey: "k-1" }], ["queued", {}], ["answer", { id: "q", answer: "yes" }]] as const) {
      const r = await run(op, { session: own, ...extra }, kabirCookie);
      assert.equal(r.status, 403, op);
    }
    assert.ok(since(n).length > 0 && since(n).every(w => w.status === 403 && !ownerTokens().some(t => w.auth?.includes(t))), "asked and refused as the member");
    assert.equal((await run("send", { session: "s", text: "hi" }, kabirCookie)).status, 404);
  });

  await test("logout, forged cookies and member removal never fall back to owner access", async () => {
    const out = await run("sign-out", {}, kabirCookie);
    let n = wire.length;
    for (const c of [kabirCookie, jar(out.cookies), "lxf_mode=member", "lxf_member=forged"]) {
      assert.equal((await run("team", F, c)).status, 401, c);
      assert.notEqual((await run("session", {}, c)).json.mode, "owner");
    }
    assert.equal(since(n).length, 0);
    // Hosts differ on reuse: 0e79f94 keeps the code valid until removal; the follow-up rotates it on
    // each sign-in and lets an admin re-issue. Both must end in a member session, never owner access.
    let again = await run("sign-in", { enrollmentToken: enroll });
    if (again.status === 401) {
      const fresh = await run("member-set", { ...F, member: "kabir", role: "user", reissue: true });
      assert.match(fresh.json.enrollmentToken, /^\S{16,}$/, "an admin can issue a new code");
      assert.notEqual(fresh.json.enrollmentToken, enroll);
      enroll = fresh.json.enrollmentToken;
      again = await run("sign-in", { enrollmentToken: enroll });
      console.log("  (host rotates enrollment codes on use; re-issue path exercised)");
    } else console.log("  (host keeps enrollment codes until removal)");
    assert.equal(again.status, 200, again.text);
    const back = jar(again.cookies);
    assert.equal((await run("team", F, back)).json.viewer.principal, "user:kabir");
    assert.equal((await run("member-remove", { ...F, member: "kabir", confirm: "kabir" })).json.member.status, "removed");
    const gone = await run("team", F, back);
    assert.equal(gone.status, 401);
    assert.match(gone.json.error, /no longer have access/);
    n = wire.length;
    assert.equal((await run("team", F, back)).status, 401);
    assert.equal(since(n).length, 0, "the dropped session is not retried against the host");
    assert.equal((await run("sign-in", { enrollmentToken: enroll })).status, 401, "removal revokes the code");
    const t = await run("team", F);
    assert.ok(t.json.credentials.filter((c: { contributor: string }) => c.contributor === "user:kabir").every((c: { usable: boolean }) => !c.usable));
  });

  await test("redaction across every bridge response, cookie and member wire call", async () => {
    const bearers = wire.filter(w => w.path === "/auth" && w.status === 200).map(w => JSON.parse(w.response).token as string);
    assert.ok(bearers.length >= 2);
    const banned = [KEY_A, KEY_K, SETUP, EMAIL, ENV_VALUE, ...HOST_KEYS, ...Object.values(OBS_TOKENS), ...ownerTokens(), ...bearers];
    const codes = outputs.filter(o => o.op === "member-set").flatMap(o => JSON.parse(o.text).enrollmentToken ?? []);
    assert.ok(codes.length >= 1);
    for (const o of outputs) {
      const all = o.text + o.cookies.join();
      for (const s of banned) assert.ok(!all.includes(s), o.op + " leaked a secret");
      if (o.op !== "member-set") for (const code of codes) assert.ok(!all.includes(code), o.op + " leaked an enrollment code");
    }
    const codeOps = outputs.filter(o => o.text.includes("ABCD-EFGH")).map(o => o.op);
    assert.ok(codeOps.every(op => op === "login-start" || op === "login-status"));
    for (const w of wire) if (w.auth && bearers.some(b => w.auth === "Bearer " + b))
      assert.ok(!ownerTokens().some(t => w.auth!.includes(t)));
    for (const w of wire) for (const s of [KEY_A, KEY_K, ENV_VALUE, ...HOST_KEYS]) assert.ok(!w.response.includes(s), w.path);
  });
  // Image drop (#426): the composer's encoded attachments go through the real bridge `send` to the
  // real host `/images`, then to isolated fake Claude Code and Codex engines (AutoEngine with
  // recording adapters). Synthetic bytes only.
  for (const engine of ["claude", "codex"] as const) await test(engine + " engine: two dropped images reach that turn only, also when queued", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const JPEG = Buffer.from("ffd8ffd9", "hex").toString("base64");
    const images = [{ mediaType: "image/png", data: PNG }, { mediaType: "image/jpeg", data: JPEG }];
    const printed: string[] = [];
    const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    for (const k of ["log", "error", "warn", "info"] as const)
      console[k] = (...a: unknown[]) => { printed.push(a.map(String).join(" ")); };
    type Turn = { session: string; prompt: string; images: { mediaType: string; data: string }[] };
    const turns: Turn[] = [];
    let hold: Promise<void> | null = null, entered = () => {}, release = () => {};
    const ledger = new core.Ledger(":memory:");
    const server = new HarnessServer({
      owner, ledger, broker: new core.CapabilityBroker({}),
      makeLoop: (sessionId: string, l: unknown, b: unknown, awaitApproval: unknown) => new core.AgentLoop({
        ledger: l, tools: [], broker: b, sessionId, agent: { kind: "agent", id: "main" }, onApprovalNeeded: awaitApproval,
        workspaces: new core.WorkspaceManager("none", async () => { throw new Error("unexpected file access"); }),
        provider: new core.AutoEngine({
          owner: owner.id, cwd: TMP, route: { preferred: engine, only: engine },
          pool: { accounts: async () => [{ name: engine + "-test", provider: engine, tags: [] }], limits: () => undefined, record() {} },
          adapters: { [engine]: { async run(t: { prompt: string; images?: Turn["images"]; text: (v: string) => void }) {
            turns.push({ session: sessionId, prompt: t.prompt, images: t.images ?? [] });
            if (hold) { const wait = hold; hold = null; entered(); await wait; }
            t.text("ok");
            return { outcome: "end", session: "native-" + turns.length };
          } } },
        }),
      }),
    });
    const { url } = server.start();
    const project = projects(JSON.stringify({ Images: "/fixtures/images-" + engine }))[0];
    async function send(op: string, extra: Record<string, unknown>) {
      const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
        method: "POST", body: JSON.stringify({ op, project: project.id, ...extra }),
        headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
      }), connect, async () => ({ base: url, token: server.ownerToken as string }), () => [project], transport, store);
      const text = await res.text();
      outputs.push({ op: "image-" + op, text, cookies: res.headers.getSetCookie() });
      return { status: res.status, text, json: text ? JSON.parse(text) : null };
    }
    const settle = async (n: number) => { for (let i = 0; i < 200 && turns.length < n; i++) await Bun.sleep(5); };
    try {
      const one = (await send("new", {})).json.sessionId as string, other = (await send("new", {})).json.sessionId as string;
      assert.ok(one && other && one !== other);
      const before = wire.length;
      // Plain turn on the target session, then the image turn: the exact bytes and caption in order.
      assert.equal((await send("send", { session: one, stream: "main", text: "warm up" })).status, 200);
      await settle(1);
      const sent = await send("send", { session: one, stream: "main", text: "compare these two", images });
      assert.equal(sent.status, 200, sent.text);
      await settle(2);
      const posted = since(before).filter(w => w.path === "/session/" + one + "/images");
      assert.equal(posted.length, 1, "exactly one host /images call");
      assert.deepEqual(JSON.parse(posted[0].body), { text: "compare these two", images });
      // Queued: hold the next turn open, then drop two more while busy.
      hold = new Promise<void>(r => { release = r; });
      const entering = new Promise<void>(r => { entered = r; });
      assert.equal((await send("send", { session: one, stream: "main", text: "long job" })).status, 200);
      await entering;
      const queued = await send("send", { session: one, stream: "main", text: "queued caption", images: [...images].reverse() });
      assert.equal(queued.status, 200, queued.text);
      assert.equal(queued.json.queued, true, "the host queued the image turn while busy");
      release();
      await settle(4);
      await Bun.sleep(20);
      const mine = turns.filter(t => t.session === one);
      assert.deepEqual(mine.map(t => t.images.length), [0, 2, 0, 2], "images ride only on their own turns");
      const [, first, , later] = mine;
      assert.deepEqual(first.images, images);
      assert.ok(first.prompt.includes("compare these two"));
      assert.deepEqual(later.images, [...images].reverse());
      assert.ok(later.prompt.includes("queued caption") && !later.prompt.includes(PNG));
      // What the engine itself would send, through the adapters' own encoders (claude.ts, codex.ts).
      if (engine === "claude") assert.deepEqual(providers.claudeUserContent(first.prompt, first.images).slice(0, 2), [
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG } },
      ]);
      else assert.deepEqual(providers.codexTurnInput(first.prompt, first.images).slice(1), [
        { type: "image", url: "data:image/png;base64," + PNG }, { type: "image", url: "data:image/jpeg;base64," + JPEG },
      ]);
      // Isolation and leakage: the other session got nothing; no log, ledger, activity or reply carries the bytes.
      assert.equal(turns.filter(t => t.session === other).length, 0);
      const activity = JSON.stringify([ledger.events(one), ledger.events(other)]);
      assert.ok(activity.includes("compare these two") && activity.includes("queued caption"));
      const detail = await send("detail", { session: one, stream: "main" });
      assert.equal(detail.status, 200);
      for (const data of [PNG, JPEG]) {
        assert.ok(!activity.includes(data), "ledger activity carries image bytes");
        assert.ok(!printed.some(line => line.includes(data)), "a log line carries image bytes");
        assert.ok(!outputs.some(o => o.text.includes(data)), "a bridge reply carries image bytes");
        assert.ok(!wire.some(w => w.response.includes(data)), "a host response carries image bytes");
      }
      // Bad input never reaches the host's /images (the bridge only reads the session first).
      const n = wire.length;
      assert.equal((await send("send", { session: one, stream: "main", text: "x", images: Array(5).fill(images[0]) })).status, 400);
      assert.equal((await send("send", { session: one, stream: "main", text: "x", images: [{ mediaType: "application/pdf", data: PNG }] })).status, 400);
      assert.deepEqual(since(n).filter(w => w.method !== "GET").map(w => w.path), []);
    } finally {
      release();
      Object.assign(console, saved);
      server.stop();
      ledger.close();
    }
  });
} finally {
  for (const stop of stops) stop();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}
