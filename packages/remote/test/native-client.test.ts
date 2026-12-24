// Task 993: LM.app signs in with a Google client of its own (type "Desktop app"). The relay and the connector accept
// its tokens beside the page's, with the same checks, and only when the deployment names it. Its secret reaches
// config.js (build.test.ts) and nothing else. Local fakes only; no request leaves this machine.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addMacClient } from "../scripts/mac-client";
import { relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import { applyChildEnv, connectorConfigPath, connectorEnv, deploymentPublicValues, enableConnector, localRelayEnv, localRelaySettings, nativeClientFile,
  parseConnectorConfig, readConnectorConfig, startLocalRelay, stopLocalRelay } from "../src/connectorConfig";
import { MemoryEnrollments } from "../src/enrollment";
import { AuthError, googleVerifier } from "../src/google";
import { Relay } from "../src/relay";
import { CLIENT_ID, DOMAIN, fakeHost, issuer } from "./fixtures";
import { scratch } from "./tmp";

const MAC_ID = "1234-mac.apps.googleusercontent.com", THIRD_ID = "1234-third.apps.googleusercontent.com";
// Shaped like Google's, assembled at runtime so that it doesn't look like a literal credential.
const MAC_SECRET = ["GOCSPX", "fixture", "0123456789abcdef"].join("-"); // gitleaks:allow (fake test fixture)
const WS = "a".repeat(64), MATE = "mate@" + DOMAIN;
const HOSTED = { version: 1, relayUrl: "wss://relay.corp.example.com/v1/connect", connectorId: "home", googleClientId: CLIENT_ID, workspaceDomain: DOMAIN };
const download = (kind: "installed" | "web", o: object = {}) => JSON.stringify({ [kind]: { client_id: MAC_ID, project_id: "p", client_secret: MAC_SECRET, redirect_uris: ["http://localhost"], ...o } });
const reason = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as Error).message; } return "no error"; };
const iss = await issuer();

describe("token checks", () => {
  const verify = googleVerifier({ clientId: CLIENT_ID, nativeClientId: MAC_ID, domain: DOMAIN, fetchJwks: iss.jwks });
  const plain = googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks });
  const why = async (v: typeof verify, token: string) => v(token).then(() => "accepted", e => e instanceof AuthError ? e.message : "other: " + e);

  test("both clients' tokens give the same person; a third client's is refused; without the setting only the page's passes", async () => {
    const page = await iss.token(MATE), mac = await iss.token(MATE, { aud: MAC_ID }), third = await iss.token(MATE, { aud: THIRD_ID });
    const [a, b] = [await verify(page), await verify(mac)];
    expect([b.email, b.sub, b.hd]).toEqual([a.email, a.sub, a.hd]);
    expect(await why(verify, third)).toBe("wrong audience");
    // azp names who asked for the token. It never opens the door by itself.
    expect(await why(verify, await iss.token(MATE, { aud: THIRD_ID, azp: MAC_ID }))).toBe("wrong audience");
    expect([await why(plain, page), await why(plain, mac), await why(plain, third)]).toEqual(["accepted", "wrong audience", "wrong audience"]);
    for (const aud of [undefined, null, "", [], [undefined]]) expect([aud, await why(plain, await iss.token(MATE, { aud }))]).toEqual([aud, "wrong audience"]);
    expect(await why(googleVerifier({ clientId: CLIENT_ID, nativeClientId: "", domain: DOMAIN, fetchJwks: iss.jwks }), await iss.token(MATE, { aud: "" }))).toBe("wrong audience");
  });

  test("every other check refuses the Mac app's token exactly as it refuses the page's", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Record<string, unknown>][] = [
      ["wrong issuer", { iss: "https://evil.example" }], ["expired", { exp: now - 120 }], ["issued in the future", { iat: now + 600 }],
      ["email not verified", { email_verified: false }], ["outside the workspace", { hd: "elsewhere.example" }],
      ["outside the workspace", { email: "mate@elsewhere.example" }], ["outside the workspace", { hd: undefined }], ["no subject", { sub: "" }],
    ];
    for (const [message, claims] of cases) for (const aud of [CLIENT_ID, MAC_ID])
      expect([message, aud, await why(verify, await iss.token(MATE, { ...claims, aud }))]).toEqual([message, aud, message]);
    const claims = { iss: "https://accounts.google.com", aud: MAC_ID, sub: "s", email: MATE, email_verified: true, hd: DOMAIN, iat: now, exp: now + 600 };
    expect(await why(verify, await iss.sign(claims, { key: iss.otherKey }))).toBe("bad signature");
    expect(await why(verify, await iss.sign(claims, { alg: "HS256" }))).toBe("unsupported algorithm");
  });
});

