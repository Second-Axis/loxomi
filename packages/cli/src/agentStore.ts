import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { storedPrompt, type OwnerPrompt } from "./agentPrompt";
import { join, resolve } from "node:path";
import { storedInitiator, type FileRef, type ImageAttachment, type Initiator, type Principal } from "@secondaxis/core";
import { privateDir } from "./accounts";
import type { Engine } from "./protocol";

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
  /** The ledger event that gave this job to its agent. "" while a turn has the job but not yet its input, null on a
   *  job that no turn took, or that an older host took. */
  input?: string | null;
  /** A stopped host cut off this job's turn, so it goes on (task 648). */
  cut?: Cut | null;
  /** A message that a turn's CLI was given and had not confirmed yet: where the CLI notes that it read it (task 729). */
  offer?: string | null;
  /** Since when it waits for an account with room (ms). Null once a turn worked on it (task 1494). */
  waits?: number | null;
};
/** input: the event that first asked for the work. said: events with what a person wrote to the turn while it ran.
 *  times: cuts in a row that each came soon after the turn began. task: the Queue task to go on with, when it is not the
 *  one this job delivered. by: "cli" when only its CLI ended and the host kept running, "length" when the
 *  CLI gave up on the turn because its answers were too long. Then times counts every cut. "account": no account could go on
 *  with it, which counts for nothing. */
export type Cut = { input: string; said?: string[]; times: number; task?: { id: number; revision: number | null }; by?: "cli" | "length" | "account" };
type JobRow = Omit<Job, "initiator" | "initiatorFactory" | "requestKey" | "queuedAt" | "files" | "cut"> &
  { initiator: string | null; initiator_factory: string | null; request_key: string | null; queued_at: number | null; files: string | null; cut: string | null };
const JOB_COLUMNS = "id,target,sender,text,origin,receipt,delivery,initiator,initiator_factory,request_key,digest,queued_at,files,input,cut,offer,waits";
function job(row: JobRow | null): Job | null {
  if (!row) return null;
  const { initiator, initiator_factory, request_key, queued_at, files, cut, ...rest } = row;
  return { ...rest, initiator: initiator ? JSON.parse(initiator) as Initiator : null, initiatorFactory: initiator_factory,
    requestKey: request_key, queuedAt: queued_at, files: files ? JSON.parse(files) as FileRef[] : null, cut: cut ? JSON.parse(cut) as Cut : null };
}
/** Jobs that wait for a turn: new ones, and ones that go on after a restart cut them off. An older host leaves the second
 *  kind alone, so after a way back nothing runs twice. */
