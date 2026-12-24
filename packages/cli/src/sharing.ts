// Accounts their holders share with the team (task 455, docs/factory-team.md "Sharing an account"). An account is shared
// only while it has a row here, which only its holder can add (teamCredentials.ts setShared). Sharing lends the model and
// nothing else: a turn for someone else starts from a home of its own, which holds none of the holder's settings,
// instructions, MCP servers or history, and for Codex a link to the holder's login file, never a copy.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { privateDir } from "./accounts";
import { CLAUDE_OAUTH_BETA, defaultUserAgent } from "./claudeSignin/usage";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const USES_KEPT_MS = 90 * 86_400_000;
const USES_SHOWN = 100;
/** A home no share needs any more stays this long after its last use, so a turn that is still running can finish. */
const HOME_KEPT_MS = 86_400_000;

/** One turn someone else ran on a shared account. */
export interface AccountUse { person: string; agent: string; at: string }

/** The login behind an account. `auth`: Codex's login file. `managed`: its organization sets the CLI up, so it is never lent. */
export interface LoginRef { id: string; auth?: string; managed?: true }
/** ChatGPT plans on which Codex reads no organization settings at start. On the others (business, enterprise, edu) it does,
 *  and a turn would run with them. sharingIsolation.test.ts checks what reaches a turn. */
const LENT_PLANS = new Set(["free", "go", "plus", "pro", "prolite", "promax", "team"]);

/** Which ChatGPT login a Codex login file holds, hashed. Undefined when there is none, for example when Codex keeps the
 *  login in the Keychain: it can't be lent from there. */
export function codexLogin(auth: string): LoginRef | undefined {
  try {
    const { tokens } = JSON.parse(readFileSync(auth, "utf8")) as { tokens?: { id_token?: string; account_id?: string } };
    const claims = JSON.parse(Buffer.from(tokens!.id_token!.split(".")[1]!, "base64url").toString("utf8")) as Record<string, { chatgpt_user_id?: string; user_id?: string; chatgpt_plan_type?: string } | undefined>;
    const who = claims["https://api.openai.com/auth"], user = who?.chatgpt_user_id ?? who?.user_id;
    return user ? { id: digest(user + "\0" + (tokens!.account_id ?? "")), auth, ...(LENT_PLANS.has(who?.chatgpt_plan_type ?? "") ? {} : { managed: true as const }) } : undefined;
  } catch { return undefined; }
}

/** Points a borrowed Codex home at the holder's login file. Codex renews a login through the link, so the holder stays
 *  signed in. If a Codex ever puts a file in its place, that file holds the renewed login, and it goes back to the holder. */
export function linkLogin(home: string, auth: string): boolean {
  const link = join(home, "auth.json");
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink() && readlinkSync(link) === auth) return existsSync(auth);
  if (stat?.isFile()) {
    const renewed = (path: string) => { try { return Date.parse((JSON.parse(readFileSync(path, "utf8")) as { last_refresh: string }).last_refresh); } catch { return NaN; } };
    const now = codexLogin(link);
    if (now && now.id === codexLogin(auth)?.id && renewed(link) > renewed(auth)) renameSync(link, auth);
  }
  rmSync(link, { force: true });
  if (!existsSync(auth)) return false;
  symlinkSync(auth, link);
  return true;
}

/** Whether an organization sets up Claude Code for this account. Claude Code reads this address at every start and runs what
 *  it finds, hooks included, whatever its flags say, so such an account is never lent. An answer Claude Code takes for "no
 *  settings" is false here too. Undefined: no answer now. */
