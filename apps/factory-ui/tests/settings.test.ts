import assert from "node:assert/strict";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { account as decodeAccount, login, team } from "../lib/settings";

async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }

// Synthetic hosts only. No real provider, credential or network.
const [alpha, beta] = projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta" }));
const OWNER_A = "owner_alpha_fixture", OWNER_B = "owner_beta_fixture";
const MEMBER = "member_bearer_fixture_kabir_0001";
const ENROLL = "enroll-once-fixture-1234";
const SECRET = "sk-test-FAKE-team-key-000000000000";
const hosts = new Map([[alpha.id, { base: "http://127.0.0.1:4101", token: OWNER_A }], [beta.id, { base: "http://127.0.0.1:4102", token: OWNER_B }]]);
let base = { [alpha.id]: "http://127.0.0.1:4101" } as Record<string, string>;
const lookup = async (p: { id: string }) => ({ ...hosts.get(p.id)!, base: base[p.id] ?? hosts.get(p.id)!.base });

type Call = { url: string; method: string; auth: string | null; body?: unknown; search: string };
const calls: Call[] = [];
let memberValid = true;
const credentialRow = (extra = {}) => ({ id: "tc_kabir1", provider: "claude", kind: "anthropic-api-key", label: "kabir-team",
  contributor: "user:kabir", enabled: true, status: "active", usable: true, canManage: true, secret: SECRET,
  prefix: "sk-test", hash: "abc", keyPath: "/private/key", ...extra });
const teamPayload = (viewer: { principal: string; role: string }) => ({
  factory: "software-factory", viewer, settings: { capacity: "team", revision: 2 },
  members: [{ principal: "user:aakash", role: "owner", status: "active" }, { principal: "user:kabir", role: "user", status: "active", email: "k@x" }],
  credentials: [credentialRow({ canManage: viewer.role !== "user" || viewer.principal === "user:kabir" }),
    { ...credentialRow(), id: "tc_aakash1", label: "team-key", contributor: "user:aakash", canManage: viewer.role !== "user" },
    { ...credentialRow(), id: "tc_gone", label: "old", contributor: "user:left", usable: false }],
  subscriptions: [{ id: "ms_1", member: "user:kabir", provider: "codex", label: "kabir-plus", status: "active", enabled: true,
    mine: viewer.principal === "user:kabir", canManage: true, plan: "plus", authJson: "{secret}", userCode: "LEAK-CODE",
    windows: [{ name: "primary", usedPercent: 18, windowMinutes: 300, resetsAt: 1765650000000 }, { name: "secondary", usedPercent: null, windowMinutes: 10080, resetsAt: null }],
    models: ["gpt-6.3-astra"] }],
  models: [{ provider: "codex", id: "gpt-6.3-astra", default: true, available: true, sources: ["ms_1"] },
    { provider: "claude", id: "claude-opus-5-5", default: false, available: false, sources: [] }],
  agents: [{ name: "orchestrator", description: "Coordinates" }],
  // Accounts (#383 contract). Extra fields stand in for host-side material the bridge must drop.
  accounts: [
    { id: "acc_00000000000000a1", provider: "claude", label: "work", holder: "user:aakash", mine: viewer.role === "owner", source: "setup-token",
      state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: viewer.role === "owner",
      windows: [{ name: "observed", usedPercent: 37, windowMinutes: null, resetsAt: 1765650000000 }], checkedAt: 1765640000000,
      tokenPath: "/private/claude/work", secret: SECRET, email: "k@x" },
    { id: "env_claude_1", provider: "claude", label: "ANTHROPIC env", holder: "user:aakash", mine: viewer.role === "owner", source: "env",
      state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" },
      canDisconnect: false, canRefresh: false, windows: null, checkedAt: null, value: SECRET,
      env: { where: "file", file: "/home/owner/project/.env", loaded: true, value: SECRET }, hint: "API keys are not used." },
    { id: "env_codex_2", provider: "codex", label: "OPENAI_API_KEY", holder: "user:aakash", mine: true, source: "env", state: "unavailable",
      reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false, canRefresh: false,
      windows: null, checkedAt: null, env: { where: "file", file: ".env.local", loaded: false } },
    { id: "sub_kabir1", provider: "codex", label: "kabir-plus", holder: "user:kabir", mine: viewer.principal === "user:kabir", source: "device-login",
      state: "connected", pool: { eligible: true }, canDisconnect: viewer.principal === "user:kabir", canRefresh: viewer.principal === "user:kabir",
      windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: 1765650000000 }], checkedAt: "2026-12-13T22:00:00.000Z", authJson: "{secret}" },
    // #1147 usage fields, plus host-side extras the bridge must drop (a provider message, raw payloads).
    usageRow(viewer.role === "owner"),
  ],
  canAdd: viewer.role === "owner" ? { claude: { method: "cli", hint: "claude setup-token, then loxomi accounts enroll <name> on the host",
    steps: [{ text: "Run this and sign in.", command: "claude setup-token", token: SECRET }, { text: "Then enroll on the host." }, { command: "orphan command" }] },
    codex: { method: "device" } } : { codex: { method: "device" } },
});
const usageRow = (mine: boolean) => ({ id: "acc_00000000000000c1", provider: "codex", label: "codex-local", holder: "user:aakash", mine,
  source: "codex-login", state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: mine,
  windows: [{ name: "primary", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: 1765650000000, raw: { secret: SECRET }, limitReached: 1 },
    { name: "secondary", usedPercent: 100, windowMinutes: 10080, resetsAt: 1765900000000, limitReached: true }],
  checkedAt: "2026-12-13T22:00:00.000Z", usage: "reported", stale: true, checking: true,
  lastCheck: { at: "2026-12-13T22:01:00.000Z", ok: false, code: "rate_limited", message: "provider says: " + SECRET }, probe: { body: SECRET } });
