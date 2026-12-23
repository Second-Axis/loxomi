// #1770 connector handover on the relay, over real sockets on 127.0.0.1.
// Protocol-2 connectors (x-connector-protocol: 2) take an id over from an older
// connector, an older connector can't take it back while a protocol-2 one holds
// it, and protocol-2 duplicates get close 4001. The older side is today's real
// Connector class with reconnect on, so "no flapping" is checked against real code.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { relayConfig } from "../src/config";
// Today's protocol-1 connector, vendored as it runs on the owner's Mac (b34e9dd).
import { Connector as LegacyConnector } from "./fixtures/connector-v1";
import { MemoryEnrollments } from "../src/enrollment";
import { googleVerifier } from "../src/google";
import { makeLog } from "../src/redact";
import { Relay } from "../src/relay";
import type { ToConnector, ToRelay } from "../src/wire";
import { CLIENT_ID, DOMAIN, fakeHost, issuer } from "./fixtures";

const ORIGIN = "https://factory.corp.example.com";
const SECRET = "connector-secret-0123456789abcdef-HND";
const W1 = "f".repeat(64);
let relay: Relay, iss: Awaited<ReturnType<typeof issuer>>, host: ReturnType<typeof fakeHost>;
const logs: string[] = [];
const open: WebSocket[] = [];

beforeAll(async () => {
  iss = await issuer();
  host = fakeHost({});
  const config = relayConfig({
    REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
    REMOTE_CONNECTORS: JSON.stringify([
      { id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W1, name: "Loxomi" }] },
    ]),
  });
  relay = new Relay({ config, verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
    rateLimit: 10_000, log: makeLog(() => [], l => logs.push(l)) }).start();
});
afterAll(() => { for (const s of open) s.close(); relay?.stop(); host?.server.stop(true); });

const url = () => relay.url.replace("http:", "ws:") + "/v1/connect";
type Sock = { ws: WebSocket; closed: Promise<number>; name: string };
/** A raw protocol-2 connector that answers every request with its own name. */
function v2(name: string, protocol = "2"): Promise<Sock> {
  const ws = new WebSocket(url(), { headers: { authorization: "Bearer " + SECRET, "x-connector-id": "home", "x-connector-protocol": protocol } } as unknown as string[]);
  open.push(ws);
  let done!: (c: number) => void;
  const closed = new Promise<number>(r => { done = r; });
  ws.onclose = ev => done(ev.code);
  ws.onmessage = ev => {
    const f = JSON.parse(String(ev.data)) as ToConnector;
    if (f.t !== "req") return;
    for (const out of [{ t: "head", id: f.id, status: 200, kind: "json" }, { t: "data", id: f.id, chunk: JSON.stringify({ from: name }) }, { t: "end", id: f.id }] as ToRelay[])
      ws.send(JSON.stringify(out));
  };
  return new Promise((ok, bad) => { ws.onopen = () => ok({ ws, closed, name }); ws.onerror = () => bad(new Error(name + " refused")); });
}
/** Today's connector code (protocol 1, vendored fixture), reconnecting as it does in production. */
function legacy() {
  return new LegacyConnector({
    relayUrl: url(), connectorId: "home", secret: SECRET, workspaces: [W1],
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
    credentials: new MemoryEnrollments(), baseFor: async () => host.base, allowInsecureRelay: true,
    log: makeLog(() => [SECRET], l => logs.push("legacy " + l)),
  });
}
async function who(): Promise<unknown> {
  const r = await fetch(relay.url + "/v1/factory", {
    method: "POST",
    headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token("owner@" + DOMAIN), "content-type": "application/json" },
    body: JSON.stringify({ op: "session", project: W1 }),
  });
  return r.status === 200 ? (await r.json() as { from?: string }).from ?? "legacy" : r.status;
}
const count = (event: string) => logs.filter(l => l.includes(`"event":"${event}"`)).length;

describe("connector handover", () => {
  test("a protocol-2 connector takes over from today's connector, which then goes quiet", async () => {
    const old = legacy();
    await old.start();
    // Today's connector answers "session" itself with 403 (not a member op), so 403 means it's connected.
    expect(await who()).toBe(403);
    const opensBefore = count("connector.open");
    const a = await v2("a");
    // The old connector reconnects once after 4000 (backoff 1 s), is refused, and stops trying.
    await Bun.sleep(3500);
    expect(count("connector.legacy_refused")).toBe(1);
    expect(count("connector.open")).toBe(opensBefore + 1);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect(await who()).toBe("a");
    old.stop();
    a.ws.close();
    await a.closed;
  }, 15_000);

  test("a second protocol-2 connector replaces the first with 4001", async () => {
    const a = await v2("a");
    const b = await v2("b");
    expect(await a.closed).toBe(4001);
    expect(await who()).toBe("b");
    b.ws.close();
    await b.closed;
  });

  test("today's connector replacing today's connector still gets 4000", async () => {
    const a = await v2("a", "1");
    const b = await v2("b", "1");
    expect(await a.closed).toBe(4000);
    expect(await who()).toBe("b");
    b.ws.close();
    await b.closed;
  });

  test("an older connector is refused only while a protocol-2 connector holds the id", async () => {
    const a = await v2("a");
    await expect(v2("old", "1")).rejects.toThrow("old refused");
    expect(await who()).toBe("a");
    a.ws.close();
    await a.closed;
    await Bun.sleep(50);
    const back = await v2("old", "1"); // members keep working once the new connector is gone
    expect(await who()).toBe("old");
    back.ws.close();
    await back.closed;
  });

  test("a connector ping gets a pong, so a connector can tell a dead relay from a quiet one", async () => {
    const a = await v2("a");
    const pong = new Promise<string>(r => { const prior = a.ws.onmessage; a.ws.onmessage = ev => { r(String(ev.data)); a.ws.onmessage = prior; }; });
    a.ws.send(JSON.stringify({ t: "ping" }));
    expect(JSON.parse(await pong)).toEqual({ t: "pong" });
    a.ws.close();
    await a.closed;
  });

  test("an unauthenticated protocol-2 handshake can't take anything over", async () => {
    const a = await v2("a");
    const bad = new WebSocket(url(), { headers: { authorization: "Bearer " + "x".repeat(40), "x-connector-id": "home", "x-connector-protocol": "2" } } as unknown as string[]);
    open.push(bad);
    await new Promise<void>(r => { bad.onclose = () => r(); bad.onerror = () => r(); });
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect(await who()).toBe("a");
    a.ws.close();
    await a.closed;
  });
});
