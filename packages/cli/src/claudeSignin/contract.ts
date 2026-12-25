// Claude sign-in credentials contract, version 2 (task 38).
//
// One "Sign in with Claude" per account serves every LM host on this Mac and
// every SSH machine LM connects to. This file is the whole contract between:
//   - the Settings sign-in dialog (task 33's redirect and code-paste UI), which
//     drives the one login flow below;
//   - the login flow, store and broker on this Mac (task 38): LM's own OAuth
//     grant, the sealed record, refresh before expiry, short-lived access tokens;
//   - LM hosts on this Mac, which ask the broker for an access token per turn;
//   - the SSH link (task 23), which runs the delivery hook over its connection;
//   - LM hosts on a remote machine, which read only the delivered access token.
// It has no runtime dependencies beyond plain TypeScript.
//
// v2 (after the owner's decision of 2026-12-22): the credential comes from LM's
// own authorization-code grant with PKCE, not from a Claude Code login. Why:
// Anthropic rotates refresh tokens and revokes a login whose old refresh token is
// used again (code.claude.com/docs/en/troubleshoot-install). A token family that
// a Claude Code login also held would have two refreshers. LM's own grant gives
// a family that only LM's broker ever refreshes.
//
// Design:
//   - The refresh token never leaves this Mac. It is kept sealed (AES-256-GCM,
//     key in the macOS Keychain) in ~/.loxomi/claude-signins, one record per
//     account. Nothing else ever receives it: not agent processes, not the web
//     UI, not a remote machine, not a log, not any Claude Code login.
//   - Exactly one refresher per login. Every process on this Mac that needs a
//     token (each LM host, the machines link daemon) goes through the same
//     broker code. A refresh runs only while holding an exclusive kernel lock
//     (flock) on that account's lock file. It always re-reads the record under
//     the lock, refreshes with the refresh token it read there, and writes the
//     result before releasing. No refresh ever uses an old refresh token, so
//     rotation cannot revoke the login. The kernel drops the lock if its holder
//     dies, so there is no stale lock to break.
//   - Agent processes receive only the current access token, as
//     CLAUDE_CODE_OAUTH_TOKEN, exactly as the setup-token path does. They never
//     receive CLAUDE_CODE_OAUTH_REFRESH_TOKEN, which would let Claude Code
//     refresh the token itself.
//   - A remote machine receives only access tokens, written by the delivery hook
//     over the link's SSH connection into $HOME/.loxomi/claude-access (0700 dir,
//     0600 files). The hook rewrites them after every (re)connect and whenever
//     the Mac's token changes, well before the delivered one expires.
//   - A refresh the token endpoint refuses (revoked or expired refresh token)
//     puts the account in the "resignin" state: it leaves agent routing on every
//     host and machine, and Settings shows "Sign in again". Agent turns are not
//     started on it.
//   - The setup-token path (`loxomi accounts enroll`) is unchanged and stays the
//     fallback.
//
// Stability rules:
//   - STABLE: every exported name, field and string value below, unless marked
//     @provisional. Changes are additive only: new optional fields, new union
//     members. Consumers ignore unknown fields and treat an unknown state as
//     "resignin" (not usable).
//   - PROVISIONAL: may change before the implementation lands; announced to the
//     task 33 and task 23 workers when it does.

export const CLAUDE_SIGNIN_CONTRACT_VERSION = 2;

// ------------------------------------------------------------------ OAuth client

/** The OAuth client LM's login flow and broker use. Tests point every URL at a fake. */
export interface ClaudeOAuthClient {
  /** The browser page that starts a login. */
  authorizeUrl: string;
  /** authorization_code and refresh_token grants. */
  tokenUrl: string;
  /** Where the manual flow returns: Claude's page that shows a code to paste. */
  codeRedirectUri: string;
  clientId: string;
  /** Space-separated scopes requested at sign-in. */
  scope: string;
  /** Claude Code's plan usage endpoint (task 186, usage.ts). Absent: CLAUDE_USAGE_URL. */
  usageUrl?: string;
}
/**
 * Claude Code's public OAuth client. The authorize page and client id are as
 * task 33 observed them in a live `claude auth login` URL from 2.1.346. The token
 * endpoint and code callback are the strings in that binary. @provisional: the
 * scope list until task 33 confirms the one it observed.
 */
export const CLAUDE_OAUTH: ClaudeOAuthClient = {
  authorizeUrl: "https://claude.com/cai/oauth/authorize",
  tokenUrl: "https://platform.claude.com/v1/oauth/token",
  codeRedirectUri: "https://platform.claude.com/oauth/code/callback",
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  scope: "user:profile user:inference user:sessions:claude_code user:mcp_servers",
  usageUrl: "https://api.anthropic.com/api/oauth/usage",
};

