import { nativeAction } from "./approvalRelay";
import { mkdtempSync, realpathSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EffortUnsupported, workdirOf, type Account, type Adapter, type Attempt, type Limits, type Outcome, type Workdir } from "@secondaxis/core";
import { claudeUserContent, contextWindowFor } from "@secondaxis/providers";
import { Accounts, childEnv, PLAYWRIGHT_HEADED } from "./accounts";
import { isSigninAccountName } from "./claudeSignin/contract";
import { doctrine, nativeDoctrine, isSubscriptionAccount, isTeamAccount, limited, scrub, transport, type CredentialSource } from "./protocol";

const toolTimeoutMs = 10 * 60_000;

const FILE_STEPS: Record<string, string> = { Read: "Read", Edit: "Edit", MultiEdit: "Edit", NotebookEdit: "Edit", Write: "Write" };
const DESCRIBED = new Set(["Bash", "Agent", "Task", "Monitor"]);
/** What a Claude Code call does: the file's name, or the model's own short description. Never the command or the content. */
export function nativeStep(tool: string, input: unknown): string {
  const { description, file_path, notebook_path } = (input ?? {}) as Record<string, unknown>;
  const file = [file_path, notebook_path].find((f): f is string => typeof f === "string")?.split("/").at(-1);
  const step = Object.hasOwn(FILE_STEPS, tool) && file ? FILE_STEPS[tool] + " " + file
    : DESCRIBED.has(tool) && typeof description === "string" ? description : "";
  return step.replace(/\s+/g, " ").trim().slice(0, 120);
}

// The child gets a fresh, private, turn-scoped MCP endpoint. All mutations go
// back through the same contracts, broker, ledger and workspace as local chat.
export function bridge(turn: Attempt, token: string) {
  const bearer = crypto.randomUUID();
  const active = new Map<string | number, AbortController>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (req.headers.get("authorization") !== "Bearer " + bearer || req.headers.has("origin"))
        return new Response(null, { status: 403 });
      const body = (await req.json()) as {
        method: string;
        id?: number | string;
        params: Record<string, unknown>;
      };
      const { method, id, params } = body;
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (id === undefined) {
        if (method === "notifications/cancelled") active.get(params.requestId as number | string)?.abort();
        return new Response(null, { status: 202 });
      }
      if (method === "initialize")
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "loxomi", version: "1" },
        });
      if (method === "ping") return reply({});
      if (method === "tools/list") return reply({ tools: turn.tools });
      if (method === "tools/call" && !turn.signal.aborted && turn.tools.some((t) => t.name === params.name)) {
        const input = JSON.parse(scrub(JSON.stringify(params.arguments ?? {}), token));
        if (active.has(id)) return new Response(null, { status: 409 });
        const controller = new AbortController();
        active.set(id, controller);
        const signal = AbortSignal.any([
          req.signal,
          turn.signal,
          controller.signal,
          AbortSignal.timeout(toolTimeoutMs),
        ]);
        const run = async () => {
          try {
            const text = await turn.call(
              { id: crypto.randomUUID(), tool: String(params.name), input },
              signal,
            );
            return { content: [{ type: "text", text }], isError: /^(denied|error:)/.test(text) };
          } catch {
            return { content: [{ type: "text", text: "error: Loxomi tool failed" }], isError: true };
          } finally {
            active.delete(id);
          }
        };
        if (!req.headers.get("accept")?.includes("text/event-stream")) return reply(await run());
        // Respond immediately. An approval can outlast the HTTP client's
        // 60-second wait for headers. Keep the stream alive until the result.
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(out) {
            const pulse = () => out.enqueue(encoder.encode(": waiting for tool\n\n"));
            pulse();
            const timer = setInterval(pulse, 12_000);
            const stop = () => clearInterval(timer);
            if (signal.aborted) stop();
            else signal.addEventListener("abort", stop, { once: true });
            void run()
              .then((result) => {
                stop();
                signal.removeEventListener("abort", stop);
                if (!signal.aborted)
                  out.enqueue(
                    encoder.encode(
                      "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n",
                    ),
                  );
                if (!req.signal.aborted) out.close();
              })
              .catch(stop);
          },
          cancel() {
            controller.abort();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unavailable" } });
    },
    error: () => new Response(null, { status: 500 }),
  });
  const dir = mkdtempSync(join(tmpdir(), "loxomi-mcp-"));
  const path = join(dir, "mcp.json");
  writeFileSync(
    path,
    JSON.stringify({
      mcpServers: {
        loxomi: {
          type: "http",
          url: "http://127.0.0.1:" + server.port + "/mcp",
          headers: { Authorization: "Bearer " + bearer },
        },
      },
    }),
    { mode: 0o600 },
  );
  return {
    path,
    busy: () => active.size > 0,
    close() {
      for (const controller of active.values()) controller.abort();
      server.stop(true);
      unlinkSync(path);
      rmdirSync(dir);
    },
  };
}

