// Reset times render in the viewer's own zone. Pin it so these checks are the same everywhere.
process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import ResourcesView, { Blocked } from "../app/resources-view";
import Teammates from "../app/teammates";
import { SignIn } from "../app/member";
import Models from "../app/models";
import Accounts, { AccountDetails, AccountItem, ClaudeSteps, NotUsedRow, WindowRow, moreItems } from "../app/accounts";
import TeamJob from "../app/team-job";
import Settings, { tabs } from "../app/settings";
import { accountUsage, checkedText, checkingLoop, CHECK_POLL_MAX, CHECK_POLL_MS, LIVE_UNAVAILABLE, remaining, resetLabel, routes, team, timeMarker, usageText,
  usageView, windowKey, windowLabels, windowText, type Team, type Window } from "../lib/settings";

const render = (node: React.ReactNode) => renderToStaticMarkup(<UIProvider>{node}</UIProvider>);
const SECRET = "sk-test-FAKE-000000000000";
const ENV_VALUE = "[redacted]" + "FIXTUREVALUE".repeat(4); // never sent by the host; scanned for below
const NOW = Date.now();
const HOUR = 3600_000;
// Synthetic accounts following backend-lead's #383 fixtures: normal, missing usage, member viewer.
const accountsFor = (principal: string, owner: boolean) => ([
  { id: "acc_00000000000000a1", provider: "claude", label: "claude-work", holder: "user:aakash", mine: owner, source: "setup-token",
    state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: owner,
    windows: [{ name: "observed", usedPercent: 37, windowMinutes: null, resetsAt: NOW + 2 * HOUR }], checkedAt: NOW - 3 * 60000 + 5000 },
  { id: "acc_00000000000000a2", provider: "claude", label: "claude-spare", holder: "user:aakash", mine: owner, source: "setup-token",
    state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: owner, windows: null, checkedAt: null },
  { id: "acc_00000000000000a3", provider: "claude", label: "claude-lost", holder: "user:aakash", mine: owner, source: "setup-token",
    state: "unavailable", reason: "missing_secret", pool: { eligible: false, reason: "unavailable" }, canDisconnect: false, canRefresh: owner, windows: null, checkedAt: null },
  ...[["env_claude_1", "ANTHROPIC_API_KEY", { where: "file", file: ".env", loaded: false }],
    ["env_claude_2", "CLAUDE_CODE_OAUTH_TOKEN", { where: "file", file: ".env.local", loaded: true }],
    ["env_codex_3", "OPENAI_API_KEY", { where: "environment" }]].map(([id, label, env]) => ({
    id, provider: String(id).includes("codex") ? "codex" : "claude", label, holder: "user:aakash", mine: owner, source: "env", env,
    hint: "API keys are not used. Factory capacity is subscriptions only.",
    state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false, canRefresh: false, windows: null, checkedAt: null })),
  { id: "login_claude", provider: "claude", label: "Claude Code sign-in on this host", holder: "user:aakash", mine: owner, source: "claude-code-login",
    hint: "Claude Code's own sign-in is not shared with agents.", state: "unavailable", reason: "not_used_by_agents",
    pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false, canRefresh: false, windows: null, checkedAt: null },
  { id: "acc_00000000000000c1", provider: "codex", label: "host-codex", holder: "user:aakash", mine: owner, source: "codex-login",
    state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: owner,
    windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: NOW + 2 * HOUR }, { name: "secondary", usedPercent: 64, windowMinutes: 10080, resetsAt: NOW + 50 * HOUR }], checkedAt: NOW - 30000 },
  { id: "sub_kabir1", provider: "codex", label: "kabir-plus", holder: "user:kabir", mine: principal === "user:kabir", source: "device-login",
    state: "connected", pool: { eligible: true }, canDisconnect: principal === "user:kabir", canRefresh: principal === "user:kabir",
    windows: [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: NOW + 2 * HOUR }], checkedAt: NOW - 3 * 60000 + 5000 },
] as { id: string; source: string }[]).filter(a => owner || (a.source !== "env" && a.source !== "claude-code-login")); // owner-only at the host
const payload = (role: string, principal: string, capacity = "team", accounts = true) => team({
  factory: "software-factory", viewer: { principal, role }, settings: { capacity, revision: 1 },
  members: [{ principal: "user:aakash", role: "owner", status: "active" }, { principal: "user:kabir", role: "user", status: "active" }],
  subscriptions: [{ id: "ms_1", member: "user:kabir", provider: "codex", label: "kabir-plus", status: "active", enabled: true, mine: principal === "user:kabir",
    canManage: principal === "user:kabir" || role !== "user", plan: "plus", userCode: "LEAK-CODE",
    windows: [{ name: "primary", usedPercent: 18, windowMinutes: 300, resetsAt: Date.now() + 7200_000 }, { name: "secondary", usedPercent: null, windowMinutes: 10080, resetsAt: null }] }],
  models: [{ provider: "codex", id: "gpt-6.3-astra", default: true, available: true, sources: ["ms_1"] }, { provider: "claude", id: "claude-opus-5-5", default: false, available: false, sources: [] }],
  agents: [{ name: "orchestrator", description: "Coordinates" }],
  ...(accounts ? { accounts: accountsFor(principal, role === "owner"), canAdd: role === "owner"
    ? { claude: { method: "cli", hint: "claude setup-token, then loxomi accounts enroll <name> on the host" }, codex: { method: "device" } }
    : { codex: { method: "device" } } } : {}),
  credentials: [
    { id: "tc_k", provider: "claude", kind: "anthropic-api-key", label: "kabir-team", contributor: "user:kabir", enabled: true, status: "active", usable: false, reason: "api_keys_not_used", canManage: principal === "user:kabir" || role !== "user", secret: SECRET },
    { id: "tc_a", provider: "claude", kind: "anthropic-api-key", label: "team-key", contributor: "user:aakash", enabled: true, status: "active", usable: false, reason: "api_keys_not_used", canManage: role !== "user" },
    { id: "tc_w", provider: "claude", kind: "anthropic-api-key", label: "old-key", contributor: "user:kabir", enabled: false, status: "revoked", usable: false, canManage: true },
  ],
});
const props = (view: Team) => ({ view, factory: "software-factory", pending: null, mutate: async () => undefined, refresh: () => {} });
const kabir = payload("user", "user:kabir"), admin = payload("admin", "user:aakash"), owner = payload("owner", "user:aakash");
const strip = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "");
const API_KEY_SETUP = /Share an API key|share an API key|team API keys|shares a key|shared keys|poolKinds|Anthropic Console|OpenAI Platform|billed to/;

