// #2442 usage sign-ins, without a DOM: the decoders (URL allowlist, progress, canAdd presence, code and name rules), the
// Accounts page as the server renders it (owner, member, the Mac's own sign-in card, setup-token rows), and the bridge's
// five ops against a fake host (exact fields, x-loxomi-remote and member 403s, a member's own sign-in,
// the code sent once and never logged or returned). Synthetic ids, labels, codes and figures only; no host, provider or
// account is reached.
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import Accounts, { AccountDetails, SETUP_TOKEN_FOR, moreItems } from "../app/accounts";
import { relayedSigninOps, usageSigninOps } from "../lib/bridge";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { memberQueueOps } from "../lib/tasks-bridge";
import { account, lastCheckText, loopbackSigninUrl, pageOnLoopback, signinCode, signinLabel, signinUrl, team, usageSignin, usageView, type Team } from "../lib/settings";
import HOST from "./fixtures/usage-signins-585a4a2.json";
import { OWNER_OPS, PUBLIC_OPS, REMOTE_OPS, ownerOp, publicOp, relayOp, remoteOp } from "../../../packages/remote/src/policy";

async function test(name: string, check: () => void | Promise<void>) { await check(); console.log("PASS", name); }

const OPS = ["usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel", "usage-signin-remove"] as const;
const T = Date.parse("2026-12-14T09:05:00Z"), MIN = 60_000, HOUR = 60 * MIN;
const ISO = (ms: number) => new Date(ms).toISOString();
const UUID = "6f1c2a9e-0b7d-4c55-9e1a-3d2f8b7c6a10";
const ID = "us_00000000000000a1";
const CODE = "syntheticCode#7Qx-PASTED";
const OK_URL = "https://claude.ai/oauth/authorize?code=true&state=synthetic-state";
type Raw = Record<string, unknown>;

// ---- Rows in the host's shapes (#2137 cf2adce, #1878). ----
const signinRow = (extra: Raw = {}): Raw => ({ id: ID, provider: "claude", label: "Personal Max", holder: "user:owner", mine: true,
  source: "usage-signin", kind: "usage_signin", account: null, state: "connected", pool: { eligible: false, reason: "usage_only" },
  canDisconnect: false, canRefresh: true, live: true, usage: "reported", checkedAt: ISO(T - 2 * MIN), lastCheck: { at: ISO(T - 2 * MIN), ok: true },
  windows: [{ name: "plan", kind: "five_hour", usedPercent: 30, windowMinutes: 300, resetsAt: T + 2 * HOUR },
    { name: "plan", kind: "seven_day", usedPercent: 12, windowMinutes: 10080, resetsAt: T + 3 * 24 * HOUR }], ...extra });
const setupToken = (id: string, label: string, windows: Raw[] | null): Raw => ({ id, provider: "claude", label, holder: "user:owner",
  mine: true, source: "setup-token", state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: false, live: false,
  usage: "reported", windows, checkedAt: windows ? ISO(T - 3 * HOUR) : null });
// The Mac's own Claude Code sign-in where the host can't read it (live:false, usage unsupported, canRefresh:false).
const macLogin: Raw = { id: "login_claude", provider: "claude", label: "Claude Code sign-in on this host", holder: "user:owner", mine: true,
  source: "claude-code-login", hint: "Claude Code's own sign-in is not shared with agents.", state: "unavailable", reason: "not_used_by_agents",
  pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false, canRefresh: false, live: false, usage: "unsupported",
  windows: null, checkedAt: null };
const owner = { principal: "user:owner", role: "owner" }, member = { principal: "user:mira", role: "user" };
const view = (viewer: Raw, accounts: Raw[], canAdd: Raw = {}) => team({ factory: UUID, viewer, canAdd, accounts });
const render = (v: Team) => renderToStaticMarkup(<UIProvider><Accounts view={v} factory={UUID} pending={null}
  mutate={async () => undefined} refresh={() => {}} project="p" now={T} opened={T - 2 * MIN}/></UIProvider>)
  .replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
// One card's markup by its heading id ("" when it isn't on the page). Cards don't nest sections.
const card = (html: string, id: string) => {
  const i = html.indexOf('<section aria-labelledby="' + id + '"');
  return i < 0 ? "" : html.slice(i, html.indexOf("</section>", i) + 10);
};

