import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  unlinkSync,
  chmodSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { accountList, terminal } from "./dashboard";
import { banner } from "./ui";
import type { Account, Engine } from "@secondaxis/core";
import { ClaudeSigninSource } from "./claudeSignin/source";
import { ClaudeSignins, type ClaudeSigninsOptions } from "./claudeSignin/store";
const validSetupToken = (s: string) => /^sk-ant-oat[0-9]+-[a-zA-Z0-9._~-]+$/.test(s);
type Store = Pick<typeof Bun.secrets, "get" | "set" | "delete">;
export function label(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(value) || /^sk-/.test(value)) {
    throw new Error("Use a short name with letters, digits, dots, underscores or dashes.");
  }
  return value;
}
export function tags(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,\s]+/)
        .filter(Boolean)
        .map(label),
    ),
  ];
}
export function engine(raw: string | undefined): Engine {
  if (raw !== "claude" && raw !== "codex") throw new Error("Choose claude or codex.");
  return raw;
}
export function atomicFile(path: string, value: unknown) {
  const tmp = path + "." + crypto.randomUUID();
  writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}
/** Codex's own login on this host (~/.codex), as routing and Settings name it. LM never owns that login. */
export const CODEX_LOCAL = "codex-local";
/** Why an account was not deleted. Nothing was removed. */
export class AccountError extends Error {
  constructor(readonly code: "not_found" | "busy" | "locked", message: string) { super(message); }
}
export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

