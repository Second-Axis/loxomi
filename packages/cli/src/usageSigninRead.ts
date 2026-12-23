// The /usage read of a usage sign-in (#2137), through the Agent SDK. This
// module is used by usage sign-ins only; Claude Code's own sign-in on this
// host has no reader (claudeUsage.ts, main.ts). It is the only file in
// packages/cli/src that holds the "/usage" message or calls the SDK's query().
// The gated session is #2189 16d5a08's, moved here; #2137 r21 changed what a
// session loads and added the account check.
//
// The read: the `/usage` local command in an Agent SDK session. Claude Code
// answers it with an assistant message that carries `usage_report` (Agent SDK
// TypeScript reference, SDKAssistantMessage.usage_report and SDKUsageReport),
// but only for a claude.ai credential with a known plan type or the
// user:profile scope, not on usage-based billing.
//
// Each session, in order:
//   1. Version gate before any spawn (the caller, with CLAUDE_USAGE_SINCE and
//      USAGE_SIGNIN_SINCE). An older or unknown Claude Code could hand
//      "/usage" to the model as a prompt.
//   2. Runs in the sign-in's own LM-owned CLAUDE_CONFIG_DIR, with no
//      filesystem settings at all (settingSources [], the SDK's documented
//      isolation mode): no user or project settings, hooks or helpers load.
//      Managed policy still applies; if it blocks the read, the read fails
//      closed (unsupported). No MCP servers, hooks or claude.ai connectors (the
//      flag layer), no session kept, an empty temp directory as cwd, and no
//      credential variable in the environment, so Claude Code falls through to
//      that directory's sign-in. The owner's nonessential-traffic switches
//      pass through untouched; none is ever added or stripped.
//   3. Before any user message, on the same session: accountInfo() (the
//      initialize answer's AccountInfo, sdk.d.ts) must show the Anthropic API
//      (apiProvider absent or "firstParty"), no API key in play (apiKeySource
//      absent or "none"), a subscription (subscriptionType), and, for a read,
//      the email recorded when the owner added this sign-in. Anything else:
//      unsupported, and nothing is sent.
//   4. Gate before any prompt: "/usage" is sent only when the initialize answer
//      lists exactly one command named usage and that row is Claude Code's own
//      (builtin === true). Anything else closes the session with nothing sent.
//   5. A result showing any model activity trips the caller's circuit breaker.
// Only the structured report and the account fields above are read. The text
// output is never parsed, and nothing from the run (stderr, text, identifiers,
// the email) is logged.
//
// The Agent SDK (@anthropic-ai/claude-agent-sdk, exact pin) is loaded here only,
// by a dynamic import when a session starts: Codex, setup-token and member paths
// never load it. It drives the host's own Claude Code binary
// (pathToClaudeCodeExecutable), never a bundled one (none is installed: the
// root package.json overrides its platform packages to an empty stub).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Types only: erased at runtime. The module itself is loaded by loadAgentSdk().
import type { Options, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { claudeCodeVersion } from "./claude";
import { claudeUsageEnv, hostClaudeBinary, parseClaudeUsage, type ClaudeUsageCode, type ClaudeUsageReason, type ClaudeUsageResult } from "./claudeUsage";

export const USAGE_READ_TIMEOUT_MS = 20_000;
/** The messages of one /usage session are a few KiB; more than this is not a usage report. */
const MAX_OUTPUT = 1024 * 1024;

/** The owner's nonessential-traffic switches. Passed through when set, never added or stripped. */
const PRIVACY_ENV = ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_NONESSENTIAL_TRAFFIC"] as const;

/**
 * The read's environment: claudeUsageEnv (the agent child allowlist, no
 * credential variable), plus every one of the owner's nonessential-traffic
 * switches (PRIVACY_ENV) that is set. The reader never adds them.
 */
export function usageReadEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env = claudeUsageEnv(source);
  for (const name of PRIVACY_ENV) if (source[name] !== undefined) env[name] = source[name]!;
  return env;
}

