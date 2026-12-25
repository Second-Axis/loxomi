// Claude Code's own sign-in on this host has NO usage read (#2189). The
// ungated `claude -p "/usage"` spawn of #1878 is removed, so nothing here starts
// a process and no setting can bring that read back. A read returns only through
// a reader that gates before any prompt (an Agent SDK one was tried in #2189 16d5a08)
// and only once loading the owner's user settings is shown safe for it.
//
// What stays is what such a reader and the host's generation logic share:
//   - the types a reader implements (ClaudeUsageReader, ClaudeUsageResult);
//   - the version gate (CLAUDE_USAGE_SINCE, usageVersionOk), which a reader must
//     pass before any spawn;
//   - the environment builder that keeps credential variables out (claudeUsageEnv);
//   - the parser of a /usage session's messages (parseClaudeUsage,
//     claudeUsageWindows), with the model-activity check behind the breaker.
// The /usage report: an assistant message carrying `usage_report` (Agent SDK
// TypeScript reference, SDKAssistantMessage.usage_report and SDKUsageReport),
// only for a claude.ai credential with a known plan type or the user:profile
// scope, not on usage-based billing. A `claude setup-token` token never
// qualifies ("carries only the user:inference scope").
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { childEnv } from "./accounts";
import type { UsageWindow } from "./teamCredentials";

/** Claude Code 2.1.273 added usage_report; 2.1.277 relays only rows from a live
 *  server reply, none while the usage fetch fails (Agent SDK CHANGELOG 0.3.273,
 *  0.3.277, each "parity with Claude Code" of the same version). */
export const CLAUDE_USAGE_SINCE = [2, 1, 277] as const;

export type ClaudeUsageCode = "signed_out" | "rate_limited" | "probe_failed" | "unsupported";
/** Affirmative evidence behind a failure, which the host turns into a fixed sentence (CHECK_DETAILS):
 *  "custom_usage": the session listed one command named usage, not Claude Code's own, on a CLI that marks its own;
 *  "privacy": a nonessential-traffic variable is present in the read's environment and no report came back. */
export type ClaudeUsageReason = "custom_usage" | "privacy";
export type ClaudeUsageResult =
  | { ok: true; windows: UsageWindow[] }
  /** inference: the run showed model activity; the caller stops reading for this version. */
  | { ok: false; code: ClaudeUsageCode; inference?: true; reason?: ClaudeUsageReason };

/**
 * A usage read of Claude Code's own sign-in, injected into HostAccountsSource.
 * The host wires none today (main.ts), so the sign-in row is not live. A reader
 * must gate before any prompt; fixtures use an in-process fake.
 */
export interface ClaudeUsageReader {
  /** Installed version, or null when unknown. */
  version(): number[] | null;
  /** One gated /usage read. Never throws. */
  read(signal?: AbortSignal): Promise<ClaudeUsageResult>;
}

export function usageVersionOk(version: number[] | null): version is number[] {
  if (!version) return false;
  for (let i = 0; i < CLAUDE_USAGE_SINCE.length; i++) {
    const [have, need] = [version[i] ?? 0, CLAUDE_USAGE_SINCE[i]!];
    if (have !== need) return have > need;
  }
  return true;
}

/** The binary agent turns use (engines.ts): ~/.local/bin/claude when installed there, else PATH. */
export function hostClaudeBinary() {
  const installed = join(homedir(), ".local", "bin", "claude");
  return existsSync(installed) ? installed : "claude";
}

/** Every variable that would make Claude Code authenticate with something other
 *  than the sign-in: cloud providers, ANTHROPIC_* (auth token, API key, base URL,
 *  profile), CLAUDE_CODE_OAUTH_* (a setup token) and the apiKeyHelper TTL. */
const CREDENTIAL_ENV = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH_|CLAUDE_CODE_API_KEY_HELPER|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)$|AWS_BEARER_TOKEN_BEDROCK$)/;

/**
 * The reader's environment: the agent child allowlist (childEnv), plus the
 * owner's CLAUDE_CONFIG_DIR, where Claude Code keeps that sign-in and keys its
 * Keychain entry (authentication, "Credential management"), the same directory
 * the host's sign-in detection looks in. The owner's own
 * CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC stays when set; the reader never adds it.
 */