export function claudeQuota(data: { status: string; utilization?: number; resetsAt?: number; rateLimitType?: unknown }): Limits {
  const kind = typeof data.rateLimitType === "string" && /^[a-z0-9_]{1,40}$/.test(data.rateLimitType) ? data.rateLimitType : undefined;
  // Only a finite number is a measurement: `"utilization": null`, NaN or a string reads as
  // absent, never as a measured 0 (#1577). A real 0 is a measurement.
  const utilization = typeof data.utilization === "number" && Number.isFinite(data.utilization) ? data.utilization : undefined;
  return {
    // Routing: a rejected account is skipped until its reset, as before.
    used:
      data.status === "rejected"
        ? 100
        : utilization !== undefined
          ? Math.min(100, utilization * 100)
          : data.status === "allowed_warning"
            ? 90
            : 0,
    ...(data.resetsAt ? { resetsAt: data.resetsAt * 1000 } : {}),
    // Only a utilization the provider sent is exact. A rejection without one is a
    // reached limit of unreported size (#1294), never "100% used".
    exact: utilization !== undefined,
    ...(data.status === "rejected" ? { limited: true as const } : {}),
    // What the provider measured, kept apart from the routing value above (#1368).
    ...(utilization !== undefined ? { utilization: Math.min(100, utilization * 100) } : {}),
    ...(kind ? { kind } : {}),
    // The provider's own status, kept only when it is one of the documented values (#1828).
    ...(isRunStatus(data.status) ? { status: data.status } : {}),
  };
}
const isRunStatus = (s: unknown): s is NonNullable<Limits["status"]> => s === "allowed" || s === "allowed_warning" || s === "rejected";
/** The quota signal in one parsed stream-json event from Claude Code, if it carries one. */
export function claudeEventQuota(m: { type?: unknown; rate_limit_info?: unknown }): Limits | undefined {
  if (m.type !== "rate_limit_event" || !m.rate_limit_info || typeof m.rate_limit_info !== "object") return;
  return claudeQuota(m.rate_limit_info as Parameters<typeof claudeQuota>[0]);
}
/** The one credential a Claude child receives. A team key is re-checked and
 *  decrypted only now; a revoked, disabled or foreign key returns undefined
 *  so selection moves on or fails closed. Exactly one variable is set. */
export async function claudeCredential(account: Account, store: Accounts, team?: CredentialSource) {
  if (isTeamAccount(account)) {
    const found = await team?.secret(account).catch(() => undefined);
    if (!found || found.kind !== "anthropic-api-key") return;
    return { secret: found.value, env: { ANTHROPIC_API_KEY: found.value } as Record<string, string> };
  }
  if (isSubscriptionAccount(account)) return;
  // A Claude sign-in (task 38): only a fresh access token, never the refresh token. On this Mac the
  // broker refreshes first when due; on an SSH machine it is the token this Mac delivered.
  if (isSigninAccountName(account.name)) {
    const c = await store.signins.credential(account.name);
    return c ? { secret: c.token, env: { CLAUDE_CODE_OAUTH_TOKEN: c.token } as Record<string, string> } : undefined;
  }
  let secret: string;
  try { secret = await store.token(account.name); } catch (error) {
    // Deleted in Settings after selection picked it (task 343): move on to the next account.
    if (!store.has(account.name)) return;
    throw error;
  }
  return { secret, env: { CLAUDE_CODE_OAUTH_TOKEN: secret } as Record<string, string> };
}
// The canonical Claude Code version probe (#656). #727 reuses it instead of its own copy.
const versions = new Map<string, number[] | null>();
/** Installed Claude Code version, read once per installed file with `--version`.
 *  Keyed by the launcher's target, so a host sees `claude update` (claudeUpdate.ts)
 *  without a restart. A bare name on PATH is keyed as given. */
