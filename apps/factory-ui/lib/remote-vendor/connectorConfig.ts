// ~/.loxomi/remote/connector.json: the NON-secret settings LM uses to run the
// remote connector for the owner (#1770 W-C). The secret stays in the existing
// 0600 connector.secret file and is never written here.
//
// Written by the owner's explicit local action ("Enable remote access" in
// local Settings, through the owner-authenticated bridge), never from a
// browser-supplied value: the public values come from the deploy, and the
// workspace is this Factory's own id. LM re-reads the file every few seconds,
// so enabling or disabling takes effect without another restart.
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { remoteDir } from "./host";

export interface ConnectorConfig {
  version: 1;
  enabled: boolean;
  /** wss://relay.<domain>/v1/connect */
  relayUrl: string;
  /** The id the relay registered for connector.secret. A different id would open a second connector instead of replacing it. */
  connectorId: string;
  /** 64-hex workspace ids this connector serves. */
  workspaces: string[];
  googleClientId: string;
  workspaceDomain: string;
}
/** The deploy's public values: the same for every request, never secret. */
export type PublicRemoteValues = Pick<ConnectorConfig, "relayUrl" | "connectorId" | "googleClientId" | "workspaceDomain">;

export const connectorConfigPath = (dir = remoteDir()) => join(dir, "connector.json");
export const connectorSecretPath = (dir = remoteDir()) => join(dir, "connector.secret");

const WORKSPACE = /^[0-9a-f]{64}$/;
const CONNECTOR_ID = /^[a-z0-9-]{1,64}$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/;
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Validates a parsed connector.json. Throws with a plain reason. insecureLoopback: tests only (ws://127.0.0.1). */
export function parseConnectorConfig(raw: unknown, opts: { insecureLoopback?: boolean } = {}): ConnectorConfig {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  if (!o || o.version !== 1) throw new Error("connector.json: version 1 expected");
  if (typeof o.enabled !== "boolean") throw new Error("connector.json: enabled must be true or false");
  let url: URL;
  try { url = new URL(String(o.relayUrl)); } catch { throw new Error("connector.json: relayUrl is not a URL"); }
  const loopback = opts.insecureLoopback && url.protocol === "ws:" && url.hostname === "127.0.0.1";
  if (url.protocol !== "wss:" && !loopback) throw new Error("connector.json: relayUrl must be wss://");
  if (typeof o.connectorId !== "string" || !CONNECTOR_ID.test(o.connectorId)) throw new Error("connector.json: bad connectorId");
  if (!Array.isArray(o.workspaces) || o.workspaces.length === 0 || o.workspaces.length > 16 ||
      !o.workspaces.every((w) => typeof w === "string" && WORKSPACE.test(w)))
    throw new Error("connector.json: workspaces must be 1–16 workspace ids");
  if (typeof o.googleClientId !== "string" || !CLIENT_ID.test(o.googleClientId)) throw new Error("connector.json: bad googleClientId");
  if (typeof o.workspaceDomain !== "string" || !DOMAIN.test(o.workspaceDomain)) throw new Error("connector.json: bad workspaceDomain");
  return { version: 1, enabled: o.enabled, relayUrl: String(o.relayUrl), connectorId: o.connectorId, workspaces: [...new Set(o.workspaces as string[])],
    googleClientId: o.googleClientId, workspaceDomain: o.workspaceDomain };
}

/** null when absent. Throws when present but unsafe (not a regular file of this user, writable by others) or invalid. */
export function readConnectorConfig(dir = remoteDir(), opts: { insecureLoopback?: boolean } = {}): ConnectorConfig | null {
  const path = connectorConfigPath(dir);
  let st;
  try { st = lstatSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0 || st.size > 65_536)
    throw new Error("connector.json must be a regular file owned by you and not writable by others");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("connector.json is not valid JSON"); }
  return parseConnectorConfig(raw, opts);
}

/** Atomic 0600 write (temp file + rename) in a 0700 directory. */
function writePrivateJson(dir: string, name: string, value: unknown) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.()) throw new Error("remote directory must be a directory owned by you");
  const tmp = join(dir, name + "." + randomBytes(6).toString("hex") + ".tmp");
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, JSON.stringify(value, null, 2) + "\n");
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, join(dir, name));
}

export function writeConnectorConfig(config: ConnectorConfig, dir = remoteDir(), opts: { insecureLoopback?: boolean } = {}): ConnectorConfig {
  const valid = parseConnectorConfig(config, opts);
  writePrivateJson(dir, "connector.json", valid);
  return valid;
}