// Only public metadata is used for discovery, routing and display. Decrypt
// exactly one selected credential immediately before starting a child process.
export class Accounts {
  constructor(
    readonly root = join(homedir(), ".loxomi"),
    private keys: Store = Bun.secrets,
    /** Claude sign-ins' OAuth client and clock: fixtures only (a fake token endpoint). */
    private signinOptions: Omit<ClaudeSigninsOptions, "keys"> = {},
  ) {}
  file(name: string, suffix: string) {
    return join(this.root, "accounts", label(name) + suffix);
  }
  home(name: string) {
    return join(this.root, "homes", label(name));
  }
  /** The CLI home for work on this account that isn't the owner's (Attempt.apart). It holds only what those turns wrote. */
  apart(account: string) {
    return privateDir(join(privateDir(join(privateDir(this.root), "apart")), this.apartName(account)));
  }
  private apartName(account: string) {
    return createHash("sha256").update(account).digest("hex").slice(0, 32);
  }
  private forgetApart(account: string) {
    // A turn that is still running may be writing there. The account is gone either way.
    try { rmSync(join(this.root, "apart", this.apartName(account)), { recursive: true, force: true }); } catch { /* left empty of any login */ }
  }
  private signinSource?: ClaudeSigninSource;
  /** Claude sign-ins (task 38): this Mac's store under <root>/claude-signins, and the access tokens
   *  a Mac delivered under <root>/claude-access when this host runs on an SSH machine. */
  get signins(): ClaudeSigninSource {
    return (this.signinSource ??= new ClaudeSigninSource(
      new ClaudeSignins(join(this.root, "claude-signins"), { ...this.signinOptions, keys: this.keys, onRemove: (id) => this.forgetApart(id) }), join(this.root, "claude-access"),
      this.signinOptions.now));
  }
  private key(name: string) {
    return { service: "dev.loxomi.accounts", name: label(name) };
  }
  list(): Account[] {
    const dir = join(this.root, "accounts");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort((a, b) => statSync(join(dir, a)).birthtimeMs - statSync(join(dir, b)).birthtimeMs)
      .map((f) => {
        const data = JSON.parse(readFileSync(join(dir, f), "utf8"));
        const name = label(f.slice(0, -5));
        if (name !== data.name) throw new Error("Invalid account metadata");
        return { name, provider: engine(data.provider), tags: tags(data.tags.join(",")) };
      });
  }
  // Hosts launched from a login service and interactive shells may have
  // different PATHs. Keep device login and inference on the same CLI.
  get codexBinary(): string {
    const local = join(this.root, "runtime", "node_modules", ".bin", "codex");
    return existsSync(local) ? local : "codex";
  }
  model(provider: Engine): string | undefined {
    const file = join(this.root, provider + "-model.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).model : undefined;
  }
  alternatives(provider: Engine): string[] {
    const file = join(this.root, provider + "-model.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).alternatives ?? []) : [];
  }
  setModel(provider: Engine, model: string, alternatives: string[] = []) {
    if ([model, ...alternatives].some((m) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,70}$/.test(m)))
      throw new Error("Invalid model ID");
    atomicFile(join(privateDir(this.root), provider + "-model.json"), {
      model: model === "default" ? undefined : model,
      alternatives,
    });
  }
  get preferred(): Engine {
    const path = join(this.root, "routing.json");
    return existsSync(path) ? engine(JSON.parse(readFileSync(path, "utf8")).preferred) : "claude";
  }
  prefer(provider: Engine) {
    atomicFile(join(privateDir(this.root), "routing.json"), { preferred: provider });
  }
  // Accounts LM found but does not hold (an environment variable, Codex's own login) can't be deleted by
  // LM, so it ignores them (task 343): one empty marker per name, never a value. Read at each use, so every
  // host on this Mac follows it at once and after a restart.
  private marker(name: string) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error("Invalid account name");
    return join(this.root, "ignored-accounts", name);
  }
  ignored(name: string) {
    return existsSync(this.marker(name));
  }
  ignore(name: string) {
    privateDir(join(privateDir(this.root), "ignored-accounts"));
    writeFileSync(this.marker(name), "", { mode: 0o600 });
  }
  /** A stored account's metadata is present, or Codex's own login isn't ignored. */
  has(name: string) {
    return name === CODEX_LOCAL ? !this.ignored(name) : existsSync(this.file(name, ".json"));
  }
  /** What real runs reported for an account. It goes with the account, so a new one of that name starts clean. */
  private forgetUsage(name: string) {
    rmSync(join(this.root, "quotas", label(name) + ".json"), { force: true });
  }
  /**
   * Deletes an account from this Mac (task 343): its entry with its tags, its Keychain item and sealed token
   * or its Codex home, and its recorded usage. Selection reads the entries every time, so no host picks it
   * again; a turn already running keeps the credential it was started with. Codex's own login is ignored instead.
   */
  async remove(raw: string) {
    const name = label(raw);
    if (name === CODEX_LOCAL) {
      this.ignore(name);
      this.forgetApart(name);
      rmSync(join(this.root, "codex-local.json"), { force: true });
      return this.forgetUsage(name);
    }
    const account = this.list().find((a) => a.name === name);
    if (!account) throw new AccountError("not_found", "Unknown account");
    const lock = this.file(name, ".lock");
    try { writeFileSync(lock, "", { flag: "wx", mode: 0o600 }); }
    catch { throw new AccountError("busy", "This account is being changed. Try again."); }
    try {
      if (!this.has(name)) throw new AccountError("not_found", "Unknown account");
      // The Keychain first: if it refuses, the account is still whole and can be deleted again.
      if (account.provider === "claude") {
        try { await this.keys.delete(this.key(name)); }
        catch { throw new AccountError("locked", "The Keychain didn't allow it, so nothing was deleted. Unlock the Keychain and try again."); }
      }
      rmSync(this.file(name, ".json"), { force: true });
      rmSync(this.file(name, ".enc"), { force: true });
      rmSync(this.home(name), { recursive: true, force: true });
      this.forgetApart(name);
      this.forgetUsage(name);
    } finally {
      rmSync(lock, { force: true });
    }
  }
  get localTags(): string[] {
    const file = join(this.root, "codex-local.json");
    return existsSync(file) ? tags(JSON.parse(readFileSync(file, "utf8")).join(",")) : ["local"];
  }
  retag(name: string, values: string[]) {
    if (label(name) === CODEX_LOCAL)
      return atomicFile(join(privateDir(this.root), "codex-local.json"), tags(values.join(",")));
    const found = this.list().find((a) => a.name === label(name));
    if (!found) throw new Error("Unknown account");
    atomicFile(this.file(found.name, ".json"), { ...found, tags: tags(values.join(",")) });
  }
  async add(account: Account, login: string | ((home: string) => Promise<void>)) {
    const { provider } = account;
    if (label(account.name) === CODEX_LOCAL) {
      if (engine(provider) !== "codex" || !this.ignored(CODEX_LOCAL)) throw new Error("Reserved for the existing Codex login");
      // Deleted in Settings earlier: use Codex's own login again. LM never signed it out, so there is no login to run.
      rmSync(this.marker(CODEX_LOCAL), { force: true });
      if (account.tags.length) this.retag(CODEX_LOCAL, account.tags);
      return;
    }
    // Team keys, member subscriptions and Claude sign-ins use these prefixes in routing.
    if (/^(team|sub|signin)-/.test(label(account.name))) throw new Error("Names starting with team-, sub- or signin- are reserved");
    const name = label(account.name);
    const metadata = { provider: engine(provider), name, tags: tags(account.tags.join(",")) };
    privateDir(join(privateDir(this.root), "accounts"));
    const lock = this.file(name, ".lock");
    writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    try {
      if (existsSync(this.file(name, ".json")) || existsSync(this.file(name, ".enc")))
        throw new Error("Name already in use. Choose another name.");
      if (provider === "claude" && typeof login === "string") {
        if (!validSetupToken(login)) throw new Error("Expected a Claude Code setup token.");
        const key = randomBytes(32);
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from(name));
        const data = Buffer.concat([cipher.update(login, "utf8"), cipher.final()]);
        if (await this.keys.get(this.key(name))) throw new Error("Keychain entry already exists for this name.");
        await this.keys.set({ ...this.key(name), value: key.toString("base64") });
        atomicFile(this.file(name, ".enc"), Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64"));
      } else if (provider === "codex" && typeof login === "function") {
        await login(privateDir(this.home(name)));
      } else throw new Error("Wrong login method");
      this.forgetUsage(name);
      atomicFile(this.file(name, ".json"), metadata);
    } finally {
      unlinkSync(lock);
    }
  }
  async token(name: string) {
    const key = await this.keys.get(this.key(name));
    if (!key) throw new Error("Unlock the Loxomi Keychain entry.");
    const data = Buffer.from(JSON.parse(readFileSync(this.file(name, ".enc"), "utf8")), "base64");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), data.subarray(0, 12));
    decipher.setAAD(Buffer.from(label(name)));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  }
}