/**
 * The two requests LM sends to `tokenUrl`, both POST with a JSON body:
 *   sign-in:  { grant_type: "authorization_code", code, state, client_id, redirect_uri, code_verifier }
 *   refresh:  { grant_type: "refresh_token", refresh_token, client_id }
 * and the token endpoint's answer LM reads for both. Any field not listed is ignored. A 200 without access_token or
 * a positive expires_in is a failed refresh. A 400 or 401 whose `error` is
 * "invalid_grant" (or any 401/403) means the refresh token is dead: "resignin".
 * Anything else (network, 5xx, 429, timeout) is transient and retried.
 */
export interface ClaudeTokenResponse {
  access_token: string;
  /** Seconds. */
  expires_in: number;
  /** Present when the endpoint rotates the refresh token; absent keeps the old one. */
  refresh_token?: string;
  /** Space-separated. */
  scope?: string;
  account?: { uuid?: string; email_address?: string };
  organization?: { uuid?: string; name?: string };
}

// ------------------------------------------------------------------ the one login flow

/**
 * The single "Sign in with Claude" in Settings. Settings' sign-in dialog
 * drives it through the usage-signins requests, which kept their name and their
 * view (id, label, state, url, localUrl, error) from the sign-in before it.
 *   - `url`: the authorize page whose redirect is CLAUDE_OAUTH.codeRedirectUri.
 *     Claude shows a code there, which the owner pastes into `code()`. It works
 *     from any browser: this Mac, the hosted page, a phone, the desktop app.
 *   - `localUrl`: only for a request from this Mac's own browser (`local`), and
 *     never for one the remote connector relayed. The same login's page with
 *     redirect http://localhost:<port>/callback, served by a listener on
 *     127.0.0.1 that lives only while this login waits. It finishes with no paste.
 * Both pages carry the same state and PKCE challenge, so either one completes the
 * login exactly once. The verifier and the pasted code stay in this process's
 * memory and are never logged, stored or returned.
 */
export type ClaudeLoginState = "waiting" | "signed_in" | "failed" | "cancelled";
export interface ClaudeLoginView {
  /** The login attempt, "cl_" + 16 hex digits. Not the account id. */
  id: string;
  label: string;
  state: ClaudeLoginState;
  url?: string;
  localUrl?: string;
  /** failed only. "duplicate" (task 453): a teammate's sign-in to an account that is already connected in this Factory. */
  error?: "did_not_start" | "login_failed" | "invalid_code" | "expired" | "conflict" | "duplicate";
  /** signed_in only: the account it created or signed in again. */
  account?: string;
}
export interface ClaudeLoginFlow {
  /** `replace`: sign an existing account in again, keeping its id. */
  start(input: { label: string; replace?: string; local?: boolean }): Promise<ClaudeLoginView>;
  progress(id: string): ClaudeLoginView;
  /** The code Claude's page showed. Accepts "code#state" as the page prints it, or the code alone. */
  code(id: string, pasted: string): Promise<ClaudeLoginView>;
  cancel(id: string): ClaudeLoginView;
}
/** A waiting login is stopped after this long. */
export const CLAUDE_LOGIN_TTL_MS = 10 * 60_000;

// ------------------------------------------------------------------ hand-off to the store

/** What the login flow hands to the store after its authorization-code grant.
 *  The flow keeps nothing: once `add` resolves, the store owns the credential. */
export interface ClaudeSigninGrant {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds: the moment of the grant plus expires_in. */
  expiresAt: number;
  scopes: string[];
  /** From the token response's `account`, when it had one. */
  account?: { uuid?: string; email?: string };
  organization?: { uuid?: string; name?: string };
}

/** Routing name of a sign-in account: "signin-" + 16 hex digits. Also its store id
 *  and the name of its delivered file on a remote machine. */
export const SIGNIN_ACCOUNT = /^signin-[0-9a-f]{16}$/;
export const SIGNIN_PREFIX = "signin-";
export const isSigninAccountName = (name: string) => SIGNIN_ACCOUNT.test(name);

/**
 * "ok": usable; the broker refreshes it before expiry.
 * "refresh_failing": the last refresh failed for a transient reason (network,
 *   5xx, 429). Still usable while the current access token is fresh; the broker
 *   keeps retrying with backoff. Settings says it is retrying.
 * "resignin": the token endpoint refused the refresh token (revoked or
 *   expired). Not usable anywhere until the owner signs in again; Settings shows
 *   "Sign in again". The dead tokens are erased from the record.
 */
