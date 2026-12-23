// The system ssh client, always with the owner's own config, keys and agent. Host keys are always
// verified: LM never passes StrictHostKeyChecking, so the owner's config (default "ask") decides.
// LM_SSH_CONFIG points every call at another config file (tests only).
//
// Two modes (task 120):
//   - BatchMode (every command, forward and control call, and any master without an answerer):
//     ssh never asks anything, so an unknown key is host_key_unknown and a needed password auth_failed.
//   - Interactive master: BatchMode=no with SSH_ASKPASS set to LM's helper (askpass.ts) and
//     SSH_ASKPASS_REQUIRE=force, so ssh's questions go to the machine's link and on to the owner.
//     Only the master authenticates; everything else multiplexes over it.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { privateDir } from "../accounts";
import type { HostKeyChange, MachineError, MachineErrorCode, MachineFix, MachineRecord, RemoteExec } from "./contract";
import { failure } from "./store";

export function sshBinary(): string {
  for (const path of ["/usr/bin/ssh", "/usr/local/bin/ssh", "/opt/homebrew/bin/ssh"]) if (existsSync(path)) return path;
  const found = Bun.which("ssh");
  if (!found) throw failure("ssh_missing", "No ssh client was found. Install OpenSSH.");
  return found;
}
export function sshKeygen(): string {
  for (const path of ["/usr/bin/ssh-keygen", "/usr/local/bin/ssh-keygen", "/opt/homebrew/bin/ssh-keygen"]) if (existsSync(path)) return path;
  const found = Bun.which("ssh-keygen");
  if (!found) throw failure("ssh_missing", "No ssh-keygen was found. Install OpenSSH.");
  return found;
}

/** POSIX single quoting for one remote shell word. */
export const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";

/** The destination and the per-machine options (identity file, jump host), after the shared options. */
function destination(record: MachineRecord): string[] {
  const args: string[] = [];
  const o = record.ssh;
  if (o?.identityFile) args.push("-o", "IdentityFile=" + o.identityFile);
  if (o?.proxyJump) args.push("-J", o.proxyJump);
  const a = record.address;
  if (a.kind === "address") {
    if (a.port) args.push("-p", String(a.port));
    if (a.user) args.push("-l", a.user);
  }
  // parseTarget never yields a leading "-", and "--" ends option parsing anyway.
  args.push("--", a.kind === "alias" ? a.alias : a.host);
  return args;
}

/** Options shared by every call, then the destination. Nothing here can weaken host-key checks. */
export function sshArgs(record: MachineRecord, controlPath: string, extra: string[] = [], o: { interactive?: boolean } = {}): string[] {
  const args: string[] = [];
  const config = process.env.LM_SSH_CONFIG;
  if (config) args.push("-F", config);
  args.push(
    "-o", o.interactive ? "BatchMode=no" : "BatchMode=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=3",
    "-o", "ControlPath=" + controlPath,
    ...extra,
  );
  return [...args, ...destination(record)];
}

// ------------------------------------------------------------------ askpass

/** The askpass wrapper ssh runs: a two-line sh script under the private run directory. */
export function askpassProgram(root: string): string {
  const dir = privateDir(join(privateDir(join(root, "machines")), "run"));
  const path = join(dir, "askpass.sh");
  const helper = resolve(import.meta.dir, "askpass.ts");
  const body = "#!/bin/sh\nexec " + quote(process.execPath) + " --no-env-file " + quote(helper) + " \"$@\"\n";
  let current = "";
  try { current = readFileSync(path, "utf8"); } catch { /* first use */ }
  if (current !== body) writeText(path, body, 0o700);
  return path;
}

/** Writes a text file atomically with the given mode. */
export function writeText(path: string, text: string, mode = 0o600) {
  const tmp = path + "." + crypto.randomUUID();
  writeFileSync(tmp, text, { mode, flag: "wx" });
  renameSync(tmp, path);
}

/** Environment for an interactive ssh: its questions go to the link listening on `sock`. */
export function askpassEnv(root: string, sock: string): Record<string, string> {
  return { ...env(), SSH_ASKPASS: askpassProgram(root), SSH_ASKPASS_REQUIRE: "force", LM_ASKPASS_SOCK: sock };
}

/** The inherited environment without any askpass setting of the owner's (ours replaces it). */
export function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(SSH_ASKPASS|SSH_ASKPASS_REQUIRE|LM_ASKPASS_\w+)$/.test(k)) out[k] = v;
  return out;
}

// ------------------------------------------------------------------ errors

