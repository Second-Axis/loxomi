import { shellGuard } from "./shellGuard";
import { AGENT_MARK } from "./underAgent";
import { nativeAction, NO_FOLDER } from "./approvalRelay";
import { shellCommandName } from "./shellCommandName";
import { EffortUnsupported, isEffortChoice, type Account, type Adapter, type Attempt, type Limits, type Outcome, type UserPrincipal } from "@secondaxis/core";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { codexTurnInput } from "@secondaxis/providers";
import { Accounts, childEnv } from "./accounts";
import { memberCodex } from "./memberCodex";
import { linkLogin } from "./sharing";
import { codexHome } from "./subscriptions";
import { cutOff, doctrine, nativeDoctrine, isSubscriptionAccount, isTeamAccount, limited, notTheirs, scrub, transport, type CredentialSource } from "./protocol";

type Window = { usedPercent: number; resetsAt?: number; windowDurationMins?: number | null };
type Snapshot = {
  primary?: Window;
  secondary?: Window;
  rateLimitReachedType?: string;
  spendControlReached?: boolean;
};
/** turn/start parameters. Codex requires `input: UserInput[]` to start a turn,
 *  so a host Queue wake or an agent's scheduled wake-up is still a user-role input
 *  item on the wire. The stable `turnTrigger` source classification says that LM
 *  started the turn, not a person (app-server protocol v2 TurnStartParams). */
export function codexTurnStart(thread: string, turn: Pick<Attempt, "prompt" | "images" | "wake">, effort?: string) {
  return {
    threadId: thread,
    input: codexTurnInput(turn.prompt, turn.images),
    ...(turn.wake ? { turnTrigger: "loxomi.queue_wake" } : {}),
    ...(effort ? { effort } : {}),
  };
}
/** In front of instructions that changed in a thread that goes on. */
export const NEW_INSTRUCTIONS = "These instructions from LM replace all earlier ones from LM in this conversation.\n\n";
/** Shell and file access for one turn (turn/start `environments`). A thread
 *  keeps the environments it started with, and thread/resume cannot change
 *  them, so a coordinator thread that alternates between coordination-only
 *  and owner turns states its access on every turn: none, or Codex's local
 *  environment in the turn's directory. */
export function codexEnvironments(turn: Pick<Attempt, "nativeTools" | "cwd">) {
  return turn.nativeTools ? [{ environmentId: "local", cwd: turn.cwd }] : [];
}
export function codexQuota(data: Snapshot): Limits {
  const windows = [data.primary, data.secondary].filter((x): x is Window => !!x);
  const used =
    data.spendControlReached || data.rateLimitReachedType
      ? 100
      : Math.max(0, ...windows.map((w) => w.usedPercent));
  const reset = Math.max(0, ...windows.filter((w) => w.usedPercent >= used).map((w) => (w.resetsAt ?? 0) * 1000));
  // Only with every length: one window without would hide that it is the full one.
  const plan = windows.every((w) => w.windowDurationMins) ? windows.map((w) => ({ used: w.usedPercent, ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}), minutes: w.windowDurationMins! })) : [];
  return { used, ...(reset ? { resetsAt: reset } : {}), ...(plan.length ? { plan } : {}) };
}
class UnsupportedModel extends Error {}
/** The team's OpenAI key goes to Codex over its stdin, once it runs, and stays in its memory: every program on this Mac can
 *  read another's environment (task 858), and Codex wrote its own to a file in shell_snapshots. */
const teamProvider = [
  "-c", 'cli_auth_credentials_store="ephemeral"',
  "-c", 'model_providers.loxomi-team.name="OpenAI"',
  "-c", 'model_providers.loxomi-team.base_url="https://api.openai.com/v1"',
  "-c", "model_providers.loxomi-team.requires_openai_auth=true",
  "-c", 'model_providers.loxomi-team.wire_api="responses"',
  "-c", 'shell_environment_policy.inherit="core"',
];
/** Off for work that isn't the owner's. First what Codex would load from the account itself or the holder's setup: their
 *  ChatGPT apps, plugins, hooks and memories. Then the tools it brings along: LM's own are the only ones such work gets.
 *  Codex refuses to start on a feature name it doesn't know, so a renamed one fails closed. The last ones go in as settings,
 *  which it may not know: without an environment (turn/start) its shell, patches and image viewer refuse anyway. */
