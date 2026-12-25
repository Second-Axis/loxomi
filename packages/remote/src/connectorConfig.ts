// ~/.loxomi/remote/connector.json: the NON-secret settings LM uses to run the
// remote connector for the owner (#1770 W-C). The secret stays in the existing
// 0600 connector.secret file and is never written here.
//
// Written by the owner's explicit local action ("Enable remote access" in
// local Settings, through the owner-authenticated bridge), never from a
// browser-supplied value: the public values come from the deploy, and the
// workspace is this Factory's own id. LM re-reads the file every few seconds,
// so enabling or disabling takes effect without another restart.
//
// Local mode (`local`): LM also runs the relay on this machine and serves the page from it.
// The owner gives the public https address their own reverse proxy or tunnel forwards here,
// in the CLI or in local Settings; the connector then dials the relay over loopback.
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { isIP } from "node:net";
import { basename, join } from "node:path";
import { remoteDir } from "./host";
import { isEmailId } from "./memberid";

/** The relay LM runs on this machine, behind the owner's own https front. */
export interface LocalRelay {
  /** The bare https origin that reaches the relay from outside: the page's address, the relay's allowed origin and the Google origin. */
  publicUrl: string;
  /** The address the relay listens on. 127.0.0.1 unless the front runs on another machine. */
  host: string;
  port: number;
}
export interface ConnectorConfig {
  version: 1;
  enabled: boolean;
  /** wss://relay.<domain>/v1/connect. With `local`: ws://127.0.0.1:<port>/v1/connect, the only ws:// ever accepted. */
  relayUrl: string;
  /** The id the relay registered for connector.secret. A different id would open a second connector instead of replacing it. */
  connectorId: string;
  /** 64-hex workspace ids this connector serves. */
  workspaces: string[];
  googleClientId: string;
  /** LM.app's own Google client (type "Desktop app"), whose tokens the relay and the connector accept too. */
  nativeClientId?: string;
  /** That client's secret, which the page's config.js publishes for LM.app: Google can't keep a desktop app's secret
   *  confidential either. Here only with `local`, where LM builds the page from this file. The connector never gets it. */
  nativeClientSecret?: string;
  /** The hosted page's https origin, which a new LM.app needs to find this Factory. With `local` it is local.publicUrl. */
  pageUrl?: string;
  /** The Google Workspace domain whose accounts may sign in, or "" for sign-in by invitation. */
  workspaceDomain: string;
  /** Without a domain: the Google account that may ask for owner access. Factory teammates may sign in too, nobody else. */
  ownerEmail?: string;
  local?: LocalRelay;
}
/** The deploy's public values: the same for every request, never secret. */
export type PublicRemoteValues = Pick<ConnectorConfig, "relayUrl" | "connectorId" | "googleClientId" | "nativeClientId" | "pageUrl" | "workspaceDomain" | "ownerEmail">;

export const connectorConfigPath = (dir = remoteDir()) => join(dir, "connector.json");
export const connectorSecretPath = (dir = remoteDir()) => join(dir, "connector.secret");

