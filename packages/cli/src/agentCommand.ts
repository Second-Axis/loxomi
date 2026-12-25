import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { hostArgs, hostMode, service, serviceCommand } from "./agentService";
import { Accounts, childEnv, hostSettings } from "./accounts";
import { lockAgentDirectory, workspaceId } from "./agentStore";
import { resetAgents, resetOptions, resetPaths } from "./agentReset";
import { ask } from "./input";
import { ensureFactory, type AccountSource } from "./factoryInit";
import { selection } from "./engines";
import { runnableAccounts } from "./subscriptions";
import { roster, terminal } from "./dashboard";
import { localDirectory, location } from "./roles";
import { summarizeSwarm } from "./swarmSummary";
import { listProject } from "./webService";
import type { DreamView } from "./dreaming";

const help = [
  "lm agents start [--default-access review|coding] [--port N] [--local-only] [--watch-agents] [--mode claude|codex] [--prefer PROVIDER] [--tags TAGS]",
  "  Coding agents run Claude Code (Auto) or Codex with their own tools, settings and permissions.",
  "  --parallel-workers N runs a fixed number of general workers at once, for benchmarks. Without it, free memory and CPU",
  "    decide, up to Maximum agents in Settings.",
  "  --local-only skips the remote connector for this host. Agents still have their usual provider and network access.",
  "  --mode limits this host to one provider. A new workspace's team then gets models that provider runs.",
  "  New workers inherit this access unless --access is set. Existing workers keep their access.",
  "lm agents list [--json] | status [--summary]",
  "  --summary returns JSON counts of work, waits and queued messages. Missing queue totals are null.",
  "lm agents stop    Interrupt all agents in this workspace and stop the host",
  "lm agents reset --all [--yes]   Stop this workspace, back up agents and archive their chats",
  "  In a fresh workspace, start creates the software factory and it sets itself up. --yes skips reset confirmation.",
  "lm agents install [--default-access review|coding] [--port N] [--mode claude|codex] | uninstall   macOS login service",
  "lm agents create NAME --description TEXT --skill FILE [--access review|coding] [--mode on-demand|webhook|interval] [--minutes N]",
  "lm agents configure NAME [--mode MODE] [--minutes N] [--skill FILE] [--description TEXT]",
  "lm agents pause NAME | resume NAME",
  "lm agents dreaming [on|off|follow]   Idle agents get a short turn when something waits for them, at most one an hour, and three a day",
  "  of their own. Uses the account's limits. on|off --all is for every project on this computer without a choice of its own; follow does that.",
  "lm agents prompt NAME [show] [--json]   Owner instructions and the effective instructions for one agent",
  "lm agents prompt NAME set|append (--file FILE | --text TEXT | -) [--if-revision N]",
  "  set replaces the agent's playbook text, append adds to it. Harness rules always stay. - or piped input reads stdin.",
  "lm agents prompt NAME reset [--if-revision N]   Restore the original playbook",
].join("\n");