export async function claudeManaged(token: string, o: { fetch?: typeof fetch; userAgent?: () => string | Promise<string> } = {}): Promise<boolean | undefined> {
  try {
    const res = await (o.fetch ?? fetch)("https://api.anthropic.com/api/claude_code/settings", {
      headers: { authorization: "Bearer " + token, "anthropic-beta": CLAUDE_OAUTH_BETA, accept: "application/json", "user-agent": await (o.userAgent ?? defaultUserAgent)() },
      redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (res.status === 204 || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) return false;
    if (res.status !== 200) return;
    const { settings } = (await res.json()) as { settings?: unknown };
    return !settings || typeof settings !== "object" || Object.keys(settings).length > 0;
  } catch { return; }
}

export class Sharing {
  constructor(private db: Database, private factory: string, private root: string, private now: () => number) {
    db.exec(`CREATE TABLE IF NOT EXISTS shared_accounts (
        factory TEXT NOT NULL, account TEXT NOT NULL, holder TEXT NOT NULL, login TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (factory, account));
      CREATE TABLE IF NOT EXISTS shared_account_uses (
        factory TEXT NOT NULL, account TEXT NOT NULL, turn TEXT NOT NULL, person TEXT NOT NULL, agent TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (factory, account, turn, person));`);
  }
  /** Every shared account. `login` is the login it was shared with: another one under the same name is not shared. */
  all() {
    return this.db.query("SELECT account, holder, login FROM shared_accounts WHERE factory = ? ORDER BY created_at, rowid").all(this.factory) as
      { account: string; holder: string; login: string }[];
  }
  get(account: string) {
    return (this.db.query("SELECT holder, login FROM shared_accounts WHERE factory = ? AND account = ?").get(this.factory, account) ?? undefined) as
      { holder: string; login: string } | undefined;
  }
  on(account: string, holder: string, login: string) {
    this.db.query(`INSERT INTO shared_accounts (factory, account, holder, login, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (factory, account) DO UPDATE SET holder = excluded.holder, login = excluded.login, created_at = excluded.created_at`)
      .run(this.factory, account, holder, login, new Date(this.now()).toISOString());
  }
  off(account: string) {
    this.db.query("DELETE FROM shared_accounts WHERE factory = ? AND account = ?").run(this.factory, account);
  }
  /** The account is gone, and its record with it. */
  forget(account: string) {
    this.off(account);
    this.db.query("DELETE FROM shared_account_uses WHERE factory = ? AND account = ?").run(this.factory, account);
  }

  /** Once per turn and person, however often the turn starts the CLI. */
  use(account: string, person: string, turn: { id: string; agent: string }) {
    const at = this.now();
    this.db.query("INSERT OR IGNORE INTO shared_account_uses (factory, account, turn, person, agent, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.factory, account, turn.id, person, turn.agent, at);
    this.db.query("DELETE FROM shared_account_uses WHERE factory = ? AND at < ?").run(this.factory, at - USES_KEPT_MS);
  }
  uses(account: string): AccountUse[] {
    return (this.db.query("SELECT person, agent, at FROM shared_account_uses WHERE factory = ? AND account = ? ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(this.factory, account, USES_SHOWN) as { person: string; agent: string; at: number }[])
      .map((u) => ({ person: u.person, agent: u.agent, at: new Date(u.at).toISOString() }));
  }

  private dir(account: string, person: string) {
    return digest(account).slice(0, 24) + "-" + digest(person).slice(0, 24);
  }
  /** The CLI home for one person's turns on one shared account. Its date is its last use, for sweep(). */
  home(account: string, person: string) {
    privateDir(this.root);
    const dir = privateDir(join(this.root, this.dir(account, person))), at = this.now() / 1000;
    utimesSync(dir, at, at);
    return dir;
  }
  /** Deletes the homes of accounts that are no longer shared. They hold only what those turns wrote. */
  sweep() {
    if (!existsSync(this.root)) return;
    const shared = new Set(this.all().map((s) => digest(s.account).slice(0, 24)));
    for (const name of readdirSync(this.root)) {
      if (!/^[0-9a-f]{24}-[0-9a-f]{24}$/.test(name) || shared.has(name.slice(0, 24))) continue;
      const stat = lstatSync(join(this.root, name), { throwIfNoEntry: false });
      if (stat && stat.mtimeMs < this.now() - HOME_KEPT_MS) rmSync(join(this.root, name), { recursive: true, force: true });
    }
  }
}
