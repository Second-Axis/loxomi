// `lm machines …`. Owner commands (list, add, remove, check, setup, status, projects,
// connect, disconnect) and the helpers LM runs on a remote machine over SSH
// (here, up, down, token) and for itself (daemon). See docs/REMOTE-MACHINES.md.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Accounts } from "../accounts";
import { workspaceId } from "../agentStore";
import { underAgent } from "../underAgent";
import { WebService } from "../webService";
import { Machines, type ConnectHooks } from "./api";
import {
  CLI_EXIT, LOCAL_MACHINE_ID, type ConnectionEvent, type ConnectUi, type MachineError, type MachinePrompt, type MachineView, type ProjectView,
  type RemoteCheck, type SshKey,
} from "./contract";
import { Link } from "./link";
import { knownPaths, localProjects, registrations } from "./projects";
import { codeOf, failure, MachineFailure, MachineStore } from "./store";

const MAIN = resolve(import.meta.dir, "../main.ts");
export const USAGE = [
  "lm machines list | status [NAME]                 saved SSH machines and This Mac, with state and projects",
  "lm machines hosts                                the Host entries in ~/.ssh/config (and its Include files) to pick from",
  "lm machines add TARGET [--name NAME] [--identity-file KEY] [--jump JUMP] [--write-ssh-config]",
  "                                                 TARGET: an ~/.ssh/config Host alias or user@host[:port]",
  "lm machines edit NAME [--name NEW] [--target TARGET] [--identity-file KEY | --no-identity-file] [--jump JUMP | --no-jump]",
  "lm machines remove NAME",
  "lm machines test NAME                            connect (asking for a password or host key if needed), check, detach",
  "lm machines check NAME                           read-only probe of what the machine has",
  "lm machines setup NAME [--yes]                   install or update LM there (asks first)",
  "lm machines connect NAME PATH [--setup] [--ui local|none|remote] [--port N] [--stop-remote-on-exit]",
  "                                                 open a project there in LM's web app; Ctrl-C detaches",
  "lm machines projects NAME                        every LM project on that machine",
  "lm machines disconnect NAME [--stop-remote]",
  "lm machines keys                                 this Mac's SSH keys (public parts)",
  "lm machines key-create [--yes]                   create LM's own key, ~/.ssh/lm_ed25519 (asks first)",
  "lm machines key-install NAME [--key KEY | --create] [--yes]   set up key login on the machine",
  "lm machines trust NAME [--fingerprint F] [--yes] record an unknown host key you checked",
  "lm machines replace-host-key NAME --fingerprint F [--yes]     replace a changed host key you checked",
  "Every command takes --json. With --json --interactive, ssh's questions are prompt events and answers",
  "are read from stdin (see contract.ts). In a terminal, LM asks there. LM_SSH_CONFIG=FILE uses another ssh config (tests).",
].join("\n");

const toError = (e: unknown): MachineError => ({
  code: e instanceof MachineFailure ? e.code : codeOf(e),
  message: e instanceof Error ? e.message : String(e),
  at: new Date().toISOString(),
});

interface Flags { json: boolean; values: Map<string, string>; bools: Set<string>; words: string[] }
function parse(args: string[], valued: string[], bools: string[]): Flags {
  const f: Flags = { json: false, values: new Map(), bools: new Set(), words: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") f.json = true;
    else if (valued.includes(a)) {
      const v = args[++i];
      if (v === undefined) throw Object.assign(new Error("Missing value for " + a), { usage: true });
      if (a === "--path") f.values.set(a + ":" + i, v); else f.values.set(a, v);
    } else if (bools.includes(a)) f.bools.add(a);
    else if (a.startsWith("--")) throw Object.assign(new Error("Unknown option " + a), { usage: true });
    else f.words.push(a);
  }
  return f;
}

// ------------------------------------------------------------------ human output

