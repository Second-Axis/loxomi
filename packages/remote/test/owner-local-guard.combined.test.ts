// COMBINED (#1770 r58/r59): the hosted site can never approve its own sign-in or switch remote access.
// It needs the connector (#1970) and remote-ui's bridge guard plus real helpers (#1937) in one tree.
// Layers, each shown on its own:
//   1. relay: relayOp refuses remote-* (hosting policy.ts);
//   2. connector: OWNER_OPS default-deny, and ownerDispatch's own refusal;
//   3. bridge: x-loxomi-remote → 403 for every local remote-access op, before any helper runs.
// A bound owner, the strongest remote caller, sends every one of those ops through the connector, and then the exact
// synthetic request ownerDispatch builds goes straight to relayedOwner() as if layers 1 and 2 had both regressed.
// Either way: 403, no helper called, the binding files byte-identical, no lm call.
// Disposable only: a temp ~/.loxomi/remote, a fake relay socket, a fake lm host, local tokens.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Connector } from "../src/connector";
import { googleVerifier, type Identity } from "../src/google";
import { approveOwner, isOwner, ownerState, requestOwner } from "../src/owner";
import { bunConnect, ownerDispatch, ownerRequest, uiLib } from "../src/ownerBridge";
import { relayOp } from "../src/policy";
import type { ToRelay } from "../src/wire";
import { CLIENT_ID, DOMAIN, issuer, OWNER_TOKEN } from "./fixtures";
import { scratch } from "./tmp";

const W1 = "a".repeat(64);
const OWNER = "owner@" + DOMAIN, OTHER = "member@" + DOMAIN;
const SECRET = "connector-secret-0123456789abcdef-0123456789";
const id = (email: string): Identity => ({ email, sub: "sub-" + email, hd: DOMAIN });
const LOCAL_OPS = ["remote-owner", "remote-owner-approve", "remote-owner-revoke", "remote-connector", "remote-connector-set", "remote-local", "remote-local-set"];

type Helpers = Record<"connector" | "setConnector" | "ownerState" | "approveOwner" | "revokeOwner", (...a: never[]) => unknown>;
type RemoteLocal = { localHelpers(dir?: string): Helpers; setRemoteHelpers(next?: Helpers): void };
type Bridge = (req: Request, connect: typeof bunConnect, lookup: () => Promise<{ base: string; token: string }>,
  list: () => { id: string; name: string; path: string }[], transport: typeof fetch) => Promise<Response>;

/** Every file in the dir: name, mode and SHA-256 of the bytes. */
const snapshot = (dir: string) => readdirSync(dir).sort().map((name) =>
  [name, (statSync(join(dir, name)).mode & 0o777).toString(8), createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")].join(" "));

let iss: Awaited<ReturnType<typeof issuer>>;
let dir: string;
let calls: string[] = [];
let hostCalls: string[] = [];
let lm: Server<undefined>;
type Hs = undefined;
let relay: Server<Hs>;
let sock: ServerWebSocket<Hs> | null = null;
const replies = new Map<string, { status?: number; chunks: string[]; ended: boolean }>();
let connector: Connector;
let local: RemoteLocal;
let relayed: Bridge; // what the connector calls
let page: Bridge; // the page on this Mac, as the signed-in owner
let attack: Record<string, Record<string, unknown>>;
let before: string[];

beforeAll(async () => {
  iss = await issuer();
  dir = scratch("owner-guard-");
  // A bound owner, plus a waiting request from someone else whose approval would rebind: the best attack input.
  requestOwner(id(OWNER), W1, dir);
  approveOwner({ handle: ownerState(W1, dir).pending.find((p) => p.email === OWNER)!.handle, email: OWNER, workspace: W1 }, dir);
  requestOwner(id(OTHER), W1, dir);
  const otherHandle = ownerState(W1, dir).pending.find((p) => p.email === OTHER)!.handle;
  attack = {
    "remote-owner": {}, "remote-owner-revoke": {}, "remote-connector": {}, "remote-connector-set": { enabled: true },
    "remote-owner-approve": { handle: otherHandle, email: OTHER, workspace: W1 },
  };
  // The bridge's own remote-local module instance (bridge.ts imports ./remote-local): real helpers on the temp dir, counted.
  local = await import(join(uiLib(), "remote-local.ts")) as RemoteLocal;
  relayed = (await import(join(uiLib(), "bridge.ts")) as { relayedOwner: Bridge }).relayedOwner;
  page = (await import(join(uiLib(), "../tests/as-owner.ts")) as { bridge: Bridge }).bridge;
  const real = local.localHelpers(dir);
  local.setRemoteHelpers(Object.fromEntries(Object.entries(real).map(([k, f]) =>
    [k, (...a: never[]) => { calls.push(k); return (f as (...x: never[]) => unknown)(...a); }])) as Helpers);
  lm = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => { hostCalls.push(req.method + " " + new URL(req.url).pathname); return Response.json({}); } });
  relay = Bun.serve<Hs>({ hostname: "127.0.0.1", port: 0,
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: { open: (ws) => { sock = ws; }, message: (_ws, raw) => {
      const f = JSON.parse(String(raw)) as ToRelay | { t: "ping" };
      if (f.t === "ping") return;
      const cur = replies.get(f.id) ?? { chunks: [], ended: false };
      if (f.t === "head") cur.status = f.status; if (f.t === "data") cur.chunks.push(f.chunk); if (f.t === "end") cur.ended = true;
      replies.set(f.id, cur);
    } } });
  connector = new Connector({
    relayUrl: "ws://127.0.0.1:" + relay.port + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), baseFor: async () => "http://127.0.0.1:" + lm.port,
    allowInsecureRelay: true, reconnect: false, log: () => {}, ownerDir: dir,
    owner: ownerDispatch({ lookup: async () => ({ base: "http://127.0.0.1:" + lm.port, token: OWNER_TOKEN }) }),
  });
  await connector.start();
  before = snapshot(dir);
});
afterAll(() => { local?.setRemoteHelpers(); connector?.stop(); relay?.stop(true); lm?.stop(true); });

