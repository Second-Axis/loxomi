// The owner's ssh config, read for picking a machine and, only with the owner's consent, appended
// to (task 120). LM_SSH_CONFIG names another file (tests); otherwise ~/.ssh/config.
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { privateDir } from "../accounts";
import type { MachineRecord, SshConfigHost } from "./contract";
import { parseTarget } from "./contract";
import { effectiveConfig } from "./ssh";
import { failure } from "./store";

const home = () => process.env.HOME || homedir();
export const sshConfigPath = () => process.env.LM_SSH_CONFIG || join(home(), ".ssh", "config");

/** Splits a config line into its keyword and arguments (quotes respected, "=" allowed after the keyword). */
function words(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  const text = line.replace(/^\s*(\S+?)\s*=\s*/, "$1 ");
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2]!);
  return out;
}

function expand(pattern: string): string[] {
  let p = pattern.startsWith("~/") ? join(home(), pattern.slice(2)) : pattern;
  if (!isAbsolute(p)) p = join(home(), ".ssh", p);
  if (!/[*?[]/.test(p)) return existsSync(p) ? [p] : [];
  const dir = dirname(p);
  try {
    return [...new Bun.Glob(p.slice(dir.length + 1)).scanSync({ cwd: dir, onlyFiles: true })].sort().map((f) => join(dir, f));
  } catch { return []; }
}

/** Every concrete Host word in the config and its Include files, with the file that declares it. */
export function configHosts(file = sshConfigPath(), seen = new Set<string>(), depth = 0): { alias: string; file: string }[] {
  const path = resolve(file);
  if (depth > 16 || seen.has(path)) return [];
  seen.add(path);
  let text: string;
  try {
    if (!statSync(path).isFile()) return [];
    text = readFileSync(path, "utf8");
  } catch { return []; }
  const out: { alias: string; file: string }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [keyword, ...args] = words(line);
    const k = keyword?.toLowerCase();
    if (k === "include") for (const a of args) for (const f of expand(a)) out.push(...configHosts(f, seen, depth + 1));
    if (k === "host") for (const a of args) if (!/[*?!]/.test(a) && !out.some((h) => h.alias === a)) out.push({ alias: a, file: path });
  }
  return out;
}

/** The Host entries the owner can pick, with ssh's effective values, and which are saved already. */
export function listHosts(saved: MachineRecord[]): SshConfigHost[] {
  const seen = new Set<string>();
  const hosts: SshConfigHost[] = [];
  for (const h of configHosts()) {
    if (seen.has(h.alias)) continue;
    seen.add(h.alias);
    try { parseTarget(h.alias); } catch { continue; }
    const cfg = effectiveConfig({ id: "pick", name: h.alias, target: h.alias, address: { kind: "alias", alias: h.alias }, addedAt: "", recentProjects: [] });
    const port = Number(cfg.port);
    const record = saved.find((m) => m.target === h.alias || m.ssh?.sshConfigHost === h.alias);
    hosts.push({
      alias: h.alias, hostName: cfg.hostname ?? h.alias, file: h.file,
      ...(cfg.user ? { user: cfg.user } : {}), ...(port ? { port } : {}),
      ...(cfg.proxyjump && cfg.proxyjump !== "none" ? { proxyJump: cfg.proxyjump } : {}),
      ...(record ? { saved: record.id } : {}),
    });
  }
  return hosts;
}

/**
 * Appends a Host block for a saved machine to the config, with the owner's consent. Backs the file
 * up first, never rewrites an existing block, and refuses an alias the config already has.
 */
export function writeHostBlock(alias: string, record: MachineRecord, now = new Date()): { file: string; backup?: string } {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(alias)) throw failure("invalid_name", "That name can't be an ssh Host alias. Use letters, digits, dots, dashes or underscores.");
  if (record.address.kind !== "address") throw failure("invalid_request", record.target + " is already an ssh config Host.");
  const file = sshConfigPath();
  if (configHosts(file).some((h) => h.alias === alias)) throw failure("duplicate", "Your ssh config already has a Host called " + alias + ". LM never changes existing entries.");
  privateDir(dirname(file));
  let backup: string | undefined;
  let before = "";
  if (existsSync(file)) {
    before = readFileSync(file, "utf8");
    backup = file + ".lm-backup-" + now.toISOString().replace(/[:.]/g, "-");
    copyFileSync(file, backup);
  }
  const a = record.address;
  const lines = [
    "", "# Added by LM on " + now.toISOString().slice(0, 10) + " for the machine \"" + record.name.replace(/[\r\n"]/g, "") + "\".",
    "Host " + alias, "  HostName " + a.host,
    ...(a.user ? ["  User " + a.user] : []), ...(a.port ? ["  Port " + a.port] : []),
    ...(record.ssh?.identityFile ? ["  IdentityFile \"" + record.ssh.identityFile + "\""] : []),
    ...(record.ssh?.proxyJump ? ["  ProxyJump " + record.ssh.proxyJump] : []), "",
  ];
  writeFileSync(file, (before && !before.endsWith("\n") ? before + "\n" : before) + lines.join("\n"), { mode: 0o600 });
  return { file, ...(backup ? { backup } : {}) };
}