const APART = [
  ...["apps", "plugins", "hooks", "memories", "image_generation"].flatMap((feature) => ["--disable", feature]),
  "-c", 'web_search="disabled"', "-c", "agents.enabled=false",
  ...["goals", "shell_tool", "unified_exec", "view_image", "sleep_tool"].flatMap((feature) => ["-c", "features." + feature + "=false"]),
];
/** Where and how a Codex child runs for one account.
 *  - Team OpenAI key: a custom provider that uses the key Codex is signed in with. Nothing is written to disk and no
 *    secret is on the command line or in the environment. Codex's shell environment keeps only core variables.
 *  - Member subscription: its own private CODEX_HOME, re-checked now.
 *  - An account its holder shares, for someone else (task 455): a home of its own with a link to the login.
 *  - Personal account: Codex's usual home. For work that isn't the owner's (`apart`), a home of its own as above.
 *  Work that isn't the owner's gets that home as its HOME too, since Codex reads ~/.agents/skills whatever CODEX_HOME says.
 *  Undefined means the credential is no longer usable. */
export async function codexLaunch(account: Account, store: Accounts, team?: CredentialSource, initiator?: UserPrincipal, turn?: Attempt["turn"], apart?: boolean) {
  let home: string;
  let apiKey: string | undefined;
  if (notTheirs(account, team, initiator)) return;
  if (account.lent) {
    const lent = await team?.lend?.(account, initiator, turn);
    if (!lent) return;
    home = lent.home;
  } else if (isTeamAccount(account)) {
    const found = await team?.secret(account).catch(() => undefined);
    if (!found || found.kind !== "openai-api-key") return;
    apiKey = found.value;
    home = team!.apiHome();
  } else if (isSubscriptionAccount(account)) {
    // Re-checked now against the holder and the person this attempt is billed to.
    const found = team?.subscriptionHome(account, initiator);
    if (!found) return;
    home = found;
  } else {
    // Codex's own login, deleted in Settings after selection picked it (task 343): move on to the next account.
    if (account.local && !store.has(account.name)) return;
    home = codexHome(store, account);
    if (apart) {
      const own = store.apart(account.name);
      if (!linkLogin(own, join(home, "auth.json"))) return;
      home = own;
    }
  }
  const provider = apiKey ? "loxomi-team" : "openai";
  return {
    home, apiKey, provider,
    args: ["-c", 'model_provider="' + provider + '"', ...(apiKey ? teamProvider : []), ...(apart ? APART : [])],
    env: { ...childEnv(), [AGENT_MARK]: "1", CODEX_HOME: home, ...(apart ? { HOME: home } : {}) } as Record<string, string>,
  };
}
/** #178: where a finished Codex item worked. A command given its own workdir (Codex runs each command
 *  in the thread's directory unless the model names another), or the folder of the first file a change wrote. */
export function codexWorkdir(item: { type?: unknown; cwd?: unknown; changes?: unknown }, root: string): string | undefined {
  if (item.type === "commandExecution" && typeof item.cwd === "string" && isAbsolute(item.cwd))
    return resolve(item.cwd) === resolve(root) ? undefined : resolve(item.cwd);
  if (item.type === "fileChange" && Array.isArray(item.changes)) {
    const path = (item.changes as Array<{ path?: unknown }>).map((c) => c?.path).find((p): p is string => typeof p === "string" && p.length > 0);
    if (path) return dirname(resolve(root, path));
  }
  return undefined;
}

function failure(error: { codexErrorInfo?: string; message?: string }): Outcome {
  const code = error.codexErrorInfo;
  if (/model_not_found|model is not supported when using Codex/i.test(error.message ?? ""))
    throw new UnsupportedModel("Codex rejected the requested model.");
  if (code === "usageLimitExceeded" || limited(error.message ?? "")) return "limit";
  if (code === "contextWindowExceeded") return "context";
  if (code === "unauthorized") return "auth";
  throw new Error("Codex turn failed. Check the session before retrying.");
}

