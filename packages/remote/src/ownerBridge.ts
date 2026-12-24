// Runs one owner request through the local console's own typed dispatch
// (apps/factory-ui lib/bridge.ts `relayedOwner()`), in this process. The console's
// own HTTP entry takes only a browser with the owner's key (task 504) and never
// this function. The owner bearer is read from lm's
// private registration per request by the bridge's own lookup and is never
// returned: the bridge redacts it from every reply and stream frame.

import { join } from "node:path";
import { memberChatOp, ownerOp } from "./policy";

export type Socket = { close(): void; onmessage: ((e: { data: unknown }) => void) | null; onerror: (() => void) | null; onclose: (() => void) | null };
export type Connect = (url: string, authorization: string) => Socket;
type Project = { id: string; name: string; path: string };
type Host = { base: string; token: string };
type BridgeFn = (req: Request, connect: Connect, lookup?: (p: Project) => Promise<Host>, list?: () => Project[],
  transport?: (url: string, init: RequestInit) => Promise<Response>) => Promise<Response>;
export interface OwnerDispatch { (body: Record<string, unknown>, workspace: string, signal: AbortSignal): Promise<Response> }

/** One chat op for a paired member, on that member's own bearer. */
export interface MemberDispatch { (body: Record<string, unknown>, host: Host, signal: AbortSignal): Promise<Response> }
type MemberFn = (body: Record<string, unknown>, own: Host, signal: AbortSignal, connect: Connect, transport?: typeof fetch) => Promise<Response>;

/** The checkout's UI lib directory. The connector runs from this repository. */
export const uiLib = (root = join(import.meta.dir, "..", "..", "..")) => join(root, "apps", "factory-ui", "lib");

/** Loopback WebSocket for the bridge's events stream, with the bearer in a header (never the URL). */
export const bunConnect: Connect = (url, authorization) => {
  const ws = new WebSocket(url, { headers: { authorization } } as unknown as string[]);
  const adapter: Socket = { onmessage: null, onerror: null, onclose: null, close: () => ws.close() };
  ws.onmessage = (e) => adapter.onmessage?.({ data: e.data });
  ws.onerror = () => adapter.onerror?.();
  ws.onclose = () => adapter.onclose?.();
  return adapter;
};

/**
 * The synthetic console request for one relayed owner op. In-process only, never sent over a network.
 * These are the headers the console's own same-origin request carries, and nothing else: no header from
 * the relay or the browser is ever copied. x-loxomi-remote marks the request as remote, so the bridge
 * refuses its local-only ops (remote-owner*, remote-connector*) whenever it is present. The project is
 * the verified workspace, never the body's. The connector has already verified the Google token and
 * the owner binding before this point.
 */
export function ownerRequest(body: Record<string, unknown>, workspace: string, signal?: AbortSignal): Request {
  return new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ ...body, project: workspace }), ...(signal ? { signal } : {}),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", "x-loxomi-remote": "1" },
  });
}

/**
 * A paired member's agent chats, through the bridge's own member path (lib/bridge.ts memberRequest). The bearer is the
 * member's: the owner's registration is never read here, so nothing on this path can act as the owner.
 */
export function memberDispatch(o: { lib?: string; connect?: Connect; transport?: typeof fetch } = {}): MemberDispatch {
  const lib = o.lib ?? uiLib();
  let loaded: Promise<MemberFn> | undefined;
  return async (body, host, signal) => {
    if (!memberChatOp(body.op)) return Response.json({ error: "Only the owner can do that." }, { status: 403 });
    loaded ??= import(join(lib, "bridge.ts")).then(b => b.memberRequest as MemberFn);
    return (await loaded)(body, host, signal, o.connect ?? bunConnect, o.transport ?? fetch);
  };
}

/**
 * lookup: tests pass a fake host. Production uses the bridge's own `connection()`
 * (~/.loxomi/servers/<workspace>.json, 0600, owner-only), loaded from the same module tree.
 */
export function ownerDispatch(o: { lib?: string; lookup?: (workspace: string) => Promise<Host>; connect?: Connect; transport?: typeof fetch } = {}): OwnerDispatch {
  const lib = o.lib ?? uiLib();
  let loaded: Promise<{ relayedOwner: BridgeFn; connection: (p: Project) => Promise<Host> }> | undefined;
  const load = () => loaded ??= Promise.all([import(join(lib, "bridge.ts")), import(join(lib, "projects.ts"))])
    .then(([b, p]) => ({ relayedOwner: b.relayedOwner as BridgeFn, connection: p.connection as (p: Project) => Promise<Host> }));
  return async (body, workspace, signal) => {
    // Its own allowlist too, so a regression in the connector's gate still can't reach local-only ops.
    if (!ownerOp(body.op)) return Response.json({ error: "That action isn't available remotely." }, { status: 403 });
    const { relayedOwner, connection } = await load();
    const project: Project = { id: workspace, name: "remote", path: "" };
    return relayedOwner(ownerRequest(body, workspace, signal), o.connect ?? bunConnect, o.lookup ? () => o.lookup!(workspace) : connection, () => [project],
      o.transport ?? fetch);
  };
}