export interface Classified { code: MachineErrorCode; message: string; fix?: MachineFix; command?: string }

/** ssh's own words, mapped to a contract code, a plain message and the in-app fix. */
export function classify(stderr: string): Classified {
  const text = stderr.replace(/\r/g, "");
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(text))
    return { code: "host_key_changed", fix: "replace-host-key",
      message: "This machine's host key has changed since LM last connected. That can mean the machine was reinstalled, or that someone is intercepting the connection. LM won't connect until you compare the fingerprints and choose to replace the saved key." };
  if (/Host key verification failed|No .* host key is known|host key is not known/i.test(text))
    return { code: "host_key_unknown", fix: "trust-host-key",
      message: "LM hasn't seen this machine's host key before. Check its fingerprint and trust it to connect." };
  if (/Permission denied|Too many authentication failures|no mutual signature/i.test(text))
    return { code: "auth_failed", fix: "retry",
      message: "The machine refused the login. Connect again to enter the password, or set up key login." };
  if (/Could not resolve hostname/i.test(text))
    return { code: "unreachable", fix: "edit-machine", message: "LM couldn't find a computer by that name. Check the address." };
  if (/Connection refused/i.test(text))
    return { code: "unreachable", fix: "retry", message: "The computer answered but isn't accepting SSH connections on that port. Check that SSH (Remote Login) is on and the port is right." };
  if (/timed out|No route to host|Network is unreachable|Host is down/i.test(text))
    return { code: "unreachable", fix: "retry", message: "LM couldn't reach the computer. Check that it's on and on the network, and that the address is right." };
  if (/Connection closed by|Connection reset|kex_exchange_identification|Broken pipe/i.test(text))
    return { code: "unreachable", fix: "retry", message: "The connection was closed before LM could log in. Try again; if it keeps happening, check the machine's SSH server." };
  return { code: "ssh_failed", fix: "retry", message: "ssh failed: " + (lastLine(text) || "no detail") };
}
const lastLine = (text: string) => text.trim().split("\n").filter((l) => !/^Warning: Permanently added|^Pseudo-terminal/.test(l)).pop()?.slice(0, 300) ?? "";

/** A contract error from a classification. */
export function machineError(c: Classified, extra: Partial<MachineError> = {}): MachineError {
  return { code: c.code, message: c.message, at: new Date().toISOString(), ...(c.fix ? { fix: c.fix } : {}), ...(c.command ? { command: c.command } : {}), ...extra };
}

/** Effective ssh options for a machine (`ssh -G`): lowercase keys, repeated keys joined by "\n". */
export function effectiveConfig(record: MachineRecord): Record<string, string> {
  const r = Bun.spawnSync([sshBinary(), "-G", ...sshArgs(record, "none")], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const out: Record<string, string> = {};
  for (const line of r.stdout.toString().split("\n")) {
    const i = line.indexOf(" ");
    if (i <= 0) continue;
    const k = line.slice(0, i), v = line.slice(i + 1).trim();
    out[k] = out[k] ? out[k] + "\n" + v : v;
  }
  return out;
}

/** The name ssh files this machine's key under in known_hosts, and the file it writes. */
export function knownHostsName(cfg: Record<string, string>): { host: string; file: string } {
  const name = cfg.hostkeyalias && cfg.hostkeyalias !== "none" ? cfg.hostkeyalias : cfg.hostname ?? "";
  const port = Number(cfg.port ?? 22);
  const host = port && port !== 22 && !(cfg.hostkeyalias && cfg.hostkeyalias !== "none") ? "[" + name + "]:" + port : name;
  const file = (cfg.userknownhostsfile ?? "").split(/\s+/)[0] ?? "";
  return { host, file };
}

/** The fingerprint of public key lines (known_hosts or .pub format), via ssh-keygen -lf -. */
export function fingerprintOf(lines: string): { bits: number; fingerprint: string; comment: string; type: string }[] {
  const r = Bun.spawnSync([sshKeygen(), "-l", "-E", "sha256", "-f", "-"], { stdin: new TextEncoder().encode(lines), stdout: "pipe", stderr: "pipe" });
  return r.stdout.toString().split("\n").flatMap((line) => {
    const m = /^(\d+) (SHA256:\S+) (.*) \(([^)]+)\)$/.exec(line.trim());
    return m ? [{ bits: Number(m[1]), fingerprint: m[2]!, comment: m[3]!, type: m[4]! }] : [];
  });
}

