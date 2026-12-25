#!/usr/bin/env bun
// The secondaxis CLI: durable chat by default, plus run/serve/memory.
// Provider config is resolved by ./config — env first, then ~/.secondaxis/
// config.json, then a first-run interview when neither is complete
// (SECONDAXIS_* preferred, SAH_* accepted):
//   SECONDAXIS_PROVIDER  anthropic | openai-compatible | bedrock
//   SECONDAXIS_MODEL     model id/slug
//   SECONDAXIS_API_KEY   (anthropic, openai-compatible)
//   SECONDAXIS_BASE_URL  (openai-compatible; optional for anthropic)
//   AWS_REGION       (bedrock; credentials from the standard AWS chain)

import {
  AgentLoop,
  answerOf,
  AttachmentStore,
  attachmentTool,
  CapabilityBroker,
  ContractBook,
  contractTools,
  askUserTool,
  compactSession,
  coreTools,
  DEFAULT_SUBJECTS,
  HashEmbedder,
  hasLocalSandbox,
  instructionsBlock,
  Ledger,
  loadInstructions,
  loadSkills,
  LocalWorkspace,
  loopDetectionMiddleware,
  MemoryStore,
  mergePolicy,
  providerJudge,
  readSkillBody,
  scratchpadBlock,
  sessionStatus,
  skillSaveTool,
  skillsBlock,
  skillTool,
  webSearchTool,
  WorkspaceManager,
  type Account,
  type Contract,
  parseEffort,
  isEffortChoice,
  type EffortChoice,
  MAX_IMAGES,
  type ImageAttachment,
  type Effort,
  type IdentityVerifier,
  type LedgerEvent,
  type PolicyMap,
  type Principal,
  type SkillPaths,
  type ToolDef,
} from "@secondaxis/core";
import { HarnessServer, SEND_WINDOW_MS } from "@secondaxis/server";
import { GatewayClient, GatewayServer, IdentityRegistry, mountToolDefs } from "@secondaxis/gateway";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { compactAtFor, makeProvider, type ProviderConfig } from "@secondaxis/providers";
import { multiplayerMemoryWiring, projectOf } from "./memoryWiring";
import { chatBranch } from "./gitBranch";
import { appendProjectContract, contractsFor, dataDir, env, exaApiKey, gatewayRef, mcpServerSpecs, policyFor, removeProjectContract, resolveProviderConfig, runSetup, showConfig, writeConfig } from "./config";
import * as dashboard from "./dashboard";
import { CLI, SHARED_CLI } from "./commandName";
import { agentsCommand, listAgents } from "./agentCommand";
import { printWhole } from "./printWhole";
import type { Usage } from "./dreaming";
import { Roles, localSession, agentSessions } from "./roles";
import { KeepAwake, lastSleep } from "./awake";
import { Room } from "./room";
import { workerAccess, workspaceId } from "./agentStore";
import { Accounts, accountsCommand } from "./accounts";
import { TeamStore, codexClient, teamSettingsApi } from "./teamCredentials";
import { remotesOf } from "../../../apps/factory-ui/lib/team/checkout";
import { mountConfiguredMcp } from "./mcpMounts";
import { ownerOnlyTools } from "./teamChat";
import { HostAccountsSource } from "./hostAccounts";
import { endRefreshes, startRefresher } from "./claudeSignin/store";
import { ClaudeLogins } from "./claudeSignin/login";
import { keepClaudeCodeCurrent, updateClaudeCode } from "./claudeUpdate";
import { runnableAccounts, Subscriptions } from "./subscriptions";
import { factoryRoutes, queueRole, taskQueueApi } from "./taskQueueApi";
import { contributionsApi } from "./contributionsApi";
import { legacyConfig, native, nativeTurns, localPermissions, planUsage, refreshModels, selection } from "./engines";
import { loadCatalog } from "./modelCatalog";
import { chatModel, claudeModelId } from "./models";
import { WebService } from "./webService";
import type { Outside } from "./outside/outside";
import { McpSignIn } from "./outside/signIn";
import { writeStarter } from "./outside/stdio";
import { place } from "./outside/ways";
import { hostStatsReader } from "./hostStats";
import { RemoteConnector } from "./remoteConnector";
import { loadDeveloperPolicy } from "./policyImport";
import { refuseAgent } from "./ownerCommands";
import { unknownChatOption } from "./chatOptions";
import { VERSION, version } from "./version";
import { AGENT_MARK } from "./underAgent";
import * as input from "./input";
import * as ui from "./ui";
import * as attach from "./attach";
import * as commands from "./commands";
import { pickModel } from "./modelPicker";
import * as status from "./status";
import { ToolActivity, agentEventRow } from "./activity";
import { ApprovalQueue, pickApproval, type Decision } from "./approval";
import { canDock } from "./lineEditor";
import { chooseImagePath, insertDrop, prepareInput } from "./imageInput";

/** Parse only what the human submitted in the interactive editor, before
 * slash-command dispatch. An absolute path also starts with a slash. */
function imagePrompt() {
  let initial = "";
  return {
    options: () => ({ initial, insertDrop }),
    async prepare(line: string, answering: boolean) {
      initial = "";
      try {
        if (line === "/image" && process.stdin.isTTY) {
          initial = await chooseImagePath();
          return;
        }
        const input = prepareInput(line, !!process.stdin.isTTY);
        if (input.images.length && answering) throw new Error("Answer the pending question before attaching an image.");
        return input;
      } catch (error) {
        console.log(ui.errorLine(error instanceof Error ? error.message : "Could not import image."));
        return;
      }
    },
  };
}

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

/** Like argValue, but for flags whose argument is optional: `-c` alone is
 *  valid, so a following token that looks like another flag isn't its value. */
/** --effort / SECONDAXIS_EFFORT, validated. Shared by chat, run, and serve. */
function effortSetting(): EffortChoice | undefined {
  const arg = argValue("--effort") ?? env("EFFORT");
  if (!arg) return undefined;
  if (isEffortChoice(arg)) return arg;
  // Older levels are never run at another level silently: say so and treat the
  // flag as unset (agents use their default; other sessions send no level).
  console.error(`--effort ${arg} is not available. Choose high, xhigh, max or ultra; ignoring it.`);
  return undefined;
}

function optionalArgValue(flag: string): string | undefined {
  const v = argValue(flag);
  return v === undefined || v.startsWith("-") ? undefined : v;
}

/**
 * Resolve a session by id or by any unique prefix of one.
 *
 * `/sessions` and every log line print a 10-character prefix, so the id a
 * user has in front of them is never the full 26-character ULID. Accepting
 * only the full id made the displayed id useless for resuming.
 */
function resolveSessionId(ledger: Ledger, needle: string): { id: string } | { error: string } {
  const all = ledger.sessions();
  const exact = all.find((s) => s.id === needle);
  if (exact) return { id: exact.id };
  const hits = all.filter((s) => s.id.toLowerCase().startsWith(needle.toLowerCase()));
  if (hits.length === 1) return { id: hits[0]!.id };
  if (hits.length === 0) return { error: `no session starts with ${needle}` };
  return {
    error: `${needle} matches ${hits.length} sessions — be more specific:\n${hits
      .slice(0, 5)
      .map((s) => `    ${s.id}  ${s.events} events  ${s.createdAt.slice(0, 16).replace("T", " ")}`)
      .join("\n")}`,
  };
}

/**
 * Render one ledger event for the terminal. Returns null for events that
 * belong in the timeline but not on screen (presence, grants, drafts).
 * `spinner` is paused around any output so lines never collide with it.
 */
function renderEvent(evt: LedgerEvent, opts: { echoUser?: boolean; me?: string; hasCard?: boolean } = {}): string | null {
  // Machine turns and Queue notices stay in the audit ledger, never in the terminal.
  if (evt.internal) return null;
  // Agent-to-agent messages and receipts: one compact row per logical message.
  const agentRow = agentEventRow(evt);
  if (agentRow !== undefined) return agentRow;
  switch (evt.kind) {
    case "ext.engine.model": {
      const p = evt.payload as { model: string; state: string };
      return ui.metaLine("↳", p.model + " · " + p.state, p.state === "rejected" ? ui.c.yellow : ui.c.gray);
    }
    case "ext.engine.started": {
      const p = evt.payload as { provider: string; account: string; tags: string[]; reason: string };
      return ui.metaLine("↳", [p.provider, p.account, ...p.tags.filter(t => t !== p.account), p.reason].join(" · "), ui.c.cyan);
    }
    case "ext.engine.unavailable": {
      const p = evt.payload as { account: string; reason: string };
      return ui.metaLine("…", p.account + " · " + p.reason, ui.c.yellow);
    }
    case "session.compacted":
      return ui.metaLine("…", "compacted · " + ((evt.payload as { reason?: string }).reason ?? "context"), ui.c.gray);
    case "message.user": {
      const who = evt.author.kind === "user" ? evt.author.id : "system";
      const mine = evt.author.kind === "user" && who === opts.me;
      // Your own line is already on screen from typing it; someone else's is
      // the only sign they said anything at all.
      if (mine && !opts.echoUser) return null;
      if (opts.me === undefined && !opts.echoUser) return null;
      return dashboard.terminal() ? dashboard.turn(who,"  "+ui.safeText(String(evt.payload)),mine)
        : `${ui.promptPrefix(who, { self: mine })}${String(evt.payload)}`;
    }
    case "message.agent":
      // The indentation and colour carry the ownership; a marker glyph on its
      // own line just reads as an empty bullet.
      return dashboard.terminal() ? dashboard.turn(evt.author.id === "main" ? "Loxomi" : evt.author.id, ui.renderMarkdown(ui.stripControls(String(evt.payload))))
        : `\n${ui.renderMarkdown(String(evt.payload))}`;
    case "message.thinking":
      return ui.metaLine(ui.symbols.thinking, `thought for ${String(evt.payload).length} chars`);
    case "tool.call": {
      const p = evt.payload as { tool: string; input: unknown };
      return ui.toolLine(p.tool, p.input);
    }
    case "tool.result": {
      const p = evt.payload as { output: string; isError?: boolean };
      const out = String(p.output);
      return ui.resultLine(out, ui.toolResultFailed(out, p.isError));
    }
    case "workspace.attached": {
      const p = evt.payload as { kind: string };
      return ui.metaLine(ui.symbols.workspace, `workspace attached (${p.kind})`);
    }
    case "message.system":
      // The harness talking, not the model. Say so out loud — an invisible
      // intervention is exactly how the dropped-tool-call bug stayed hidden.
      return ui.metaLine(ui.symbols.thinking, "agent stalled mid-task, nudged to continue", ui.c.yellow);
    case "ext.queue.delivered": {
      const { count } = evt.payload as { count: number };
      return ui.metaLine(ui.symbols.ok, `added ${count} follow-up${count === 1 ? "" : "s"} to the current turn`, ui.c.green);
    }
    case "turn.completed": {
      const p = evt.payload as { stopReason?: string; error?: string; requestedBy?: { id?: string } };
      if (p.stopReason === "aborted" && opts.echoUser) return ui.metaLine("■", "Turn interrupted", ui.c.yellow);
      if (p.stopReason !== "error") return null;
      return ui.errorLine(`turn failed${p.requestedBy?.id ? ` (${p.requestedBy.id})` : ""}: ${p.error ?? "unknown"}`);
    }
    case "question.asked": {
      const p = evt.payload as { question: string; of?: string; options?: string[] };
      const forMe = opts.me !== undefined && (!p.of || p.of === opts.me);
      const lines: string[] = [""];
      if (p.of) {
        lines.push(
          ui.metaLine(
            ui.symbols.approval,
            forMe ? "the agent is asking you:" : `the agent is asking ${ui.paint(p.of, ui.peerColour(p.of), ui.c.bold)}:`,
            ui.c.yellow,
          ),
        );
        lines.push(ui.wrappedMetaLine(" ", p.question, ui.c.yellow));
      } else {
        lines.push(ui.wrappedMetaLine(ui.symbols.approval, p.question, ui.c.yellow));
      }
      if (forMe && p.options?.length) {
        lines.push(ui.metaLine(ui.symbols.bullet, "↑↓ to choose, enter to send — or type your own", ui.c.gray));
      } else if (!forMe) {
        lines.push(ui.metaLine(ui.symbols.bullet, `waiting for ${p.of} to answer`, ui.c.gray));
      }
      return lines.join("\n");
    }
    case "presence.joined": {
      // A join must be visible to the HUMANS too, not only to the model:
      // in one session the host had no on-screen sign that a guest had arrived.
      const role = (evt.payload as { role?: string })?.role;
      return ui.metaLine(ui.symbols.ok, `${evt.author.id} joined the session${role ? ` (${role})` : ""}`, ui.c.green);
    }
    case "presence.left":
      return ui.metaLine(ui.symbols.bullet, `${evt.author.id} left the session`, ui.c.yellow);
    case "question.answered": {
      const p = evt.payload as { answer: string; askedOf?: string | null };
      const who = evt.author.kind === "user" ? evt.author.id : "system";
      return ui.metaLine(ui.symbols.ok, `${who} answered: ${ui.truncate(p.answer.replace(/\s+/g, " "), 80)}`, ui.c.green);
    }
    case "memory.injected":
      // Retrieval is bookkeeping, not progress. It fires on every single turn
      // and told the user nothing they could act on; it stays on the ledger,
      // just not on screen.
      return null;
    case "memory.retrieval_failed":
      return ui.errorLine("memory retrieval failed (surfaced, never silent)");
    case "approval.requested": {
      const p = evt.payload as { capability: string; owner: { id: string }; intent?: string };
      // When the approval is addressed to the person at this terminal, a bare
      // notice is not enough — say what to type. "go ahead" as a chat message
      // does nothing, and people reasonably try exactly that.
      const forMe = opts.me !== undefined && p.owner?.id === opts.me;
      // The stated intent is what makes the approval a decision instead of a
      // rubber stamp: the owner sees WHY, not just which capability.
      if (forMe && canDock() && process.stdin.isTTY && opts.hasCard) return null;
      const why = p.intent ? ` · "${ui.truncate(ui.safeText(p.intent), 60)}"` : "";
      return ui.metaLine(
        ui.symbols.approval,
        forMe
          ? `approval needed: ${p.capability}${why} — waiting on YOU · ${ui.paint("/approve", ui.c.cyan)} or ${ui.paint("/deny", ui.c.cyan)}`
          : `approval needed: ${p.capability}${why} → ${p.owner?.id ?? "owner"}`,
        ui.c.yellow,
      );
    }
    case "ext.owner.ask": {
      const p = evt.payload as { id?: string; task?: number; kind?: string; action?: string; worker?: string; name?: string; answers?: string[]; again?: string };
      const id = ui.safeText(String(p.id));
      const lines = [`@${ui.safeText(String(p.name ?? p.worker))} asks about task ${Number(p.task)}: ${ui.safeText(String(p.action))}`,
        ...(p.again ? [ui.safeText(p.again)] : []),
        p.kind === "question" ? `Answers: ${(p.answers ?? []).map((a) => ui.safeText(a)).join(", ")}. Choose one on the task`
          : `Approve or deny it on the task, or send only "approve ${id}" or "deny ${id}" in the coordinator's chat`];
      return lines.map((line) => ui.metaLine(ui.symbols.approval, line, ui.c.yellow)).join("\n");
    }
    case "ext.owner.ask.closed": {
      const p = evt.payload as { task?: number; state?: string; answer?: { answer?: string } };
      return ui.metaLine(ui.symbols.ok, `the question on task ${Number(p.task)} is ${p.state === "answered"
        ? `answered: ${ui.truncate(ui.safeText(String(p.answer?.answer)), 80)}` : ui.safeText(String(p.state))}`, ui.c.yellow);
    }
    case "ext.approval.relayed": {
      const p = evt.payload as { tool?: string; intent?: string; owner?: { id?: string } };
      if (opts.me !== undefined && p.owner?.id === opts.me && canDock() && process.stdin.isTTY && opts.hasCard) return null;
      return ui.metaLine(
        ui.symbols.approval,
        `worker approval needed: ${ui.safeText(String(p.tool ?? "action"))} · "${ui.truncate(ui.safeText(String(p.intent ?? "")), 60)}" · ${ui.paint("/approve", ui.c.cyan)} or ${ui.paint("/deny", ui.c.cyan)}`,
        ui.c.yellow,
      );
    }
    case "ext.approval.relay.resolved": {
      const p = evt.payload as { resolution?: string; stale?: boolean; relay?: { worker?: unknown; name?: unknown } };
      const worker = ui.safeText(String(p.relay?.name ?? p.relay?.worker ?? "worker"));
      return ui.metaLine(ui.symbols.ok, p.stale
        ? `worker approval for @${worker} is no longer waiting`
        : `worker approval ${ui.safeText(String(p.resolution))} for @${worker}`, ui.c.yellow);
    }
    case "approval.resolved": {
      const p = evt.payload as { resolution: string };
      return ui.metaLine(ui.symbols.ok, `approval ${p.resolution}`, ui.c.yellow);
    }
    case "contract.presented": {
      const p = evt.payload as { contract: string; tool: string; mode: string };
      return ui.metaLine(ui.symbols.bullet, `contract '${p.contract}' presented for ${p.tool}${p.mode === "sign" ? " — awaiting acknowledgment" : ""}`, ui.c.cyan);
    }
    case "contract.signed": {
      const p = evt.payload as { contract: string; ack: string };
      return ui.metaLine(ui.symbols.ok, `contract '${p.contract}' signed: "${ui.truncate(p.ack, 70)}"`, ui.c.cyan);
    }
    case "contract.violation": {
      const p = evt.payload as { contract: string; reason: string };
      return ui.metaLine(ui.symbols.error, `contract '${p.contract}' violation: ${ui.truncate(p.reason, 70)}`, ui.c.yellow);
    }
    case "branch.started": {
      const p = evt.payload as { by: string; task: string; streamId: string };
      return ui.metaLine(ui.symbols.branch, `${p.by} started stream ${p.streamId}: ${p.task}`, ui.c.magenta);
    }
    case "branch.merged": {
      const p = evt.payload as { by: string; streamId: string; summary: string; mergeOk: boolean };
      return ui.metaLine(
        ui.symbols.branch,
        `${p.by}'s stream ${p.streamId} merged ${p.mergeOk ? "cleanly" : ui.paint("WITH CONFLICTS", ui.c.red)} — ${ui.truncate(p.summary.replace(/\s+/g, " "), 100)}`,
        ui.c.magenta,
      );
    }
    default:
      return null;
  }
}