export function claudeCodeVersion(binary: string): number[] | null {
  let key = binary;
  if (binary.includes("/")) try { key = realpathSync(binary); } catch { /* missing: keyed as given */ }
  if (versions.has(key)) return versions.get(key)!;
  let found: number[] | null = null;
  try {
    const out = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "ignore", env: childEnv() });
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(out.stdout.toString());
    if (out.exitCode === 0 && m) found = [Number(m[1]), Number(m[2]), Number(m[3])];
  } catch { /* unreadable: treated as unknown */ }
  versions.set(key, found);
  return found;
}
const atLeast = (v: number[], min: number[]) => {
  for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i]!;
  return true;
};
/** Claude Code classifies an isSynthetic message as not from the user
 *  (SDKMessageOrigin "unclassified") from this version on. */
export const SYNTHETIC_SINCE = [2, 1, 223];
/** The stream-json stdin message that starts a turn, and the channel a Queue
 *  wake used. Claude Code accepts only `type: "user"` input. A wake is sent the
 *  documented way for text the user did not write: isSynthetic true, origin
 *  unset, client_composed true (Agent SDK reference, SDKUserMessage and
 *  SDKMessageOrigin "unclassified"). An older or unknown version gets the plain
 *  reference text. Every other prompt is unchanged. */
export function claudeInput(turn: Pick<Attempt, "prompt" | "images" | "resume" | "wake">, version: number[] | null, uuid?: string) {
  const synthetic = !!turn.wake && !!version && atLeast(version, SYNTHETIC_SINCE);
  return {
    channel: turn.wake ? (synthetic ? "synthetic" as const : "text" as const) : undefined,
    message: {
      type: "user" as const,
      message: { role: "user" as const, content: turn.images?.length ? claudeUserContent(turn.prompt, turn.images) : turn.prompt },
      parent_tool_use_id: null,
      session_id: turn.resume ?? "",
      ...(uuid ? { uuid } : {}),
      ...(synthetic ? { isSynthetic: true, client_composed: true as const } : {}),
    },
  };
}
// Claude Code effort support, from code.claude.com/docs/en/model-config.
// Opus 4.6 and Sonnet 4.6 offer low/medium/high/max (no xhigh); Claude Code
// would silently run xhigh as high there. Models before them take no effort
// level at all. Current models and aliases offer all five. Ultracode needs
// Claude Code 2.1.203 or later; older versions start at the default effort.
const NO_XHIGH = /(?:opus|sonnet)-4-6/;
const NO_EFFORT = /claude-(?:3|instant|2)|(?:opus|sonnet|haiku)-4-(?:0|1|5)(?:\b|-)|(?:opus|sonnet)-4-20/;
const ULTRACODE_SINCE = [2, 1, 203];
/** Why Claude Code cannot run one of the four effort choices, if it cannot.
 *  Other levels (internal callers) keep Claude Code's own handling. */
export function claudeEffortRefusal(effort: string, model: string | undefined, version: number[] | null): string | undefined {
  if (!["high", "xhigh", "max", "ultracode"].includes(effort)) return undefined;
  const id = (model ?? "").toLowerCase();
  if (id && NO_EFFORT.test(id)) return "unsupported: Claude model " + model + " takes no effort level";
  if (id && NO_XHIGH.test(id) && (effort === "xhigh" || effort === "ultracode"))
    return "unsupported: Claude model " + model + " offers high and max, not " + (effort === "ultracode" ? "Ultra Code (xhigh)" : "xhigh");
  if (effort === "ultracode" && !(version && atLeast(version, ULTRACODE_SINCE)))
    return "unsupported: Ultra Code needs Claude Code 2.1.203 or later (installed: " + (version ? version.join(".") : "unknown") + ")";
  return undefined;
}
/** How long to wait for a turn Claude Code starts itself after background work ends. */
const FOLLOW_UP_MS = 2_000;
/** The same, when that work only ends after the answer. */
const ENDED_MS = 5_000;
/** How long to wait for Claude Code to start on a message it received as its turn ended. */
const MESSAGE_MS = 15_000;
/** Whether an event shows Claude Code working on a turn. It also reports on finished ones, for example that a message is done. */
const working = (m: any) => m.type === "assistant" || m.type === "user" || m.type === "control_request" ||
  (m.type === "system" && m.subtype === "init") || (m.type === "command_lifecycle" && m.state === "started");
/** The CLI's own coding tools with no network, user settings or prompts. The
 *  same flags run plain Claude Code in a benchmark, so both sides match. */
