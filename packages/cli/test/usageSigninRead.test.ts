// The gated /usage read of a usage sign-in (usageSigninRead.ts; the session is
// #2189 16d5a08's, moved, with #2137 r21's settings and account check).
// Everything runs the real pinned SDK against a FAKE `claude` (fakeClaudeCli.ts)
// that answers the SDK's initialize request with a synthetic command list and
// the account of the directory's synthetic sign-in, and only if a user message
// arrives prints recorded-shape messages. No real binary, sign-in, provider
// call or /usage run is involved, and no credential is read.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseClaudeUsage } from "../src/claudeUsage";
import type { UsageWindow } from "../src/teamCredentials";
import { checkAccount, loadAgentSdk, readAccount, resolveAgentSdk, readUsage, usageGate, usageReadEnv, usageReadOptions, usageSigninEnv, usageSigninReader, type AgentSdk } from "../src/usageSigninRead";
import { BUILTIN_USAGE, assistant, fakeClaude, init, report, result, tempDir, usage } from "./fakeClaudeCli";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });
const fake = (version?: string) => fakeClaude(tempDir("lm-usage-read-", cleanup), version);
const EMAIL = "usage-one@example.test";
/** A sign-in directory holding the fake's synthetic sign-in for `email`. */
const signedIn = (email = EMAIL) => {
  const dir = join(tempDir("lm-usage-signin-dir-", cleanup), "us_0123456789abcdef");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ email }));
  return dir;
};
const ACCOUNT = { email: EMAIL, plan: "max" };

const R5 = "2026-12-14T14:00:00.000Z";
const R7 = "2026-12-18T09:00:00.000Z";
/** The plan rows (SDKUsageReport.rate_limits.limits), every documented and one unknown kind, plus spend that must be ignored. */
const FULL_LIMITS = [
  { kind: "session", group: "session", percent: 0, resets_at: R5, severity: "normal", is_active: true },
  { kind: "weekly_all", group: "weekly", percent: 37, resets_at: R7, severity: "normal", is_active: false },
  { kind: "weekly_scoped", group: "weekly", percent: 100, resets_at: R7, scope: { model: { display_name: "Opus" } }, severity: "critical", is_active: false },
  { kind: "weekly_scoped", group: "weekly", percent: 12.5, resets_at: null, scope: { model: { display_name: "Sonnet" } }, severity: "normal", is_active: false },
  { kind: "weekly_scoped", group: "weekly", percent: 140, resets_at: R7, scope: { surface: { display_name: "Design" } }, severity: "critical", is_active: false },
  { kind: "monthly_new", group: "other", percent: 3, severity: "normal", is_active: false },
];
const FULL_WINDOWS: UsageWindow[] = [
  { name: "plan", kind: "five_hour", usedPercent: 0, windowMinutes: 300, resetsAt: Date.parse(R5) },
  { name: "plan", kind: "seven_day", usedPercent: 37, windowMinutes: 10080, resetsAt: Date.parse(R7) },
  { name: "plan", kind: "seven_day_opus", usedPercent: 100, windowMinutes: 10080, resetsAt: Date.parse(R7), limitReached: true },
  { name: "plan", kind: "seven_day_sonnet", usedPercent: 12.5, windowMinutes: 10080, resetsAt: null },
  { name: "plan", kind: "weekly_scoped", usedPercent: 100, windowMinutes: null, resetsAt: Date.parse(R7), limitReached: true },
  { name: "plan", kind: "monthly_new", usedPercent: 3, windowMinutes: null, resetsAt: null },
];
const read = (claude: ReturnType<typeof fake>, env: Record<string, string> = {}, o: { dir?: string; email?: string; timeoutMs?: number; sdk?: () => Promise<AgentSdk> } = {}) =>
  usageSigninReader({ binary: claude.bin, env, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(o.sdk ? { sdk: o.sdk } : {}) })
    .read(o.dir ?? signedIn(), o.email ?? EMAIL);

test("the session options: the host's binary, the empty cwd, exactly env, NO filesystem settings, no MCP, hooks or connectors, nothing persisted", () => {
  const abortController = new AbortController();
  const options = usageReadOptions({ binary: "/synthetic/claude", cwd: "/synthetic/cwd", env: { PATH: "/usr/bin" }, abortController });
  expect(typeof options.stderr).toBe("function");
  expect({ ...options, stderr: undefined }).toEqual({
    pathToClaudeCodeExecutable: "/synthetic/claude", cwd: "/synthetic/cwd", env: { PATH: "/usr/bin" },
    settingSources: [], strictMcpConfig: true, mcpServers: {}, mcpServersDelivery: "argv",
    settings: { disableAllHooks: true, disableClaudeAiConnectors: true }, settingsDelivery: "argv",
    persistSession: false, abortController, stderr: undefined,
  });
});

