import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { subscriptionReviewer } from "./subscriptionReviewer";
import { AutoEngine, splitCommand, type Engine, type ModelPlanStep, type Pool, type Routing, type Principal, type Provider, type LedgerLike } from "@secondaxis/core";
import type { CredentialSource } from "./protocol";
import { isWorkspaceTool, loadDeveloperPolicy } from "./policyImport";
import type { Roles } from "./roles";
import { inspectRead, protectedPath, shellLimit } from "./readOnlyShell";
import { Accounts, engine, label, tags } from "./accounts";
import { modelName, modelRoute, switchable } from "./models";
import { discovered, refreshCatalog } from "./modelCatalog";
import { Claude } from "./claude";
import { Codex } from "./codex";
import { Subscriptions } from "./subscriptions";
import { resolveProviderConfig } from "./config";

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
  return {
    route,
    claude: flag("--claude-model") ?? store.model("claude"),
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
}
export function native(owner: string, cwd: string, scope = "main", accepts?: (id: string, author: Principal) => boolean,
  defaultModel: string | (() => string) = "auto", team?: TeamCapacity) {
  const store = new Accounts();
  const { route, claude, codex } = selection(process.argv.slice(2), store);
  const installed = join(homedir(), ".local", "bin", "claude");
  const personal = new Subscriptions(store);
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
    });
  }, defaultModel, () => autoPlan(route, { claude, codex }, pinned()));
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
    role?.factoryPeer, role?.ownerContinuation);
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
      if (isWorkspaceTool(tool) && (direct || role?.factoryPeer?.(who) || session.localAccess.delegatedRequest?.(who, tool) !== undefined))
        return "allow" as const;
      // A granted agent's factory_web: the role gate checked the grant and the initiator.
      if (tool === "factory_web" && role?.gate(tool, input, who) === "allow") return "allow" as const;
      return defaults.policyFallback(who, tool, input);
    },
  };
}
