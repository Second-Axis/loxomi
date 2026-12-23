// Task 332: the page may be served at several addresses (say a custom domain and the static host's
// own). REMOTE_ALLOWED_ORIGIN then lists each exact origin. Loopback, fixture issuer and host.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ConfigError, relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import { googleVerifier } from "../src/google";
import { approveOwner, ownerState, requestOwner } from "../src/owner";
import { Relay } from "../src/relay";
import { MAX_BODY } from "../src/wire";
import { CLIENT_ID, DOMAIN, issuer } from "./fixtures";
import { scratch } from "./tmp";

const ONE = "https://lm.corp.example.com", TWO = "https://main.pages.example.net";
const W1 = "a".repeat(64), W2 = "b".repeat(64), OWNER = "owner@" + DOMAIN;
const SECRET = "connector-secret-0123456789abcdef-XYZ";
const env = (origins?: string) => ({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: origins, PORT: "0",
  REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W1, name: "Alpha" }] },
    { id: "away", secretSha256: "c".repeat(64), workspaces: [{ id: W2, name: "Away" }] }]) });

describe("REMOTE_ALLOWED_ORIGIN", () => {
  test("one origin gives the same configuration as before; several keep their order", () => {
    const one = relayConfig(env(ONE));
    expect(one.allowedOrigin).toBe(ONE);
    expect(one).not.toHaveProperty("moreOrigins");
    expect(relayConfig(env(`${ONE},${TWO}`))).toMatchObject({ allowedOrigin: ONE, moreOrigins: [TWO] });
    expect(relayConfig(env(` ${ONE} , ${TWO} , https://third.example:8443 `))).toMatchObject({ allowedOrigin: ONE, moreOrigins: [TWO, "https://third.example:8443"] });
  });
  test("one bad entry, wherever it is, stops the relay from starting", () => {
    for (const bad of ["", "*", "https://*.example.net", "http://main.pages.example.net", TWO + "/", TWO + "/app", "main.pages.example.net", "null", "HTTPS://Main.Pages.example.net", TWO + " " + ONE])
      for (const value of [bad, `${bad},${ONE}`, `${ONE},${bad}`, `${ONE},${bad},${TWO}`]) {
        let error: unknown;
        try { relayConfig(env(value)); } catch (e) { error = e; }
        expect([value, error instanceof ConfigError]).toEqual([value, true]);
      }
    // The real entry point: it exits with the reason and never listens.
    const p = Bun.spawnSync([process.execPath, new URL("../src/relay-main.ts", import.meta.url).pathname], { env: { ...env(`${ONE},${TWO}/`) as Record<string, string>, PATH: "/usr/bin:/bin" } });
    expect([p.exitCode, p.stderr.toString().trim()]).toEqual([1, "relay: refusing to start: REMOTE_ALLOWED_ORIGIN must be a bare origin (no path)"]);
  });
});

describe("a relay with two origins", () => {
  let relay: Relay, connector: Connector, iss: Awaited<ReturnType<typeof issuer>>;
  beforeAll(async () => {
    iss = await issuer();
    const ownerDir = scratch("origins-");
    const verify = googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks });
    requestOwner({ email: OWNER, sub: "sub-" + OWNER, hd: DOMAIN }, W1, ownerDir);
    approveOwner({ handle: ownerState(W1, ownerDir).pending[0]!.handle, email: OWNER, workspace: W1 }, ownerDir);
    relay = new Relay({ config: relayConfig(env(`${ONE},${TWO}`)), verify, log: () => {} }).start();
    connector = new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1], verify,
      baseFor: async () => "http://127.0.0.1:1", allowInsecureRelay: true, reconnect: false, log: () => {}, ownerDir,
      owner: async body => body.op === "events" ? new Response('{"type":"one"}\n{"type":"two"}\n', { headers: { "content-type": "application/x-ndjson" } }) : Response.json({ op: body.op }) });
    await connector.start();
  });
  afterAll(() => { connector?.stop(); relay?.stop(); });

  const send = async (origin: string | null, body?: unknown, o: { method?: string; signedIn?: boolean; type?: string } = {}) => {
    const r = await fetch(relay.url + (body === undefined ? "/v1/session" : "/v1/factory"), { method: o.method ?? (body === undefined ? "GET" : "POST"),
      headers: { ...(origin === null ? {} : { origin }), ...(o.signedIn === false ? {} : { authorization: "Bearer " + await iss.token(OWNER) }), ...(body === undefined ? {} : { "content-type": o.type ?? "application/json" }) },
      keepalive: false, // the refused upload's socket is closed half-read, so the client must not reuse it
      ...(body === undefined || o.method === "OPTIONS" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: r.status, allow: r.headers.get("access-control-allow-origin"), vary: r.headers.get("vary"), text: await r.text() };
  };

  test("each listed origin works, and every kind of answer names that origin alone with Vary: Origin", async () => {
    for (const origin of [ONE, TWO]) {
      const cases: [string, number, Awaited<ReturnType<typeof send>>][] = [
        ["preflight", 204, await send(origin, "", { method: "OPTIONS", signedIn: false })],
        ["session", 200, await send(origin)],
        ["signed out", 401, await send(origin, undefined, { signedIn: false })],
        ["owner op", 200, await send(origin, { op: "directory", project: W1 })],
        ["stream", 200, await send(origin, { op: "events", project: W1 })],
        ["refused op", 403, await send(origin, { op: "remote-owner", project: W1 })],
        ["unknown workspace", 404, await send(origin, { op: "directory", project: "f".repeat(64) })],
        ["offline workspace", 503, await send(origin, { op: "directory", project: W2 })],
        ["not JSON", 415, await send(origin, "x", { type: "text/plain" })],
        ["bad JSON", 400, await send(origin, "{")],
        ["too large", 413, await send(origin, "x".repeat(MAX_BODY + 1))],
      ];
      for (const [name, status, r] of cases) expect([name, r.status, r.allow, r.vary]).toEqual([name, status, origin, "Origin"]);
      expect(cases.find(c => c[0] === "stream")![2].text).toBe('{"type":"one"}\n{"type":"two"}\n');
    }
  });

  test("an unlisted, look-alike or missing origin is refused with no CORS answer at all", async () => {
    for (const origin of [null, "null", "https://foreign.example", ONE + ".evil.example", ONE + ":8443", ONE.replace("https", "http"), `${ONE},${TWO}`, ONE.toUpperCase(), "*"])
      for (const r of [await send(origin), await send(origin, { op: "directory", project: W1 }), await send(origin, "", { method: "OPTIONS", signedIn: false })])
        expect([origin, r.status, r.allow, JSON.parse(r.text).error]).toEqual([origin, 403, null, "Origin not allowed."]);
  });
});