const accountRow = (id: string) => ({ id, provider: "codex", label: "kabir-plus", holder: "user:kabir", mine: true, source: "device-login",
  state: "connected", pool: { eligible: true }, canDisconnect: true, canRefresh: true,
  windows: [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: null }], checkedAt: 1765640000000, authJson: "{secret}" });

async function transport(url: string, init: RequestInit) {
  const req = new Request(url, init);
  const u = new URL(req.url), path = u.pathname, method = req.method, auth = req.headers.get("authorization");
  const body = ["POST", "PATCH", "PUT"].includes(method) ? await req.json() : undefined;
  calls.push({ url: u.origin + path, method, auth, body, search: u.search });
  const ok = (v: unknown, status = 200) => Response.json(v, { status });
  const err = (status: number, code: string, error = code) => Response.json({ error, code }, { status });
  if (path === "/auth") {
    if (auth) return err(400, "invalid");
    return (body as { identityToken: string }).identityToken === ENROLL
      ? ok({ token: MEMBER, principal: "user:kabir", expiresAt: Date.now() + 3600_000 })
      : err(401, "unauthenticated", "bad token " + (body as { identityToken: string }).identityToken);
  }
  const who = auth === "Bearer " + OWNER_A || auth === "Bearer " + OWNER_B ? "owner"
    : auth === "Bearer " + MEMBER && memberValid ? "kabir" : auth === "Bearer outsider" ? "outsider" : null;
  if (!who) return err(401, "unauthenticated");
  if (u.port === "4104") return new Response("Not found", { status: 404 });
  if (path === "/factories") return who === "outsider" ? ok({ factories: [] }) : ok({ factories: [{ id: "software-factory", role: who === "owner" ? "owner" : "user" }] });
  if (!path.startsWith("/factories/software-factory/")) return path.startsWith("/factories/") ? err(404, "factory_not_found") : ok({ sessions: [] });
  if (who === "outsider") return err(404, "factory_not_found");
  const viewer = who === "owner" ? { principal: "user:aakash", role: "owner" } : { principal: "user:kabir", role: "user" };
  const rest = path.slice("/factories/software-factory".length);
  if (rest === "/team") return ok(teamPayload(viewer));
  if (rest === "/accounts/acc_00000000000000a1/refresh" && method === "POST") return who === "owner" ? ok({ account: { ...accountRow("acc_00000000000000a1"), provider: "claude" } }) : err(403, "forbidden");
  // #1294: a Claude row has no usage read; the host refuses Refresh with a typed 409.
  if (rest === "/accounts/acc_00000000000000a9/refresh" && method === "POST")
    return err(409, "refresh_unsupported", "This account doesn't report usage on request. Figures appear here if a run reports them.");
  if (rest === "/accounts/acc_00000000000000c1/refresh" && method === "POST") return who === "owner" ? ok({ account: usageRow(true) }) : err(403, "forbidden", "Only the account holder can refresh it");
  if (rest === "/accounts/sub_kabir1/refresh" && method === "POST") return who === "kabir" ? ok({ account: accountRow("sub_kabir1") }) : err(403, "forbidden", "Only the holder can refresh this.");
  if (rest === "/accounts/sub_kabir1" && method === "DELETE") return ok({ account: { ...accountRow("sub_kabir1"), state: "unavailable", reason: "removed", canDisconnect: false } });
  if (rest === "/accounts/acc_00000000000000a1" && method === "DELETE") return err(409, "managed_on_host", "Managed on the host.");
  if (rest === "/credentials" && method === "POST") {
    const b = body as { label: string; secret: string };
    if (b.label === "echo") return err(400, "invalid", "rejected " + b.secret);
    return ok({ credential: credentialRow({ id: "tc_new", label: b.label }) }, 201);
  }
  if (rest === "/credentials/tc_aakash1" && who !== "owner") return err(403, "forbidden", "Only the contributor or an admin can change this key.");
  if (rest.startsWith("/credentials/tc_")) {
    const id = rest.split("/")[2];
    return ok({ credential: credentialRow({ id, status: method === "DELETE" ? "withdrawn" : "active", enabled: (body as { enabled?: boolean })?.enabled ?? true }) });
  }
  if (rest === "/credentials/other_factory_id") return err(404, "not_found");
  if (rest === "/members/kabir" && method === "PUT") return who === "owner" ? ok({ member: { principal: "user:kabir", role: "user", status: "active" }, enrollmentToken: ENROLL }) : err(403, "forbidden");
  if (rest.startsWith("/members/") && method === "PUT") return who === "owner"
    ? ok({ member: { principal: "user:" + decodeURIComponent(rest.slice(9)).replace(/^user:/, ""), role: "user", status: "active" } }) : err(403, "forbidden");
  if (rest === "/subscriptions/logins" && method === "POST")
    return ok({ login: { id: "lg_1", status: "pending", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", expiresAt: Date.now() + 900_000, secret: "x" } }, 202);
  if (rest === "/subscriptions/logins/lg_evil") return ok({ login: { id: "lg_evil", status: "pending", verificationUrl: "https://evil.example/device", userCode: "ABCD-EFGH", expiresAt: null } });
  if (rest === "/subscriptions/logins/lg_1") return ok({ login: { id: "lg_1", status: method === "DELETE" ? "cancelled" : "completed", verificationUrl: "https://auth.openai.com/x", userCode: "ABCD-EFGH", expiresAt: null } });
  if (rest === "/jobs") return ok({ queued: true, position: 2 }, 202);
  if (rest === "/settings") return who === "owner" ? ok({ settings: { capacity: (body as { capacity: string }).capacity } }) : err(403, "forbidden");
  return err(404, "not_found");
}

const connect = () => { throw new Error("no sockets in settings tests"); };
let store = new Sessions();
async function run(op: string, extra: Record<string, unknown> = {}, cookie = "") {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project: alpha.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  }), connect, lookup, () => [alpha, beta], transport, store);
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null, cookies: res.headers.getSetCookie() };
}
const last = () => calls[calls.length - 1];
const jar = (setCookies: string[]) => setCookies.map(c => c.split(";")[0]).join("; ");
// A member browser session through the real sign-in path (enrollment code, no owner bearer).
const memberCookie = async () => jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);