const BENCHMARK_TOOLS = ["Bash", "Edit", "Glob", "Grep", "Monitor", "NotebookEdit", "Read", "Task", "TaskCreate", "TaskGet",
  "TaskList", "TaskStop", "TaskUpdate", "Write"];
export const claudeBenchmarkArgs = (allowed: string[] = []) => [
  "--setting-sources", "", "--strict-mcp-config",
  "--settings", JSON.stringify({ sandbox: {
    enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
    network: { allowedDomains: [] },
  } }),
  "--tools", BENCHMARK_TOOLS.join(","),
  "--allowedTools", [...BENCHMARK_TOOLS, ...allowed].join(","),
  "--permission-mode", "dontAsk",
];
/** Task 256: native agents load the owner's own MCP servers (~/.claude.json), and Claude Code passes its
 *  environment to the stdio servers it starts. So a Playwright MCP server (@playwright/mcp) in any agent runs
 *  headless, with no window on the owner's screen, and isolated, with an in-memory profile, so parallel agents
 *  never fight over the one profile it names after the process directory. A server's own env setting still wins.
 *  LOXOMI_PLAYWRIGHT_HEADED=1 in the host's environment opts out of headless only. */
export function playwrightEnv(host: Record<string, string | undefined> = process.env): Record<string, string> {
  return { ...(host[PLAYWRIGHT_HEADED] === "1" ? {} : { PLAYWRIGHT_MCP_HEADLESS: "1" }), PLAYWRIGHT_MCP_ISOLATED: "1" };
}
export class Claude implements Adapter {
  constructor(
    private store: Accounts,
    private binary = "claude",
    private model?: string,
    private team?: CredentialSource,
  ) {}
  async run(turn: Attempt): Promise<{ outcome: Outcome; session?: string }> {
    if (turn.effort) {
      const refusal = claudeEffortRefusal(turn.effort, this.model ?? turn.resumeModel,
        turn.effort === "ultracode" ? claudeCodeVersion(this.binary) : null);
      if (refusal) {
        turn.effortResult?.(turn.effort, null, refusal);
        throw new EffortUnsupported(refusal.replace(/^unsupported: /, "") + ". Your effort choice is unchanged; pick another level or model.");
      }
    }
    const auth = await claudeCredential(turn.account, this.store, this.team);
    if (!auth) return { outcome: "auth" };
    const { secret, env: credential } = auth;
    const mcp = bridge(turn, secret);
    const env = {
      ...childEnv(),
      ...credential,
      ...playwrightEnv(),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      MCP_TOOL_TIMEOUT: String(toolTimeoutMs),
    };
    const args = [
      this.binary,
      "-p",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      // Claude Code echoes a message when it reads it, which acknowledges a steer.
      ...(turn.onSteering ? ["--replay-user-messages"] : []),
      "--mcp-config",
      mcp.path,
      ...(turn.nativeTools?.benchmark ? claudeBenchmarkArgs(["mcp__loxomi"]) : [
        ...(turn.nativeTools ? ["--permission-prompt-tool=stdio"] : ["--setting-sources", "", "--strict-mcp-config", "--tools", ""]),
        "--allowedTools", "mcp__loxomi",
        ...(turn.nativeTools?.noEdits ? ["--disallowedTools", "Edit,Write,NotebookEdit"] : []),
        "--permission-mode", turn.nativeTools ? "auto" : "dontAsk",
      ]),
      "--append-system-prompt",
      (turn.nativeTools ? nativeDoctrine : doctrine) + "\n" + turn.instructions,
      ...(turn.effort && turn.effort !== "off" ? ["--effort", turn.effort] : []),
      ...(this.model ? ["--model", this.model] : []),
      ...(turn.resume ? ["--resume", turn.resume] : []),
    ];
    // Claude Code runs a level the model lacks as the highest one it offers
    // at or below it (documented). Loxomi sends the exact name it was given.
    if (turn.effort) turn.effortResult?.(turn.effort, turn.effort === "off" ? null : turn.effort,
      turn.effort === "off" ? "claude_default" : undefined);
    try {
      const nativeCalls = new Map<string, string>();
      // #178: where each pending call works, and the directory Claude Code runs the next command in. It
      // starts each run where the process starts (init reports it) and keeps a main-agent cd for later calls.
      const workdirs = new Map<string, Workdir>();
      let cwd = turn.cwd;
      // Claude Code's own background commands and subagents. When one finishes,
      // Claude Code takes another turn by itself, so a result is only final once
      // none are left. A quiet command or background task is work, not a hang.
      let background = 0,
        notified = false,
        settled = false,
        grace = FOLLOW_UP_MS;
      const io = transport(args, env, turn, () => mcp.busy() || nativeCalls.size > 0 || background > 0);
      let session = turn.resume,
        latest = "",
        failed = "",
        rejected = false;
      let inputTokens = 0,
        outputTokens = 0,
        cachedInputTokens = 0,
        context = 0,
        model = "";
      // A message for a working agent goes to Claude Code at once. It reads the
      // message after its running tool, or in one more turn if the reply was
      // already final. It echoes a message it reads during a turn, and reports
      // "started" for one that gets a turn of its own. Only these consume it.
      // Anything else leaves it queued for the next turn.
      let waiting: string | undefined;
      let steering: { uuid: string; accept(): void } | undefined,
        unsubscribe: (() => void) | undefined;
      const steer = () => {
        if (turn.signal.aborted || steering || settled || !session) return;
        const batch = turn.previewSteering?.();
        if (!batch) return;
        const uuid = crypto.randomUUID();
        try {
          io.send(claudeInput({ prompt: batch.text, resume: session, ...(batch.wake ? { wake: true } : {}) },
            batch.wake ? claudeCodeVersion(this.binary) : null, uuid).message);
          steering = { uuid, accept: batch.accept };
        } catch { /* a closing process must not throw into another agent's send */ }
      };
      try {
        const input = claudeInput(turn, turn.wake ? claudeCodeVersion(this.binary) : null);
        if (input.channel) turn.inputChannel?.(input.channel);
        io.send(input.message);
        const stream = io.messages();
        for (;;) {
          const next = stream.next();
          next.catch(() => {});
          // A task that finished during the turn may still start one more.
          const got = settled ? await Promise.race([next, Bun.sleep(grace)]) : await next;
          if (!got || got.done) break;
          const m = got.value;
          if (working(m)) settled = false;
          if (turn.signal.aborted) return { outcome: "aborted", ...(session ? { session } : {}) };
          if (steering && ((m.type === "user" && m.isReplay && m.uuid === steering.uuid) ||
            (m.type === "command_lifecycle" && m.state === "started" && m.command_uuid === steering.uuid))) {
            steering.accept();
            steering = undefined;
            steer(); // Anything that arrived meanwhile goes as the next message.
          } else if (turn.nativeTools && m.type === "control_request" && m.request?.subtype === "can_use_tool") {
            const input = m.request.input ?? {};
            const tool = "claude." + m.request.tool_name;
            const ok = await turn.nativeTools.confirm(tool, nativeAction(tool, input, turn.cwd, text => scrub(text, secret)));
            if (!turn.signal.aborted) io.send({ type: "control_response", response: {
              subtype: "success", request_id: m.request_id,
              response: ok ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Owner declined." },
            } });
          } else if (turn.nativeTools && m.type === "control_request") {
            io.send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "Unsupported control request" } });
          } else if (turn.nativeTools && m.type === "user" && Array.isArray(m.message?.content)) {
            for (const block of m.message.content) {
              if (block.type !== "tool_result") continue;
              const name = nativeCalls.get(block.tool_use_id), worked = workdirs.get(block.tool_use_id);
              if (worked) {
                workdirs.delete(block.tool_use_id);
                if (!block.is_error) {
                  if (worked.moved) cwd = worked.dir;
                  turn.nativeTools.workdir?.(worked.dir);
                }
              }
              if (name) {
                turn.nativeTools.trace(block.tool_use_id, name, block.is_error ? "failed" : "completed");
                nativeCalls.delete(block.tool_use_id);
              }
            }
          } else if (m.type === "system" && m.subtype === "init") {
            session = m.session_id ?? session;
            if (typeof m.cwd === "string" && m.cwd) cwd = m.cwd;
            notified = false;
            if (waiting) {
              turn.nativeTools?.trace(waiting, "claude.background", "completed");
              waiting = undefined;
            }
            turn.model?.(m.model ?? "default", "selected");
            if (turn.onSteering && !unsubscribe) {
              unsubscribe = turn.onSteering(steer);
              steer(); // Catch arrivals during startup.
            }
          } else if (turn.nativeTools && m.type === "system" && m.subtype === "background_tasks_changed") {
            background = Array.isArray(m.tasks) ? m.tasks.length : 0;
            // Its own work has ended. One more turn may follow, but a stopped task brings none.
            if (waiting && !background) {
              settled = true;
              grace = ENDED_MS;
            }
          } else if (turn.nativeTools && m.type === "system" && m.subtype === "task_notification") {
            notified = true;
            grace = ENDED_MS;
          }
          const quota = claudeEventQuota(m);
          if (quota) {
            rejected = quota.limited === true;
            turn.quota(quota);
          } else if (m.type === "assistant") {
            // It carried on after an earlier error, such as an unreadable image.
            if (!m.error && !m.parent_tool_use_id) failed = "";
            const usage = m.message.usage;
            if (usage) {
              const cached = usage.cache_read_input_tokens ?? 0;
              const current = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + cached;
              inputTokens += current;
              outputTokens += usage.output_tokens ?? 0;
              cachedInputTokens += cached;
              // A subagent has its own context window.
              if (!m.parent_tool_use_id) {
                context = current + (usage.output_tokens ?? 0);
                model = m.message.model ?? model;
              }
              turn.usage({ context, window: contextWindowFor(model) ?? 200_000, inputTokens, outputTokens, cachedInputTokens });
            }
            for (const block of m.message.content ?? []) {
              if (turn.nativeTools && block.type === "tool_use" && !block.name?.startsWith("mcp__loxomi__")) {
                const name = block.name?.startsWith("mcp__") ? "claude.mcp" : "claude." + block.name;
                nativeCalls.set(block.id, name);
                // A subagent's cd stays its own, and its calls are delegated help, so only the main agent's count.
                const worked = !m.parent_tool_use_id && turn.nativeTools.workdir ? workdirOf(String(block.name), block.input, cwd) : undefined;
                if (worked) workdirs.set(block.id, worked);
                turn.nativeTools.trace(block.id, name, "started", scrub(nativeStep(String(block.name), block.input), secret));
              }
              if (block.type !== "text" || m.parent_tool_use_id) continue;
              if (m.error) {
                failed = m.error + " " + block.text;
                continue;
              }
              latest = scrub(block.text, secret);
              turn.text(latest);
            }
          } else if (m.type === "result") {
            session = m.session_id ?? session;
            // A subagent can run on another model, so take the one that answered here.
            const meta = (m.modelUsage?.[model] ?? Object.values(m.modelUsage ?? {})[0]) as { contextWindow?: number } | undefined;
            if (context)
              turn.usage({
                context,
                window: meta?.contextWindow ?? contextWindowFor(model) ?? 200_000,
                inputTokens,
                outputTokens,
                cachedInputTokens,
              });
            if (m.is_error || m.subtype !== "success" || failed) {
              const error = [failed, m.result, ...(m.errors ?? [])].join(" ");
              if (rejected || limited(error)) return { outcome: "limit" };
              if (/prompt is too long|context[_ ](?:length|window)|too many input tokens/i.test(error))
                return { outcome: "context", ...(session ? { session } : {}) };
              if (
                /authentication|unauthorized|invalid.*token|not logged in|invalid.*key|oauth.*expired/i.test(
                  error,
                )
              )
                return { outcome: "auth" };
              if (turn.resume && /no conversation found|session not found/i.test(error))
                return { outcome: "resume" };
              throw new Error("Claude Code reported a failed turn. Check the session before retrying.");
            }
            const text = scrub(m.result ?? "", secret);
            if (text && text !== latest) turn.text(text);
            if (background) {
              // Nothing left to do but wait for its own background work.
              if (!waiting) turn.nativeTools?.trace(waiting = crypto.randomUUID(), "claude.background", "started");
              continue;
            }
            // Claude Code takes another turn for a message it has not read yet.
            if (!notified && !steering) return { outcome: "end", ...(session ? { session } : {}) };
            settled = true;
            grace = steering ? MESSAGE_MS : FOLLOW_UP_MS;
          }
        }
        if (turn.signal.aborted) return { outcome: "aborted", ...(session ? { session } : {}) };
        if (settled) return { outcome: "end", ...(session ? { session } : {}) };
        if (rejected || limited(failed)) return { outcome: "limit" };
        throw new Error("Claude Code disconnected without a completed turn");
      } finally {
        unsubscribe?.();
        await io.close();
      }
    } finally {
      mcp.close();
    }
  }
}