describe("settings", () => {
  const relay = { REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: "https://lm.example.test",
    REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: "c".repeat(64), workspaces: [{ id: WS, name: "Alpha" }] }]) };
  test("the relay takes it from REMOTE_GOOGLE_NATIVE_CLIENT_ID, starts unchanged without it, and doesn't start with a wrong one", () => {
    expect(relayConfig(relay)).not.toHaveProperty("nativeClientId");
    expect(relayConfig({ ...relay, REMOTE_GOOGLE_NATIVE_CLIENT_ID: " " })).toEqual(relayConfig(relay));
    expect(relayConfig({ ...relay, REMOTE_GOOGLE_NATIVE_CLIENT_ID: MAC_ID })).toEqual({ ...relayConfig(relay), nativeClientId: MAC_ID });
    for (const bad of ["nope", CLIENT_ID, MAC_ID + "," + THIRD_ID, "*.apps.googleusercontent.com"])
      expect([bad, reason(() => relayConfig({ ...relay, REMOTE_GOOGLE_NATIVE_CLIENT_ID: bad }))]).toEqual([bad, expect.stringContaining("REMOTE_GOOGLE_NATIVE_CLIENT_ID must be")]);
  });

  test("a hosted deployment: connector.json gets the Mac app's client ID and the page's address, never the secret; the connector gets the ID", () => {
    const file = join(scratch("values-"), "remote.local.json"), dir = scratch("remote-");
    writeFileSync(file, JSON.stringify({ ...HOSTED, nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET, pageUrl: "https://lm.example.test/" }));
    const values = deploymentPublicValues({}, file)!;
    expect([values.nativeClientId, values.pageUrl, JSON.stringify(values).includes(MAC_SECRET)]).toEqual([MAC_ID, "https://lm.example.test", false]);
    enableConnector(WS, values, dir);
    const config = readConnectorConfig(dir)!;
    expect([config.nativeClientId, config.pageUrl]).toEqual([MAC_ID, "https://lm.example.test"]);
    expect(readFileSync(connectorConfigPath(dir), "utf8")).not.toContain(MAC_SECRET);
    const env: Record<string, string | undefined> = { HOME: "/h", REMOTE_GOOGLE_NATIVE_CLIENT_SECRET: "stray-secret" };
    applyChildEnv(env, config, dir);
    expect([env.REMOTE_GOOGLE_NATIVE_CLIENT_ID, env.REMOTE_GOOGLE_NATIVE_CLIENT_SECRET]).toEqual([MAC_ID, undefined]);
  });

  test("without the new fields, or with blank ones, the settings and the connector's environment are what they were", () => {
    const base = { ...HOSTED, enabled: true, workspaces: [WS] };
    const before = parseConnectorConfig(base);
    expect(Object.keys(before)).toEqual(["version", "enabled", "relayUrl", "connectorId", "workspaces", "googleClientId", "workspaceDomain"]);
    expect(parseConnectorConfig({ ...base, nativeClientId: "", nativeClientSecret: null, pageUrl: " " })).toEqual(before);
    expect(Object.keys(connectorEnv(before, "/d"))).toEqual(["REMOTE_RELAY_URL", "REMOTE_CONNECTOR_ID", "REMOTE_WORKSPACES", "REMOTE_GOOGLE_CLIENT_ID", "REMOTE_WORKSPACE_DOMAIN", "REMOTE_CONNECTOR_SECRET_FILE"]);
  });

  test("wrong values are refused with a reason that names the field and holds no value", () => {
    const base = { ...HOSTED, enabled: true, workspaces: [WS] };
    const cases: [object, string][] = [
      [{ nativeClientId: "nope" }, "nativeClientId must be a Google OAuth client id"], [{ nativeClientId: CLIENT_ID, nativeClientSecret: MAC_SECRET }, "not the page's client"],
      [{ nativeClientSecret: MAC_SECRET }, "nativeClientSecret needs nativeClientId"], [{ nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET + ")" }, "bad nativeClientSecret"],
      [{ pageUrl: "http://lm.example.test" }, "pageUrl must be"], [{ pageUrl: "https://lm.example.test/app" }, "pageUrl must be"], [{ pageUrl: "https://u:p@lm.example.test" }, "pageUrl must be"],
    ];
    for (const [extra, want] of cases) {
      const said = reason(() => parseConnectorConfig({ ...base, ...extra }));
      expect(said).toContain(want);
      expect(said).not.toContain(MAC_SECRET);
    }
  });

  test("the relay on this machine: both values are kept for the page's build and for the next start, and go when the page's client changes", () => {
    const dir = scratch("remote-"), start = { publicUrl: "https://lm.example.test", googleClientId: CLIENT_ID, ownerEmail: "owner@example.com" };
    startLocalRelay(WS, { ...start, nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET }, dir);
    const kept = () => { const c = readConnectorConfig(dir)!; return [c.nativeClientId, c.nativeClientSecret]; };
    expect(kept()).toEqual([MAC_ID, MAC_SECRET]);
    // The Settings screen and a later start don't send them.
    startLocalRelay(WS, { ...start, port: 9000 }, dir);
    expect(kept()).toEqual([MAC_ID, MAC_SECRET]);
    // What the Settings screen reads has neither, and the relay's environment has only the ID.
    expect(JSON.stringify(localRelaySettings(dir))).not.toContain("1234-mac");
    const env = localRelayEnv(readConnectorConfig(dir)!, { secretSha256: "c".repeat(64), webDir: "/w", name: () => "Alpha" });
    expect([env.REMOTE_GOOGLE_NATIVE_CLIENT_ID, JSON.stringify(env).includes(MAC_SECRET)]).toEqual([MAC_ID, false]);
    expect(statSync(connectorConfigPath(dir)).mode & 0o777).toBe(0o600);
    startLocalRelay(WS, { ...start, googleClientId: "1234-other.apps.googleusercontent.com" }, dir);
    expect(kept()).toEqual([undefined, undefined]);
  });

  test("stopping and starting the relay on this machine keeps them too", () => {
    const dir = scratch("remote-"), start = { publicUrl: "https://lm.example.test", googleClientId: CLIENT_ID, workspaceDomain: DOMAIN };
    enableConnector(WS, deploymentPublicValues(HOSTED, null)!, dir);
    startLocalRelay(WS, { ...start, nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET }, dir);
    stopLocalRelay(dir);
    expect(readFileSync(connectorConfigPath(dir), "utf8")).not.toContain("1234-mac");
    startLocalRelay(WS, start, dir);
    expect(readConnectorConfig(dir)).toMatchObject({ nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET });
  });
});