/** The owner's "Enable remote access": this workspace joins the served set; the deploy's public values are applied. */
export function enableConnector(workspace: string, values: PublicRemoteValues, dir = remoteDir(), opts: { insecureLoopback?: boolean } = {}): ConnectorConfig {
  if (!WORKSPACE.test(workspace)) throw new Error("bad workspace id");
  let prior: ConnectorConfig | null = null;
  try { prior = readConnectorConfig(dir, opts); } catch { prior = null; }
  const workspaces = prior && prior.connectorId === values.connectorId ? [...new Set([...prior.workspaces, workspace])] : [workspace];
  return writeConnectorConfig({ version: 1, enabled: true, ...values, workspaces }, dir, opts);
}

/** "Disable remote access": LM stops the connector within one poll. Values are kept for the next enable. */
export function disableConnector(dir = remoteDir(), opts: { insecureLoopback?: boolean } = {}): ConnectorConfig | null {
  const prior = readConnectorConfig(dir, opts);
  return prior ? writeConnectorConfig({ ...prior, enabled: false }, dir, opts) : null;
}

/** The only inherited variables the connector process keeps; everything else (provider keys, LM's token, stray REMOTE_*) is dropped. */
// SSH_AUTH_SOCK lets remote-machine links use the owner's SSH agent; LM_SSH_CONFIG is the tests' ssh config.
export const CHILD_ENV_KEEP: readonly string[] = ["HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SSH_AUTH_SOCK", "LM_SSH_CONFIG"];

/**
 * Makes env exactly CHILD_ENV_KEEP (where present) plus the REMOTE_* settings from
 * connector.json. The child applies it to its own process.env before loading the
 * connector, so nothing else survives even if it was started with a full environment.
 */
export function applyChildEnv(env: Record<string, string | undefined>, config: ConnectorConfig, dir = remoteDir()): void {
  for (const k of Object.keys(env)) if (!CHILD_ENV_KEEP.includes(k)) delete env[k];
  Object.assign(env, connectorEnv(config, dir));
}

/** The connector process's settings, as connector-main.ts reads them. */
export function connectorEnv(config: ConnectorConfig, dir = remoteDir()): Record<string, string> {
  return {
    REMOTE_RELAY_URL: config.relayUrl,
    REMOTE_CONNECTOR_ID: config.connectorId,
    REMOTE_WORKSPACES: JSON.stringify(config.workspaces),
    REMOTE_GOOGLE_CLIENT_ID: config.googleClientId,
    REMOTE_WORKSPACE_DOMAIN: config.workspaceDomain,
    REMOTE_CONNECTOR_SECRET_FILE: connectorSecretPath(dir),
  };
}

/**
 * The deploy's public values file: {version: 1, relayUrl, connectorId, googleClientId, workspaceDomain}.
 * packages/remote/remote.public.json is committed unconfigured (every value empty), so a copy of the
 * repository never targets another deployment's relay or OAuth client. A deployment keeps its real values
 * in packages/remote/remote.local.json (git-ignored, same fields), which wins when present.
 */
export const REMOTE_NOT_CONFIGURED = "Remote access isn't configured for this copy of LM. Put your relay and Google sign-in values in packages/remote/remote.local.json.";
const PUBLIC_FIELDS = ["relayUrl", "connectorId", "googleClientId", "workspaceDomain"] as const;

/** False when every public value is absent, null or blank (the committed placeholder); true when any is filled in. */
export function publicValuesConfigured(raw: unknown): boolean {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return PUBLIC_FIELDS.some(k => o[k] != null && !(typeof o[k] === "string" && (o[k] as string).trim() === ""));
}

/**
 * The values that apply: the file at localPath when it exists, else the committed ones. null when they are
 * unconfigured. Throws with the file's name when it is unreadable, not JSON, or partly or wrongly filled in.
 */
export function deploymentPublicValues(committed: unknown, localPath: string | null): PublicRemoteValues | null {
  let raw = committed, name = "remote.public.json";
  if (localPath && existsSync(localPath)) {
    name = basename(localPath);
    try { raw = JSON.parse(readFileSync(localPath, "utf8")); } catch { throw new Error(name + " is not valid JSON"); }
  }
  if (!publicValuesConfigured(raw)) return null;
  try { return parsePublicValues(raw); }
  catch (e) { throw new Error((e as Error).message.replace(/^(?:connector|remote\.public)\.json: /, name + ": ")); }
}

