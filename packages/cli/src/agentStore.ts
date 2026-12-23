import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { storedPrompt, type OwnerPrompt } from "./agentPrompt";
import { join, resolve } from "node:path";
import type { FileRef, Initiator, Principal } from "@secondaxis/core";
import { privateDir } from "./accounts";

export const workspaceId = (cwd: string) => createHash("sha256").update(resolve(cwd)).digest("hex");
export const modes = ["on-demand", "webhook", "interval"] as const;
export type Mode = (typeof modes)[number];
export function workerAccess(value: unknown) {
  if (value === "review" || value === "coding") return value;
  throw new Error("Choose review or coding access");
}
export type WorkerAccess = ReturnType<typeof workerAccess>;
export type Profile = {
  name: string;
  description: string;
  access: WorkerAccess | "builtin";
  mode: Mode;
  intervalMinutes: number | null;
  next: number | null;
  paused: boolean;
  session: string;
};
export type Job = {
  id: number;
  target: string;
  sender: string;
  text: string;
  origin: string | null;
  receipt: string | null;
  delivery?: string | null;
  /** The verified human who started this chain of work, set at push and never changed. */
  initiator?: Initiator | null;
  /** The Factory the initiator was recorded in. */
  initiatorFactory?: string | null;
  /** A keyed owner send (#986): the client key, the body digest the host compares
   *  on retry, and when it was queued. Never set on agent, wake or notice jobs. */
  requestKey?: string | null;
  digest?: string | null;
  queuedAt?: number | null;
  /** #1631: an owner send's stored file attachments, as references into the
   *  recipient session's attachment store. Never bytes. */
  files?: FileRef[] | null;
};
type JobRow = Omit<Job, "initiator" | "initiatorFactory" | "requestKey" | "queuedAt" | "files"> &
  { initiator: string | null; initiator_factory: string | null; request_key: string | null; queued_at: number | null; files: string | null };
const JOB_COLUMNS = "id,target,sender,text,origin,receipt,delivery,initiator,initiator_factory,request_key,digest,queued_at,files";
function job(row: JobRow | null): Job | null {
  if (!row) return null;
  const { initiator, initiator_factory, request_key, queued_at, files, ...rest } = row;
  return { ...rest, initiator: initiator ? JSON.parse(initiator) as Initiator : null, initiatorFactory: initiator_factory,
    requestKey: request_key, queuedAt: queued_at, files: files ? JSON.parse(files) as FileRef[] : null };
}
/** A keyed owner job that has not been handed to a turn yet. */
const PENDING = "status IN ('queued','steering')";
const BY_USER = "json_extract(sender,'$.kind')='user' AND json_extract(sender,'$.id')=?";

export function agentName(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) ||
    value.length > 40 ||
    value.startsWith("sk-") ||
    ["constructor", "prototype", "main"].includes(value)
  )
    throw new Error("Use a short lowercase agent name with letters, digits and hyphens.");
  return value;
}

export function content(raw: unknown, max: number) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > max || raw.includes("\0"))
    throw new Error("Missing or oversized agent content");
  return raw.trim();
}

export function wakeSettings(raw: Record<string, unknown>, now: number) {
  const mode = (raw.mode ?? "on-demand") as Mode;
  if (!modes.includes(mode)) throw new Error("Unknown wake mode");
  if (mode !== "interval") {
    if (raw.intervalMinutes != null) throw new Error("intervalMinutes requires interval mode");
    return { mode, intervalMinutes: null, next: null };
  }
  const intervalMinutes = raw.intervalMinutes;
  if (
    typeof intervalMinutes !== "number" ||
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < 1 ||
    intervalMinutes > 525600
  )
    throw new Error("Choose a positive whole number of minutes up to one year.");
  return { mode, intervalMinutes, next: now + intervalMinutes * 60_000 };
}

// This lock stays in place across resets. Both startup and reset must take
// it before reading the roster or the previous server's session mapping.
export function lockAgentDirectory(dir: string) {
  const lock = new Database(join(dir, "host.db"), { create: true });
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    const marker = join(dir, "reset.pending");
    if (existsSync(marker))
      throw new Error("An interrupted agent reset needs recovery. See " + marker + " for the backup location.");
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new Error("An agent host is already running for this workspace.");
    throw error;
  }
}