/** The details of a changed host key from ssh's warning, with the saved key's fingerprint. */
export function hostKeyChange(stderr: string, record: MachineRecord): HostKeyChange | undefined {
  const text = stderr.replace(/\r/g, "");
  const now = /The fingerprint for the (\S+) key sent by the remote host is\s*\n?\s*(SHA256:[A-Za-z0-9+/]+=?)/i.exec(text);
  if (!now) return undefined;
  const host = /Host key for (\S+) has changed/i.exec(text)?.[1];
  const previous: HostKeyChange["previous"] = [];
  for (const m of text.matchAll(/Offending (\S+) key in (\S+):(\d+)/gi)) {
    const file = m[2]!, line = Number(m[3]);
    let content = "";
    try { content = readFileSync(file, "utf8").split("\n")[line - 1] ?? ""; } catch { /* unreadable */ }
    const fp = content ? fingerprintOf(content)[0] : undefined;
    previous.push({ keyType: m[1]!.toUpperCase(), fingerprint: fp?.fingerprint ?? "unknown", file, line });
  }
  const cfg = effectiveConfig(record);
  const named = knownHostsName(cfg);
  return {
    host: host ?? named.host, keyType: now[1]!.toUpperCase(), fingerprint: now[2]!, previous,
    knownHostsFile: previous[0]?.file ?? named.file,
  };
}

/** The exact command that replaces a changed key by hand (shown only where the app has no action). */
export function replaceCommand(change: HostKeyChange): string {
  return "ssh-keygen -R " + quote(change.host) + " -f " + quote(change.knownHostsFile);
}

// ------------------------------------------------------------------ calls

export interface ExecResult { code: number; stdout: string; stderr: string }

/** One command over an open master connection. `command` is a remote shell string. */
export async function sshExec(record: MachineRecord, controlPath: string, command: string,
  o: { stdin?: string | Uint8Array | ReadableStream<Uint8Array>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
  const proc = Bun.spawn([sshBinary(), ...sshArgs(record, controlPath, ["-o", "ControlMaster=no", "-T"]), command], {
    stdin: o.stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe", env: env(),
  });
  const timer = setTimeout(() => proc.kill("SIGTERM"), o.timeoutMs ?? 60_000);
  const abort = () => proc.kill("SIGTERM");
  o.signal?.addEventListener("abort", abort, { once: true });
  try {
    const out = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (o.stdin !== undefined) {
      const sink = proc.stdin as import("bun").FileSink;
      try {
        if (o.stdin instanceof ReadableStream) {
          for await (const chunk of o.stdin) { sink.write(chunk); await sink.flush(); }
        } else sink.write(o.stdin);
        await sink.end();
      } catch { /* the remote closed its stdin early; its exit code tells */ }
    }
    const [stdout, stderr, code] = await out;
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", abort);
  }
}

/** `ssh -O <control>` against the master: check, exit, forward, cancel. */
export async function sshControl(record: MachineRecord, controlPath: string, control: "check" | "exit" | "forward" | "cancel", forward?: string) {
  const args = sshArgs(record, controlPath, ["-O", control, ...(forward ? ["-L", forward] : [])]);
  const proc = Bun.spawn([sshBinary(), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: env() });
  const timer = setTimeout(() => proc.kill("SIGTERM"), 15_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); }
}

/**
 * The master: holds the authenticated connection; every other call multiplexes over it. With
 * `askpass` (the link's socket and LM's root), ssh may ask the owner through the link.
 */
export function spawnMaster(record: MachineRecord, controlPath: string, askpass?: { root: string; sock: string }) {
  return Bun.spawn([sshBinary(), ...sshArgs(record, controlPath, [
    "-o", "ControlMaster=yes", "-o", "ControlPersist=no", "-o", "ExitOnForwardFailure=yes", "-N",
  ], { interactive: !!askpass })], { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: askpass ? askpassEnv(askpass.root, askpass.sock) : env() });
}

/**
 * RemoteExec for one machine (contract.RemoteExec): each argv word is quoted for the
 * remote shell, stdin bytes pass verbatim and close at EOF, and a non-zero exit is
 * returned, never thrown. With a link's control path it rides the link's connection;
 * with the default "none" it opens its own ssh connection (tests, one-off calls).
 */
export function remoteExec(record: MachineRecord, controlPath = "none"): RemoteExec {
  return (argv, options = {}) => sshExec(record, controlPath, argv.map(quote).join(" "),
    { ...(options.stdin !== undefined ? { stdin: options.stdin } : {}), timeoutMs: options.timeoutMs ?? 60_000 });
}