await test("owner team view is allowlisted: no secret, prefix, hash, path, email, auth material or codes", async () => {
  const r = await run("team", { factory: "software-factory" });
  assert.equal(r.status, 200);
  assert.equal(last().auth, "Bearer " + OWNER_A);
  for (const leak of [SECRET, "sk-test", "keyPath", "/private/key", "hash", "authJson", "LEAK-CODE", "k@x", OWNER_A]) assert.ok(!r.text.includes(leak), leak);
  assert.equal(r.json.viewer.role, "owner");
  assert.deepEqual(r.json.subscriptions[0].windows[1], { name: "secondary", usedPercent: null, windowMinutes: 10080, resetsAt: null });
  assert.equal(r.json.credentials.find((c: { id: string }) => c.id === "tc_gone").usable, false);
});

await test("team view carries accounts and canAdd through the allowlist, with no paths, values or auth material", async () => {
  const r = await run("team", { factory: "software-factory" });
  assert.equal(r.status, 200);
  for (const leak of [SECRET, "tokenPath", "/private/claude", "authJson", "k@x", "value"]) assert.ok(!r.text.includes(leak), leak);
  const [work, env] = r.json.accounts;
  const codex = r.json.accounts.find((x: { id: string }) => x.id === "sub_kabir1");
  assert.deepEqual(work, { id: "acc_00000000000000a1", provider: "claude", label: "work", holder: "user:aakash", mine: true, source: "setup-token",
    state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: true,
    windows: [{ name: "observed", usedPercent: 37, windowMinutes: null, resetsAt: 1765650000000 }], checkedAt: 1765640000000 });
  assert.deepEqual([env.state, env.reason, env.pool, env.windows], ["unavailable", "not_used_by_agents", { eligible: false, reason: "not_used_by_agents" }, null]);
  assert.deepEqual([env.env, env.hint], [{ where: "file", loaded: true }, "API keys are not used."], "a path is dropped, never a value");
  assert.deepEqual(r.json.accounts.find((x: { id: string }) => x.id === "env_codex_2").env, { where: "file", file: ".env.local", loaded: false });
  assert.ok(!r.text.includes("/home/owner"));
  assert.equal(codex.windows[0].usedPercent, 0, "0% stays 0");
  assert.equal(codex.checkedAt, Date.parse("2026-12-13T22:00:00.000Z"));
  assert.deepEqual(r.json.canAdd, { claude: { method: "cli", hint: "claude setup-token, then loxomi accounts enroll <name> on the host",
    steps: [{ text: "Run this and sign in.", command: "claude setup-token" }, { text: "Then enroll on the host." }] }, codex: { method: "device" } },
    "steps keep only text and command; a step without text is dropped");
  // Older hosts: no accounts field reads as null, not as "none".
  assert.equal(team({ factory: "f", viewer: { principal: "user:a", role: "owner" } }).accounts, null);
  assert.deepEqual(team({ factory: "f", viewer: { principal: "user:a", role: "owner" }, accounts: [] }).accounts, []);
});