// Everything in a roster is workspace-local. The separate lock database
// holds one SQLite writer lock for the lifetime of the host, released on exit.
export class AgentStore {
  readonly dir: string;
  private db: Database;
  private lock?: Database;
  private claimed = false;
  constructor(root: string, cwd: string, exclusive = false) {
    this.dir = privateDir(join(privateDir(root), "agents", workspaceId(cwd)));
    if (exclusive) this.lock = lockAgentDirectory(this.dir);
    try {
      this.db = new Database(join(this.dir, "agents.db"), { create: true });
      // Progress readers can keep their snapshot while the host updates jobs.
      // The separate host.db writer lock still enforces one host per workspace.
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS profiles(name TEXT PRIMARY KEY, profile TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS prompts(name TEXT PRIMARY KEY, prompt TEXT NOT NULL, previous TEXT);
        CREATE TABLE IF NOT EXISTS jobs(
          id INTEGER PRIMARY KEY, target TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
          origin TEXT, receipt TEXT, delivery TEXT, status TEXT NOT NULL,
          UNIQUE(target, delivery)
        );
        CREATE INDEX IF NOT EXISTS pending ON jobs(target,status,id);
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
      // Nullable: rows from older hosts have no initiator and are resolved
      // or refused at delivery, never defaulted to the owner.
      const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(jobs)").all().map((c) => c.name));
      for (const name of ["initiator", "initiator_factory"])
        if (!columns.has(name)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} TEXT`);
      // Nullable: recovery attempts of a Queue wake. Older hosts ignore it.
      if (!columns.has("attempts")) this.db.exec("ALTER TABLE jobs ADD COLUMN attempts INTEGER");
      // Nullable: a keyed owner send's identity (#986). Older hosts ignore it.
      for (const [name, type] of [["request_key", "TEXT"], ["digest", "TEXT"], ["queued_at", "INTEGER"]])
        if (!columns.has(name!)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
      // Nullable: an owner send's FileRefs (#1631). Older hosts ignore it.
      if (!columns.has("files")) this.db.exec("ALTER TABLE jobs ADD COLUMN files TEXT");
    } catch (error) {
      this.lock?.close();
      throw error;
    }
  }
  claim() {
    if (this.claimed) throw new Error("An agent host is already running for this workspace.");
    this.lock ??= lockAgentDirectory(this.dir);
    // Keyed owner jobs a previous host had taken but maybe never appended, and
    // queued keyed image jobs whose images died with it: settled by Roles.
    this.interruptedKeyed = this.db.query<{ id: number }, []>(`SELECT id FROM jobs WHERE request_key IS NOT NULL
      AND (status='running' OR (status='queued' AND delivery LIKE 'image:%')) ORDER BY id`).all().map((r) => r.id);
    this.interruptedWakes = this.interruptActive();
    this.claimed = true;
  }
  /** Queue wake jobs a previous host left running, for once-only recovery. */
  interruptedWakes: number[] = [];
  /** Keyed owner jobs a previous host left running or could not keep (#986). */
  interruptedKeyed: number[] = [];
  /** At claim, every running job is interrupted and running wake jobs are
   *  returned for recovery. At close, a running wake or keyed owner job stays
   *  running so the next host can recover it (a crash leaves it running too). */
  private interruptActive(closing = false) {
    const wake = "(coalesce(delivery,'') LIKE 'factory:%' OR coalesce(delivery,'') LIKE 'task:%:wake:%')";
    const wakes = closing ? [] : this.db.query<{ id: number }, []>(`SELECT id FROM jobs WHERE status='running' AND ${wake}`)
      .all().map((r) => r.id);
    this.db.exec(`UPDATE jobs SET status='interrupted'
      WHERE (status='running'${closing ? ` AND NOT ${wake} AND request_key IS NULL` : ""}) OR (status='queued' AND delivery LIKE 'image:%')`);
    // A steer that no turn consumed is still owed to the worker.
    this.db.exec(`UPDATE jobs SET status='queued' WHERE status='steering'`);
    return wakes;
  }
  close() {
    try {
      if (this.claimed) this.interruptActive(true);
    } finally {
      this.db.close();
      this.lock?.close();
    }
  }
  load(): Profile[] {
    return this.db
      .query<{ profile: string }, []>("SELECT profile FROM profiles")
      .all()
      .map((row) => JSON.parse(row.profile));
  }
  save(profile: Profile) {
    this.db
      .query("INSERT OR REPLACE INTO profiles(name,profile) VALUES(?,?)")
      .run(profile.name, JSON.stringify(profile));
  }
  /** A workspace-wide host setting, stored as JSON. */
  setting<T>(key: string): T | undefined {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key=?").get(key);
    if (!row) return;
    try { return JSON.parse(row.value) as T; } catch { return; }
  }
  saveSetting(key: string, value: unknown) {
    if (value === undefined) this.db.query("DELETE FROM settings WHERE key=?").run(key);
    else this.db.query("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").run(key, JSON.stringify(value));
  }
  skill(name: string) {
    return join(this.dir, agentName(name), "SKILL.md");
  }
  writeSkill(profile: Profile, body: string, creating: boolean) {
    const path = this.skill(profile.name);
    privateDir(join(this.dir, profile.name));
    if (creating && existsSync(path)) throw new Error("A skill with that name already exists.");
    const tmp = path + "." + crypto.randomUUID();
    const md = [
      "---",
      "name: " + profile.name,
      "description: " + JSON.stringify(profile.description),
      "---",
      "",
      content(body, 32000),
      "",
    ].join("\n");
    writeFileSync(tmp, md, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  }
  /** The owner's prompt record for one registered agent in this workspace.
   * Keyed by the exact registered name, so every valid role name works. */
  prompt(name: string): OwnerPrompt | null {
    const row = this.db.query<{ prompt: string }, [string]>("SELECT prompt FROM prompts WHERE name=?").get(name);
    return storedPrompt(row?.prompt ?? null);
  }
  /** Store the next record; the prior record is kept in the same row. */
  writePrompt(name: string, next: OwnerPrompt) {
    this.db.query(`INSERT INTO prompts(name,prompt) VALUES(?,?)
      ON CONFLICT(name) DO UPDATE SET previous=prompts.prompt, prompt=excluded.prompt`).run(name, JSON.stringify(next));
  }
  keyPath(name: string) {
    return join(this.dir, "keys", name + ".key");
  }
  ensureKey(name: string) {
    privateDir(join(this.dir, "keys"));
    if (!existsSync(this.keyPath(name)))
      writeFileSync(this.keyPath(name), randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  }
  key(name: string) {
    return readFileSync(this.keyPath(name), "utf8");
  }
  /** Whether any job whose delivery key starts with this prefix was ever
   *  queued for the target (#1411: an image task's job, "image:<task>:…"). */
  hasDeliveryPrefix(name: string, prefix: string) {
    return !!this.db.query("SELECT 1 FROM jobs WHERE target=? AND substr(delivery, 1, ?)=?").get(name, prefix.length, prefix);
  }
  /** Whether a job with this delivery key was ever queued for the target. */
  hasDelivery(name: string, delivery: string) {
    return !!this.db.query("SELECT 1 FROM jobs WHERE target=? AND delivery=?").get(name, delivery);
  }
  /** #2320: jobs in this status that this user sent themselves. Their task wakes are notices, not sends. */
  countFrom(name: string, status: string, user: string) {
    return this.db
      .query<{ n: number }, [string, string, string]>(
        `SELECT count(*) AS n FROM jobs WHERE target=? AND status=? AND ${BY_USER} AND (delivery IS NULL OR delivery NOT GLOB 'task:*:wake:*')`)
      .get(name, status, user)!.n;
  }
  /** Whether a wake of this monitor is still queued, running or steering for the agent. */
  monitorOpen(name: string, monitor: string) {
    return !!this.db.query("SELECT 1 FROM jobs WHERE target=? AND status IN ('queued','running','steering') AND substr(delivery, 1, ?)=?")
      .get(name, ("monitor:" + monitor + ":").length, "monitor:" + monitor + ":");
  }
  /** Agents with a scheduled check that is running or about to. */
  checking() {
    return this.db.query<{ target: string }, []>(
      "SELECT target FROM jobs WHERE status IN ('queued','running') AND delivery GLOB 'monitor:*'").all().map((r) => r.target);
  }
  count(name: string, status: string) {
    return this.db
      .query<{ n: number }, [string, string]>("SELECT count(*) AS n FROM jobs WHERE target=? AND status=?")
      .get(name, status)!.n;
  }
  push(
    name: string,
    sender: Principal,
    text: string,
    opts: { origin?: string; receipt?: string; delivery?: string; initiator?: Initiator | null; factory?: string | null; requestKey?: string; digest?: string; files?: readonly FileRef[] } = {},
  ) {
    if (
      opts.delivery &&
      this.db.query("SELECT id FROM jobs WHERE target=? AND delivery=?").get(name, opts.delivery)
    )
      return null;
    if (this.count(name, "queued") >= 100) throw new Error("Agent inbox is full");
    const r = this.db
      .query("INSERT INTO jobs(target,sender,text,origin,receipt,delivery,status,initiator,initiator_factory,request_key,digest,queued_at,files) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?,?)")
      .run(name, JSON.stringify(sender), text, opts.origin ?? null, opts.receipt ?? null, opts.delivery ?? null,
        opts.initiator ? JSON.stringify({ kind: "user", id: opts.initiator.id }) : null,
        opts.initiator ? opts.factory ?? null : null,
        opts.requestKey ?? null, opts.requestKey ? opts.digest ?? null : null, opts.requestKey ? Date.now() : null,
        opts.files?.length ? JSON.stringify(opts.files) : null);
    return Number(r.lastInsertRowid);
  }
  queuedJobs(name: string) {
    return this.db.query<JobRow, [string]>(
      `SELECT ${JOB_COLUMNS} FROM jobs WHERE target=? AND status='queued' ORDER BY id LIMIT 16`,
    ).all(name).map((r) => job(r)!);
  }
  /** Fails every queued job sent by this principal. Returns how many. */
  failQueuedFrom(sender: Principal) {
    return this.db
      .query("UPDATE jobs SET status='failed' WHERE status='queued' AND json_extract(sender,'$.kind')=? AND json_extract(sender,'$.id')=?")
      .run(sender.kind, sender.id).changes;
  }
  take(name: string) {
    const claim = this.db.query<JobRow, [string]>(
      `UPDATE jobs SET status='running' WHERE id=(
        SELECT id FROM jobs WHERE target=? AND status='queued' ORDER BY id LIMIT 1
      ) RETURNING ${JOB_COLUMNS}`,
    );
    try {
      return job(claim.get(name));
    } catch (error) {
      // A competing writer prevented the atomic claim. Leave the job in
      // place for the next scheduler tick without blocking the other workers.
      if ((error as { code?: string }).code === "SQLITE_BUSY") return null;
      throw error;
    }
  }
  /** Hold a queued job while a live turn may consume it as a steer. */
  holdForSteer(id: number) {
    return this.db.query("UPDATE jobs SET status='steering' WHERE id=? AND status='queued'").run(id).changes === 1;
  }
  /** Return an unconsumed steer to its original queue position. */
  release(id: number) {
    this.db.query("UPDATE jobs SET status='queued' WHERE id=? AND status='steering'").run(id);
  }
  /** Record a proven initiator on a job that has none. A set one never changes. */
  stampInitiator(id: number, initiator: Initiator, factory: string | null) {
    this.db.query("UPDATE jobs SET initiator=?, initiator_factory=? WHERE id=? AND initiator IS NULL")
      .run(JSON.stringify({ kind: "user", id: initiator.id }), factory, id);
  }
  /** Keep a job whose initiator cannot be proven: not run, not failed, not dropped.
   *  Its delivery key keeps any re-push from duplicating it. */
  park(id: number) {
    this.db.query("UPDATE jobs SET status='parked' WHERE id=? AND status IN ('running','queued')").run(id);
  }
  parked() {
    return this.db.query<JobRow, []>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE status='parked' ORDER BY id`).all().map((r) => job(r)!);
  }
  /** Requeue a parked job for its adopting person, keeping its id and delivery key. */
  unpark(id: number, initiator: Initiator, factory: string | null) {
    return this.db.query(`UPDATE jobs SET status='queued',
        initiator=coalesce(initiator, ?), initiator_factory=CASE WHEN initiator IS NULL THEN ? ELSE initiator_factory END
      WHERE id=? AND status='parked'`).run(JSON.stringify({ kind: "user", id: initiator.id }), factory, id).changes === 1;
  }
  /** Host records only: the job a delivery receipt belongs to. */
  byReceipt(target: string, receipt: string) {
    return this.db.query<{ id: number; sender: string; delivery: string | null; initiator: string | null }, [string, string]>(
      "SELECT id, sender, delivery, initiator FROM jobs WHERE target=? AND receipt=?").all(target, receipt);
  }
  /** Jobs that may still run and carry no initiator. */
  unattributed() {
    return this.db.query<JobRow & { status: string }, []>(
      `SELECT ${JOB_COLUMNS},status FROM jobs WHERE initiator IS NULL AND status IN ('queued','steering','parked') ORDER BY id`).all()
      .map(({ status, ...r }) => ({ ...job(r)!, status }));
  }
  /** Requeue a Queue wake its worker did not read, once, keeping the job id
   *  and delivery key. False once its retry is spent. */
  retryWake(id: number, text: string) {
    return this.db.query(`UPDATE jobs SET status='queued', text=?, attempts=coalesce(attempts,0)+1
      WHERE id=? AND coalesce(attempts,0) < 1 AND status IN ('running','done','failed','interrupted')`).run(text, id).changes === 1;
  }
  job(id: number) {
    return job(this.db.query<JobRow, [number]>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id=?`).get(id));
  }
  /** The newest job of this user with this send key, in any status. */
  keyed(target: string, user: string, requestKey: string) {
    const row = this.db.query<JobRow & { status: string }, [string, string, string]>(
      `SELECT ${JOB_COLUMNS},status FROM jobs WHERE target=? AND request_key=? AND ${BY_USER} ORDER BY id DESC LIMIT 1`,
    ).get(target, requestKey, user);
    return row ? { ...job(row)!, status: row.status } : undefined;
  }
  /** This user's keyed jobs not yet handed to a turn, oldest first. Never
   *  parked, running, removed or finished ones. */
  pendingKeyed(target: string, user: string) {
    return this.db.query<JobRow, [string, string]>(
      `SELECT ${JOB_COLUMNS} FROM jobs WHERE target=? AND request_key IS NOT NULL AND ${PENDING} AND ${BY_USER} ORDER BY id`,
    ).all(target, user).map((r) => job(r)!);
  }
  /** 1-based place of a pending job in its worker's inbox. */
  position(target: string, id: number) {
    return this.db.query<{ n: number }, [string, number]>(`SELECT count(*) AS n FROM jobs WHERE target=? AND ${PENDING} AND id<=?`)
      .get(target, id)!.n;
  }
  /** Retire a queued job so it never runs: one conditional UPDATE, so either
   *  this or take() wins. The row stays as status 'removed' with no text, and
   *  its delivery key blocks any re-push. */
  retire(id: number) {
    return this.db.query("UPDATE jobs SET status='removed', text='' WHERE id=? AND status='queued'").run(id).changes === 1;
  }
  /** A handed-over keyed job its owner removed from the stream's queue. */
  markRemoved(id: number) {
    this.db.query("UPDATE jobs SET status='removed', text='' WHERE id=? AND status='running'").run(id);
  }
  /** Put back a keyed owner job a stopped host had taken before its input was
   *  appended, keeping its id, key and place. */
  requeueKeyed(id: number) {
    return this.db.query("UPDATE jobs SET status='queued' WHERE id=? AND status='interrupted' AND request_key IS NOT NULL")
      .run(id).changes === 1;
  }
  finish(id: number, status: "done" | "failed" | "interrupted") {
    // The full conversation stays in the ledger. Only the receipt is
    // needed for duplicate detection once delivery has completed.
    this.db
      .query("UPDATE jobs SET status=?, text=CASE WHEN ?='done' THEN '' ELSE text END WHERE id=?")
      .run(status, status, id);
  }
}