// Personal memory persists at <dataDir>/memory.db across every run and serve —
// "say it once, it's there next session" is this one file.
function openUserMemory(): MemoryStore {
  return new MemoryStore(join(dataDir(), "memory.db"), {
    embedder: new HashEmbedder(),
    subjects: DEFAULT_SUBJECTS,
  });
}

/**
 * Skill directories, and everything derived from them. Kept in one place
 * because chat, run, and serve must agree on where skills live — the agent is
 * told these exact paths in its system prompt.
 */
function skillPaths(workspaceDir: string): SkillPaths {
  return {
    global: join(dataDir(), "skills"),
    project: join(workspaceDir, ".secondaxis", "skills"),
  };
}

async function loadSkillSet(workspaceDir: string) {
  const paths = skillPaths(workspaceDir);
  // Create the global dir so it is discoverable — an empty ~/.secondaxis/skills
  // tells a new user where skills go; a missing one tells them nothing.
  mkdirSync(paths.global, { recursive: true });
  const committed = [paths.project, join(workspaceDir, ".sah", "skills")];
  const [skills, project] = await Promise.all([loadSkills([paths.global, ...committed]), loadSkills(committed)]);
  return {
    skills,
    block: skillsBlock(skills, paths),
    projectBlock: skillsBlock(project),
    tools: [skillTool(skills, project), skillSaveTool(paths)],
  };
}

/** Web search is offered only when a key is configured — a tool that always
 *  errors is worse for the model than no tool at all. */
function optionalTools(): ToolDef[] {
  const key = exaApiKey();
  return key ? [webSearchTool({ apiKey: key })] : [];
}

/** `secondaxis gateway` — run the integration gateway: the long-lived plane
 *  that owns MCP connections, manifests, and the call audit. */
async function cmdGateway(): Promise<void> {
  const port = Number(argValue("--port") ?? 7455);
  const token = argValue("--token") ?? env("GATEWAY_TOKEN");
  const gateway = new GatewayServer({
    port,
    ...(token ? { token } : {}),
    auditPath: join(dataDir(), "gateway-audit.jsonl"),
  });
  const { url } = gateway.start();
  console.log(
    ui.banner("gateway", "integration plane", [
      { label: "url", value: ui.paint(url, ui.c.brightCyan) },
      { label: "audit", value: join(dataDir(), "gateway-audit.jsonl").replace(homedir(), "~") },
    ]),
  );
  console.log(`  ${ui.paint("token", ui.c.gray)}  ${ui.paint(gateway.token, ui.c.yellow)}`);
  console.log("");
  console.log(ui.metaLine(ui.symbols.bullet, `point sessions at it via .secondaxis/mcp.json: { "gateway": { "url": "${url}", "token": "…" } }`));
  console.log(ui.metaLine(ui.symbols.ok, "listening — Ctrl-C to stop", ui.c.green));
  await new Promise(() => {});
}

// --------------------------------------------------------------- org server

const orgDirFor = (org: string): string => {
  const dir = join(dataDir(), "orgs", org);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** The personal contract book file, as raw contracts — what push-profile
 *  syncs to the org. Project contracts stay with projects. */
function personalContracts(): Contract[] {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir(), "contracts.json"), "utf8")) as { contracts?: Contract[] };
    return parsed?.contracts ?? [];
  } catch {
    return [];
  }
}

/** A member's profile contracts, namespaced so alice's "human-voice" and
 *  kabir's "human-voice" coexist in one session book, each attributed. */
function profileContractsOf(registry: IdentityRegistry, userId: string): Contract[] {
  const profile = registry.profileOf(userId);
  const raw = profile?.contracts;
  if (!Array.isArray(raw)) return [];
  return (raw as Contract[])
    .filter((c) => c && typeof c.id === "string" && typeof c.terms === "string")
    .map((c) => ({ ...c, id: `${userId}/${c.id}`, owner: userId }));
}

/**
 * `secondaxis org serve <org>` — the org server: identity + sessions in one
 * standing process. The gateway plane (identity registry, mounts, audit)
 * listens on --gateway-port; hosted sessions listen on --port. Members
 * authenticate with per-user tokens; nobody's laptop hosts anything.
 */
async function cmdOrgServe(): Promise<void> {
  const org = process.argv[4] && !process.argv[4].startsWith("-") ? process.argv[4] : argValue("--org");
  if (!org) {
    console.error(`usage: ${CLI} org serve <org> [--port 7433] [--gateway-port 7455] [--hostname h] [--workspace dir]`);
    process.exit(1);
  }
  const orgDir = orgDirFor(org);
  const hostname = argValue("--hostname") ?? "127.0.0.1";
  const port = Number(argValue("--port") ?? 7433);
  const gatewayPort = Number(argValue("--gateway-port") ?? 7455);
  const operator = argValue("--user") ?? process.env.USER ?? "operator";
  // --workspace pins every session to one shared repo dir (repo mode);
  // default is a server-side workspace per session.
  const sharedWorkspace = argValue("--workspace");
  const workspaceDir = sharedWorkspace ?? orgDir;

  // Declared ahead of the gateway so a policy push can reach into live
  // sessions: books gain the new org contracts, patterns swap in place.
  const books = new Map<string, ContractBook>();
  let orgPatterns: PolicyMap = {};
  const namespaceOrgContracts = (raw: unknown): Contract[] => {
    if (!Array.isArray(raw)) return [];
    return (raw as Contract[])
      .filter((c) => c && typeof c.id === "string" && typeof c.terms === "string")
      .map((c) => ({ ...c, id: `org/${c.id}`, owner: `org:${org}` }));
  };

  // The admin token is part of the org's standing state: a restart must not
  // invalidate every enrolled admin recipe. Flag/env wins; else reuse the
  // persisted one; else mint and persist.
  const tokenFile = join(orgDir, "gateway-token");
  let gatewayToken = argValue("--gateway-token") ?? env("GATEWAY_TOKEN");
  if (!gatewayToken && existsSync(tokenFile)) gatewayToken = readFileSync(tokenFile, "utf8").trim();
  const gateway = new GatewayServer({
    port: gatewayPort,
    hostname,
    org,
    ...(gatewayToken ? { token: gatewayToken } : {}),
    identityPersistPath: join(orgDir, "identity.json"),
    orgPolicyPath: join(orgDir, "org-policy.json"),
    mountsPersistPath: join(orgDir, "mounts.json"),
    auditPath: join(orgDir, "gateway-audit.jsonl"),
    onPolicyChange: (policy) => {
      orgPatterns = (policy.patterns as PolicyMap | undefined) ?? {};
      const bound = namespaceOrgContracts(policy.contracts);
      for (const book of books.values()) book.add(bound); // append-only: live sessions inherit
    },
  });
  const gw = gateway.start();
  orgPatterns = (gateway.policyOf().patterns as PolicyMap | undefined) ?? {};
  if (!gatewayToken) Bun.write(tokenFile, gateway.token, { mode: 0o600 });

  const providerConfig = await resolveProviderConfig({ interactive: true });
  const memory = new MemoryStore(join(orgDir, "memory.db"), {
    embedder: new HashEmbedder(),
    subjects: DEFAULT_SUBJECTS,
  });
  const instructions = loadInstructions(workspaceDir);
  const skillSet = await loadSkillSet(workspaceDir);
  const projectRules = instructionsBlock(instructions);
  const systemBlocks = [skillSet.block].filter((b) => b.length > 0);
  // Durable broker: grants, pending approvals, and capability ownership all
  // survive a restart — an approval kabir hasn't answered yet is still
  // waiting for him when the server comes back.
  const broker = new CapabilityBroker({ persistPath: join(orgDir, "broker.db") });
  const ledger = new Ledger(join(orgDir, "sessions.db"));

  // Base contracts for every hosted session: the org book (namespaced,
  // owned by the org) above this workspace's project book — the merge
  // ladder's top rung. Members' personal contracts join per roster below.
  const baseContracts = () => [...namespaceOrgContracts(gateway.policyOf().contracts), ...contractsFor(workspaceDir)];
  const bookOpts = {
    judge: providerJudge(makeProvider(providerConfig)),
    skillBody: async (name: string) => {
      const sk = skillSet.skills.find((s) => s.name === name);
      return sk ? readSkillBody(sk as Parameters<typeof readSkillBody>[0]) : null;
    },
  };

  const tools = [...coreTools({ subjects: DEFAULT_SUBJECTS }), ...skillSet.tools, ...optionalTools()];
  // The gateway is in-process, but members' mounts are reached through the
  // same client the wire uses — one code path whether the plane is local or
  // remote.
  const gwClient = new GatewayClient(gw.url, gateway.token);
  const orgEffort = effortSetting();
  let serverRef: HarnessServer | null = null;
  const server = buildServer({
    userName: operator,
    workspaceDir,
    providerConfig,
    memory,
    ledger,
    broker,
    projectRules,
    systemBlocks,
    tools,
    port,
    hostname,
    identity: gateway.identity,
    memoryOrg: org,
    // Workspace policy files first, org patterns above them: on the same
    // (tool, pattern) pair the org's decision wins.
    policy: () => mergePolicy(policyFor(workspaceDir), orgPatterns),
    ...(orgEffort !== undefined ? { effort: orgEffort } : {}),
    makeSessionContracts: (sessionId) => {
      let book = books.get(sessionId);
      if (!book) books.set(sessionId, (book = new ContractBook(baseContracts(), bookOpts)));
      return book;
    },
    onMemberAdded: (sessionId, principal, role) => {
      if (principal.kind !== "user") return;
      const merged = profileContractsOf(gateway.identity, principal.id);
      if (merged.length > 0) books.get(sessionId)?.add(merged);
      // Their integrations come along too: every mount under their principal
      // joins this session's tool surface, capability owned by THEM — so
      // anyone else's use routes an approval to the person whose it is. Org
      // mounts ride in once, with the session's creator: owned by the org,
      // no capability owner, every enrolled member's to use under org policy.
      const loadMounts = (ownerKey: string, capabilityOwner: Principal | null) =>
        void (async () => {
          for (const m of gateway.mountsOwnedBy(ownerKey)) {
            try {
              if (capabilityOwner) broker.registerCapability(`mcp:${m.name}`, capabilityOwner);
              const defs = await mountToolDefs(gwClient, m.name, ownerKey);
              serverRef?.loopFor(sessionId)?.addTools(defs);
            } catch (e) {
              console.error(
                ui.metaLine(ui.symbols.error, `mount '${m.name}' unavailable for session: ${e instanceof Error ? e.message : e}`, ui.c.yellow),
              );
            }
          }
        })();
      loadMounts(principal.id, principal);
      if (role === "owner") loadMounts(`org:${org}`, null);
    },
    ...(sharedWorkspace
      ? {}
      : {
          sessionWorkspaceDir: (sessionId) => {
            const dir = join(orgDir, "workspaces", sessionId);
            mkdirSync(dir, { recursive: true });
            return dir;
          },
        }),
  });
  serverRef = server;
  const srv = server.start();
  const resumed = server.resumeSessions();

  console.log(
    ui.banner("org", org, [
      { label: "sessions", value: ui.paint(srv.url, ui.c.brightCyan) },
      { label: "gateway", value: ui.paint(gw.url, ui.c.brightCyan) },
      { label: "model", value: makeProvider(providerConfig).id.replace(/^[^:]+:/, "") },
      { label: "workspaces", value: (sharedWorkspace ?? join(orgDir, "workspaces")).replace(homedir(), "~") },
      { label: "identity", value: join(orgDir, "identity.json").replace(homedir(), "~") },
    ]),
  );
  console.log(`  ${ui.paint("admin token", ui.c.gray)}  ${ui.paint(gateway.token, ui.c.yellow)}`);
  console.log("");
  const recipe = (label: string, cmd: string) =>
    `  ${ui.paint(label.padEnd(14), ui.c.gray)}${ui.paint(cmd, ui.c.cyan)}`;
  console.log(recipe("enroll", `${CLI} org add-user kabir --url ${gw.url} --gateway-token <admin token>`));
  console.log(recipe("attach", `${SHARED_CLI} attach ${srv.url} --identity-token <their sau_ token>`));
  console.log(recipe("push profile", `${SHARED_CLI} org push-profile --url ${gw.url} --identity-token <sau_ token>`));
  if (resumed > 0) console.log(ui.metaLine(ui.symbols.ok, `${resumed} session${resumed === 1 ? "" : "s"} resumed with membership intact`, ui.c.green));
  console.log(`\n${ui.metaLine(ui.symbols.ok, "org server listening — Ctrl-C to stop", ui.c.green)}`);
  await new Promise(() => {});
}

/** Enroll a user: against a running org server over HTTP, or directly into
 *  the persisted registry when the server is down. */
async function cmdOrgAddUser(): Promise<void> {
  const id = process.argv[4];
  if (!id || id.startsWith("-")) {
    console.error(`usage: ${CLI} org add-user <id> [--name n] [--admin] [--org o | --url gw --gateway-token t]`);
    process.exit(1);
  }
  const name = argValue("--name");
  const role = process.argv.includes("--admin") ? ("admin" as const) : ("member" as const);
  const url = argValue("--url") ?? env("GATEWAY_URL");
  if (url) {
    const token = argValue("--gateway-token") ?? env("GATEWAY_TOKEN");
    if (!token) {
      console.error(ui.errorLine("--gateway-token (or SECONDAXIS_GATEWAY_TOKEN) required with --url"));
      process.exit(1);
    }
    const res = await fetch(`${url.replace(/\/$/, "")}/identity/users`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ id, ...(name ? { name } : {}), role }),
    });
    const body = (await res.json()) as { user?: { id: string; role: string }; token?: string; error?: string };
    if (!res.ok || !body.token) {
      console.error(ui.errorLine(body.error ?? `enroll failed (${res.status})`));
      process.exit(1);
    }
    console.log(ui.metaLine(ui.symbols.ok, `enrolled ${body.user?.id} (${body.user?.role})`, ui.c.green));
    console.log(`  ${ui.paint("identity token (shown once)", ui.c.gray)}  ${ui.paint(body.token, ui.c.yellow)}`);
    return;
  }
  const org = argValue("--org");
  if (!org) {
    console.error(ui.errorLine("--org required (or --url to enroll against a running org server)"));
    process.exit(1);
  }
  const registry = new IdentityRegistry({ org, persistPath: join(orgDirFor(org), "identity.json") });
  const minted = registry.addUser(id, { ...(name ? { name } : {}), role });
  console.log(ui.metaLine(ui.symbols.ok, `enrolled ${minted.user.id} (${minted.user.role}) in org '${org}'`, ui.c.green));
  console.log(`  ${ui.paint("identity token (shown once)", ui.c.gray)}  ${ui.paint(minted.token, ui.c.yellow)}`);
  console.log(ui.metaLine(ui.symbols.bullet, "a running org server picks this up on restart; use --url to enroll live"));
}