/** Every command in a usage sign-in's directory (login, status, logout, reads): usageReadEnv with
 *  CLAUDE_CONFIG_DIR set to that directory, never the owner's own. */
export function usageSigninEnv(dir: string, source: Record<string, string | undefined> = process.env): Record<string, string> {
  return { ...usageReadEnv(source), CLAUDE_CONFIG_DIR: dir };
}

/**
 * The session's options (Agent SDK TypeScript reference, Options): the host's
 * own binary (pathToClaudeCodeExecutable), the empty temp cwd, exactly `env`
 * (the SDK adds only its own entrypoint markers), no filesystem settings
 * (settingSources []: "Pass [] to disable filesystem settings (SDK isolation
 * mode)"), no MCP server (strictMcpConfig with none passed), hooks and claude.ai
 * connectors off in the flag layer (settings, delivered on the command line so
 * any gated version reads it), and no session saved (persistSession false).
 * Nothing is written to any settings file.
 */
export function usageReadOptions(o: { binary: string; cwd: string; env: Record<string, string>; abortController: AbortController }): Options {
  return {
    pathToClaudeCodeExecutable: o.binary,
    cwd: o.cwd,
    env: o.env,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    mcpServersDelivery: "argv",
    settings: { disableAllHooks: true, disableClaudeAiConnectors: true },
    settingsDelivery: "argv",
    persistSession: false,
    abortController: o.abortController,
    // Never read, logged or kept.
    stderr: () => {},
  };
}

export type UsageGate = { send: true } | { send: false; code: ClaudeUsageCode; reason?: ClaudeUsageReason };
/**
 * Whether "/usage" may be sent in a session whose initialize answer listed
 * `commands` (SDKControlInitializeResponse.commands). Only when exactly one row
 * is named usage and that row has builtin === true: SlashCommand.builtin is
 * "True when the command is Claude Code's own; absent for a command defined by
 * a user, project, plugin or MCP server" (sdk.d.ts, SlashCommand), and on
 * `name`: "An older Claude Code can list a name twice: /name then runs the row
 * marked `builtin`, if there is one" - two rows are refused here all the same.
 * A single usage row without the marker is a custom command only when the list
 * marks some other row builtin (this Claude Code marks its own); otherwise the
 * CLI predates the marker and nothing tells them apart. Pure.
 */
export function usageGate(commands: unknown): UsageGate {
  if (!Array.isArray(commands) || commands.length === 0) return { send: false, code: "probe_failed" };
  const rows = commands.filter((c): c is SlashCommand => isObj(c) && c.name === "usage");
  if (rows.length === 1 && rows[0]!.builtin === true) return { send: true };
  if (rows.length !== 1) return { send: false, code: "unsupported" };
  const marks = commands.some((c) => isObj(c) && c.builtin === true);
  return marks ? { send: false, code: "unsupported", reason: "custom_usage" } : { send: false, code: "unsupported" };
}

/** The account a usage sign-in is signed in to: the email and the plan (AccountInfo.subscriptionType). Owner only. */
export type SigninAccount = { email: string; plan: string };
export type AccountCheck = { ok: true; account: SigninAccount } | { ok: false; code: ClaudeUsageCode };
/**
 * The account check before anything is sent (#2137 r14/r21), on accountInfo()
 * (sdk.d.ts AccountInfo): the Anthropic API ("Anthropic OAuth login only
 * applies when firstParty"), no API key in play, a subscription, an email and,
 * when `email` is given, exactly that email. Any other answer is unsupported:
 * the read would not be this sign-in's plan usage. Pure.
 */
