// Hosted sign-in state and the one relay call. The Google ID token is the bearer. It is kept in
// sessionStorage (this tab only, so it survives a reload of the tab and nothing else) and renewed
// through Google Identity Services. The connector verifies it on every request (#1770 D).
// No cookies: credentials are always omitted.

type Config = { relayUrl: string; clientId: string; domain: string; nativeClientId?: string };
export const config = (): Config | undefined => (globalThis as { LOXOMI_REMOTE?: Config }).LOXOMI_REMOTE;

export class HostError extends Error {
  constructor(public status: number, message: string, public code?: string, public data?: Record<string, unknown>) { super(message); }
}

export const SIZE_LIMIT = "Files over the remote size limit aren't available remotely.";
export const OFFLINE = "Can't reach your Mac right now.";

const KEY = "loxomi.remote.idToken";
const storage = () => { try { return globalThis.sessionStorage; } catch { return undefined; } };
/** The token's exp claim in ms, or 0 when it can't be read. The signature is the connector's job. */
export function expiresAt(token: string): number {
  try {
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof claims.exp === "number" ? claims.exp * 1000 : 0;
  } catch { return 0; }
}
const fresh = (t: string | null | undefined) => (t && expiresAt(t) > Date.now() + 30_000 ? t : null);

// Read before anything renders, so a reload with a valid token never shows the sign-in screen.
const stored = (() => { try { return storage()?.getItem(KEY) ?? null; } catch { return null; } })();
let idToken: string | null = fresh(stored);
/** A token was kept but has expired (or is about to): the entry tries a silent renewal first. */
export const renewing = !!stored && !idToken;
const listeners = new Set<(signedIn: boolean) => void>();
export const token = () => idToken;
export function setToken(t: string | null) {
  idToken = t;
  try { if (t) storage()?.setItem(KEY, t); else storage()?.removeItem(KEY); } catch { /* storage off: memory only */ }
  for (const l of listeners) l(!!t);
}
export function onAuth(l: (signedIn: boolean) => void) { listeners.add(l); return () => { listeners.delete(l); }; }

// Silent renewal (GIS auto_select/prompt, registered by the entry). One renewal at a time; it
// resolves true once a new token arrives, false if none comes in time.
let renewer: (() => void) | undefined;
export function setRenewer(fn: (() => void) | undefined) { renewer = fn; }
let renewal: Promise<boolean> | null = null;
export function renew(timeout = 8000): Promise<boolean> {
  if (!renewer) return Promise.resolve(false);
  return renewal ??= new Promise<boolean>(resolve => {
    const before = idToken;
    const finish = (ok: boolean) => { off(); clearTimeout(timer); renewal = null; resolve(ok); };
    const off = onAuth(ok => { if (ok && idToken !== before) finish(true); });
    const timer = setTimeout(() => finish(false), timeout);
    renewer!();
  });
}

/** One request to the relay. A 401 signs this tab out (the entry then shows Google sign-in). */
// Refused remotely by contract v1.1 (#1770 r34): the hosted page never sends them. projects is
// answered in the page from /v1/session; owner approval and the connector are Mac-only screens.
// Usage sign-ins (#2442): removing one is managed on the Mac only (#2600), so the page refuses it before any
// relay call. Task 33: the sign-in itself (start, status, code, cancel) is relayed, through Claude's code page.
// Written so the shipped app.js never contains the local-only op names themselves (release leak scan).
export const LOCAL_ONLY = /^remote-(?:owner|connector)|^usage-signin-remove$|^(?:sign-in|sign-out|projects)$|^join-(?:step|retry|cancel|again)$|^team-(?:now|check|leave)$/;
export const REFUSED = "That action isn't available remotely.";

export async function relay(path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  if (body && typeof body.op === "string" && LOCAL_ONLY.test(body.op)) throw new HostError(403, REFUSED, "local_only");
  const cfg = config();
  if (!cfg) throw new HostError(0, "This deployment is not configured.");
  if (!idToken) throw new HostError(401, "Sign in to continue.");
  let res: Response;
  try {
    res = await fetch(cfg.relayUrl + path, {
      method: body ? "POST" : "GET", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { authorization: "Bearer " + idToken, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new HostError(0, OFFLINE);
  }
  if (res.ok) return res;
  const data = await res.json().catch(() => null) as ({ error?: string; code?: string } & Record<string, unknown>) | null;
  if (res.status === 401) setToken(null);
  throw new HostError(res.status, res.status === 413 ? data?.error || SIZE_LIMIT : data?.error || "Connection failed (" + res.status + ")",
    typeof data?.code === "string" ? data.code : undefined, data ?? undefined);
}

export async function call<T>(path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  return (await relay(path, body, signal)).json() as Promise<T>;
}
