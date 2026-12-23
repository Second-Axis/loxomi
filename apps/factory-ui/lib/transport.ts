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

export async function request(params: Params, signal?: AbortSignal) {
  const response = await fetch("/api/factory", {
    method: "POST", cache: "no-store", signal,
    headers: { "Content-Type": "application/json", "X-Factory": "1" },
    body: JSON.stringify(params),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    // status and code ride along (as the hosted HostError has them), so a view can tell a
    // stale decision (404/409) from a refusal (403) without matching message text.
    // #1607 per-file refusals add which file (index) and the limit, so the pending entry marks that file.
    throw Object.assign(new Error(body?.error || "Connection failed (" + response.status + ")"),
      { status: response.status, ...(typeof body?.code === "string" ? { code: body.code } : {}),
        ...(Number.isSafeInteger(body?.index) ? { index: body.index } : {}), ...(Number.isSafeInteger(body?.limit) ? { limit: body.limit } : {}) });
  }
  return response;
}