let n = 0;
async function ask(body: Record<string, unknown>) {
  const rid = "g" + ++n;
  sock!.send(JSON.stringify({ t: "req", id: rid, workspace: W1, idToken: await iss.token(OWNER), body: { project: W1, ...body } }));
  for (let i = 0; i < 300 && !replies.get(rid)?.ended; i++) await Bun.sleep(10);
  const r = replies.get(rid)!;
  return { status: r.status, json: JSON.parse(r.chunks.join("")) as Record<string, unknown> };
}
const unchanged = () => {
  expect(calls).toEqual([]);
  expect(snapshot(dir)).toEqual(before);
  expect(hostCalls).toEqual([]);
  expect([isOwner(id(OWNER), W1, dir), isOwner(id(OTHER), W1, dir)]).toEqual([true, false]);
};

describe("the hosted site can't reach this Mac's remote-access settings", () => {
  test("layer 1: the relay never forwards any of these ops", () => {
    for (const op of LOCAL_OPS) expect([op, relayOp(op)]).toEqual([op, false]);
  });

  test("through the connector, a bound owner gets 403 for all of these ops; no helper runs, files byte-identical, no lm call", async () => {
    expect((await ask({ op: "session" })).json).toMatchObject({ mode: "owner", workspace: W1 }); // the caller really is the owner
    for (const op of LOCAL_OPS) expect([op, (await ask({ op, ...attack[op] })).status]).toEqual([op, 403]);
    unchanged();
  });

  test("layer 3 alone: ownerDispatch's exact request sent straight to relayedOwner() (both allowlists bypassed) → 403 before any helper", async () => {
    const project = { id: W1, name: "remote", path: "" };
    for (const op of LOCAL_OPS) {
      const req = ownerRequest({ op, ...attack[op] }, W1);
      expect(req.headers.get("x-loxomi-remote")).toBe("1");
      const res = await relayed(req, bunConnect, async () => ({ base: "http://127.0.0.1:" + lm.port, token: OWNER_TOKEN }), () => [project], fetch);
      expect([op, res.status, ((await res.json()) as { error?: string }).error]).toEqual([op, 403, "Remote access is managed on this Mac only."]);
    }
    unchanged();
  });

  test("control: without the header the same read op does reach the helpers, so the header is what stops it", async () => {
    const project = { id: W1, name: "remote", path: "" };
    const plain = ownerRequest({ op: "remote-owner" }, W1);
    const headers = new Headers(plain.headers); headers.delete("x-loxomi-remote");
    const res = await page(new Request(plain.url, { method: "POST", headers, body: await plain.text() }), bunConnect,
      async () => ({ base: "http://127.0.0.1:" + lm.port, token: OWNER_TOKEN }), () => [project], fetch);
    expect(res.status).toBe(200);
    expect(calls).toEqual(["ownerState"]);
    expect(snapshot(dir)).toEqual(before);
    calls = []; hostCalls = [];
  });
});
