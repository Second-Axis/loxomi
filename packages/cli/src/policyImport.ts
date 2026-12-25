// Translate developer preferences once at startup. localSession binds the
// resulting policy, reviewer and execution boundary to the same workspace.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  hasLocalSandbox, localSandbox, LocalWorkspace, SandboxedWorkspace, splitCommand, WorkspaceManager,
  type LocalAccess, type PathRestriction, type PolicyDecision, type Principal, type Provider, type SandboxMode, type SandboxNetwork,
} from "@secondaxis/core";
import { env } from "./config";
import { factoryGit, sharedGit } from "./factoryGit";
import { lmPorts } from "./lmPorts";
import { gitPath, inspectRead, protectedPath, publishes, setupPath, shellLimit, workspacePath } from "./readOnlyShell";

type Decision = Exclude<PolicyDecision, "route-to-owner">;
type Rule = { decision: Decision; matches: (tool: string, value: string, root: string) => boolean };
const fileTools = new Set(["read", "ls", "edit", "write"]);
/** Where work that a teammate started happens: the project itself, with every tool in LM's sandbox (task 858). */
class SharedWorkspace extends SandboxedWorkspace {
  override async exec(...call: Parameters<SandboxedWorkspace["exec"]>) {
    const done = await super.exec(...call);
    if (done.code !== 0 && /Permission denied \(publickey|could not read (?:Username|Password)|terminal prompts disabled|Host key verification failed/i.test(done.stdout + done.stderr))
      done.stderr += "\n[loxomi] Only a git fetch or a git push that is a command of its own can sign in to a remote.\n";
    return done;
  }
}
export const isWorkspaceTool = (tool: string) => tool === "bash" || fileTools.has(tool);

function compile(spec: string, home: string): Rule["matches"] | undefined {
  if (/^mcp__[a-zA-Z0-9_-]+(?:__\*)?$/.test(spec)) {
    const prefix = spec.endsWith("__*") ? spec.slice(0, -1) : !spec.slice(5).includes("__") ? spec + "__" : null;
    return (tool) => prefix ? tool.startsWith(prefix) : tool === spec;
  }
  const match = /^(Bash|Read|Edit|Write)(?:\((.+)\))?$/.exec(spec);
  if (!match) return;
  const [, name, pattern] = match;
  if (name === "Bash") {
    if (!pattern || pattern === "*") return (tool) => tool === "bash";
    // Keep prefix matches on an argument boundary. "dig:*" cannot match "digest".
    const prefix = pattern.endsWith(":*");
    const command = (prefix ? pattern.slice(0, -2) : pattern).replace(/^~\//, home + "/");
    const source = command.split("*").map((s) => s.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")).join("[\\s\\S]*");
    const matcher = new RegExp("^" + source + (prefix ? "(?: [\\s\\S]*)?" : "") + "$");
    return (tool, value) => tool === "bash" && matcher.test(value.replace(/^~\//, home + "/"));
  }
  const tools = name === "Read" ? ["read", "ls"] : name === "Edit" ? ["edit", "write"] : ["write"];
  // The matcher receives workspace-relative paths or an already normalized
  // external directory. Keep its trailing slash for subtree rules like /**.
  const absolute = pattern?.startsWith("//") || pattern?.startsWith("~/");
  const glob = pattern && pattern !== "*"
    ? new Bun.Glob(pattern.replace(/^\.?\//, "").replace(/^~\//, home + "/"))
    : null;
  return (tool, path, root) => tools.includes(tool) &&
    (!glob || glob.match(absolute && !isAbsolute(path) ? resolve(root, path) : path));
}

export function loadDeveloperPolicy(
  workspaceDir: string, ownerId: string, home = homedir(),
  trustProject = env("TRUST_PROJECT_PERMISSIONS") === "1",
  readSettings: (path: string) => string = (path) => readFileSync(path, "utf8"),
  options: { offline?: boolean } = {},
) {
  const rules: Rule[] = [];
  let hasClaude = false;
  let acceptEdits = false;
  let sandbox = "";
  let approval = "";
  let reviewer = "";
  // Codex's explicit `[sandbox_workspace_write] network_access = false`.
  let networkOff = false;
  let claudeAuto = false;
  let noAsk = false;
  const pathLimits: string[] = [];
  let incomplete = false;
  let skipped = 0;
  let untrusted = 0;

  // Never log parse errors verbatim: either file may contain credentials.
  function read(path: string, parse: (source: string) => void) {
    try {
      parse(readSettings(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") incomplete = true;
    }
  }

  for (const dir of new Set([resolve(home), resolve(workspaceDir)])) {
    // A repository may narrow personal permissions. Only the developer
    // can choose to import its grants, independently of the repo's contents.
    const canGrant = dir === resolve(home) || trustProject;
    for (const name of ["settings.json", "settings.local.json"]) {
      read(join(dir, ".claude", name), (source) => {
        const permissions = JSON.parse(source).permissions;
        if (permissions === undefined) return;
        if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) throw Error();
        hasClaude = true;
        if (permissions.defaultMode !== undefined) {
          const mode = permissions.defaultMode;
          if (mode === "dontAsk") noAsk = true;
          if (["acceptEdits", "auto"].includes(mode) && !canGrant) untrusted++;
          else {
            acceptEdits = mode === "acceptEdits";
            claudeAuto = mode === "auto";
          }
          if (!["default", "acceptEdits", "auto", "dontAsk"].includes(mode)) skipped++;
        }
        for (const decision of ["deny", "ask", "allow"] as const) {
          const entries: unknown = permissions[decision];
          if (entries === undefined) continue;
          if (!Array.isArray(entries)) throw Error();
          for (const entry of entries) {
            if (typeof entry !== "string") throw Error();
            if (decision === "allow" && !canGrant) {
              untrusted++;
              continue;
            }
            const matches = compile(entry, home);
            if (matches) {
              rules.push({ decision, matches });
              if (decision !== "allow" && /^(Read|Edit|Write)\b/.test(entry)) pathLimits.push(entry);
            } else skipped++;
          }
        }
      });
    }
  }

  read(join(home, ".codex", "config.toml"), (source) => {
    const config = Bun.TOML.parse(source) as Record<string, unknown>;
    function setting(key: string, options: string[]): string {
      const value = config[key];
      if (value === undefined) return "";
      if (typeof value !== "string" || !options.includes(value)) throw new Error("unsupported setting");
      return value;
    }
    approval = setting("approval_policy", ["untrusted", "on-request", "on-failure", "never"]);
    sandbox = setting("sandbox_mode", ["read-only", "workspace-write", "danger-full-access"]);
    reviewer = setting("approvals_reviewer", ["auto_review", "guardian_subagent", "user"]);
    const write = config.sandbox_workspace_write;
    if (write !== undefined) {
      if (typeof write !== "object" || write === null) throw new Error("unsupported setting");
      const access = (write as Record<string, unknown>).network_access;
      if (access !== undefined && typeof access !== "boolean") throw new Error("unsupported setting");
      networkOff = access === false;
    }
  });

  if (options.offline) networkOff = true;
  const sources: string[] = [];
  if (hasClaude) {
    const count = rules.length === 1 ? "1 rule" : rules.length + " rules";
    sources.push("Claude " + count + (acceptEdits ? " (acceptEdits)" : ""));
  }
  if (sandbox || approval) sources.push(["Codex", sandbox, approval].filter(Boolean).join(" "));
  const active = sources.length > 0 || !!reviewer || incomplete;
  const automatic = !incomplete && !noAsk && approval !== "never" && approval !== "untrusted" &&
    reviewer !== "user" && (claudeAuto || reviewer === "auto_review" || reviewer === "guardian_subagent");
  const mode: SandboxMode = sandbox === "read-only" || approval === "untrusted" ||
    (active && sandbox !== "workspace-write" && !acceptEdits && !claudeAuto)
    ? "read-only" : "workspace-write";
  sources.push(hasLocalSandbox ? "macOS sandbox " + mode : "no OS sandbox, shell confirmation required");
  if (hasLocalSandbox && !networkOff && !incomplete) sources.push("writable shells: outbound internet, DNS and loopback servers");
  else if (hasLocalSandbox && networkOff) sources.push("network off");
  if (automatic) sources.push("automatic review");
  else if (reviewer || claudeAuto) sources.push("automatic review off");
  if (skipped) sources.push(skipped + " unsupported");
  if (untrusted) sources.push(untrusted + " project grants skipped");
  if (incomplete) sources.push("invalid settings, automatic grants disabled");
  const summary = sources.join(" · ");
  const confirm = approval === "never" || noAsk ? "deny" : "ask";
  const restricted = sandbox === "read-only" || approval === "untrusted";

  function decide(root: string, tool: string, value: string): Decision {
    const hits = rules.filter((rule) => rule.matches(tool, value, root));
    if (hits.some((r) => r.decision === "deny")) return "deny";
    if (incomplete || hits.some((r) => r.decision === "ask")) return confirm;
    if (tool === "read" || tool === "ls") return "allow";
    // Automatic edits must not be able to grant future permissions.
    if ((tool === "edit" || tool === "write") && /^\.(secondaxis|claude|codex|git)(\/|$)/i.test(value)) return confirm;
    if (tool === "bash") {
      const read = inspectRead(root, value, (fileTool, path) => decide(root, fileTool, path));
      if (read !== undefined) return read === "ask" ? confirm : read;
    }
    if (restricted) return confirm;
    if (hits.some((r) => r.decision === "allow")) return "allow";
    if ((tool === "write" || tool === "edit") && (acceptEdits || sandbox === "workspace-write")) return "allow";
    return confirm;
  }

  // An external listing is a names-only operation for the local owner.
  // Check again at dispatch in case a directory became a link during approval.
  function externalListing(root: string, requester: Principal, value: string) {
    if (requester.kind !== "user" || requester.id !== ownerId || !isAbsolute(value)) return;
    const rel = relative(root, value);
    if (rel !== ".." && !rel.startsWith(".." + sep)) return;
    const fromHome = workspacePath(home, value);
    if (!fromHome) return;
    // Only the worktrees subtree holds projects. The rest of the Codex
    // profile and protected paths within those projects stay private.
    const projectPath = fromHome.replace(/^\.codex\/worktrees(?:\/|$)/, "");
    if (protectedPath.test(projectPath)) return;
    const directory = resolve(home, fromHome);
    const exact = decide(root, "ls", directory);
    // A Read(~/private/**) rule also governs listing the directory itself.
    const children = decide(root, "ls", directory + sep);
    const decision: Decision = exact === "deny" || children === "deny" ? "deny"
      : exact === "ask" || children === "ask" ? "ask" : "allow";
    return { directory, decision };
  }

  function forWorkspace(root: string, defaults?: (tool: string, input: unknown) => Decision) {
    return (requester: Principal, tool: string, input: unknown): PolicyDecision => {
      const otherwise = () => defaults?.(tool, input) ?? "allow";
      if (!active || requester.kind !== "user" || requester.id !== ownerId) return otherwise();
      const args = input as { path?: unknown; command?: unknown } | null;
      if (fileTools.has(tool)) {
        const path = typeof args?.path === "string" && workspacePath(root, args.path);
        if (path) return decide(root, tool, path);
        if (tool === "ls" && typeof args?.path === "string")
          return externalListing(root, requester, args.path)?.decision ?? "deny";
        return confirm;
      }
      if (tool.startsWith("mcp__")) return hasClaude || incomplete ? decide(root, tool, "") : otherwise();
      if (tool !== "bash") return otherwise();
      if (typeof args?.command !== "string") return confirm;
      // Never let a prefix allowance cover substitution, redirection or
      // another command. An unrecognized shell form needs confirmation.
      const limit = shellLimit(root, args.command);
      if (limit === "deny") return limit;
      const parts = splitCommand(args.command);
      let result: Decision = limit === "ask" ? confirm : "allow";
      for (const part of parts) {
        const next = decide(root, "bash", /['"]/.test(part) ? part : part.replace(/ +/g, " "));
        if (next === "deny") return "deny";
        if (next === "ask") result = "ask";
      }
      return result;
    };
  }

  // A shell can open a file inside an interpreter without naming it on the
  // command line. Apply file restrictions in the sandbox too. For patterns
  // outside the supported glob subset, restrict their enclosing directory.
  function restrictions(root: string): PathRestriction[] {
    return pathLimits.flatMap((spec): PathRestriction[] => {
      const [, kind, glob = "*"] = /^(Read|Write|Edit)(?:\((.+)\))?$/.exec(spec)!;
      const pattern = glob.replace(/^\.?\//, "").replace(/^~\//, home + "/");
      const access = kind === "Read" ? "read" : "write";
      if (/[*?]/.test(pattern) && !/[{}\[\]!\\]/.test(pattern)) {
        const path = relative(root, resolve(root, pattern));
        if (path !== ".." && !path.startsWith(".." + sep)) return [{ path, access, glob: true }];
      }
      const prefix = pattern.split(/[*?{}\[\]!\\]/, 1)[0]!;
      const literal = prefix === pattern ? prefix : prefix.slice(0, prefix.lastIndexOf("/") + 1);
      const target = resolve(root, literal || ".");
      let path = relative(root, target);
      if (path === ".." || path.startsWith(".." + sep)) {
        if (resolve(root).startsWith(target + sep) || target === sep) path = ".";
        else return [];
      }
      return [{ path: path || ".", access }];
    });
  }

  // Resolve the worker bundle once against the host's imported settings.
  // A file rule alone should not silently turn a coding worker's Git sandbox
  // read-only. Explicit sandbox limits, review and per-path rules still apply.
  function workerPermissions(readOnlyRole: boolean, coding: boolean) {
    const readOnly = readOnlyRole || sandbox === "read-only";
    const codingDefault = coding && !readOnly && !restricted && !incomplete &&
      !noAsk && approval !== "never" && reviewer !== "user" && !sandbox;
    const shellMode: SandboxMode = readOnlyRole ? "read-only" : codingDefault ? "workspace-write" : mode;
    const files = readOnly ? "read-only"
      : incomplete || restricted ? confirm
      : !active || acceptEdits || sandbox === "workspace-write" ? "workspace-write"
      : automatic ? "review" : codingDefault ? "workspace-write" : confirm;
    const shell = hasLocalSandbox ? shellMode : readOnly ? "deny" : confirm;
    const git = shell === "workspace-write" ? "local" : shell;
    // Project-local installs, builds and loopback servers come with a
    // writable sandbox, unless settings turned network off explicitly.
    const network: SandboxNetwork = shell === "workspace-write" && !networkOff && !incomplete ? "development" : "none";
    return { files, shell, git, network } as const;
  }

  function localSession(
    root: string, reviewerFactory: () => Provider, readOnlyRole = false,
    assignment?: (requester: Principal) => string | undefined, coding = false,
    canInspectWorkspace?: (requester: Principal) => boolean, autonomousGit = false, localAws = false,
    factoryPeer?: (requester: Principal) => boolean,
    ownerContinuation?: (requester: Principal) => boolean,
    /** Whether a turn's work was started by someone other than the owner. */
    othersWork?: (starter: { id: string } | undefined) => boolean,
  ) {
    const permissions = workerPermissions(readOnlyRole, coding);
    const authorizedTask = (who?: Principal) => permissions.shell === "workspace-write" && who &&
      (who.kind === "user" ? who.id === ownerId : who.kind === "agent" && assignment?.(who) !== undefined);
    // Signed factory replies may continue local work without impersonating an
    // owner request. The host separately verifies owner task continuity.
    const factoryWork = (who?: Principal) => !!factoryPeer && permissions.shell === "workspace-write" && !!who &&
      (who.kind === "user" ? who.id === ownerId : who.kind === "agent" && factoryPeer(who));
    const git = (command: string, who?: Principal) => {
      if (!autonomousGit || !(authorizedTask(who) || factoryWork(who))) return;
      const operation = factoryGit(root, command);
      return operation?.remote && !authorizedTask(who) ? undefined : operation;
    };
    const worktreeState = (who?: Principal) => autonomousGit && !!(authorizedTask(who) || factoryWork(who));
    // Bind the local profile to the authorized task. Bash owns the entire
    // command line, including pipelines, redirects and child scripts.
    const awsProfile = (who?: Principal) =>
      localAws && permissions.network === "development" && !!who &&
      (!!authorizedTask(who) || (factoryWork(who) && ownerContinuation?.(who) === true));
    const boundary = localSandbox(permissions.shell === "workspace-write" ? "workspace-write" : "read-only",
      restrictions(root), { owner: ownerId, restrictions, git, worktreeState, awsProfile, closedPorts: () => lmPorts(join(home, ".loxomi")) }, permissions.network);
    const workspaces = new WorkspaceManager("lazy", async () => new LocalWorkspace(
      root, "local", boundary, (path, requester) => {
        const listing = externalListing(root, requester, path);
        return listing && listing.decision !== "deny" ? listing.directory : undefined;
      },
    ));
    // Work that a teammate started (task 858) runs in the same project, with a sandbox of its own rules (`shared`).
    // An answer of the owner covers the one push that it was given for.
    const asked = new Set<string>();
    const sharedCommand = (command: string) => {
      const operation = sharedGit(root, command);
      return operation && !autonomousGit && !operation.refused ? { ...operation, confirm: true } : operation;
    };
    const sharedBox = (network: SandboxNetwork) => localSandbox(boundary!.mode, restrictions(root), {
      owner: ownerId, restrictions, shared: true, worktreeState: () => autonomousGit, closedPorts: () => lmPorts(join(home, ".loxomi")),
      git: command => {
        const operation = sharedCommand(command);
        return operation?.repo && (!operation.confirm || asked.delete(command)) ? { remote: true, repo: operation.repo } : undefined;
      },
    }, network)!;
    const sharedWorkspace = boundary && othersWork && new SharedWorkspace(root, "shared", sharedBox(permissions.network), sharedBox("none"));
    const fallback = forWorkspace(root);
    const delegatedRequest = (principal: Principal, tool: string) =>
      principal.kind === "agent" && isWorkspaceTool(tool) ? assignment?.(principal) : undefined;
    const localAccess: LocalAccess = {
      delegatedRequest,
      owner: ownerId,
      workspaces,
      ...(automatic ? { reviewer: reviewerFactory } : {}),
      ...(sharedWorkspace ? { workspaceFor: (starter: Principal | undefined) => othersWork!(starter) ? Promise.resolve(sharedWorkspace) : undefined } : {}),
      refusal: (tool, input, starter) => {
        const command = (input as { command?: unknown } | null)?.command;
        return tool === "bash" && typeof command === "string" && othersWork?.(starter) ? sharedGit(root, command)?.refused : undefined;
      },
      classify(principal, tool, input, starter) {
        const owner = principal.kind === "user" && principal.id === ownerId;
        if (tool === "approval_history") return owner ? "allow" : "deny";
        if (!isWorkspaceTool(tool)) return fallback(principal, tool, input);
        const localWork = factoryWork(principal);
        const shared = !!othersWork?.(starter);
        // A teammate's own message is as good as the owner's here: the sandbox and the rules below hold their work.
        const authorized = owner || localWork || delegatedRequest(principal, tool) !== undefined ||
          (shared && principal.kind === "user" && principal.id === starter?.id);
        const args = input as { path?: unknown; command?: unknown } | null;
        if (fileTools.has(tool)) {
          const path = typeof args?.path === "string" && workspacePath(root, args.path);
          if (!path && !shared && tool === "ls" && typeof args?.path === "string")
            return externalListing(root, principal, args.path)?.decision ?? "deny";
          const writing = tool === "edit" || tool === "write";
          if (!path || (!shared ? protectedPath : writing ? setupPath : gitPath).test(path)) return "deny";
          if (permissions.files === "read-only" && writing) return "deny";
          const result = decide(root, tool, path);
          if (result === "deny") return "deny";
          // A verified orchestrator turn can inspect the workspace under the
          // existing file rules. It gains no owner request for other actions.
          if ((tool === "read" || tool === "ls") && canInspectWorkspace?.(principal)) return result;
          if (!authorized) return "route-to-owner";
          // Without a sandbox to hold a teammate's work, the owner sees each change first.
          if (writing && shared && !boundary) return confirm;
          if (!active) return "allow";
          if (result === "ask" && !incomplete && !rules.some((r) => r.decision === "ask" && r.matches(tool, path, root))) {
            if (writing && (permissions.files === "workspace-write" || ((localWork || shared) && automatic))) return "allow";
            if (automatic) return "review";
          }
          return result;
        }

        const command = args?.command;
        if (typeof command !== "string" || !command.trim() || command.includes("\0")) return "deny";
        const sharedOperation = shared ? sharedCommand(command) : undefined;
        if (sharedOperation?.refused) return "deny";
        const operation = shared ? sharedOperation : git(command, principal), closed = shared ? gitPath : protectedPath;
        if (shellLimit(root, command, !!operation, closed) === "deny") return "deny";
        const segments = splitCommand(command);
        let ask = incomplete;
        for (const part of [command, ...segments]) {
          const normalized = /['"]/.test(part) ? part : part.replace(/ +/g, " ");
          for (const rule of rules) {
            if (!rule.matches("bash", normalized, root)) continue;
            if (rule.decision === "deny") return "deny";
            if (rule.decision === "ask") ask = true;
          }
          // A validated pipeline filter has no file operands to inspect.
          // Explicit shell rules above still apply.
          if (operation?.filters.has(part)) continue;
          // Unsupported syntax is evaluated inside the sandbox. Only an
          // actual rule on a referenced file forces a human confirmation.
          const read = inspectRead(root, part, (t, path) => {
            const file = decide(root, t, path);
            if (file === "ask") ask = true;
            return file;
          }, closed);
          if (read === "deny") return "deny";
        }
        if (!boundary && (sandbox === "read-only" || readOnlyRole)) return "deny";
        if (ask || approval === "untrusted" || !boundary) return confirm;
        if (shared && !authorized) return "route-to-owner";
        if (sharedOperation?.confirm) asked.add(command);
        if (operation) return operation.confirm ? "ask" : "allow";
        // With network on, publishing, pushing and deploying leave the
        // machine. They always need the owner, unless a rule allows them.
        const localProfile = !shared && awsProfile(principal);
        // A loopback request stays on this machine, so it is not publishing
        // for any authorized turn (the owner, a verified assignment or Factory work).
        if (boundary.network === "development" && segments.some((part) => publishes(part, localProfile, authorized)) &&
          (shared || !segments.every((part) => rules.some((r) => r.decision === "allow" && r.matches("bash", part.replace(/ +/g, " "), root)))))
          return confirm;
        if (!authorized) return "route-to-owner";
        // Use the same settings for the command, without changing the caller
        // seen by the sandbox, tools or capability broker.
        const policyUser: Principal = { kind: "user", id: ownerId };
        if (noAsk) return fallback(policyUser, tool, input);
        // Bash from an authorized turn runs inside the OS sandbox without a
        // per-command prompt or review (the owner's standing choice, #711).
        // Everything that still needs a person was decided above: explicit
        // ask/deny rules, files that need confirmation, no sandbox, untrusted
        // approval, Git operations that confirm (force push) and publishing.
        return "allow";
      },
    };
    return { workspaces, localAccess };
  }

  return { summary, forWorkspace, localSession, workerPermissions };
}