export type ClaudeSigninState = "ok" | "refresh_failing" | "resignin";

/** One sign-in as hosts and Settings see it. Never contains a token. Local owner only. */
export interface ClaudeSigninView {
  /** Store id and routing account name, e.g. "signin-3fa9c1d2e4b5a6f7". */
  id: string;
  /** The owner's name for it, 1 to 60 characters. */
  label: string;
  /** The account's email from the grant, when the token endpoint gave one. */
  email: string | null;
  state: ClaudeSigninState;
  /** ISO 8601. When the current access token expires; null in "resignin". */
  accessExpiresAt: string | null;
  /** ISO 8601. The last successful grant or refresh. */
  refreshedAt: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. When the state last changed to refresh_failing or resignin. */
  failedAt?: string;
}

/** Errors the store and broker throw, by code. Messages are fixed host sentences,
 *  never provider text and never a token. */
export type ClaudeSigninErrorCode =
  | "invalid"          // bad label or grant
  | "conflict"         // label already used, or replace names another account's email
  | "duplicate"        // a teammate's sign-in: the account is already connected in this Factory (task 453)
  | "not_found"
  | "resignin"         // the account needs a new sign-in
  | "unavailable"      // no fresh token and the refresh failed transiently
  | "locked"           // keychain locked or key missing
  | "internal";
export class ClaudeSigninError extends Error {
  constructor(readonly code: ClaudeSigninErrorCode, message: string) {
    super(message);
  }
}

/** The interface the login flow and Settings use. Local owner only. */
export interface ClaudeSigninStore {
  /**
   * Saves a new sign-in, or with `replace` gives an existing one (usually in
   * "resignin") its new credential, keeping its id so routing, tags and remote
   * files stay the same. `replace` is refused when both the stored and the new
   * grant name an email and they differ.
   */
  add(input: { label: string; grant: ClaudeSigninGrant; replace?: string; id?: string }): Promise<ClaudeSigninView>;
  /** Every sign-in, in creation order. Reads metadata only; never decrypts. */
  list(): ClaudeSigninView[];
  get(id: string): ClaudeSigninView | undefined;
  /** Deletes the record and its keychain key. Remote copies are removed on the hook's next run. */
  remove(id: string): Promise<void>;
}

// ------------------------------------------------------------------ broker (this Mac)

/** A short-lived credential for one agent turn or one delivery. */
export interface ClaudeAccess {
  /** The routing account name (= ClaudeSigninView.id). */
  account: string;
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/**
 * What LM hosts and the link hook call on this Mac. `access` returns a token
 * that is "fresh": more than half its lifetime left. Otherwise it refreshes
 * first, serialized across every process on this Mac. Throws a ClaudeSigninError
 * with code "resignin" or "unavailable" when it cannot. A caller can't cancel a
 * refresh: the token it sent is used up, so the answer must be stored.
 */
export interface ClaudeAccessBroker {
  access(id: string): Promise<ClaudeAccess>;
}

// ------------------------------------------------------------------ delivery to SSH machines

/** The link hook's name and default cadence (task 23's LinkHook). */
export const CLAUDE_ACCESS_HOOK = "claude-access";
export const CLAUDE_ACCESS_HOOK_EVERY_MS = 60_000;
/** On a remote machine, relative to the remote user's $HOME: 0700, files 0600. */
export const REMOTE_ACCESS_DIR = ".loxomi/claude-access";

/**
 * One file per account on a remote machine: `<REMOTE_ACCESS_DIR>/<account>.json`.
 * It never contains a refresh token. The hook rewrites every file after each
 * (re)connect and when the Mac's access token or state changes, and deletes
 * files of accounts the Mac no longer has.
 */
export interface RemoteAccessFile {
  version: 1;
  /** Routing account name, matching the file name. */
  account: string;
  label: string;
  state: "ok" | "resignin";
  /** state "ok" only. */
  accessToken?: string;
  /** state "ok" only. Epoch milliseconds. */
  expiresAt?: number;
  /** Epoch milliseconds, the Mac's clock. */
  deliveredAt: number;
}

/**
 * How the hook writes on the remote, through task 23's RemoteExec. The hook
 * calls exec(argv, { stdin }) with argv[0] === "sh" and argv[1] === "-c". exec
 * must shell-quote each argv element before joining them into the ssh command
 * line, pass stdin verbatim and close it at the end. The hook needs nothing on
 * the remote beyond a POSIX sh, mkdir, chmod, cat, mv and rm; it does not need
 * LM installed there to deliver.
 */
export type RemoteAccessDelivery = "sh-stdin";
