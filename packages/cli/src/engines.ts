import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { subscriptionReviewer } from "./subscriptionReviewer";
import { AutoEngine, candidates, splitCommand, type Engine, type ModelPlanStep, type Pool, type Routing, type Principal, type Provider, type LedgerLike, type UserPrincipal } from "@secondaxis/core";
import { isSubscriptionAccount, isTeamAccount, type CredentialSource } from "./protocol";
import { isWorkspaceTool, loadDeveloperPolicy } from "./policyImport";
import type { Roles } from "./roles";
import { inspectRead, protectedPath, shellLimit } from "./readOnlyShell";
import { Accounts, engine, label, tags } from "./accounts";
import { claudeModelId, modelName, modelRoute, savedChoice, switchable } from "./models";
import { discovered, refreshCatalog } from "./modelCatalog";
import { Claude } from "./claude";
import { Codex } from "./codex";
import { codexHome, Subscriptions } from "./subscriptions";
import { codexClient } from "./teamCredentials";
import { resolveProviderConfig } from "./config";
import type { Usage } from "./dreaming";

export function selection(args = process.argv.slice(2), store = new Accounts()) {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return;
    if (!args[i + 1] || args[i + 1]!.startsWith("-")) throw new Error("Missing value for " + name);
    return args[i + 1]!;
  };
  const mode = flag("--mode") ?? "auto";
  const prefer = flag("--prefer");
  const pin = flag("--account");
  const route: Routing = {
    preferred: prefer ? engine(prefer) : store.preferred,
    tags: tags(flag("--tags") ?? ""),
    ...(pin ? { pin: label(pin) } : {}),
    ...(mode !== "auto" ? { only: engine(mode) } : {}),
  };
  const claude = flag("--claude-model") ?? store.model("claude");
  return {
    route,
    // "opus" becomes the exact model, so the screen names what runs.
    claude: claude && claudeModelId(claude),
    codex: flag("--codex-model") ?? store.model("codex"),
  };
}
export async function legacyConfig(interactive: boolean) {
  return process.argv[process.argv.indexOf("--mode") + 1] === "legacy" && process.argv.includes("--mode")
    ? resolveProviderConfig({ interactive })
    : null;
}
/** Factory team capacity. The pool decides per requester, credentials are
 *  resolved at launch and verified members may author turns. */
export interface TeamCapacity {
  pool(personal: Pool): Pool;
  credentials: CredentialSource;
  members(author: Principal): boolean;
  /** The engines this member has an own account for. */
  engines?(author: Principal): Engine[];
}
export function native(owner: string, cwd: string, scope = "main", accepts?: (id: string, author: Principal) => boolean,
  defaultModel: string | (() => string) = "auto", team?: TeamCapacity, ownersAlone?: (session: string) => boolean) {
  const store = new Accounts();
  const { route, claude, codex } = selection(process.argv.slice(2), store);
  const installed = join(homedir(), ".local", "bin", "claude");
  // Codex answers what an account has used without starting a model. That takes the account's own login, so it is asked in its home.
  const personal = new Subscriptions(store, true, Date.now, async (account) => {
    const { used, resetsAt, failure } = await codexClient(store.codexBinary, (codex) => [codex]).probe(codexHome(store, account));
    return used === undefined || failure ? undefined : { used, ...(resetsAt ? { resetsAt } : {}) };
  });
  const pool = team ? team.pool(personal) : personal;
  const alternatives = process.argv.includes("--codex-model") ? [] : store.alternatives("codex");
  const pinned = () => !route.pin ? undefined
    : route.pin === "codex-local" ? "codex" : route.pin.startsWith("signin-") ? "claude" : store.list().find((a) => a.name === route.pin)?.provider;
  return switchable(owner, (choice) => {
    const selected = modelRoute(route, choice);
    if (choice.provider && route.pin && pinned() !== choice.provider)
      throw new Error("This host is pinned to a different or unavailable account.");
    const claudeModel = choice.provider === "claude" ? choice.id : claude;
    const codexModel = choice.provider === "codex" ? choice.id : codex;
    return new AutoEngine({
      owner,
      cwd: resolve(cwd),
      benchmark: process.argv.includes("--benchmark"),
      // A manual pin must not resume an Auto thread that used a fallback model.
      scope: JSON.stringify(choice.id ? [scope, "pinned", choice.id] : [scope, claude, codex]),
      pool,
      route: selected,
      adapters: {
        claude: new Claude(store, existsSync(installed) ? installed : "claude", claudeModel, team?.credentials),
        codex: new Codex(store, store.codexBinary, codexModel, choice.provider ? [] : alternatives, team?.credentials),
      },
      ...(accepts ? { accepts } : {}),
      ...(team ? { members: team.members } : {}),
      ...(ownersAlone ? { ownersAlone } : {}),
    });
  }, defaultModel, () => autoPlan(route, { claude, codex }, pinned()), team?.engines && ((who) => team.engines!(who)));
}