/** Parse `agents prompt` arguments. Pure, so the CLI contract is testable. */
export function promptRequest(name: string | undefined, rest: string[], stdin: () => string, piped: boolean) {
  if (!name) throw new Error(help);
  const [op = "show", ...flags] = rest[0]?.startsWith("-") && rest[0] !== "-" ? ["show", ...rest] : rest;
  if (!["show", "set", "append", "reset"].includes(op)) throw new Error(help);
  const profile: Record<string, unknown> = { name };
  let json = false;
  let text: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!;
    if (flag === "--json" && op === "show") json = true;
    else if (flag === "-" && (op === "set" || op === "append") && text === undefined) text = stdin();
    else if (flag === "--file" && (op === "set" || op === "append") && text === undefined && flags[i + 1]) text = readFileSync(flags[++i]!, "utf8");
    else if (flag === "--text" && (op === "set" || op === "append") && text === undefined && flags[i + 1] !== undefined) text = flags[++i]!;
    else if (flag === "--if-revision" && op !== "show" && /^\d+$/.test(flags[i + 1] ?? "")) profile.ifRevision = Number(flags[++i]);
    else throw new Error(help);
  }
  if (op === "set" || op === "append") {
    if (text === undefined && piped) text = stdin();
    if (text === undefined) throw new Error("Provide the prompt with --file FILE, --text TEXT or - for standard input.");
    profile.text = text;
  }
  return { action: "prompt_" + op, profile, json };
}
export function describePrompt(r: { name: string; mode: string; revision: number; updatedAt?: string; text?: string; base: string | null; effective: string; problem?: string }) {
  const source = r.mode === "replace" ? "owner text replaces the playbook"
    : r.mode === "append" ? "owner text is added to the playbook" : "original playbook";
  return [
    r.name + " · " + source + " · revision " + r.revision + (r.updatedAt ? " · " + r.updatedAt : ""),
    "Playbook file: " + (r.base ?? "none"),
    ...(r.text ? ["", "Owner text:", r.text] : []),
    "", ...(r.problem ? ["Problem: " + r.problem] : ["Effective instructions (applied on the next turn):", r.effective]),
  ].join("\n");
}
export function describeDreaming(d: DreamView) {
  const time = (at: number) => new Date(at).toLocaleString();
  return ["Dreaming is " + (d.on ? "on" : "off") + " in this project" + (d.own === null ? ", like in all projects on this computer without a choice of their own." : ". For all other projects on this computer it is " + (d.all ? "on" : "off") + "."),
    ...(d.on || d.today ? [d.today + (d.today === 1 ? " turn" : " turns") + " in the last 24 hours, at most " + d.each + " for each agent." + (d.last ? " Last one: " + time(d.last) + "." : "")] : []),
    ...(d.waits ? ["Nobody dreams now" + (d.since ? ", since " + time(d.since) : "") + ". " + d.waits + (d.until ? " That ends around " + time(d.until) + "." : "")]
      : d.on ? [(d.next ? "Next turn: " + time(d.next) + ", or earlier if something new waits for an agent." : "The next turn comes when an agent is free and something waits for it."), ...(d.less ? [d.less] : [])] : []),
    "In the last 24 hours agents started " + d.jobs.started + (d.jobs.started === 1 ? " job" : " jobs") + " by themselves, and " + d.jobs.finished + " such " + (d.jobs.finished === 1 ? "job was" : "jobs were") + " finished."].join("\n");
}
const ANSWER_MS = 3000;
async function rpc(cwd: string, body?: unknown, path = "/agents", method = "POST") {
  const d = localDirectory(cwd);
  const response = await fetch(d.base + path, {
    headers: { authorization: "Bearer " + d.token, "content-type": "application/json" },
    ...(body ? { method, body: JSON.stringify(body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(ANSWER_MS),
  });
  const result = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(result.error ?? "Agent host unavailable");
  return result;
}
function offline(error: unknown) {
  return ["NO_AGENT_HOST", "ConnectionRefused", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

/** Whether an agent works in this workspace. No host means no. Anything else that isn't an answer is an error. */
async function working(cwd: string) {
  const unknown = (why: string, next: string) => new Error("Could not check whether agents are working: " + why + ". Nothing was removed. " + next);
  try { localDirectory(cwd); }
  catch (error) {
    if (offline(error)) return false;
    throw unknown("LM can't read " + location(cwd, new Accounts().root), "If no agent host runs here, move that file away and try again.");
  }
  const next = "Try again, or run lm agents stop first. That interrupts active work.";
  let status: unknown;
  try { status = await rpc(cwd); }
  catch (error) {
    if (offline(error)) return false;
    const { name, message } = error as Error;
    throw unknown(name === "TimeoutError" ? "the agent host did not answer within " + ANSWER_MS / 1000 + " seconds" : message.replace(/\.$/, ""), next);
  }
  if (!Array.isArray(status)) throw unknown("the agent host gave an unexpected answer", next);
  return status.some((s) => s.running);
}

/** Whether a host runs in this workspace, however busy it is: it holds the workspace's lock for as long as it lives. */
function hosted(cwd: string) {
  const dir = join(new Accounts().root, "agents", workspaceId(cwd));
  if (!existsSync(dir)) return false;
  try { lockAgentDirectory(dir).close(); }
  catch (error) {
    if (/already running/.test((error as Error).message)) return true;
    throw error;
  }
  return false;
}
/** Asks up to `times` times until the host answers. False when it doesn't, or once over() says to stop asking. */
async function answers(cwd: string, over = () => false, times = 100) {
  for (let i = 0; i < times; i++) {
    await Bun.sleep(100);
    if (await rpc(cwd).catch(() => null)) return true;
    if (over()) break;
  }
  return false;
}

async function stop(cwd: string, installed: boolean) {
  // A launchd KeepAlive job would immediately respawn after a plain RPC.
  if (installed) serviceCommand(cwd, [], "stop");
  else {
    try {
      await rpc(cwd, { action: "stop" });
    } catch (error) {
      if (offline(error)) return "Agent host already stopped.";
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") throw error;
    }
  }
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100);
    try { await rpc(cwd); }
    catch (error) {
      if (offline(error)) return "Agent host stopped.";
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") throw error;
    }
  }
  throw new Error("Host is still stopping. Check agents status.");
}

/** Check the host options before anything is created, then give a new workspace a team the host can run.
 *  Returns the host command. */
export async function prepareHost(cwd: string, args: string[], root = new Accounts().root, accounts?: AccountSource) {
  const argv = hostArgs(args, cwd);
  // The accounts the started host will run turns on: its --mode, --account and --tags apply.
  const store = new Accounts(root);
  await ensureFactory({ root, cwd }, undefined, hostMode(args), accounts ?? (() => runnableAccounts(store, selection(argv, store).route)));
  return argv;
}

async function start(cwd: string, args: string[], installed: boolean) {
  const answered = await rpc(cwd).catch(() => null);
  if (answered || hosted(cwd)) {
    if (args.includes("--parallel-workers")) throw new Error("Restart the agent host to change parallel worker count.");
    if (args.includes("--local-only"))
      throw new Error("Agent host already running. Restart with --local-only to skip the remote connector.");
    if (args.includes("--default-access"))
      throw new Error("Agent host already running. The access default was not changed. Restart the host to apply it.");
    const end = Date.now() + 10_000;
    if (!answered && !await answers(cwd, () => Date.now() > end)) throw new Error("An agent host runs in this workspace but does not answer. Try again in a moment.");
    return "Agent host already running.";
  }
  const argv = installed ? undefined : await prepareHost(cwd, args);
  if (installed) {
    if (args.length) throw new Error("A login service uses its installed options. Use lm agents start without flags.");
    serviceCommand(cwd, [], "start");
  }
  const child = argv && Bun.spawn(argv, {
    cwd,
    env: { ...childEnv(), ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}), ...hostSettings() },
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  child?.unref();
  // On a busy computer a host can need longer than 10 seconds. While its process lives it is starting, so that is no failure.
  if (await answers(cwd, () => !!child && child.exitCode !== null, child ? 600 : 100)) return "Loxomi agent host is running.";
  throw new Error("Host did not become ready. Use lm serve --agents in the foreground for diagnostics.");
}
export async function listAgents(cwd: string, asJson = false, summary = false) {
  const result = await rpc(cwd);
  if (!Array.isArray(result)) throw new Error("Unexpected response from agent host.");
  if (summary) return JSON.stringify(summarizeSwarm(result), null, 2);
  return asJson ? JSON.stringify(result, null, 2) : roster(result);
}
export async function agentsCommand(args: string[]) {
  const cwd = process.cwd();
  const [command = "list", name, ...rest] = args;
  if (command === "--help" || command === "help") {
    console.log(help);
    return;
  }
  if (command === "reset") {
    const { yes } = resetOptions(args.slice(1));
    if (!yes) {
      if (!process.stdin.isTTY)
        throw new Error("Reset requires terminal confirmation. Use lm agents reset --all --yes for noninteractive use.");
      console.log("Reset Loxomi agents in " + JSON.stringify(cwd) + "?");
      console.log("This stops active work, backs up workers, prompts, jobs and webhook keys, and archives all agent chats.");
      console.log("Project files, accounts, permissions, ordinary chats and other workspaces stay in place.");
      if (await ask("Type reset to continue:") !== "reset") {
        console.log("Reset cancelled.");
        return;
      }
    }
    const root = new Accounts().root;
    resetPaths(root, cwd);
    const installed = existsSync(service(cwd, []).path);
    await stop(cwd, installed);
    const result = resetAgents(root, cwd);
    if (result) {
      const count = result.sessions;
      console.log("Archived " + count + (count === 1 ? " agent session." : " agent sessions."));
      console.log("Private backup: " + result.backup);
    } else console.log("No agent state to reset in this workspace.");
    console.log("The next start creates a new software factory. Run lm factory init first only to choose its models.");
    console.log("Start fresh with lm agents start" + (installed ? " using your installed service." : " using your usual options."));
    console.log("Then run lm attach orchestrator.");
    return;
  }
  if (command === "install") {
    if (await rpc(cwd).catch(() => null) || hosted(cwd)) throw new Error("Stop the running foreground or background host first.");
    await prepareHost(cwd, args.slice(1));
    serviceCommand(cwd, args.slice(1), "install");
    if (await answers(cwd)) {
      console.log("Login service installed and ready.");
      listProject(cwd);
      return;
    }
    throw new Error(
      "Login service installed but host readiness could not be verified. Check lm agents status.",
    );
  }
  if (command === "uninstall") {
    if (await working(cwd)) throw new Error("Finish active work before uninstalling.");
    serviceCommand(cwd, [], "uninstall");
    console.log("Login service removed. Agent data is preserved.");
    return;
  }
  if (command === "start" || command === "stop") {
    const installed = existsSync(service(cwd, []).path);
    console.log(command === "start" ? await start(cwd, args.slice(1), installed) : await stop(cwd, installed));
    // The web app shows this project from its next load, also when the host was already running.
    if (command === "start") listProject(cwd);
    return;
  }
  if (command === "list" || command === "status") {
    console.log(await listAgents(cwd, command === "status" || args.includes("--json") || !terminal(), args.includes("--summary")));
    return;
  }
  if (command === "prompt") {
    const request = promptRequest(name, rest, () => readFileSync(0, "utf8"), !process.stdin.isTTY);
    const result = await rpc(cwd, { action: request.action, profile: request.profile });
    console.log(request.json ? JSON.stringify(result, null, 2) : describePrompt(result as Parameters<typeof describePrompt>[0]));
    return;
  }
  if (command === "dreaming") {
    const all = args.includes("--all"), [choice, ...more] = args.slice(1).filter((a) => a !== "--all");
    if (more.length || (choice !== undefined && !["on", "off", ...(all ? [] : ["follow"])].includes(choice)) || (all && !choice)) throw new Error(help);
    const { dreaming } = await rpc(cwd, choice && { [all ? "dreamingAll" : "dreaming"]: choice === "follow" ? null : choice === "on" }, "/agents/settings", "PATCH") as { dreaming?: DreamView };
    if (!dreaming) throw new Error("Agents don't dream on this host. Update LM, or start it with a team and an owner.");
    console.log(describeDreaming(dreaming));
    return;
  }
  if (!name || !["create", "configure", "pause", "resume"].includes(command)) throw new Error(help);
  const profile: Record<string, unknown> = { name };
  if (command === "pause" || command === "resume") {
    if (rest.length) throw new Error(help);
    profile.paused = command === "pause";
  } else
    for (let i = 0; i < rest.length; i += 2) {
      const key = rest[i]!,
        value = rest[i + 1];
      if (!value) throw new Error(help);
      if (key === "--skill")
        profile.instructions = readFileSync(value, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
      else if (key === "--minutes") profile.intervalMinutes = Number(value);
      else if (["--description", "--mode", "--access"].includes(key)) profile[key.slice(2)] = value;
      else throw new Error(help);
    }
  console.log(
    JSON.stringify(
      await rpc(cwd, { action: command === "create" ? "create_agent" : "configure_agent", profile }),
      null,
      2,
    ),
  );
}