export function checkAccount(info: unknown, email?: string): AccountCheck {
  if (!isObj(info)) return { ok: false, code: "probe_failed" };
  if (info.apiProvider !== undefined && info.apiProvider !== "firstParty") return { ok: false, code: "unsupported" };
  if (info.apiKeySource !== undefined && info.apiKeySource !== "none") return { ok: false, code: "unsupported" };
  if (typeof info.subscriptionType !== "string" || !info.subscriptionType) return { ok: false, code: "unsupported" };
  if (typeof info.email !== "string" || !info.email) return { ok: false, code: "unsupported" };
  if (email !== undefined && info.email !== email) return { ok: false, code: "unsupported" };
  return { ok: true, account: { email: info.email, plan: info.subscriptionType } };
}

/** The SDK module, loaded on the first session only. Injectable so fixtures can count loads. */
export type AgentSdk = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "query">;
export const loadAgentSdk = (): Promise<AgentSdk> => import("@anthropic-ai/claude-agent-sdk");
/** Resolve-only (#2137 r29): where the SDK would load from, resolved from packages/cli/src. Never imports
 *  or runs it. Throws when it isn't installed (a tree that hasn't run `bun install` since it was added). */
export const resolveAgentSdk = (): string => Bun.resolveSync("@anthropic-ai/claude-agent-sdk", import.meta.dir);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** One read's outcome, with the account the session showed once its check passed. */
export type SigninReadResult = ClaudeUsageResult & { account?: SigninAccount };
type SessionOpts = { binary: string; env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; sdk?: () => Promise<AgentSdk> };

/**
 * One gated session. It starts with no user message; its initialize answer
 * (Query.initializationResult(), available before a prompt) gives the account
 * check and, for a read (`email` given), the usage gate, which decide whether
 * "/usage" is sent at all. Without `email` nothing is ever sent: the session
 * only reports the account. Any start, initialize, read or timeout failure is
 * probe_failed. On timeout or abort the session is aborted (the SDK ends the
 * process) and nothing more is read from it.
 */