function line(view: MachineView): string {
  const where = view.kind === "local" ? "this Mac" : view.target ?? "";
  const parts = [view.name + " (" + view.id + ")", where, view.state];
  if (view.setupNeeded) parts.push("setup needed");
  const head = parts.join(" · ") + "\n  " + view.detail + (view.lastError && view.state !== "connected" ? "\n  last error: " + view.lastError.code + " · " + view.lastError.message : "");
  const open = (view.open ?? []).map((o) => "\n  open: " + o.project.path + (o.url ? " → " + o.url : "")).join("");
  const projects = view.projects ? view.projects.map((p) => "\n  " + projectLine(p)).join("") : "";
  return head + open + projects;
}
function projectLine(p: ProjectView): string {
  const s = p.status;
  return "• " + p.name + (p.path ? " " + p.path : "") + " · " + (p.online ? "online" : "offline") +
    (s ? " · " + s.working + " working · " + s.needsYou + " need you" + (s.openTasks !== null ? " · " + s.openTasks + " open tasks" : "") : "");
}
function checkText(c: RemoteCheck): string {
  const t = c.tools;
  return [
    c.machine + " · " + c.os + " " + c.arch + " · home " + c.home,
    "bun " + (t.bun ?? "missing") + " · node " + (t.node ?? "missing") + " · npm " + (t.npm ?? "missing") + " · tar " + (t.tar ? "yes" : "no") + " · curl " + (t.curl ? "yes" : "no") + " · unzip " + (t.unzip ? "yes" : "no"),
    "LM installed: " + (c.lm.installedCommit?.slice(0, 12) ?? "no") + " · this Mac: " + c.lm.localCommit.slice(0, 12) + (c.lm.current ? " (current)" : ""),
    ...(c.blockers.length ? ["Cannot set up until fixed:", ...c.blockers.map((b) => "  - " + b.message)] : []),
    ...(c.steps.length ? ["Setup would:", ...c.steps.map((s, i) => "  " + (i + 1) + ". " + s.description)] : ["Nothing to set up."]),
  ].join("\n");
}
function eventText(e: ConnectionEvent): string | undefined {
  switch (e.type) {
    case "step": return e.status === "running" ? undefined : "step " + e.step + " · " + e.status + (e.detail ? " · " + e.detail : "");
    case "key-login": return e.status === "running" ? "setting up key login…" : "key login · " + e.status + (e.key ? " · " + e.key.path : "") + (e.detail ? " · " + e.detail : "");
    case "state": return e.state + " · " + e.detail;
    case "setup": return "setup " + e.step + " · " + e.status + (e.detail ? " · " + e.detail : "");
    case "ready": return "ready · " + e.open.project.path + (e.open.url ? " → " + e.open.url : "");
    case "error": return (e.fatal ? "error · " : "warning · ") + e.error.code + " · " + e.error.message;
    case "closed": return "closed" + (e.stoppedRemote ? " · remote LM stopped" : "");
    default: return undefined;
  }
}

async function confirm(question: string, yes = false): Promise<boolean> {
  const { ask } = await import("../input");
  const answer = (await ask(question + (yes ? " [Y/n]" : " [y/N]"))).trim();
  return yes ? !/^n(o)?$/i.test(answer) : /^y(es)?$/i.test(answer);
}

// ------------------------------------------------------------------ answering ssh's questions (task 120)