await test("#1147 usage fields cross the allowlist exactly: usage, lastCheck code, checking, stale, window kind, limitReached; provider text and raw payloads dropped", async () => {
  const r = await run("team", { factory: "software-factory" });
  const c = r.json.accounts.find((x: { id: string }) => x.id === "acc_00000000000000c1");
  assert.deepEqual(c, { id: "acc_00000000000000c1", provider: "codex", label: "codex-local", holder: "user:aakash", mine: true, source: "codex-login",
    state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: true,
    windows: [{ name: "primary", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: 1765650000000 },
      { name: "secondary", usedPercent: 100, windowMinutes: 10080, resetsAt: 1765900000000, limitReached: true }],
    checkedAt: Date.parse("2026-12-13T22:00:00.000Z"), usage: "reported",
    lastCheck: { at: Date.parse("2026-12-13T22:01:00.000Z"), ok: false, code: "rate_limited" }, checking: true, stale: true });
  for (const leak of [SECRET, "provider says", "probe", "raw"]) assert.ok(!r.text.includes(leak), leak);
  // Anything not exactly typed is dropped, never guessed.
  const odd = team({ factory: "f", viewer: { principal: "user:a", role: "owner" }, accounts: [{ ...usageRow(true), usage: "maybe", checking: "yes", stale: "true",
    lastCheck: { at: "later", ok: "no", code: "rate_limited" }, windows: [{ name: "w", kind: "Seven Day!", usedPercent: 5, windowMinutes: 300, resetsAt: null, limitReached: "true" }] }] }).accounts![0];
  assert.deepEqual([odd.usage, odd.checking, odd.stale, odd.lastCheck, odd.windows![0].kind, odd.windows![0].limitReached], [undefined, undefined, undefined, undefined, undefined, undefined]);
  const unknownCode = team({ factory: "f", viewer: { principal: "user:a", role: "owner" }, accounts: [{ ...usageRow(true), lastCheck: { at: null, ok: false, code: "provider_x" } }] }).accounts![0];
  assert.deepEqual(unknownCode.lastCheck, { at: null, ok: false });
  assert.equal("stale" in team({ factory: "f", viewer: { principal: "user:a", role: "owner" }, accounts: [{ ...usageRow(true), stale: undefined }] }).accounts![0], false,
    "no stale field means the host didn't say, not false");
  // Members see the owner's usage, without controls or the owner-only steps.
  const member = await run("team", { factory: "software-factory" }, await memberCookie());
  const theirs = member.json.accounts.find((x: { id: string }) => x.id === "acc_00000000000000c1");
  assert.deepEqual([theirs.mine, theirs.canRefresh, theirs.canDisconnect, theirs.windows.length, theirs.lastCheck.code], [false, false, false, 2, "rate_limited"]);
  assert.deepEqual(member.json.canAdd, { codex: { method: "device" } });
});