try {
  // ---------- Decoders ----------
  await test("sign-in URLs: only https on claude.ai, claude.com or anthropic.com (or a subdomain), default port, no credentials", () => {
    for (const ok of [OK_URL, "https://claude.com/login", "https://console.anthropic.com/oauth?x=1", "https://www.claude.ai/a"])
      assert.equal(signinUrl(ok), new URL(ok).href, ok);
    for (const bad of ["http://claude.ai/oauth", "https://claude.ai.evil.example/oauth", "https://evilclaude.ai/x", "https://anthropic.com.example/x",
      "https://example.test/?next=claude.ai", "https://user:pw@claude.ai/x", "https://claude.ai:8443/x", "javascript:alert(1)//claude.ai",
      "claude.ai/oauth", "", 42, null, "https://" + "a".repeat(4100) + ".claude.ai/"])
      assert.equal(signinUrl(bad), undefined, String(bad).slice(0, 60));
  });

  await test("sign-in progress: url only while waiting and allowed (else badUrl), error only when failed, unknown values dropped", () => {
    assert.deepEqual(usageSignin({ id: ID, label: "Personal Max", state: "waiting", url: OK_URL, extra: "x" }), { id: ID, label: "Personal Max", state: "waiting", url: OK_URL });
    const bad = usageSignin({ id: ID, label: "Personal Max", state: "waiting", url: "https://claude.ai.evil.example/x" });
    assert.deepEqual(bad, { id: ID, label: "Personal Max", state: "waiting", badUrl: true }, "never passed on");
    assert.deepEqual(usageSignin(bad), bad, "its own output decodes the same (bridge, then browser)");
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "waiting" }), { id: ID, label: "L", state: "waiting" }, "no url yet");
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "signed_in", url: OK_URL }), { id: ID, label: "L", state: "signed_in" });
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "failed", error: "expired", url: OK_URL }), { id: ID, label: "L", state: "failed", error: "expired" });
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "failed", error: "weird" }), { id: ID, label: "L", state: "failed" });
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "cancelled", error: "expired" }), { id: ID, label: "L", state: "cancelled" });
    for (const v of [null, {}, { id: ID, label: "L", state: "done" }, { id: "../x", label: "L", state: "waiting" }, { id: ID, state: "waiting" }])
      assert.equal(usageSignin(v), undefined, JSON.stringify(v));
  });

  await test("task 33: localUrl only alongside an allowed url, only to a loopback port; pageOnLoopback only for this machine's names", () => {
    const LOOP = "https://claude.com/cai/oauth/authorize?code=true&state=s&redirect_uri=" + encodeURIComponent("http://localhost:54545/callback");
    assert.equal(loopbackSigninUrl(LOOP), LOOP);
    for (const back of ["http://127.0.0.1:1/callback", "http://[::1]:2/cb"])
      assert.ok(loopbackSigninUrl("https://claude.ai/o?redirect_uri=" + encodeURIComponent(back)), back);
    for (const bad of [OK_URL, "https://claude.ai/o?redirect_uri=" + encodeURIComponent("http://localhost/callback"),
      "https://claude.ai/o?redirect_uri=" + encodeURIComponent("https://localhost:5/callback"),
      "https://claude.ai/o?redirect_uri=" + encodeURIComponent("http://10.0.0.2:5/callback"),
      "https://claude.ai/o?redirect_uri=" + encodeURIComponent("http://u:p@localhost:5/callback"),
      "https://evil.example/o?redirect_uri=" + encodeURIComponent("http://localhost:5/callback"), "", null])
      assert.equal(loopbackSigninUrl(bad), undefined, String(bad));
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "waiting", url: OK_URL, localUrl: LOOP }),
      { id: ID, label: "L", state: "waiting", url: OK_URL, localUrl: LOOP });
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "waiting", localUrl: LOOP }), { id: ID, label: "L", state: "waiting" }, "never alone");
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "waiting", url: OK_URL, localUrl: OK_URL }), { id: ID, label: "L", state: "waiting", url: OK_URL });
    assert.deepEqual(usageSignin({ id: ID, label: "L", state: "signed_in", url: OK_URL, localUrl: LOOP }), { id: ID, label: "L", state: "signed_in" });
    for (const name of ["localhost", "127.0.0.1", "[::1]"]) assert.equal(pageOnLoopback(name), true, name);
    for (const name of ["", "mac.local", "lm.example.com", "192.168.1.5", "127.0.0.2.example"]) assert.equal(pageOnLoopback(name), false, name);
  });

  await test("canAdd.usageSignin counts by presence only, never by its value", () => {
    assert.equal(team({ canAdd: { usageSignin: { method: "signin" } } }).canAdd.usageSignin, true);
    assert.equal(team({ canAdd: { usageSignin: { method: "something-else" } } }).canAdd.usageSignin, true, "the value isn't read");
    assert.equal(team({ canAdd: { usageSignin: {} } }).canAdd.usageSignin, true);
    for (const absent of [{}, { usageSignin: null }, { usageSignin: false }, { claude: { method: "cli", hint: "h" } }])
      assert.equal(team({ canAdd: absent }).canAdd.usageSignin, undefined, JSON.stringify(absent));
  });

  await test("code and name rules: trimmed; code 1-2048 printable ASCII without spaces; name 1-60 without control characters", () => {
    assert.equal(signinCode("  " + CODE + "\n"), CODE);
    assert.equal(signinCode("x".repeat(2048)), "x".repeat(2048));
    for (const bad of ["", "   ", "two words", "x".repeat(2049), "café", "tab\there", 7, null]) assert.equal(signinCode(bad), undefined, String(bad).slice(0, 20));
    assert.equal(signinLabel("  Personal Max "), "Personal Max");
    for (const bad of ["", "  ", "x".repeat(61), "a\u0007b", "line\nbreak"]) assert.equal(signinLabel(bad), undefined, JSON.stringify(bad).slice(0, 20));
  });

  await test("rows: usage sign-ins never join accounts; their account (email, plan) is kept only when the host names it", () => {
    const v = view(owner, [setupToken("acc_1", "claude-a", null), signinRow(), signinRow({ id: "us_00000000000000a2", label: "Work Team",
      account: { email: "person@example.test", plan: "Max" } })]);
    assert.deepEqual(v.accounts!.map(a => a.id), ["acc_1"]);
    assert.deepEqual(v.usageSignins!.map(a => [a.id, a.account]), [[ID, null], ["us_00000000000000a2", { email: "person@example.test", plan: "Max" }]]);
    assert.deepEqual(account(signinRow({ account: { email: null, plan: "Pro" } }))!.account, { plan: "Pro" });
    assert.deepEqual(account(signinRow({ account: { email: "not an email", plan: "x\u0000" } }))!.account, null);
    assert.equal("account" in account(setupToken("acc_1", "claude-a", null))!, false, "never on other rows");
    assert.equal("account" in account({ ...setupToken("acc_1", "claude-a", null), account: { email: "person@example.test" } })!, false);
    assert.deepEqual(view(owner, []).usageSignins, []);
    assert.deepEqual(team({}).usageSignins, [], "an older host: none");
  });

  // ---------- The page, server-rendered ----------
  // Task 38: one Sign in with Claude, the primary way, in the Claude Code card; the usage card only lists earlier rows.
  await test("owner, local: Sign in with Claude in the Claude Code card when canAdd.usageSignin is present; the usage card only with rows", () => {
    const withAdd = render(view(owner, [setupToken("acc_1", "claude-a", null)], { usageSignin: { method: "signin" } }));
    const claude = card(withAdd, "accounts-claude");
    assert.match(claude, /<button[^>]*>.*?Sign in with Claude<\/button>/);
    assert.equal(withAdd.split("Sign in with Claude</button>").length - 1, 1, "one Sign in with Claude");
    assert.doesNotMatch(withAdd, /Add usage sign-in|accounts-usage-signins|Claude usage sign-ins/, "no second flow, no empty usage card");
    // Absent capability: no Sign in with Claude and no card.
    const none = render(view(owner, [setupToken("acc_1", "claude-a", null)]));
    assert.doesNotMatch(none, /Sign in with Claude<\/button>|accounts-usage-signins|Claude usage sign-ins/);
    // Usage sign-ins added before: the card lists them, with no Add, and points to Sign in with Claude.
    const rowsOnly = render(view(owner, [signinRow()], { usageSignin: {} }));
    const usage = card(rowsOnly, "accounts-usage-signins");
    assert.match(usage, /Personal Max/);
    assert.match(usage, /Agents never use them\..*use Sign in with Claude\./);
    assert.doesNotMatch(usage, /<button[^>]*>[^<]*(Add|Sign in with Claude)/);
  });

  // Task 38 (orchestrator, 2026-12-23): Sign in with Claude is the one primary way to add a Claude account; the setup token
  // stays as an advanced entry for headless or CI use, or a machine that can't reach this Mac.
  await test("the Claude Code card: Sign in with Claude first and primary; the setup token after it, as the advanced entry", () => {
    const html = render(view(owner, [setupToken("acc_1", "claude-a", null)],
      { usageSignin: {}, claude: { method: "cli", hint: "Run claude setup-token on the host." } }));
    const claude = card(html, "accounts-claude");
    const primary = claude.search(/<button[^>]*data-primary=""[^>]*>/), advanced = claude.search(/<button[^>]*data-advanced=""[^>]*>/);
    assert.ok(primary >= 0 && advanced > primary, "primary first, advanced after, both in the Claude Code header");
    assert.match(claude.slice(primary), /^<button[^>]*data-slot="button"[^>]*data-variant="default"|^<button(?![^>]*data-variant="(outline|ghost)")/,
      "Sign in with Claude is the solid button");
    assert.match(claude.slice(primary, advanced), /Sign in with Claude<\/button>/);
    const entry = claude.slice(advanced, claude.indexOf("</button>", advanced));
    assert.match(entry, /Setup token \(advanced\)/);
    assert.ok(entry.includes(SETUP_TOKEN_FOR), "labelled for headless or CI, or a machine that can't reach this Mac");
    assert.match(entry, /data-variant="ghost"/, "a quieter button than the primary");
    assert.ok(entry.includes('title="Advanced. ' + SETUP_TOKEN_FOR + '"'), "and says it is the advanced entry");
    // Without Sign in with Claude (an older host), the setup token is still offered.
    const older = card(render(view(owner, [], { claude: { method: "cli", hint: "Run claude setup-token on the host." } })), "accounts-claude");
    assert.match(older, /Setup token \(advanced\)/);
    assert.doesNotMatch(older, /Sign in with Claude<\/button>/);
  });

  await test("a held Claude sign-in: an agent account row with its email, Sign in again when its login ended, and Delete where the host allows it", () => {
    const held = (extra: Raw = {}): Raw => ({ id: "signin-00000000000000c1", provider: "claude", label: "Work", holder: "user:owner", mine: true,
      source: "claude-signin", account: { email: "work@example.test", plan: null }, state: "connected", pool: { eligible: true },
      canDisconnect: false, canRefresh: false, usage: "not_reported", windows: null, checkedAt: null, ...extra });
    const ended = held({ id: "signin-00000000000000c2", label: "Personal", state: "unavailable", reason: "sign_in_again",
      pool: { eligible: false, reason: "sign_in_again" } });
    const v = view(owner, [held(), ended], { usageSignin: {} });
    assert.deepEqual(v.accounts!.map(a => a.id), ["signin-00000000000000c1", "signin-00000000000000c2"], "agent accounts, not usage sign-ins");
    assert.deepEqual(v.usageSignins, []);
    const claude = card(render(v), "accounts-claude");
    const li = (id: string) => { const i = claude.indexOf('<li aria-labelledby="account-' + id + '"'); assert.ok(i >= 0, id); return claude.slice(i, claude.indexOf("</li>", i)); };
    const ok = li("signin-00000000000000c1"), gone = li("signin-00000000000000c2");
    assert.match(ok, /data-claude-signin=""/);
    assert.match(ok, /data-signed-in="">work@example\.test</);
    assert.doesNotMatch(ok, /Usage only|Sign in again/);
    assert.match(gone, />Login ended<\/span>/, "the status says why");
    assert.match(gone, /<button[^>]*>Sign in again<span class="sr-only"> to Personal<\/span><\/button>/, "and offers it on the row");
    assert.deepEqual(moreItems(v.accounts![0], false, true), ["Details", "Sign in again…"], "no canDelete: no Delete");
    assert.deepEqual(moreItems(view(owner, [held({ canDelete: true })]).accounts![0], false, true), ["Details", "Sign in again…", "Delete…"], "task 343");
    assert.deepEqual(moreItems(v.accounts![0], false), ["Details"], "Details only where it can't sign in");
    // A member never gets Sign in again, even if a host sent the row.
    assert.doesNotMatch(render(view(member, [ended])), /Sign in again<span/);
  });

  await test("a usage sign-in row: label, Usage only, account only when named, windows with freshness, Refresh when canRefresh, Delete only when canDelete", () => {
    const named = signinRow({ id: "us_00000000000000a2", label: "Work Team", account: { email: "person@example.test", plan: "Max" } });
    const html = render(view(owner, [signinRow(), named, signinRow({ id: "us_00000000000000a3", label: "Old One", state: "unavailable",
      reason: "signed_out", canRefresh: false, live: false, lastCheck: { at: ISO(T - HOUR), ok: false, code: "signed_out" } })], { usageSignin: {} }));
    const group = card(html, "accounts-usage-signins");
    const li = (id: string) => { const i = group.indexOf('<li aria-labelledby="account-' + id + '"'); return group.slice(i, group.indexOf("</li>", i)); };
    const first = li(ID);
    assert.match(first, /tabindex="-1"[^>]*data-usage-signin=""|data-usage-signin=""[^>]*tabindex="-1"/, "focusable row, marked as a usage sign-in");
    assert.match(first, />Personal Max<\/span><span[^>]*data-slot="badge"[^>]*>Usage only</);
    assert.doesNotMatch(first, /data-signed-in/, "account null: no account line");
    assert.match(li("us_00000000000000a2"), /data-signed-in="">person@example\.test · Max</);
    assert.match(first, /aria-valuenow="70"[^>]*role="meter"[^>]*aria-label="5-hour"[\s\S]*?aria-valuenow="88"[^>]*role="meter"[^>]*aria-label="This week"/, "windows by kind");
    assert.match(first, /Checked 2 min ago/, "freshness");
    assert.match(first, /aria-label="Check usage for Personal Max"/, "Refresh when canRefresh");
    assert.doesNotMatch(li("us_00000000000000a3"), /Check usage for/, "no Refresh without canRefresh");
    assert.match(li("us_00000000000000a3"), /Signed out/);
    const v = view(owner, [signinRow({ canDisconnect: true })]);
    assert.deepEqual(moreItems(v.usageSignins![0], false), ["Details"], "Details only, even if the host said canDisconnect");
    assert.deepEqual(moreItems(view(owner, [signinRow({ canDelete: true })]).usageSignins![0], false), ["Details", "Delete…"], "task 343");
  });

  // #2442 r27: the host (585a4a2) says only that this Mac can't read a usage sign-in's usage (no Agent SDK, an older
  // Claude Code), never why. Usage sign-in rows say just that; agent account rows keep their own wording.
  await test("a usage sign-in this Mac can't read: its own sentence, no figures, no Refresh (even if canRefresh), Details only", () => {
    const inert = signinRow({ live: false, canRefresh: false, usage: "unsupported", windows: null, checkedAt: null });
    const odd = signinRow({ id: "us_00000000000000a2", label: "Spare", live: false, canRefresh: true, usage: "unsupported", windows: null, checkedAt: null });
    const html = render(view(owner, [inert, odd]));
    const group = card(html, "accounts-usage-signins");
    assert.ok(group, "the card renders without canAdd");
    assert.doesNotMatch(group, /Add usage sign-in/);
    for (const label of ["Personal Max", "Spare"]) {
      const i = group.indexOf('title="' + label + '"'), row = group.slice(group.lastIndexOf("<li", i), group.indexOf("</li>", i));
      assert.match(row, />This Mac can't read usage for this sign-in\.</, label);
      assert.doesNotMatch(row, /role="meter"|\d+%|Check usage for|Check now|Retry/, label + ": no figures, no Refresh");
      assert.doesNotMatch(row, /for this account|isn't reported|SDK|update/i, label);
    }
    assert.deepEqual(moreItems(view(owner, [inert]).usageSignins![0], false), ["Details"]);
    // live:false with figures from before: the standing statement names no account either.
    const before = render(view(owner, [signinRow({ live: false, canRefresh: false })]));
    const kept = card(before, "accounts-usage-signins");
    assert.match(kept, /data-statement="">This Mac can't read usage for this sign-in\.</);
    assert.match(kept, /role="meter"/, "the figures it last had stay");
    assert.doesNotMatch(kept, /for this account/);
  });

  await test("a usage sign-in whose check the host refused (585a4a2 rowRefused): no cause named; a detail is shown verbatim", () => {
    const refused = account(HOST.rowRefused)!;
    const at = refused.lastCheck!.at!;
    const html = render(view(owner, [HOST.rowRefused]));
    const group = card(html, "accounts-usage-signins");
    const row = group.slice(group.indexOf("<li"), group.indexOf("</li>"));
    assert.match(row, />Couldn't read usage on this Mac</);
    assert.match(row, /aria-label="Check usage for Work"/, "the host still offers Refresh (canRefresh)");
    assert.doesNotMatch(row.replace(/<[^>]+>/g, " "), /for this account|plan|SDK|update/i);
    assert.equal(lastCheckText(refused.lastCheck!, at + 2 * MIN, true), "Failed (couldn't read on this Mac) · 2m ago");
    const details = renderToStaticMarkup(<AccountDetails a={refused} now={at + 2 * MIN}/>);
    assert.match(details, /<dt[^>]*>Latest check<\/dt><dd>Failed \(couldn&#x27;t read on this Mac\) · 2m ago<\/dd>/);
    // The host's own sentence, when it sends one, verbatim in place of ours.
    const DETAIL = "Claude Code on this Mac answered without a usage report.";
    const said = { ...HOST.rowRefused, lastCheck: { ...HOST.rowRefused.lastCheck, detail: DETAIL } };
    const row2 = card(render(view(owner, [said])), "accounts-usage-signins");
    assert.ok(row2.includes(">" + DETAIL + "<"), "the detail on the row");
    assert.equal(lastCheckText(account(said)!.lastCheck!, at + 2 * MIN, true), "Failed: " + DETAIL + " · 2m ago");
    // A failed unsupported check with windows from before: the note names no cause either.
    const kept = account({ ...HOST.row, lastCheck: HOST.rowRefused.lastCheck })!;
    assert.match(usageView(kept, at + MIN).note!, /couldn't read on this Mac$/);
    // Agent account rows keep their wording.
    const agent = account({ ...HOST.rowRefused, id: "acc_1", source: "setup-token", kind: undefined })!;
    assert.equal(lastCheckText(agent.lastCheck!, at + 2 * MIN), "Failed (not supported for this account) · 2m ago");
    assert.equal(usageView({ ...agent, usage: "unsupported" }).empty, "Usage isn't reported for this account");
    assert.equal(usageView({ ...agent, live: false, usage: "reported", windows: [] }).statement, "Live usage isn't available for this account");
  });

  await test("account null: no email or plan line and no placeholder; a named account shows only what's named", () => {
    const html = card(render(view(owner, [{ ...HOST.row, account: null }, { ...HOST.row, id: "us_00000000000000a9", label: "Email only",
      account: { email: "solo@example.test", plan: null } }])), "accounts-usage-signins");
    const rows = html.split("<li").slice(1);
    assert.doesNotMatch(rows[0], /data-signed-in|example\.test|·\s*<|—|Unknown|No account/);
    assert.match(rows[1], /data-signed-in="">solo@example\.test</);
  });

  await test("members never see the card, Add, Sign in with Claude or a usage sign-in row, even if a host sent them", () => {
    const html = render(view(member, [signinRow({ holder: "user:owner", mine: false })], { usageSignin: { method: "signin" } }));
    assert.doesNotMatch(html, /accounts-usage-signins|Add usage sign-in|Sign in with Claude|Personal Max|us_00000000000000a1|Usage only/);
  });

  await test("task 171: no card for the Mac's own Claude Code sign-in, beside a usage sign-in or alone", () => {
    for (const rows of [[macLogin], [macLogin, signinRow()]]) {
      const html = render(view(owner, rows, { usageSignin: {} }));
      assert.doesNotMatch(html, /accounts-signin|data-signin=|Claude Code sign-in on this host|This host's own Claude Code plan/, "not listed");
      if (rows.length > 1) assert.match(card(html, "accounts-usage-signins"), /Personal Max/, "the usage sign-in card stays");
    }
  });

  await test("setup-token observed windows show only when present, and those rows stay apart from usage sign-in rows", () => {
    const html = render(view(owner, [
      setupToken("acc_1", "claude-a", [{ name: "observed", kind: "five_hour", usedPercent: 25, windowMinutes: 300, resetsAt: T + HOUR, runStatus: "ok" }]),
      setupToken("acc_2", "claude-b", null), signinRow()], { usageSignin: {} }));
    const agents = card(html, "accounts-claude"), usage = card(html, "accounts-usage-signins");
    const li = (scope: string, id: string) => { const i = scope.indexOf('<li aria-labelledby="account-' + id + '"'); assert.ok(i >= 0, id); return scope.slice(i, scope.indexOf("</li>", i)); };
    assert.match(li(agents, "acc_1"), /data-window=""/, "observed window present: shown");
    assert.doesNotMatch(li(agents, "acc_2"), /data-window=""/, "none: no window row");
    for (const id of ["acc_1", "acc_2"]) assert.doesNotMatch(li(agents, id), /Usage only|data-usage-signin/, id + " isn't marked usage-only");
    assert.match(li(usage, ID), /data-usage-signin=""[\s\S]*Usage only/);
    assert.doesNotMatch(usage, /claude-a|claude-b/);
    assert.doesNotMatch(agents, /Personal Max/);
  });

  // ---------- The bridge ----------
  const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
  const host = { base: "http://127.0.0.1:4391", token: "owner_usage_fixture_token" };
  type Call = { method: string; path: string; body: string; auth?: string };
  const lm: Call[] = [];
  let reply: (c: Call) => Response = () => Response.json({ error: "unexpected" }, { status: 500 });
  const transport = async (url: string, init: RequestInit) => {
    const c: Call = { method: String(init.method), path: new URL(url).pathname, body: typeof init.body === "string" ? init.body : "" };
    // Beside the call, not in it: the exact comparisons below are of method, path and body.
    lm.push(Object.defineProperty(c, "auth", { value: new Headers(init.headers).get("authorization"), enumerable: false }));
    return reply(c);
  };
  async function run(op: string, extra: Raw = {}, opts: { cookie?: string; store?: Sessions; headers?: Record<string, string> } = {}) {
    const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
      method: "POST", body: JSON.stringify({ op, project: alpha.id, ...extra }),
      headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
        ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers },
    }), (() => { throw new Error("no events"); }) as never, async () => host, () => [alpha], transport as never, opts.store ?? new Sessions());
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  }
  const F = "/factories/software-factory/usage-signins";
  const waiting = { signin: { id: ID, label: "Personal Max", state: "waiting", url: OK_URL } };
  const body = (op: string): Raw => op === "usage-signin-start" ? { factory: "software-factory", label: "Personal Max" }
    : op === "usage-signin-code" ? { factory: "software-factory", id: ID, code: CODE }
    : op === "usage-signin-remove" ? { factory: "software-factory", id: ID, confirm: ID } : { factory: "software-factory", id: ID };

  await test("bridge, owner: each op reaches its host route once, with exactly its fields", async () => {
    lm.length = 0;
    reply = c => c.method === "DELETE" ? Response.json({ id: ID, removed: true })
      : c.path.endsWith("/cancel") ? Response.json({ signin: { id: ID, label: "Personal Max", state: "cancelled" } })
      : Response.json(waiting, { status: c.path === F ? 202 : 200 });
    const start = await run("usage-signin-start", { factory: "software-factory", label: "  Personal Max  " });
    assert.deepEqual([start.status, start.json], [200, waiting.signin]);
    assert.deepEqual(lm.at(-1), { method: "POST", path: F, body: JSON.stringify({ label: "Personal Max" }) }, "trimmed name, nothing else");
    assert.deepEqual((await run("usage-signin-status", body("usage-signin-status"))).json, waiting.signin);
    assert.deepEqual(lm.at(-1), { method: "GET", path: F + "/" + ID, body: "" });
    const code = await run("usage-signin-code", { factory: "software-factory", id: ID, code: "  " + CODE + " " });
    assert.equal(code.status, 200);
    assert.deepEqual(lm.at(-1), { method: "POST", path: F + "/" + ID + "/code", body: JSON.stringify({ code: CODE }) }, "the trimmed code, once");
    assert.deepEqual((await run("usage-signin-cancel", body("usage-signin-cancel"))).json, { id: ID, label: "Personal Max", state: "cancelled" });
    assert.deepEqual(lm.at(-1), { method: "POST", path: F + "/" + ID + "/cancel", body: "{}" });
    assert.deepEqual((await run("usage-signin-remove", body("usage-signin-remove"))).json, { id: ID, removed: true });
    assert.deepEqual(lm.at(-1), { method: "DELETE", path: F + "/" + ID, body: "" });
    assert.equal(lm.length, 5, "one host call per op");
    assert.equal(lm.filter(c => c.body.includes(CODE)).length, 1, "the code went to the host in exactly one request");
  });

  await test("bridge, owner: an unknown field, a bad name, id or code, or a confirm mismatch is refused before the host", async () => {
    lm.length = 0;
    for (const op of OPS) assert.equal((await run(op, { ...body(op), extra: 1 })).status, 400, op + " extra field");
    assert.equal((await run("usage-signin-start", { factory: "software-factory", label: "x".repeat(61) })).json.code, "invalid");
    assert.equal((await run("usage-signin-start", { factory: "software-factory", label: "a\u0007b" })).status, 400);
    for (const bad of ["two words", "", "x".repeat(2049), "café"]) {
      const r = await run("usage-signin-code", { factory: "software-factory", id: ID, code: bad });
      assert.deepEqual([r.status, r.json.code], [400, "invalid"], JSON.stringify(bad).slice(0, 20));
    }
    assert.equal((await run("usage-signin-status", { factory: "software-factory", id: "../accounts" })).status, 400);
    assert.equal((await run("usage-signin-remove", { factory: "software-factory", id: ID, confirm: "us_other" })).status, 400, "confirm must be the id");
    assert.equal((await run("usage-signin-remove", { factory: "software-factory", id: ID })).status, 400, "confirm is required");
    assert.equal(lm.length, 0, "nothing reached the host");
  });

  await test("bridge, owner: a link outside the sign-in hosts never leaves the bridge", async () => {
    for (const url of ["https://claude.ai.evil.example/oauth", "http://claude.ai/oauth", "https://user:pw@claude.ai/x"]) {
      reply = () => Response.json({ signin: { ...waiting.signin, url } }, { status: 202 });
      const r = await run("usage-signin-start", body("usage-signin-start"));
      assert.deepEqual(r.json, { id: ID, label: "Personal Max", state: "waiting", badUrl: true }, url);
      assert.ok(!r.text.includes(new URL(url).host) || new URL(url).host === "claude.ai", "the host isn't passed on: " + url);
    }
  });

  await test("bridge, owner: host errors keep their status, code and the host's own sentence", async () => {
    const cases: [string, number, string, string][] = [
      ["usage-signin-start", 409, "conflict", "Finish or cancel the sign-in in progress first."],
      ["usage-signin-start", 409, "unsupported", "This needs Claude Code 2.1.330 or later on this host."],
      ["usage-signin-start", 502, "probe_failed", "The sign-in didn't start."],
      ["usage-signin-start", 404, "not_found", "Usage sign-ins are not available on this host"],
      ["usage-signin-code", 400, "invalid", "That code isn't valid."],
      ["usage-signin-code", 409, "conflict", "This sign-in isn't waiting for a code."],
      ["usage-signin-remove", 502, "sign_out_failed", "Couldn't sign this usage sign-in out. Nothing was removed."],
      ["usage-signin-status", 404, "not_found", "Usage sign-in not found"],
    ];
    for (const [op, status, code, error] of cases) {
      reply = () => Response.json({ error, code }, { status });
      assert.deepEqual((await run(op, body(op))).json, { error, code }, op + " " + status);
      assert.equal((await run(op, body(op))).status, status);
    }
  });

  await test("bridge: the code is never logged, and never returned even if the host echoes it", async () => {
    const seen: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const saved = methods.map(m => console[m]);
    for (const m of methods) console[m] = (...args: unknown[]) => { seen.push(args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")); };
    let echoed = "", refused = "";
    try {
      reply = c => Response.json({ signin: { ...waiting.signin, note: "got " + c.body } });
      echoed = (await run("usage-signin-code", body("usage-signin-code"))).text;
      reply = c => Response.json({ error: "Rejected " + JSON.parse(c.body).code, code: "conflict" }, { status: 409 });
      refused = (await run("usage-signin-code", body("usage-signin-code"))).text;
      reply = () => { throw new Error("socket closed while sending " + CODE); };
      await run("usage-signin-code", body("usage-signin-code"));
    } finally { methods.forEach((m, i) => { console[m] = saved[i]; }); }
    assert.ok(!echoed.includes(CODE), "not in a success reply");
    assert.ok(!refused.includes(CODE) && refused.includes("[redacted]"), "redacted from a host error: " + refused);
    assert.ok(!seen.some(line => line.includes(CODE)), "never logged");
  });

  await test("bridge: a relayed owner (x-loxomi-remote) may run the sign-in steps (task 33), never with a loopback page; remove gets 403 before the host", async () => {
    lm.length = 0;
    const LOOP = "https://claude.ai/oauth/authorize?redirect_uri=" + encodeURIComponent("http://localhost:54545/callback");
    reply = () => Response.json({ signin: { ...waiting.signin, localUrl: LOOP } });
    for (const value of ["1", "", "0"]) {
      const r = await run("usage-signin-remove", body("usage-signin-remove"), { headers: { "x-loxomi-remote": value } });
      assert.equal(r.status, 403, "remove relayed " + JSON.stringify(value));
      assert.equal(r.json.error, "Usage sign-ins are managed on this Mac only.");
    }
    assert.equal(lm.length, 0, "remove never reaches the host");
    for (const op of OPS.filter(op => op !== "usage-signin-remove")) {
      if (op === "usage-signin-cancel") reply = () => Response.json({ signin: { id: ID, label: "Personal Max", state: "cancelled" } });
      const r = await run(op, body(op), { headers: { "x-loxomi-remote": "1" } });
      assert.equal(r.status, 200, op + " relayed");
      assert.equal(r.json.localUrl, undefined, op + ": a host's loopback page never reaches a relayed browser");
      if (op !== "usage-signin-cancel") assert.equal(r.json.url, OK_URL, op);
    }
    assert.equal(lm.length, 4, "each step reached the host once");
    // The same reply to a local request keeps the loopback page.
    reply = () => Response.json({ signin: { ...waiting.signin, localUrl: LOOP } });
    assert.equal((await run("usage-signin-status", body("usage-signin-status"))).json.localUrl, LOOP);
  });

  await test("bridge: a member runs the steps of their own Claude sign-in (task 453) on their own bearer, code page only; remove is 403 before the host", async () => {
    lm.length = 0;
    const store = new Sessions();
    const m = store.create({ project: alpha.id, base: host.base, token: "member_usage_fixture_token", principal: "user:mira", factories: ["software-factory"] });
    const as = (op: string, extra: Raw = body(op)) => run(op, extra, { cookie: "lxf_member=" + m.id, store });
    const removed = await as("usage-signin-remove");
    assert.equal(removed.status, 403);
    assert.match(removed.json.error, /Only the owner can do that/);
    // A field that isn't theirs, an owner's sign-in as `replace`, anything but true for accept, or another Factory.
    for (const extra of [{ member: "kabir" }, { replace: "signin-00000000000000a1" }, { accept: "yes" }, { accept: false }])
      assert.ok([400, 403].includes((await as("usage-signin-start", { ...body("usage-signin-start"), ...extra })).status), JSON.stringify(extra));
    assert.equal((await as("usage-signin-start", { factory: "someone-elses", label: "x", accept: true })).status, 404);
    assert.equal(lm.length, 0, "none of them reached the host");
    const LOOP = "https://claude.ai/oauth/authorize?redirect_uri=" + encodeURIComponent("http://localhost:54545/callback");
    reply = () => Response.json({ signin: { ...waiting.signin, localUrl: LOOP } });
    const again = "ms_00000000000000a1";
    const started = await as("usage-signin-start", { ...body("usage-signin-start"), replace: again, accept: true });
    assert.deepEqual([started.status, started.json], [200, waiting.signin], "no loopback page, even on the Mac");
    assert.deepEqual(JSON.parse(lm.at(-1)!.body), { label: "Personal Max", replace: again, accept: true });
    reply = () => Response.json({ signin: { id: ID, label: "Personal Max", state: "signed_in", account: again } });
    assert.equal((await as("usage-signin-code")).json.account, again);
    for (const op of ["usage-signin-status", "usage-signin-cancel"]) assert.equal((await as(op)).status, 200, op);
    assert.deepEqual(new Set(lm.map(c => c.auth)), new Set(["Bearer member_usage_fixture_token"]), "never the owner's");
    // accept is a teammate's confirmation; the owner's start has none.
    assert.equal((await run("usage-signin-start", { ...body("usage-signin-start"), accept: true })).status, 400);
  });

  await test("the four sign-in steps are relayed for the owner (task 33) and a member (task 453), remove never; none is public (packages/remote/src/policy.ts)", () => {
    assert.deepEqual(Object.keys(usageSigninOps).sort(), [...OPS].sort());
    assert.deepEqual([...relayedSigninOps].sort(), OPS.filter(op => op !== "usage-signin-remove").sort());
    for (const op of OPS) {
      const step = relayedSigninOps.has(op);
      assert.equal(Object.hasOwn(memberQueueOps, op), false, op);
      assert.equal(publicOp(op) || PUBLIC_OPS.has(op), false, op + ": never public");
      assert.deepEqual([remoteOp(op), REMOTE_OPS.has(op)], [step, step], op + " member");
      assert.equal(ownerOp(op), step, op + " owner");
      assert.equal(relayOp(op), step, op + " relayed");
      assert.equal(OWNER_OPS.has(op), step, op);
    }
  });
} catch (error) {
  console.error(error);
  process.exit(1);
}