/** A line typed with no echo, for a password or passphrase. null on Ctrl-C or Ctrl-D. Never stored. */
function askHidden(question: string): Promise<string | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode?.(true);
    stdin.resume();
    let buffer = "";
    const done = (value: string | null) => {
      stdin.off("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      process.stdout.write("\n");
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done(buffer);
        if (ch === "\u0003" || ch === "\u0004") return done(null);
        if (ch === "\u007f" || ch === "\b") buffer = buffer.slice(0, -1);
        else if (ch >= " ") buffer += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** The terminal answers ssh's questions: a host key after showing its fingerprint, secrets with no echo. */
async function askInTerminal(p: MachinePrompt): Promise<{ trust?: true; secret?: string } | null> {
  if (p.kind === "host-key") {
    console.log("\nLM hasn't seen " + p.host + " before. Its " + (p.keyType ?? "") + " host key fingerprint is\n  " + p.fingerprint +
      "\nCompare it with the one the machine's owner gives you (on the machine: ssh-keygen -lf /etc/ssh/ssh_host_" + (p.keyType ?? "ed25519").toLowerCase() + "_key.pub).");
    return await confirm("Trust this key and connect?") ? { trust: true } : null;
  }
  const label = p.kind === "passphrase" ? "Passphrase for " + (p.keyFile ?? "your key") : p.kind === "password" ? "Password for " + p.host : p.text;
  const secret = await askHidden((p.retry ? "That didn't work. " : "") + label.replace(/:?\s*$/, "") + ": ");
  return secret === null ? null : { secret };
}

/**
 * JSON mode with --interactive: PromptAnswer lines on stdin (contract.ts). Each line is parsed and
 * dispatched, never echoed or logged. End of stdin cancels open questions and calls onEnd.
 */
class StdinAnswers {
  private waiting = new Map<string, (a: { trust?: true; secret?: string } | null) => void>();
  private setupWaiter: ((yes: boolean) => void) | undefined;
  private ended = false;
  onInstallKey: ((o: { key?: string; create?: true }) => void) | undefined;
  private endListeners: (() => void)[] = [];
  constructor() {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) this.take(line);
      }
    });
    const end = () => {
      if (this.ended) return;
      this.ended = true;
      for (const w of this.waiting.values()) w(null);
      this.waiting.clear();
      this.setupWaiter?.(false);
      for (const l of this.endListeners) l();
    };
    process.stdin.on("end", end);
    process.stdin.on("close", end);
    process.stdin.resume();
  }
  private take(line: string) {
    let m: Record<string, unknown>;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== "object") return;
    if ((m.type === "answer" || m.type === "cancel") && typeof m.id === "string") {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.type === "cancel") w(null);
      else w(m.trust === true ? { trust: true } : typeof m.secret === "string" ? { secret: m.secret } : null);
    } else if (m.type === "setup" && this.setupWaiter) {
      const w = this.setupWaiter;
      this.setupWaiter = undefined;
      w(m.confirm === true);
    } else if (m.type === "install-key") {
      this.onInstallKey?.({ ...(typeof m.key === "string" ? { key: m.key } : {}), ...(m.create === true ? { create: true as const } : {}) });
    }
  }
  prompt = (p: MachinePrompt) => this.ended ? Promise.resolve(null) : new Promise<{ trust?: true; secret?: string } | null>((resolve) => this.waiting.set(p.id, resolve));
  closed = (id: string) => { const w = this.waiting.get(id); if (w) { this.waiting.delete(id); w(null); } };
  setup = () => this.ended ? Promise.resolve(false) : new Promise<boolean>((resolve) => { this.setupWaiter = resolve; });
  onEnd(listener: () => void) { if (this.ended) listener(); else this.endListeners.push(listener); }
}

/** Who answers ssh's questions for this command: stdin lines (--json --interactive), the terminal, or no one. */
function answerer(flags: Flags): { hooks: Pick<ConnectHooks, "onPrompt" | "onPromptClosed">; stdin?: StdinAnswers } {
  if (flags.json && flags.bools.has("--interactive")) {
    const stdin = new StdinAnswers();
    return { hooks: { onPrompt: stdin.prompt, onPromptClosed: stdin.closed }, stdin };
  }
  if (!flags.json && process.stdin.isTTY) return { hooks: { onPrompt: askInTerminal } };
  return { hooks: {} };
}

/** In a terminal, after a password login: offer key login and install the chosen or a new key. */
async function offerKeyLoginInTerminal(api: Machines, machine: string, keys: SshKey[], suggested: string | null) {
  console.log("\nThis login used a password. With key login, LM won't need it next time.");
  if (!(await confirm("Set up key login now?", true))) return;
  let choice: { key?: string; create?: true } | undefined;
  const pick = keys.find((k) => k.path === suggested);
  if (pick && await confirm("Use your key " + pick.path + " (" + pick.type + " " + pick.fingerprint + ")?", true)) choice = { key: pick.path };
  else if (await confirm("Create LM's own key at ~/.ssh/lm_ed25519 and use it?", true)) choice = { create: true };
  if (!choice) return;
  try {
    const r = await api.keyInstall(machine, choice);
    console.log(r.verified ? "Key login is set up with " + r.key.path + "." : "The key was added, but a key-only test login didn't work yet.");
  } catch (e) { console.log("Key login wasn't set up: " + toError(e).message); }
}