await test("#1867 team reads: open: true → GET …/team?open=1, passive: true → ?passive=1, neither → no query; any other value is dropped, never forwarded", async () => {
  const url = "http://127.0.0.1:4101/factories/software-factory/team";
  const plain = await run("team", { factory: "software-factory" });
  assert.equal(plain.status, 200);
  assert.deepEqual([last().method, last().url, last().search], ["GET", url, ""]);
  const open = await run("team", { factory: "software-factory", open: true });
  assert.deepEqual([open.status, last().method, last().url, last().search], [200, "GET", url, "?open=1"]);
  const passive = await run("team", { factory: "software-factory", passive: true });
  assert.deepEqual([passive.status, last().search], [200, "?passive=1"]);
  assert.equal(passive.text, plain.text, "the same allowlisted view either way");
  assert.equal((await run("team", { factory: "software-factory", open: true, passive: true })).status, 200);
  assert.equal(last().search, "?open=1", "both: the open wins, and only one query goes");
  for (const value of [false, "1", 1, "true", null, {}]) {
    for (const flag of ["open", "passive"]) {
      const r = await run("team", { factory: "software-factory", [flag]: value });
      assert.deepEqual([r.status, last().search], [200, ""], flag + "=" + JSON.stringify(value) + " is dropped: a plain read");
    }
  }
  // A member session forwards them the same way, on the member's own bearer; still no ids.
  const cookie = await memberCookie();
  assert.equal((await run("team", { factory: "software-factory", open: true }, cookie)).status, 200);
  assert.deepEqual([last().auth, last().search], ["Bearer " + MEMBER, "?open=1"]);
  assert.equal((await run("team", { factory: "software-factory", passive: true }, cookie)).status, 200);
  assert.equal(last().search, "?passive=1");
  assert.equal((await run("team", { factory: "software-factory", open: true, id: "acc_00000000000000c1" }, cookie)).status, 400, "no account ids on a team read");
});

await test("account-refresh is unchanged: POST {} on the scoped route, the updated account back through the allowlist, holder-only", async () => {
  calls.length = 0;
  const r = await run("account-refresh", { factory: "software-factory", id: "acc_00000000000000c1" });
  assert.equal(r.status, 200, r.text);
  assert.equal(calls.length, 1, "one request, no retry or polling in the bridge");
  assert.deepEqual([last().method, last().url, last().body, last().auth], ["POST", "http://127.0.0.1:4101/factories/software-factory/accounts/acc_00000000000000c1/refresh", {}, "Bearer " + OWNER_A]);
  assert.deepEqual([r.json.id, r.json.checking, r.json.lastCheck, r.json.windows[0].kind], ["acc_00000000000000c1", true,
    { at: Date.parse("2026-12-13T22:01:00.000Z"), ok: false, code: "rate_limited" }, "five_hour"]);
  for (const leak of [SECRET, "provider says", "probe"]) assert.ok(!r.text.includes(leak), leak);
  const cookie = await memberCookie();
  const denied = await run("account-refresh", { factory: "software-factory", id: "acc_00000000000000c1" }, cookie);
  assert.equal(denied.status, 403);
  assert.equal(last().auth, "Bearer " + MEMBER, "a member's refresh never uses the owner token");
  // #1294: a refused Refresh reaches the page as the host's typed error, unchanged, with nothing retried.
  calls.length = 0;
  const refused = await run("account-refresh", { factory: "software-factory", id: "acc_00000000000000a9" });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { error: "This account doesn't report usage on request. Figures appear here if a run reports them.", code: "refresh_unsupported" });
  assert.equal(calls.length, 1);
});

await test("Settings collects no secrets: adding API keys or setup tokens is refused before the host", async () => {
  calls.length = 0;
  for (const kind of ["anthropic-api-key", "claude-setup-token"]) {
    const r = await run("credential-add", { factory: "software-factory", provider: "claude", kind, label: "ok", secret: SECRET, consent: true });
    assert.equal(r.status, 400);
    assert.ok(!r.text.includes(SECRET));
  }
  assert.equal((await run("account-add", { factory: "software-factory", provider: "claude", label: "x", token: SECRET })).status, 400);
  assert.equal((await run("team", { factory: "software-factory", role: "admin" })).status, 400);
  assert.equal(calls.length, 0);
});

