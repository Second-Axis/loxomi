// The one seam between the client and wherever the Factory answers. Locally it POSTs each
// {op, ...params} body to this app's /api/factory route. The hosted bundle aliases this module
// (and only this one) to packages/remote/hosted/transport.ts, which posts the same body to the
// relay, so lib/client's polling, ledger and actions run the same code in both places.
export const hosted = false;
// #2700: the most attachment bytes (decoded, per file and per message) this transport carries; the composer holds a
// host's declared limits to it. Locally none; the hosted shim sets the relay's 20 MiB budget.
export const attachmentCeiling: number | null = null;

export type Params = Record<string, unknown>;

// This browser's own sign-in, hosted only: the relay-verified email and Sign out. Locally the Mac's
// owner or a member principal is all there is (from `session`), so there's no account here.
export type Account = { email(): string; signOut(): void };
export const account: Account | null = null;

// The half of the owner's key, or of a teammate's sign-in, that this page keeps (lib/owner-keys.ts, lib/session.ts).
// Other pages on 127.0.0.1 get the cookie; only this origin can read this.
const KEY = "lxf_key";
const stored = () => { try { return localStorage.getItem(KEY) ?? ""; } catch { return ""; } };
/** Storage is off: this browser stays signed out. */
const keep = (key: unknown) => { if (typeof key === "string") try { localStorage.setItem(KEY, key); } catch { /* see above */ } };
const post = (params: Params, signal?: AbortSignal) => {
  const key = typeof localStorage === "undefined" ? "" : stored();
  return fetch("/api/factory", { method: "POST", cache: "no-store", signal,
    headers: { "Content-Type": "application/json", "X-Factory": "1", ...(key ? { "X-Factory-Key": key } : {}) },
    body: JSON.stringify(params) });
};

// `lm web open` and LM.app open this page with a one-time code after the #. It leaves the address at once and is traded
// for this browser's key before the page asks for anything.
const OPEN = /^#open=([A-Za-z0-9_-]{43})$/;
let used = "";
const clearAddress = () => { if (used && location.hash === used) history.replaceState(history.state, "", location.pathname + location.search); };
export async function openWith(hash: string) {
  const code = OPEN.exec(hash)?.[1];
  if (!code) return;
  used = hash;
  clearAddress();
  const { key } = await (await post({ op: "open", code })).json().catch(() => ({})) as { key?: unknown };
  keep(key);
}
let opening: Promise<void> | undefined;
if (typeof window !== "undefined" && typeof location !== "undefined") {
  if (OPEN.test(location.hash)) opening = openWith(location.hash).catch(() => {});
  // The same address pasted into a tab that is already open changes only the hash.
  window.addEventListener?.("hashchange", () => { if (OPEN.test(location.hash)) location.reload(); });
}

export async function request(params: Params, signal?: AbortSignal) {
  await opening;
  // Next's router may have written the address that it started with back.
  if (used) clearAddress();
  const response = await post(params, signal);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    // Signed out while the page was open (lm web sign-out): the page starts again and says how to open it.
    if (body?.code === "signed_out" && params.op !== "projects" && typeof window !== "undefined") location.reload();
    // status and code ride along (as the hosted HostError has them), so a view can tell a
    // stale decision (404/409) from a refusal (403) without matching message text.
    // #1607 per-file refusals add which file (index) and the limit, so the pending entry marks that file.
    throw Object.assign(new Error(body?.error || "Connection failed (" + response.status + ")"),
      { status: response.status, ...(typeof body?.code === "string" ? { code: body.code } : {}),
        ...(Number.isSafeInteger(body?.index) ? { index: body.index } : {}), ...(Number.isSafeInteger(body?.limit) ? { limit: body.limit } : {}) });
  }
  if (params.op === "sign-in") {
    const { key, ...body } = await response.json();
    keep(key);
    return Response.json(body);
  }
  return response;
}