// ------------------------------------------------------------------ command

export async function machinesCommand(args: string[], root = new Accounts().root): Promise<number> {
  const [sub = "list", ...rest] = args;
  let flags: Flags;
  try {
    flags = parse(rest, ["--name", "--port", "--path", "--identity-file", "--jump", "--target", "--ui", "--key", "--fingerprint"],
      ["--setup", "--yes", "--stop-remote", "--stop-remote-on-exit", "--pin", "--web", "--start", "--interactive", "--write-ssh-config",
        "--no-identity-file", "--no-jump", "--create", "--no-web"]);
  } catch (e) {
    console.error((e as Error).message + "\n" + USAGE);
    return CLI_EXIT.usage;
  }
  const out = (value: unknown, human: string) => console.log(flags.json ? JSON.stringify(value) : human);
  const fail = (e: unknown, exit: number = CLI_EXIT.error) => {
    const error = (e as { error?: MachineError }).error ?? toError(e);
    if (flags.json) console.log(JSON.stringify({ ok: false, error }));
    else console.error("error: " + error.code + " · " + error.message);
    return exit;
  };
  const api = new Machines(root);
  const one = (n: number) => {
    if (flags.words.length !== n) throw Object.assign(new Error("usage"), { usage: true });
  };
  try {
    switch (sub) {
      case "list": case "status": {
        if (flags.words.length > 1) one(1);
        const machines = await api.list(flags.words[0] ? { machine: flags.words[0] } : {});
        out({ ok: true, machines }, machines.map(line).join("\n\n"));
        return 0;
      }
      case "add": {
        one(1);
        const name = flags.values.get("--name"), identityFile = flags.values.get("--identity-file"), proxyJump = flags.values.get("--jump");
        const machine = await api.add(flags.words[0]!, {
          ...(name ? { name } : {}), ...(identityFile ? { identityFile } : {}), ...(proxyJump ? { proxyJump } : {}),
          ...(flags.bools.has("--write-ssh-config") ? { writeSshConfig: true } : {}),
        });
        out({ ok: true, machine }, "Added " + machine.name + " (" + machine.id + ") · " + machine.target +
          (machine.ssh?.sshConfigHost ? "\nAdded Host " + machine.ssh.sshConfigHost + " to your ssh config (a backup is beside it)." : "") +
          "\nConnect with: lm machines connect " + machine.id + " /path/to/project");
        return 0;
      }
      case "edit": {
        one(1);
        const v = (k: string) => flags.values.get(k);
        const patch = {
          ...(v("--name") !== undefined ? { name: v("--name")! } : {}), ...(v("--target") !== undefined ? { target: v("--target")! } : {}),
          ...(flags.bools.has("--no-identity-file") ? { identityFile: null } : v("--identity-file") !== undefined ? { identityFile: v("--identity-file")! } : {}),
          ...(flags.bools.has("--no-jump") ? { proxyJump: null } : v("--jump") !== undefined ? { proxyJump: v("--jump")! } : {}),
        };
        if (!Object.keys(patch).length) throw Object.assign(new Error("usage"), { usage: true });
        const machine = await api.edit(flags.words[0]!, patch);
        out({ ok: true, machine }, "Saved " + machine.name + " (" + machine.id + ") · " + machine.target);
        return 0;
      }
      case "hosts": {
        one(0);
        const hosts = api.hosts();
        out({ ok: true, hosts }, hosts.length ? hosts.map((h) => h.alias + " · " + (h.user ? h.user + "@" : "") + h.hostName + (h.port && h.port !== 22 ? ":" + h.port : "") +
          (h.saved ? " · saved as " + h.saved : "")).join("\n") : "No Host entries in your ssh config.");
        return 0;
      }
      case "keys": {
        one(0);
        const { keys, suggested } = api.keys();
        out({ ok: true, keys, suggested }, keys.length ? keys.map((k) => (k.path === suggested ? "* " : "  ") + k.path + " · " + k.type + " " + k.fingerprint +
          (k.encrypted ? " · passphrase" : "") + "\n    " + k.publicKey).join("\n") : "No SSH keys in ~/.ssh. Create LM's own with: lm machines key-create");
        return 0;
      }
      case "key-create": {
        one(0);
        if (!flags.bools.has("--yes")) {
          if (flags.json || !process.stdin.isTTY) throw failure("invalid_request", "Creating a key changes ~/.ssh. Pass --yes to confirm.");
          if (!(await confirm("Create LM's own SSH key at ~/.ssh/lm_ed25519 (ed25519, no passphrase)?"))) { console.log("Cancelled."); return CLI_EXIT.error; }
        }
        const key = api.keyCreate();
        out({ ok: true, key }, "Key " + key.path + " · " + key.fingerprint + "\n" + key.publicKey);
        return 0;
      }
      case "key-install": {
        one(1);
        const key = flags.values.get("--key"), create = flags.bools.has("--create");
        if (!key === !create) throw Object.assign(new Error("usage"), { usage: true });
        if (!flags.bools.has("--yes")) {
          if (flags.json || !process.stdin.isTTY) throw failure("invalid_request", "This adds a key to ~/.ssh/authorized_keys on the machine. Pass --yes to confirm.");
          if (!(await confirm("Add " + (create ? "LM's own key" : key) + " to ~/.ssh/authorized_keys on " + flags.words[0] + "?"))) { console.log("Cancelled."); return CLI_EXIT.error; }
        }
        const { hooks, stdin } = answerer(flags);
        const r = await api.keyInstall(flags.words[0]!, create ? { create: true } : { key: key! }, { ...hooks, onEvent: (e) => emitEvent(flags, e) });
        out({ ok: true, ...r }, r.verified ? "Key login is set up with " + r.key.path + "." : "The key was added, but a key-only test login didn't work.");
        stdin && process.stdin.pause();
        return 0;
      }
      case "test": {
        one(1);
        const { hooks, stdin } = answerer(flags);
        const test = await api.test(flags.words[0]!, { ...hooks, onEvent: (e) => emitEvent(flags, e) });
        out({ ok: true, test }, test.state === "connected" ? "Connected" + (test.login ? " (" + test.login + " login)" : "") + ". " + (test.check ? checkText(test.check) : "")
          : test.state === "setup-required" ? "Reached the machine. LM isn't set up there yet.\n" + (test.check ? checkText(test.check) : "")
          : "error · " + test.error?.code + " · " + test.error?.message);
        stdin && process.stdin.pause();
        return 0;
      }
      case "trust": case "replace-host-key": {
        one(1);
        const fingerprint = flags.values.get("--fingerprint");
        if (sub === "replace-host-key" && !fingerprint) throw Object.assign(new Error("usage"), { usage: true });
        const offered = await api.hostKey(flags.words[0]!);
        if (!fingerprint || !flags.bools.has("--yes")) {
          if (flags.json || !process.stdin.isTTY) { out({ ok: true, hostKey: offered, trusted: false }, ""); return 0; }
          console.log(flags.words[0] + " offers this " + offered.keyType + " host key:\n  " + offered.fingerprint);
          if (fingerprint && fingerprint !== offered.fingerprint) throw failure("host_key_changed", "That isn't the key the machine offers now. Nothing was changed.");
          if (!(await confirm(sub === "trust" ? "Trust it?" : "Replace the saved key with it? (known_hosts is backed up first)"))) { console.log("Nothing was changed."); return CLI_EXIT.error; }
        }
        const want = fingerprint ?? offered.fingerprint;
        if (sub === "trust") {
          const hostKey = await api.trust(flags.words[0]!, want);
          out({ ok: true, hostKey, trusted: true }, "Trusted " + hostKey.fingerprint + " for " + hostKey.host + ".");
        } else {
          const r = await api.replaceHostKey(flags.words[0]!, want);
          out({ ok: true, ...r, trusted: true }, "Replaced the saved key for " + r.hostKey.host + " with " + r.hostKey.fingerprint + "." + (r.backup ? " Backup: " + r.backup : ""));
        }
        return 0;
      }
      case "remove": {
        one(1);
        const r = await api.remove(flags.words[0]!);
        out({ ok: true, ...r }, "Removed " + r.removed + ". Nothing on the remote was changed.");
        return 0;
      }
      case "check": {
        one(1);
        const check = await api.check(flags.words[0]!);
        out({ ok: true, check }, checkText(check));
        return 0;
      }
      case "setup": {
        one(1);
        const check = await api.check(flags.words[0]!);
        if (!check.steps.length && check.ready) { out({ ok: true, check }, checkText(check)); return 0; }
        if (!flags.json) console.log(checkText(check));
        if (check.blockers.length) throw failure(check.blockers[0]!.code, check.blockers.map((b) => b.message).join(" "));
        if (!flags.bools.has("--yes")) {
          if (flags.json || !process.stdin.isTTY) throw failure("setup_required", "Setup changes the remote machine. Pass --yes to confirm.");
          if (!(await confirm("Run this setup on " + check.machine + "?"))) { console.log("Setup cancelled."); return CLI_EXIT.setupRequired; }
        }
        const { hooks, stdin } = answerer(flags);
        const after = await api.setup(flags.words[0]!, true, (e) => emitEvent(flags, e, true), hooks);
        stdin && process.stdin.pause();
        out({ ok: true, check: after }, "LM is set up on " + after.machine + ".");
        return 0;
      }
      case "projects": {
        one(1);
        const projects = await api.projects(flags.words[0]!);
        out({ ok: true, projects }, projects.length ? projects.map(projectLine).join("\n") : "No LM projects on " + flags.words[0] + ".");
        return 0;
      }
      case "disconnect": {
        one(1);
        const stop = flags.bools.has("--stop-remote");
        const { hooks, stdin } = answerer(flags);
        const { stoppedRemote } = await api.disconnect(flags.words[0]!, { stopRemote: stop }, hooks);
        stdin && process.stdin.pause();
        const [machine] = await api.list({ machine: flags.words[0]!, projects: false });
        out({ ok: true, machine, stoppedRemote }, "Disconnected " + machine!.name
          + (!stop ? "; remote work keeps running." : stoppedRemote ? "; the remote LM was stopped." : "; no LM was running there."));
        return 0;
      }
      case "connect": return await connect(api, flags);
      // ---------------------------------------------- helpers LM runs on the remote
      case "here": {
        const paths = [...flags.values].filter(([k]) => k.startsWith("--path:")).map(([, v]) => v);
        out({ ok: true, projects: await localProjects(root, LOCAL_MACHINE_ID, paths) }, "");
        return 0;
      }
      case "up": { one(1); out({ ok: true, ...await up(root, flags.words[0]!, !flags.bools.has("--no-web")) }, ""); return 0; }
      case "down": { one(1); out({ ok: true, ...await down(root, flags.words[0]!, flags.bools.has("--web")) }, ""); return 0; }
      case "token": { one(1); out({ ok: true, ...await token(root, flags.words[0]!, flags.bools.has("--start")) }, ""); return 0; }
      case "daemon": { one(1); return await daemon(root, flags); }
      default:
        console.error(USAGE);
        return CLI_EXIT.usage;
    }
  } catch (e) {
    if ((e as { usage?: boolean }).usage) { console.error(USAGE); return CLI_EXIT.usage; }
    return fail(e);
  }
}