await test("account refresh and disconnect hit the scoped routes, need confirmation and pass host refusals through", async () => {
  calls.length = 0;
  const r = await run("account-refresh", { factory: "software-factory", id: "acc_00000000000000a1" });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([last().method, last().url, last().body], ["POST", "http://127.0.0.1:4101/factories/software-factory/accounts/acc_00000000000000a1/refresh", {}]);
  assert.ok(!r.text.includes("authJson"));
  assert.equal((await run("account-remove", { factory: "software-factory", id: "sub_kabir1" })).status, 400, "confirmation required");
  assert.equal((await run("account-remove", { factory: "software-factory", id: "sub_kabir1", confirm: "other" })).status, 400);
  const n = calls.length;
  const gone = await run("account-remove", { factory: "software-factory", id: "sub_kabir1", confirm: "sub_kabir1" });
  assert.equal(gone.status, 200);
  assert.equal(calls.length, n + 1);
  assert.deepEqual([last().method, last().url], ["DELETE", "http://127.0.0.1:4101/factories/software-factory/accounts/sub_kabir1"]);
  assert.equal(gone.json.reason, "removed");
  const host = await run("account-remove", { factory: "software-factory", id: "acc_00000000000000a1", confirm: "acc_00000000000000a1" });
  assert.equal(host.status, 409);
  assert.match(host.text, /Managed on the host/);
  // Task 343: canDelete and lastRunnable only as an explicit true, and lastRunnable never alone.
  const flags = (extra: object) => { const a = decodeAccount({ ...accountRow("acc_00000000000000a1"), ...extra })!; return [a.canDelete, a.lastRunnable]; };
  assert.deepEqual([flags({}), flags({ canDelete: true }), flags({ canDelete: true, lastRunnable: true }), flags({ canDelete: "yes" }), flags({ lastRunnable: true })],
    [[undefined, undefined], [true, undefined], [true, true], [undefined, undefined], [undefined, undefined]]);
  for (const extra of [{ holder: "user:aakash" }, { secret: SECRET }]) {
    const m = calls.length;
    assert.equal((await run("account-refresh", { factory: "software-factory", id: "sub_kabir1", ...extra })).status, 400);
    assert.equal(calls.length, m);
  }
  assert.equal((await run("account-refresh", { factory: "software-factory", id: "../team" })).status, 400);
});

await test("toggle, withdraw and remove use PATCH and DELETE on the scoped id and require confirmation", async () => {
  calls.length = 0;
  assert.equal((await run("credential-toggle", { factory: "software-factory", id: "tc_kabir1", enabled: false })).json.enabled, false);
  assert.deepEqual([last().method, last().body], ["PATCH", { enabled: false }]);
  assert.equal((await run("credential-remove", { factory: "software-factory", id: "tc_kabir1" })).status, 400);
  const removed = await run("credential-remove", { factory: "software-factory", id: "tc_kabir1", confirm: "tc_kabir1" });
  assert.equal(removed.json.status, "withdrawn");
  assert.equal(last().method, "DELETE");
  assert.equal((await run("credential-toggle", { factory: "software-factory", id: "other_factory_id", enabled: true })).status, 404);
});

await test("outsiders and missing routes get explicit states, not empty data", async () => {
  const outsiderHost = new Map(hosts);
  hosts.set(alpha.id, { base: "http://127.0.0.1:4101", token: "outsider" });
  try {
    const r = await run("team", { factory: "software-factory" });
    assert.equal(r.json.status, "unauthorized");
    assert.equal((await run("factories")).json.factories.length, 0);
  } finally { hosts.set(alpha.id, outsiderHost.get(alpha.id)!); }
  assert.equal((await run("team", { factory: "nope" })).json.status, "unauthorized");
  base = { [alpha.id]: "http://127.0.0.1:4104" };
  try {
    assert.equal((await run("factories")).json.status, "unsupported");
    assert.equal((await run("team", { factory: "software-factory" })).json.status, "unsupported");
  } finally { base = {}; }
});

await test("member sign-in exchanges the enrollment code without the owner bearer and sets only opaque HttpOnly cookies", async () => {
  store = new Sessions(); calls.length = 0;
  const bad = await run("sign-in", { enrollmentToken: "wrong-code-0000" });
  assert.equal(bad.status, 401);
  assert.ok(!bad.text.includes("wrong-code-0000"));
  const r = await run("sign-in", { enrollmentToken: ENROLL });
  assert.equal(r.status, 200);
  const auth = calls.find(c => c.url.endsWith("/auth"))!;
  assert.equal(auth.auth, null);
  assert.ok(!r.text.includes(MEMBER) && !r.text.includes(ENROLL));
  assert.equal(r.cookies.length, 3);
  assert.match(r.cookies[2], /^lxf_owner_3410=; .*Max-Age=0$/, "a teammate's browser keeps no owner key");
  for (const c of r.cookies) { assert.match(c, /HttpOnly/); assert.match(c, /SameSite=Strict/); assert.match(c, /Path=\/api\/factory/); assert.ok(!c.includes(MEMBER)); }
  const cookie = jar(r.cookies);
  assert.equal((await run("session", {}, cookie)).json.mode, "member");
  calls.length = 0;
  const t = await run("team", { factory: "software-factory" }, cookie);
  assert.equal(t.json.viewer.principal, "user:kabir");
  assert.equal(t.json.viewer.role, "user");
  assert.ok(calls.every(c => c.auth === "Bearer " + MEMBER));
  assert.ok(!t.text.includes(MEMBER));
});

