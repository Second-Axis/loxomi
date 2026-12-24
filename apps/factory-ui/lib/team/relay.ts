// Every request of a joined team's project goes from this server to the team's relay, as the person who joined. The page
// sends the same ops as for a local project and never holds a token. The relay and the owner's connector check the Google
// sign-in on each request, and the owner's host decides what a teammate may do. This Mac runs no host for the project.
import { privateHeaders } from "../events";
import { Failure } from "../projects";
import { GoogleError, refresh, type GoogleClient, type Signin } from "./google";
import { pageOrigin } from "./invite";
import { KeychainKeys, type TeamKeys } from "./keys";
import { record, save, type TeamRecord } from "./store";
import { TEAM_PROTOCOL, type TeamNow, type TeamTrouble } from "./types";

type Body = Record<string, unknown>;
let store: TeamKeys | undefined;
export const teamKeys = () => store ??= new KeychainKeys();
/** Tests. */
export const useKeys = (keys: TeamKeys | undefined) => { store = keys; };

// ---------------------------------------------------------------- the team's address

export type PageConfig = { relay: string; client?: GoogleClient };
/** What the team's page says about itself: config.js, written by packages/remote/scripts/build-web.mjs. */
export async function pageConfig(page: string): Promise<PageConfig> {
  let text: string;
  try {
    const res = await fetch(page + "/config.js", { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error();
    text = (await res.text()).slice(0, 20_000);
  } catch { throw new Failure(503, "The team's address can't be reached. Check this Mac's internet connection, then try again.", "offline"); }
  let c: Record<string, unknown> = {};
  try { c = JSON.parse(/LOXOMI_REMOTE\s*=\s*Object\.freeze\((\{.*\})\)/s.exec(text)?.[1] ?? "{}"); } catch { /* refused below */ }
  // A page that its own relay serves may leave the address out.
  const relay = pageOrigin(c.relayUrl === "" ? page : c.relayUrl);
  if (!relay) throw new Failure(503, "The team's address isn't set up for LM. Ask the owner to check Remote access in their Settings.", "not_set_up");
  const { nativeClientId: id, nativeClientSecret: secret } = c;
  const client = typeof id === "string" && /^[A-Za-z0-9.-]{8,200}$/.test(id)
    ? { id, ...(typeof secret === "string" && /^[\x21-\x7e]{1,200}$/.test(secret) ? { secret } : {}) } : undefined;
  return { relay, ...(client ? { client } : {}) };
}

// ---------------------------------------------------------------- one request

const said = (status: number, code: TeamTrouble, message: string) => new Failure(status, message, code);
export const tooOld = "This team uses a newer LM. Update LM on this Mac, then open the project again.";
const offline = () => said(503, "offline", "The team can't be reached. Check this Mac's internet connection.");
const ownerOffline = (owner: string) => said(503, "owner_offline", (owner ? owner + "'s" : "The owner's") + " Mac is off or not connected, or LM isn't running there.");
const ended = (owner: string) => (owner ? owner + " removed you from this team" : "You were removed from this team")
  + ", or your sign-in to it ended. To come back, ask " + (owner || "the owner") + " for a new code.";

/** An answer in JSON is read to its end, so one that breaks off on the way counts as no answer. Streams and files go through as they come. */
async function whole(res: Response, signal: AbortSignal): Promise<Response> {
  const type = res.headers.get("content-type");
  if (type && !/^application\/json\b/i.test(type)) return res;
  try {
    const text = await res.text();
    JSON.parse(text);
    return new Response(text, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch (e) {
    if (signal.aborted) throw e;
    throw offline();
  }
}

/** One request to a relay. Throws a Failure that says in plain words what is wrong; the answer of a request that worked is untouched. */
export async function relayRequest(to: { page: string; relay: string; owner?: string }, idToken: string, body: Body | undefined, signal: AbortSignal) {
  const owner = to.owner ?? "";
  // A stream stays open: only the time to its first answer is limited.
  const slow = new AbortController(), timer = setTimeout(() => slow.abort(), 30_000);
  let res: Response;
  try {
    res = await fetch(to.relay + (body ? "/v1/factory" : "/v1/session"), { method: body ? "POST" : "GET", redirect: "error", cache: "no-store",
      headers: { authorization: "Bearer " + idToken, origin: to.page, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.any([signal, slow.signal]) });
  } catch (e) {
    if (signal.aborted) throw e;
    throw offline();
  } finally { clearTimeout(timer); }
  if (res.ok) return whole(res, signal);
  const data = await res.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  const code = typeof data?.code === "string" ? data.code : undefined;
  if (res.status === 401) throw said(401, "signin_needed", "Your Google sign-in isn't accepted here any more. Sign in with Google again.");
  if (code === "enrollment_required" || code === "not_invited") throw said(403, "team_ended", ended(owner));
  // The relay answers for a Mac that is away without a code. A host that is there gives its own.
  if ((res.status === 503 || res.status === 504) && !code) throw ownerOffline(owner);
  if (res.status === 502 && !data) throw offline();
  throw new Failure(res.status, (typeof data?.error === "string" && data.error.slice(0, 400)) || "Connection failed (" + res.status + ")", code);
}

/** Who this sign-in is there. Asked before anything else, so an LM.app that is too old does nothing in the project. */
export type Greeting = { mode: "member"; principal: string } | { mode: "owner" } | { mode: "signed-out" };
export async function greet(to: { page: string; relay: string; owner?: string }, idToken: string, workspace: string, signal: AbortSignal): Promise<Greeting> {
  const a = await (await relayRequest(to, idToken, { op: "session", project: workspace }, signal)).json().catch(() => null) as
    { mode?: unknown; principal?: unknown; app?: unknown } | null;
  if (typeof a?.app === "number" && a.app > TEAM_PROTOCOL) throw said(426, "app_too_old", tooOld);
  if (a?.mode === "member" && typeof a.principal === "string") return { mode: "member", principal: a.principal };
  return { mode: a?.mode === "owner" ? "owner" : "signed-out" };
}

// ---------------------------------------------------------------- a joined team

type Live = { signin?: Signin; signing?: Promise<string>; now?: TeamNow };
const live = new Map<string, Live>();
const of = (id: string) => { let l = live.get(id); if (!l) live.set(id, l = {}); return l; };
export const dropLive = (id: string) => { live.delete(id); };

/** The last thing the team answered. undefined: nothing asked since this server started. */
export function teamNow(id: string): TeamNow | undefined {
  const r = record(id);
  return r?.ended ? { state: "team_ended", message: r.ended.message } : live.get(id)?.now;
}
const troubles = new Set<string | undefined>(["signin_needed", "team_ended", "owner_offline", "offline", "app_too_old"]);
function noted(id: string, error: unknown) {
  if (!(error instanceof Failure) || !troubles.has(error.code)) return;
  of(id).now = { state: error.code as TeamTrouble, message: error.message };
  const r = error.code === "team_ended" ? record(id) : undefined;
  if (r && !r.ended) save({ ...r, ended: { at: new Date().toISOString(), message: error.message } });
}
const reach = (r: TeamRecord) => ({ page: r.page, relay: r.relay, owner: r.joined.owner.name });

/** Uses a sign-in that was just made, and keeps it for later. */
export async function signedIn(id: string, signin: Signin) {
  of(id).signin = signin;
  delete of(id).now;
  if (signin.refreshToken) await teamKeys().set(id, signin.refreshToken);
}

/** A Google sign-in with a few minutes left. Renewed about once an hour, by one request at a time. */
async function idToken(r: TeamRecord): Promise<string> {
  const id = r.joined.project.id, l = of(id);
  if (l.signin && l.signin.expiresAt - Date.now() > 3 * 60_000) return l.signin.idToken;
  return l.signing ??= (async () => {
    const kept = await teamKeys().get(id);
    if (!kept) throw said(401, "signin_needed", "Sign in with Google again to go on. You don't need a new code.");
    // The owner may have moved the relay or changed the sign-in since. Without an answer, what is known is tried.
    const c = await pageConfig(r.page).catch(() => undefined);
    const now: TeamRecord = c?.client && (c.relay !== r.relay || c.client.id !== r.client.id || c.client.secret !== r.client.secret)
      ? { ...r, relay: c.relay, client: c.client } : r;
    let signin: Signin;
    try { signin = await refresh(now.client, kept); }
    catch (e) {
      if (e instanceof GoogleError && e.code === "unreachable") throw offline();
      throw said(401, "signin_needed", "Your Google sign-in ended. Sign in with Google again to go on. You don't need a new code.");
    }
    if (signin.sub !== r.sub) throw said(401, "signin_needed", "Sign in with " + r.email + " to go on.");
    const who = await greet(reach(now), signin.idToken, r.workspace, AbortSignal.timeout(30_000));
    if (who.mode !== "member") throw said(403, "team_ended", ended(r.joined.owner.name));
    if (now !== r && record(id) && !record(id)!.ended) save({ ...record(id)!, relay: now.relay, client: now.client });
    l.signin = signin;
    if (signin.refreshToken && signin.refreshToken !== kept) await teamKeys().set(id, signin.refreshToken);
    return signin.idToken;
  })().finally(() => { delete l.signing; });
}

/** Asks again whether this person is a member, also after the project said that they aren't. */
export async function check(id: string): Promise<TeamNow> {
  const r = record(id);
  if (!r) throw new Failure(404, "Unknown project.");
  const l = of(id);
  try {
    if (l.signin) l.signin = { ...l.signin, expiresAt: 0 };
    await idToken(r);
    const now = record(id);
    if (now?.ended) { const { ended: _, ...rest } = now; save(rest); }
    l.now = { state: "ok" };
  } catch (e) { noted(id, e); if (!l.now) throw e; }
  return teamNow(id)!;
}

/** Sends one op of a joined project to the owner's factory. The body is the page's, and `project` becomes the relay's
 *  workspace. The answer comes back as it is, a stream included. Throws a Failure with one of the TeamTrouble codes, or with
 *  the host's own code and message. */
export async function teamCall(projectId: string, body: Body, signal: AbortSignal): Promise<Response> {
  const r = record(projectId);
  if (!r) throw new Failure(404, "Unknown project.");
  if (r.ended) throw said(403, "team_ended", r.ended.message);
  const send = async () => relayRequest(reach(record(projectId) ?? r), await idToken(r), { ...body, project: r.workspace }, signal);
  try {
    let res: Response;
    try { res = await send(); }
    catch (e) {
      // The sign-in can end early, such as when the clock was changed. One new one is tried before the person is asked.
      const l = of(projectId);
      if (!(e instanceof Failure && e.code === "signin_needed" && l.signin)) throw e;
      delete l.signin;
      res = await send();
    }
    of(projectId).now = { state: "ok" };
    // A new answer with the same bytes: the relay's own headers, such as a compression that is undone by now, are not the page's.
    const type = res.headers.get("content-type") ?? "application/json";
    return new Response(type.includes("ndjson") && res.body ? watched(projectId, r, res.body) : res.body,
      { status: res.status, headers: { ...privateHeaders, "content-type": type } });
  } catch (e) { noted(projectId, e); throw e; }
}

/** The owner's side ends a stream with a last line that says why (packages/remote/src/connector.ts). */
function watched(id: string, r: TeamRecord, body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let partial = "";
  const inspect = (line: string) => {
    if (line.length > 200 || !line.includes('"error"')) return;
    try {
      const f = JSON.parse(line) as { type?: string; code?: string };
      if (f.type !== "error") return;
      if (f.code === "membership_ended") noted(id, said(403, "team_ended", ended(r.joined.owner.name)));
      else if (f.code === "session_expired") delete of(id).signin;
    } catch { /* not a frame */ }
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) {
      const lines = (partial + decoder.decode(chunk, { stream: true })).split("\n");
      partial = lines.pop()!;
      lines.forEach(inspect);
      out.enqueue(chunk);
    },
    flush() { inspect(partial); },
  }));
}
