// This Mac's SSH keys, for "Set up key login" (task 120). LM reads public keys only; a private key
// is touched only by ssh-keygen (to tell whether it has a passphrase, or to create LM's own key with
// the owner's consent). Installing a key appends its public line to ~/.ssh/authorized_keys on the
// machine, over the connection the owner already logged in with.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { privateDir } from "../accounts";
import type { MachineRecord, RemoteExec, SshKey } from "./contract";
import { env, fingerprintOf, sshArgs, sshBinary, sshKeygen } from "./ssh";
import { failure } from "./store";

/** $HOME first: Bun's os.homedir() keeps the value from process start. */
export const home = () => process.env.HOME || homedir();
export const sshDir = () => join(home(), ".ssh");
export const LM_KEY = "lm_ed25519";
const PUBLIC = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}(?: [^\r\n]*)?$/;

/** One key pair, from its private key path. undefined when it has no readable, valid .pub. */
export function keyInfo(path: string): SshKey | undefined {
  let publicKey: string;
  try { publicKey = readFileSync(path + ".pub", "utf8").trim().split("\n")[0]!.trim(); } catch { return undefined; }
  if (!PUBLIC.test(publicKey) || !existsSync(path)) return undefined;
  const fp = fingerprintOf(publicKey)[0];
  if (!fp) return undefined;
  // -y with an empty passphrase succeeds only for an unencrypted key. Nothing is printed to us but the public key.
  const probe = Bun.spawnSync([sshKeygen(), "-y", "-P", "", "-f", path], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return {
    path, publicKey, type: fp.type, bits: fp.bits, fingerprint: fp.fingerprint,
    comment: publicKey.split(" ").slice(2).join(" "), encrypted: probe.exitCode !== 0,
    lm: path === join(sshDir(), LM_KEY),
  };
}

/** Key pairs in ~/.ssh (a private key with its .pub beside it), LM's own first, then ssh's defaults. */
export function listKeys(): { keys: SshKey[]; suggested: string | null } {
  const dir = sshDir();
  let names: string[] = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".pub")).map((f) => f.slice(0, -4)); } catch { /* no ~/.ssh */ }
  const order = [LM_KEY, "id_ed25519", "id_ecdsa", "id_rsa"];
  names.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const keys = names.flatMap((n) => { const k = keyInfo(join(dir, n)); return k ? [k] : []; });
  const suggested = keys.find((k) => k.lm) ?? keys.find((k) => !k.encrypted) ?? keys[0];
  return { keys, suggested: suggested?.path ?? null };
}

/** Creates LM's own key (~/.ssh/lm_ed25519, ed25519, no passphrase). Only with the owner's consent. Keeps an existing one. */
export function createKey(): SshKey {
  const dir = privateDir(sshDir());
  const path = join(dir, LM_KEY);
  if (!existsSync(path)) {
    const comment = "lm@" + hostname().replace(/[^A-Za-z0-9.-]/g, "").slice(0, 60) + " " + new Date().toISOString().slice(0, 10);
    const r = Bun.spawnSync([sshKeygen(), "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", path], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw failure("key_failed", "LM couldn't create a key: " + r.stderr.toString().trim().slice(0, 200));
  }
  const key = keyInfo(path);
  if (!key) throw failure("key_failed", "LM's key at " + path + " is incomplete. Remove it and create it again.");
  return key;
}

/** Appends the public key to ~/.ssh/authorized_keys on the machine, once, with the modes sshd requires. */
export async function installKey(exec: RemoteExec, key: SshKey): Promise<void> {
  if (!PUBLIC.test(key.publicKey)) throw failure("key_failed", "That public key isn't valid.");
  const script = 'umask 077; k=$(cat); mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && ' +
    '{ grep -qxF "$k" "$HOME/.ssh/authorized_keys" || printf "%s\\n" "$k" >> "$HOME/.ssh/authorized_keys"; }';
  const r = await exec(["sh", "-c", script], { stdin: key.publicKey + "\n", timeoutMs: 60_000 });
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout).trim().split("\n").pop()?.slice(0, 200) ?? "exit " + r.code;
    throw failure(/No space left/i.test(detail) ? "disk_full" : "key_failed", "LM couldn't add the key on the machine: " + detail);
  }
}

/** A fresh, key-only login with that key, never prompting: true when the machine accepts it. */
export async function verifyKeyLogin(record: MachineRecord, key: SshKey): Promise<boolean> {
  const proc = Bun.spawn([sshBinary(), ...sshArgs({ ...record, ssh: { ...record.ssh, identityFile: key.path } }, "none", [
    "-o", "ControlMaster=no", "-o", "IdentitiesOnly=yes", "-o", "PreferredAuthentications=publickey", "-T",
  ]), "true"], { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: env() });
  const timer = setTimeout(() => proc.kill("SIGTERM"), 30_000);
  try { return (await proc.exited) === 0; } finally { clearTimeout(timer); }
}