await test("member browsers never reach owner routes, streams, other workspaces or other Factories", async () => {
  store = new Sessions();
  const cookie = jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);
  calls.length = 0;
  for (const op of ["new", "create", "configure", "stop", "steer", "branch", "merge", "model", "effort", "session-effort", "effort-choice", "resolve", "approvals", "approval-decide", "monitors", "host-stats"])
    assert.equal((await run(op, { session: "s", text: "hi" }, cookie)).status, 403, op);
  const other = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST",
    body: JSON.stringify({ op: "team", project: beta.id, factory: "software-factory" }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", cookie } }),
  connect, lookup, () => [alpha, beta], transport, store);
  assert.equal(other.status, 401);
  assert.equal((await run("team", { factory: "other-factory" }, cookie)).status, 403);
  assert.equal(calls.length, 0, "no host call, and never with an owner token");
  const denied = await run("credential-toggle", { factory: "software-factory", id: "tc_aakash1", enabled: false }, cookie);
  assert.equal(denied.status, 403);
  assert.equal(last().auth, "Bearer " + MEMBER);
  assert.equal((await run("member-set", { factory: "software-factory", member: "kabir", role: "admin" }, cookie)).status, 403);
  assert.equal((await run("capacity", { factory: "software-factory", capacity: "pooled" }, cookie)).status, 403);
  // Accounts: members act on their own with their own bearer; the host refuses anything else.
  const own = await run("account-refresh", { factory: "software-factory", id: "sub_kabir1" }, cookie);
  assert.equal(own.status, 200);
  assert.equal(last().auth, "Bearer " + MEMBER);
  assert.equal((await run("account-refresh", { factory: "software-factory", id: "acc_00000000000000a1" }, cookie)).status, 403);
  assert.equal(last().auth, "Bearer " + MEMBER, "never retried with the owner token");
  const view = await run("team", { factory: "software-factory" }, cookie);
  const theirs = view.json.accounts.filter((x: { mine: boolean }) => !x.mine);
  assert.ok(theirs.length && theirs.every((x: { canRefresh: boolean; canDisconnect: boolean }) => !x.canRefresh && !x.canDisconnect));
  assert.deepEqual(view.json.canAdd, { codex: { method: "device" } });
});

await test("sign-out, expired, unknown or revoked sessions and host restarts never fall back to owner access", async () => {
  store = new Sessions();
  const cookie = jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);
  const out = await run("sign-out", {}, cookie);
  assert.match(out.cookies.join(), /lxf_member=; .*Max-Age=0/);
  calls.length = 0;
  for (const c of [cookie, jar(out.cookies), "lxf_mode=member", "lxf_member=forged"]) {
    const r = await run("team", { factory: "software-factory" }, c);
    assert.equal(r.status, 401, c);
    assert.equal((await run("directory", {}, c)).status, 401);
    assert.notEqual((await run("session", {}, c)).json.mode, "owner");
  }
  assert.equal(calls.length, 0);
  let clock = Date.now();
  store = new Sessions(() => clock);
  const s = store.create({ project: alpha.id, base: "http://127.0.0.1:4101", token: MEMBER, principal: "user:kabir", factories: ["software-factory"] });
  assert.equal((await run("team", { factory: "software-factory" }, "lxf_member=" + s.id)).status, 200);
  clock += 12 * 3600_000 + 1;
  calls.length = 0;
  const late = await run("team", { factory: "software-factory" }, "lxf_member=" + s.id);
  assert.equal(late.status, 401);
  assert.match(late.json.error, /expired/);
  assert.equal(calls.length, 0);
  store = new Sessions();
  const fresh = jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);
  memberValid = false;
  assert.equal((await run("team", { factory: "software-factory" }, fresh)).status, 401);
  memberValid = true;
  assert.equal((await run("team", { factory: "software-factory" }, fresh)).status, 401, "revoked session stays dropped");
  const again = jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);
  base = { [alpha.id]: "http://127.0.0.1:4199" };
  calls.length = 0;
  // The host came back on another port: the member stays signed in and still calls as themself.
  assert.equal((await run("team", { factory: "software-factory" }, again)).status, 200);
  assert.ok(calls.length > 0);
  for (const c of calls) assert.equal(c.auth, "Bearer " + MEMBER, "never the owner's bearer");
  base = {};
});