const WORKSPACE = /^[0-9a-f]{64}$/;
const CONNECTOR_ID = /^[a-z0-9-]{1,64}$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/;
const NATIVE_ID = /^[A-Za-z0-9-]{1,256}\.apps\.googleusercontent\.com$/;
const NATIVE_SECRET = /^[A-Za-z0-9_-]{8,128}$/;
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Validates a parsed connector.json. Throws with a plain reason. insecureLoopback: tests only (ws://127.0.0.1). */
export function parseConnectorConfig(raw: unknown, opts: { insecureLoopback?: boolean } = {}): ConnectorConfig {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  if (!o || o.version !== 1) throw new Error("connector.json: version 1 expected");
  if (typeof o.enabled !== "boolean") throw new Error("connector.json: enabled must be true or false");
  const local = o.local === undefined ? undefined : parseLocalRelay(o.local);
  let url: URL;
  try { url = new URL(String(o.relayUrl)); } catch { throw new Error("connector.json: relayUrl is not a URL"); }
  if (local && o.relayUrl !== localRelayUrl(local.port)) throw new Error("connector.json: with a local relay, relayUrl must be " + localRelayUrl(local.port));
  const loopback = opts.insecureLoopback && url.protocol === "ws:" && url.hostname === "127.0.0.1";
  if (url.protocol !== "wss:" && !loopback && !local) throw new Error("connector.json: relayUrl must be wss://");
  if (typeof o.connectorId !== "string" || !CONNECTOR_ID.test(o.connectorId)) throw new Error("connector.json: bad connectorId");
  if (!Array.isArray(o.workspaces) || o.workspaces.length === 0 || o.workspaces.length > 16 ||
      !o.workspaces.every((w) => typeof w === "string" && WORKSPACE.test(w)))
    throw new Error("connector.json: workspaces must be 1–16 workspace ids");
  if (typeof o.googleClientId !== "string" || !CLIENT_ID.test(o.googleClientId)) throw new Error("connector.json: bad googleClientId");
  const byInvitation = (o.workspaceDomain === "" || o.workspaceDomain == null) && o.ownerEmail != null;
  if (!byInvitation && (typeof o.workspaceDomain !== "string" || !DOMAIN.test(o.workspaceDomain)))
    throw new Error("connector.json: bad workspaceDomain" + (o.workspaceDomain ? "" : ". Without a Google Workspace domain, set ownerEmail"));
  const ownerEmail = byInvitation ? String(o.ownerEmail).trim().toLowerCase() : "";
  if (byInvitation && !isEmailId(ownerEmail)) throw new Error("connector.json: ownerEmail must be an email address");
  return { version: 1, enabled: o.enabled, relayUrl: String(o.relayUrl), connectorId: o.connectorId, workspaces: [...new Set(o.workspaces as string[])],
    googleClientId: o.googleClientId, ...parseNativeClient(o), ...(blank(o.pageUrl) ? {} : { pageUrl: parsePageUrl(o.pageUrl) }), workspaceDomain: byInvitation ? "" : o.workspaceDomain as string,
    ...(byInvitation ? { ownerEmail } : {}), ...(local ? { local } : {}) };
}

const blank = (v: unknown) => v == null || (typeof v === "string" && v.trim() === "");
function parsePageUrl(value: unknown): string {
  try { return publicOrigin(value); } catch { throw new Error("connector.json: pageUrl must be the page's https address without a path"); }
}
/** LM.app's Google client. Never the page's own client: this one's secret is published, and a web client's must not be. No message holds a value. */
function parseNativeClient(o: Record<string, unknown>): Pick<ConnectorConfig, "nativeClientId" | "nativeClientSecret"> {
  const id = o.nativeClientId, secret = o.nativeClientSecret;
  if (blank(id)) {
    if (!blank(secret)) throw new Error("connector.json: nativeClientSecret needs nativeClientId");
    return {};
  }
  if (typeof id !== "string" || !NATIVE_ID.test(id)) throw new Error("connector.json: nativeClientId must be a Google OAuth client id");
  if (id === o.googleClientId) throw new Error("connector.json: nativeClientId must be a client of its own, of type Desktop app, not the page's client");
  if (blank(secret)) return { nativeClientId: id };
  if (typeof secret !== "string" || !NATIVE_SECRET.test(secret)) throw new Error("connector.json: bad nativeClientSecret");
  return { nativeClientId: id, nativeClientSecret: secret };
}

/** The two values of the JSON file that Google offers for a new client. Only a "Desktop app" client's file is taken. No message holds a value. */
export function nativeClientFile(text: string): { nativeClientId: string; nativeClientSecret?: string } {
  let raw: { installed?: { client_id?: unknown; client_secret?: unknown }; web?: unknown } | null = null;
  try { raw = JSON.parse(text); } catch { /* reported below */ }
  if (raw && typeof raw === "object" && raw.web) throw new Error("That file is for a web client. Create a client of type Desktop app and use its file.");
  const c = raw && typeof raw === "object" ? raw.installed : undefined;
  if (!c || typeof c !== "object" || blank(c.client_id)) throw new Error("That isn't the JSON file of a Google client of type Desktop app.");
  try { return parseNativeClient({ nativeClientId: c.client_id, nativeClientSecret: c.client_secret }) as { nativeClientId: string; nativeClientSecret?: string }; }
  catch (e) { throw new Error((e as Error).message.replace(/^connector\.json: /, "That file can't be used: ")); }
}

export const LOCAL_HOST = "127.0.0.1";
export const LOCAL_PORT = 8787;
/** Where the connector finds the relay on this machine. */
export const localRelayUrl = (port: number) => "ws://127.0.0.1:" + port + "/v1/connect";

/** The bare https origin of a public address, with or without a trailing slash. */
export function publicOrigin(value: unknown): string {
  let url: URL | null = null;
  try { url = new URL(String(value ?? "").trim()); } catch { /* reported below */ }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("The public URL must be an https address without a path, such as https://lm.example.com");
  return url.origin;
}
function parseLocalRelay(raw: unknown): LocalRelay {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const publicUrl = publicOrigin(o.publicUrl);
  if (typeof o.host !== "string" || !isIP(o.host)) throw new Error("The relay's bind host must be an IP address, such as 127.0.0.1");
  if (!Number.isInteger(o.port) || (o.port as number) < 1 || (o.port as number) > 65535) throw new Error("The relay's port must be 1–65535");
  return { publicUrl, host: o.host, port: o.port as number };
}

/** null when absent. Throws when present but unsafe (not a regular file of this user, writable by others) or invalid. */
export function readConnectorConfig(dir = remoteDir(), opts: { insecureLoopback?: boolean } = {}): ConnectorConfig | null {
  return readConfigFile(connectorConfigPath(dir), opts);
}
function readConfigFile(path: string, opts: { insecureLoopback?: boolean } = {}): ConnectorConfig | null {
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

// Local mode. What connector.json held before it is kept beside it, so stopping goes back to exactly that.
const previousPath = (dir: string) => join(dir, "connector.previous.json");
const lastLocalPath = (dir: string) => join(dir, "connector.local.json");

export interface LocalRelaySettings { publicUrl: string; host?: string; port?: number; googleClientId: string; workspaceDomain?: string; ownerEmail?: string;
  /** LM.app's Google client. Left out: the one used here before, while the page's client is the same. */
  nativeClientId?: string; nativeClientSecret?: string }

function lastLocal(dir: string): { config: ConnectorConfig | null; current: boolean } {
  const current = readConnectorConfig(dir);
  return current?.local ? { config: current, current: true } : { config: readConfigFile(lastLocalPath(dir)), current: false };
}

/** The local relay's settings: the ones in use, else the last ones used on this machine, else null. */
export function localRelaySettings(dir = remoteDir()): (Required<Omit<LocalRelaySettings, "ownerEmail" | "nativeClientId" | "nativeClientSecret">> & { ownerEmail: string; on: boolean }) | null {
  const { config: c, current } = lastLocal(dir);
  if (!c?.local) return null;
  return { on: current && c.enabled, ...c.local, googleClientId: c.googleClientId, workspaceDomain: c.workspaceDomain, ownerEmail: c.ownerEmail ?? "" };
}

/** Run the relay on this machine for this workspace and the ones already served. Creates connector.secret when missing. */
export function startLocalRelay(workspace: string, settings: LocalRelaySettings, dir = remoteDir()): ConnectorConfig {
  if (!WORKSPACE.test(workspace)) throw new Error("bad workspace id");
  if (!settings.googleClientId?.endsWith(".apps.googleusercontent.com")) throw new Error("A Google OAuth web client ID is needed, ending in .apps.googleusercontent.com");
  if (!settings.workspaceDomain?.trim() && !settings.ownerEmail?.trim()) throw new Error("Give your Google account's email, or a Google Workspace domain");
  const prior = readConnectorConfig(dir);
  const port = settings.port ?? LOCAL_PORT;
  const last = settings.nativeClientId ? null : lastLocal(dir).config;
  const native = settings.nativeClientId ? settings : last?.googleClientId === settings.googleClientId ? last : null;
  let next: ConnectorConfig;
  try {
    next = parseConnectorConfig({ version: 1, enabled: true, relayUrl: localRelayUrl(port), connectorId: "local",
      workspaces: [...new Set([...prior?.workspaces ?? [], workspace])], googleClientId: settings.googleClientId,
      ...(native?.nativeClientId ? { nativeClientId: native.nativeClientId, nativeClientSecret: native.nativeClientSecret } : {}),
      workspaceDomain: settings.workspaceDomain?.trim().toLowerCase() ?? "", ...(settings.ownerEmail ? { ownerEmail: settings.ownerEmail } : {}),
      local: { publicUrl: publicOrigin(settings.publicUrl), host: settings.host ?? LOCAL_HOST, port } });
  } catch (e) { throw new Error((e as Error).message.replace(/^connector\.json: /, "")); }
  if (prior && !prior.local) writePrivateJson(dir, "connector.previous.json", prior);
  ensureSecret(dir);
  return writeConnectorConfig(next, dir);
}

/** Stop the local relay and go back to the settings from before it, on or off as they were. Without any, remote access is off. */
export function stopLocalRelay(dir = remoteDir()): ConnectorConfig | null {
  const current = readConnectorConfig(dir);
  if (!current?.local) return current;
  const before = readConfigFile(previousPath(dir));
  if (!before) return writeConnectorConfig({ ...current, enabled: false }, dir);
  writePrivateJson(dir, "connector.local.json", current);
  writeConnectorConfig(before, dir);
  unlinkSync(previousPath(dir));
  return before;
}

/** The main switch while the relay is local: this workspace joins and the same relay starts again. null when it isn't local. */
export function resumeLocalRelay(workspace: string, dir = remoteDir()): ConnectorConfig | null {
  const current = readConnectorConfig(dir);
  if (!current?.local) return null;
  if (!WORKSPACE.test(workspace)) throw new Error("bad workspace id");
  return writeConnectorConfig({ ...current, enabled: true, workspaces: [...new Set([...current.workspaces, workspace])] }, dir);
}

/** connector.secret when there is none yet: 64 random characters, 0600, as scripts/connector-secret.sh makes it. Never replaces one. */
function ensureSecret(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let fd: number;
  try { fd = openSync(connectorSecretPath(dir), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return; throw e; }
  try { writeSync(fd, randomBytes(48).toString("base64")); fsyncSync(fd); } finally { closeSync(fd); }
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
    ...(config.nativeClientId ? { REMOTE_GOOGLE_NATIVE_CLIENT_ID: config.nativeClientId } : {}),
    REMOTE_WORKSPACE_DOMAIN: config.workspaceDomain,
    REMOTE_CONNECTOR_SECRET_FILE: connectorSecretPath(dir),
    ...(config.ownerEmail ? { REMOTE_OWNER_EMAIL: config.ownerEmail } : {}),
    ...(config.local ? { REMOTE_LOCAL_RELAY: "1" } : {}),
  };
}

/** The local relay's settings, as relay-main.ts reads them. secretSha256: the hash of connector.secret, never the secret. */
export function localRelayEnv(config: ConnectorConfig, o: { secretSha256: string; webDir: string; name: (workspace: string) => string }): Record<string, string> {
  const local = config.local;
  if (!local) throw new Error("connector.json: no local relay");
  // The connector always dials 127.0.0.1, so a relay bound to another address listens there too.
  const loopbackToo = !["127.0.0.1", "0.0.0.0", "::"].includes(local.host);
  return {
    REMOTE_HOST: local.host + (loopbackToo ? ",127.0.0.1" : ""),
    PORT: String(local.port),
    REMOTE_ALLOWED_ORIGIN: local.publicUrl,
    REMOTE_GOOGLE_CLIENT_ID: config.googleClientId,
    ...(config.nativeClientId ? { REMOTE_GOOGLE_NATIVE_CLIENT_ID: config.nativeClientId } : {}),
    ...(config.workspaceDomain ? { REMOTE_WORKSPACE_DOMAIN: config.workspaceDomain } : { REMOTE_SIGN_IN: "invited" }),
    REMOTE_CONNECTORS: JSON.stringify([{ id: config.connectorId, secretSha256: o.secretSha256,
      workspaces: config.workspaces.map(id => ({ id, name: o.name(id) })) }]),
    REMOTE_WEB_DIR: o.webDir,
  };
}

/**
 * The deploy's public values file: {version: 1, relayUrl, connectorId, googleClientId, workspaceDomain}, and for LM.app,
 * optionally, {pageUrl, nativeClientId, nativeClientSecret}.
 * packages/remote/remote.public.json is committed unconfigured (every value empty), so a copy of the
 * repository never targets another deployment's relay or OAuth client. A deployment keeps its real values
 * in packages/remote/remote.local.json (git-ignored, same fields), which wins when present.
 */
export const REMOTE_NOT_CONFIGURED = "This LM has no relay yet. Turn on “Run the relay on this Mac” below. If your relay runs elsewhere, put its values in packages/remote/remote.local.json.";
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
    googleClientId: o.googleClientId, nativeClientId: o.nativeClientId, nativeClientSecret: o.nativeClientSecret, pageUrl: o.pageUrl,
    workspaceDomain: o.workspaceDomain, ...(o.ownerEmail ? { ownerEmail: o.ownerEmail } : {}) });
  if (!c.googleClientId.endsWith(".apps.googleusercontent.com")) throw new Error("remote.public.json: googleClientId must be a Google OAuth client id");
  // Without the Mac client's secret: only the page's build needs it (build-web.mjs reads it from the same file).
  return { relayUrl: c.relayUrl, connectorId: c.connectorId, googleClientId: c.googleClientId, ...(c.nativeClientId ? { nativeClientId: c.nativeClientId } : {}),
    ...(c.pageUrl ? { pageUrl: c.pageUrl } : {}), workspaceDomain: c.workspaceDomain, ...(c.ownerEmail ? { ownerEmail: c.ownerEmail } : {}) };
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
export interface ConnectorStatusRecord { version: 1; state: ConnectorState; detail: string; since: string; host: number;
  /** Where agents elsewhere connect (task 886), as the relay last said it. Absent when it offers none. */
  mcpUrl?: string }
export const connectorStatusPath = (dir = remoteDir()) => join(dir, "connector-status.json");

export function writeConnectorStatus(rec: ConnectorStatusRecord, dir = remoteDir()) {
  writePrivateJson(dir, "connector-status.json", rec);
}

/** What the local Settings op "remote-connector" returns. */
export interface ConnectorStatusView { enabled: boolean; state: ConnectorState; detail: string; since: string | null; mcpUrl?: string }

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
  if (live) return { enabled, state: live.state, detail: live.detail, since: live.since, ...(enabled && typeof live.mcpUrl === "string" ? { mcpUrl: live.mcpUrl } : {}) };
  if (!enabled) return { enabled, state: "off", detail: "Remote access is off.", since: null };
  return { enabled, state: "off", detail: rec
    ? "LM isn't running. The connector starts with LM."
    : "This LM doesn't run the connector yet. Restart LM once to turn it on.", since: null };
}
