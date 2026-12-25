// Trusting and replacing host keys by the owner's explicit decision (task 120). LM never accepts a
// key on its own: it fetches the key the machine offers into a throwaway known_hosts file, shows its
// fingerprint, and writes it to the owner's known_hosts only when the owner approved exactly that
// fingerprint. A changed key is replaced only after a backup of known_hosts.
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { privateDir } from "../accounts";
import type { MachineRecord } from "./contract";
import { askpassProgram, classify, effectiveConfig, env, fingerprintOf, knownHostsName, sshArgs, sshBinary, sshKeygen } from "./ssh";
import { failure } from "./store";

export interface FetchedKey { host: string; keyType: string; fingerprint: string; lines: string; knownHostsFile: string }

/** The key the machine offers now, from a connection that stops before logging in. Writes nothing of the owner's. */
export async function fetchHostKey(root: string, record: MachineRecord): Promise<FetchedKey> {
  const cfg = effectiveConfig(record);
  const { host, file } = knownHostsName(cfg);
  if (!host || !file) throw failure("ssh_failed", "LM couldn't work out where ssh keeps this machine's host key.");
  const dir = mkdtempSync(join(tmpdir(), "lm-hostkey-"));
  const scratch = join(dir, "known_hosts");
  try {
    const proc = Bun.spawn([sshBinary(), ...sshArgs(record, "none", [
      "-o", "ControlMaster=no", "-o", "UserKnownHostsFile=" + scratch, "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "StrictHostKeyChecking=ask", "-o", "PreferredAuthentications=none", "-o", "NumberOfPasswordPrompts=0", "-T",
    ], { interactive: true }), "true"], {
      stdin: "ignore", stdout: "ignore", stderr: "pipe",
      env: { ...env(), SSH_ASKPASS: askpassProgram(root), SSH_ASKPASS_REQUIRE: "force", LM_ASKPASS_HOSTKEY: host },
    });
    const timer = setTimeout(() => proc.kill("SIGTERM"), 30_000);
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    clearTimeout(timer);
    const lines = existsSync(scratch) ? readFileSync(scratch, "utf8").trim() : "";
    const fp = lines ? fingerprintOf(lines)[0] : undefined;
    if (!fp) {
      const c = classify(stderr);
      throw failure(c.code === "host_key_unknown" ? "ssh_failed" : c.code, c.code === "host_key_unknown" ? "LM couldn't read the machine's host key." : c.message);
    }
    return { host, keyType: fp.type, fingerprint: fp.fingerprint, lines: lines + "\n", knownHostsFile: file };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function append(file: string, lines: string) {
  privateDir(dirname(file));
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, (before && !before.endsWith("\n") ? "\n" : "") + lines, { mode: 0o600 });
}

function must(fetched: FetchedKey, fingerprint: string) {
  if (fetched.fingerprint !== fingerprint)
    throw Object.assign(failure("host_key_changed", "The machine now offers a different key (" + fetched.fingerprint + ") than the one you approved. LM didn't save anything."), { hostKey: fetched });
}

/** Records an unknown host key that the owner trusted, by fingerprint. */
export async function trustHostKey(root: string, record: MachineRecord, fingerprint: string): Promise<FetchedKey> {
  const fetched = await fetchHostKey(root, record);
  must(fetched, fingerprint);
  const known = Bun.spawn([sshKeygen(), "-F", fetched.host, "-f", fetched.knownHostsFile], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  if ((await new Response(known.stdout).text()).trim() && await known.exited === 0)
    throw failure("host_key_changed", "known_hosts already has a different key for " + fetched.host + ". Use replace-host-key after comparing the fingerprints.");
  append(fetched.knownHostsFile, fetched.lines);
  return fetched;
}

/** Replaces a changed host key the owner approved by fingerprint: backup, remove the old entries, add the new key. */
export async function replaceHostKey(root: string, record: MachineRecord, fingerprint: string, now = new Date()): Promise<FetchedKey & { backup: string | null }> {
  const fetched = await fetchHostKey(root, record);
  must(fetched, fingerprint);
  const file = fetched.knownHostsFile;
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = file + ".lm-backup-" + now.toISOString().replace(/[:.]/g, "-");
    copyFileSync(file, backup);
    const r = Bun.spawnSync([sshKeygen(), "-R", fetched.host, "-f", file], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw failure("ssh_failed", "LM couldn't remove the old key: " + r.stderr.toString().trim().slice(0, 200) + " Your known_hosts is unchanged (backup: " + backup + ").");
  }
  append(file, fetched.lines);
  return { ...fetched, backup };
}
