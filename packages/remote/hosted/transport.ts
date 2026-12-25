// Hosted replacement for apps/factory-ui/lib/transport.ts. bundle-hosted aliases that module, and
// only that one, here, so lib/client's usePoll, connectLedger, useAction and rpc are the same code
// as locally. Each body goes to the relay unchanged, plus the chosen workspace as `project`.
//   owner (and before the mode is known): the relay answers with the connector's lib/bridge.ts result,
//     byte for byte, including the events NDJSON stream.
//   member: agent chats and their Claude sign-in (CHAT below) are bridge results too and pass through the same way. Settings and the Queue
//     answer host JSON, so ./client.ts turns that into the UI's shapes.
//   projects: answered here from the relay's GET /v1/session workspace, never relayed.
import { expiresAt, HostError, relay, renew, setToken, token } from "./auth";
import { member } from "./client";

export const hosted = true;
/** A teammate's chat ops, the message board and their own Sign in with Claude (packages/remote/src/policy.ts
 *  MEMBER_CHAT_OPS; the connector runs them through the bridge). */
const CHAT = new Set<unknown>(["directory", "detail", "events", "send", "queued", "unsend", "send-now", "answer", "resolve", "message-board",
  "usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel"]);
// The hosted transport's ceiling on one message's attachments, per file and per message, in decoded bytes
// (#2700's composer reads it; lib/transport.ts has null). The relay refuses a request body over 28 MiB
// (packages/remote/src/wire.ts MAX_BODY): 20 MiB as base64, 100k characters of worst-case escaped text and
// the envelope stay under it. The composer applies it whatever the connector's bridge declares, so a stale
// connector still declaring the host's 25 MiB can't lead a send into the relay's 413.
export const attachmentCeiling: number | null = 20 * 1024 * 1024;
export type Params = Record<string, unknown>;

type Workspace = { id: string; name: string };
let workspace: Workspace | null = null;
let mode: "owner" | "member" | null = null;
let lost = false;
export function choose(ws: Workspace | null, as: "owner" | "member" | null) { workspace = ws ? { id: ws.id, name: ws.name } : null; mode = as; lost = false; }
// The address the relay verified for this sign-in (GET /v1/session). lib/remember keys what this tab
// remembers by it, so another Google account in the same tab never gets this one's selection.
let address = "";
export function identify(email: string) { address = email; }
export const account = {
  email: () => address,
  // Sign out of this browser. The token goes first, so anything still in flight or retried fails in
  // the page without reaching the relay; the entry then unmounts the app (aborting its polls and
  // streams) and forgets the tab's saved workspace and chat. disableAutoSelect keeps Google from
  // signing this browser back in on its own.
  signOut() {
    setToken(null);
    choose(null, null);
    address = "";
    (globalThis as { google?: { accounts?: { id?: { disableAutoSelect?(): void } } } }).google?.accounts?.id?.disableAutoSelect?.();
  },
};

// Owner access ended (revoked, or a reconnect that is no longer owner): the entry re-asks `session`.
// Until it chooses again, owner requests stop here instead of retrying against the relay.
const losers = new Set<() => void>();
export function onOwnerLost(l: () => void) { losers.add(l); return () => { losers.delete(l); }; }
function ownerLost() { if (lost) return; lost = true; for (const l of losers) l(); }
// A teammate the host no longer knows (removed) goes back to the entry, which offers the code form.
const unpaired = (e: unknown) => { if (mode === "member" && e instanceof HostError && e.code === "enrollment_required") ownerLost(); };
// A 403 in owner mode can be an ordinary refusal (a viewer session, an owner-only control) or the
// end of owner access. Ask `session` quietly; only a non-owner answer goes back to the gate.
let verifying: Promise<void> | null = null;
function verify() {
  const ws = workspace;
  if (!ws || verifying) return;
  verifying = relay("/v1/factory", { op: "session", project: ws.id }).then(r => r.json())
    .then((r: { mode?: string }) => { if (r?.mode !== "owner" && workspace?.id === ws.id) ownerLost(); })
    .catch(e => { if (e instanceof HostError && e.status === 403 && workspace?.id === ws.id) ownerLost(); })
    .finally(() => { verifying = null; });
}

// The stream's own end codes (contract v1.3, lib/events.ts frame shape): a final
// {"type":"error","code":"owner_revoked"|"session_expired"} line. The bytes pass through unchanged
// (lib/client ignores frames that aren't events); a clean end without a code just reconnects.
function watch(res: Response): Response {
  if (!res.body) return res;
  const decoder = new TextDecoder();
  let partial = "";
  const inspect = (line: string) => {
    if (!line.includes("error")) return;
    try {
      const f = JSON.parse(line) as { type?: string; code?: string };
      if (f.type !== "error") return;
      if (f.code === "owner_revoked" || f.code === "membership_ended") ownerLost();
      else if (f.code === "session_expired") void renew();
    } catch { /* not a frame */ }
  };
  const scan = (text: string) => { const lines = (partial + text).split("\n"); partial = lines.pop()!; lines.forEach(inspect); };
  const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, out) { scan(decoder.decode(chunk, { stream: true })); out.enqueue(chunk); },
    flush() { scan(decoder.decode() + "\n"); },
  }));
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

export async function request(params: Params, signal?: AbortSignal): Promise<Response> {
  if (params.op === "projects") return json(workspace ? [workspace] : []);
  const body = { ...params, project: params.project ?? workspace?.id };
  // The code form also shows before anyone knows this account's mode; it always pairs a teammate, never an owner.
  if (params.op === "sign-in" && mode !== "owner") return json(await member(body, signal));
  if (mode && lost) throw new HostError(403, "Your access ended. Checking it again…", "owner_lost");
  if (mode === "member" && !CHAT.has(params.op)) {
    try {
      const answer = await member(body, signal);
      return json(params.op === "session" ? { ...answer, project: workspace?.id } : answer);
    } catch (e) { unpaired(e); throw e; }
  }
  // A token about to expire (a stream that ended at exp, a long-open tab) is renewed silently first.
  // Only a renewal that fails on an expired token signs out.
  const kept = token();
  if (kept && expiresAt(kept) - Date.now() < 60_000 && !(await renew()) && expiresAt(kept) <= Date.now()) {
    setToken(null);
    throw new HostError(401, "Sign in again to continue.");
  }
  try {
    const res = await relay("/v1/factory", body, signal);
    return params.op === "events" ? watch(res) : res;
  } catch (e) {
    // A reconnect (or any owner request) that is no longer owner goes back to the gate.
    if (mode === "owner" && e instanceof HostError && e.status === 403) verify();
    unpaired(e);
    throw e;
  }
}
