// bridge() as the owner's browser calls it: with a real key, from a key store in a temp folder. A request with a
// teammate's cookie gets the half that the teammate's page keeps, as that page would send it. A request that brings its
// own X-Factory-Key, or another cookie, goes through unchanged. So does sign-in: it comes from the teammate's own
// browser, and it would end the owner's key.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge as page, localPort } from "../lib/bridge";
import { KEY_HEADER, OwnerKeys, ownerCookie } from "../lib/owner-keys";
import { SESSION_COOKIE, Sessions, cookies } from "../lib/session";

const dir = mkdtempSync(join(tmpdir(), "lm-owner-keys-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
export const keys = new OwnerKeys(dir);
const byPort = new Map<number, Record<string, string>>();
/** The cookie and the header of a signed-in owner's browser, for the port that the page has now. */
export function ownerHeaders(port = localPort()) {
  if (!byPort.has(port)) { const key = keys.issue(port); byPort.set(port, { cookie: ownerCookie(port) + "=" + key.cookie, [KEY_HEADER]: key.page }); }
  return byPort.get(port)!;
}

const pages = new Map<string, string>(), create = Sessions.prototype.create;
Sessions.prototype.create = function (data) {
  const session = create.call(this, data);
  pages.set(session.id, session.key);
  return session;
};

export const bridge: typeof page = async (req, connect, lookup, list, transport, store) => {
  const op = await req.clone().json().then((b: { op?: unknown }) => b?.op, () => undefined);
  if (!req.headers.get("cookie") && op !== "sign-in") {
    const headers = new Headers(req.headers);
    for (const [name, value] of Object.entries(ownerHeaders())) headers.set(name, value);
    req = new Request(req, { headers });
  }
  const half = pages.get(cookies(req.headers.get("cookie"))[SESSION_COOKIE] ?? "");
  if (half && !req.headers.has(KEY_HEADER)) {
    const headers = new Headers(req.headers);
    headers.set(KEY_HEADER, half);
    req = new Request(req, { headers });
  }
  return page(req, connect, lookup, list, transport, store, keys);
};