{
  const user = render(<ResourcesView {...props(kabir)}/>);
  assert.match(user, /Existing API keys \(not used\)/);
  assert.match(user, /Not used: Factory jobs run on connected accounts/);
  assert.doesNotMatch(user, /type="checkbox"|Enable /, "Withdraw only, no enable switch");
  assert.equal((user.match(/ Withdraw<\/button>/g) ?? []).length, 1, "only the viewer's own key");
  assert.match(user, /Only its contributor or a Factory admin can change this/);
  assert.match(user, /Revoked by an admin/);
  assert.doesNotMatch(user, API_KEY_SETUP);
  assert.doesNotMatch(user, /type="password"|Add an? (API )?key|Share/);
  assert.ok(!user.includes(SECRET));
  const adminView = render(<ResourcesView {...props(admin)}/>);
  assert.match(adminView, / Revoke<\/button>/);
  assert.equal(strip(render(<ResourcesView {...props({ ...kabir, credentials: [] })}/>)), "", "no empty panel");
  for (const [title, text] of [["Factory host offline", "unreachable"], ["No access to this Factory", "Ask"]]) {
    const html = render(<Blocked title={title}>{text}</Blocked>);
    assert.match(html, new RegExp(title));
  }
  console.log("PASS Existing API keys are read-only with their reason, keep Withdraw only, and vanish when empty");
}
{
  const user = render(<Teammates {...props(kabir)}/>);
  assert.doesNotMatch(user, /Add teammate/);
  assert.doesNotMatch(user, /Remove<\/button>/);
  assert.match(user, /Only the owner can change this/);
  // Hosts with accounts: each person's accounts, teammates' read-only with their usage.
  assert.match(user, /aria-label="Your accounts"/);
  assert.match(user, /5-hour · 12% used · resets in 2 h/);
  assert.match(user, /5-hour · 0% used/, "0% stays 0%");
  assert.match(user, /Owner · 4 accounts/);
  // Older hosts: each person's sign-ins, unknown usage shown as unavailable.
  const old = render(<Teammates {...props(payload("user", "user:kabir", "team", false))}/>);
  assert.match(old, /5-hour · 18% used · resets in 2 h/);
  assert.match(old, /Weekly · usage unavailable · reset unavailable/);
  assert.match(old, /Owner · No subscriptions/);
  assert.doesNotMatch(user, /New sign-in code/);
  const adminHtml = render(<Teammates {...props(admin)}/>);
  assert.match(adminHtml, /Add teammate/);
  assert.match(adminHtml, /Role for kabir/);
  assert.doesNotMatch(adminHtml, /Role for You/);
  assert.match(adminHtml, /New sign-in code/);
  assert.match(adminHtml, /Only the owner can change this/);
  assert.match(render(<Teammates {...props(owner)}/>), /How team jobs get capacity/);
  assert.ok(!user.includes("LEAK-CODE") && !adminHtml.includes("LEAK-CODE"));
  // Hosted: people sign in with Google, codes never cross the relay, members can be emails.
  const emailView = team({ ...JSON.parse(JSON.stringify({ factory: "software-factory", viewer: { principal: "user:aakash", role: "admin" },
    settings: { capacity: "team", revision: 1 }, members: [{ principal: "user:aakash", role: "owner", status: "active" },
      { principal: "user:riya@example.com", role: "user", status: "active" }], credentials: [], subscriptions: [], models: [] })) });
  const hostedHtml = render(<Teammates {...props(emailView)} hosted/>);
  assert.match(hostedHtml, /riya@example\.com/);
  assert.match(hostedHtml, /Role for riya@example\.com/);
  assert.match(hostedHtml, /New sign-in code/, "hosted admins re-issue codes for the one-time bind");
  const hostedSignIn = render(<SignIn project={{ id: "w1", name: "Alpha" }} done={() => {}} hosted/>);
  assert.match(hostedSignIn, /once, after Google sign-in/);
  assert.match(hostedSignIn, /isn(&#x27;|')t a ChatGPT device code/);
  assert.match(hostedSignIn, /autocomplete="one-time-code"/i);
  assert.doesNotMatch(hostedSignIn, /value="/, "the code field is never pre-filled");
  assert.doesNotMatch(render(<SignIn project={{ id: "w1", name: "Alpha" }} done={() => {}}/>), /Google/);
  // Pooled is gone from the selector. A stored "pooled" shows as Personal with the host's meaning; loading writes nothing.
  let writes = 0;
  const pooledOwner = render(<Teammates {...props(payload("owner", "user:aakash", "pooled"))} mutate={async () => { writes++; return undefined; }}/>);
  assert.doesNotMatch(strip(pooledOwner), /Pooled|owner(&#x27;|')s personal subscriptions/);
  // The selector shows Personal: the combobox's shown value (was Mantine's read-only input value="…", #1496).
  assert.match(pooledOwner, /role="combobox"[^>]*><span data-slot="select-value"[^>]*>Personal · each person(&#x27;|')s jobs use only their own sign-ins\. Team jobs are off\.<\/span>/);
  assert.match(pooledOwner, /Same as Personal: members(&#x27;|') work does not run, and owner work uses only the owner(&#x27;|')s accounts\./);
  assert.equal(writes, 0, "rendering never writes capacity");
  const pooledMember = render(<Teammates {...props(payload("user", "user:kabir", "pooled"))}/>);
  assert.match(pooledMember, /Personal · [^<]*Same as Personal: [^<]*Only the owner can change this\./);
  assert.doesNotMatch(strip(render(<Teammates {...props(owner)}/>)), /Pooled/);
  // Owner's teammate row lists usable accounts only; env and host sign-in rows stay in Accounts.
  assert.doesNotMatch(strip(render(<Teammates {...props(owner)}/>)), /ANTHROPIC_API_KEY|Claude Code sign-in on this host/);
  console.log("PASS Teammates: admin-only enrollment, code re-issue and roles, owner-only capacity, unknown usage shown as unavailable");
}
{
  const html = render(<Models view={kabir}/>);
  assert.match(html, /gpt-6.3-astra/);
  assert.match(html, /claude-opus-5-5/);
  assert.match(html, /Unavailable/);
  assert.match(html, /Via kabir-plus/);
  assert.match(html, /1 available/);
  console.log("PASS Models lists every reported model with availability and source");
}
{
  // ---- Accounts (#1124), on the host's own contract fixture: #1147/#1294/#1368 @87a5d62 packages/cli/test/fixtures/accountsUsage.json,
  // copied unchanged to tests/fixtures/accounts-usage-1147.json. Synthetic names and ids only. ----
  const fx = await Bun.file(new URL("./fixtures/accounts-usage-1147.json", import.meta.url)).json();
  const T = Date.parse("2026-12-14T09:05:00Z"), MIN = 60_000, DAY = 86_400_000;
  const UUID = "6f1c2a9e-0b7d-4c55-9e1a-3d2f8b7c6a10";
  const asOwner = team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, ...fx.owner });
  const asMember = team({ factory: UUID, viewer: { principal: "user:kabir", role: "user" }, ...fx.member });
  const only = (viewer: "owner" | "member", ...accounts: unknown[]) => team({ factory: UUID, canAdd: {}, accounts,
    viewer: viewer === "owner" ? { principal: "user:aakash", role: "owner" } : { principal: "user:kabir", role: "user" } });
  const text = (html: string) => strip(html).replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
  const show = (view: Team, pending: string | null = null) => text(render(<Accounts view={view} factory={UUID} pending={pending}
    mutate={async () => undefined} refresh={() => {}} project="p" now={T}/>));
  const row = (html: string, id: string) => {
    const i = html.indexOf('<li aria-labelledby="account-' + id + '"');
    assert.ok(i >= 0, "row " + id);
    return html.slice(i, html.indexOf("</li>", i));
  };
  const meters = (html: string) => [...html.matchAll(/<div([^>]*role="meter"[^>]*)><div([^>]*)>/g)].map(([, tag, fill]) => ({
    label: /aria-label="([^"]*)"/.exec(tag)![1], now: Number(/aria-valuenow="(\d+)"/.exec(tag)![1]),
    min: /aria-valuemin="0"/.test(tag), max: /aria-valuemax="100"/.test(tag), text: /aria-valuetext="([^"]*)"/.exec(tag)![1],
    fill: 100 - Number(/translateX\(-([\d.]+)%\)/.exec(fill)![1]), cls: /class="([^"]*)"/.exec(fill)![1] }));
  const id = (label: string, view = asOwner) => view.accounts!.find(a => a.label === label)!.id;
  const EMPTY = ["No usage reported yet", "Not checked yet", "Couldn't check usage", "Usage isn't reported for this account", "Usage unavailable", "Checking…", "Check still running"];
  const states = (r: string) => EMPTY.reduce((n, m) => n + r.split(m).length - 1, 0);

  const html = show(asOwner);
  // Layout: no intro, no Factory id, no CLI prose and no pool paragraph. Accounts come first.
  assert.ok(!html.includes(UUID), "the Factory UUID is never printed");
  assert.doesNotMatch(html, /pooled|Usage is shown per window|runs only its holder's jobs in /i, "no intro or pool paragraph");
  assert.doesNotMatch(html, /claude setup-token|loxomi accounts enroll|paste each token/, "setup stays hidden until Add is used");
  assert.ok(html.indexOf('<li aria-labelledby="account-') < html.search(/<p[ >]/), "the first thing after the header is an account");
  assert.ok(html.indexOf('id="accounts-claude"') < html.indexOf('id="accounts-codex"'), "Claude Code, then Codex");
  assert.match(html, /id="accounts-claude"[^>]*>Claude Code<span[^>]*>3<span class="sr-only"> accounts<\/span>/);
  assert.match(html, /id="accounts-codex"[^>]*>Codex<span[^>]*>2<span class="sr-only"> accounts<\/span>/);
  // Task 38: the setup token is the advanced entry (Sign in with Claude is the primary one, where the host offers it).
  assert.equal(html.split("Setup token (advanced)<span class=\"sr-only\"> for Claude Code.").length - 1, 1, "the setup token once, in the Claude header");
  assert.equal(html.split("Connect<span class=\"sr-only\"> a Codex account</span>").length - 1, 1, "Connect once, in the Codex header");
  assert.equal(html.split("Claude Code accounts don't report usage on request. Figures appear here if a run reports them.").length - 1, 1,
    "the group line appears once");
  assert.equal(html.split("Each account runs its holder's jobs. Other people's work runs on it only while its holder shares it.").length - 1, 1, "guidance once, at the end");
  assert.ok(html.lastIndexOf("Each account runs its holder's jobs.") > html.lastIndexOf('<li aria-labelledby="account-'));
  assert.ok(!/mantine-/.test(html), "no Mantine in the Accounts tab");
  assert.ok(!/animate-/.test(html), "no spinner or animated fill on the tab (Checking… is text only)");

  // claude-a: five_hour 0%, seven_day 37%, and seven_day_opus rejected with no measurement (null + limitReached, #1294).
  // Fill = number = 100 − used; the reached limit is words, never a bar.
  const a = row(html, id("claude-a"));
  assert.deepEqual(meters(a).map(m => [m.label, m.now, m.fill, m.text, m.min && m.max]), [
    ["5-hour", 100, 100, "5-hour: 100% left, resets 11:00", true],
    ["This week", 63, 63, "This week: 63% left, resets Thu 09:00", true]]);
  for (const t of ["100% left", "63% left", "Resets 11:00", "Resets Thu 09:00", "Resets Tue 15:00", "Limited",
    "Now: hour 4 of 5", "Now: day 5 of 7", "Last run 5m ago"]) assert.ok(a.includes(t), t);
  assert.doesNotMatch(a, />0% left<|Now: day 6 of 7/, "no percentage and no tick for a limit of unreported size");
  assert.equal(new Set(meters(a).map(m => m.cls)).size, 1, "true 0% used and 37% use the same single fill");
  assert.ok(meters(a).every(m => /\bbg-primary\b/.test(m.cls) && !/destructive|transition|animate/.test(m.cls)), "theme token, no transition");
  assert.doesNotMatch(a, /Check usage for|Refresh claude-a/, "Claude rows never get Refresh");
  // claude-b: a reset-only window. No track, no percentage, the reset stays; stale from the host.
  const b = row(html, id("claude-b"));
  assert.equal(meters(b).length, 0);
  assert.match(b, /5-hour<\/div><div[^>]*>Resets 10:00<\/div>/);
  assert.match(b, /Usage not reported/);
  assert.doesNotMatch(b, /% left|data-marker|Now: /, "never 0% or 100% for a missing percentage, and no tick");
  assert.match(b, /data-stale="true"/);
  assert.match(b, /Last run 25m ago/);
  // claude-c: not reported. One quiet line, no meter, no promise about the next run.
  const c = row(html, id("claude-c"));
  assert.equal(meters(c).length, 0);
  assert.equal(c.split("No usage reported yet").length - 1, 1);
  assert.doesNotMatch(c, /next run|Not checked|Check now/);
  // codex-local: primary 0% / secondary 100%, a fresh check. Refresh does a real check here.
  const x = row(html, id("codex-local"));
  assert.deepEqual(meters(x).map(m => [m.label, m.now, m.fill]), [["5-hour", 100, 100], ["This week", 0, 0]]);
  assert.match(x, /aria-label="Check usage for codex-local"/);
  assert.doesNotMatch(x, /Checked |aria-disabled="true"/, "fresh data keeps freshness in Details");
  // kabir-plus (a member's sign-in, seen by the owner): holder shown, stale from the host, number equals fill.
  const k = row(html, id("kabir-plus"));
  assert.match(k, />kabir<\/div>/);
  assert.match(k, /Checked 35m ago/);
  assert.deepEqual(meters(k).map(m => [m.now, m.fill]), [[37, 37]]);
  assert.doesNotMatch(k, /Check usage for/);
  // Task 343: Delete comes only from the host's canDelete, never from canDisconnect (an older host sends that alone).
  assert.equal(asOwner.accounts!.find(a => a.label === "kabir-plus")!.canDisconnect, true);
  assert.deepEqual(moreItems(asOwner.accounts!.find(a => a.label === "kabir-plus")!, false), ["Details"], "no canDelete: no Delete");
  assert.deepEqual(moreItems({ ...asOwner.accounts!.find(a => a.label === "kabir-plus")!, canDelete: true }, false), ["Details", "Delete…"]);
  assert.deepEqual(moreItems(asOwner.accounts!.find(a => a.label === "claude-a")!, false), ["Details"]);
  assert.deepEqual(moreItems(asOwner.accounts!.find(a => a.label === "claude-a")!, true), ["Hide details"]);
  for (const label of ["claude-a", "claude-b", "claude-c", "codex-local", "kabir-plus"]) assert.match(row(html, id(label)), new RegExp('aria-label="More for ' + label + '"'));
  // Exactly one usage state per row: windows, or one message. Never two "not checked" lines.
  for (const label of ["claude-a", "claude-b", "claude-c", "codex-local", "kabir-plus"]) {
    const r = row(html, id(label)), windows = r.split("data-window").length - 1;
    assert.equal(windows ? states(r) : states(r) - 1, 0, label + ": one state");
  }
  // Details are one level down: collapsed, so nothing from them is on the page.
  assert.doesNotMatch(html, /Claude Code setup token|Used for this Factory's jobs|Last reported|Managed on the host/);
  // Task 171 (owner): no "Claude Code sign-in" card. The host still sends Claude Code's own sign-in to the owner; Accounts
  // lists it nowhere, not in a card, the agents' group or a collapsed section, and the agents' count is unchanged.
  assert.ok(asOwner.accounts!.some(a => a.source === "claude-code-login"), "the host sent it");
  assert.doesNotMatch(html, /accounts-signin|data-signin=|Claude Code sign-in|This host's own Claude Code plan|>Usage only</, "no sign-in card");
  assert.doesNotMatch(html, /id="accounts-unused"/, "nothing else found on this host: no section");
  assert.match(html, /id="accounts-claude"[^>]*>Claude Code<span[^>]*>3</, "never counted with the agent accounts");
  // Members never get it either.
  assert.doesNotMatch(show(asMember), /accounts-signin|Claude Code sign-in/);
  assert.doesNotMatch(show(team({ factory: UUID, viewer: { principal: "user:kabir", role: "user" }, canAdd: {}, accounts: [fx.owner.accounts[4]] })),
    /accounts-signin|Claude Code sign-in/, "even if a member's read carried it");
  console.log("PASS Accounts (#1147 owner fixture): provider groups, storage-bar meters, reset-only, not reported, stale from the host, one state per row");

  // Details: everything the old cards repeated, kept one level down.
  const details = text(render(<AccountDetails a={asOwner.accounts!.find(a => a.label === "claude-a")!} now={T}/>));
  for (const t of ["Source</dt><dd>Claude Code setup token", "Last reported</dt><dd>5m ago", "Jobs</dt><dd>Used for this Factory's jobs",
    "Managed</dt><dd>Managed on the host"]) assert.ok(details.includes(t), t);
  const detailsX = text(render(<AccountDetails a={team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, accounts: [fx.failed] }).accounts![0]} now={T}/>));
  assert.match(detailsX, /Last checked<\/dt><dd>5m ago/);
  assert.match(detailsX, /Latest check<\/dt><dd>Failed \(rate limited\) · 4m ago/);
  console.log("PASS Account details: source, last checked or reported, latest check, jobs and host management");

  // Check failed (#1147 failed fixture): last good data stays, with when and why, and Retry.
  const failed = row(show(only("owner", fx.failed)), fx.failed.id);
  assert.deepEqual(meters(failed).map(m => [m.now, m.fill]), [[100, 100], [0, 0]], "the last good windows stay");
  assert.match(failed, /Checked 5m ago · latest check was rate limited/);
  assert.match(failed, />Retry<span class="sr-only"> for codex-local<\/span>/);
  assert.equal(states(failed), 0);
  // Failed with no data: one message with the typed reason, and Retry.
  const failedEmpty = row(show(only("owner", { ...fx.failed, windows: null, checkedAt: null, usage: "not_reported",
    lastCheck: { at: "2026-12-14T09:01:00.000Z", ok: false, code: "signed_out" } })), fx.failed.id);
  assert.match(failedEmpty, /Couldn't check usage: signed out/);
  assert.match(failedEmpty, />Retry</);
  assert.equal(states(failedEmpty), 1);
  // An unknown code, or a provider message, is never shown.
  const odd = row(show(only("owner", { ...fx.failed, lastCheck: { at: "2026-12-14T09:01:00.000Z", ok: false, code: "provider_said_x", message: "raw provider text" } })), fx.failed.id);
  assert.match(odd, /Checked 5m ago · latest check failed/);
  assert.doesNotMatch(odd, /provider_said_x|raw provider text/);
  // Older hosts: no lastCheck, the account's own probe_failed reason.
  const legacyFail = row(show(only("owner", { ...fx.checking, checking: undefined, usage: undefined, state: "unavailable", reason: "probe_failed" })), fx.checking.id);
  assert.match(legacyFail, /Couldn't check usage/);
  assert.match(legacyFail, /<span class="sr-only">Couldn't check this account<\/span>/, "the status word is not said twice");
  assert.equal(states(legacyFail), 1);
  console.log("PASS Accounts: failed checks keep last good data with a typed reason and Retry; unknown codes and provider text never shown");

  // Checking (#1147 checking fixture): a never-checked Codex row the host is checking.
  const checking = row(show(only("owner", fx.checking)), fx.checking.id);
  assert.match(checking, /^<li[^>]*aria-busy="true"/);
  assert.match(checking, /Checking…/);
  assert.equal(states(checking), 1, "Checking… instead of Not checked yet, never both");
  assert.match(checking, /aria-label="Check usage for codex-local"[^>]*aria-disabled="true"/, "kept focusable, repeat clicks ignored");
  // Checking with data: the data stays exactly as it was.
  const busyData = row(show(only("owner", { ...fx.failed, lastCheck: undefined, checking: true })), fx.failed.id);
  assert.deepEqual(meters(busyData).map(m => [m.now, m.fill]), [[100, 100], [0, 0]]);
  assert.match(busyData, /aria-live="polite"[^>]*>Checking…</);
  // This browser's own click marks the row the same way.
  const own = row(show(only("owner", { ...fx.failed, lastCheck: undefined }), fx.failed.id), fx.failed.id);
  assert.match(own, /aria-busy="true"/);
  assert.match(own, /Checking…/);
  // The loop gave up: the data stays, a muted line says so, Refresh is usable again.
  const stalledAccount = only("owner", fx.checking).accounts![0];
  const stalled = text(render(<ul><AccountItem a={stalledAccount} view={only("owner", fx.checking)} pending={null} mutate={async () => undefined}
    now={T} stalled/></ul>));
  assert.match(stalled, /Check still running/);
  assert.doesNotMatch(stalled, /aria-busy="true"|aria-disabled="true"|Checking…/);
  // Never checked, nothing running: one line and Check now.
  const never = row(show(only("owner", { ...fx.checking, checking: undefined })), fx.checking.id);
  assert.match(never, /Not checked yet/);
  assert.match(never, />Check now<span class="sr-only"> for codex-local<\/span>/);
  assert.equal(states(never), 1);
  // The host says there's no usage source: no meter, no check.
  const unsupported = row(show(only("owner", { ...fx.checking, checking: undefined, usage: "unsupported" })), fx.checking.id);
  assert.match(unsupported, /Usage isn't reported for this account/);
  assert.doesNotMatch(unsupported, /role="meter"|Check now/);
  console.log("PASS Accounts: checking keeps data and marks the row busy, a stalled loop says so, never-checked offers Check now, unsupported has no meter");

  // Older hosts (b91aa5a shapes): no usage, stale or lastCheck fields.
  const old = (extra: object) => ({ ...fx.checking, checking: undefined, usage: undefined, ...extra });
  assert.equal(states(row(show(only("owner", old({ windows: [] }))), fx.checking.id)), 1);
  assert.match(row(show(only("owner", old({ windows: [] }))), fx.checking.id), /Usage unavailable/);
  const oldClaude = { ...fx.owner.accounts[2], usage: undefined };
  assert.match(row(show(only("owner", oldClaude)), oldClaude.id), /No usage reported yet/);
  const observed = row(show(only("owner", { ...oldClaude, windows: [{ name: "observed", usedPercent: 37, windowMinutes: null, resetsAt: T + 2 * 3600_000 }],
    checkedAt: T - 3 * MIN })), oldClaude.id);
  assert.deepEqual(meters(observed).map(m => [m.label, m.now]), [["Last run", 63]]);
  assert.match(observed, /aria-live="polite"[^>]*>Last run 3m ago</);
  // Freshness is only the host's flag: two-hour-old data without stale shows no age on the row.
  const noFlag = row(show(only("owner", { ...fx.failed, lastCheck: undefined, checkedAt: "2026-12-14T07:00:00.000Z" })), fx.failed.id);
  assert.doesNotMatch(noFlag, /Checked /);
  // Unknown provisional reasons render generically.
  const unknown = row(show(only("owner", { ...fx.failed, lastCheck: undefined, state: "unavailable", reason: "brand_new_code" })), fx.failed.id);
  assert.match(unknown, />Unavailable</);
  assert.doesNotMatch(unknown, /brand_new_code/);
  console.log("PASS Accounts on older hosts: empty list is Usage unavailable, observed windows are as of last run, no client stale rule");

  // #1841: the visit's open read (settings.tsx) splits fresh from last-known; `opened` is when it went out.
  // live (backend #1878): false = the host can't read this account on request; absent = an older host, as before.
  const visit = (view: Team, opened: number | null) => text(render(<Accounts view={view} factory={UUID} pending={null}
    mutate={async () => undefined} refresh={() => {}} project="p" now={T} opened={opened}/>));
  const good = fx.owner.accounts[3]; // codex-local: windows 0% and 100% used, a good check at 09:00
  const claudeA = fx.owner.accounts[0], claudeC = fx.owner.accounts[2];
  assert.equal(good.label, "codex-local");
  // Live absent and no open: exactly today's markup, row for row.
  assert.equal(visit(asOwner, null), show(asOwner), "no open, no live: unchanged");
  // Fresh: a good check at or after the open. 0% used is a real "100% left".
  const freshRow = { ...good, live: true, checkedAt: "2026-12-14T09:04:40.000Z", lastCheck: { at: "2026-12-14T09:04:40.000Z", ok: true } };
  const fresh = row(visit(only("owner", freshRow), T - MIN), good.id);
  assert.match(fresh, /aria-live="polite"[^>]*>Checked just now</);
  assert.deepEqual(meters(fresh).map(m => [m.label, m.now]), [["5-hour", 100], ["This week", 0]]);
  assert.ok(fresh.includes(">100% left<"), "0% used reads 100% left");
  // It ages as the page stays open.
  assert.match(row(visit(only("owner", freshRow), T - 10 * MIN), good.id), /Checked just now/);
  assert.equal(usageView(team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, accounts: [freshRow] }).accounts![0], T + 4 * MIN,
    { opened: T - MIN }).note, "Checked 5 min ago");
  // Last-known: data from before this open says how old it is.
  const known = row(visit(only("owner", { ...good, live: true }), T - MIN), good.id);
  assert.match(known, /aria-live="polite"[^>]*>As of 5m ago</);
  assert.deepEqual(meters(known).map(m => m.now), [100, 0], "last-known windows stay");
  // Checking: the last-known windows stay with "Checking…".
  const checkingKnown = row(visit(only("owner", { ...good, live: true, checking: true }), T - MIN), good.id);
  assert.match(checkingKnown, /aria-live="polite"[^>]*>Checking…</);
  assert.deepEqual(meters(checkingKnown).map(m => m.now), [100, 0]);
  // Failed: the existing line and Retry, windows kept, whatever the open time.
  const failedOpen = row(visit(only("owner", { ...fx.failed, live: true }), T - MIN), fx.failed.id);
  assert.match(failedOpen, /Checked 5m ago · latest check was rate limited/);
  assert.match(failedOpen, />Retry<span class="sr-only"> for codex-local<\/span>/);
  assert.deepEqual(meters(failedOpen).map(m => m.now), [100, 0]);
  // live:false with windows from real runs: said once, "Last run <age>" (r8), the windows are last-known, never checked.
  const offA = row(visit(only("owner", { ...claudeA, live: false }), T - MIN), claudeA.id);
  assert.equal(offA.split(LIVE_UNAVAILABLE).length - 1, 1);
  assert.match(offA, /aria-live="polite"[^>]*>Last run 5m ago</);
  // live:false on a row that isn't run-observed: "Last reported <age>".
  const offX = row(visit(only("owner", { ...good, live: false }), T - MIN), good.id);
  assert.match(offX, /aria-live="polite"[^>]*>Last reported 5m ago</);
  assert.equal(offX.split(LIVE_UNAVAILABLE).length - 1, 1);
  assert.doesNotMatch(offA, /As of|Checked|Check now|Retry|Check usage for/);
  assert.deepEqual(meters(offA).map(m => [m.label, m.now]), [["5-hour", 100], ["This week", 63]]);
  // live:false with nothing reported and no reason from the host (r11): the statement once, then "Usage not reported" as the
  // row's one usage state; no Check now, and no reason the host didn't give.
  const offC = row(visit(only("owner", { ...claudeC, live: false }), T - MIN), claudeC.id);
  assert.equal(offC.split(LIVE_UNAVAILABLE).length - 1, 1);
  assert.equal(offC.split(">Usage not reported<").length - 1, 1, "one usage state");
  assert.equal(states(offC), 0, "and no other");
  assert.doesNotMatch(offC, /role="meter"|Check now|custom|privacy|traffic|plan limit|command/i);
  // ... with a reason from the host, the reason wins: a typed failed check, or the host's own "unsupported".
  const offFailed = row(visit(only("owner", { ...claudeC, live: false, lastCheck: { at: T - 5 * MIN, ok: false, code: "unsupported" } }), T - MIN), claudeC.id);
  assert.match(offFailed, /Couldn't check usage: not supported for this account/);
  assert.doesNotMatch(offFailed, />Usage not reported</);
  const offUnsupported = row(visit(only("owner", { ...claudeC, live: false, usage: "unsupported" }), T - MIN), claudeC.id);
  assert.match(offUnsupported, /Usage isn't reported for this account/);
  assert.doesNotMatch(offUnsupported, />Usage not reported</);
  // ... and the host's own sentence (#2189 lastCheck.detail, provisional) is shown as written in place of the code's sentence,
  // with or without last-known windows; anything that isn't one plain line is dropped and the code's sentence stays.
  const HOST_SAYS = "A custom /usage command replaces Claude Code's own on this Mac";
  const said = (more: object) => ({ ...claudeC, live: false, lastCheck: { at: T - 5 * MIN, ok: false, code: "unsupported", ...more } });
  const saidEmpty = row(visit(only("owner", said({ detail: HOST_SAYS })), T - MIN), claudeC.id);
  assert.equal(saidEmpty.split(HOST_SAYS).length - 1, 1);
  assert.doesNotMatch(saidEmpty, /Couldn't check usage|not supported|>Usage not reported</);
  const saidKnown = row(visit(only("owner", { ...said({ detail: HOST_SAYS }), windows: claudeA.windows, checkedAt: claudeA.checkedAt }), T - MIN), claudeC.id);
  assert.match(saidKnown, new RegExp('aria-live="polite"[^>]*>Checked 5m ago · ' + HOST_SAYS + "<"));
  assert.deepEqual(meters(saidKnown).map(m => m.now), [100, 63], "last-known windows kept");
  for (const bad of ["two\nlines", "x".repeat(161), 7, ""]) {
    const r = row(visit(only("owner", said({ detail: bad })), T - MIN), claudeC.id);
    assert.match(r, /Couldn't check usage: not supported for this account/, "fallback for " + JSON.stringify(bad).slice(0, 20));
  }
  assert.equal(team({ accounts: [{ ...claudeC, lastCheck: { at: T, ok: true, detail: HOST_SAYS } }] }).accounts![0].lastCheck!.detail, undefined, "only on a failed check");
  // ... and with a past report but no windows left, its age.
  assert.match(row(visit(only("owner", { ...claudeC, live: false, checkedAt: T - 2 * HOUR }), T - MIN), claudeC.id), /aria-live="polite"[^>]*>Last run 2h ago</);
  // live absent with an open: run-observed rows say "Last run <age>"; nothing says live usage is unavailable.
  const opened = visit(asOwner, T - MIN);
  assert.match(row(opened, id("claude-a")), /Last run 5m ago/);
  assert.doesNotMatch(opened, new RegExp(LIVE_UNAVAILABLE));
  // A live flag of any other type is dropped by the decoder (absent = older host).
  assert.equal("live" in team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, accounts: [{ ...good, live: "yes" }] }).accounts![0], false);
  assert.equal(team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, accounts: [{ ...good, live: false }] }).accounts![0].live, false);
  // The route: open adds ?open=1, passive ?passive=1, nothing else.
  assert.deepEqual([routes.team("f-1"), routes.team("f-1", "open"), routes.team("f-1", "passive")],
    ["/factories/f-1/team", "/factories/f-1/team?open=1", "/factories/f-1/team?passive=1"]);
  console.log("PASS Accounts (#1841): fresh after the open, last-known with age, checking and failed keep windows, live:false said once with Last reported, live absent unchanged");

  // #1841 login_claude (#1878 shape): Claude Code's own sign-in, live, owner-only, not used by agents. Task 171: Accounts
  // doesn't list it even with figures, and its figures never reach the agents' rows; the collapsed section counts the others.
  const loginRow = { ...fx.owner.accounts[4], live: true, canRefresh: true, usage: "reported", checkedAt: "2026-12-14T09:04:30.000Z",
    lastCheck: { at: "2026-12-14T09:04:30.000Z", ok: true }, windows: [
      { name: "plan", kind: "five_hour", usedPercent: 40, windowMinutes: 300, resetsAt: T + 2 * 3600_000 }] };
  assert.equal(loginRow.source, "claude-code-login");
  const envRow = { id: "acc_0000000000000099", provider: "claude", label: "ANTHROPIC_API_KEY", holder: "user:aakash", mine: true, source: "env",
    state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false,
    canRefresh: false, windows: null, checkedAt: null, env: { where: "environment" } };
  const withLogin = visit(only("owner", { ...claudeA, live: false }, loginRow, envRow), T - MIN);
  assert.match(withLogin, /id="accounts-unused"[^>]*aria-expanded="false"[^>]*>Found on this host, not used by agents \(1\)</, "the section counts only the others");
  assert.doesNotMatch(withLogin, /accounts-signin|Claude Code sign-in on this host|60% left/, "not listed anywhere");
  assert.match(withLogin, /id="accounts-claude"[^>]*>Claude Code<span[^>]*>1</);
  // An older host's login row (no live) stays the plain not-used row.
  assert.equal(usageView(team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, accounts: [fx.owner.accounts[4]] }).accounts![0], T).empty,
    "Usage isn't reported for this account");
  console.log("PASS Accounts (#1841, #1867 r20): Claude Code's own sign-in shows its plan windows by kind, freshness and Refresh in its own top-level card, usage only, once, never as agent capacity");

  // A long label truncates, with the full text in title and in the DOM.
  const long = "claude-" + "really-long-account-label-".repeat(3).slice(0, 73);
  assert.equal(long.length, 80);
  const longRow = row(show(only("owner", { ...fx.owner.accounts[0], label: long })), fx.owner.accounts[0].id);
  assert.match(longRow, new RegExp('<span id="account-[^"]+" title="' + long + '" class="[^"]*\\btruncate\\b[^"]*">' + long + "</span>"));
  // Up to six windows, each its own row.
  const six = Array.from({ length: 8 }, (_, i) => ({ name: "w" + i, usedPercent: i * 10, windowMinutes: 60 * (i + 1), resetsAt: T + 30 * MIN }));
  assert.equal(meters(row(show(only("owner", { ...fx.failed, lastCheck: undefined, windows: six })), fx.failed.id)).length, 6);
  console.log("PASS Accounts: long labels truncate with the full text kept; at most six windows per account");

  // Member view (#1147 member fixture): other holders' usage is visible; only their own row has controls.
  const member = show(asMember);
  assert.doesNotMatch(member, /accounts-unused|Found on this host|Setup token|Sign in with Claude/, "no owner sections or owner actions");
  assert.match(member, /Connect<span class="sr-only"> a Codex account<\/span>/);
  assert.match(member, /No Claude Code accounts you can see|claude-a/);
  for (const label of ["claude-a", "claude-b", "claude-c", "codex-local"]) {
    const r = row(member, id(label, asMember));
    assert.doesNotMatch(r, /Check usage for|Retry|Check now/, label + ": no refresh");
    assert.match(r, />aakash<\/div>/, label + ": holder shown");
    assert.deepEqual(moreItems(asMember.accounts!.find(a => a.label === label)!, false), ["Details"], label + ": no disconnect");
  }
  assert.deepEqual(meters(row(member, id("claude-a", asMember))).map(m => m.now), [100, 63], "members see other holders' windows");
  assert.match(row(member, id("claude-a", asMember)), /This week · Opus[\s\S]*?Limited/, "and their reached limits");
  assert.match(row(member, id("codex-local", asMember)), /Checked 5m ago · latest check was rate limited/);
  const mine = row(member, id("kabir-plus", asMember));
  assert.match(mine, /aria-label="Check usage for kabir-plus"/);
  assert.doesNotMatch(mine, />kabir<\/div>/, "no holder line for the viewer's own account");
  assert.deepEqual(moreItems(asMember.accounts!.find(a => a.label === "kabir-plus")!, false), ["Details"], "this older host's payload has no canDelete");
  console.log("PASS Accounts member view: others' windows visible, no owner sections, Refresh only on the member's own row, no Disconnect on any");

  // Add account: the owner's steps, plain prose, and only each step's command is copyable.
  const add = asOwner.canAdd.claude!;
  assert.deepEqual(add.steps!.map(s => s.command), ["claude setup-token", "loxomi accounts enroll claude-work claude-personal"]);
  const steps = text(render(<ClaudeSteps add={add}/>));
  assert.equal(steps.split("<code").length - 1, 2);
  for (const s of add.steps!) assert.match(steps, new RegExp("<p>\\d\\. " + s.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "</p>"));
  assert.match(steps, /<code[^>]*>claude setup-token<\/code><button[^>]*>.*?<span aria-live="polite">Copy<\/span><\/button>/);
  assert.equal(steps.split('<span aria-live="polite">Copy</span>').length - 1, 2, "one Copy per command, none for prose");
  const copies: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object" || !("props" in node)) return;
    const el = node as { type: unknown; props: { value?: string; children?: unknown } };
    if (typeof el.type === "function" && el.type.name === "CopyButton") copies.push(el.props.value!);
    walk(el.props.children);
  };
  walk(ClaudeSteps({ add }));
  assert.deepEqual(copies, add.steps!.map(s => s.command), "the copied values are exactly the commands");
  // Older hosts: the hint as written. No Copy, no code block, not parsed.
  const hintOnly = text(render(<ClaudeSteps add={{ method: "cli", hint: add.hint }}/>));
  assert.equal(hintOnly, "<p class=\"text-sm\">" + add.hint.replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</p>");
  assert.doesNotMatch(hintOnly, /<code|<button|Copy/);
  assert.doesNotMatch(show(asOwner) + steps, /type="password"|<input/, "no token entry in the web UI");
  console.log("PASS Add account: steps hidden until Add, prose not copyable, only commands copied; hint-only hosts get plain text");

  // Supported, empty: groups with their own add paths, nothing invented.
  const none = show(team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, accounts: [], canAdd: fx.owner.canAdd }));
  assert.match(none, /No accounts are connected yet\./);
  assert.match(none, /No Claude Code accounts yet\./);
  assert.match(none, /No Codex accounts yet\. Connect one to run your jobs on your ChatGPT plan\./);
  assert.match(none, /Setup token \(advanced\)/);
  const noneMember = show(team({ factory: UUID, viewer: { principal: "user:kabir", role: "user" }, accounts: [], canAdd: { codex: { method: "device" } } }));
  assert.match(noneMember, /No Claude Code accounts you can see\. The Factory owner adds them on the host\./);
  assert.doesNotMatch(noneMember, /Setup token|Sign in with Claude/);
  // Unsupported: an older host. A reporting gap, not a sign-in problem; legacy rows are shadcn now.
  const older = text(render(<Accounts {...props(payload("user", "user:kabir", "team", false))} project="p"/>));
  assert.match(older, /Account reporting isn't available from this host version yet\. Your existing sign-ins and jobs are unaffected\./);
  assert.doesNotMatch(older, /Update lm|[Ss]ign in again|No accounts are connected|software-factory/);
  assert.match(older, /kabir-plus/);
  assert.match(older, /role="switch" aria-checked="true"[^>]*aria-label="Use kabir-plus for jobs"/);
  assert.match(older, /<label[^>]*>Use for my jobs<\/label>/);
  assert.match(older, /Refresh usage/);
  assert.doesNotMatch(older, /mantine-/);
  console.log("PASS Accounts: supported-empty groups, member empty copy, older host keeps sign-ins with shadcn controls");

  // Old helpers stay for Teammates' per-person rows.
  assert.deepEqual(accountUsage({ ...owner.accounts![0], windows: [{ name: "observed", usedPercent: 0, windowMinutes: null, resetsAt: null }] }), ["Last seen in a run: 0% used"]);
  assert.equal(checkedText(null), "Not checked yet");

  // limitReached (#1294, #1368), from the host fixture: refresh.b.row (one observed run) and partialUtilization.row.
  const cells = (r: string) => r.split('data-window=""').slice(1);
  const pctCell = (w: string) => /tabular-nums[^"]*">([^<]*)<\/div>/.exec(w)![1];
  const runRow = row(show(only("owner", fx.refresh.b.row)), fx.refresh.b.row.id);
  const [five, opus, sonnet] = cells(runRow);
  assert.deepEqual(meters(runRow).map(m => [m.label, m.now, m.fill]), [["5-hour", 58, 58], ["This week · Sonnet", 0, 0]]);
  assert.match(five, /5-hour<\/div><div[^>]*data-reset[^>]*>Resets 11:00<\/div>/);
  assert.equal(pctCell(five), "58% left");
  assert.doesNotMatch(five, /Limited|limited/, "a window that wasn't rejected says nothing about a limit");
  // null + limitReached: no track, "Limited" (text, with an icon) in the middle, no percentage, the reset on the left.
  assert.doesNotMatch(opus, /role="meter"|data-marker|% left|Now: /);
  assert.match(opus, /This week · Opus<\/div><div[^>]*data-reset[^>]*>Resets Tue 15:00<\/div>/);
  assert.match(opus, /data-limit=""><span[^>]*text-destructive[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>Limited<\/span>/);
  assert.equal(pctCell(opus), "", "the right column stays empty");
  // 100 + limitReached: rendered as usual (0% left, empty track), and "Limited" on the reset line.
  assert.match(sonnet, /data-reset[^>]*>[\s\S]*?Limited<\/span><span aria-hidden="true">·<\/span>Resets Wed 01:00<\/div>/);
  assert.equal(pctCell(sonnet), "0% left");
  assert.match(meters(sonnet)[0].text, /^This week · Sonnet: 0% left, limited, resets Wed 01:00$/);
  // 42 + limitReached (#1368): the measurement shows as usual, 58% left at 58, with "Limited" on the reset line.
  const partial = row(show(only("owner", fx.partialUtilization.row)), fx.partialUtilization.row.id);
  assert.deepEqual(meters(partial).map(m => [m.label, m.now, m.fill, m.text]), [["This week", 58, 58, "This week: 58% left, limited, resets Thu 09:00"]]);
  assert.match(partial, /data-reset[^>]*>[\s\S]*?Limited<\/span><span aria-hidden="true">·<\/span>Resets Thu 09:00<\/div>/);
  assert.equal(pctCell(cells(partial)[0]), "58% left");
  // A reached limit with no reset time: no reset text is made up.
  const base = { ...fx.refresh.b.row, id: "acc_0000000000000077", label: "claude-x" };
  const noReset = row(show(only("owner", { ...base, windows: [{ name: "observed", kind: "seven_day", usedPercent: null, windowMinutes: 10080, resetsAt: null, limitReached: true }] })), "acc_0000000000000077");
  assert.doesNotMatch(noReset, /data-reset|Resets|role="meter"|% left/);
  assert.match(noReset, /data-limit=""[\s\S]*?Limited/);
  // Older records without the field render as before: 100 is "0% left" with no limit words; null is "Usage not reported".
  const legacy = row(show(only("owner", { ...base, windows: [
    { name: "observed", kind: "seven_day", usedPercent: 100, windowMinutes: 10080, resetsAt: T + DAY },
    { name: "observed", kind: "five_hour", usedPercent: null, windowMinutes: 300, resetsAt: T + 60 * MIN }] })), "acc_0000000000000077");
  assert.equal(meters(legacy).length, 1);
  assert.match(legacy, />0% left</);
  assert.match(legacy, /Usage not reported/);
  assert.doesNotMatch(legacy, /Limited|limited/);
  // The decoder keeps limitReached only as true; the Teammates text says it in words.
  assert.equal(team({ accounts: [{ ...base, windows: [{ name: "observed", usedPercent: null, windowMinutes: 300, resetsAt: null, limitReached: "yes" }] }] }).accounts![0].windows![0].limitReached, undefined);
  assert.equal(windowText({ name: "observed", usedPercent: null, windowMinutes: 10080, resetsAt: null, limitReached: true }, T), "Last seen in a run: limit reached");
  assert.equal(windowText({ name: "primary", usedPercent: 100, windowMinutes: 10080, resetsAt: null, limitReached: true }, T), "Weekly · 100% used · limit reached");
  console.log("PASS Accounts limitReached (fixture): no track and \"Limited\" without a measurement; with one, the bar plus \"Limited\" on the reset line; older records unchanged");
  // #1867 r8 (fields per #1828 r32): a setup-token row's observed windows. A missing number is "Usage not reported", never
  // OK; Limited, Near limit and OK come only from the host (limitReached or runStatus "limited", then runStatus "warning" /
  // "ok"); a measured 0 stays a bar at 100% left. The same windows on an OLD host row (no runStatus) and a NEW one.
  {
    const at = T - 3 * HOUR, reset = T + 2 * HOUR;
    const st = (label: string, windows: object[], more: object = {}) => ({ ...fx.owner.accounts[2], id: "acc_00000000000000" + label.slice(-2),
      label, usage: "reported", windows, checkedAt: new Date(at).toISOString(), live: false, ...more });
    const w = (kind: string, more: object) => ({ name: "observed", kind, usedPercent: null, windowMinutes: 300, resetsAt: reset, ...more });
    const windowsFor = (runStatus: boolean) => [
      w("five_hour", {}),                                                                        // missing
      w("seven_day", runStatus ? { runStatus: "warning" } : {}),                                // warning (new) / missing (old)
      w("seven_day_opus", runStatus ? { runStatus: "ok" } : {}),                                // ok (new) / missing (old)
      w("seven_day_sonnet", { limitReached: true, ...(runStatus ? { runStatus: "limited" } : {}) }), // limited
      w("seven_day_design", { usedPercent: 0, ...(runStatus ? { runStatus: "ok" } : {}) }),          // measured 0
    ];
    const cellsOf = (r: string) => r.split('data-window=""').slice(1);
    const said = (c: string) => /data-unmeasured="([a-z]+)"/.exec(c)?.[1] ?? null;
    const word = (c: string) => /data-unmeasured="[a-z]+"[^>]*>([\s\S]*?)<\/span><\/div>/.exec(c)?.[1].replace(/<[^>]+>/g, "") ?? null;
    for (const [gen, runStatus] of [["old", false], ["new", true]] as const) {
      const item = st("claude-r8-" + (runStatus ? "02" : "01"), windowsFor(runStatus));
      const decoded = team({ accounts: [item] }).accounts![0];
      assert.deepEqual(decoded.windows!.map(x => x.runStatus ?? null), runStatus ? [null, "warning", "ok", "limited", "ok"] : [null, null, null, null, null], gen + ": decoded");
      const r = row(show(only("owner", item)), item.id), cs = cellsOf(r);
      assert.equal(cs.length, 5, gen);
      assert.deepEqual(cs.map(said), runStatus ? ["missing", "warning", "ok", "limited", null] : ["missing", "missing", "missing", "limited", null], gen + ": states");
      assert.deepEqual(cs.map(word), runStatus ? ["Usage not reported", "Near limit", "OK", "Limited", null] : ["Usage not reported", "Usage not reported", "Usage not reported", "Limited", null], gen + ": words");
      // Every unmeasured window keeps its reset on the reset line; no number, no track, no tick.
      for (const c of cs.slice(0, 4)) {
        assert.match(c, /data-reset[^>]*>Resets 11:05<\/div>/, gen + ": reset kept");
        assert.doesNotMatch(c, /role="meter"|% left|data-marker/, gen + ": nothing measured");
      }
      // Measured 0: a real bar at 100% left, whatever runStatus says.
      assert.deepEqual(meters(cs[4]).map(m => [m.now, m.fill]), [[100, 100]], gen + ": 0 used is 100% left");
      assert.match(cs[4], />100% left</);
      assert.doesNotMatch(cs[4], /data-unmeasured|>OK<|Limited/, gen + ": a number is never a word");
      // The row: "Last run <age>" from checkedAt, the live:false statement once, never Check now or a reason the host didn't give.
      assert.match(r, /aria-live="polite"[^>]*>Last run 3h ago</, gen + ": last run");
      assert.equal(r.split(LIVE_UNAVAILABLE).length - 1, 1);
      assert.doesNotMatch(r, /Check now|Retry|Checked|As of|custom|privacy|traffic|plan limit|command/i, gen);
      // OK and Near limit appear only where the host said them.
      assert.equal(r.split(">OK<").length - 1, runStatus ? 1 : 0, gen + ": OK only from runStatus");
      assert.equal(r.split("Near limit").length - 1, runStatus ? 1 : 0, gen + ": Near limit only from runStatus");
    }
    // runStatus "limited" says Limited even without limitReached (the host always sends both; this never reads as OK).
    const lone = row(show(only("owner", st("claude-r8-07", [w("five_hour", { runStatus: "limited" })]))), "acc_0000000000000007");
    assert.match(lone, /data-unmeasured="limited" data-limit=""><span[^>]*text-destructive[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>Limited<\/span>/, "the same Limited, icon and colour");
    // Unknown values, and runStatus on a window that isn't observed, are dropped: the window is just not reported.
    const odd = team({ accounts: [st("claude-r8-03", [w("five_hour", { runStatus: "allowed" }), w("seven_day", { runStatus: true }),
      { ...w("seven_day", { runStatus: "ok" }), name: "primary" }, { ...w("five_hour", { runStatus: "warning" }), name: "plan" }])] }).accounts![0];
    assert.deepEqual(odd.windows!.map(x => x.runStatus ?? null), [null, null, null, null]);
    // Errors and failed checks stay as they are: the failed line, the windows kept.
    const failedRun = row(show(only("owner", st("claude-r8-04", windowsFor(true), { lastCheck: { at: T - 5 * MIN, ok: false, code: "rate_limited" } }))), "acc_0000000000000004");
    assert.match(failedRun, /Checked 3h ago · latest check was rate limited/);
    assert.equal(cellsOf(failedRun).length, 5);
    // usage is only ever the host's statement string: an object there is ignored, never read as windows or a time.
    const shaped = team({ accounts: [{ ...st("claude-r8-05", []), windows: undefined, checkedAt: undefined,
      usage: { at, windows: [{ name: "observed", usedPercent: null, windowMinutes: 300, resetsAt: reset }] } }] }).accounts![0];
    assert.deepEqual([shaped.windows, shaped.checkedAt, shaped.usage], [null, null, undefined]);
    // Teammates keeps its own line text (out of scope here), and never turns runStatus into OK.
    assert.equal(windowText({ name: "observed", usedPercent: null, windowMinutes: 300, resetsAt: null, runStatus: "ok" }, T), "Usage not reported yet");
    console.log("PASS Accounts (#1867 r8): observed windows on old and new host rows: Usage not reported / Near limit / OK / Limited only from the host, measured 0 is 100% left, Last run <age>; usage is a string only");
  }
  // The host's own contract fixture at 69bdf47 (#2137 runStatus, #1828 r32 fields), copied unchanged: one case per window kind,
  // through the decoder and the page as the host sends them.
  {
    const nx = await Bun.file(new URL("./fixtures/accounts-usage-69bdf47.json", import.meta.url)).json();
    const page = show(team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, ...nx.owner }));
    const byLabel = (label: string) => nx.owner.accounts.find((a: { label: string }) => a.label === label).id as string;
    const cellsOf = (r: string) => r.split('data-window=""').slice(1);
    const said = (c: string) => /data-unmeasured="([a-z]+)"/.exec(c)?.[1] ?? null;
    // claude-a: five_hour 0 (ok) and seven_day 37 (ok) are bars; seven_day_opus null + limitReached (limited) is "Limited".
    const a = row(page, byLabel("claude-a"));
    assert.deepEqual(meters(a).map(m => [m.label, m.now]), [["5-hour", 100], ["This week", 63]], "measured windows are bars, runStatus aside");
    assert.deepEqual(cellsOf(a).map(said), [null, null, "limited"]);
    assert.match(a, /This week · Opus<\/div><div[^>]*data-reset[^>]*>Resets Tue 15:00<\/div>[\s\S]*?data-unmeasured="limited" data-limit=""[\s\S]*?Limited</);
    assert.doesNotMatch(a, />OK<|Near limit/, "an ok on a measured window is never a word");
    assert.equal(a.split(LIVE_UNAVAILABLE).length - 1, 1, "live:false said once");
    assert.match(a, /aria-live="polite"[^>]*>Last run 5m ago</);
    // claude-b: five_hour null with runStatus ok: "OK" from the host, its reset kept, no number.
    const b = row(page, byLabel("claude-b"));
    assert.deepEqual(cellsOf(b).map(said), ["ok"]);
    assert.match(b, /data-unmeasured="ok">OK</);
    assert.match(b, /5-hour<\/div><div[^>]*data-reset[^>]*>Resets 10:00<\/div>/);
    assert.doesNotMatch(b, /role="meter"|% left/);
    assert.match(b, /aria-live="polite"[^>]*>Last run 25m ago</);
    // claude-c: nothing reported, live:false, no host reason: "Usage not reported", no Check now.
    const c = row(page, byLabel("claude-c"));
    assert.equal(c.split(">Usage not reported<").length - 1, 1);
    assert.doesNotMatch(c, /role="meter"|Check now|No usage reported yet/);
    // codex-local: primary 0 / secondary 100 (no kind, no runStatus): 100% and 0% left, live, Refresh.
    const x = row(page, byLabel("codex-local"));
    assert.deepEqual(meters(x).map(m => m.now), [100, 0]);
    assert.doesNotMatch(x, /data-unmeasured/);
    assert.ok(!x.includes(LIVE_UNAVAILABLE));
    assert.match(x, /aria-label="Check usage for codex-local"/);
    // kabir-plus (a device sign-in): primary 63 is 37% left.
    assert.deepEqual(meters(row(page, byLabel("kabir-plus"))).map(m => m.now), [37]);
    // refresh.b.row: seven_day_sonnet 100 + limited is 0% left with "Limited" on its reset line; opus null is "Limited".
    const run = row(show(only("owner", nx.refresh.b.row)), nx.refresh.b.row.id);
    assert.deepEqual(meters(run).map(m => [m.label, m.now]), [["5-hour", 58], ["This week · Sonnet", 0]]);
    assert.deepEqual(cellsOf(run).map(said), [null, "limited", null]);
    assert.match(cellsOf(run)[2], /data-reset[^>]*>[\s\S]*?Limited<\/span><span aria-hidden="true">·<\/span>Resets Wed 01:00<\/div>/);
    // partialUtilization: seven_day 42 + limited is 58% left with "Limited" on the reset line.
    const part = row(show(only("owner", nx.partialUtilization.row)), nx.partialUtilization.row.id);
    assert.deepEqual(meters(part).map(m => [m.label, m.now, m.text]), [["This week", 58, "This week: 58% left, limited, resets Thu 09:00"]]);
    // Claude Code's own sign-in as this host reports it (live:false, usage unsupported): task 171, not listed for anyone.
    assert.doesNotMatch(page, /accounts-signin|Claude Code sign-in on this host/);
    assert.doesNotMatch(show(team({ factory: UUID, viewer: { principal: "user:kabir", role: "user" }, ...nx.member })), /accounts-signin|Claude Code sign-in/);
    // Every observed window's runStatus is decoded as sent; every other window has none.
    for (const acc of nx.owner.accounts) for (const [i, w] of (team({ accounts: [acc] }).accounts?.[0]?.windows ?? []).entries())
      assert.equal(w.runStatus ?? null, acc.windows[i].name === "observed" ? acc.windows[i].runStatus ?? null : null, acc.label + " " + w.name);
    console.log("PASS Accounts on the host fixture @69bdf47: five_hour / seven_day bars, seven_day_opus Limited, five_hour OK from runStatus, seven_day_sonnet 0% + Limited, primary/secondary 100/0, live:false said once");
  }
  // #2442 (replaces the #1867 guard): a usage sign-in row in the host's shape (#2137 cf2adce) decodes into usageSignins,
  // never accounts. On the owner's local Accounts it shows only in its own "Claude usage sign-ins" card, with its windows;
  // the agent Claude Code group, the Mac sign-in card, the collapsed section and Teammates never list it.
  {
    const usageSignin = { id: "us_0000000000000001", provider: "claude", label: "usage-one", holder: "user:aakash", mine: true,
      source: "usage-signin", kind: "usage_signin", account: null, state: "connected", pool: { eligible: false, reason: "usage_only" },
      canDisconnect: false, canRefresh: true, live: true, usage: "reported", checkedAt: "2026-12-14T09:00:00.000Z",
      lastCheck: { at: "2026-12-14T09:00:00.000Z", ok: true },
      windows: [{ name: "plan", kind: "five_hour", usedPercent: 40, windowMinutes: 300, resetsAt: T + HOUR }] };
    const view = team({ factory: UUID, viewer: { principal: "user:aakash", role: "owner" }, canAdd: {}, accounts: [fx.owner.accounts[0], usageSignin, fx.owner.accounts[4]] });
    assert.deepEqual(view.accounts!.map(a => a.id), [fx.owner.accounts[0].id, fx.owner.accounts[4].id], "never an account");
    assert.deepEqual(view.usageSignins!.map(a => a.id), ["us_0000000000000001"], "listed apart");
    const page = show(view);
    const card = /<section aria-labelledby="accounts-usage-signins"[\s\S]*?<\/section>/.exec(page)![0];
    assert.match(card, /usage-one[\s\S]*?Usage only[\s\S]*?60% left/, "its own card, with its windows");
    assert.doesNotMatch(card, /Add usage sign-in/, "no Add without canAdd.usageSignin");
    assert.doesNotMatch(page.replace(card, ""), /usage-one|us_0000000000000001|60% left/, "nowhere else on Accounts");
    assert.match(page, /id="accounts-claude"[^>]*>Claude Code<span[^>]*>1</, "the agent group counts only its own");
    const mates = render(<Teammates {...props(team({ ...owner, accounts: [usageSignin] } as never))}/>);
    assert.doesNotMatch(mates, /usage-one|us_0000000000000001/, "nowhere on Teammates");
    // (Teammates does list the owner's other accounts, so the check above isn't vacuous.)
    assert.match(render(<Teammates {...props(team({ ...owner, accounts: [{ ...usageSignin, id: "acc_0000000000000042", source: "setup-token", kind: undefined }] } as never))}/>), /usage-one/);
    console.log("PASS #2442: a usage sign-in row (cf2adce shape) decodes apart from accounts and shows only in its own card, never in agent groups or Teammates");
  }
  void DAY;
}
{
  // Storage-bar window rows, from time and usage alone.
  const T = Date.parse("2026-12-14T09:05:00Z"), HOUR = 3600_000, DAY = 24 * HOUR;
  const html = (w: Window) => strip(render(<WindowRow window={w} label="This week" now={T}/>)).replace(/&#x27;/g, "'");
  const meter = (h: string) => {
    const m = /<div([^>]*role="meter"[^>]*)><div([^>]*)>/.exec(h);
    return m && { now: Number(/aria-valuenow="(\d+)"/.exec(m[1])![1]), fill: 100 - Number(/translateX\(-([\d.]+)%\)/.exec(m[2])![1]),
      text: /aria-valuetext="([^"]*)"/.exec(m[1])![1], cls: /class="([^"]*)"/.exec(m[2])![1] };
  };
  const week = (usedPercent: number | null, extra: Partial<Window> = {}): Window => ({ name: "secondary", usedPercent, windowMinutes: 10080, resetsAt: T + 3.5 * DAY, ...extra });
  // 80% used: one-fifth full, the number and the fill from the same value.
  const eighty = html(week(80));
  assert.deepEqual([meter(eighty)!.now, meter(eighty)!.fill], [20, 20]);
  assert.match(eighty, />20% left</);
  assert.match(eighty, /tabular-nums/);
  // The tick follows time, not usage: day 4 of 7 at 50%, whatever the usage.
  const thirty = html(week(30));
  assert.deepEqual([meter(thirty)!.now, meter(thirty)!.fill], [70, 70]);
  for (const h of [eighty, thirty]) {
    assert.match(h, /<span aria-hidden="true" data-marker=""[^>]*style="left:50.00%"/);
    assert.match(h, />Now: day 4 of 7</);
  }
  assert.deepEqual(timeMarker({ name: "p", usedPercent: 10, windowMinutes: 300, resetsAt: T + 2 * HOUR + 30 * 60_000 }, T), { at: 0.5, caption: "Now: hour 3 of 5" });
  // 0% and 100% used: full and empty, the same colour.
  const zero = meter(html(week(0)))!, full = meter(html(week(100)))!;
  assert.deepEqual([zero.now, zero.fill, full.now, full.fill], [100, 100, 0, 0]);
  assert.equal(zero.cls, full.cls);
  assert.match(html(week(100)), /Resets Thu 21:05/, "0% left keeps its reset");
  // Missing percentage: no meter, no tick, no number; the reset stays.
  const missing = html(week(null));
  assert.equal(meter(missing), null);
  assert.doesNotMatch(missing, /data-marker|Now: |% left/);
  assert.match(missing, /Usage not reported/);
  assert.match(missing, /Resets Thu 21:05/);
  // No window length or no reset: a meter, but no tick and no caption.
  for (const w of [week(40, { windowMinutes: null }), week(40, { resetsAt: null })]) {
    const h = html(w);
    assert.equal(meter(h)!.now, 60);
    assert.doesNotMatch(h, /data-marker|Now: /);
  }
  assert.equal(timeMarker(week(40, { resetsAt: T + 8 * DAY }), T), null, "now outside the window: no tick");
  assert.equal(timeMarker({ name: "p", usedPercent: 1, windowMinutes: 90, resetsAt: T + HOUR }, T), null, "not whole hours or days: no tick");
  // No transition or animation on the fill.
  for (const h of [eighty, thirty, html(week(0))]) assert.doesNotMatch(meter(h)!.cls + h, /transition|animate/);
  // Remaining never rounds to full or empty unless it is.
  assert.deepEqual([remaining(week(99.6)), remaining(week(0.2)), remaining(week(0)), remaining(week(100)), remaining(week(null))], [1, 99, 100, 0, null]);
  // Reset times in the viewer's zone (TZ pinned to UTC for this test).
  assert.deepEqual([resetLabel(T + 5 * HOUR + 25 * 60_000, T), resetLabel(T + 3 * DAY, T), resetLabel(T + 9 * DAY, T), resetLabel(T - 1, T), resetLabel(null, T)],
    ["Resets 14:30", "Resets Thu 09:05", "Resets 23 Dec 09:05", "", ""]);
  // Labels: the host's kind first; per-model weekly limits keep apart.
  assert.deepEqual(windowLabels([{ name: "observed", kind: "five_hour", usedPercent: 1, windowMinutes: 300, resetsAt: null },
    { name: "observed", kind: "seven_day", usedPercent: 1, windowMinutes: 10080, resetsAt: null },
    { name: "observed", kind: "seven_day_opus", usedPercent: 1, windowMinutes: 10080, resetsAt: null },
    { name: "primary", usedPercent: 1, windowMinutes: 120, resetsAt: null }]), ["5-hour", "This week", "This week · Opus", "2-hour"]);
  assert.deepEqual(windowLabels([{ name: "weekly_all", usedPercent: 1, windowMinutes: 10080, resetsAt: null },
    { name: "weekly_sonnet", usedPercent: 1, windowMinutes: 10080, resetsAt: null }]), ["This week · weekly all", "This week · weekly sonnet"]);
  assert.deepEqual([windowKey({ name: "observed", kind: "seven_day", usedPercent: 1, windowMinutes: 1, resetsAt: null }, 1),
    windowKey({ name: "observed", usedPercent: 1, windowMinutes: 1, resetsAt: null }, 2)], ["seven_day", "observed#2"]);
  console.log("PASS Window rows: fill = 100 − used = the number, tick from time only, null has no meter or tick, no animation");
}
{
  // The checking loop with fake timers: every 2s while checking, one read at a time, at most 15, and stop() ends it.
  const queue = new Map<number, () => void>();
  let seq = 0, fetches = 0;
  const timers = { set: (fn: () => void, ms: number) => { assert.equal(ms, CHECK_POLL_MS); queue.set(++seq, fn); return seq; },
    clear: (id: unknown) => { queue.delete(id as number); } };
  const tick = () => { const due = [...queue.values()]; queue.clear(); due.forEach(f => f()); };
  const loop = checkingLoop(() => { fetches++; }, timers);
  assert.equal(loop.update(true), false);
  assert.equal(queue.size, 1);
  tick();
  assert.equal(fetches, 1, "polls while a row is checking");
  tick();
  assert.equal(fetches, 1, "no second read until the first one's answer arrives");
  loop.update(true); loop.update(true);
  assert.equal(queue.size, 1, "a new read replaces the pending timer, never stacks");
  tick();
  assert.equal(fetches, 2);
  assert.equal(loop.update(false), false);
  assert.equal(queue.size, 0);
  tick();
  assert.equal(fetches, 2, "stops when no row is checking");
  fetches = 0;
  let gaveUp = false;
  for (let i = 0; i < 40 && !gaveUp; i++) { gaveUp = loop.update(true); tick(); }
  assert.equal(fetches, CHECK_POLL_MAX, "at most 15 reads");
  assert.equal(CHECK_POLL_MAX, 15);
  assert.ok(gaveUp && loop.update(true) && queue.size === 0, "then it gives up and schedules nothing");
  loop.restart();
  assert.equal(loop.update(true), false, "a person's Refresh joins with a fresh budget");
  tick();
  assert.equal(fetches, 16);
  loop.update(true);
  assert.equal(queue.size, 1);
  loop.stop();
  assert.equal(queue.size, 0);
  tick(); loop.update(true); tick();
  assert.equal(fetches, 16, "after one unmount, no further fetch");
  console.log("PASS Checking loop: polls every 2s while checking, never overlaps, stops when cleared, caps at 15, stops on unmount");
}
{
  // Error: a failed TEAM fetch is an alert with the safe message and Retry, never "no accounts" or an older host.
  const err = render(<Blocked title="Settings couldn't be loaded" retry={() => {}} alert>The host answered 503.</Blocked>);
  assert.match(err, /role="alert"/);
  assert.match(err, / Retry<\/button>/);
  assert.doesNotMatch(err, /No accounts|host version/);
  const src = await Bun.file(new URL("../app/settings.tsx", import.meta.url)).text();
  const order = ["if (error) return <Blocked title=\"Settings couldn't be loaded\" retry={refresh} alert>", "if (!data) return", "data.status === \"unsupported\"", "data.status === \"unauthorized\""].map(t => src.indexOf(t));
  assert.ok(order.every(i => i > 0) && order.every((v, k) => !k || v > order[k - 1]), "errors are handled before any data state, so they never collapse into unsupported or empty");
  console.log("PASS Settings error state is an alert with Retry, checked before data states");
}
{
  const html = render(<Settings project="p" workspace="Alpha"/>);
  assert.match(html, /Loading Factory/);
  assert.equal(tabs[0], "accounts", "Accounts is the first tab");
  assert.equal(Settings.toString().includes('initial = "accounts"'), true, "and the default");
  console.log("PASS Settings opens on Accounts, its first tab");
}
{
  assert.match(render(<TeamJob {...props(kabir)}/>), /Run job/);
  assert.match(render(<TeamJob {...props(payload("user", "user:kabir", "personal"))}/>), /Team jobs are off/);
  assert.match(render(<TeamJob {...props({ ...kabir, agents: [] })}/>), /No agents in software-factory accept team jobs/);
  const zeroKeys = render(<TeamJob {...props({ ...kabir, credentials: [] })}/>);
  assert.doesNotMatch(zeroKeys, /None of your accounts can run team jobs/, "a member with an eligible account needs no API key");
  assert.match(render(<TeamJob {...props({ ...kabir, accounts: kabir.accounts!.filter(a => !a.mine) })}/>), /None of your accounts can run team jobs right now/);
  assert.doesNotMatch(zeroKeys, API_KEY_SETUP);
  console.log("PASS Team job form reflects capacity mode, agents and available capacity");
}
{
  assert.equal(usageText({ name: "p", usedPercent: null, windowMinutes: null, resetsAt: null }), "p · usage unavailable · reset unavailable");
  for (const view of [render(<Teammates {...props(owner)}/>), render(<Models view={kabir}/>)]) assert.doesNotMatch(view, API_KEY_SETUP);
  console.log("PASS Teammates and Models carry no API-key setup wording");
}
{
  // #1496 (M2): the Settings family on shadcn parts, server markup per screen: owner, admin and member; empty,
  // error and loading. No Mantine markup; Selects are labelled comboboxes that show their value; fields keep
  // their limits and descriptions. (Keyboard, Dialog and copy behaviour: tests/settings-dom.test.tsx.)
  const noMantine = (html: string, what: string) => assert.doesNotMatch(strip(html), /mantine-/, what + ": no Mantine markup");
  const tag = (html: string, attr: string) => html.match(new RegExp("<[a-z]+ [^>]*" + attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[^>]*>"))?.[0] ?? "";
  // A Select with a visible label: <label for=id> names <button role=combobox id=id>, which shows `value`.
  const labelled = (html: string, name: string, value: string) => {
    const id = html.match(new RegExp('<label data-slot="label"[^>]*for="([^"]+)"[^>]*>' + name))?.[1];
    assert.ok(id, name + ": a visible label");
    const trigger = tag(html, 'id="' + id + '"');
    assert.match(trigger, /^<button type="button" role="combobox"/, name + ": the label names the combobox");
    assert.ok(html.includes(trigger + '<span data-slot="select-value" style="pointer-events:none">' + value + "</span>"), name + " shows " + value);
    return trigger;
  };
  const badge = (html: string, variant: string, text: string) =>
    assert.match(html, new RegExp('<span data-slot="badge" data-variant="' + variant + '"[^>]*>' + text + "</span>"), variant + " badge " + text);

  // Teammates. Owner: the capacity Select (labelled, described only for a stored "pooled"), a role Select per
  // editable teammate (named by aria-label, no visible label), badges for the rest.
  const ownerHtml = render(<Teammates {...props(owner)}/>);
  noMantine(ownerHtml, "Teammates (owner)");
  const capacity = labelled(ownerHtml, "How team jobs get capacity", "Team · team jobs run on the requester&#x27;s own connected accounts, then on accounts shared with the team.");
  assert.doesNotMatch(capacity, /aria-describedby/, "no description for a real choice");
  const pooled = render(<Teammates {...props(payload("owner", "user:aakash", "pooled"))}/>);
  const note = labelled(pooled, "How team jobs get capacity", "Personal · each person&#x27;s jobs use only their own sign-ins. Team jobs are off.").match(/aria-describedby="([^"]+)"/)?.[1];
  assert.match(pooled, new RegExp('<p id="' + note + '"[^>]*>Same as Personal: '), "a stored pooled value is described by its note");
  const kabirRole = tag(ownerHtml, 'aria-label="Role for kabir"');
  assert.match(kabirRole, /^<button type="button" role="combobox"/);
  assert.ok(ownerHtml.includes(kabirRole + '<span data-slot="select-value" style="pointer-events:none">Member</span>'), "the row Select shows the role");
  badge(ownerHtml, "secondary", "Owner");
  // Admin: the same row Select, never on their own row; no capacity Select.
  const adminTeam = render(<Teammates {...props(admin)}/>);
  noMantine(adminTeam, "Teammates (admin)");
  assert.match(tag(adminTeam, 'aria-label="Role for kabir"'), /role="combobox"/);
  assert.doesNotMatch(adminTeam, /How team jobs get capacity<\/label>/);
  // Member: no Select at all, badges and the owner-only line.
  const memberTeam = render(<Teammates {...props(kabir)}/>);
  noMantine(memberTeam, "Teammates (member)");
  assert.doesNotMatch(memberTeam, /role="combobox"/);
  badge(memberTeam, "secondary", "Owner");
  badge(memberTeam, "secondary", "Member");

  // Team job: the Agent Select and the Task field; the no-account warning is an alert; off and empty are notes.
  const job = render(<TeamJob {...props(kabir)}/>);
  noMantine(job, "Team job");
  labelled(job, "Agent", "orchestrator · Coordinates");
  const task = tag(job, 'data-slot="textarea"');
  for (const attr of ['required=""', 'rows="3"', 'maxLength="32000"']) assert.ok(task.toLowerCase().includes(attr.toLowerCase()), "Task: " + attr);
  const hint = task.match(/aria-describedby="([^"]+)"/)?.[1];
  assert.match(job, new RegExp('<p id="' + hint + '"[^>]*>Runs on your own connected accounts in this Factory'), "Task is described by its hint");
  const warn = render(<TeamJob {...props({ ...kabir, accounts: kabir.accounts!.filter(a => !a.mine) })}/>);
  assert.match(warn, /<div data-slot="alert" role="alert"[^>]*>[\s\S]*?None of your accounts can run team jobs right now/);
  for (const off of [render(<TeamJob {...props(payload("user", "user:kabir", "personal"))}/>), render(<TeamJob {...props({ ...kabir, agents: [] })}/>)]) {
    noMantine(off, "Team job (off or no agents)");
    assert.match(off, /<p role="note">/);
    assert.doesNotMatch(off, /role="combobox"|<textarea/);
  }

  // Models: Default, Available and Unavailable badges; the empty state is a status line.
  const models = render(<Models view={kabir}/>);
  noMantine(models, "Models");
  badge(models, "outline", "Default");
  badge(models, "secondary", "Available");
  badge(models, "outline", "Unavailable");
  const noModels = render(<Models view={{ ...kabir, models: [] }}/>);
  noMantine(noModels, "Models (empty)");
  assert.match(noModels, /role="status">The host reported no models/);

  // Stored API keys: state badges for admin and member; nothing at all when there are none (asserted above).
  for (const [who, v] of [["member", kabir], ["admin", admin]] as const) {
    const keys = render(<ResourcesView {...props(v)}/>);
    noMantine(keys, "API keys (" + who + ")");
    assert.match(keys, /<span data-slot="badge" data-variant="outline"[^>]*>/);
  }

  // Settings shell. Loading: a status line whose text is its name; the spinner is hidden from assistive tech.
  const loading = render(<Settings project="p" workspace="Alpha"/>);
  assert.match(loading, /<p role="status" class="settingsLoading"><svg [^>]*class="lucide lucide-loader-circle animate-spin motion-reduce:animate-none"[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg> Loading Factory…<\/p>/);
  assert.doesNotMatch(strip(loading), /mantine-Loader/);
  // Error: the Blocked alert with Retry (shared with every Settings error) carries no Mantine either.
  noMantine(render(<Blocked title="Factory host offline" retry={() => {}}>Synthetic.</Blocked>), "Blocked");
  console.log("PASS Settings family on shadcn (M2): labelled Select comboboxes show their value, fields keep limits and descriptions, badges, alerts, empty and loading states, no Mantine markup");
}
{
  // #1274 / #1283: the real Settings → FactorySettings → useMutate → rpc path, mounted with persistent hook state
  // (tests/hook-host.ts; no DOM), fetch answered by a fake bridge. Refresh, Check now and Retry leave no success
  // notice; a refused or failed check is said on its own row; legacy rows' errors and Teammates' Disconnect still notify.
  const { mount, row: rowOf, control, fakeDom, nodeOf } = await import("./hook-host");
  type Dom = ReturnType<typeof fakeDom>;
  type Mounted = ReturnType<typeof mount>;
  const notices = (html: string) => (html.match(/<[a-z]+ [^>]*>/g) ?? []).filter(tag => /class="[^"]*\bnotice\b/.test(tag));
  const NO_USAGE_READ = "This account doesn't report usage on request. Figures appear here if a run reports them.";

  // The fake bridge: what rpc() gets back from /api/factory. Refresh answers come from fake provider data.
  // Claude rows answer as the #1294 host does: 409 refresh_unsupported, and its next read says canRefresh false.
  const calls: Record<string, unknown>[] = [];
  let state: Team = payload("owner", "user:aakash");
  let gate: Promise<void> | null = null, failNext = "";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const p = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(p);
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (p.op === "factories") return reply({ status: "ok", factories: [{ id: "software-factory", role: state.viewer.role }] });
    if (p.op === "team") return reply(state);
    if (gate) await gate;
    if (failNext) { const error = failNext; failNext = ""; return reply({ error }, 502); }
    const next = structuredClone(state);
    const account = next.accounts?.find(a => a.id === p.id), sub = next.subscriptions.find(s => s.id === p.id);
    if (p.op === "account-refresh" && account?.provider === "claude") {
      account.canRefresh = false;
      state = next;
      return reply({ error: NO_USAGE_READ, code: "refresh_unsupported" }, 409);
    }
    if (p.op === "account-refresh" && account) {
      if (account.windows === null) account.windows = [{ name: "primary", usedPercent: 20, windowMinutes: 300, resetsAt: Date.now() + 2 * HOUR }];
      else account.windows[account.windows.length - 1].usedPercent = account.id === "acc_00000000000000c1" ? 71 : 40;
      account.checkedAt = Date.now();
      account.lastCheck = { at: Date.now(), ok: true };
    }
    else if (p.op === "subscription-refresh" && sub) sub.windows[0].usedPercent = 33;
    else if (p.op === "account-remove" && account) next.accounts = next.accounts!.filter(a => a !== account);
    else if (p.op === "subscription-remove" && sub) next.subscriptions = next.subscriptions.filter(s => s !== sub);
    else return reply({ error: "Unexpected request." }, 400);
    state = next;
    return reply({ ok: true });
  }) as typeof fetch;

  // Only the tab under test is expanded, so a row label finds that tab's row.
  const ACCOUNTS = ["Settings", "FactorySettings", "Accounts", "ProviderGroup", "AccountItem", "RowMenu", "AccountRow", "SubscriptionRow"];
  const TEAMMATES = ["Settings", "FactorySettings", "Teammates", "MemberRow", "AccountRow", "SubscriptionRow"];
  const open = async (view: Team, tab: "accounts" | "teammates" = "accounts", dom?: Dom) => {
    state = view;
    const m = mount(<Settings project="p" workspace="Alpha" initial={tab}/>, tab === "accounts" ? ACCOUNTS : TEAMMATES, dom);
    await m.settle();
    return m;
  };
  // `meanwhile` runs while the request is held: the person acting, or the host changing, during the check.
  const press = async (m: Mounted, label: string, name: string, meanwhile?: () => void) => {
    const scope = rowOf(m.tree, label);
    assert.ok(scope, label);
    const go = control(scope, name);
    assert.ok(go, name + " on " + label);
    let release!: () => void;
    gate = new Promise(r => { release = r; });
    go!();
    await m.tick();
    meanwhile?.();
    const during = render(m.tree);
    gate = null; release();
    await m.settle();
    return { during, after: render(m.tree) };
  };
  const rowHtml = (html: string, label: string) => {
    const i = html.lastIndexOf("<li", html.indexOf('title="' + label + '"'));
    return html.slice(i, html.indexOf("</li>", html.indexOf('title="' + label + '"')));
  };
  const meter = (html: string, label: string, window: string) =>
    rowHtml(html, label).match(new RegExp('aria-valuenow="(\\d+)" aria-valuetext="' + window + ':'))?.[1];
  const quiet = /Checked usage for|Checked [a-z-]+\.|Still checking|Couldn't check usage for|Refreshed usage/;

  // Owner: Check usage on host-codex. Checking… and aria-busy while pending, then the new data and nothing else.
  const dom1 = fakeDom();
  const owner1 = await open(payload("owner", "user:aakash"), "accounts", dom1);
  assert.equal(meter(render(owner1.tree), "host-codex", "This week"), "36");
  let teamReads = calls.filter(c => c.op === "team").length;
  const codex = await press(owner1, "host-codex", "Check usage for");
  assert.match(rowHtml(codex.during, "host-codex"), /^<li[^>]*aria-busy="true"[\s\S]*?aria-live="polite"[^>]*>Checking…</, "Checking… on the row while pending");
  assert.ok(calls.some(c => c.op === "account-refresh" && c.id === "acc_00000000000000c1" && c.factory === "software-factory"));
  assert.ok(calls.filter(c => c.op === "team").length > teamReads, "the existing refresh() re-reads the team");
  assert.equal(meter(codex.after, "host-codex", "This week"), "29", "the refreshed data shows in the row");
  assert.deepEqual(notices(codex.after), [], "no notice after a successful account-refresh");
  assert.doesNotMatch(codex.after, quiet);
  assert.doesNotMatch(codex.after, /Checking…|Saving…|role="alert"/);

  // #1283: Refresh pressed on stale data (this view still says canRefresh on a Claude row). The host answers 409
  // refresh_unsupported: its text shows on that row as an error, never a notice; the team is re-read and Refresh goes.
  assert.match(rowHtml(render(owner1.tree), "claude-work"), /aria-label="Check usage for claude-work"/, "stale view offers Refresh");
  teamReads = calls.filter(c => c.op === "team").length;
  nodeOf(rowOf(owner1.tree, "claude-work"), "Check usage for")!.focus();
  assert.equal(dom1.document.activeElement.name, "Check usage for claude-work");
  const refused = await press(owner1, "claude-work", "Check usage for");
  assert.match(rowHtml(refused.during, "claude-work"), /Checking…/);
  const work = rowHtml(refused.after, "claude-work");
  assert.match(work, new RegExp('<p role="alert"[^>]*data-failure=""[^>]*><svg[^>]*aria-hidden="true"[\\s\\S]*?</svg><span>'
    + NO_USAGE_READ.replace(/[.']/g, c => c === "'" ? "&#x27;" : "\\.")));
  assert.deepEqual(notices(refused.after), [], "a refused check is the row's error, not a page notice");
  assert.ok(calls.filter(c => c.op === "team").length > teamReads, "the team is re-read");
  assert.doesNotMatch(work, /Check usage for claude-work/, "Refresh is gone: canRefresh is false now");
  assert.match(work, /aria-label="More for claude-work"/, "More stays, so focus has a place in the row");
  assert.equal(dom1.document.activeElement.name, "More for claude-work", "focus lost with Refresh moves to More in the row");
  assert.doesNotMatch(refused.after, quiet);
  assert.equal(rowHtml(refused.after, "host-codex").includes('role="alert"'), false, "other rows are untouched");
  await owner1.settle();
  assert.match(rowHtml(render(owner1.tree), "claude-work"), /data-failure=""/, "the error stays after later reads");
  owner1.unmount();

  // Focus moves only when it was lost. host-codex is disconnected elsewhere while its check runs, so the read after
  // the successful check takes Refresh away; the person has moved focus to another control meanwhile: it stays there.
  const dom4 = fakeDom();
  const owner4 = await open(payload("owner", "user:aakash"), "accounts", dom4);
  nodeOf(rowOf(owner4.tree, "host-codex"), "Check usage for")!.focus();
  const moved = await press(owner4, "host-codex", "Check usage for", () => {
    nodeOf(rowOf(owner4.tree, "claude-work"), "More for")!.focus();
    state.accounts!.find(a => a.label === "host-codex")!.canRefresh = false;
  });
  assert.match(rowHtml(moved.during, "host-codex"), /Checking…/);
  assert.equal(meter(moved.after, "host-codex", "This week"), "29", "the check succeeded");
  assert.doesNotMatch(rowHtml(moved.after, "host-codex"), /Check usage for host-codex/, "and the read after it took Refresh away");
  assert.equal(dom4.document.activeElement.name, "More for claude-work", "focus stays on the control the person moved to");
  owner4.unmount();
  // That read also ends the check's claim on focus: after a successful check that keeps Refresh, a later read that
  // removes it, with focus on the page by then, moves nothing.
  const dom5 = fakeDom();
  const owner5 = await open(payload("owner", "user:aakash"), "accounts", dom5);
  nodeOf(rowOf(owner5.tree, "host-codex"), "Check usage for")!.focus();
  const kept = await press(owner5, "host-codex", "Check usage for");
  assert.match(rowHtml(kept.after, "host-codex"), /aria-label="Check usage for host-codex"/);
  assert.equal(dom5.document.activeElement.name, "Check usage for host-codex", "focus stays on Refresh");
  dom5.blur();
  state.accounts!.find(a => a.label === "host-codex")!.canRefresh = false;
  await press(owner5, "claude-work", "Check usage for"); // any later read; this one follows claude-work's check
  assert.doesNotMatch(rowHtml(render(owner5.tree), "host-codex"), /Check usage for host-codex/, "the later read removed Refresh");
  assert.equal(dom5.document.activeElement.name, "body", "an earlier check pulls no focus to More");
  owner5.unmount();

  // Check now (never checked) and Retry (latest check failed): the same, no success notice.
  const never = payload("owner", "user:aakash");
  Object.assign(never.accounts!.find(a => a.label === "host-codex")!, { windows: null, checkedAt: null });
  const owner2 = await open(never);
  assert.match(rowHtml(render(owner2.tree), "host-codex"), /Not checked yet/);
  const first = await press(owner2, "host-codex", "Check now");
  assert.match(rowHtml(first.during, "host-codex"), /Checking…/);
  assert.equal(meter(first.after, "host-codex", "5-hour"), "80");
  assert.deepEqual(notices(first.after), [], "no notice after Check now");
  assert.doesNotMatch(first.after, quiet);
  owner2.unmount();
  const limited = payload("owner", "user:aakash");
  Object.assign(limited.accounts!.find(a => a.label === "host-codex")!, { lastCheck: { at: NOW - 60000, ok: false, code: "rate_limited" } });
  const owner3 = await open(limited);
  assert.match(render(owner3.tree), /latest check was rate limited/);
  const retry = await press(owner3, "host-codex", "Retry");
  assert.equal(meter(retry.after, "host-codex", "This week"), "29");
  assert.deepEqual(notices(retry.after), [], "no notice after Retry");
  assert.doesNotMatch(retry.after, quiet);
  assert.doesNotMatch(retry.after, /latest check was rate limited/);
  owner3.unmount();

  // Teammates renders AccountRow: its Refresh leaves no notice either.
  const team1 = await open(payload("owner", "user:aakash"), "teammates");
  assert.match(render(team1.tree), /Weekly · 64% used/);
  const mate = await press(team1, "host-codex", "Refresh");
  assert.match(mate.during, /role="status">Saving…/);
  assert.match(mate.after, /Weekly · 71% used/);
  assert.deepEqual(notices(mate.after), [], "no notice after Refresh on Teammates");
  assert.doesNotMatch(mate.after, quiet);
  team1.unmount();

  // Member on an older host: the legacy SubscriptionRow "Refresh usage" leaves no notice; its errors still do.
  const legacy = await open(payload("user", "user:kabir", "team", false));
  assert.match(render(legacy.tree), /5-hour · 18% used/);
  const sub = await press(legacy, "kabir-plus", "Refresh usage");
  assert.match(sub.during, /role="status">Saving…/);
  assert.ok(calls.some(c => c.op === "subscription-refresh" && c.id === "ms_1"));
  assert.match(sub.after, /5-hour · 33% used/);
  assert.deepEqual(notices(sub.after), [], "no notice after a successful subscription-refresh");
  assert.doesNotMatch(sub.after, quiet);
  assert.doesNotMatch(sub.after, /Saving…/);
  failNext = "The usage check failed on the host.";
  const subFailed = await press(legacy, "kabir-plus", "Refresh usage");
  assert.equal(notices(subFailed.after).length, 1);
  assert.match(notices(subFailed.after)[0], /role="alert"/, "legacy rows keep the error notice");
  // #1496: the notice is the shadcn Alert with its Dismiss button in the grid; Dismiss clears it.
  const noticeTag = notices(subFailed.after)[0];
  assert.match(noticeTag, /^<div data-slot="alert"/);
  assert.ok(new RegExp(noticeTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '<svg [^>]*lucide-lm-warning icon-bad.*?</svg><div data-slot="alert-description"[^>]*>[^<]*</div><button [^>]*aria-label="Dismiss"').test(subFailed.after), "Dismiss sits in the notice");
  control(legacy.tree, "Dismiss")!();
  await legacy.settle();
  assert.deepEqual(notices(render(legacy.tree)), [], "Dismiss clears the notice");
  // Task 343: an older host's own sign-ins can be disconnected here again, as in Teammates, and it notifies.
  assert.ok(control(rowOf(legacy.tree, "kabir-plus"), "Disconnect"), "Disconnect on the legacy row");
  legacy.unmount();
  const legacyMates = await open(payload("user", "user:kabir", "team", false), "teammates");
  const gone = await press(legacyMates, "kabir-plus", "Disconnect");
  assert.ok(notices(gone.after).length === 1 && /role="status"/.test(notices(gone.after)[0]));
  assert.match(gone.after, /Disconnected kabir-plus\./);
  legacyMates.unmount();

  // Member with accounts: a failing check is said on the row (role=alert), not as a page notice; a retry clears it
  // without a success notice. Teammates' Disconnect still confirms.
  const member = await open(payload("user", "user:kabir"));
  failNext = "The usage check failed on the host.";
  const failed = await press(member, "kabir-plus", "Check usage for");
  assert.deepEqual(notices(failed.after), []);
  assert.match(rowHtml(failed.after, "kabir-plus"), /<p role="alert"[^>]*data-failure=""[\s\S]*?The usage check failed on the host\. Check the current state before retrying\./);
  assert.match(rowHtml(failed.after, "kabir-plus"), /aria-label="Check usage for kabir-plus"/, "Refresh stays when the host still allows it");
  const ok = await press(member, "kabir-plus", "Check usage for");
  assert.deepEqual(notices(ok.after), [], "a successful retry adds no success notice");
  assert.doesNotMatch(rowHtml(ok.after, "kabir-plus"), /data-failure|role="alert"/, "and clears the row's error");
  assert.equal(meter(ok.after, "kabir-plus", "5-hour"), "60");
  assert.doesNotMatch(ok.after, quiet);
  for (const name of ["Disconnect", "Remove"]) assert.equal(control(rowOf(member.tree, "kabir-plus"), name), undefined, "no " + name + " in Accounts");
  member.unmount();
  const memberMates = await open(payload("user", "user:kabir"), "teammates");
  const removed = await press(memberMates, "kabir-plus", "Disconnect");
  assert.match(notices(removed.after)[0] ?? "", /role="status"/);
  assert.match(removed.after, /Disconnected kabir-plus\./);
  assert.ok(calls.some(c => c.op === "account-remove" && c.id === "sub_kabir1"), "Teammates' Disconnect is account-remove");
  memberMates.unmount();
  globalThis.fetch = realFetch;
  console.log("PASS Refresh, Check now and Retry leave no success notice; a refused (409) or failed check is said on its row, which re-reads and loses Refresh when the host says so; legacy errors and Teammates' Disconnect still notify; focus moves to More only when lost with Refresh (#1274, #1283)");
}