describe("Google's downloaded file", () => {
  test("a Desktop app client's file gives both values; a web client's is refused, so its secret is never published", () => {
    expect(nativeClientFile(download("installed"))).toEqual({ nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET });
    expect(nativeClientFile(download("installed", { client_secret: undefined }))).toEqual({ nativeClientId: MAC_ID });
    const cases: [string, string][] = [[download("web"), "for a web client"], ["{not json", "isn't the JSON file"], ["null", "isn't the JSON file"], ["{}", "isn't the JSON file"],
      [download("installed", { client_id: "x" }), "That file can't be used: nativeClientId"], [download("installed", { client_secret: MAC_SECRET + "\n;" }), "bad nativeClientSecret"]];
    for (const [text, want] of cases) { const said = reason(() => nativeClientFile(text)); expect(said).toContain(want); expect(said).not.toContain(MAC_SECRET); }
  });

  test("mac-client.ts adds them to the deployment's settings, keeps the rest, makes the file private, and changes nothing on a mistake", () => {
    const dir = scratch("values-"), settings = join(dir, "remote.local.json"), file = join(dir, "client.json"), web = join(dir, "web.json");
    writeFileSync(settings, JSON.stringify(HOSTED), { mode: 0o644 });
    writeFileSync(file, download("installed")); writeFileSync(web, download("web"));
    for (const bad of [() => addMacClient(settings, web), () => addMacClient(settings, join(dir, "none.json")), () => addMacClient(settings, file, "http://lm.example.test")]) {
      expect(reason(bad)).not.toBe("no error");
      expect(readFileSync(settings, "utf8")).toBe(JSON.stringify(HOSTED));
    }
    addMacClient(settings, file, "https://lm.example.test");
    const want = { ...HOSTED, pageUrl: "https://lm.example.test", nativeClientId: MAC_ID, nativeClientSecret: MAC_SECRET };
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(want);
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    // Again, with a new client and no page: replaced, and the address stays.
    writeFileSync(file, download("installed", { client_id: THIRD_ID, client_secret: undefined }));
    addMacClient(settings, file);
    const { nativeClientSecret: _, ...rest } = want;
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ ...rest, nativeClientId: THIRD_ID });
    expect(readdirSync(dir).sort()).toEqual(["client.json", "remote.local.json", "web.json"]);
    expect(reason(() => addMacClient(join(dir, "none", "remote.local.json"), file))).toContain("no settings yet");
  });
});