/** What LM knows about each of the owner's own accounts that can run this model (what the owner chose for an agent, or
 *  "auto"), the preferred engine's first. Never one that a teammate shares, and never the team's API key. */
export async function planUsage(owner: UserPrincipal, model: string, team?: TeamCapacity, store = new Accounts()): Promise<Usage[]> {
  const personal = new Subscriptions(store), pool = team ? team.pool(personal) : personal;
  const mine = (await pool.accounts(owner, owner)).filter((a) => !a.lent && !isTeamAccount(a));
  // One that is used up counts too: LM says when it has room again.
  return candidates(mine, { accounts: async () => mine, limits: () => undefined, record() {} }, modelRoute(selection(process.argv.slice(2), store).route, savedChoice(model))).map((a) => {
    const windows = personal.windows(a, pool.limits(a.name)), kind = a.provider === "claude" ? "Claude" as const : "Codex" as const;
    const known = { account: a.name, kind, label: store.signins.labelOf(a.name) ?? (a.local ? "Codex login" : isSubscriptionAccount(a) ? kind + " account" : a.name) };
    // A warning counts whatever the figure is.
    if (windows.length) return { ...known, windows, near: personal.near(a.name, pool.limits(a.name)) };
    // A Claude setup token can't read its usage, and Claude Code often says only that a turn may go on. A sign on another
    // account of that kind counts too: this one may be what is left for the owner's work.
    const signs = mine.filter((o) => o.provider === a.provider).map((o) => personal.near(o.name, pool.limits(o.name)));
    return { ...known, near: signs.find((s) => s === "refused") ?? signs.find((s) => s) };
  });
}

/** Read each engine's own model list in the background (modelCatalog.ts), from the same binaries turns use.
 *  Until it finishes, the cached list or the static fallback is offered. */
export function refreshModels(store = new Accounts()) {
  const installed = join(homedir(), ".local", "bin", "claude");
  return refreshCatalog(store.root, { claude: existsSync(installed) ? installed : "claude", codex: store.codexBinary })
    .catch(() => undefined);
}

/** What Auto runs on this host: the engines its routing allows, preferred first, each with the model it is
 *  started with (--claude-model, --codex-model or `lm accounts model`). With none configured the engine runs its
 *  own default, named from the list it reported when there is one. */
export function autoPlan(route: Routing, models: Record<Engine, string | undefined>, pinned?: Engine): ModelPlanStep[] {
  const other = (e: Engine): Engine => (e === "claude" ? "codex" : "claude");
  const order: Engine[] = route.only ? [route.only] : route.pin ? (pinned ? [pinned] : []) : [route.preferred, other(route.preferred)];
  return order.map((provider) => {
    const id = models[provider];
    if (id) return { provider, id, name: modelName(provider, id) };
    const listed = discovered(provider)?.find((m) => m.default);
    const engine = provider === "claude" ? "Claude Code" : "Codex";
    return listed ? { provider, id: listed.id, name: listed.name, engineDefault: true }
      : { provider, name: engine + "'s default model", engineDefault: true };
  });
}