export function claudeUsageEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = childEnv();
  if (source.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = source.CLAUDE_CONFIG_DIR;
  if (source.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== undefined)
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = source.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  for (const key of Object.keys(env)) if (CREDENTIAL_ENV.test(key)) delete env[key];
  return env;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const positive = (v: unknown) => typeof v === "number" && v > 0;
const MESSAGE_TOKENS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];
const MODEL_TOKENS = ["inputTokens", "outputTokens", "thinkingTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "webSearchRequests", "costUSD"];

/** Any sign the run reached a model: tokens, cost, or turns outside a local command.
 *  `local_command` is set on a result "that a command completed without entering
 *  the agent loop" and absent on every turn that entered it (SDKResultMessage). */
function modelActivity(messages: Obj[], result: Obj | undefined) {
  for (const m of messages) {
    if (m.type === "assistant" && isObj(m.message) && isObj(m.message.usage) && MESSAGE_TOKENS.some((k) => positive((m.message as Obj & { usage: Obj }).usage[k])))
      return true;
  }
  if (!result) return false;
  if (positive(result.total_cost_usd)) return true;
  if (isObj(result.usage) && MESSAGE_TOKENS.some((k) => positive((result.usage as Obj)[k]))) return true;
  if (isObj(result.modelUsage) && Object.values(result.modelUsage).some((u) => isObj(u) && MODEL_TOKENS.some((k) => positive(u[k])))) return true;
  return result.local_command !== "usage" && positive(result.num_turns);
}

/**
 * The plan's usage rows as windows, in the server's order. `kind` maps the
 * documented meters (session, weekly_all, weekly_scoped for Opus or Sonnet);
 * any other row keeps its own kind and no window length. A percent the row
 * didn't carry is null, never 0. extra_usage (usage-credit spend) and the
 * session cost are not quota and never become windows.
 */
export function claudeUsageWindows(limits: unknown[]): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const row of limits) {
    if (!isObj(row) || typeof row.kind !== "string" || !row.kind) continue;
    const percent = typeof row.percent === "number" && Number.isFinite(row.percent) ? Math.min(100, Math.max(0, row.percent)) : null;
    const reset = typeof row.resets_at === "string" ? Date.parse(row.resets_at) : NaN;
    const scope = isObj(row.scope) && isObj(row.scope.model) && typeof row.scope.model.display_name === "string"
      ? row.scope.model.display_name.trim().toLowerCase() : undefined;
    let kind = row.kind;
    let windowMinutes: number | null = null;
    if (row.kind === "session") [kind, windowMinutes] = ["five_hour", 300];
    else if (row.kind === "weekly_all") [kind, windowMinutes] = ["seven_day", 10080];
    else if (row.kind === "weekly_scoped" && (scope === "opus" || scope === "sonnet")) [kind, windowMinutes] = ["seven_day_" + scope, 10080];
    windows.push({
      name: "plan", kind, usedPercent: percent, windowMinutes, resetsAt: Number.isFinite(reset) ? reset : null,
      ...(percent !== null && percent >= 100 ? { limitReached: true as const } : {}),
    });
  }
  return windows;
}

/** The outcome of one /usage session from its messages (SDKMessage / stream-json shapes). Pure. */
export function parseClaudeUsage(messages: unknown[]): ClaudeUsageResult {
  const objs = messages.filter(isObj);
  const assistant = objs.find((m) => m.type === "assistant" && (m.parent_tool_use_id ?? null) === null);
  const result = [...objs].reverse().find((m) => m.type === "result");
  if (modelActivity(objs, result)) return { ok: false, code: "unsupported", inference: true };
  // SDKAssistantMessageError: "A 429 against your quota is 'rate_limit'". api_error_status is the HTTP status.
  if (assistant?.error === "rate_limit" || result?.api_error_status === 429) return { ok: false, code: "rate_limited" };
  if (assistant?.error === "authentication_failed" || result?.api_error_status === 401) return { ok: false, code: "signed_out" };
  if (!assistant) return { ok: false, code: "probe_failed" };
  const report = assistant.usage_report;
  // Absent: not a qualifying credential (API key, setup token, usage-based billing) or text only.
  if (!isObj(report) || !isObj(report.rate_limits)) return { ok: false, code: "unsupported" };
  const limits = report.rate_limits.limits;
  // null: "Claude Code has no rows to report", e.g. while the usage fetch is failing.
  if (!Array.isArray(limits)) return { ok: false, code: "probe_failed" };
  // [] is "checked, nothing reported".
  return { ok: true, windows: claudeUsageWindows(limits) };
}