async function cmdOrgUsers(): Promise<void> {
  const url = argValue("--url") ?? env("GATEWAY_URL");
  let users: Array<{ id: string; name?: string; role: string; revoked: boolean }>;
  let orgName: string;
  if (url) {
    const token = argValue("--gateway-token") ?? env("GATEWAY_TOKEN");
    const res = await fetch(`${url.replace(/\/$/, "")}/identity/users`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await res.json()) as { org: string; users: typeof users; error?: string };
    if (!res.ok) {
      console.error(ui.errorLine(body.error ?? `list failed (${res.status})`));
      process.exit(1);
    }
    ({ org: orgName, users } = body);
  } else {
    const org = argValue("--org");
    if (!org) {
      console.error(ui.errorLine("--org required (or --url for a running org server)"));
      process.exit(1);
    }
    orgName = org;
    users = new IdentityRegistry({ org, persistPath: join(orgDirFor(org), "identity.json") }).listUsers();
  }
  console.log(ui.paint(`org ${orgName}`, ui.c.brightCyan));
  for (const u of users) {
    const flags = [u.role === "admin" ? "admin" : "", u.revoked ? "revoked" : ""].filter(Boolean).join(", ");
    console.log(`  ${u.id.padEnd(20)} ${u.name ?? ""} ${flags ? ui.paint(`(${flags})`, ui.c.gray) : ""}`);
  }
}

/** Push the personal layer (contracts, for now) to the org: the hosted
 *  sessions you join apply your book without ever reading your laptop. */