// Role restrictions are a floor on top of project policies. Avoid inferring
// permission for arbitrary shell programs from their leading command.
export function gate(tool: string, raw: unknown, root = process.cwd()): "deny" | "allow" | "ask" {
  const input = raw as { command?: string; path?: string };
  if (tool === "bash") {
    const command = input?.command;
    if (typeof command !== "string") return "ask";
    const limit = shellLimit(root, command);
    if (limit !== "allow") return limit;
    return splitCommand(command).every((part) => inspectRead(root, part) === "allow") ? "allow" : "ask";
  }
  if (
    ["read", "write", "edit", "ls"].includes(tool) &&
    protectedPath.test(input?.path ?? "")
  )
    return "deny";
  return [
    "read",
    "ls",
    "edit",
    "write",
    "memory_search",
    "approval_history",
    "list_agents", // The manager role still checks the requester and any explicit ask/deny.
    "chat_link",
    "pending_approvals", // Manager-only. The host validates owner evidence itself.
    "resolve_approval",
    "skill",
    "message",
    "ask_user",
    "contracts_for",
    "contract_sign",
    // Reads this session's own attachments. Its saveAs is gated as `write` of that path (policyAs).
    "attachment",
  ].includes(tool)
    ? "allow"
    : "ask";
}
// Keep role denials, protected paths and commands that require shell
// evaluation above explicit policy. Ordinary unknown commands may have
// an owner-supplied rule. They still ask when no rule applies.
export function permissionLimit(tool: string, raw: unknown, root: string, local = false, factoryGit = false) {
  if (tool === "bash") {
    const command = (raw as { command?: unknown } | null)?.command;
    if (typeof command !== "string") return "ask" as const;
    const limit = shellLimit(root, command, local && factoryGit);
    // The bound policy evaluates the entire script and enforces the OS
    // boundary. Explicit role asks and outright denials still win.
    return limit === "allow" || (local && limit === "ask") ? "default" as const : limit;
  }
  if (tool.startsWith("mcp__")) return "default" as const;
  return gate(tool, raw, root);
}

export function permissions(owner: string, root: string, preferences = loadDeveloperPolicy(root, owner)) {
  return {
    owner: { kind: "user", id: owner } as Principal,
    gate: (tool: string, input: unknown, _requester?: Principal, local = false) => permissionLimit(tool, input, root, local),
    policyFallback: preferences.forWorkspace(root, (tool, input) => gate(tool, input, root)),
  };
}

/** Which turns may use Claude's and Codex's own tools. Those run outside LM's sandbox, so a teammate's work never gets
 *  them, not even on the owner's word about it (task 551). */
export const nativeTurns = (role: NonNullable<ReturnType<Roles["forSession"]>>, owner: string) => (who: Principal) =>
  !role.othersWork({ id: owner }) && (who.kind === "user" ||
    (who.kind === "agent" && (role.delegatedRequest(who) !== undefined || !!role.factoryPeer?.(who))));

// The legacy permission helper is also used without a bound execution
// environment. Only a loop with the paired workspace may defer shell checks.
export function localPermissions(
  owner: string, root: string, preferences: ReturnType<typeof loadDeveloperPolicy>,
  ledger: LedgerLike, sessionId: string, reviewer?: () => Provider,
  role?: NonNullable<ReturnType<Roles["forSession"]>>,
) {
  const defaults = permissions(owner, root, preferences);
  const session = preferences.localSession(root, reviewer ?? (() => {
    const store = new Accounts();
    const { route, claude, codex } = selection(process.argv.slice(2), store);
    const installed = join(homedir(), ".local", "bin", "claude");
    return subscriptionReviewer(ledger, sessionId, new Subscriptions(store), route, (engine) =>
      engine === "claude"
        ? new Claude(store, existsSync(installed) ? installed : "claude", claude)
        : new Codex(store, store.codexBinary, codex, []));
  }), role?.readOnly, role?.delegatedRequest, role?.coding, role?.canInspectWorkspace, role?.autonomousGit, role?.localAws,
    role?.factoryPeer, role?.ownerContinuation, role?.othersWork);
  return {
    ...defaults, ...session,
    // The role gate already applies permissionLimit for ordinary tools.
    // Never overwrite its explicit restrictions with the generic gate.
    gate: role?.gate ?? defaults.gate,
    policyFallback: (who: Principal, tool: string, input: unknown) => {
      if (role?.factoryTools?.includes(tool)) return "allow" as const;
      const direct = who.kind === "user" && who.id === owner;
      if (direct && role?.name === "orchestrator" &&
          (tool === "create_agent" || tool === "worker_model")) return "allow" as const;
      // Effort: only what the host's grant, origin and scope decision allows.
      if (tool === "effort" && role?.effortAuthority && !("refused" in role.effortAuthority(who))) return "allow" as const;
      // A teammate's own message works like the owner's: the rules bound to its sandbox decide (policyImport.ts).
      if (isWorkspaceTool(tool) && (direct || (who.kind === "user" && role?.othersWork(who)) || role?.factoryPeer?.(who) || session.localAccess.delegatedRequest?.(who, tool) !== undefined))
        return "allow" as const;
      // A granted agent's factory_web: the role gate checked the grant and the initiator.
      if (tool === "factory_web" && role?.gate(tool, input, who) === "allow") return "allow" as const;
      return defaults.policyFallback(who, tool, input);
    },
  };
}