test("one read: the exact command line (empty --setting-sources), the account check, one /usage sent, a fresh empty cwd removed afterwards, and the mapped plan rows (extra_usage ignored)", async () => {
  const claude = fake();
  claude.out(usage(FULL_LIMITS));
  const dir = signedIn();
  const outcome = await read(claude, {}, { dir });
  expect(outcome).toEqual({ ok: true, windows: FULL_WINDOWS, account: ACCOUNT });
  expect(claude.runs()).toBe(1);
  // What the pinned SDK actually started: streaming input, no prompt on the command line, no settings sources.
  expect(claude.args(1)).toEqual(["--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
    "--setting-sources=", "--strict-mcp-config", "--no-session-persistence",
    "--settings", '{"disableAllHooks":true,"disableClaudeAiConnectors":true}']);
  expect(claude.sessions()).toEqual([{ n: 1, dir: basename(dir), email: EMAIL }]);
  expect(claude.users(1)).toEqual([{ role: "user", content: "/usage" }]);
  const cwd = claude.cwd(1);
  expect(cwd.entries).toBe("");
  expect(cwd.path).toContain("lm-claude-usage-");
  expect(existsSync(cwd.path)).toBe(false);
  // Spend (extra_usage) and the session cost never become windows.
  expect(JSON.stringify(outcome)).not.toMatch(/1234|5000|24\.68|USD|cost/);
});

test("environment: no credential variable reaches the run, CLAUDE_CONFIG_DIR is the sign-in's own directory (never the owner's), and each nonessential-traffic variable only when the owner set it", async () => {
  const owned = {
    CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "synthetic-refresh", ANTHROPIC_API_KEY: "synthetic-key",
    ANTHROPIC_AUTH_TOKEN: "synthetic-bearer", ANTHROPIC_BASE_URL: "http://synthetic.invalid", CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "1000",
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CONFIG_DIR: "/synthetic/owner-claude-config",
  };
  expect(Object.keys(usageReadEnv(owned)).filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(k))).toEqual([]);
  expect(usageSigninEnv("/synthetic/us_dir", owned).CLAUDE_CONFIG_DIR).toBe("/synthetic/us_dir");
  // Through a real spawn of the fake: what the process actually received.
  for (const [env, privacy] of [
    [owned, {}],
    [{ ...owned, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }],
    [{ ...owned, DISABLE_NONESSENTIAL_TRAFFIC: "1" }, { DISABLE_NONESSENTIAL_TRAFFIC: "1" }],
  ] as const) {
    const claude = fake();
    claude.out(usage([]));
    const dir = signedIn();
    await read(claude, env, { dir });
    const names = claude.env(1);
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_API_KEY_HELPER_TTL_MS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) expect(names).not.toContain(name);
    expect(names.filter((n) => n.startsWith("ANTHROPIC_"))).toEqual([]);
    // The session ran in the sign-in's directory and found its sign-in there.
    expect(claude.sessions()).toEqual([{ n: 1, dir: basename(dir), email: EMAIL }]);
    // Never added by the reader; the owner's own setting is kept as it is.
    expect(JSON.parse(JSON.stringify(claude.privacy(1)))).toEqual(privacy);
  }
});

// This sandbox refuses kill() (EPERM), so the fake's wait outlives the test here; on a
// host the process is terminated. Either way the read returns at its timeout.
test("a run that times out is probe_failed at the timeout, without waiting for the process, and the temp cwd is removed", async () => {
  const claude = fake();
  claude.sleep();
  const started = Date.now();
  expect(await readUsage({ binary: claude.bin, env: usageSigninEnv(signedIn(), {}), email: EMAIL, timeoutMs: 300 })).toEqual({ ok: false, code: "probe_failed" });
  expect(Date.now() - started).toBeLessThan(1500);
  expect(existsSync(claude.cwd(1).path)).toBe(false);
});

test("model activity in a /usage run is reported to the caller (inference), whose breaker stops reads; a local command's num_turns alone is not activity", async () => {
  for (const tripping of [result({ num_turns: 1, local_command: undefined }), result({ total_cost_usd: 0.01 }),
    result({ modelUsage: { "synthetic-model": { inputTokens: 5, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 } } })]) {
    const claude = fake();
    claude.out([init, assistant(report(FULL_LIMITS)), tripping]);
    expect(await read(claude)).toEqual({ ok: false, code: "unsupported", inference: true, account: ACCOUNT });
  }
  expect(parseClaudeUsage([init, assistant(report([])), result({ num_turns: 1 })])).toEqual({ ok: true, windows: [] });
});