async function cmdOrgPushProfile(): Promise<void> {
  const url = argValue("--url") ?? env("GATEWAY_URL");
  const identityToken = argValue("--identity-token") ?? env("IDENTITY_TOKEN");
  if (!url || !identityToken) {
    console.error(`usage: ${CLI} org push-profile --url <gateway-url> --identity-token <sau_...>`);
    process.exit(1);
  }
  const base = url.replace(/\/$/, "");
  const meRes = await fetch(`${base}/identity/me`, { headers: { authorization: `Bearer ${identityToken}` } });
  const me = (await meRes.json()) as { principal?: { id: string }; error?: string };
  if (!meRes.ok || !me.principal) {
    console.error(ui.errorLine(me.error ?? `identity token rejected (${meRes.status})`));
    process.exit(1);
  }
  const contracts = personalContracts();
  const res = await fetch(`${base}/identity/users/${me.principal.id}/profile`, {
    method: "PUT",
    headers: { authorization: `Bearer ${identityToken}`, "content-type": "application/json" },
    body: JSON.stringify({ contracts, pushedAt: new Date().toISOString() }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    console.error(ui.errorLine(body?.error ?? `profile push failed (${res.status})`));
    process.exit(1);
  }
  console.log(
    ui.metaLine(
      ui.symbols.ok,
      `profile pushed for ${me.principal.id}: ${contracts.length} personal contract${contracts.length === 1 ? "" : "s"}`,
      ui.c.green,
    ),
  );
}

/** Push this machine's MCP config to the org as YOUR mounts: they live warm
 *  at the gateway under your principal, and every hosted session you join
 *  offers their tools — with approvals routing to you. */
async function cmdOrgPushMounts(): Promise<void> {
  const url = argValue("--url") ?? env("GATEWAY_URL");
  const identityToken = argValue("--identity-token") ?? env("IDENTITY_TOKEN");
  if (!url || !identityToken) {
    console.error(`usage: ${CLI} org push-mounts --url <gateway-url> --identity-token <sau_...>`);
    process.exit(1);
  }
  const base = url.replace(/\/$/, "");
  const meRes = await fetch(`${base}/identity/me`, { headers: { authorization: `Bearer ${identityToken}` } });
  const me = (await meRes.json()) as { principal?: { id: string }; error?: string };
  if (!meRes.ok || !me.principal) {
    console.error(ui.errorLine(me.error ?? `identity token rejected (${meRes.status})`));
    process.exit(1);
  }
  const specs = mcpServerSpecs(process.cwd());
  const names = Object.keys(specs);
  if (names.length === 0) {
    console.log(ui.metaLine(ui.symbols.bullet, "no MCP servers configured on this machine — nothing to push"));
    return;
  }
  for (const name of names) {
    const res = await fetch(`${base}/identity/users/${me.principal.id}/mounts`, {
      method: "POST",
      headers: { authorization: `Bearer ${identityToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name, spec: specs[name] }),
    });
    const body = (await res.json()) as { name?: string; status?: string; error?: string };
    if (!res.ok) {
      console.error(ui.errorLine(`${name}: ${body.error ?? res.status}`));
      continue;
    }
    console.log(ui.metaLine(ui.symbols.ok, `${body.name} (${body.status})`, ui.c.green));
  }
  console.log(ui.metaLine(ui.symbols.bullet, `sessions you join now carry these tools; other members' use asks you first`));
}

const adminGateway = (): { base: string; token: string } => {
  const url = argValue("--url") ?? env("GATEWAY_URL");
  const token = argValue("--gateway-token") ?? env("GATEWAY_TOKEN");
  if (!url || !token) {
    console.error(ui.errorLine("--url and --gateway-token (or SECONDAXIS_GATEWAY_URL/_TOKEN) required"));
    process.exit(1);
  }
  return { base: url.replace(/\/$/, ""), token };
};

/** Mount an integration at ORG level: owned by the org, warm at the gateway,
 *  offered in every hosted session, usable by every enrolled member. */
async function cmdOrgMount(): Promise<void> {
  const name = process.argv[4];
  if (!name || name.startsWith("-")) {
    console.error(`usage: ${CLI} org mount <name> --url <gateway-url> --gateway-token <t>   (spec comes from this machine's MCP config)`);
    process.exit(1);
  }
  const { base, token } = adminGateway();
  const spec = mcpServerSpecs(process.cwd())[name];
  if (!spec) {
    console.error(ui.errorLine(`no MCP server named '${name}' in this machine's config`));
    process.exit(1);
  }
  const orgRes = await fetch(`${base}/identity/users`, { headers: { authorization: `Bearer ${token}` } });
  const orgBody = (await orgRes.json()) as { org?: string; error?: string };
  if (!orgRes.ok || !orgBody.org) {
    console.error(ui.errorLine(orgBody.error ?? `gateway rejected admin token (${orgRes.status})`));
    process.exit(1);
  }
  const res = await fetch(`${base}/mounts`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ name: `org/${name}`, spec, owner: `org:${orgBody.org}` }),
  });
  const body = (await res.json()) as { name?: string; status?: string; error?: string };
  if (!res.ok) {
    console.error(ui.errorLine(body.error ?? `mount failed (${res.status})`));
    process.exit(1);
  }
  console.log(ui.metaLine(ui.symbols.ok, `${body.name} mounted for org ${orgBody.org} (${body.status})`, ui.c.green));
}

/** Bind org policy: contracts every hosted session carries, and pattern
 *  rules enforced at the tool boundary. Live sessions inherit immediately. */
async function cmdOrgPolicyPush(): Promise<void> {
  const { base, token } = adminGateway();
  const file = argValue("--file") ?? join(process.cwd(), ".secondaxis", "org-policy.json");
  let policy: unknown;
  try {
    policy = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    console.error(ui.errorLine(`cannot read policy file ${file}: ${e instanceof Error ? e.message : e}`));
    process.exit(1);
  }
  const res = await fetch(`${base}/policy`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(policy),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    console.error(ui.errorLine(body?.error ?? `policy push failed (${res.status})`));
    process.exit(1);
  }
  const p = policy as { contracts?: unknown[]; patterns?: Record<string, unknown> };
  console.log(
    ui.metaLine(
      ui.symbols.ok,
      `org policy bound: ${p.contracts?.length ?? 0} contract(s), ${Object.keys(p.patterns ?? {}).length} pattern rule set(s) — live sessions inherit now`,
      ui.c.green,
    ),
  );
}

async function cmdOrg(): Promise<void> {
  const sub = process.argv[3];
  if (sub === "serve") return cmdOrgServe();
  if (sub === "add-user") return cmdOrgAddUser();
  if (sub === "users") return cmdOrgUsers();
  if (sub === "push-profile") return cmdOrgPushProfile();
  if (sub === "push-mounts") return cmdOrgPushMounts();
  if (sub === "mount") return cmdOrgMount();
  if (sub === "policy" && process.argv[4] === "push") return cmdOrgPolicyPush();
  console.error(`usage: ${CLI} org <serve|add-user|users|push-profile|push-mounts|mount|policy push>`);
  process.exit(1);
}

/**
 * The contract book for this process: user + project contracts, judge backed
 * by the configured provider, skill bodies resolvable for JIT skill
 * injection. One book serves every session — its signature cache is
 * session-keyed internally.
 */
function buildContracts(
  workspaceDir: string,
  providerConfig: ProviderConfig | null,
  skillSet: { skills: Array<{ name: string }> },
): ContractBook {
  // Always a book, even when empty: contract_bind needs somewhere to put the
  // FIRST contract, and an empty book gates nothing.
  const contracts = contractsFor(workspaceDir);
  return new ContractBook(contracts, {
    ...(providerConfig ? { judge: providerJudge(makeProvider(providerConfig)) } : {}),
    skillBody: async (name) => {
      const sk = skillSet.skills.find((s) => s.name === name);
      return sk ? readSkillBody(sk as Parameters<typeof readSkillBody>[0]) : null;
    },
  });
}

/** A per-session scratch directory, outside every workspace and worktree. */
function scratchDir(sessionId: string): string {
  const dir = join(dataDir(), "scratch", sessionId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function memoryWiring(memory: MemoryStore, userName: string) {
  return {
    store: memory,
    viewer: { principal: { kind: "user" as const, id: userName }, org: "local", namespaces: [] },
    namespace: { org: "local", user: userName },
  };
}

/** This machine's LAN address, so a bound-to-everything URL is shareable.
 *  `http://0.0.0.0:7433` is what Bun reports and what nobody can connect to. */
function lanAddress(): string | null {
  for (const iface of Object.values(networkInterfaces())) {
    for (const net of iface ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return null;
}

/** Run git in a directory; combined output, never throws. */
function git(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  const out = `${p.stdout.toString()}${p.stderr.toString()}`.trim();
  return { ok: p.exitCode === 0, out };
}

/**
 * Build the multiplayer server. Shared by `secondaxis serve` and the `/serve`
 * promotion inside chat so the two can never drift — same tools, same
 * per-user memory lanes, same worktree-backed parallel streams.
 */
interface ServerWiring {
  nativeTools?: boolean;
  roles?: Roles;
  userName: string;
  workspaceDir: string;
  providerConfig: ProviderConfig | null;
  memory: MemoryStore;
  ledger: Ledger;
  broker: CapabilityBroker;
  contracts?: ContractBook | undefined;
  /** Rendered project rules for API providers (AgentLoop projectRules). */
  projectRules?: string;
  systemBlocks: string[];
  /** Instead of systemBlocks, on work that a teammate started. */
  othersBlocks?: string[];
  tools: ToolDef[];
  port: number;
  hostname: string;
  /** Org-server mode: verify joiners against the identity plane. */
  identity?: IdentityVerifier;
  /** Member sign-ins that outlive a host restart (TeamStore.grants). */
  grants?: ReturnType<TeamStore["grants"]>;
  /** Org-server mode: pull a new member's profile into their sessions. */
  onMemberAdded?: (sessionId: string, principal: Principal, role: string) => void;
  /** Org-server mode: a per-session contract book (roster members' personal
   *  contracts merge into it as they join). Absent → the shared book. */
  makeSessionContracts?: (sessionId: string) => ContractBook | undefined;
  /** Org-server mode: a server-side workspace of the session's own — hosted
   *  sessions must not share the operator's cwd. */
  sessionWorkspaceDir?: (sessionId: string) => string;
  /** Memory org lane; "local" for solo/LAN serve, the org name when hosted. */
  memoryOrg?: string;
  /** Org-server mode: live pattern policy (allow/ask/deny), enforced at the
   *  tool boundary of every hosted session. A getter so a policy push takes
   *  effect without restarting loops. */
  policy?: () => PolicyMap;
  /** Only local hosting may use the operator's personal tool preferences. */
  developerPolicy?: ReturnType<typeof loadDeveloperPolicy>;
  /** Nobody is there to approve or answer. Requests are refused at once instead of waiting. */
  unattended?: boolean;
  /** Default thinking effort for every hosted turn (--effort / env). */
  effort?: Effort | "ultra";
  /** Factory team settings and capacity for the loaded Factory. */
  team?: TeamStore;
  /** Tools only an owner-initiated turn gets (teamChat.ownerOnlyTools). */
  ownerOnlyTools?: (name: string) => boolean;
  /** Agents outside LM (outside/): the host's /mcp addresses. */
  outside?: Outside;
  /** The host-supervised Factory UI: the owner's /web route and the Factory agents' factory_web tool. */
  web?: WebService;
}

function buildServer(w: ServerWiring): HarnessServer {
  const { userName, workspaceDir, providerConfig, memory, ledger, broker, systemBlocks, tools } = w;
  // #1607: one private store per host; dirs are created on first use. Dropped sends go after the send window.
  const attachments = new AttachmentStore(join(dataDir(), "attachments"), { dropGraceMs: SEND_WINDOW_MS });
  const fileTool = attachmentTool(attachments);
  const server: HarnessServer = new HarnessServer({
    attachments,
    owner: { kind: "user", id: userName, name: userName },
    port: w.port,
    hostname: w.hostname,
    ledger,
    broker,
    ...(w.identity ? { identity: w.identity } : {}),
    ...(w.grants ? { grants: w.grants } : {}),
    ...(w.team ? { factories: ((team) => {
      const host = w.roles?.taskHost(), brings = w.roles?.bringHost(), role = host && queueRole(host, team);
      return factoryRoutes(teamSettingsApi(team), role && taskQueueApi(host, role), role && brings && contributionsApi(brings, role));
    })(w.team) } : {}),
    ...(w.team ? { factoryId: w.team.factory } : {}),
    ...(w.onMemberAdded ? { onMemberAdded: w.onMemberAdded } : {}),
    ...(providerConfig ? {} : { ownerTurnsOnly: true }),
    ...(w.roles ? { agents: w.roles } : {}),
    ...(w.team ? w.team.hooks() : {}),
    ...(w.web ? { web: (req: Request) => w.web!.route(req) } : {}),
    ...(w.web ? { factory: async (req: Request) => (await import("./machines/remoteClients")).factoryRoute(workspaceId(workspaceDir))(req) } : {}),
    ...(w.outside ? { outside: (req, path, who) => w.outside!.routes.route(req, path, who) } : {}),
    hostStats: hostStatsReader(),
    onStopping: () => void endRefreshes(),
    makeLoop: (sessionId, l, b, awaitApproval, roster, loopOpts) => {
      const root = loopOpts?.workspaceDir ?? w.sessionWorkspaceDir?.(sessionId) ?? workspaceDir;
      const role = w.roles?.forSession(sessionId, root);
      const effortDefault = role ? role.effort ?? w.roles!.effortDefault() : undefined;
      // Hosted sessions get their own book so a joiner's personal contracts
      // bind THIS session; the contract tools must then bind the same book,
      // not the shared one baked into `tools`.
      const book = w.makeSessionContracts?.(sessionId) ?? w.contracts;
      const perSessionTools =
        w.makeSessionContracts && book
          ? contractTools(book, { persist: (c) => appendProjectContract(workspaceDir, c), unpersist: (id) => void removeProjectContract(workspaceDir, id) })
          : null;
      const shadowed = new Set(["ask_user", ...(perSessionTools?.map((t) => t.spec.name) ?? [])]);
      return new AgentLoop({
        ledger: l,
        provider: providerConfig ? makeProvider(providerConfig)
          : native(userName, root, role?.name, role?.accepts, role ? () => role.model ?? "auto" : "auto", role ? w.team?.capacity() : undefined,
            // A plain chat is the owner's alone, like the owner's chat with the Orchestrator.
            (session) => !role || w.roles!.ownersChat(session)),
        ...(role ? { roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, ...(role.board ? { board: role.board } : {}), ...(role.team ? { team: role.team } : {}),
          ...(role.approvals ? { approvals: role.approvals } : {}), allowNative: role.allowNative, ...(role.checked ? { nativeChecked: role.checked } : {}) } : {}),
        // A teammate's turn, and agent work delegated from it, never gets the owner's own integrations.
        ...(w.ownerOnlyTools ? { ownerOnlyTools: w.ownerOnlyTools } : {}),
        // It gets the teammate's own MCP servers instead.
        ...(role && w.team ? { initiatorTools: (who, signal) => w.team!.mcps.tools(who, signal, broker) } : {}),
        // Its CLI starts apart from the owner's own setup, also on the owner's word about it (task 551).
        ...(role ? { othersWork: role.othersWork } : {}),
        ...(w.nativeTools && role?.coding && !role.readOnly ? {
          nativeTools: nativeTurns(role, userName),
          ...(role.watches ? { nativeNoEdits: true } : {}),
        } : {}),
        tools: [
          ...(role?.tools ?? []),
          // Factory agent sessions only; the normal policy path authorizes each call.
          ...(role?.factoryTools && w.web ? [w.web.tool(sessionId)] : []),
          // The solo chat's ask_user rides in on `tools` with its roster
          // frozen to the host alone. Two tools then share one name and
          // resolution takes the first: every ask in a served session hit the
          // solo one, which is why the agent kept insisting nobody but the
          // host was present even as guests joined and answered. The served
          // loop gets exactly one ask_user: the server-routed one.
          ...tools.filter((t) => !shadowed.has(t.spec.name)),
          ...(perSessionTools ?? []),
          // Every served loop, so the tool list never changes per turn or when agent files land (#1607).
          fileTool,
          // Routed through the server so the question reaches whoever it is
          // addressed to, on whatever client they are using.
          ...(w.unattended ? [] : [askUserTool({
            ask: (r, signal) => server.askQuestion(sessionId, r, signal, loopOpts?.streamId),
            roster,
            chatOnly: !!role?.factoryTools,
            ...(role?.factoryTools ? { outside: (question: string, author: Principal) => w.roles!.askOutside(sessionId, author, question) } : {}),
          })]),
          ...(loopOpts?.extraTools ?? []),
        ],
        broker: b,
        hostDir: root,
        ...(providerConfig && !role
          ? w.developerPolicy?.localSession(root, () => makeProvider(providerConfig)) ?? {
              workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(root)),
            }
          : localPermissions(userName, root, w.developerPolicy ?? loadDeveloperPolicy(root, userName), l, sessionId, providerConfig ? () => makeProvider(providerConfig) : undefined, role)),
        sessionId,
        agent: { kind: "agent", id: role?.name ?? "main" },
        ...(w.projectRules ? { projectRules: w.projectRules } : {}),
        ...((after: string[]) => ({ systemBlocks: [...systemBlocks, ...after], ...(w.othersBlocks ? { othersBlocks: [...w.othersBlocks, ...after] } : {}) }))(
          [scratchpadBlock(hasLocalSandbox ? undefined : scratchDir(sessionId)), ...(loopOpts?.extraSystem ?? [])]),
        middleware: [loopDetectionMiddleware()],
        memory: { ...multiplayerMemoryWiring(memory, userName, w.memoryOrg ?? "local", w.roles && projectOf(workspaceDir)), roster },
        ...(w.unattended ? {} : { onApprovalNeeded: awaitApproval }),
        // Loop-level policy, not the middleware: here "ask" parks a real
        // confirmation on the approval flow instead of blocking with a
        // message — /approve on any client wakes the call.
        ...(w.policy ? { policy: w.policy } : {}),
        ...(book ? { contracts: book } : {}),
        ...(w.effort !== undefined ? { effort: w.effort } : {}),
        ...(effortDefault ? { effortDefault } : {}),
        // Only a Factory role's session runs the agent effort rules (#727).
        ...(role ? { factoryAgent: true } : {}),
      });
    },
    // Parallel streams get a real git worktree when the workspace is a repo:
    // Kabir's stream edits files in isolation, then merges back as one commit.
    createStreamWorkspace: async (sessionId, streamId) => {
      if (!git(workspaceDir, "rev-parse", "--is-inside-work-tree").ok) return null;
      const dir = join(dataDir(), "worktrees", `${sessionId.slice(0, 8)}-${streamId}`);
      mkdirSync(join(dataDir(), "worktrees"), { recursive: true });
      const r = git(workspaceDir, "worktree", "add", "-b", `sa/${streamId}`, dir);
      if (!r.ok) throw new Error(`worktree add failed: ${r.out}`);
      return { dir };
    },
    mergeStreamWorkspace: async (sessionId, streamId) => {
      const dir = join(dataDir(), "worktrees", `${sessionId.slice(0, 8)}-${streamId}`);
      if (!existsSync(dir)) return { ok: true, output: "shared workspace, nothing to merge" };
      const branchName = `sa/${streamId}`;
      git(dir, "add", "-A");
      git(dir, "commit", "-m", `parallel stream ${streamId}`); // no-op when nothing changed
      const merge = git(workspaceDir, "merge", "--no-ff", branchName, "-m", `merge parallel stream ${streamId}`);
      if (merge.ok) {
        // Clean up only on success — a conflicted merge stays in the main
        // workspace for a human to resolve, worktree intact for reference.
        git(workspaceDir, "worktree", "remove", "--force", dir);
        git(workspaceDir, "branch", "-D", branchName);
      }
      return { ok: merge.ok, output: merge.out || "merged" };
    },
    // #139: the branch each chat's agent works on, for the conversation header, read from HEAD on each
    // request so a checkout shows. #178: the latest directory the agent worked in that is still a git
    // checkout (a worktree it made with bash, removed ones skipped), else a stream's own worktree, else
    // the session's workspace.
    workspaceBranch: (sessionId, dir, worked = []) => chatBranch(worked, dir ?? w.sessionWorkspaceDir?.(sessionId) ?? workspaceDir),
  });
  // Fan every appended event out to connected sockets. `subscribe` is additive,
  // so a chat session that is already rendering to the terminal keeps doing so.
  ledger.subscribe((evt) => server.broadcast(evt));
  return server;
}

async function cmdServe(): Promise<void> {
  // A host that an agent restarted is the owner's again. Each shell that it gives an agent is marked anew.
  delete process.env[AGENT_MARK];
  const agents = process.argv.includes("--agents");
  const benchmark = process.argv.includes("--benchmark");
  // Coding agents are Claude Code and Codex with their own tools. LM only coordinates.
  // --native-tools was the opt-in for this and is still accepted.
  const nativeTools = agents;
  const limitArg = process.argv.indexOf("--parallel-workers");
  const parallelWorkers = limitArg < 0 ? undefined : Number(process.argv[limitArg + 1]);
  if (parallelWorkers !== undefined && (!Number.isSafeInteger(parallelWorkers) || parallelWorkers < 1)) throw new Error("Invalid parallel worker count");
  if (benchmark && (!agents || !hasLocalSandbox)) throw new Error("--benchmark requires --agents and the local OS sandbox.");
  const defaults = process.argv.filter(arg => arg === "--default-access").length;
  if (defaults && (!agents || defaults > 1))
    throw new Error("Use --default-access once with --agents");
  const defaultAccess = defaults ? workerAccess(argValue("--default-access")) : "review";
  const port = Number(argValue("--port") ?? 7433);
  const hostname = argValue("--hostname") ?? "127.0.0.1";
  const userName = argValue("--user") ?? process.env.USER ?? "owner";
  const workspaceDir = argValue("--workspace") ?? process.cwd();
  const providerConfig = await legacyConfig(true);
  // Each start asks Claude Code and Codex which models they offer (cached per binary), so a CLI update brings its
  // new models to the picker. A benchmark host stays on the cached or static list.
  if (!providerConfig && !benchmark) void refreshModels();
  const memory = benchmark ? new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS }) : openUserMemory();
  const instructions = loadInstructions(workspaceDir);
  const skillSet = benchmark ? { skills: [], tools: [], block: "", projectBlock: "" } : await loadSkillSet(workspaceDir);
  const projectRules = instructionsBlock(instructions);
  const systemBlocks = [skillSet.block].filter((b) => b.length > 0);
  const broker = new CapabilityBroker(providerConfig || benchmark ? {} : { persistPath: join(dataDir(), "broker.db") });
  const mcpTools = benchmark ? [] : await mountConfiguredMcp(workspaceDir, broker, { kind: "user", id: userName, name: userName });
  const contracts = buildContracts(workspaceDir, providerConfig, skillSet);
  const developerPolicy = benchmark ? loadDeveloperPolicy(workspaceDir, userName, homedir(), false, undefined, { offline: true }) : loadDeveloperPolicy(workspaceDir, userName);
  const tools = [
    ...coreTools({ subjects: DEFAULT_SUBJECTS }),
    ...skillSet.tools,
    ...(benchmark ? [] : optionalTools()),
    ...mcpTools,
    ...contractTools(contracts, { persist: (c) => appendProjectContract(workspaceDir, c), unpersist: (id) => void removeProjectContract(workspaceDir, id) }),
  ];
  const ledgerRoot = benchmark ? join(dataDir(), "benchmarks", workspaceId(workspaceDir)) : dataDir();
  if (benchmark) mkdirSync(ledgerRoot, { recursive: true, mode: 0o700 });
  const ledger = new Ledger(join(ledgerRoot, "sessions.db"));
  const effort = effortSetting();
  // Codex accounts the owner connected in Settings, from the Factory's team store once it is open below.
  let connected = (): Account[] => [];
  const roles = agents ? new Roles(ledger, workspaceDir, undefined, undefined, {
    defaultAccess, policy: developerPolicy, nativeTools, unattended: benchmark,
    // Every host of this user notes its starts in one file, so two of them don't fill the same free room.
    ...(parallelWorkers !== undefined ? { parallelWorkers } : { room: new Room({ shared: join(new Accounts().root, "room.db") }) }),
    // One choice for every project on this Mac. Each host holds off sleep for its own agents.
    ...(!benchmark && process.platform === "darwin" ? { awake: new KeepAwake(join(new Accounts().root, "keep-awake.json")), lastSleep } : {}),
    // Preserve the original benchmark intake for comparable replays.
    ownerIntake: benchmark ? "tasks" : "chat",
    // A new Factory works out by itself which standing agents the project needs.
    setup: !benchmark,
    // Its setup task waits for an account this host can run, and a team made before any account takes their models.
    ...(benchmark ? {} : { accounts: () => { const store = new Accounts(); return runnableAccounts(store, selection(process.argv.slice(2), store).route, true, connected()); },
      usage: (model: string): Promise<Usage[]> => planUsage({ kind: "user", id: userName }, model, team?.capacity()) }),
  }) : undefined;
  if (roles && (hostname !== "127.0.0.1" || providerConfig)) throw new Error("Use --agents with local subscription mode.");
  // A loaded Factory gets team settings. Enrolled members authenticate with
  // their own host-issued identity via POST /auth, never the owner token.
  const scope = roles?.teamScope();
  const accounts = new Accounts();
  const team = scope ? new TeamStore(scope.dir, scope.factory, { kind: "user", id: userName, name: userName }, {
    codex: codexClient(accounts.codexBinary),
    configuredModels: () => (["claude", "codex"] as const).flatMap((provider) =>
      [accounts.model(provider), ...accounts.alternatives(provider)].filter((id): id is string => !!id && id !== "default")
        .map((id) => ({ provider, id: provider === "claude" ? claudeModelId(id) : id }))),
    jobs: (agent, author, text) => roles!.memberJob(agent, author, text),
    agents: () => roles!.factoryAgents(),
    remotes: () => remotesOf(workspaceDir),
    // The owner's existing accounts with supported usage, and the owner's Delete (task 343). No usage reader
    // for Claude Code's own sign-in (#2189): that row is not live and nothing is spawned for it.
    host: new HostAccountsSource(accounts, new Subscriptions(accounts), codexClient(accounts.codexBinary, (codex) => [codex]),
      { route: selection(process.argv.slice(2), accounts).route }),
    // Task 38: the one "Sign in with Claude" in Settings. Each login is LM's own, kept and refreshed on this Mac;
    // agents here and on SSH machines get only its access tokens.
    claudeSignins: { store: accounts.signins.store!, logins: new ClaudeLogins(accounts.signins.store!) },
    // Task 453: a teammate's own Claude, kept in the team directory and used only for the turns they start. Offered on
    // the owner's Mac, which is where the notice a teammate confirms says the login is kept.
    ...(process.platform === "darwin" ? { memberClaude: {} } : {}),
  }) : undefined;
  if (team) connected = () => team.subscriptionAccounts(team.owner);
  // A teammate's chat message runs a turn on capacity "team", and on their own account or one shared with them.
  if (team) roles!.allowMembers((author) => team.isMember(author), () => team.settings().capacity === "team",
    (author) => team.enginesFor(author).length > 0, () => team.joinedMembers());
  // Claude sign-ins (task 38): refresh each login before half its access token's life is gone. Every
  // host on this Mac runs this; they share one lock per login, so only one of them refreshes it.
  startRefresher(accounts.signins.store!);
  if (team?.memberClaude) startRefresher(team.memberClaude);
  // The host supervises the Factory UI. It is left running when the host stops.
  const web = roles && !benchmark ? new WebService({ root: workspaceDir }) : undefined;
  // Agents outside LM give it work over MCP (docs/mcp-server.md).
  const outside = benchmark ? undefined : roles?.openOutside({ place: () => place(new Accounts().root, workspaceId(workspaceDir), workspaceDir, url) });
  // Those that run elsewhere sign in to it through the hosted page (docs/REMOTE-HOSTING.md).
  if (outside) outside.routes.signIn = new McpSignIn({ connections: outside.connections, workspace: workspaceId(workspaceDir), project: basename(workspaceDir) }).route;
  const server = buildServer({
    ...(roles ? { roles } : {}),
    ...(outside ? { outside } : {}),
    nativeTools,
    ...(web ? { web } : {}),
    ...(team ? { team, identity: team.verifier(), grants: team.grants() } : {}),
    ownerOnlyTools: ownerOnlyTools(mcpTools.personal),
    userName, workspaceDir, providerConfig, memory, ledger, broker, contracts,
    projectRules, systemBlocks, othersBlocks: [skillSet.projectBlock].filter((b) => b.length > 0), tools, port, hostname,
    policy: () => policyFor(workspaceDir),
    developerPolicy,
    ...(benchmark ? { unattended: true } : {}),
    ...(effort !== undefined ? { effort } : {}),
  });
  // Removal ends the member's bearers, live sockets and queued jobs, so a
  // re-added member needs a fresh sign-in and nothing old runs for them.
  team?.onMemberRemoved((member) => {
    server.revokePrincipal(member);
    outside?.connections.removePerson(member.id);
    roles?.dropMemberJobs(member);
    roles?.memberLeft(member);
  });
  // Each teammate gets a chat of their own with the Orchestrator.
  team?.onMemberJoined((member) => roles?.memberJoined(member));
  if (team) roles?.knowPeople(() => team.people((who) => server.isHere(who)), () => team.everyone());
  const started = server.start();
  const { url } = started;
  if (roles) {
    roles.bind(server, started.port, process.argv.includes("--watch-agents"), () => void endRefreshes().then(() => process.exit(0)));
    if (outside) try { writeStarter(new Accounts().root); } catch (e) { console.error("The starter for " + CLI + " mcp was not written: " + (e as Error).message); }
    const reconciled = web?.reconcile();
    if (reconciled && reconciled.state !== "none") console.log("Factory UI · " + reconciled.state + " · " + reconciled.detail);
    // #1770: the owner's remote connector runs with LM when connector.json enables it.
    // A second workspace can run a private test host without attaching to the owner's bridge.
    const remote = benchmark || process.argv.includes("--local-only") ? undefined : new RemoteConnector();
    remote?.start();
    if (remote) process.once("exit", () => remote.kill());
    // Agents run Claude Code with its own updater off, so the host keeps it current (task 173).
    // A new Claude Code may offer new models: read its list again, so the picker shows them without a restart (task 168).
    keepClaudeCodeCurrent({ benchmark, lockDir: join(dataDir(), "runtime"), update: async (o) => {
      const result = await updateClaudeCode(o);
      if (result.state === "updated") void refreshModels();
      return result;
    } });
    // A login that is being refreshed is stored before the process ends (endRefreshes has its own limit).
    const shutdown = () => {
      void endRefreshes();
      void (remote?.stop() ?? Promise.resolve()).then(() => server.shutdown()).then(() => endRefreshes()).then(() => process.exit(0));
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    console.log("Loxomi agents · " + [...roles.sessions.keys()].join(", "));
    if (nativeTools && benchmark) console.log("Personal coding · native Codex or Claude Code tools · workspace-write · network off · no prompts");
    else if (nativeTools) console.log("Personal coding · Claude Code Auto / Codex profile · CLI permissions");
    else if (developerPolicy) console.log("Approvals · " + developerPolicy.summary);
    console.log(`Use ${CLI} send <role> <message> or ${CLI} attach <role>.`);
    await new Promise<never>(() => {});
  }
  console.log(
    ui.banner("serve", "multiplayer", [
      { label: "url", value: ui.paint(url, ui.c.brightCyan) },
      { label: "owner", value: userName },
      { label: "approvals", value: developerPolicy.summary },
      { label: "model", value: (providerConfig ? makeProvider(providerConfig) : native(userName, workspaceDir)).id.replace(/^[^:]+:/, "") },
      { label: "workspace", value: workspaceDir.replace(homedir(), "~") },
    ]),
  );
  console.log(`  ${ui.paint("owner token", ui.c.gray)}  ${ui.paint(server.ownerToken, ui.c.yellow)}`);
  console.log("");
  const recipe = (label: string, cmd: string) =>
    `  ${ui.paint(label.padEnd(14), ui.c.gray)}${ui.paint(cmd, ui.c.cyan)}`;
  console.log(recipe("new session", `curl -sX POST ${url}/session -H "Authorization: Bearer $TOKEN" -d '{}'`));
  console.log(recipe("invite", `curl -sX POST ${url}/session/<id>/invite -H "Authorization: Bearer $TOKEN" -d '{}'`));
  console.log(recipe("join", `curl -sX POST ${url}/join/<join-token> -d '{"name":"kabir"}'`));
  console.log(recipe("message", `curl -sX POST ${url}/session/<id>/message -H "Authorization: Bearer $TOKEN" -d '{"text":"hi"}'`));
  console.log(recipe("live events", `${url.replace("http", "ws")}/session/<id>/events?token=$TOKEN`));
  console.log(`\n${ui.metaLine(ui.symbols.ok, "listening — Ctrl-C to stop", ui.c.green)}`);
  // Runs until killed.
  await new Promise(() => {});
}

/**
 * `secondaxis monitor` — what every session is doing right now, derived from
 * the ledger. The answer to "the harness is just stuck and idk what is going
 * on": each session's headline names its state (thinking, running a tool,
 * stuck on one, waiting on a person) and how long it has been there.
 *
 *   secondaxis monitor                  snapshot of recent sessions
 *   secondaxis monitor --watch          live, refreshed every 2s
 *   secondaxis monitor --json           machine-readable (feed it to Claude)
 *   secondaxis monitor <session>        one session, with its recent events
 *   --db <path>                         another ledger (e.g. an org server's)
 *   --stuck-after <secs>                stuck-tool threshold (default 120)
 */
async function cmdMonitor(): Promise<void> {
  const dbPath = argValue("--db") ?? join(dataDir(), "sessions.db");
  if (!existsSync(dbPath)) {
    console.error(ui.errorLine(`no ledger at ${dbPath}`));
    process.exit(1);
  }
  const ledger = new Ledger(dbPath);
  const stuckToolMs = Number(argValue("--stuck-after") ?? 120) * 1000;
  const wantJson = process.argv.includes("--json");
  const watch = process.argv.includes("--watch");
  const target = process.argv[3] && !process.argv[3].startsWith("-") ? process.argv[3] : undefined;
  const limit = Number(argValue("--limit") ?? 15);

  const stateColor = (s: string): string =>
    s === "stuck-tool"
      ? ui.c.red
      : s.startsWith("waiting")
        ? ui.c.yellow
        : s === "running-tool" || s === "thinking"
          ? ui.c.cyan
          : ui.c.gray;

  const fmtAge = (ms: number): string => {
    const s = Math.round(ms / 1000);
    if (s < 90) return `${s}s`;
    const m = Math.round(s / 60);
    return m < 90 ? `${m}m` : `${Math.round(m / 60)}h`;
  };

  const reports = () => {
    const sessions = target
      ? [(() => {
          const hit = resolveSessionId(ledger, target);
          if ("error" in hit) {
            console.error(ui.errorLine(hit.error));
            process.exit(1);
          }
          return { id: hit.id };
        })()]
      : ledger.sessions().slice(0, limit);
    return sessions.map((s) => sessionStatus(s.id, ledger.events(s.id), { stuckToolMs }));
  };

  const renderTable = (rows: ReturnType<typeof reports>) => {
    console.log(ui.paint(`ledger ${dbPath.replace(homedir(), "~")} · ${new Date().toLocaleTimeString()}`, ui.c.gray));
    console.log("");
    for (const r of rows) {
      const streams = r.streams.length > 1 ? ` · ${r.streams.length} streams` : "";
      console.log(
        `  ${r.sessionId.slice(0, 10)}  ${ui.paint(r.state.padEnd(16), stateColor(r.state))}` +
          `${fmtAge(r.sinceMs).padStart(5)}  ${ui.truncate(r.detail, ui.termWidth() - 60)}` +
          ui.paint(` · ${r.totals.turns} turns · ${r.totals.events} events${streams}`, ui.c.gray),
      );
    }
    const alarming = rows.filter((r) => r.state === "stuck-tool" || r.state.startsWith("waiting"));
    if (alarming.length > 0) {
      console.log("");
      for (const r of alarming) {
        console.log(ui.metaLine(ui.symbols.error, `${r.sessionId.slice(0, 10)} needs attention: ${r.detail}`, ui.c.yellow));
      }
    }
  };

  const renderDetail = (r: ReturnType<typeof reports>[number]) => {
    console.log(ui.banner("monitor", r.sessionId.slice(0, 10), [
      { label: "state", value: ui.paint(`${r.state} · ${fmtAge(r.sinceMs)}`, stateColor(r.state)) },
      { label: "detail", value: r.detail },
      {
        label: "totals",
        value: `${r.totals.turns} turns · ${r.totals.events} events · ${r.totals.inputTokens} in / ${r.totals.outputTokens} out tokens`,
      },
    ]));
    for (const st of r.streams) {
      if (r.streams.length > 1 || st.streamId !== "main") {
        console.log(ui.metaLine(ui.symbols.bullet, `[${st.streamId}] ${st.state} · ${st.detail}`, stateColor(st.state)));
      }
    }
    console.log("");
    const events = ledger.events(r.sessionId).filter((e) => !e.internal).slice(-20);
    for (const e of events) {
      const p = e.payload as Record<string, unknown>;
      const body =
        e.kind === "tool.call"
          ? `${p.tool}${p.intent ? ` · "${ui.truncate(String(p.intent), 40)}"` : ""}`
          : e.kind === "tool.result"
            ? ui.truncate(String(p.output ?? "").replace(/\s+/g, " "), 60)
            : e.kind.startsWith("message")
              ? ui.truncate(String(e.payload ?? "").replace(/\s+/g, " "), 60)
              : e.kind === "turn.completed"
                ? `${p.stopReason} · ${(p.usage as { outputTokens?: number })?.outputTokens ?? 0} out tokens`
                : ui.truncate(JSON.stringify(p ?? {}), 60);
      console.log(
        `  ${ui.paint(e.ts.slice(11, 19), ui.c.gray)} ${ui.paint(e.kind.padEnd(19), ui.c.cyan)} ${ui.paint(e.author.id.padEnd(10), ui.c.gray)} ${body}`,
      );
    }
  };

  const tick = () => {
    const rows = reports();
    if (wantJson) {
      console.log(JSON.stringify(target ? rows[0] : { ledger: dbPath, sessions: rows }, null, 2));
      return;
    }
    if (watch) console.clear();
    if (target) renderDetail(rows[0]!);
    else renderTable(rows);
  };

  tick();
  if (watch) {
    setInterval(tick, 2000);
    await new Promise(() => {});
  }
}

function cmdMemory(): void {
  const sub = process.argv[3];
  const userName = argValue("--user") ?? process.env.USER ?? "user";
  const memory = openUserMemory();
  const viewer = { principal: { kind: "user" as const, id: userName }, org: "local", namespaces: [] };
  if (sub === "search" && process.argv[4]) {
    const query = process.argv.slice(4).join(" ");
    const { results, facets } = memory.search(query, viewer, { k: 10 });
    console.log(ui.banner("memory", `search "${query}"`, [{ label: "user", value: userName }]));
    if (results.length === 0) console.log(ui.metaLine(ui.symbols.memory, "no matches"));
    for (const { memory: m, score } of results) {
      if (!("content" in m)) continue;
      console.log(
        `  ${ui.paint(score.toFixed(2), ui.c.gray)}  ${ui.paint(`[${m.memoryType} · ${m.subject}]`, ui.c.cyan)} ${m.content}`,
      );
    }
    const facetLine = Object.entries(facets)
      .sort((a, b) => b[1] - a[1])
      .map(([s, n]) => `${s} ${n}`)
      .join(" · ");
    if (facetLine) console.log(`\n${ui.statusLine([`by subject: ${facetLine}`])}`);
  } else if (sub === "list") {
    const pins = memory.pinned(viewer);
    console.log(ui.banner("memory", `${pins.length} always-on`, [{ label: "user", value: userName }]));
    if (pins.length === 0) console.log(ui.metaLine(ui.symbols.memory, "nothing stored yet"));
    for (const m of pins) {
      if ("content" in m) console.log(`  ${ui.paint(`[${m.memoryType}]`, ui.c.cyan)} ${m.content}`);
    }
  } else {
    console.error(`usage: ${CLI} memory list | ${CLI} memory search <query>`);
    process.exit(1);
  }
}

// Interactive chat with durable sessions. `sah chat` starts a new session,
// `loxomi -c` resumes the most recent one, `sah chat --session <id>` a
// specific one. Every turn appends to <dataDir>/sessions.db — the same ledger
// sah serve uses — so a conversation is never lost to a closed terminal.
async function cmdChat(): Promise<void> {
  const workspaceDir = argValue("--workspace") ?? process.cwd();
  const userName = argValue("--user") ?? process.env.USER ?? "user";
  // Mutable: /effort changes it mid-session (and a /new loop inherits it).
  let effort = effortSetting();

  const providerConfig = await legacyConfig(true);
  const provider = providerConfig ? makeProvider(providerConfig) : native(userName, workspaceDir);
  // No spinner in chat: the prompt is always on screen and carries its own
  // "working Ns · esc to stop" status, so a spinner would fight it for the
  // same line — which is what made the terminal look frozen before.
  const approvals = new ApprovalQueue(userName);
  // Consecutive tool calls fold into one live line and one printed row.
  const toolRows = new ToolActivity();
  let measuredContext: number | undefined;
  let currentModel = "";
  let currentAccount = "";
  const ledger = new Ledger(join(dataDir(), "sessions.db"), {
    onAppend: (evt) => {
      approvals.observe(evt);
      if (evt.kind.startsWith("approval.") || evt.kind.startsWith("ext.approval.relay")) input.refreshPrompt();
      if (evt.kind === "ext.engine.preference" && !evt.streamId) {
        currentModel = ui.safeText(chatModel((evt.payload as { choice: string }).choice));
        measuredContext = undefined;
        currentAccount = "";
        input.refreshPrompt();
        return;
      }
      if (evt.kind === "ext.engine.started") {
        currentAccount = ui.safeText((evt.payload as { account: string }).account);
        if (canDock() && process.stdin.isTTY) { input.refreshPrompt(); return; }
      }
      if (evt.kind === "ext.engine.model") {
        const m = evt.payload as { model: string; state: string };
        if (m.state === "selected") {
          currentModel = ui.safeText(m.model);
          if (canDock() && process.stdin.isTTY) { input.refreshPrompt(); return; }
        }
      }
      if (evt.kind === "ext.engine.usage") {
        const p = evt.payload as { context: number; window: number };
        measuredContext = p.window ? Math.round(p.context / p.window * 100) : 0;
      }
      // Questions arrive as events, so this terminal reacts to them the same
      // way whether the agent runs here or on a server someone else is
      // driving. A question addressed elsewhere is shown but not claimed.
      if (evt.kind === "question.asked") {
        const p = evt.payload as { id: string; question: string; of?: string; options?: string[] };
        pendingAsk.id = p.id;
        if (p.of) pendingAsk.of = p.of;
        else delete pendingAsk.of;
        pendingAsk.question = p.question;
        pendingAsk.options = p.options ?? [];
        setTimeout(() => input.refreshPrompt(), 0);
      }
      if (evt.kind === "question.answered" || evt.kind === "question.cancelled") {
        const p = evt.payload as { id: string };
        if (pendingAsk.id === p.id) {
          delete pendingAsk.id;
          delete pendingAsk.of;
          pendingAsk.options = [];
          setTimeout(() => input.refreshPrompt(), 0);
        }
      }
      const lines = toolRows.handle(evt, renderEvent(evt, { me: userName, hasCard: !!approvals.current(sessionId) && !evt.streamId }));
      if (evt.kind === "tool.call" || evt.kind === "tool.result") input.refreshPrompt();
      if (!lines.length) return;
      // Pause the spinner so its \r rewrite never collides with output, and
      // draw above any live prompt so a guest's turn doesn't strand it.
      input.printAbove(() => console.log(lines.join("\n")));
    },
  });

  let sessionId: string;
  const wantResume = process.argv.includes("-c") || process.argv.includes("--continue");
  // `-c <id>` reads naturally and is what people try first, so accept the id
  // on either flag rather than only on --session.
  const explicit = argValue("--session") ?? optionalArgValue("-c") ?? optionalArgValue("--continue");
  if (explicit) {
    const found = resolveSessionId(ledger, explicit);
    if ("error" in found) {
      console.error(ui.errorLine(found.error));
      process.exit(1);
    }
    const agentName = agentSessions(dataDir()).get(found.id);
    if (agentName) throw new Error(`Use ${CLI} attach ${agentName} in that agent's workspace.`);
    sessionId = found.id;
  } else if (wantResume) {
    const agents = agentSessions(dataDir());
    const latest = ledger.sessions().find((s) => s.events > 0 && !agents.has(s.id));
    if (!latest) {
      console.error(ui.errorLine(`no session to resume yet — run \`${CLI}\` to start one`));
      process.exit(1);
    }
    sessionId = latest.id;
  } else {
    sessionId = ledger.createSession();
  }

  const memory = openUserMemory();
  const instructions = loadInstructions(workspaceDir);
  const skillSet = await loadSkillSet(workspaceDir);
  const skills = skillSet.skills;
  const projectRules = instructionsBlock(instructions);
  const systemBlocks = [skillSet.block, scratchpadBlock(hasLocalSandbox ? undefined : scratchDir(sessionId))].filter(
    (b) => b.length > 0,
  );
  const compactAt = providerConfig ? compactAtFor(providerConfig.model, Number(env("COMPACT_AT")) || undefined) : 200_000;
  // Skills with `command: true` join the slash menu for this session.
  commands.registerSkillCommands(skills);
  // Hoisted so /serve can hand the same tools and broker to the server it starts.
  const broker = new CapabilityBroker(providerConfig ? {} : { persistPath: join(dataDir(), "broker.db") });
  const mcpTools = await mountConfiguredMcp(workspaceDir, broker, { kind: "user", id: userName, name: userName });
  const contractBook = buildContracts(workspaceDir, providerConfig, skillSet);
  const developerPolicy = loadDeveloperPolicy(workspaceDir, userName);
  const baseTools = [
    ...coreTools({ subjects: DEFAULT_SUBJECTS }),
    ...skillSet.tools,
    ...optionalTools(),
    ...mcpTools,
    ...contractTools(contractBook, { persist: (c) => appendProjectContract(workspaceDir, c), unpersist: (id) => void removeProjectContract(workspaceDir, id) }),
    askUserTool({ ask: (r, signal) => askUser(r, signal), roster: () => [me] }),
  ];
  // A factory, because a loop is bound to one session: starting a fresh
  // conversation means building a new one. `/new` used to just reassign the
  // session id and tell you to restart, which meant the agent kept using the
  // old context — the switch never actually happened.
  // Policy "ask" parks the in-flight call on a confirmation; /approve or
  // /deny at this terminal wakes it. The waiter map is the solo counterpart
  // of the server's approvalWaiters.
  const chatApprovalWaiters = new Map<string, (d: { resolution: "approved" | "denied"; resolvedBy: Principal }) => void>();
  const makeChatLoop = (sid: string) =>
    new AgentLoop({
      ledger,
      provider,
      ...(providerConfig
        ? developerPolicy.localSession(workspaceDir, () => makeProvider(providerConfig))
        : localPermissions(userName, workspaceDir, developerPolicy, ledger, sid)),
      tools: baseTools,
      broker,
      sessionId: sid,
      agent: { kind: "agent", id: "main" },
      // The scratchpad is per-session, so it is rebuilt with the loop.
      projectRules,
      systemBlocks: [skillSet.block, scratchpadBlock(hasLocalSandbox ? undefined : scratchDir(sid))].filter(
        (b) => b.length > 0,
      ),
      middleware: [loopDetectionMiddleware()],
      memory: memoryWiring(memory, userName),
      policy: () => policyFor(workspaceDir),
      onApprovalNeeded: (approvalId, signal) => new Promise((res) => {
        if (signal?.aborted) return;
        const cleanup = () => chatApprovalWaiters.delete(approvalId);
        signal?.addEventListener("abort", cleanup, { once: true });
        chatApprovalWaiters.set(approvalId, (decision) => {
          signal?.removeEventListener("abort", cleanup);
          res(decision);
        });
      }),
      // Caching discounts a repeated prefix; compaction stops the prefix from
      // growing without bound. Both are needed.
      compactAtTokens: compactAt,
      ...("stream" in provider ? { compact: (s2: string) => compactSession({ ledger, sessionId: s2, provider }) } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(contractBook ? { contracts: contractBook } : {}),
    });
  let loop = makeChatLoop(sessionId);

  // Once /serve promotes this session, turns must go through the server's
  // per-stream queue instead of straight to the loop — otherwise the host's
  // terminal and a guest can run two turns on one ledger at the same time.
  const me = { kind: "user" as const, id: userName, name: userName };
  let server: HarnessServer | null = null;
  let serverUrl = "";

  const history = ledger.branch(sessionId);
  if (!providerConfig && history.length) {
    const choice = loop.sessionModel(me);
    if (choice !== "auto") currentModel = choice;
  }
  const pinned = memory.pinned({ principal: { kind: "user", id: userName }, org: "local", namespaces: [] });
  const rows: ui.BannerRow[] = [
    { label: "model", value: currentModel || provider.id.replace(/^[^:]+:/, "") },
    { label: "approvals", value: developerPolicy.summary },
    {
      label: "session",
      value:
        history.length > 0
          ? `${sessionId.slice(0, 10)} ${ui.paint(`· resumed, ${history.length} events`, ui.c.gray)}`
          : `${sessionId.slice(0, 10)} ${ui.paint("· new", ui.c.gray)}`,
    },
    { label: "workspace", value: workspaceDir.replace(homedir(), "~") },
  ];
  if (pinned.length > 0 || skills.length > 0 || instructions.length > 0 || mcpTools.length > 0) {
    const bits: string[] = [];
    if (pinned.length > 0) bits.push(`${pinned.length} memory`);
    if (instructions.length > 0) bits.push(`${instructions.length} rules ${instructions.length === 1 ? "file" : "files"}`);
    if (skills.length > 0) bits.push(`${skills.length} skills`);
    if (mcpTools.length > 0) bits.push(`${mcpTools.length} mcp tools`);
    rows.push({ label: "loaded", value: ui.paint(bits.join(" · "), ui.c.gray) });
  }
  console.log(ui.banner("chat", effort ? `effort ${effort}` : "", rows));

  const lastAgent = [...history].reverse().find((e) => e.kind === "message.agent");
  if (lastAgent) {
    console.log(
      ui.metaLine("…", `last reply: ${ui.truncate(String(lastAgent.payload).replace(/\s+/g, " "), ui.termWidth() - 20)}`),
    );
    console.log(ui.divider());
  }
  if (!canDock()) console.log(ui.metaLine(ui.symbols.bullet, "/help for commands · Ctrl-D to leave (the session is saved)"));

  // The editor draws the prompt itself (it has to redraw the line as you
  // type), so `prompt()` is now just the blank line between turns.
  const prompt = () => { if (!process.stdin.isTTY) process.stdout.write("\n"); };

  // The input stays live while the agent works: turns run in the background
  // and new text can steer a running turn. Without
  // this the terminal has no prompt for the length of a turn, which reads as
  // a hang and gives you nowhere to say "actually, stop".
  let turnRunning = false;
  let turnStartedAt = 0;
  let lastPromptTokens = 0;
  const queued: Array<{ principal: Principal; text: string; images: ImageAttachment[] }> = [];
  // When the agent asks something, the next line you type is the answer
  // rather than a new instruction — otherwise the turn would sit blocked
  // while your reply queued behind it.
  // A holder rather than a bare `let`: the resolver is assigned inside a
  // promise executor, and control-flow narrowing across that boundary infers
  // the variable can only be null.
  // The question this terminal can answer right now, learned from the ledger
  // rather than from the call that raised it — so chat and attach behave the
  // same way and a question addressed elsewhere is visible but not yours.
  const pendingAsk: { id?: string; of?: string; question: string; options: string[] } = {
    question: "",
    options: [],
  };
  // Solo mode has no server to park questions on, so the waiters live here.
  const soloQuestions = new Map<string, (a: { answer: string; from: { kind: "user"; id: string; name?: string } }) => void>();

  const statusSuffix = () => {
    if (approvals.current(sessionId)) return ui.paint("  Waiting for approval", ui.c.yellow);
    if (pendingAsk.id) {
      return pendingAsk.of && pendingAsk.of !== userName
        ? ui.paint(`  waiting for ${pendingAsk.of} to answer`, ui.c.yellow)
        : ui.paint("  answering the agent · esc to cancel", ui.c.yellow);
    }
    const bits: string[] = [];
    const working = status.statusLine({
      busy: turnRunning,
      elapsedMs: performance.now() - turnStartedAt,
      hint: [toolRows.live(), "Enter to steer · Esc to stop"].filter(Boolean).join(" · "),
    });
    if (working) bits.push(working);
    if (queued.length > 0) bits.push(`${queued.length} queued`);
    return dashboard.working(bits.join(" · "));
  };

  const imageInput = imagePrompt();
  const decide = async (id: string, resolution: Decision) => {
    // A worker approval relayed into this chat is resolved by its own ID.
    const relayed = !!approvals.current(sessionId)?.relay && approvals.current(sessionId)?.id === id;
    const target = broker.pendingFor(me).find(a => a.id === id && (a.sessionId === sessionId || relayed));
    if (!target) {
      approvals.remove(id);
      throw new Error("This approval is no longer pending.");
    }
    if (server) server.resolveApproval(id, me, resolution, "once");
    else broker.resolve(id, me, resolution, "once");
    const waiter = chatApprovalWaiters.get(id);
    if (waiter) {
      chatApprovalWaiters.delete(id);
      waiter({ resolution, resolvedBy: me });
    }
    approvals.remove(id);
    input.refreshPrompt();
  };
  const editor = () => {
    // A spinner tick should never start a git process.
    const branch = answerOf(["git", "-C", workspaceDir, "rev-parse", "--abbrev-ref", "HEAD"]);
    return {
      ...imageInput.options(),
      prompt: ui.paint("❯ ", ui.c.teal, ui.c.bold),
      approval: () => approvals.current(sessionId),
      decide,
      placeholder: "Message Loxomi  ·  / for commands",
      hint: (buffer: string) => {
        // A pending question owns the pick-list: same arrow-and-enter machinery
        // as the slash menu, so choosing an answer works the way choosing a
        // command already does. Typing "/" still gets you the command menu.
        const mine = pendingAsk.id && (!pendingAsk.of || pendingAsk.of === userName);
        if (mine && pendingAsk.options.length > 0 && !buffer.startsWith("/")) {
          return pendingAsk.options
            .filter((o) => o.toLowerCase().startsWith(buffer.toLowerCase()))
            .map((o) => ({ text: ui.paint(o, ui.c.cyan), value: o, submit: true }));
        }
        return commands.hintFor("chat", buffer);
      },
      complete: (buffer: string) => commands.completeInput("chat", buffer),
      status: statusSuffix,
      footer: () => dashboard.footer({
        name: workspaceDir.split("/").pop() || "Loxomi",
        model: currentModel || provider.id.replace(/^[^:]+:/, ""),
        account: currentAccount,
        branch: branch.code === 0 ? branch.out.trim() : "",
        context: providerConfig && lastPromptTokens ? Math.round(lastPromptTokens / compactAt * 100) : measuredContext,
      }),
      onEscape: () => {
        if (loop.running) loop.abort();
        else server?.loopFor(sessionId)?.abort();
      },
    };
  };

  /**
   * Ask a human. Routed through the server whenever one exists, so the
   * question lands on the LEDGER and every client sees it — including the
   * person it is addressed to.
   *
   * Resolving this locally was the bug: a question for a guest printed in
   * the host's terminal, waited on the host's keyboard, and was never
   * broadcast, so the guest's terminal showed nothing at all.
   */
  const askUser = (req: { question: string; of?: string; options?: string[] }, signal?: AbortSignal) => {
    if (server) return server.askQuestion(sessionId, req, signal);
    // Solo: still record it, so the transcript is honest and a client that
    // attaches later sees what was asked.
    return new Promise<{ answer: string; from: { kind: "user"; id: string; name?: string } }>((resolve, reject) => {
      signal?.throwIfAborted();
      const id = "q_local_" + crypto.randomUUID();
      const cancel = () => {
        if (!soloQuestions.delete(id)) return;
        ledger.append(sessionId, { kind: "question.cancelled", author: { kind: "system", id: "loxomi" }, payload: { id } });
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      soloQuestions.set(id, answer => {
        signal?.removeEventListener("abort", cancel);
        resolve(answer);
      });
      ledger.append(sessionId, {
        kind: "question.asked",
        author: { kind: "agent", id: "main" },
        payload: { id, question: req.question, ...(req.of ? { of: req.of } : {}), ...(req.options ? { options: req.options } : {}) },
      });
    });
  };

  /** Run one turn, then drain anything typed while it ran. */
  const runTurn = async (turnText: string, images: ImageAttachment[]): Promise<void> => {
    turnRunning = true;
    turnStartedAt = performance.now();
    // Do not animate while waiting on a decision.
    const tick = setInterval(() => { if (!approvals.current(sessionId)) input.refreshPrompt(); }, status.TICK_MS);
    input.refreshPrompt();
    try {
      const parts: string[] = [];
      if (server) {
        const ack = server.submit(sessionId, me, turnText, "main", images);
        if (ack.position) input.printAbove(() => console.log(ui.metaLine("…", status.queueNotice(ack.position!), ui.c.yellow)));
        await ack.done;
        parts.push(`${((performance.now() - turnStartedAt) / 1000).toFixed(1)}s`, "served");
      } else {
        const result = await loop.runTurn(me, turnText, { queue: queued, images });
        lastPromptTokens = result.usage.inputTokens;
        parts.push(`${((performance.now() - turnStartedAt) / 1000).toFixed(1)}s`);
        if (result.toolRounds > 0) parts.push(`${result.toolRounds} tool round${result.toolRounds > 1 ? "s" : ""}`);
        if (result.stopReason === "aborted") parts.push(ui.paint("stopped", ui.c.yellow));
        else if (result.stopReason !== "end") parts.push(result.stopReason);
      }
      input.printAbove(() => {
        console.log("");
        console.log(ui.statusLine(parts));
      });
    } catch (e) {
      input.printAbove(() => console.error(ui.errorLine(e instanceof Error ? e.message : String(e))));
    } finally {
      clearInterval(tick);
      turnRunning = false;
      const next = queued.shift();
      if (next !== undefined) await runTurn(next.text, next.images);
      else input.refreshPrompt();
    }
  };

  for await (const line of input.readLines(editor)) {
    const prepared = await imageInput.prepare(line.trim(), !!pendingAsk.id && (!pendingAsk.of || pendingAsk.of === userName));
    if (!prepared) continue;
    const { text, images } = prepared;
    if (text === "exit" || text === "quit" || text === "/exit" || text === "/quit") break;

    // A slash command normally handles itself and loops; a *skill* command
    // instead produces the text for this turn, so it falls through below.
    let pending: string | null = null;
    if (text.startsWith("/")) {
      const [raw, ...rest] = text.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      // A bare `/`, an unknown name, or an ambiguous prefix all resolve to
      // "show them what's available" rather than an error they have to act on.
      if (commands.handleDiscovery("chat", raw ?? "")) {
        prompt();
        continue;
      }
      const cmdName = commands.resolve("chat", raw ?? "");
      if (commands.isSkillCommand(cmdName)) {
        // Running a skill as a command = loading its instructions and handing
        // them to the model as this turn's prompt, with whatever the user
        // typed after the command name as the argument.
        const skill = skills.find((sk) => sk.name === cmdName);
        if (!skill) {
          console.log(ui.errorLine(`skill ${cmdName} vanished — try restarting`));
        } else {
          const body = await readSkillBody(skill);
          pending = [`<skill name="${skill.name}">\n${body}\n</skill>`, arg ? `\n\n${arg}` : ""].join("");
          console.log(ui.metaLine(ui.symbols.bullet, `running skill ${ui.paint(skill.name, ui.c.cyan)}${arg ? ` — ${arg}` : ""}`));
        }
      } else if (cmdName === "serve") {
        if (server) {
          console.log(ui.metaLine(ui.symbols.ok, `already serving at ${ui.paint(serverUrl, ui.c.brightCyan)}`, ui.c.green));
        } else {
          // Promote in place: same ledger, same session id, so the whole
          // conversation so far comes along. The loop is rebuilt with
          // multiplayer memory wiring — without that, a guest's memories
          // would be written into the host's namespace.
          // Serving is for other people, so the default binds every interface:
          // anyone on the same network can reach it (they still need a join
          // token). `/serve local` forces loopback when you don't want that.
          const wantsLocal = arg === "local" || arg === "127.0.0.1" || arg === "localhost";
          const hostname = arg === "" ? "0.0.0.0" : wantsLocal ? "127.0.0.1" : arg;
          server = buildServer({
            userName,
            workspaceDir,
            providerConfig,
            memory,
            ledger,
            broker,
            contracts: contractBook,
            policy: () => policyFor(workspaceDir),
            developerPolicy,
            ...(effort ? { effort } : {}),
            projectRules,
            systemBlocks,
            tools: baseTools,
            port: 0,
            hostname,
          });
          const started = server.start();
          // Rewrite 0.0.0.0 to something a guest can actually paste.
          const lan = hostname === "0.0.0.0" ? lanAddress() : null;
          serverUrl = lan ? `http://${lan}:${started.port}` : started.url;
          server.adopt(sessionId);
          console.log("");
          console.log(ui.metaLine(ui.symbols.ok, `serving this session at ${ui.paint(serverUrl, ui.c.brightCyan)}`, ui.c.green));
          const carried = ledger.branch(sessionId).length;
          console.log(
            ui.metaLine(
              ui.symbols.bullet,
              `${carried} event${carried === 1 ? "" : "s"} of history came along · /invite to add someone`,
            ),
          );
          if (hostname === "127.0.0.1") {
            console.log(
              ui.metaLine(ui.symbols.bullet, `this machine only — ${ui.paint("/serve", ui.c.cyan)} without an argument opens it to your network`),
            );
          } else if (lan) {
            console.log(
              ui.metaLine(ui.symbols.bullet, `anyone on this network can reach it with a join link · ${ui.paint("/serve local", ui.c.cyan)} to keep it to this machine`),
            );
          } else {
            console.log(
              ui.metaLine(ui.symbols.error, "no network address found — reachable on this machine only", ui.c.yellow),
            );
          }
        }
      } else if (cmdName === "invite") {
        if (!server) {
          console.log(ui.errorLine("not serving yet — run /serve first"));
        } else {
          const role = !providerConfig || arg === "viewer" ? "viewer" : "driver";
          const token = server.mintInvite(sessionId, role);
          console.log("");
          console.log(
            ui.metaLine(
              ui.symbols.ok,
              role === "driver"
                ? "invite — they can talk to the agent, steer it, and fork streams:"
                : "invite (viewer — read-only):",
              ui.c.green,
            ),
          );
          console.log(`  ${ui.paint(`${SHARED_CLI} attach ${serverUrl}/join/${token} --name <their-name>`, ui.c.cyan)}`);
          console.log(ui.metaLine(ui.symbols.bullet, "expires in 15 minutes"));
          if (role === "driver") {
            // Being explicit here because the boundary is real: file tools are
            // confined to the workspace, bash is not (workspace.ts states this
            // is a correctness guard, not a security one).
            console.log(
              ui.metaLine(
                ui.symbols.approval,
                "a driver can run bash as you — outside this workspace too. Invite people you'd give a shell to.",
                ui.c.yellow,
              ),
            );
          }
        }
      } else if (cmdName === "help") console.log(`\n${commands.menu("chat")}`);
      else if (cmdName === "clear" || cmdName === "new") {
        // Starting fresh means a NEW SESSION, not just a blank screen: the
        // point is dropping the context, and the context lives in the ledger.
        // (`/new` previously only reassigned the id and told you to restart,
        // so the agent kept using the old conversation regardless.)
        if (turnRunning) {
          console.log(ui.errorLine("a turn is still running — press esc to stop it first"));
        } else {
          sessionId = ledger.createSession();
          loop = makeChatLoop(sessionId);
          lastPromptTokens = 0;
          measuredContext = undefined;
          currentAccount = "";
          currentModel = "";
          queued.length = 0;
          if (server) server.adopt(sessionId);
          input.clearAbove();
          console.log(
            ui.metaLine(ui.symbols.ok, `new session ${sessionId.slice(0, 10)} — the previous one is saved`, ui.c.green),
          );
        }
      } else if (cmdName === "agents") {
        try { console.log(await listAgents(workspaceDir)); }
        catch (error) { console.log(ui.errorLine(error instanceof Error ? error.message : String(error))); }
      } else if (cmdName === "sessions") {
        console.log("");
        const agents = agentSessions(dataDir());
        for (const s of ledger.sessions().filter((s) => !agents.has(s.id)).slice(0, 10)) {
          const mark = s.id === sessionId ? ui.paint(" ← current", ui.c.green) : "";
          console.log(
            ui.metaLine(
              ui.symbols.bullet,
              `${s.id.slice(0, 10)}  ${String(s.events).padStart(4)} events  ${s.createdAt.slice(0, 16).replace("T", " ")}${mark}`,
            ),
          );
        }
      } else if (cmdName === "memory") {
        const viewer = { principal: { kind: "user" as const, id: userName }, org: "local", namespaces: [] };
        const found = arg
          ? memory.search(arg, viewer, { k: 8 }).results.map((r) => r.memory)
          : memory.pinned(viewer);
        console.log("");
        if (found.length === 0) console.log(ui.metaLine(ui.symbols.memory, "nothing stored yet"));
        for (const m of found) {
          if ("content" in m) console.log(ui.metaLine(ui.symbols.memory, `${ui.paint(`[${m.memoryType}]`, ui.c.cyan)} ${m.content}`));
        }
      } else if (cmdName === "contracts") {
        console.log("");
        const all = contractBook?.list() ?? [];
        if (all.length === 0) console.log(ui.metaLine(ui.symbols.ok, "no contracts bound — add .secondaxis/contracts.json"));
        for (const c of all) {
          const bind = [c.tools, c.intents && `intent~/${c.intents}/`].filter(Boolean).join(" · ");
          console.log(ui.metaLine(ui.symbols.bullet, `${c.id} [${c.mode}] ${bind || "all tools"} — ${ui.truncate(c.terms.replace(/\s+/g, " "), 60)}`, ui.c.cyan));
        }
      } else if (cmdName === "model") {
        await pickModel(arg, choice => (server?.loopFor(sessionId) ?? loop).sessionModel(me, choice), editor);
      } else if (cmdName === "effort") {
        try {
          const command = parseEffort(arg);
          if (command.target && !server) throw new Error("Attach to the orchestrator to manage another agent");
          const message = server
            ? server.effort(sessionId, me, "main", arg)
            : loop.sessionEffort(me, command);
          if (!command.target && command.scope === "shared" && command.value)
            effort = command.value === "default" ? undefined : command.value as EffortChoice;
          console.log(ui.metaLine(ui.symbols.bullet, message));
        } catch (error) {
          console.log(ui.errorLine(error instanceof Error ? error.message : String(error)));
        }
      } else if (cmdName === "approvals") {
        const waiting = broker.pendingFor(me).filter(a => a.sessionId === sessionId);
        console.log("");
        if (waiting.length === 0) console.log(ui.metaLine(ui.symbols.ok, "nothing awaiting you"));
        for (const a of waiting) {
          const why = a.toolCall.intent ? ` · "${ui.truncate(ui.safeText(a.toolCall.intent), 50)}"` : "";
          console.log(
            ui.metaLine(
              ui.symbols.approval,
              `${a.id} ${a.capability} · ${a.toolCall.tool}${why} · asked by ${a.requester.id}`,
              ui.c.yellow,
            ),
          );
        }
      } else if (cmdName === "approve" || cmdName === "deny") {
        try {
          const target = pickApproval(approvals.here(broker.pendingFor(me), sessionId), sessionId, arg);
          if (!target) console.log(ui.metaLine(ui.symbols.ok, "No matching request in this session."));
          else await decide(target.id, cmdName === "approve" ? "approved" : "denied");
        } catch (e) {
          console.log(ui.errorLine(e instanceof Error ? e.message : String(e)));
        }
      }
      if (pending === null) {
        prompt();
        continue;
      }
    }

    const turnText = pending ?? text;
    const answerable = pendingAsk.id && (!pendingAsk.of || pendingAsk.of === userName);
    if (answerable && turnText.length > 0) {
      const id = pendingAsk.id!;
      // Clear locally; the ledger event is what actually settles it, and it
      // will come back to every client including this one.
      delete pendingAsk.id;
      delete pendingAsk.of;
      pendingAsk.options = [];
      if (server) {
        server.answerQuestion(id, me, turnText);
      } else {
        const waiter = soloQuestions.get(id);
        soloQuestions.delete(id);
        ledger.append(sessionId, {
          kind: "question.answered",
          author: me,
          payload: { id, answer: turnText, askedOf: pendingAsk.of ?? null },
        });
        waiter?.({ answer: turnText, from: me });
      }
      continue;
    }
    if (turnText.length > 0) {
      const active = loop.running ? loop : server?.loopFor(sessionId);
      if (!images.length && active?.trySteer(me, turnText)) {
        input.printAbove(() => console.log(ui.metaLine(ui.symbols.ok, status.steerNotice, ui.c.green)));
        continue;
      }
      if (turnRunning) {
        // A served turn already has a scheduler. Put local and remote
        // messages on its one FIFO instead of waiting in a second queue.
        if (images.length && queued.reduce((sum, q) => sum + q.images.length, images.length) > MAX_IMAGES) {
          console.log(ui.errorLine("Wait for the queued images to be delivered before attaching more."));
          continue;
        }
        try {
          const position = server && !loop.running
            ? server.submit(sessionId, me, turnText, "main", images).position
            : queued.push({ principal: me, text: turnText, images });
          if (position) input.printAbove(() => console.log(ui.metaLine("…", status.queueNotice(position), ui.c.yellow)));
        } catch (error) {
          input.printAbove(() => console.log(ui.errorLine(error instanceof Error ? error.message : String(error))));
        }
      } else {
        // Deliberately not awaited: the read loop must stay free so you can
        // keep typing, queue a follow-up, or press esc.
        void runTurn(turnText, images);
      }
    }
  }
  // An in-flight turn and its elapsed-time interval both keep the event loop
  // alive, so exiting has to stop them rather than hope they finish.
  (server?.loopFor(sessionId) ?? loop).abort();
  input.closeDock();
  console.log(`\n${ui.metaLine(ui.symbols.ok, `session saved · resume with ${ui.paint(`${CLI} -c`, ui.c.cyan)}`, ui.c.green)}`);
  // The ledger is synchronous SQLite, so everything is already durable.
  process.exit(0);
}

/**
 * `loxomi attach <url>` — join a running server from the terminal.
 * Accepts either a join link (…/join/<token>) or a base URL plus --token.
 * Two people in two terminals share one agent and one session.
 */
async function cmdAttach(): Promise<void> {
  const target = process.argv[3];
  if (!target || target.startsWith("-")) {
    console.error(`usage: ${CLI} attach <url|join-link> [--token <t>] [--name <you>] [--identity-token <t>] [--session <id>]`);
    process.exit(1);
  }
  const displayName = argValue("--name") ?? argValue("--user") ?? process.env.USER ?? "guest";
  // Against an identity-verifying org server, the per-user token IS the
  // identity; the display name is only a fallback for legacy servers.
  const identityToken = argValue("--identity-token") ?? env("IDENTITY_TOKEN");

  let session: attach.AttachedSession;
  if (!target.includes("://")) {
    session = localSession(target, argValue("--workspace") ?? process.cwd());
  } else if (target.includes("/join/")) {
    const joined = await attach.redeemJoinLink(target, displayName, identityToken);
    session = {
      base: joined.base,
      token: joined.token,
      sessionId: joined.sessionId,
      // A verifying server reports who the identity token resolved to — that
      // is who we are there, whatever display name was typed.
      me: joined.principal ?? { kind: "user", id: displayName, name: displayName },
      role: joined.role,
    };
  } else {
    const base = target.replace(/\/$/, "");
    let token = argValue("--token") ?? env("TOKEN");
    let verifiedMe: Principal | null = null;
    if (!token && identityToken) {
      // Org server: exchange the per-user identity token for a session bearer.
      const res = await fetch(`${base}/auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identityToken }),
      });
      const body = (await res.json()) as { token?: string; principal?: Principal; error?: string };
      if (!res.ok || !body.token) {
        console.error(ui.errorLine(body.error ?? `identity auth failed (${res.status})`));
        process.exit(1);
      }
      token = body.token;
      verifiedMe = body.principal ?? null;
    }
    if (!token) {
      console.error(
        ui.errorLine("--token or --identity-token is required when attaching to a base URL (or pass a /join/<token> link)"),
      );
      process.exit(1);
    }
    const explicit = argValue("--session");
    let sessionId = explicit;
    if (!sessionId) {
      const existing = await attach.listSessions(base, token);
      sessionId = existing[0]?.sessionId ?? (await attach.createSession(base, token));
    }
    const me = argValue("--name") ?? argValue("--user") ?? process.env.USER ?? "owner";
    session = { base, token, sessionId, me: verifiedMe ?? { kind: "user", id: me, name: me }, role: "owner" };
  }

  const local = !target.includes("://");
  const title = local ? target : "Shared session";
  const workspace = local ? (argValue("--workspace") ?? process.cwd()).replace(homedir(), "~") : session.base;
  const approvals = new ApprovalQueue(session.me.id);
  const modelInfo = new Map<string, { model: string; account: string; context: number | undefined }>();
  console.log(ui.banner(title, session.role, [
    { label: local ? "workspace" : "server", value: ui.truncateVisible(workspace, ui.termWidth() - 16) },
    { label: "session", value: `${session.sessionId.slice(0, 10)}  ·  ${session.me.id}` },
  ]));

  // The session stream drives the status row, including during replay.
  let busy = false;
  let busySince = 0;
  let busyTick: ReturnType<typeof setInterval> | null = null;
  const setBusy = (on: boolean) => {
    if (on === busy) return;
    busy = on;
    if (on) {
      busySince = performance.now();
      busyTick = setInterval(() => input.refreshPrompt(), status.TICK_MS);
    } else if (busyTick) {
      clearInterval(busyTick);
      busyTick = null;
    }
    input.refreshPrompt();
  };
  let currentStream = "main";
  const imageInput = imagePrompt();
  const streams = new Map<string, status.TurnActivity>();
  const toolRows = new ToolActivity();
  const selectStream = (id: string) => {
    currentStream = id;
    delete open.question;
    void refreshQuestion();
    setBusy(streams.get(id)?.busy ?? false);
  };
  const prompt = () => { if (!process.stdin.isTTY) process.stdout.write("\n"); };
  let connection: dashboard.Connection = "Connecting";
  const decide = async (id: string, resolution: Decision) => {
    const pending = await attach.pendingApprovals(session);
    if (!pending.some(a => a.id === id)) {
      approvals.remove(id);
      throw new Error("This approval is no longer pending.");
    }
    await attach.resolveApproval(session, id, resolution, "once");
    approvals.remove(id);
    input.refreshPrompt();
  };
  const editor = () => ({
    ...imageInput.options(),
    prompt: ui.paint("❯ ", ui.c.teal, ui.c.bold),
    placeholder: `Message ${title}  ·  / for commands`,
    onEscape: () => {
      if (session.role !== "owner") return;
      void attach.interrupt(session, currentStream).catch((error) => {
        input.printAbove(() => console.log(ui.errorLine(error instanceof Error ? error.message : String(error))));
      });
    },
    approval: () => connection === "Connected" ? approvals.current(session.sessionId, currentStream) : undefined,
    decide,
    footer: () => dashboard.footer({
      name: currentStream === "main" ? title : currentStream.slice(0, 10),
      ...(modelInfo.get(currentStream) ?? { model: "" }), connection,
    }),
    hint: (buffer: string) => {
      // A pending question owns the pick-list, exactly as in the host's chat.
      // In one session the transcript told a guest "↑↓ to choose, enter to
      // send" while this hint only ever offered the slash menu — they typed
      // "can you give me some options" at three options he could not see.
      const q = open.question;
      if (q && (q.options?.length ?? 0) > 0 && !buffer.startsWith("/")) {
        return (q.options ?? [])
          .filter((o) => o.toLowerCase().startsWith(buffer.toLowerCase()))
          .map((o) => ({ text: ui.paint(o, ui.c.cyan), value: o, submit: true }));
      }
      return commands.hintFor("attach", buffer);
    },
    complete: (buffer: string) => commands.completeInput("attach", buffer),
    status: () => dashboard.working(status.statusLine({
      busy, elapsedMs: performance.now() - busySince, label: "Working",
      hint: [toolRows.live(currentStream), session.role === "owner" ? "Enter to steer · Esc to stop" : ""].filter(Boolean).join(" · "),
    })),
  });
  const stream = attach.subscribe(session, {
    onShutdown: () => {
      setBusy(false);
      input.closeDock();
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      console.log("\nAgent host stopped. Session saved.");
      process.exit(0);
    },
    onEvent: (evt) => {
      approvals.observe(evt);
      const evtStream = evt.streamId ?? "main";
      const activity = streams.get(evtStream) ?? new status.TurnActivity();
      streams.set(evtStream, activity);
      activity.observe(evt.kind, evt.payload);
      const info = modelInfo.get(evtStream) ?? { model: "", account: "", context: undefined };
      modelInfo.set(evtStream, info);
      if (evt.kind === "ext.engine.preference") {
        info.model = ui.safeText(chatModel((evt.payload as { choice: string }).choice));
        info.account = "";
        info.context = undefined;
        if (currentStream === evtStream) input.refreshPrompt();
        return;
      }
      if (evt.kind === "ext.engine.started") {
        info.account = ui.safeText((evt.payload as { account: string }).account);
      } else if (evt.kind === "ext.engine.model") {
        const m = evt.payload as { state: string; model: string };
        if (m.state === "selected") info.model = ui.safeText(m.model);
      } else if (evt.kind === "ext.engine.usage") {
        const m = evt.payload as { context: number; window: number };
        info.context = m.window ? Math.round(m.context / m.window * 100) : undefined;
      }
      // Full render only for the stream I'm looking at; parallel streams get
      // a one-line pulse when their agent replies, silence otherwise.
      if (evtStream !== currentStream) {
        if (evt.kind === "message.agent") {
          input.printAbove(() =>
            console.log(
              ui.metaLine(
                ui.symbols.branch,
                `stream ${evtStream.slice(0, 9)} replied — /switch ${evtStream} to view`,
                ui.c.magenta,
              ),
            ),
          );
        }
        return;
      }
      // Busy is inferred from the shared stream, so a guest sees the agent
      // working on *anyone's* message, not just their own.
      const live = connection === "Connected";
      if (live) setBusy(activity.busy);
      // On reattach the transcript already has the user's question and
      // reply. Reconstruct pending cards without flooding it with obsolete
      // requests, status changes or cleanup from old turns.
      if (!live && canDock() && process.stdin.isTTY && !["message.user", "message.agent"].includes(evt.kind)) return;
      if (evt.kind === "message.user" && evt.author.kind === "user" && evt.author.id === session.me.id && live) return;
      if (evt.kind.startsWith("approval.") || evt.kind.startsWith("ext.approval.relay")) input.refreshPrompt();
      if (canDock() && process.stdin.isTTY && (evt.kind === "ext.engine.started" ||
        (evt.kind === "ext.engine.model" && (evt.payload as {state:string}).state === "selected"))) {
        input.refreshPrompt();
        return;
      }
      if (evt.kind === "question.asked") void refreshQuestion();
      if (evt.kind === "question.answered" || evt.kind === "question.cancelled") {
        questionVersion++;
        if (open.question?.id === (evt.payload as { id: string }).id) delete open.question;
        input.refreshPrompt();
      }
      const lines = toolRows.handle(evt, renderEvent(evt, { echoUser: true, me: session.me.id, hasCard: !!approvals.current(session.sessionId, currentStream) }));
      if (evt.kind === "tool.call" || evt.kind === "tool.result") input.refreshPrompt();
      if (!lines.length) return;
      input.printAbove(() => console.log(lines.join("\n")));
    },
    onReconnecting: () => {
      connection = "Reconnecting";
      setBusy(false);
      input.refreshPrompt();
    },
    onLive: () => {
      connection = "Connected";
      selectStream(currentStream);
      input.refreshPrompt();
    },
  });

  // A question addressed to you claims your next line, so you answer rather
  // than accidentally starting a new turn while the agent waits.
  // A holder, not a `let`: assignments happen inside async callbacks, and
  // control-flow narrowing across that boundary collapses the type to null.
  const open: { question?: attach.PendingQuestion } = {};
  let questionVersion = 0;
  const refreshQuestion = async () => {
    const version = ++questionVersion;
    try {
      const qs = (await attach.pendingQuestions(session)).filter(q => (q.streamId ?? "main") === currentStream);
      if (version !== questionVersion) return;
      const mine = qs.find((q) => q.of === session.me.id) ?? qs[0];
      if (mine) open.question = mine;
      else delete open.question;
    } catch {
      if (version !== questionVersion) return;
      delete open.question;
    }
    // The pick-list lives in the prompt's hint block; without a repaint it
    // appears only after the next keystroke.
    input.refreshPrompt();
  };

  for await (const line of input.readLines(editor)) {
    const prepared = await imageInput.prepare(line.trim(), !!open.question);
    if (!prepared) continue;
    const { text, images } = prepared;
    if (text === "/exit" || text === "exit" || text === "quit") break;

    if (open.question && text.length > 0 && !text.startsWith("/")) {
      const q = open.question;
      delete open.question;
      try {
        await attach.answerQuestion(session, q.id, text);
      } catch (e) {
        console.log(ui.errorLine(e instanceof Error ? e.message : String(e)));
      }
      prompt();
      continue;
    }

    if (text.startsWith("/")) {
      const [raw, ...rest] = text.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      if (commands.handleDiscovery("attach", raw ?? "")) {
        prompt();
        continue;
      }
      const cmdName = commands.resolve("attach", raw ?? "");
      try {
        if (cmdName === "help") {
          console.log(`\n${commands.menu("attach")}`);
        } else if (cmdName === "model") {
          await pickModel(arg, choice => attach.sessionModel(session, currentStream, choice), editor);
        } else if (cmdName === "effort") {
          const result = await attach.effort(session, currentStream, arg);
          console.log(ui.metaLine(ui.symbols.bullet, result.message));
        } else if (cmdName === "branch") {
          if (!arg) {
            console.log(ui.errorLine("usage: /branch <what you'll work on>"));
          } else {
            const created = await attach.branch(session, arg);
            selectStream(created.streamId);
            console.log("");
            console.log(ui.metaLine(ui.symbols.branch, `stream ${created.streamId} started — you're now talking to it`, ui.c.magenta));
            if (created.workspaceDir) {
              console.log(ui.metaLine(ui.symbols.workspace, `isolated worktree: ${created.workspaceDir.replace(homedir(), "~")}`));
            } else {
              console.log(ui.metaLine(ui.symbols.workspace, "no git repo — stream shares the session workspace"));
            }
            console.log(
              ui.metaLine(ui.symbols.bullet, "the agent offers to merge when the work is done · /main to go back · /merge to force it now"),
            );
          }
        } else if (cmdName === "agents") {
          if (!local) throw new Error("The roster is only available on a local agent host.");
          console.log(await listAgents(argValue("--workspace") ?? process.cwd()));
        } else if (cmdName === "streams") {
          const who = await attach.sessionInfo(session);
          console.log("");
          if (who.streams.length === 0) console.log(ui.metaLine(ui.symbols.branch, "no parallel streams — /branch <task> starts one"));
          for (const st of who.streams) {
            const mark = st.streamId === currentStream ? ui.paint(" ← you are here", ui.c.green) : "";
            console.log(
              ui.metaLine(
                ui.symbols.branch,
                `${st.streamId}  ${st.running ? ui.paint("working", ui.c.yellow) : "idle"}${st.queued > 0 ? ` +${st.queued} queued` : ""}  ${ui.paint(st.startedBy?.replace("user:", "") ?? "?", ui.c.cyan)}: ${st.task ?? ""}${mark}`,
              ),
            );
          }
        } else if (cmdName === "switch") {
          if (!arg) console.log(ui.errorLine("usage: /switch <stream-id> (see /streams)"));
          else {
            selectStream(arg);
            console.log(ui.metaLine(ui.symbols.branch, `now talking to stream ${arg}`, ui.c.magenta));
          }
        } else if (cmdName === "main") {
          selectStream("main");
          console.log(ui.metaLine(ui.symbols.ok, "back on the main conversation", ui.c.green));
        } else if (cmdName === "merge") {
          const target = arg || (currentStream !== "main" ? currentStream : "");
          if (!target) console.log(ui.errorLine("usage: /merge <stream-id> (or /switch to a stream first)"));
          else {
            const r = await attach.mergeStream(session, target);
            if (currentStream === target) selectStream("main");
            console.log("");
            console.log(
              ui.metaLine(
                ui.symbols.branch,
                r.mergeOk ? "merged cleanly into the main workspace" : `merge left CONFLICTS to resolve by hand: ${ui.truncate(r.mergeOutput, 120)}`,
                r.mergeOk ? ui.c.green : ui.c.red,
              ),
            );
            console.log(ui.metaLine(ui.symbols.bullet, `summary: ${ui.truncate(r.summary.replace(/\s+/g, " "), ui.termWidth() - 15)}`));
          }
        } else if (cmdName === "who") {
          const who = await attach.sessionInfo(session);
          console.log("");
          for (const m of who.members) {
            console.log(ui.metaLine(ui.symbols.bullet, `${m.principal.replace("user:", "")} ${ui.paint(`(${m.role})`, ui.c.cyan)}`));
          }
        } else if (cmdName === "invite") {
          const created = await attach.invite(session, arg === "viewer" ? "viewer" : "driver");
          console.log("");
          console.log(ui.metaLine(ui.symbols.ok, `invite (${created.role}) — share this:`, ui.c.green));
          console.log(`  ${ui.paint(`${SHARED_CLI} attach ${session.base}${created.joinPath} --name <their-name>`, ui.c.cyan)}`);
        } else if (cmdName === "approvals") {
          const pending = await attach.pendingApprovals(session);
          console.log("");
          if (pending.length === 0) console.log(ui.metaLine(ui.symbols.ok, "nothing awaiting you"));
          for (const a of pending) {
            const why = a.intent ? ` · "${ui.truncate(ui.safeText(a.intent), 50)}"` : "";
            console.log(
              ui.metaLine(ui.symbols.approval, `${a.id} ${a.capability} · ${a.tool}${why} · asked by ${a.requester.replace("user:", "")}`, ui.c.yellow),
            );
          }
        } else if (cmdName === "approve" || cmdName === "deny") {
          const request = pickApproval(approvals.here(await attach.pendingApprovals(session), session.sessionId), session.sessionId, arg);
          if (!request) console.log(ui.metaLine(ui.symbols.ok, "No matching request in this session."));
          else await decide(request.id, cmdName === "approve" ? "approved" : "denied");
        } else if (cmdName === "steer") {
          await attach.steer(session, arg, currentStream);
          console.log(ui.metaLine(ui.symbols.ok, status.steerNotice, ui.c.green));
        } else if (cmdName === "clear") {
          input.clearAbove();
        }
      } catch (e) {
        console.log(ui.errorLine(e instanceof Error ? e.message : String(e)));
      }
      prompt();
      continue;
    }

    if (text.length > 0) {
      try {
        const ack = await attach.streamMessage(session, currentStream, text, images);
        if (ack.steered) {
          console.log(ui.metaLine(ui.symbols.ok, status.steerNotice, ui.c.green));
        } else if (ack.queued) {
          // Honest, not a fake spinner: the agent is mid-turn on this stream.
          console.log(
            ui.metaLine("…", status.queueNotice(ack.position ?? 1), ui.c.yellow),
          );
        }
        // message.user drives the indicator, including turns that finish before the HTTP acknowledgement.
      } catch (e) {
        console.log(ui.errorLine(e instanceof Error ? e.message : String(e)));
        prompt();
      }
    } else {
      prompt();
    }
  }
  setBusy(false);
  input.closeDock();
  stream.close();
  console.log(`\n${ui.metaLine(ui.symbols.ok, "detached · the session keeps running on the server", ui.c.green)}`);
}

async function cmdRun(): Promise<void> {
  const prompt = argValue("-p") ?? argValue("--prompt");
  if (!prompt) {
    console.error(`usage: ${CLI} run -p "<prompt>" [--workspace <dir>] [--user <name>]`);
    process.exit(1);
  }
  const workspaceDir = argValue("--workspace") ?? process.cwd();
  const userName = argValue("--user") ?? process.env.USER ?? "user";
  const effort = effortSetting();

  // `run` is the scripted path — fail with instructions rather than block on
  // a setup prompt nobody is there to answer.
  const providerConfig = await legacyConfig(false);
  const provider = providerConfig ? makeProvider(providerConfig) : native(userName, workspaceDir);
  const t0 = performance.now();
  const ledger = new Ledger(providerConfig ? ":memory:" : join(dataDir(), "sessions.db"), {
    onAppend: (evt) => {
      const line = renderEvent(evt, { echoUser: true });
      if (line) console.log(line);
    },
  });
  const sessionId = ledger.createSession();
  const developerPolicy = loadDeveloperPolicy(workspaceDir, userName);
  const local = providerConfig
    ? developerPolicy.localSession(workspaceDir, () => makeProvider(providerConfig))
    : localPermissions(userName, workspaceDir, developerPolicy, ledger, sessionId);
  const { workspaces } = local;

  // Project rules (AGENTS.md and CLAUDE.md, hierarchical) + skills
  // (progressive disclosure) ride as system blocks; loop detection ships on.
  const instructions = loadInstructions(workspaceDir);
  const skillSet = await loadSkillSet(workspaceDir);
  const skills = skillSet.skills;
  const projectRules = instructionsBlock(instructions);
  const systemBlocks = [skillSet.block, scratchpadBlock(hasLocalSandbox ? undefined : scratchDir(sessionId))].filter(
    (b) => b.length > 0,
  );
  const tools = [...coreTools({ subjects: DEFAULT_SUBJECTS }), ...skillSet.tools, ...optionalTools()];
  const memory = openUserMemory();

  const loop = new AgentLoop({
    ledger,
    provider,
    ...local,
    policy: () => policyFor(workspaceDir),
    contracts: buildContracts(workspaceDir, providerConfig, skillSet),
    tools,
    broker: new CapabilityBroker(),
    sessionId,
    agent: { kind: "agent", id: "main" },
    projectRules,
    systemBlocks,
    middleware: [loopDetectionMiddleware()],
    memory: memoryWiring(memory, userName),
    ...(effort !== undefined ? { effort } : {}),
  });
  const tReady = performance.now();
  const rows: ui.BannerRow[] = [
    { label: "model", value: provider.id.replace(/^[^:]+:/, "") },
    { label: "approvals", value: developerPolicy.summary },
    { label: "ready in", value: `${(tReady - t0).toFixed(1)}ms` },
  ];
  if (instructions.length > 0 || skills.length > 0) {
    const bits: string[] = [];
    if (instructions.length > 0) bits.push(`${instructions.length} rules ${instructions.length === 1 ? "file" : "files"}`);
    if (skills.length > 0) bits.push(`${skills.map((s) => s.name).join(", ")}`);
    rows.push({ label: "loaded", value: ui.paint(bits.join(" · "), ui.c.gray) });
  }
  console.log(ui.banner("run", effort ? `effort ${effort}` : "", rows));
  console.log("");

  const result = await loop.runTurn({ kind: "user", id: userName, name: userName }, prompt);
  const tDone = performance.now();
  const parts = [`${((tDone - tReady) / 1000).toFixed(2)}s`];
  if (result.toolRounds > 0) parts.push(`${result.toolRounds} tool round${result.toolRounds > 1 ? "s" : ""}`);
  parts.push(workspaces.attachCount > 0 ? "workspace attached" : "no workspace");
  if (result.stopReason !== "end") parts.push(result.stopReason);
  console.log("");
  console.log(ui.statusLine(parts));
}

/** `secondaxis config` re-runs setup; `config show` just reports. */
async function cmdConfig(): Promise<void> {
  if (process.argv[3] === "show") {
    showConfig();
    const policy = loadDeveloperPolicy(argValue("--workspace") ?? process.cwd(), argValue("--user") ?? process.env.USER ?? "user");
    console.log(ui.metaLine(ui.symbols.bullet, `approvals: ${policy.summary}`));
    return;
  }
  const created = await runSetup(null);
  const path = writeConfig(created);
  console.log("");
  console.log(ui.metaLine(ui.symbols.ok, `saved to ${path.replace(homedir(), "~")}`, ui.c.green));
  console.log(ui.metaLine(ui.symbols.bullet, `run ${ui.paint(CLI, ui.c.cyan)} to start chatting`));
}

const fail = (e: unknown) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
};
const cmd = process.argv[2];
if (!["org","gateway","config"].includes(cmd ?? "") && !(process.argv.includes("--mode") && argValue("--mode") === "legacy"))
  process.env.LOXOMI_NATIVE = "1";
// The engines' own model lists from the last host start, for /model and the picker. Never probes here.
if (process.env.LOXOMI_NATIVE) loadCatalog();
async function cmdSend() {
  const [target, ...words] = process.argv.slice(3);
  if (!target || !words.length) throw new Error(`Usage: ${CLI} send ROLE MESSAGE`);
  const ack = await attach.sendMessage(localSession(target, process.cwd()), words.join(" "));
  console.log(target + (ack.steered ? " · steering" : ack.queued ? " · queued" : " · accepted"));
}
// These stay running, or hold a chat. Every other command prints and ends.
const stays = cmd === undefined || cmd.startsWith("-") || ["chat", "serve", "attach", "gateway"].includes(cmd) ||
  ["org serve", "machines connect", "machines daemon"].includes(cmd + " " + process.argv[3]);
if (!stays) printWhole();
const refused = refuseAgent(process.argv.slice(2));
if (refused) fail(refused);
else if (cmd === "--help" || cmd === "-h" || cmd === "help") console.log(dashboard.help(CLI));
else if (cmd === "factory") import("./factoryInit").then(m => m.factoryCommand(process.argv.slice(3))).catch(fail);
else if (cmd === "agents") agentsCommand(process.argv.slice(3)).catch(fail);
else if (cmd === "machines") import("./machines/command").then(m => m.machinesCommand(process.argv.slice(3))).then(code => { process.exitCode = code; if (process.argv[3] !== "daemon") process.exit(code); }).catch(fail);
else if (cmd === "bring") import("./bring/command").then(m => m.bringCommand(process.argv.slice(3))).then(code => { process.exitCode = code; }).catch(fail);
else if (cmd === "web") import("./webService").then(m => m.webCommand(process.argv.slice(3))).then(code => { process.exitCode = code; }).catch(fail);
else if (cmd === "remote") import("./remoteCommand").then(m => m.remoteCommand(process.argv.slice(3))).then(code => { process.exitCode = code; }).catch(fail);
else if (cmd === "mcp") import("./outside/stdio").then(m => m.mcpCommand(process.argv.slice(3))).catch(fail);
else if (cmd === "send") cmdSend().catch(fail);
else if (cmd === "accounts") accountsCommand(process.argv.slice(3)).catch(fail);
else if (cmd === "run") cmdRun().catch(fail);
else if (cmd === "chat") cmdChat().catch(fail);
else if (cmd === "serve") cmdServe().catch(fail);
else if (cmd === "attach") cmdAttach().catch(fail);
else if (cmd === "org") cmdOrg().catch(fail);
else if (cmd === "monitor") cmdMonitor().catch(fail);
else if (cmd === "config") cmdConfig().catch(fail);
else if (cmd === "gateway") cmdGateway().catch(fail);
else if (cmd === "memory") cmdMemory();
else if (cmd === undefined || cmd.startsWith("-")) {
  // Bare `secondaxis` IS the durable chat — the daily-driver default. A mistyped option must not start one: it costs money.
  const option = unknownChatOption(process.argv.slice(2));
  if (option === undefined) cmdChat().catch(fail);
  else if (VERSION.includes(option)) console.log(version());
  else if (option === "--help" || option === "-h") console.log(dashboard.help(CLI));
  else fail(`Unknown option ${option}. Run ${CLI} --help to see the commands.`);
} else {
  // Aligned for any command name: `lm`, `./loxomi` or a bin link.
  const row = (cmd: string, what = "") => what ? `  ${CLI} ${cmd}`.padEnd(CLI.length + 32) + what : `  ${CLI} ${cmd}`;
  console.error(
    [
      "usage:",
      row("[chat|serve|run] [--mode auto|claude|codex|legacy] [--prefer claude|codex] [--tags TAGS] [--account NAME]"),
      row("accounts list|setup|add|tag|prefer|model"),
      row("factory init [DIR] | inspect [DIR [AGENT]]"),
      row(`agents start|list|create|configure|pause|resume|stop|prompt|reset   (${CLI} agents help for details)`),
      row("machines list|add|remove|check|setup|connect|projects|disconnect [--json]   SSH machines (docs/REMOTE-MACHINES.md)"),
      row("bring", "bring your agents to a team, in LM.app (docs/factory-team.md)"),
      row("web open [--print] [--json]   opens LM's page in your browser, signed in as you"),
      row("mcp <connection>", "LM's MCP server for Claude Code, Codex and other agents (docs/mcp-server.md)"),
      row("web status|start|stop|restart|sign-out [--json]   the page on 127.0.0.1:3410, for every project you start it from"),
      row("remote local start|stop|status [--json]   remote access with the relay on this machine (docs/REMOTE-HOSTING.md)"),
      row("serve --agents [--default-access review|coding] [--local-only | --benchmark] | send ROLE MESSAGE | attach ROLE"),
      row("[-c] [<session-id>]", "durable chat (default; -c resumes)"),
      row('run -p "<prompt>"', "one-shot"),
      row("serve [--port N]", "multiplayer server"),
      row("attach <url|join-link>", "join a running session"),
      row("config [show]", "provider setup"),
      row("memory list|search <query>", "inspect memory"),
    ].join("\n"),
  );
  process.exit(1);
}