// Use the controlling terminal, never the command line, shell history or a
// persistent plaintext editor buffer. zsh restores echo even on interruption.
async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("Run account setup in a terminal.");
  process.stdout.write(question);
  const child = Bun.spawn(
    ["/bin/zsh", "-f", "-c", "IFS= read -r " + (hidden ? "-s " : "") + 'answer || exit 1; print -rn -- "$answer"'],
    { stdin: "inherit", stdout: "pipe", stderr: "inherit" },
  );
  const answer = await new Response(child.stdout).text();
  if (hidden) console.log();
  if ((await child.exited) !== 0) throw new Error("Setup cancelled.");
  return answer.trim();
}
export function childEnv() {
  const env: Record<string, string> = {};
  for (const key of ["HOME", "PATH", "USER", "LANG", "TMPDIR", "TERM", "SHELL", "LOGNAME"])
    if (process.env[key]) env[key] = process.env[key]!;
  // A host that an agent's shell started does not hand on that shell's own kill, pkill and killall (shellGuard.ts).
  if (env.PATH) env.PATH = env.PATH.split(":").filter(dir => !dir.endsWith("/shell-guard/bin")).join(":");
  return env;
}
/** Keeps the Playwright MCP browsers of a host's agents visible (claude.ts playwrightEnv). */
export const PLAYWRIGHT_HEADED = "LOXOMI_PLAYWRIGHT_HEADED";
/** Host settings that `lm agents start` and the login service pass on to the host they start. */
export function hostSettings(env: Record<string, string | undefined> = process.env) {
  return env[PLAYWRIGHT_HEADED] === "1" ? { [PLAYWRIGHT_HEADED]: "1" } : {};
}
export async function accountsCommand(args: string[], store = new Accounts()) {
  const [cmd = "list", arg, name, values] = args;
  if (cmd === "enroll") {
    for (const name of args.slice(1).map(label)) {
      if (store.list().some((a) => a.name === name)) continue;
      for (;;) {
        const token = await ask(name + " · Claude Code setup token (hidden, Enter to skip) > ", true);
        if (!token) break;
        if (!validSetupToken(token)) {
          console.log("Expected a Claude Code setup token. Try again or press Enter to skip.");
          continue;
        }
        await store.add({ provider: "claude", name, tags: [name] }, token);
        console.log("Saved " + name);
        break;
      }
    }
    console.log("Finished. You can close this window.");
  } else if (cmd === "list") {
    const { Subscriptions } = await import("./subscriptions");
    const { claudeModelId } = await import("./models");
    const pool = new Subscriptions(store);
    const items = await pool.accounts();
    const modelsOf = (key: Engine) => [store.model(key) ?? "subscription default", ...store.alternatives(key)]
      .map((m) => key === "claude" ? claudeModelId(m) : m).join(" → ");
    if (terminal()) {
      const models = (["claude", "codex"] as const).map((key) => ({
        label: key,
        value: modelsOf(key),
      }));
      console.log(banner("Accounts", "Auto · " + store.preferred + " first", models));
      console.log(accountList(items.map((a) => ({ ...a, ...pool.limits(a.name) }))));
      return;
    }
    console.log("Auto · preferred provider " + store.preferred);
    for (const key of ["claude", "codex"] as const)
      console.log(key + " model · " + modelsOf(key));
    for (const a of items) {
      const usage = pool.limits(a.name);
      const note = usage ? usage.used + "% used · reset " + (usage.guess ? "unknown" : new Date(usage.resetsAt!).toLocaleString()) : "";
      console.log([a.provider, a.name, a.tags.join(", "), note].join("\t"));
    }
  } else if (cmd === "model" && name) {
    store.setModel(engine(arg), name, args.slice(3));
    const { claudeModelId } = await import("./models");
    console.log(arg + " · " + (arg === "claude" ? claudeModelId(name) : name));
  } else if (cmd === "prefer") {
    store.prefer(engine(arg));
    console.log("Auto · preferred provider " + store.preferred);
  } else if (cmd === "tag" && arg && name !== undefined) {
    store.retag(arg, tags(args.slice(2).join(",")));
  } else if (cmd === "add" || cmd === "setup") {
    const provider = engine(cmd === "setup" ? "claude" : arg);
    do {
      const id = name ?? (await ask("Account name (blank to finish) > "));
      if (!id) break;
      const account = { name: label(id), provider, tags: tags(values ?? (await ask("Tags, comma separated > "))) };
      if (provider === "claude") {
        await store.add(account, await ask("Claude Code setup token (hidden) > ", true));
      } else {
        await store.add(account, async (home) => {
          const proc = Bun.spawn([store.codexBinary, "login", "--device-auth"], {
            cwd: home,
            env: { ...childEnv(), CODEX_HOME: home },
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          });
          if ((await proc.exited) !== 0) throw new Error("Codex login did not complete");
        });
      }
      console.log("Saved " + provider + " · " + account.name + " · " + account.tags.join(", "));
    } while (cmd === "setup" && !name);
  } else
    throw new Error(
      "lm accounts list | setup | add claude|codex [name] [tags] | tag NAME TAGS | prefer claude|codex",
    );
}
if (import.meta.main)
  import("./ownerCommands").then(({ refuseAgent }) => {
    const refused = refuseAgent(["accounts", ...process.argv.slice(2)]);
    if (refused) throw new Error(refused);
    return accountsCommand(process.argv.slice(2));
  }).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