test("checkAccount: the Anthropic API, no API key, a subscription, an email, and (for a read) exactly the recorded email", () => {
  const good = { email: EMAIL, organization: "Synthetic Org", subscriptionType: "max", tokenSource: "claude.ai", apiProvider: "firstParty" };
  expect(checkAccount(good)).toEqual({ ok: true, account: ACCOUNT });
  expect(checkAccount(good, EMAIL)).toEqual({ ok: true, account: ACCOUNT });
  expect(checkAccount({ ...good, apiProvider: undefined })).toEqual({ ok: true, account: ACCOUNT }); // absent: allowed
  expect(checkAccount({ ...good, apiKeySource: "none" })).toEqual({ ok: true, account: ACCOUNT });
  for (const bad of [
    { ...good, apiProvider: "bedrock" }, { ...good, apiProvider: "gateway" }, { ...good, apiProvider: "vertex" },
    { ...good, apiKeySource: "ANTHROPIC_API_KEY" }, { ...good, apiKeySource: "apiKeyHelper" }, { ...good, apiKeySource: "/login managed key" },
    { ...good, subscriptionType: undefined }, { ...good, subscriptionType: "" },
    { ...good, email: undefined }, { ...good, email: "" },
  ]) expect(checkAccount(bad)).toEqual({ ok: false, code: "unsupported" });
  expect(checkAccount(good, "someone-else@example.test")).toEqual({ ok: false, code: "unsupported" });
  expect(checkAccount({ ...good, email: EMAIL.toUpperCase() }, EMAIL)).toEqual({ ok: false, code: "unsupported" });
  for (const bad of [undefined, null, "x", []]) expect(checkAccount(bad)).toEqual({ ok: false, code: "probe_failed" });
});

/** Each starts one session, which the account check closes: zero user messages, unsupported, no reason. */
const ACCOUNT_REFUSALS: [string, Record<string, unknown>][] = [
  ["wrong apiProvider (bedrock)", { apiProvider: "bedrock" }],
  ["an API key in play (apiKeySource)", { apiKeySource: "ANTHROPIC_API_KEY" }],
  ["no subscription (subscriptionType missing)", { subscriptionType: null }],
  ["email mismatch (another account in this directory)", { email: "someone-else@example.test" }],
];
for (const [name, override] of ACCOUNT_REFUSALS) {
  test("account check, " + name + ": zero user messages, unsupported, nothing reported", async () => {
    const claude = fake();
    claude.out(usage(FULL_LIMITS)); // what the fake would print if "/usage" were sent
    claude.accountOf(EMAIL, override);
    expect(await read(claude)).toEqual({ ok: false, code: "unsupported" });
    expect(claude.runs()).toBe(1);
    expect(claude.users(1)).toEqual([]);
    expect(claude.usageRuns()).toEqual([]);
  });
}

test("readAccount: the account a directory is signed in to, from a session that sends nothing; a refused account is unsupported", async () => {
  const claude = fake();
  claude.out(usage(FULL_LIMITS));
  const dir = signedIn();
  expect(await readAccount({ binary: claude.bin, env: usageSigninEnv(dir, {}) })).toEqual({ ok: true, account: ACCOUNT });
  claude.accountOf(EMAIL, { apiKeySource: "apiKeyHelper" });
  expect(await readAccount({ binary: claude.bin, env: usageSigninEnv(dir, {}) })).toEqual({ ok: false, code: "unsupported" });
  claude.init("exit", 3);
  expect(await readAccount({ binary: claude.bin, env: usageSigninEnv(dir, {}) })).toEqual({ ok: false, code: "probe_failed" });
  expect(claude.runs()).toBe(3);
  expect([claude.users(1), claude.users(2), claude.users(3)]).toEqual([[], [], []]);
});

const CUSTOM_USAGE = { name: "usage", description: "My usage skill", argumentHint: "" };
const HELP = BUILTIN_USAGE[1]!;
const unmarked = (c: object) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== "builtin"));