async function session(o: SessionOpts, email: string | undefined): Promise<SigninReadResult> {
  let dir: string | undefined;
  let close: (() => void) | undefined;
  const abortController = new AbortController();
  let failed = false;
  let stop!: () => void;
  const stopped = new Promise<"stopped">((resolve) => { stop = () => resolve("stopped"); });
  const kill = () => {
    if (failed) return;
    failed = true;
    abortController.abort();
    stop();
  };
  // The prompt stream: empty until the checks decide, then "/usage" once (or nothing), held open
  // until the result so the session isn't ended under it.
  let decide!: (message: SDKUserMessage | null) => void;
  const decision = new Promise<SDKUserMessage | null>((resolve) => { decide = resolve; });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    const message = await decision;
    if (!message) return;
    yield message;
    await finished;
  }
  const timer = setTimeout(kill, o.timeoutMs ?? USAGE_READ_TIMEOUT_MS);
  o.signal?.addEventListener("abort", kill, { once: true });
  try {
    if (o.signal?.aborted) return { ok: false, code: "probe_failed" };
    const sdk = await (o.sdk ?? loadAgentSdk)();
    if (failed) return { ok: false, code: "probe_failed" };
    dir = mkdtempSync(join(tmpdir(), "lm-claude-usage-"));
    const q = sdk.query({ prompt: prompt(), options: usageReadOptions({ binary: o.binary, cwd: dir, env: o.env, abortController }) });
    close = () => { try { q.close(); } catch { /* already closed */ } };
    const init = await Promise.race([q.initializationResult(), stopped]);
    if (init === "stopped") return { ok: false, code: "probe_failed" };
    const info = await Promise.race([q.accountInfo(), stopped]);
    if (info === "stopped") return { ok: false, code: "probe_failed" };
    const checked = checkAccount(info, email);
    if (!checked.ok) {
      decide(null);
      return { ok: false, code: checked.code };
    }
    const account = checked.account;
    if (email === undefined) {
      decide(null);
      return { ok: true, windows: [], account };
    }
    const gate = usageGate(init.commands);
    if (!gate.send) {
      decide(null);
      return { ok: false, code: gate.code, ...(gate.reason ? { reason: gate.reason } : {}), account };
    }
    decide({ type: "user", message: { role: "user", content: "/usage" }, parent_tool_use_id: null });
    const messages: unknown[] = [];
    let size = 0;
    const iterator = q[Symbol.asyncIterator]();
    for (;;) {
      const next = await Promise.race([iterator.next(), stopped]);
      if (next === "stopped" || next.done) break;
      size += JSON.stringify(next.value)?.length ?? 0;
      if (size > MAX_OUTPUT) { kill(); break; }
      messages.push(next.value);
      if (next.value.type === "result") break;
    }
    if (failed) return { ok: false, code: "probe_failed" };
    const outcome = parseClaudeUsage(messages);
    // The fetch is a nonessential request: with the owner's switch present, no report is the switch's doing.
    if (!outcome.ok && outcome.code === "unsupported" && !outcome.inference && PRIVACY_ENV.some((name) => o.env[name] !== undefined))
      return { ...outcome, reason: "privacy", account };
    return { ...outcome, account };
  } catch {
    return { ok: false, code: "probe_failed" };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", kill);
    decide(null);
    finish();
    close?.();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** One /usage read of the sign-in `env` points at (CLAUDE_CONFIG_DIR), only if it is still `email`'s. */
export function readUsage(o: SessionOpts & { email: string }): Promise<SigninReadResult> {
  return session(o, o.email);
}

/** The account a sign-in's directory is signed in to, from a session that sends nothing. */
export async function readAccount(o: SessionOpts): Promise<AccountCheck> {
  const r = await session(o, undefined);
  return r.ok && r.account ? { ok: true, account: r.account } : { ok: false, code: r.ok ? "probe_failed" : r.code };
}

/** What usage sign-ins need from Claude Code, per sign-in directory. Never throws. */
export interface UsageSigninReader {
  /** The Claude Code binary every command runs. */
  readonly binary: string;
  /** The Agent SDK is installed: a resolve-only check, never an import. Cached for the reader's lifetime
   *  (main.ts makes one per host process, so a restart after an install picks it up). */
  sdkPresent(): boolean;
  /** Installed version, or null when unknown. Cached per binary. */
  version(): number[] | null;
  /** The environment of any command in that directory (usageSigninEnv). */
  env(dir: string): Record<string, string>;
  /** The account that directory is signed in to (nothing sent). */
  account(dir: string, signal?: AbortSignal): Promise<AccountCheck>;
  /** One /usage read of that directory, only while it is `email`'s sign-in. */
  read(dir: string, email: string, signal?: AbortSignal): Promise<SigninReadResult>;
}

/** The host's reader: its own claude binary and environment. `sdk` is for fixtures that count SDK loads;
 *  `resolveSdk` for fixtures that stand in for a tree with or without the SDK installed. */
export function usageSigninReader(o: {
  binary?: string; env?: Record<string, string | undefined>; timeoutMs?: number; sdk?: () => Promise<AgentSdk>; resolveSdk?: () => string;
} = {}): UsageSigninReader {
  const binary = o.binary ?? hostClaudeBinary();
  const env = (dir: string) => usageSigninEnv(dir, o.env ?? process.env);
  const opts = (dir: string, signal?: AbortSignal): SessionOpts => ({ binary, env: env(dir), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    ...(signal ? { signal } : {}), ...(o.sdk ? { sdk: o.sdk } : {}) });
  let present: boolean | undefined;
  const resolve = o.resolveSdk ?? resolveAgentSdk;
  return {
    binary, env,
    sdkPresent: () => present ??= (() => { try { return typeof resolve() === "string"; } catch { return false; } })(),
    version: () => claudeCodeVersion(binary),
    account: (dir, signal) => readAccount(opts(dir, signal)),
    read: (dir, email, signal) => readUsage({ ...opts(dir, signal), email }),
  };
}
