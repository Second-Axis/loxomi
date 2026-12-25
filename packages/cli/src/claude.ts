import { nativeAction, NO_FOLDER } from "./approvalRelay";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { EffortUnsupported, workdirOf, type Account, type Adapter, type Attempt, type Limits, type Outcome, type Workdir } from "@secondaxis/core";
import { claudeUserContent, contextWindowFor } from "@secondaxis/providers";
import { Accounts, childEnv, PLAYWRIGHT_HEADED } from "./accounts";
import { memberClaude } from "./memberClaude";
import { shellCommandName } from "./shellCommandName";
import { shellGuard } from "./shellGuard";
import { AGENT_MARK } from "./underAgent";
import { ClaudeTokens } from "./claudeTokens";
import { isSigninAccountName } from "./claudeSignin/contract";
import { answersTooLong, cutOff, doctrine, nativeDoctrine, isSubscriptionAccount, isTeamAccount, limited, LOGIN_FD, notTheirs, scrub, TOO_LONG, transport, type CredentialSource } from "./protocol";

const toolTimeoutMs = 10 * 60_000;
/** LM answers a call that takes too long a little before Claude Code gives up on it, so the model reads why. */
const answerWithinMs = toolTimeoutMs - 15_000;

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
export function bridge(turn: Attempt, token: string, limits = { answerMs: answerWithinMs, pulseMs: 12_000 }) {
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
        // gone: nobody reads the answer any more. A call that only took too long still gets one.
        const gone = AbortSignal.any([req.signal, turn.signal, controller.signal]);
        const signal = AbortSignal.any([gone, AbortSignal.timeout(limits.answerMs)]);
        const progress = (params._meta as { progressToken?: string | number } | undefined)?.progressToken;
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
            // Claude Code gives up on a call after 5 minutes without progress. A comment alone is none.
            let pulses = 0;
            const pulse = () => out.enqueue(encoder.encode(progress === undefined || !pulses++ ? ": waiting for tool\n\n"
              : "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress",
                params: { progressToken: progress, progress: pulses, message: "Still running" } }) + "\n\n"));
            pulse();
            const timer = setInterval(pulse, limits.pulseMs);
            const stop = () => clearInterval(timer);
            if (gone.aborted) stop();
            else gone.addEventListener("abort", stop, { once: true });
            void run()
              .then((result) => {
                stop();
                gone.removeEventListener("abort", stop);
                if (!gone.aborted)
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
/** Claude Code reads the login from an open file (transport()), and only this says which one. */
const OAUTH = { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: String(LOGIN_FD) }, API_KEY = { CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: String(LOGIN_FD) };
/** The one credential a Claude child receives, and the variables that go with it. The credential itself is never among
 *  them. A team key is re-checked and decrypted only now; a revoked, disabled or foreign key returns undefined
 *  so selection moves on or fails closed. `apart`: Attempt.apart. */
export async function claudeCredential(account: Account, store: Accounts, team?: CredentialSource, initiator?: Attempt["initiator"], turn?: Attempt["turn"], apart?: boolean): Promise<{ secret: string; env: Record<string, string> } | undefined> {
  if (notTheirs(account, team, initiator)) return;
  // Shared by its holder, for someone else's turn (task 455). The config directory is that person's own for this account:
  // Claude Code puts the signed-in email from the usual one in the prompt. The check and the record come last.
  if (account.lent) {
    const lent = await team?.lend?.(account, initiator, turn), token = lent?.token;
    if (!lent || !token) return;
    return { secret: token, env: { ...OAUTH, CLAUDE_CONFIG_DIR: lent.home, ENABLE_CLAUDEAI_MCP_SERVERS: "false" } };
  }
  // On the owner's own account, someone else's work gets a config directory of its own too: the usual one holds the
  // owner's email, settings and memory.
  const own = () => (apart ? { CLAUDE_CONFIG_DIR: store.apart(account.name), ENABLE_CLAUDEAI_MCP_SERVERS: "false" } : {});
  if (isTeamAccount(account)) {
    const found = await team?.secret(account).catch(() => undefined);
    if (!found || found.kind !== "anthropic-api-key") return;
    return { secret: found.value, env: { ...API_KEY, ...own() } };
  }
  // A teammate's own Claude sign-in (task 453), checked now against the person this attempt is billed to. Its config
  // directory is its own, so Claude Code never reads the owner's settings, history or login (~/.claude and its Keychain item).
  if (isSubscriptionAccount(account)) {
    const c = await team?.subscriptionClaude?.(account, initiator);
    return c ? { secret: c.token, env: { ...OAUTH, CLAUDE_CONFIG_DIR: c.home } } : undefined;
  }
  const secret = await ownerToken(account, store);
  return secret ? { secret, env: { ...OAUTH, ...own() } } : undefined;
}
async function ownerToken(account: Account, store: Accounts): Promise<string | undefined> {
  // A Claude sign-in (task 38): only a fresh access token, never the refresh token. On this Mac the
  // broker refreshes first when due; on an SSH machine it is the token this Mac delivered.
  if (isSigninAccountName(account.name)) return (await store.signins.credential(account.name))?.token;
  try { return await store.token(account.name); } catch (error) {
    // Deleted in Settings after selection picked it (task 343): move on to the next account.
    if (!store.has(account.name)) return;
    throw error;
  }
}
// The canonical Claude Code version probe (#656). #727 reuses it instead of its own copy.
const versions = new Map<string, Promise<number[] | null>>();
/** Installed Claude Code version, read once per installed file with `--version`.
 *  Keyed by the launcher's target, so a host sees `claude update` (claudeUpdate.ts)
 *  without a restart. A bare name on PATH is keyed as given. An unknown version is asked for again the next time. */
export function claudeCodeVersion(binary: string): Promise<number[] | null> {
  let key = binary;
  if (binary.includes("/")) try { key = realpathSync(binary); } catch { /* missing: keyed as given */ }
  let found = versions.get(key);
  if (!found) versions.set(key, found = readVersion(binary).then(version => { if (!version) versions.delete(key); return version; }));
  return found;
}
async function readVersion(binary: string): Promise<number[] | null> {
  try {
    const run = Bun.spawn([binary, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: childEnv() });
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(await new Response(run.stdout).text());
    return await run.exited === 0 && m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  } catch { return null; /* unreadable: treated as unknown */ }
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
 *  reference text.
 *  Claude Code reads the files that a prompt names with @, but only in the last text block, and never in a synthetic
 *  message. So what the person didn't write themselves (Attempt.prelude) goes in a block before that one. */
export function claudeInput(turn: Pick<Attempt, "prompt" | "prelude" | "images" | "resume" | "wake">, version: number[] | null, uuid?: string) {
  const synthetic = !!turn.wake && !!version && atLeast(version, SYNTHETIC_SINCE);
  const before = synthetic ? 0 : turn.prelude ?? 0, message = turn.prompt.slice(before) || "(End of message.)";
  const content = before ? [{ type: "text" as const, text: turn.prompt.slice(0, before) }, ...claudeUserContent(message, turn.images)]
    : turn.images?.length ? claudeUserContent(turn.prompt, turn.images) : turn.prompt;
  return {
    channel: turn.wake ? (synthetic ? "synthetic" as const : "text" as const) : undefined,
    message: {
      type: "user" as const,
      message: { role: "user" as const, content },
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
/** From this version on, a resumed conversation keeps the system prompt of its first request, with the instructions that LM
 *  gave then, unless this option says otherwise. Older versions build it again for every run, and don't know the option. */
const SNAPSHOT_SINCE = [2, 1, 265];
/** So that changed instructions reach a conversation that goes on. While they stay the same, so does the prompt, byte for
 *  byte, and the provider reads the conversation from its cache as before (task 1347). */
export const currentInstructions = (version: number[] | null) =>
  version && atLeast(version, SNAPSHOT_SINCE) ? ["--system-prompt-snapshot", "off"] : [];
/** Where Claude Code notes that it read the message with this id: in the transcript of its session. */
const receiptFor = (id: string, session: string, env: Record<string, string | undefined>) =>
  JSON.stringify({ id, session, dir: env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude") });
/** Whether Claude Code read the message of this receipt. A CLI whose host was killed still reads what it was given (task 729).
 *  Its own note that a message waits is not a read. */
export function claudeRead(receipt: string): boolean {
  const { id, session, dir } = JSON.parse(receipt) as { id: string; session: string; dir: string };
  let projects: string[] = [];
  try { projects = readdirSync(join(dir, "projects")); } catch { /* It never kept a session here. */ }
  for (const project of projects) {
    let log: Buffer;
    try { log = readFileSync(join(dir, "projects", project, session + ".jsonl")); } catch { continue; }
    for (let at = log.indexOf(id); at >= 0; at = log.indexOf(id, at + id.length)) {
      const end = log.indexOf(10, at);
      try {
        const line = JSON.parse(log.subarray(log.lastIndexOf(10, at) + 1, end < 0 ? log.length : end).toString()) as { type?: string; operation?: string };
        if (line.type !== "queue-operation" || line.operation !== "enqueue") return true;
      } catch { /* A line that was cut off. */ }
    }
  }
  return false;
}
/** How long to wait for a turn Claude Code starts itself after background work ends. */
const FOLLOW_UP_MS = 2_000;
/** The same, when that work only ends after the answer. */
const ENDED_MS = 5_000;
/** How long to wait for Claude Code to start on a message it received as its turn ended. */
const MESSAGE_MS = 15_000;
/** Whether an event shows Claude Code taking up the message with this id. */
const tookUp = (m: any, uuid: string) => (m.type === "command_lifecycle" && m.state === "started" && m.command_uuid === uuid) ||
  (Array.isArray(m.user_message_uuids) && m.user_message_uuids.includes(uuid));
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
/** Claude Code's auto mode checks each call by itself and tells LM only afterwards. Its denial says that the user can still
 *  approve the call, but an answer that LM delivers is not the user's own message there (task 1400). */
const CHECK_RULE = "If Claude Code's own check denies an action, an approval in LM doesn't lift that. Don't repeat the action, and don't try another way to the same result. " +
  "Only the owner's own message in this chat that names the action can clear it. Otherwise finish the rest and say on the task what was stopped. " +
  "If the owner has to know, ask once with factory_ask_owner: LM writes on the card what lets it run.";
/** A verdict of that check. Without one, as in an outage, nobody judged the call, and it may run the next time. */
const stoppedByCheck = (m: any) => m.type === "system" && m.subtype === "permission_denied" && m.decision_reason_type === "classifier" &&
  !m.decision_reason_code && !/unavailable|could not evaluate/i.test(String(m.decision_reason ?? ""));
/** Asks Claude Code to say, before each call, in which folder it runs. Its permission request doesn't, and LM can't work it
 *  out: the shell also moves with pushd, eval or a variable, and Claude Code moves it back itself (task 1505). LM only
 *  listens. It decides nothing here. */
const TELL_FOLDER = { type: "control_request", request_id: "loxomi-folder", request: { subtype: "initialize",
  hooks: { PreToolUse: [{ matcher: "^(?!mcp__loxomi__)", hookCallbackIds: ["loxomi-folder"] }] } } };
/** The call itself. A command's description is the model's own words: another wording is still the same command. */
function exactCall(tool: string, input: Record<string, unknown>, cwd: string) {
  const { description: _, ...rest } = input;
  return { input: tool === "Bash" ? rest : input, cwd };
}
export class Claude implements Adapter {
  constructor(
    private store: Accounts,
    private binary = "claude",
    private model?: string,
    private team?: CredentialSource,
    private member = memberClaude,
  ) {}
  async run(turn: Attempt): Promise<{ outcome: Outcome; session?: string }> {
    const version = await claudeCodeVersion(this.binary);
    if (turn.effort) {
      const refusal = claudeEffortRefusal(turn.effort, this.model ?? turn.resumeModel,
        turn.effort === "ultracode" ? version : null);
      if (refusal) {
        turn.effortResult?.(turn.effort, null, refusal);
        throw new EffortUnsupported(refusal.replace(/^unsupported: /, "") + ". Your effort choice is unchanged; pick another level or model.");
      }
    }
    // The CLI's own tools read the owner's files and settings, so a shared account and someone else's work never run with them.
    const apart = !!turn.apart || !!turn.account.lent;
    const auth = apart && turn.nativeTools ? undefined
      : await claudeCredential(turn.account, this.store, this.team, turn.initiator, turn.turn, apart);
    if (!auth) return { outcome: "auth" };
    const { secret, env: credential } = auth;
    const mcp = bridge(turn, secret);
    const env = {
      ...childEnv(),
      ...credential,
      ...playwrightEnv(),
      [AGENT_MARK]: "1",
      ...shellGuard(turn, this.store.root),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      MCP_TOOL_TIMEOUT: String(toolTimeoutMs),
      // No file that a message names, also where there is no sandbox. Its temporary files go where it may read them.
      ...(apart ? { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1", CLAUDE_CODE_TMPDIR: credential.CLAUDE_CONFIG_DIR!, TMPDIR: credential.CLAUDE_CONFIG_DIR! } : {}),
    };
    const command = apart ? this.member(this.binary, { config: credential.CLAUDE_CONFIG_DIR!, mcp: mcp.path, cwd: turn.cwd, root: this.store.root })
      : isSubscriptionAccount(turn.account) ? this.member(this.binary) : [this.binary];
    const args = [
      ...command,
      "-p",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      // Only these events say how much a message came to (ClaudeTokens). They change nothing in what the model gets.
      "--include-partial-messages",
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
      (turn.nativeTools ? nativeDoctrine + (turn.nativeTools.benchmark ? "" : " " + CHECK_RULE) : doctrine) + "\n" + turn.instructions,
      ...currentInstructions(version),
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
      // Each pending call as it was made, until Claude Code's own check stopped it or it ended.
      const made = new Map<string, { tool: string; input: Record<string, unknown>; cwd: string }>();
      const checked = (id: string, result: "stopped" | "ran") => {
        const call = made.get(id);
        if (!call || !made.delete(id)) return;
        turn.nativeTools?.checked?.("claude." + call.tool, exactCall(call.tool, call.input, call.cwd), result, () => {
          const shown = nativeAction("claude." + call.tool, call.input, call.cwd, text => scrub(text, secret));
          return shown.command === undefined ? shown.preview : "$ " + shown.command;
        });
      };
      // #178: where each pending call works, and the directory Claude Code runs the next command in. It
      // starts each run where the process starts (init reports it) and keeps a main-agent cd for later calls.
      const workdirs = new Map<string, Workdir>();
      let cwd = turn.cwd;
      // The folder of each pending call, as Claude Code named it.
      const folders = new Map<string, string>();
      let asking = false;
      // Claude Code's own background commands and subagents. When one finishes,
      // Claude Code takes another turn by itself, so a result is only final once
      // none are left. A quiet command or background task is work, not a hang.
      let background = 0,
        notified = false,
        settled = false,
        grace = FOLLOW_UP_MS;
      // Resuming a session whose background work was cut off, as by a host restart, makes Claude Code
      // first take a turn for its own notice about that. Its result is not the answer to this message.
      const asked = crypto.randomUUID();
      let begun = false;
      const io = transport(args, env, turn, () => mcp.busy() || nativeCalls.size > 0 || background > 0 || asking, secret);
      let session = turn.resume,
        latest = "",
        failed = "",
        rejected = false;
      let model = "";
      // A new session has used nothing yet.
      const tokens = new ClaudeTokens(turn.resume ? turn.counted : { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
      const meter = (window?: number) => {
        // Without a message there is nothing to say: the model did nothing in this turn.
        if (!tokens.context) return;
        const counted = session ? tokens.session : undefined;
        turn.usage({ context: tokens.context, window: window ?? contextWindowFor(model) ?? 200_000, ...tokens.turn,
          ...(counted ? { counted: { session: session!, ...counted } } : {}) });
      };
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
          batch.offer?.(receiptFor(uuid, session, env));
          io.send(claudeInput({ prompt: batch.text, resume: session, ...(batch.prelude ? { prelude: batch.prelude } : {}), ...(batch.wake ? { wake: true } : {}) },
            batch.wake ? version : null, uuid).message);
          steering = { uuid, accept: batch.accept };
        } catch { /* a closing process must not throw into another agent's send */ }
      };
      const stream = io.messages(), kept: IteratorResult<any>[] = [];
      let reading: Promise<IteratorResult<any>> | undefined;
      const read = () => {
        if (!reading) (reading = stream.next()).catch(() => {});
        return reading;
      };
      const nextMessage = async () => {
        const held = kept.shift();
        if (held) return held;
        const got = await read();
        reading = undefined;
        return got;
      };
      /** Claude Code names the folder of a call and waits for LM to have heard it. */
      const toldFolder = (m: any) => {
        if (m.type !== "control_request" || m.request?.subtype !== "hook_callback") return false;
        const { tool_use_id: id, cwd: folder, agent_id: helper } = m.request.input ?? {};
        if (typeof id === "string" && typeof folder === "string" && isAbsolute(folder)) {
          folders.set(id, folder);
          const call = made.get(id);
          if (call) call.cwd = folder;
          if (!helper) cwd = folder;
        }
        io.send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
        return true;
      };
      /** While one call waits for the owner, Claude Code's other calls still name their folders. The rest is read later, in order. */
      const listening = async (answer: Promise<boolean>) => {
        let over = false;
        const end = answer.then(() => { over = true; }, () => { over = true; });
        asking = true;
        try {
          while (!over) {
            // An error stays in `reading` for the loop below.
            const got = await Promise.race([end, read()]).catch(() => undefined);
            if (!got) break;
            reading = undefined;
            if (got.done || !toldFolder(got.value)) kept.push(got);
            if (got.done) break;
          }
          return await answer;
        } finally { asking = false; }
      };
      try {
        const input = claudeInput(turn, turn.wake ? version : null, asked);
        if (input.channel) turn.inputChannel?.(input.channel);
        if (turn.nativeTools && !turn.nativeTools.benchmark) io.send(TELL_FOLDER);
        io.send(input.message);
        for (;;) {
          const next = nextMessage();
          next.catch(() => {});
          // A task that finished during the turn may still start one more.
          const got = settled ? await Promise.race([next, Bun.sleep(grace)]) : await next;
          if (!got || got.done) break;
          const m = got.value;
          if (working(m)) settled = false;
          if (tookUp(m, asked)) begun = true;
          const answering = m.type === "assistant" ? m.message : m.type === "stream_event" ? m.event?.message : undefined;
          // Claude Code's own notes, such as an API error, come as a message of the model "<synthetic>".
          if (!m.parent_tool_use_id && typeof answering?.model === "string" && !answering.model.startsWith("<")) model = answering.model;
          // A result is told below, with the window that it names, unless the turn was stopped.
          if (tokens.read(m) && (m.type !== "result" || turn.signal.aborted)) meter();
          if (turn.signal.aborted) return { outcome: "aborted", ...(session ? { session } : {}) };
          if (steering && ((m.type === "user" && m.isReplay && m.uuid === steering.uuid) ||
            (m.type === "command_lifecycle" && m.state === "started" && m.command_uuid === steering.uuid))) {
            steering.accept();
            steering = undefined;
            steer(); // Anything that arrived meanwhile goes as the next message.
          } else if (toldFolder(m)) {
            // The call itself follows.
          } else if (turn.nativeTools && m.type === "control_request" && m.request?.subtype === "can_use_tool") {
            const input = m.request.input ?? {};
            const tool = "claude." + m.request.tool_name;
            let message = "Owner declined.";
            // The owner sees where a command really runs. Without that, a yes counts for this call only and nothing is allowed by itself.
            const folder = folders.get(m.request.tool_use_id);
            const ok = await listening(turn.nativeTools.confirm(tool, nativeAction(tool, input, folder ?? (m.request.tool_name === "Bash" ? NO_FOLDER : undefined), text => scrub(text, secret)),
              { ...(folder ? { exact: exactCall(m.request.tool_name, input, folder) } : {}), waiting: note => { message = note; } }));
            if (!turn.signal.aborted) io.send({ type: "control_response", response: {
              subtype: "success", request_id: m.request_id,
              response: ok ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message },
            } });
          } else if (turn.nativeTools && m.type === "control_request") {
            io.send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "Unsupported control request" } });
          } else if (turn.nativeTools && stoppedByCheck(m)) {
            checked(m.tool_use_id, "stopped");
          } else if (turn.nativeTools && m.type === "user" && Array.isArray(m.message?.content)) {
            for (const block of m.message.content) {
              if (block.type !== "tool_result") continue;
              if (!block.is_error) checked(block.tool_use_id, "ran");
              made.delete(block.tool_use_id);
              folders.delete(block.tool_use_id);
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
            if (session) turn.nativeSession?.(session);
            if (turn.onSteering && !unsubscribe) {
              unsubscribe = turn.onSteering(steer);
              steer(); // Catch arrivals during startup.
            }
          } else if (m.type === "system" && m.subtype === "compact_boundary") {
            if (!m.parent_tool_use_id) turn.compacted?.();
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
            for (const block of m.message.content ?? []) {
              if (turn.nativeTools && block.type === "tool_use" && !block.name?.startsWith("mcp__loxomi__")) {
                const name = block.name?.startsWith("mcp__") ? "claude.mcp" : "claude." + block.name;
                nativeCalls.set(block.id, name);
                made.set(block.id, { tool: String(block.name), input: block.input ?? {}, cwd: folders.get(block.id) ?? cwd });
                // A subagent's cd stays its own, and its calls are delegated help, so only the main agent's count.
                const worked = !m.parent_tool_use_id && turn.nativeTools.workdir ? workdirOf(String(block.name), block.input, cwd) : undefined;
                if (worked) workdirs.set(block.id, worked);
                turn.nativeTools.trace(block.id, name, "started", scrub(nativeStep(String(block.name), block.input), secret),
                  block.name === "Bash" ? shellCommandName(block.input?.command) : undefined);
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
            meter(meta?.contextWindow);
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
              if (TOO_LONG.test(error)) throw answersTooLong("Claude Code");
              if (failed.startsWith("model_not_found"))
                throw new Error("This Claude account can't use " + (this.model ?? "its default model") + ", or that model doesn't exist. Choose another model.");
              throw new Error("Claude Code reported a failed turn. Check the session before retrying.");
            }
            const text = scrub(m.result ?? "", secret);
            if (text && text !== latest) turn.text(text);
            if (!begun && m.origin?.kind === "task-notification") {
              settled = true;
              grace = MESSAGE_MS;
              continue;
            }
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
        throw cutOff("Claude Code", await io.ended());
      } finally {
        unsubscribe?.();
        await io.close();
      }
    } finally {
      mcp.close();
    }
  }
}