describe("through a relay and a connector", () => {
  const SECRET = "connector-secret-0123456789abcdef-XYZ", ORIGIN = "https://lm.example.test", KEY = "user:" + MATE;
  const logs: string[] = [], stops: (() => void)[] = [];
  let host: ReturnType<typeof fakeHost>;
  const up = async (relayKnows: boolean, connectorKnows: boolean) => {
    const native = (known: boolean) => (known ? { REMOTE_GOOGLE_NATIVE_CLIENT_ID: MAC_ID } : {});
    const config = relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, ...native(relayKnows), REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: WS, name: "Alpha" }] }]) });
    const log = (event: string, fields?: unknown) => { logs.push(event + " " + JSON.stringify(fields ?? {})); };
    const relay = new Relay({ config, log, verify: googleVerifier({ clientId: config.clientId, nativeClientId: config.nativeClientId, domain: DOMAIN, fetchJwks: iss.jwks }) }).start();
    const connector = new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [WS],
      verify: googleVerifier({ clientId: CLIENT_ID, ...(connectorKnows ? { nativeClientId: MAC_ID } : {}), domain: DOMAIN, fetchJwks: iss.jwks }),
      credentials: new MemoryEnrollments(), baseFor: async () => host.base, allowInsecureRelay: true, reconnect: false, log });
    await connector.start();
    stops.push(() => { connector.stop(); relay.stop(); });
    return async (aud: string, body: Record<string, unknown>) => {
      const r = await fetch(relay.url + "/v1/factory", { method: "POST", body: JSON.stringify({ project: WS, ...body }),
        headers: { origin: ORIGIN, "content-type": "application/json", authorization: "Bearer " + await iss.token(MATE, { aud }) } });
      return { status: r.status, json: await r.json() as Record<string, any> };
    };
  };
  beforeAll(() => { host = fakeHost({ fac1: { [KEY]: "user" } }, { revokeOnRemove: true }); });
  afterAll(() => { for (const stop of stops) stop(); host.server.stop(true); });

  test("a teammate joins from LM.app with the code, and is the same member on the page; a third client gets nowhere", async () => {
    const call = await up(true, true);
    expect((await call(MAC_ID, { op: "factories" })).json.code).toBe("enrollment_required");
    expect(await call(MAC_ID, { op: "enroll", enrollmentToken: host.codeOf(KEY) })).toEqual({ status: 200, json: { mode: "member", principal: KEY } });
    for (const aud of [MAC_ID, CLIENT_ID]) expect(await call(aud, { op: "factories" })).toMatchObject({ status: 200, json: { factories: [{ id: "fac1", role: "user" }] } });
    expect((await call(THIRD_ID, { op: "factories" })).status).toBe(401);
  });

  test("relay and connector each decide for themselves: with the setting missing in either, the Mac app's token is refused and the page's works", async () => {
    for (const [relayKnows, connectorKnows] of [[false, true], [true, false], [false, false]] as const) {
      const call = await up(relayKnows, connectorKnows);
      expect([relayKnows, connectorKnows, (await call(MAC_ID, { op: "factories" })).status]).toEqual([relayKnows, connectorKnows, 401]);
      expect((await call(CLIENT_ID, { op: "factories" })).json.code).toBe("enrollment_required");
    }
    expect(logs.join("\n")).toContain("wrong audience");
  });
});