test("usageGate: send only for exactly one usage row marked builtin; a custom-only row is named only when the CLI marks its own", () => {
  expect(usageGate(BUILTIN_USAGE)).toEqual({ send: true });
  expect(usageGate([HELP])).toEqual({ send: false, code: "unsupported" }); // missing
  expect(usageGate([unmarked(BUILTIN_USAGE[0]!), unmarked(HELP)])).toEqual({ send: false, code: "unsupported" }); // older CLI: no marker anywhere
  expect(usageGate([BUILTIN_USAGE[0], CUSTOM_USAGE, HELP])).toEqual({ send: false, code: "unsupported" }); // duplicated
  expect(usageGate([CUSTOM_USAGE, HELP])).toEqual({ send: false, code: "unsupported", reason: "custom_usage" }); // shadowed
  expect(usageGate([{ ...BUILTIN_USAGE[0], builtin: false }, HELP])).toEqual({ send: false, code: "unsupported", reason: "custom_usage" });
  expect(usageGate([{ ...BUILTIN_USAGE[0], builtin: "true" }, HELP])).toEqual({ send: false, code: "unsupported", reason: "custom_usage" });
  for (const bad of [[], undefined, null, "usage", { usage: true }]) expect(usageGate(bad)).toEqual({ send: false, code: "probe_failed" });
  // An alias is not a name: a custom row aliased "usage" next to the builtin row changes nothing.
  expect(usageGate([...BUILTIN_USAGE, { ...CUSTOM_USAGE, name: "my-usage", aliases: ["usage"] }])).toEqual({ send: true });
});

/** Each starts a session, sends zero user messages and shows no model activity (the breaker stays off). */
const GATE_REFUSALS: [string, (c: ReturnType<typeof fake>) => void, object][] = [
  ["missing: no usage row", (c) => c.commands([HELP]), { code: "unsupported", account: ACCOUNT }],
  ["older CLI: no builtin field on any row", (c) => c.commands([unmarked(BUILTIN_USAGE[0]!), unmarked(HELP)]), { code: "unsupported", account: ACCOUNT }],
  ["duplicated: a builtin and a custom usage row", (c) => c.commands([BUILTIN_USAGE[0], CUSTOM_USAGE, HELP]), { code: "unsupported", account: ACCOUNT }],
  ["shadowed: a custom usage row only", (c) => c.commands([CUSTOM_USAGE, HELP]), { code: "unsupported", reason: "custom_usage", account: ACCOUNT }],
  ["empty list", (c) => c.commands([]), { code: "probe_failed", account: ACCOUNT }],
  ["init failure: the process exits", (c) => c.init("exit"), { code: "probe_failed" }],
  ["init failure: an error answer", (c) => c.init("error"), { code: "probe_failed" }],
];
for (const [name, setup, expected] of GATE_REFUSALS) {
  const outcome = expected as { code: string; reason?: string };
  test("gate, " + name + ": zero user messages, " + outcome.code + (outcome.reason ? " with the custom reason" : ", no reason"), async () => {
    const claude = fake();
    // A report the fake would print if anything were sent: it must never come back.
    claude.out(usage(FULL_LIMITS));
    setup(claude);
    expect(await read(claude)).toEqual({ ok: false, ...expected } as never);
    expect(claude.runs()).toBe(1);
    expect(claude.users(1)).toEqual([]);
  });
}

test("the single builtin row: exactly one user message, \"/usage\", and the report it brought", async () => {
  const claude = fake();
  claude.commands([...BUILTIN_USAGE, { ...CUSTOM_USAGE, name: "usage-report" }]);
  claude.out(usage([FULL_LIMITS[1]!]));
  expect(await read(claude)).toEqual({ ok: true, windows: [FULL_WINDOWS[1]!], account: ACCOUNT });
  expect(claude.users(1)).toEqual([{ role: "user", content: "/usage" }]);
});