/** The effort sent on turn/start. A level the selected model does not
 *  advertise is never swapped for another one: nothing is sent, so the model
 *  default applies, and the reason is reported. When the model list carries no
 *  levels, the requested level is sent as is and Codex decides. */
export function codexEffort(requested: string | undefined, efforts: string[] | undefined, model?: string): { sent?: string; reason?: string } {
  if (!requested) return {};
  const native = requested === "off" ? "none" : requested;
  if (!efforts) return { sent: native, reason: "not_advertised" };
  if (efforts.includes(native)) return { sent: native };
  return { reason: "unsupported: " + (model ?? "the model") + " offers " + (efforts.join(", ") || "no levels") };
}
export class Codex implements Adapter {
  constructor(
    private store: Accounts,
    private binary = store.codexBinary,
    private model?: string,
    private alternatives: string[] = [],
    private team?: CredentialSource,
    private member = memberCodex,
  ) {}
  async run(turn: Attempt) {
    let acted = false;
    const guarded: Attempt = {
      ...turn,
      call: async (c) => {
        acted = true;
        return turn.call(c);
      },
      text: (t) => {
        acted = true;
        turn.text(t);
      },
    };
    const models =
      turn.resume && turn.resumeModel
        ? [turn.resumeModel]
        : [...new Set([this.model, ...this.alternatives.map((m) => (m === "default" ? undefined : m))])];
    for (const chosen of models) {
      try {
        return await this.attempt(guarded, chosen);
      } catch (error) {
        if (!(error instanceof UnsupportedModel) || acted || turn.signal.aborted) throw error;
        if (turn.resume) return { outcome: "resume" as const };
        turn.model?.(chosen ?? "default", "rejected");
      }
    }
    throw new Error("Codex declined all configured models.");
  }
  private async attempt(turn: Attempt, requested?: string) {
    // The CLI's own tools read the owner's files, so a shared account and someone else's work never run with them.
    const apart = !!turn.apart || !!turn.account.lent;
    const launch = apart && turn.nativeTools ? undefined
      : await codexLaunch(turn.account, this.store, this.team, turn.initiator, turn.turn, apart);
    if (!launch) return { outcome: "auth" as const };
    const { home, apiKey, provider } = launch;
    // Use the user's integrations only for ordinary native coding.
    const benchmark = turn.nativeTools?.benchmark;
    const config = join(home, "config.toml");
    const disabled: string[] = [];
    if ((!turn.nativeTools || benchmark) && existsSync(config)) {
      const toml = Bun.TOML.parse(readFileSync(config, "utf8"));
      for (const name of Object.keys((toml as { mcp_servers?: object }).mcp_servers ?? {})) {
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Unsupported Codex integration name");
        disabled.push("-c", "mcp_servers." + name + ".enabled=false");
      }
    }
    if (benchmark) disabled.push(
      "-c", "sandbox_workspace_write.network_access=false",
      "-c", "sandbox_workspace_write.writable_roots=[]",
      "-c", 'web_search="disabled"',
      "--disable", "apps", "--disable", "plugins", "--disable", "hooks", "--disable", "memories",
    );
    let thread = "",
      active = "";
    // Codex can be silent throughout a native tool call or reasoning step.
    // Keep the startup watchdog, then let turn/completed or cancellation end the turn.
    // Codex builds its shells' environment itself, by the person's own policy. `set` adds to it, and PATH stays theirs.
    const { PATH: _, ...guarded } = shellGuard(turn, this.store.root);
    const guard = Object.entries(guarded).flatMap(([name, value]) => ["-c", `shell_environment_policy.set.${name}=${JSON.stringify(value)}`]);
    const command = isSubscriptionAccount(turn.account) || apart ? this.member(this.binary) : [this.binary];
    const io = transport([...command, "app-server", ...launch.args, ...guard, ...disabled], launch.env, turn, () => !!active);
    const rpc = (id: number, method: string, params: unknown) => io.send({ id, method, params });
    // Codex reports tokens after each request to the model: `last` is that request, `total` its thread so far. A helper that
    // it starts is a thread of its own. A resumed thread first repeats its last report, under the turn that this belonged to.
    const reported = new Set<string>(), turns = new Set<string>();
    const meter = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, context: 0, window: 0 };
    let steerId = 100;
    let steering: { id: number; accept(): void } | undefined;
    let refused = false;
    // What each file change of this turn does. Its approval request names only the item.
    const changes = new Map<string, unknown>();
    // Notes that explain a refused step to the model. They need no acknowledgement.
    const notes = new Set<number>();
    let unsubscribe: (() => void) | undefined;
    let arrivedDuringSteer = false;
    const steer = () => {
      const batch = active && !steering && !refused && turn.previewSteering?.();
      if (batch) {
        steering = { id: steerId++, accept: batch.accept };
        rpc(steering.id, "turn/steer", {
          threadId: thread, expectedTurnId: active, input: codexTurnInput(batch.text),
        });
      }
    };
    // A native command can be silent while the team needs to reach this turn.
    // Keep new arrivals queued until the provider confirms the previous batch.
    const notify = () => {
      if (turn.signal.aborted || refused) return;
      if (steering) {
        arrivedDuringSteer = true;
        return;
      }
      try { steer(); } catch {
        // A closing transport must not throw into another agent's send.
        refused = true;
        steering = undefined;
      }
    };
    /** Starts the turn, once the thread has the current instructions. */
    let begin: (() => void) | undefined;
    // Reasoning levels the selected model advertises (model/list).
    let efforts: string[] | undefined;
    const settings = {
      cwd: turn.cwd,
      // Omitting these overrides preserves the selected CLI profile, including
      // its native sandbox, reviewer and command approvals.
      ...(!turn.nativeTools ? { sandbox: "read-only", approvalPolicy: "never", environments: [] }
        : benchmark ? { sandbox: "workspace-write", approvalPolicy: "never" } : {}),
      modelProvider: provider,
      developerInstructions: (turn.nativeTools ? nativeDoctrine : doctrine) + "\n" + turn.instructions,
    };
    try {
      rpc(1, "initialize", {
        clientInfo: { name: "loxomi", title: "Loxomi", version: "1.0" },
        capabilities: { experimentalApi: true },
      });
      for await (const m of io.messages()) {
        if (turn.signal.aborted) return { outcome: "aborted" as const, ...(thread ? {session: thread} : {}) };
        const p = m.params ?? {};
        if (m.method && m.id != null) {
          if (m.method === "item/tool/call" && p.threadId === thread && p.tool?.startsWith("loxomi_")) {
            const name = p.tool.slice(7);
            const value = await turn.call({ tool: name, id: p.callId, input: p.arguments });
            if (turn.signal.aborted) return { outcome: "aborted" as const, ...(thread ? {session: thread} : {}) };
            steer();
            io.send({
              id: m.id,
              result: {
                success: !/^(error|denied)/.test(value),
                contentItems: [{ type: "inputText", text: value }],
              },
            });
          } else if (/^item\/(commandExecution|fileChange)\/requestApproval$/.test(m.method)) {
            const tool = "codex." + m.method.split("/")[1], named = typeof p.cwd === "string", cwd = named ? p.cwd : turn.cwd;
            // The request without its own ids and the model's words for it: the same step asks the same way again.
            const { threadId: _t, turnId: _u, itemId, approvalId: _a, startedAtMs: _s, reason: _r, ...step } = p;
            const change = changes.get(itemId);
            let note = "";
            const ok = turn.nativeTools && !benchmark && p.threadId === thread && active && p.turnId === active &&
              await turn.nativeTools.confirm(tool, nativeAction(tool, {
                command: p.command, reason: p.reason, grantRoot: p.grantRoot, ...(change ? { changes: change } : {}),
              }, named || tool === "codex.fileChange" ? cwd : NO_FOLDER), tool === "codex.fileChange" && !change ? undefined
                // A change names its files. A command runs in a folder, and only Codex knows which.
                : { ...(change || named ? { exact: { input: { ...step, ...(change ? { changes: change } : {}) }, cwd } } : {}), waiting: text => { note = text; } });
            // Codex tells the model only that the user rejected the step. This says why, and it goes first, so that it is
            // there when Codex goes on.
            if (note && !turn.signal.aborted) {
              notes.add(steerId);
              rpc(steerId++, "turn/steer", { threadId: thread, expectedTurnId: active, input: codexTurnInput(note) });
            }
            io.send({ id: m.id, result: { decision: ok ? "accept" : "decline" } });
          } else io.send({ id: m.id, error: { code: -32601, message: "Use Loxomi tools" } });
          continue;
        }
        if (notes.delete(m.id)) continue;
        if (steering && m.id === steering.id) {
          // A rejected or unsupported steer falls back to a fresh input at
          // the end of the turn. Never fail the original tool call for it.
          if (!m.error && m.result?.turnId === active) steering.accept();
          else refused = true;
          steering = undefined;
          if (arrivedDuringSteer) {
            arrivedDuringSteer = false;
            notify();
          }
        } else if (m.id === 1 && m.result) {
          io.send({ method: "initialized" });
          // An API key has no ChatGPT account or subscription windows.
          if (apiKey) rpc(7, "account/login/start", { type: "apiKey", apiKey });
          else rpc(2, "account/read", { refreshToken: false });
        } else if (m.id === 7 && m.result) {
          rpc(6, "model/list", { limit: 100 });
        } else if (m.id === 2) {
          if (m.result?.account?.type !== "chatgpt") return { outcome: "auth" as const };
          rpc(3, "account/rateLimits/read", {});
        } else if (m.id === 3) {
          if (m.result?.rateLimits) {
            const q = codexQuota(m.result.rateLimits);
            turn.quota(q);
            if (q.used >= 100) return { outcome: "limit" as const };
          }
          rpc(6, "model/list", { limit: 100 });
        } else if (m.id === 6) {
          const models: { model: string; isDefault: boolean; supportedReasoningEfforts?: { reasoningEffort?: string }[] }[] = m.result?.data ?? [];
          const model = requested ?? (models.find((x) => x.isDefault) ?? models[0])?.model;
          const listed = models.find((x) => x.model === model)?.supportedReasoningEfforts;
          if (Array.isArray(listed))
            efforts = listed.map((e) => e?.reasoningEffort).filter((e): e is string => typeof e === "string");
          if (!model) throw new Error("No ChatGPT subscription model available");
          if (turn.resume) rpc(4, "thread/resume", { ...settings, model, threadId: turn.resume });
          else
            rpc(4, "thread/start", {
              ...settings,
              model,
              // Codex registers dynamic tools once per thread. Keep future
              // owner overrides possible without replacing native history.
              // Flat tools cannot use Codex's namespaced deferLoading flag.
              // AgentLoop checks every invocation against the current role.
              dynamicTools: [...turn.tools, ...(turn.deferredTools ?? [])].map((t) => ({
                ...t,
                type: "function",
                name: "loxomi_" + t.name,
              })),
            });
        } else if (m.id === 4 && m.result?.thread?.id) {
          if (benchmark) {
            const { sandbox, approvalPolicy } = m.result;
            if (sandbox?.type !== "workspaceWrite" || sandbox.networkAccess !== false ||
                sandbox.writableRoots?.length !== 0 || approvalPolicy !== "never")
              throw new Error("Codex did not confirm the offline benchmark workspace. No turn started.");
          }
          if (requested && m.result.model && requested !== m.result.model)
            throw new Error("Codex attempted a different model. Check the configured Codex model.");
          thread = m.result.thread.id;
          turn.model?.(m.result.model ?? requested ?? "default", "selected");
          turn.nativeSession?.(m.result.thread.id);
          const effort = codexEffort(turn.effort, efforts, m.result.model ?? requested);
          if (turn.effort) turn.effortResult?.(turn.effort, effort.sent ?? null, effort.reason);
          // One of the four effort choices is never run at another level or
          // without one: the turn is refused and the choice kept.
          if (turn.effort && !effort.sent && isEffortChoice(turn.effort))
            throw new EffortUnsupported((effort.reason ?? "unsupported").replace(/^unsupported: /, "Codex model ") +
              ". Your effort choice is unchanged; pick another level or model.");
          // Codex requires a user-role input item: a wake is the reference text only.
          if (turn.wake) turn.inputChannel?.("text");
          begin = () => rpc(5, "turn/start", { ...codexTurnStart(thread, turn, effort.sent), environments: codexEnvironments(turn) });
          // A thread keeps the instructions it started with, whatever thread/resume says, until Codex shortens it. New ones go
          // in as one more message of the same rank.
          if (turn.resume && turn.changed) rpc(8, "thread/inject_items", { threadId: thread, items: [{ type: "message", role: "developer",
            content: [{ type: "input_text", text: NEW_INSTRUCTIONS + settings.developerInstructions }] }] });
          else begin();
        } else if (m.id === 8) {
          // An older Codex can't do that. A new thread starts with the current ones.
          if (m.error) return { outcome: "resume" as const };
          begin?.();
        } else if (m.id === 5 && m.result) {
          active = m.result.turn.id;
          turns.add(active);
          if (turn.onSteering) {
            unsubscribe = turn.onSteering(notify);
            notify(); // Catch arrivals during thread startup.
          }
        } else if (m.error) {
          if (m.id === 4 && turn.resume && /not found|no rollout|unknown thread/i.test(m.error.message))
            return { outcome: "resume" as const };
          return { outcome: failure(m.error), ...(thread ? { session: thread } : {}) };
        } else if (m.method === "account/rateLimits/updated") {
          turn.quota(codexQuota(p.rateLimits));
        } else if (m.method === "turn/started") {
          turns.add(p.turn.id);
        } else if (m.method === "thread/tokenUsage/updated") {
          const { last, total, modelContextWindow } = p.tokenUsage, main = p.threadId === thread;
          // The same total again is no new request: a repeated report, or a new estimate of the conversation's size.
          const report = p.threadId + " " + total?.totalTokens, repeated = total?.totalTokens != null && reported.has(report);
          reported.add(report);
          if (repeated || !active || (p.turnId ? !turns.has(p.turnId) : !main)) continue;
          for (const key of ["inputTokens", "outputTokens", "cachedInputTokens"] as const) meter[key] += last[key] ?? 0;
          // How full the conversation is: the main agent's last request.
          if (main) Object.assign(meter, { context: last.totalTokens, window: modelContextWindow ?? 0 });
          turn.usage({ ...meter });
        } else if (p.threadId === thread && thread) {
          if (m.method === "item/completed" && p.item?.type === "contextCompaction") turn.compacted?.();
          if (turn.nativeTools && (m.method === "item/started" || m.method === "item/completed") &&
              ["commandExecution", "fileChange", "mcpToolCall"].includes(p.item?.type)) {
            if (p.item.type === "fileChange" && Array.isArray(p.item.changes)) changes.set(p.item.id, p.item.changes);
            turn.nativeTools.trace(p.item.id, "codex." + p.item.type, m.method === "item/started" ? "started" :
              p.item.status === "failed" ? "failed" : "completed", undefined,
              m.method === "item/started" && p.item.type === "commandExecution" ? shellCommandName(p.item.command) : undefined);
            if (m.method === "item/completed" && p.item.status !== "failed") {
              const worked = codexWorkdir(p.item, turn.cwd);
              if (worked) turn.nativeTools.workdir?.(worked);
            }
            if (m.method === "item/completed") steer();
          } else if (m.method === "item/completed" && ["agentMessage", "plan"].includes(p.item.type)) {
            turn.text(scrub(p.item.text, apiKey));
          } else if (m.method === "turn/completed" && (!active || p.turn.id === active)) {
            if (p.turn.status === "completed") return { outcome: "end" as const, session: thread };
            if (p.turn.status === "interrupted") return { outcome: "aborted" as const, ...(thread ? {session: thread} : {}) };
            return { outcome: failure(p.turn.error ?? {}), session: thread };
          }
        }
      }
      if (turn.signal.aborted) return { outcome: "aborted" as const, ...(thread ? {session: thread} : {}) };
      // Its home was deleted in Settings after selection picked it (task 343), so Codex could not start: next account.
      if (!active && !isTeamAccount(turn.account) && !isSubscriptionAccount(turn.account) && !existsSync(home) && !this.store.has(turn.account.name))
        return { outcome: "auth" as const };
      throw cutOff("Codex", await io.ended());
    } finally {
      unsubscribe?.();
      await io.close();
    }
  }
}