function emitEvent(flags: Flags, e: ConnectionEvent, always = false) {
  if (e.type === "prompt" || e.type === "prompt-closed") { if (flags.json) console.log(JSON.stringify(e)); return; }
  if (flags.json) { if (always || flags.bools.has("--interactive")) console.log(JSON.stringify(e)); return; }
  const t = eventText(e);
  if (t) console.log(t);
}

async function connect(api: Machines, flags: Flags): Promise<number> {
  if (flags.words.length !== 2) { console.error(USAGE); return CLI_EXIT.usage; }
  const [name, path] = flags.words as [string, string];
  let shownSetup = false, closedShown = false, opened = false;
  let offer: { keys: SshKey[]; suggested: string | null } | undefined;
  let lastError = "";
  const print = (e: ConnectionEvent) => {
    if (e.type === "setup-required") { if (shownSetup) return; shownSetup = true; }
    // The link reports a fatal error, and the failed connect reports the same one again: print it once.
    if (e.type === "error") { const key = e.error.code + e.error.at; if (key === lastError) return; lastError = key; }
    if (e.type === "closed") { if (closedShown) return; closedShown = true; }
    if (e.type === "key-login-offer") offer = { keys: e.keys, suggested: e.suggested };
    if (flags.json) console.log(JSON.stringify(e));
    // In a terminal, the summary below replaces the last progress lines; they'd interrupt the key-login question.
    else if (opened && (e.type === "step" || e.type === "ready")) return;
    else if (e.type !== "prompt" && e.type !== "prompt-closed") { const t = eventText(e); if (t) console.log(t); }
  };
  const port = flags.values.get("--port");
  if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535)) {
    console.error("--port must be 1024 to 65535.");
    return CLI_EXIT.usage;
  }
  const ui = flags.values.get("--ui") ?? "local";
  if (!["local", "none", "remote"].includes(ui)) { console.error("--ui must be local, none or remote."); return CLI_EXIT.usage; }
  const machineId = (() => { try { return api.store.get(name).id; } catch { return name; } })();
  const { hooks, stdin } = answerer(flags);
  // After a password login, the caller may ask for key login at any time (desktop app: stdin line).
  if (stdin) stdin.onInstallKey = (o) => { void api.keyInstall(machineId, o).catch(() => undefined); };
  let conn;
  try {
    conn = await api.connect(name, path, { ...(flags.bools.has("--setup") ? { setup: true } : {}), ...(port ? { localPort: Number(port) } : {}), ui: ui as ConnectUi }, {
      onEvent: print, ...hooks,
      ...(stdin ? { confirmSetup: () => stdin.setup() } : !flags.json && process.stdin.isTTY ? {
        confirmSetup: async (check: RemoteCheck) => { console.log(checkText(check)); return confirm("Set up LM on this machine now?"); },
      } : {}),
    });
  } catch (e) {
    const error = (e as { error?: MachineError }).error ?? toError(e);
    const check = (e as { check?: RemoteCheck }).check;
    if (error.code === "setup_required" && check && flags.json) print({ type: "setup-required", machine: machineId, check });
    print({ type: "error", machine: machineId, error, fatal: true });
    return error.code === "setup_required" ? CLI_EXIT.setupRequired : CLI_EXIT.error;
  }
  if (!flags.json) {
    opened = true;
    const where = ui === "local" ? "\nOpen " + conn.url + " (LM's web app on this Mac lists it; lm web open signs a browser in)"
      : ui === "remote" ? "\nOpen " + conn.url : "";
    console.log(where + "\nCtrl-C detaches" + (flags.bools.has("--stop-remote-on-exit") ? " and stops the remote LM." : "; remote work keeps running."));
    if (offer && process.stdin.isTTY) await offerKeyLoginInTerminal(api, machineId, offer.keys, offer.suggested);
  }
  const reason = await new Promise<"signal" | "stdin" | "requested">((done) => {
    process.once("SIGINT", () => done("signal"));
    process.once("SIGTERM", () => done("signal"));
    if (stdin) stdin.onEnd(() => done("stdin"));
    else if (!process.stdin.isTTY) {
      process.stdin.on("end", () => done("stdin"));
      process.stdin.on("close", () => done("stdin"));
      process.stdin.resume();
    }
    conn.on((e) => { if (e.type === "state" && e.state === "disconnected") done("requested"); });
  });
  const stopRemote = flags.bools.has("--stop-remote-on-exit");
  const closed = await conn.close({ stopRemote }).catch(() => undefined);
  print({ type: "closed", machine: conn.machine.id, reason, stoppedRemote: closed?.stoppedRemote === true });
  process.stdin.pause();
  return CLI_EXIT.ok;
}