const WAITING = "status IN ('queued','cut')";
/** A job with a person's answer to what its agent asked. A wake of an agent named "ask" is none. */
const ANSWER = "(delivery GLOB 'task:*:ask:*' AND delivery NOT GLOB 'task:*:wake:*')";
/** What an agent gets next: work that was cut off, which is still its running turn, then a person's answer, then the oldest job. */
const NEXT = `CASE WHEN status='cut' THEN 0 WHEN ${ANSWER} THEN 1 ELSE 2 END, id`;
/** An image send whose images only its host had: one of an older host, or a Queue record that waits for them again. */
const LOST_IMAGES = "status='queued' AND delivery LIKE 'image:%' AND id NOT IN (SELECT job FROM job_images)";
/** A keyed owner job that has not been handed to a turn yet. */
const PENDING = "status IN ('queued','steering')";
/** Every state of a job that is not over. */
export const ACTIVE = ["queued", "steering", "running", "cut", "stopping"];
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
        CREATE TABLE IF NOT EXISTS engines(pid INTEGER PRIMARY KEY, started INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS job_images(job INTEGER PRIMARY KEY, images TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS job_images_done AFTER UPDATE OF status ON jobs
          WHEN NEW.status IN ('done','failed','interrupted','removed') BEGIN DELETE FROM job_images WHERE job=NEW.id; END;
      `);
      // Nullable: a row of 8a17e39 has only the number and the time.
      const known = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(engines)").all().map((c) => c.name));
      for (const [name, type] of [["born", "INTEGER"], ["host", "INTEGER"], ["agent", "TEXT"]])
        if (!known.has(name!)) this.db.exec(`ALTER TABLE engines ADD COLUMN ${name} ${type}`);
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
      // Nullable: where a job's turn began and that a restart cut it off (task 648). Older hosts ignore both.
      // offer: what a CLI was given and had not confirmed (task 729).
      for (const name of ["input", "cut", "offer"]) if (!columns.has(name)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} TEXT`);
      // Nullable: since when a job waits for an account (task 1494). An older host starts it as any other.
      if (!columns.has("waits")) this.db.exec("ALTER TABLE jobs ADD COLUMN waits INTEGER");
      this.db.exec("CREATE INDEX IF NOT EXISTS jobs_via ON jobs(json_extract(initiator,'$.via')) WHERE json_extract(initiator,'$.via') IS NOT NULL");
    } catch (error) {
      this.lock?.close();
      throw error;
    }
  }
  claim() {
    if (this.claimed) throw new Error("An agent host is already running for this workspace.");
    this.lock ??= lockAgentDirectory(this.dir);
    this.interrupted = this.db.query<{ id: number }, []>(`SELECT id FROM jobs WHERE (status='running' AND coalesce(delivery,'') NOT GLOB 'dream:*')
      OR (${LOST_IMAGES} AND request_key IS NOT NULL) ORDER BY id`).all().map((r) => r.id);
    this.given = this.db.query<{ id: number; target: string }, []>(`SELECT id,target FROM jobs WHERE request_key IS NOT NULL AND ${PENDING} ORDER BY id`).all();
    this.settleStopped();
    this.claimed = true;
  }
  /** Jobs a previous host left running, however it ended, and keyed image sends whose images died with it. Each keeps its
   *  status until Roles settles it: it goes on, starts again, or is reported. */
  interrupted: number[] = [];
  /** People's messages that a previous host left waiting. A turn may have read one just as that host ended. */
  given: { id: number; target: string }[] = [];
  /** What is over once a host ends: a turn that a person stopped, and an unkeyed image send whose images only that host
   *  had. A keyed one waits for the next host, which tells its author. A running job stays running, at a stop as after a
   *  crash, so that the next host finds it. */
  private settleStopped() {
    this.db.exec(`UPDATE jobs SET status='interrupted'
      WHERE status='stopping' OR (${LOST_IMAGES} AND request_key IS NULL)`);
    // A dream is never resumed. The next one comes by itself.
    this.db.exec(`UPDATE jobs SET status=CASE status WHEN 'running' THEN 'interrupted' ELSE 'removed' END
      WHERE delivery GLOB 'dream:*' AND status IN ('queued','cut','running')`);
    // A steer that no turn consumed is still owed to the worker.
    this.db.exec(`UPDATE jobs SET status='queued' WHERE status='steering'`);
  }
  close() {
    try {
      if (this.claimed) this.settleStopped();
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
        `SELECT count(*) AS n FROM jobs WHERE target=? AND status=? AND ${BY_USER} AND (delivery IS NULL OR (delivery NOT GLOB 'task:*:wake:*' AND delivery NOT GLOB 'task:*:ask:*'))`)
      .get(name, status, user)!.n;
  }
  /** Whether a wake of this monitor is still queued, running or steering for the agent. */
  monitorOpen(name: string, monitor: string) {
    return !!this.db.query("SELECT 1 FROM jobs WHERE target=? AND status IN ('queued','cut','running','stopping','steering') AND substr(delivery, 1, ?)=?")
      .get(name, ("monitor:" + monitor + ":").length, "monitor:" + monitor + ":");
  }
  /** Agents with a scheduled check that is running or about to. */
  checking() {
    return this.db.query<{ target: string }, []>(
      "SELECT target FROM jobs WHERE status IN ('queued','cut','running') AND delivery GLOB 'monitor:*'").all().map((r) => r.target);
  }
  /** "queued" counts every job that waits for a turn. */
  count(name: string, status: string) {
    if (status === "queued")
      return this.db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM jobs WHERE target=? AND ${WAITING}`).get(name)!.n;
    return this.db
      .query<{ n: number }, [string, string]>("SELECT count(*) AS n FROM jobs WHERE target=? AND status=?")
      .get(name, status)!.n;
  }
  push(
    name: string,
    sender: Principal,
    text: string,
    opts: { origin?: string; receipt?: string; delivery?: string; initiator?: Initiator | null; factory?: string | null; requestKey?: string; digest?: string; files?: readonly FileRef[];
      /** Kept with the job until it is over, so that the next host still has them. */
      images?: readonly ImageAttachment[];
      /** It joins the running turn, so it takes no place in the inbox. */
      held?: boolean } = {},
  ) {
    if (
      opts.delivery &&
      this.db.query("SELECT id FROM jobs WHERE target=? AND delivery=?").get(name, opts.delivery)
    )
      return null;
    if (!opts.held && this.count(name, "queued") >= 100) throw new Error("Agent inbox is full");
    return this.db.transaction(() => {
      const r = this.db
        .query("INSERT INTO jobs(target,sender,text,origin,receipt,delivery,status,initiator,initiator_factory,request_key,digest,queued_at,files) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(name, JSON.stringify(sender), text, opts.origin ?? null, opts.receipt ?? null, opts.delivery ?? null, opts.held ? "steering" : "queued",
          opts.initiator ? storedInitiator(opts.initiator) : null,
          opts.initiator ? opts.factory ?? null : null,
          opts.requestKey ?? null, opts.requestKey ? opts.digest ?? null : null, opts.requestKey ? Date.now() : null,
          opts.files?.length ? JSON.stringify(opts.files) : null);
      const id = Number(r.lastInsertRowid);
      if (opts.images?.length) this.db.query("INSERT INTO job_images(job,images) VALUES(?,?)").run(id, JSON.stringify(opts.images));
      return id;
    })();
  }
  /** The images of every message that is not over. */
  savedImages() {
    return this.db.query<{ id: number; name: string; images: string }, []>(
      "SELECT jobs.id AS id, target AS name, images FROM job_images JOIN jobs ON jobs.id=job").all()
      .map((r) => ({ ...r, images: JSON.parse(r.images) as ImageAttachment[] }));
  }
  /** A CLI was given this message. */
  offer(id: number, receipt: string) {
    this.db.query("UPDATE jobs SET offer=? WHERE id=?").run(receipt, id);
  }
  /** Whether a person's own chat message, or their answer to what this agent asked, waits for its turn. That person counts on
   *  it going on at once. */
  personWaits(name: string) {
    return !!this.db.query(`SELECT 1 FROM jobs WHERE target=? AND status='queued' AND (${ANSWER} OR
      (json_extract(sender,'$.kind')='user' AND (delivery IS NULL OR delivery GLOB 'image:*')))`).get(name);
  }
  /** What waits for this agent, in the order in which it gets it. */
  queuedJobs(name: string) {
    return this.db.query<JobRow, [string]>(
      `SELECT ${JOB_COLUMNS} FROM jobs WHERE target=? AND status='queued' ORDER BY ${NEXT} LIMIT 16`,
    ).all(name).map((r) => job(r)!);
  }
  /** All that waits for a turn of this agent, in the order in which it gets it. */
  waiting(name: string) {
    return this.db.query<JobRow, [string]>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE target=? AND ${WAITING} ORDER BY ${NEXT}`).all(name).map((r) => job(r)!);
  }
  /** What waited for an account when the last host ended. */
  heldForAccount() {
    return this.db.query<JobRow, []>(`SELECT ${JOB_COLUMNS} FROM jobs WHERE waits IS NOT NULL AND ${WAITING} ORDER BY id`).all().map((r) => job(r)!);
  }
  /** No account could take this job, so it goes back to its place in the line. text: that of a wake whose turn had begun.
   *  This is no failed try, so it counts as none. */
  hold(id: number, at: number, text?: string) {
    this.db.query("UPDATE jobs SET status=CASE WHEN cut IS NULL THEN 'queued' ELSE 'cut' END, waits=coalesce(waits,?1), input=NULL, text=coalesce(?2,text) WHERE id=?3 AND status IN ('running','done')")
      .run(at, text ?? null, id);
  }
  /** It waits behind others that found no account. */
  waitsSince(id: number, at: number) { this.db.query(`UPDATE jobs SET waits=? WHERE id=? AND waits IS NULL AND ${WAITING}`).run(at, id); }
  /** A turn works on it again. */
  worked(id: number) { this.db.query("UPDATE jobs SET waits=NULL WHERE id=?").run(id); }
  /** The person wants it now, however long it waited. */
  sendNow(id: number, at: number) {
    return this.db.query(`UPDATE jobs SET waits=NULL, queued_at=? WHERE id=? AND ${WAITING}`).run(at, id).changes === 1;
  }
  /** A message whose turn had begun when no account could go on, taken back by its author. */
  withdraw(id: number) {
    return this.db.query("UPDATE jobs SET status='removed', text='' WHERE id=? AND status='cut' AND waits IS NOT NULL").run(id).changes > 0;
  }
  /** The delivery keys of all jobs that wait for a turn of this agent. */
  waitingDeliveries(name: string) {
    return this.db.query<{ delivery: string | null }, [string]>(`SELECT delivery FROM jobs WHERE target=? AND ${WAITING}`).all(name);
  }
  /** Fails every queued job sent by this principal. Returns how many. */
  failQueuedFrom(sender: Principal) {
    return this.db
      .query("UPDATE jobs SET status='failed' WHERE status IN ('queued','cut') AND json_extract(sender,'$.kind')=? AND json_extract(sender,'$.id')=?")
      .run(sender.kind, sender.id).changes;
  }
  /** The next job of this agent, or this one of its waiting jobs. */
  take(name: string, id?: number) {
    const claim = this.db.query<JobRow, [string, number | null]>(
      `UPDATE jobs SET status='running', input='' WHERE id=(
        SELECT id FROM jobs WHERE target=?1 AND ${WAITING} AND (?2 IS NULL OR id=?2) ORDER BY ${NEXT} LIMIT 1
      ) RETURNING ${JOB_COLUMNS}`,
    );
    try {
      return job(claim.get(name, id ?? null));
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
  /** The running turn took this held job in, and it is over when that turn is. If the host ends first, the next one finds it. */
  joined(id: number) {
    this.db.query("UPDATE jobs SET status='running' WHERE id=? AND status='steering'").run(id);
  }
  /** Return an unconsumed steer to its original queue position. */
  release(id: number) {
    this.db.query("UPDATE jobs SET status='queued' WHERE id=? AND status='steering'").run(id);
  }
  /** Record a proven initiator on a job that has none. A set one never changes. */
  stampInitiator(id: number, initiator: Initiator, factory: string | null) {
    this.db.query("UPDATE jobs SET initiator=?, initiator_factory=? WHERE id=? AND initiator IS NULL")
      .run(storedInitiator(initiator), factory, id);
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
      WHERE id=? AND status='parked'`).run(storedInitiator(initiator), factory, id).changes === 1;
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
  /** Whether a job for this request from outside LM waits or runs (Initiator.via). */
  requestRuns(via: string) {
    return !!this.db.query(`SELECT 1 FROM jobs WHERE json_extract(initiator,'$.via')=? AND status IN (${ACTIVE.map(() => "?").join()}) LIMIT 1`).get(via, ...ACTIVE);
  }
  /** The state of one agent's job with this delivery key. */
  delivery(target: string, delivery: string) {
    return this.db.query<{ id: number; status: string }, [string, string]>("SELECT id, status FROM jobs WHERE target=? AND delivery=?").get(target, delivery) ?? undefined;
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
  /** This user's keyed jobs not yet handed to a turn, or stopped in one because no account had room, oldest first. Never
   *  parked, running, removed or finished ones. */
  pendingKeyed(target: string, user: string) {
    return this.db.query<JobRow, [string, string]>(
      `SELECT ${JOB_COLUMNS} FROM jobs WHERE target=? AND request_key IS NOT NULL AND (${PENDING} OR (status='cut' AND waits IS NOT NULL)) AND ${BY_USER} ORDER BY id`,
    ).all(target, user).map((r) => job(r)!);
  }
  /** 1-based place of a person's pending message in its worker's inbox. */
  position(target: string, id: number) {
    return this.db.query<{ n: number }, [string, number]>(`SELECT count(*) AS n FROM jobs WHERE target=? AND ${PENDING} AND (id<=? OR ${ANSWER})`)
      .get(target, id)!.n;
  }
  /** Retire a queued job so it never runs: one conditional UPDATE, so either
   *  this or take() wins. The row stays as status 'removed' with no text, and
   *  its delivery key blocks any re-push. */
  retire(id: number) {
    return this.db.query("UPDATE jobs SET status='removed', text='' WHERE id=? AND status='queued'").run(id).changes > 0; // Its images count too.
  }
  /** A handed-over keyed job its owner removed from the stream's queue. */
  markRemoved(id: number) {
    this.db.query("UPDATE jobs SET status='removed', text='' WHERE id=? AND status='running'").run(id);
  }
  /** The turn of this job has its input: this ledger event. */
  began(id: number, input: string) {
    this.db.query("UPDATE jobs SET input=? WHERE id=?").run(input, id);
  }
  /** A person stopped this agent's turn. That is final, also when the host ends before the turn does. */
  stopping(name: string) {
    this.db.query("UPDATE jobs SET status='stopping' WHERE target=? AND status='running'").run(name);
  }
  /** Give a job of a stopped host, or one whose CLI ended early, its turn: again from the start, or on from where it was cut off. The job keeps its id, key and place. */
  resume(id: number, cut?: Cut | null, waits: number | null = null) {
    this.db.query("UPDATE jobs SET status=?, cut=?, waits=coalesce(waits,?) WHERE id=? AND status='running'")
      .run(cut ? "cut" : "queued", cut ? JSON.stringify(cut) : null, waits, id);
  }
  /** Whether this job waits for a turn. */
  waits(id: number) {
    return !!this.db.query(`SELECT 1 FROM jobs WHERE id=? AND ${WAITING}`).get(id);
  }
  /** A CLI process of this host started or ended. */
  engine(e: Engine, running: boolean) {
    if (running) this.db.query("INSERT OR REPLACE INTO engines(pid,started,born,host,agent) VALUES(?,?,?,?,?)").run(e.pid, e.started, e.born, e.host, e.agent);
    // The system may have given the number to a newer CLI, whose record stays.
    else this.db.query("DELETE FROM engines WHERE pid=? AND started=?").run(e.pid, e.started);
  }
  /** The CLI processes a previous host never saw end. Each stays on record until it is known to be gone. */
  leftovers() {
    return this.db.query<Engine, []>("SELECT pid,started,born,host,agent FROM engines").all();
  }
  /** stopped and unread are for a message whose turn ended before it read it. They are no turns, so nothing counts them. */
  finish(id: number, status: "done" | "failed" | "interrupted" | "stopped" | "unread") {
    // The full conversation stays in the ledger. Only the receipt is
    // needed for duplicate detection once delivery has completed.
    this.db
      .query("UPDATE jobs SET status=?, text=CASE WHEN ?='done' THEN '' ELSE text END WHERE id=?")
      .run(status, status, id);
  }
}