export function parsePublicValues(raw: unknown): PublicRemoteValues {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  // Validated with the same rules as connector.json, using a placeholder workspace.
  const c = parseConnectorConfig({ version: 1, enabled: false, relayUrl: o.relayUrl, connectorId: o.connectorId, workspaces: ["0".repeat(64)],
    googleClientId: o.googleClientId, workspaceDomain: o.workspaceDomain });
  if (!c.googleClientId.endsWith(".apps.googleusercontent.com")) throw new Error("remote.public.json: googleClientId must be a Google OAuth client id");
  return { relayUrl: c.relayUrl, connectorId: c.connectorId, googleClientId: c.googleClientId, workspaceDomain: c.workspaceDomain };
}

/**
 * The local Settings switch (op "remote-connector-set"). enabled: this workspace joins
 * connector.json with the deploy's public values; LM starts the connector within one poll.
 * disabled: LM stops it within one poll. Never takes values from a browser.
 */
export function setConnectorEnabled(enabled: boolean, target: { workspace: string; values: PublicRemoteValues }, dir = remoteDir()): ConnectorConfig | null {
  return enabled ? enableConnector(target.workspace, parsePublicValues(target.values), dir) : disableConnector(dir);
}

/**
 * Checks connector.secret by stat only: present, a regular file (not a link), owned by
 * this user, no group or other permissions. Its contents are never read here; the
 * connector process reads them itself. Returns a plain reason, or null when usable.
 */
export function secretProblem(dir = remoteDir()): string | null {
  let st;
  try { st = lstatSync(connectorSecretPath(dir)); } catch { return "connector.secret is missing, so the connector can't sign in to the relay."; }
  if (!st.isFile()) return "connector.secret must be a regular file.";
  if (st.uid !== process.getuid?.()) return "connector.secret must be owned by you.";
  if ((st.mode & 0o077) !== 0) return "connector.secret must be private to you (chmod 600).";
  return null;
}

/** LM's supervisor states. connected only while the relay socket is open. */
export type ConnectorState = "off" | "starting" | "connected" | "restarting" | "cooldown" | "replaced" | "locked" | "error";
export const CONNECTOR_STATES: readonly ConnectorState[] = ["off", "starting", "connected", "restarting", "cooldown", "replaced", "locked", "error"];
/** ~/.loxomi/remote/connector-status.json, written by the supervisor on each change. No secrets, ids or identities. */
export interface ConnectorStatusRecord { version: 1; state: ConnectorState; detail: string; since: string; host: number }
export const connectorStatusPath = (dir = remoteDir()) => join(dir, "connector-status.json");

export function writeConnectorStatus(rec: ConnectorStatusRecord, dir = remoteDir()) {
  writePrivateJson(dir, "connector-status.json", rec);
}

/** What the local Settings op "remote-connector" returns. */
export interface ConnectorStatusView { enabled: boolean; state: ConnectorState; detail: string; since: string | null }

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/**
 * The switch (connector.json) plus LM's live state (connector-status.json). A status
 * written by an LM that is no longer running is never reported: a dead host shows off,
 * never a stale "connected".
 */
export function readConnectorStatus(dir = remoteDir(), opts: { alive?: (pid: number) => boolean; insecureLoopback?: boolean } = {}): ConnectorStatusView {
  let config: ConnectorConfig | null;
  try { config = readConnectorConfig(dir, opts); } catch (e) { return { enabled: false, state: "error", detail: (e as Error).message, since: null }; }
  const enabled = config?.enabled === true;
  let rec: ConnectorStatusRecord | null = null;
  try {
    const path = connectorStatusPath(dir);
    const st = lstatSync(path);
    if (st.isFile() && st.uid === process.getuid?.() && (st.mode & 0o022) === 0 && st.size <= 65_536) {
      const r = JSON.parse(readFileSync(path, "utf8")) as Partial<ConnectorStatusRecord>;
      if (r.version === 1 && CONNECTOR_STATES.includes(r.state as ConnectorState) && typeof r.detail === "string" &&
          typeof r.since === "string" && Number.isInteger(r.host) && (r.host as number) > 0)
        rec = r as ConnectorStatusRecord;
    }
  } catch { rec = null; }
  const live = rec && (opts.alive ?? pidAlive)(rec.host) ? rec : null;
  if (live) return { enabled, state: live.state, detail: live.detail, since: live.since };
  if (!enabled) return { enabled, state: "off", detail: "Remote access is off.", since: null };
  return { enabled, state: "off", detail: rec
    ? "LM isn't running. The connector starts with LM."
    : "This LM doesn't run the connector yet. Restart LM once to turn it on.", since: null };
}