test("privacy: rate_limits null with a nonessential-traffic variable present is unsupported with the privacy reason; without one no reason", async () => {
  for (const [env, reason] of [
    [{ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, "privacy"],
    [{ DISABLE_NONESSENTIAL_TRAFFIC: "1" }, "privacy"],
    [{}, undefined],
  ] as const) {
    const claude = fake();
    claude.out(usage(null));
    expect(await read(claude, env)).toEqual({ ok: false, code: "unsupported", ...(reason ? { reason } : {}), account: ACCOUNT });
    expect(claude.users(1)).toEqual([{ role: "user", content: "/usage" }]);
  }
  // The variable alone names nothing: a report that came back is shown, and other failures keep their code.
  const claude = fake();
  claude.out(usage([FULL_LIMITS[1]!]), 1);
  claude.out([init, assistant({ error: "rate_limit" }), result({ api_error_status: 429 })], 2);
  expect(await read(claude, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" })).toEqual({ ok: true, windows: [FULL_WINDOWS[1]!], account: ACCOUNT });
  expect(await read(claude, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" })).toEqual({ ok: false, code: "rate_limited", account: ACCOUNT });
});

test("no usage_report (e.g. managed policy or an outranking credential): unsupported with no reason, and no model activity", async () => {
  const claude = fake();
  claude.out([init, assistant(), result()]);
  expect(await read(claude)).toEqual({ ok: false, code: "unsupported", account: ACCOUNT });
  expect(claude.users(1)).toEqual([{ role: "user", content: "/usage" }]);
});

test("the SDK loads only when a session starts: building a reader and asking its version load nothing", async () => {
  let loads = 0;
  const sdk = async () => { loads++; return loadAgentSdk(); };
  const claude = fake();
  claude.out(usage([]));
  const reader = usageSigninReader({ binary: claude.bin, env: {}, sdk });
  expect(reader.version()).toEqual([2, 1, 346]);
  expect([loads, claude.runs()]).toEqual([0, 0]);
  expect(await reader.read(signedIn(), EMAIL)).toEqual({ ok: true, windows: [], account: ACCOUNT });
  expect([loads, claude.runs()]).toEqual([1, 1]);
});

// Scoped per #2137 r21: packages/cli/src only, and not claude.ts (agent turns). No file there runs
// `claude setup-token`, so nothing else is skipped. usageSignins.ts keeps its auth login/status/logout spawns.
const NOT_SCANNED = new Set(["claude.ts"]);
test("source: usageSigninRead.ts is the only file in packages/cli/src (claude.ts aside) that names the SDK, holds the \"/usage\" message or calls query()", () => {
  const dir = join(import.meta.dir, "..", "src");
  const hits: Record<string, string[]> = { sdk: [], usage: [], query: [] };
  const scanned: string[] = [];
  for (const f of new Bun.Glob("**/*.{ts,tsx}").scanSync(dir)) {
    if (NOT_SCANNED.has(f)) continue;
    scanned.push(f);
    const text = readFileSync(join(dir, f), "utf8");
    const code = text.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join("\n");
    if (text.includes("claude-agent-sdk")) hits.sdk!.push(f);
    if (/content:\s*["'`]\/usage["'`]/.test(code)) hits.usage!.push(f);
    if (/\.query\(\s*\{\s*prompt/.test(code)) hits.query!.push(f);
  }
  expect(scanned).toEqual(expect.arrayContaining(["usageSignins.ts", "teamCredentials.ts", "main.ts", "claudeUsage.ts", "hostAccounts.ts"]));
  expect(hits).toEqual({ sdk: ["usageSigninRead.ts"], usage: ["usageSigninRead.ts"], query: ["usageSigninRead.ts"] });
  const text = readFileSync(join(dir, "usageSigninRead.ts"), "utf8");
  const uses = text.split("\n").filter((l) => l.includes("@anthropic-ai/claude-agent-sdk") && !/^\s*(\/\/|\*|\/\*\*)/.test(l));
  expect(uses.map((l) => l.trim())).toEqual([
    'import type { Options, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";',
    'export type AgentSdk = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "query">;',
    'export const loadAgentSdk = (): Promise<AgentSdk> => import("@anthropic-ai/claude-agent-sdk");',
    'export const resolveAgentSdk = (): string => Bun.resolveSync("@anthropic-ai/claude-agent-sdk", import.meta.dir);',
  ]);
});

test("SDK presence (#2137 r29): resolve-only from packages/cli/src, cached for the reader's lifetime; a resolver that throws means absent", () => {
  // This checkout has it installed: the resolver finds the package's entry without loading it.
  expect(resolveAgentSdk()).toContain(join("@anthropic-ai", "claude-agent-sdk"));
  expect(usageSigninReader({ binary: "/nonexistent/claude" }).sdkPresent()).toBe(true);
  let missing = 0, found = 0;
  const absent = usageSigninReader({ binary: "/nonexistent/claude", resolveSdk: () => { missing++; throw new Error("Cannot find package"); } });
  expect([absent.sdkPresent(), absent.sdkPresent(), absent.sdkPresent()]).toEqual([false, false, false]);
  const present = usageSigninReader({ binary: "/nonexistent/claude", resolveSdk: () => { found++; return "/resolved/sdk.mjs"; } });
  expect([present.sdkPresent(), present.sdkPresent()]).toEqual([true, true]);
  expect({ missing, found }).toEqual({ missing: 1, found: 1 });
});