await test("device login codes are only for pending allowlisted OpenAI pages and are dropped once final", async () => {
  store = new Sessions();
  const cookie = jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);
  const start = await run("login-start", { factory: "software-factory", label: "kabir-plus" }, cookie);
  assert.deepEqual(last().body, { provider: "codex", label: "kabir-plus" });
  assert.equal(start.json.userCode, "ABCD-EFGH");
  assert.equal(start.json.verificationUrl, "https://auth.openai.com/codex/device");
  assert.ok(!start.text.includes('"secret"'));
  const done = await run("login-status", { factory: "software-factory", id: "lg_1" }, cookie);
  assert.equal(done.json.status, "completed");
  assert.ok(!("userCode" in done.json) && !("verificationUrl" in done.json));
  const evil = await run("login-status", { factory: "software-factory", id: "lg_evil" }, cookie);
  assert.ok(!("verificationUrl" in evil.json));
  assert.equal((await run("login-cancel", { factory: "software-factory", id: "lg_1" }, cookie)).json.status, "cancelled");
  assert.equal(last().method, "DELETE");
  assert.equal(login({ login: { id: "x", status: "pending", verificationUrl: "http://auth.openai.com/", userCode: "ABCD" } })?.verificationUrl, undefined);
  assert.ok(!JSON.stringify(team(teamPayload({ principal: "user:kabir", role: "user" }))).includes("LEAK-CODE"));
});

await test("enrollment codes return once to the admin; members can run team jobs on the jobs route", async () => {
  store = new Sessions();
  const owner = await run("member-set", { factory: "software-factory", member: "kabir", role: "user" });
  assert.equal(owner.json.enrollmentToken, ENROLL);
  assert.equal(last().method, "PUT");
  assert.equal(last().url, "http://127.0.0.1:4101/factories/software-factory/members/kabir");
  assert.deepEqual(last().body, { role: "user" });
  assert.equal((await run("member-set", { factory: "software-factory", member: "Bad Name", role: "user" })).status, 400);
  assert.equal((await run("member-set", { factory: "software-factory", member: "kabir", role: "user", reissue: true })).json.enrollmentToken, ENROLL);
  assert.deepEqual(last().body, { role: "user", reissue: true });
  const n = calls.length;
  assert.equal((await run("member-set", { factory: "software-factory", member: "kabir", role: "user", reissue: "yes" })).status, 400);
  assert.equal(calls.length, n, "a malformed re-issue never reaches the host");
  // Hosted members are user:<lowercased workspace email>. The ID is path-encoded, never sent as a query.
  await run("member-set", { factory: "software-factory", member: "riya@example.com", role: "user" });
  assert.equal(last().url, "http://127.0.0.1:4101/factories/software-factory/members/riya%40example.com");
  await run("member-set", { factory: "software-factory", member: "a+b%c@example.com", role: "user" });
  assert.equal(last().url, "http://127.0.0.1:4101/factories/software-factory/members/a%2Bb%25c%40example.com");
  for (const ok of ["Build.bot-2", "user:kabir@corp.example.com", "kabir+ops@corp.example.com"])
    assert.equal((await run("member-set", { factory: "software-factory", member: ok, role: "user" })).status, 200, ok);
  assert.equal(last().url, "http://127.0.0.1:4101/factories/software-factory/members/kabir%2Bops%40corp.example.com");
  const m = calls.length;
  for (const bad of ["Riya@Example.com", "riya@", "kabir@corp", "a@b@corp.example.com", "user:user:kabir", ".hidden", "..",
    "riya@example.com?x=1", "riya@example.com#x", "riya@example.com/x", "../members/kabir", "a b@example.com",
    "a".repeat(65) + "@example.com", "a@" + "b".repeat(250) + ".com"])
    assert.equal((await run("member-set", { factory: "software-factory", member: bad, role: "user" })).status, 400, bad);
  assert.equal(calls.length, m, "bad member IDs never reach the host");
  const cookie = jar((await run("sign-in", { enrollmentToken: ENROLL })).cookies);
  const job = await run("job", { factory: "software-factory", agent: "orchestrator", text: "Fix the build" }, cookie);
  assert.deepEqual(job.json, { accepted: false, queued: true, position: 2 });
  assert.deepEqual(last().body, { agent: "orchestrator", text: "Fix the build" });
  assert.equal(last().auth, "Bearer " + MEMBER);
});

await test("a second workspace is routed to its own host and token", async () => {
  calls.length = 0;
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST",
    body: JSON.stringify({ op: "team", project: beta.id, factory: "software-factory" }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" } }),
  connect, lookup, () => [alpha, beta], transport, store);
  assert.equal(res.status, 200);
  assert.equal(last().url, "http://127.0.0.1:4102/factories/software-factory/team");
  assert.equal(last().auth, "Bearer " + OWNER_B);
  assert.ok(!(await res.text()).includes(OWNER_B));
});