async function daemon(root: string, flags: Flags): Promise<number> {
  const record = new MachineStore(root).get(flags.words[0]!);
  const link = new Link({
    root, record, setup: flags.bools.has("--setup"), pin: flags.bools.has("--pin"),
    interactive: flags.bools.has("--interactive"), remoteUi: flags.values.get("--ui") === "remote",
    log: (text) => console.error(new Date().toISOString() + " " + record.id + " " + text),
  });
  if (!(await link.start())) return 0;
  process.on("SIGTERM", () => void link.shutdown(false, "Stopped."));
  process.on("SIGINT", () => void link.shutdown(false, "Stopped."));
  process.on("SIGHUP", () => {});
  await link.finished;
  return 0;
}

// ------------------------------------------------------------------ remote helpers

async function hostAnswers(root: string, id: string): Promise<boolean> {
  const reg = registrations(root).find((r) => r.id === id);
  if (!reg) return false;
  try {
    const r = await fetch(reg.base + "/agents", { headers: { authorization: "Bearer " + reg.token }, signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

function lmSelf(args: string[], cwd: string) {
  const r = Bun.spawnSync([process.execPath, "--no-env-file", MAIN, ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: process.env });
  return { code: r.exitCode, text: (r.stdout.toString() + r.stderr.toString()).trim() };
}

/** Starts or attaches to the LM host, and with web (before task 120's --no-web, always) the web UI, for one project on this machine. */
export async function up(root: string, raw: string, withWeb = true) {
  const path = resolve(raw);
  if (!existsSync(path) || !statSync(path).isDirectory()) throw failure("project_missing", path + " is not a directory on this machine.");
  const id = workspaceId(path);
  if (!(await hostAnswers(root, id))) {
    const r = lmSelf(["agents", "start", "--local-only"], path);
    if (r.code !== 0 && !(await hostAnswers(root, id)))
      throw failure("host_failed", "lm agents start failed: " + r.text.split("\n").slice(-3).join(" ").slice(0, 400));
  }
  const project = { id, path, name: basename(path) || path };
  if (!withWeb) return { project, web: null };
  const service = new WebService({ root: path }), web = await service.run("start");
  // For the browser at the other end of the SSH connection (link.ts): opens this page once, within two minutes. Never for an agent here.
  const code = web.ok && !(service.owners && underAgent()) ? { code: service.keys.code(service.port) } : {};
  return { project, web: { ok: web.ok, state: web.state, detail: web.detail, ...code } };
}

/** Stops the LM host for one project, and with web the shared web UI. */
export async function down(root: string, raw: string, web: boolean) {
  const path = resolve(raw);
  const stopped = { host: false, web: false };
  if (existsSync(path)) {
    if (await hostAnswers(root, workspaceId(path))) stopped.host = lmSelf(["agents", "stop"], path).code === 0;
    // Only a stop that ended something counts: "Already stopped." is ok but changes nothing.
    if (web) { const r = await new WebService({ root: path }).run("stop"); stopped.web = r.ok && r.changed; }
  }
  return { stopped };
}

/**
 * The loopback base and owner token of one project's host, for this machine's owner over SSH only.
 * With start, a project LM knows (its last registration or the web app's list) whose host is not
 * running is started first, so a remote client can reach any listed project.
 */
export async function token(root: string, id: string, start = false) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw failure("invalid_request", "Unknown project.");
  if (!(await hostAnswers(root, id))) {
    const reg = registrations(root).find((r) => r.id === id);
    const path = reg?.root ?? knownPaths(root).get(id)?.path;
    if (!start || !path || !existsSync(path)) throw failure("host_failed", "The LM host for that project is not running on this machine.");
    const r = lmSelf(["agents", "start", "--local-only"], path);
    if (!(await hostAnswers(root, id))) throw failure("host_failed", "lm agents start failed: " + r.text.split("\n").slice(-2).join(" ").slice(0, 300));
  }
  const reg = registrations(root).find((r) => r.id === id)!;
  return { base: reg.base, token: reg.token };
}

export const _test = { parse, checkText, readFileSync };
