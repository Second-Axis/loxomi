// Task 332: remote access on any machine. Local mode's settings (ws:// only for the relay on this
// machine), sign-in without a Google Workspace domain, the page served by the relay, and the
// hosted settings staying exactly as they were. Loopback, fixture issuer, temp dirs only.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import { connectorEnv, deploymentPublicValues, disableConnector, enableConnector, localRelayEnv, localRelaySettings, parseConnectorConfig, readConnectorConfig,
  resumeLocalRelay, startLocalRelay, stopLocalRelay } from "../src/connectorConfig";
import { AuthError, googleVerifier, NotInvited, type Identity } from "../src/google";
import { hostTeammates, invitedOnly, NOT_INVITED } from "../src/invited";
import { approveOwner, ownerState, requestOwner } from "../src/owner";
import { probeRemote } from "../src/probes";
import { Relay } from "../src/relay";
import { CLIENT_ID, DOMAIN, issuer } from "./fixtures";
import { scratch } from "./tmp";

const W1 = "a".repeat(64), W2 = "b".repeat(64), W3 = "c".repeat(64);
const SECRET = "connector-secret-0123456789abcdef-0123456789";
const HOSTED = { relayUrl: "wss://relay.corp.example.com/v1/connect", connectorId: "home", googleClientId: CLIENT_ID, workspaceDomain: DOMAIN };
const LOCAL = { publicUrl: "https://lm.example.test", googleClientId: CLIENT_ID, ownerEmail: "owner@example.com" };
const OWNER = "owner@example.com", MATE = "teammate@example.com", STRANGER = "stranger@example.com";
const iss = await issuer();
const personal = (email: string, extra: Record<string, unknown> = {}) => iss.token(email, { hd: undefined, ...extra });

describe("local mode settings", () => {
  test("ws:// is accepted only for the relay on this machine: 127.0.0.1, its own port, in local mode", () => {
    const config = { version: 1, enabled: true, ...HOSTED, workspaces: [W1] };
    const local = { publicUrl: "https://lm.example.test", host: "127.0.0.1", port: 8787 };
    expect(parseConnectorConfig({ ...config, relayUrl: "ws://127.0.0.1:8787/v1/connect", local }).local).toEqual(local);
    // Without `local`, ws:// is refused, loopback or not.
    for (const relayUrl of ["ws://127.0.0.1:8787/v1/connect", "ws://relay.corp.example.com/v1/connect"])
      expect(() => parseConnectorConfig({ ...config, relayUrl })).toThrow("relayUrl must be wss://");
    // With it, any other address is refused.
    for (const relayUrl of ["ws://relay.corp.example.com/v1/connect", "ws://10.0.0.5:8787/v1/connect", "ws://127.0.0.1:9999/v1/connect", "ws://localhost:8787/v1/connect", HOSTED.relayUrl])
      expect(() => parseConnectorConfig({ ...config, relayUrl, local })).toThrow("with a local relay, relayUrl must be ws://127.0.0.1:8787/v1/connect");
    // The connector itself holds the same line.
    const base = { connectorId: "local", secret: SECRET, workspaces: [W1], verify: async (): Promise<Identity> => ({ email: OWNER, sub: "s", hd: "" }), baseFor: async () => "" };
    expect(() => new Connector({ ...base, relayUrl: "ws://127.0.0.1:8787/v1/connect" })).toThrow("must be wss://");
    expect(() => new Connector({ ...base, relayUrl: "ws://10.0.0.5:8787/v1/connect", allowInsecureRelay: true })).toThrow("must be wss://");
    expect(() => new Connector({ ...base, relayUrl: "ws://127.0.0.1:8787/v1/connect", allowInsecureRelay: true })).not.toThrow();
  });

  test("the hosted settings are unchanged: same connector.json bytes and the same child environment, with nothing new in either", () => {
    const dir = scratch("hosted-");
    enableConnector(W1, HOSTED, dir);
    expect(readFileSync(join(dir, "connector.json"), "utf8")).toBe(JSON.stringify({ version: 1, enabled: true, relayUrl: HOSTED.relayUrl,
      connectorId: "home", workspaces: [W1], googleClientId: CLIENT_ID, workspaceDomain: DOMAIN }, null, 2) + "\n");
    expect(connectorEnv(readConnectorConfig(dir)!, dir)).toEqual({ REMOTE_RELAY_URL: HOSTED.relayUrl, REMOTE_CONNECTOR_ID: "home",
      REMOTE_WORKSPACES: JSON.stringify([W1]), REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_WORKSPACE_DOMAIN: DOMAIN,
      REMOTE_CONNECTOR_SECRET_FILE: join(dir, "connector.secret") });
    expect(resumeLocalRelay(W1, dir)).toBeNull();
    expect(stopLocalRelay(dir)).toEqual(readConnectorConfig(dir));
    expect(localRelaySettings(dir)).toBeNull();
    expect(existsSync(join(dir, "connector.secret"))).toBe(false);
  });

  test("start keeps the served workspaces and the settings from before; stop goes back to them byte for byte, on or off", () => {
    for (const on of [true, false]) {
      const dir = scratch("switch-");
      enableConnector(W1, HOSTED, dir);
      if (!on) disableConnector(dir);
      const before = readFileSync(join(dir, "connector.json"), "utf8");
      const c = startLocalRelay(W2, { ...LOCAL, publicUrl: "https://lm.example.test/" }, dir);
      expect(c).toMatchObject({ enabled: true, relayUrl: "ws://127.0.0.1:8787/v1/connect", connectorId: "local", workspaces: [W1, W2], workspaceDomain: "",
        ownerEmail: OWNER, local: { publicUrl: "https://lm.example.test", host: "127.0.0.1", port: 8787 } });
      for (const f of ["connector.json", "connector.secret", "connector.previous.json"]) expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
      // Starting again, or switching remote access off and on, never loses what was there before.
      startLocalRelay(W3, { ...LOCAL, port: 9000 }, dir);
      disableConnector(dir);
      expect(resumeLocalRelay(W3, dir)).toMatchObject({ enabled: true, relayUrl: "ws://127.0.0.1:9000/v1/connect" });
      expect(stopLocalRelay(dir)).toMatchObject({ enabled: on, relayUrl: HOSTED.relayUrl, workspaces: [W1] });
      expect(readFileSync(join(dir, "connector.json"), "utf8")).toBe(before);
      expect(existsSync(join(dir, "connector.previous.json"))).toBe(false);
      expect(localRelaySettings(dir)).toMatchObject({ on: false, port: 9000, ownerEmail: OWNER });
    }
    // Nothing before it: stop leaves remote access off.
    const dir = scratch("switch-");
    startLocalRelay(W1, LOCAL, dir);
    expect(stopLocalRelay(dir)).toMatchObject({ enabled: false });
  });

  test("an existing connector secret is never replaced; a refused start writes nothing", () => {
    const dir = scratch("secret-");
    writeFileSync(join(dir, "connector.secret"), SECRET, { mode: 0o600 });
    startLocalRelay(W1, LOCAL, dir);
    expect(readFileSync(join(dir, "connector.secret"), "utf8")).toBe(SECRET);
    const empty = scratch("secret-");
    for (const [bad, why] of [[{ publicUrl: "http://lm.example.test" }, "https address"], [{ publicUrl: "https://lm.example.test/x" }, "without a path"], [{ port: 0 }, "1–65535"],
      [{ host: "lm.example.test" }, "IP address"], [{ googleClientId: "x" }, "client ID"], [{ ownerEmail: "" }, "Google account's email"], [{ ownerEmail: "nope" }, "email address"]] as const) {
      expect(() => startLocalRelay(W1, { ...LOCAL, ...bad }, empty)).toThrow(why);
      expect(existsSync(join(empty, "connector.json")) || existsSync(join(empty, "connector.secret"))).toBe(false);
    }
  });

  test("the relay's environment comes out as a valid relay config: the hash, never the secret; a specific bind address keeps loopback", () => {
    const dir = scratch("env-");
    const hash = createHash("sha256").update(SECRET).digest("hex");
    const env = (settings: object) => localRelayEnv(startLocalRelay(W1, { ...LOCAL, ...settings }, dir), { secretSha256: hash, webDir: "/page", name: () => "Alpha" });
    const config = relayConfig(env({}));
    expect(config).toEqual({ domain: "", clientId: CLIENT_ID, allowedOrigin: "https://lm.example.test", host: "127.0.0.1", port: 8787, webDir: "/page", publicUrl: "https://lm.example.test",
      connectors: [{ id: "local", secretSha256: hash, workspaces: [{ id: W1, name: "Alpha" }] }] });
    expect(relayConfig(env({ workspaceDomain: DOMAIN })).domain).toBe(DOMAIN);
    expect(relayConfig(env({ host: "0.0.0.0" }))).toMatchObject({ host: "0.0.0.0" });
    expect(relayConfig(env({ host: "192.168.7.7" }))).toMatchObject({ host: "192.168.7.7", moreHosts: ["127.0.0.1"] });
  });

  test("a deployment's values file may name the owner instead of a domain; neither is refused", () => {
    const file = join(scratch("values-"), "remote.local.json");
    const { workspaceDomain: _, ...rest } = HOSTED;
    writeFileSync(file, JSON.stringify({ version: 1, ...rest, ownerEmail: "Owner@Example.com" }));
    expect(deploymentPublicValues({}, file)).toEqual({ ...rest, workspaceDomain: "", ownerEmail: OWNER });
    writeFileSync(file, JSON.stringify({ version: 1, ...rest }));
    expect(() => deploymentPublicValues({}, file)).toThrow("set ownerEmail");
  });
});

describe("sign-in without a Google Workspace domain", () => {
  const relayEnv = { REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: "https://lm.example.test",
    REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: "a".repeat(64), workspaces: [{ id: W1, name: "Alpha" }] }]) };
  test("it is a choice: a relay without a domain starts only with REMOTE_SIGN_IN=invited, never with both", () => {
    expect(() => relayConfig(relayEnv)).toThrow("REMOTE_WORKSPACE_DOMAIN is required");
    expect(relayConfig({ ...relayEnv, REMOTE_SIGN_IN: "invited" }).domain).toBe("");
    expect(() => relayConfig({ ...relayEnv, REMOTE_SIGN_IN: "anyone" })).toThrow("REMOTE_SIGN_IN");
    expect(() => relayConfig({ ...relayEnv, REMOTE_SIGN_IN: "invited", REMOTE_WORKSPACE_DOMAIN: DOMAIN })).toThrow("not both");
  });

  test("every other token check still holds: signature, audience, expiry, verified email", async () => {
    const verify = googleVerifier({ clientId: CLIENT_ID, domain: "", fetchJwks: iss.jwks });
    expect(await verify(await personal(OWNER))).toMatchObject({ email: OWNER, sub: "sub-" + OWNER, hd: "" });
    expect(await verify(await iss.token("a@" + DOMAIN))).toMatchObject({ hd: DOMAIN });
    for (const [t, why] of [[personal(OWNER, { email_verified: false }), "email not verified"], [personal(OWNER, { aud: "other" }), "wrong audience"],
      [personal(OWNER, { exp: 1 }), "expired"], [personal(OWNER, { email: "" }), "no email"],
      [iss.sign({ iss: "accounts.google.com", aud: CLIENT_ID, email: OWNER, email_verified: true, sub: "s", exp: 9e9 }, { key: iss.otherKey }), "bad signature"]] as const) {
      const e = await verify(await t).catch(x => x);
      expect(e).toBeInstanceOf(AuthError);
      expect(e.message).toBe(why);
    }
    expect(() => googleVerifier({ clientId: CLIENT_ID } as never)).toThrow("domain");
  });

  test("the list: the owner email, the bound owner and active teammates get in; strangers, removed teammates and look-alikes don't", async () => {
    const dir = scratch("invited-");
    const bound: Identity = { email: "bound@example.com", sub: "sub-bound@example.com", hd: "" };
    requestOwner(bound, W1, dir);
    approveOwner({ handle: ownerState(W1, dir).pending[0]!.handle, email: bound.email, workspace: W1 }, dir);
    const seen: string[] = [];
    const teammates = hostTeammates(async (body, workspace) => {
      seen.push(workspace[0] + ":" + body.op);
      if (body.op === "factories") return Response.json({ factories: [{ id: "f1" }] });
      return Response.json({ members: workspace === W1 ? [{ principal: "user:" + MATE, status: "active" }, { principal: "user:gone@example.com", status: "removed" }, { principal: "user:owner", status: "active" }] : [] });
    });
    const admit = invitedOnly({ verify: googleVerifier({ clientId: CLIENT_ID, domain: "", fetchJwks: iss.jwks }), ownerEmail: "Owner@Example.com", teammates, ownerDir: dir });
    const got = async (email: string, workspace = W1, extra = {}) => (await admit(await personal(email, extra), workspace).catch(e => e)) as Identity | Error;
    for (const email of [OWNER, bound.email, MATE]) expect(await got(email)).toMatchObject({ email });
    for (const email of [STRANGER, "gone@example.com", OWNER.replace("owner", "owner2"), "teammate@example.co"]) {
      const e = await got(email);
      expect(e).toBeInstanceOf(NotInvited);
      expect((e as Error).message).toBe(NOT_INVITED);
    }
    // Per workspace, and the binding is pinned to the Google account, not just its email.
    expect(await got(MATE, W2)).toBeInstanceOf(NotInvited);
    expect(await got(bound.email, W1, { sub: "someone-else" })).toBeInstanceOf(NotInvited);
    // A forged token is refused before any lookup.
    const before = seen.length;
    expect(await admit(await iss.sign({ email: MATE }, { key: iss.otherKey }), W1).catch(e => e)).not.toBeInstanceOf(NotInvited);
    expect(seen.length).toBe(before);
  });

  test("lookups are remembered briefly, strangers can't flood the host, a new teammate works within 2 s, and a host that is away is not a refusal", async () => {
    let t = 1_000_000, calls = 0, members = [MATE], up = true;
    const known = hostTeammates(async (body) => {
      calls++;
      if (!up) return Response.json({ error: "x" }, { status: 503 });
      return Response.json(body.op === "factories" ? { factories: [{ id: "f1" }] } : { members: members.map(m => ({ principal: "user:" + m, status: "active" })) });
    }, { now: () => t });
    expect(await Promise.all([known(W1, MATE), known(W1, STRANGER), known(W1, MATE)])).toEqual([true, false, true]);
    expect(calls).toBe(2);
    for (let i = 0; i < 50; i++) await known(W1, STRANGER);
    expect(calls).toBe(2);
    members = [MATE, STRANGER]; t += 2_000;
    expect(await known(W1, STRANGER)).toBe(true);
    members = []; t += 15_000;
    expect(await known(W1, MATE)).toBe(false);
    up = false; t += 2_000;
    await expect(known(W1, MATE)).rejects.toThrow("teammates unavailable");
  });
});

describe("page and relay on one origin", () => {
  const web = join(scratch("page-"), "page");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<!doctype html><div id=\"root\"></div>");
  writeFileSync(join(web, "app.js"), "export const x = 1;\n" + "// padding\n".repeat(200));
  writeFileSync(join(web, "config.js"), 'window.LOXOMI_REMOTE = Object.freeze({"relayUrl":"https://lm.example.test","clientId":"x","domain":""});\n');
  writeFileSync(join(web, ".hidden"), "no");
  writeFileSync(join(web, "..", "outside.txt"), "no");
  const PAGE = "https://lm.example.test";
  const relayOf = (extra: object, domain = "") => new Relay({ log: () => {}, verify: googleVerifier({ clientId: CLIENT_ID, domain, fetchJwks: iss.jwks }),
    config: { domain, clientId: CLIENT_ID, allowedOrigin: PAGE, host: "127.0.0.1", port: 0, ...extra,
      connectors: [{ id: "local", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W1, name: "Alpha" }, { id: W2, name: "Beta" }] },
        { id: "away", secretSha256: "d".repeat(64), workspaces: [{ id: W3, name: "Away" }] }] } }).start();
  const relay = relayOf({ webDir: web }), bare = relayOf({});
  let teammates = [MATE];
  const connectors: Connector[] = [];
  const connect = async (r: Relay) => {
    const c = new Connector({ relayUrl: r.url.replace("http:", "ws:") + "/v1/connect", connectorId: "local", secret: SECRET, workspaces: [W1, W2],
      baseFor: async () => "http://127.0.0.1:1", allowInsecureRelay: true, reconnect: false, log: () => {}, ownerDir: scratch("relay-owner-"),
      owner: async () => Response.json({}),
      verify: invitedOnly({ verify: googleVerifier({ clientId: CLIENT_ID, domain: "", fetchJwks: iss.jwks }), ownerEmail: OWNER,
        teammates: async (w, email) => w === W1 && teammates.includes(email), ownerDir: scratch("relay-owner-") }) });
    connectors.push(c);
    await c.start();
  };
  afterAll(() => { for (const c of connectors) c.stop(); relay.stop(); bare.stop(); });

  test("serves exactly the built files with their headers, and revalidates; a relay without REMOTE_WEB_DIR serves none", async () => {
    const root = await fetch(relay.url + "/");
    expect([root.status, root.headers.get("content-type"), root.headers.get("x-frame-options"), root.headers.get("content-security-policy"), root.headers.get("cross-origin-opener-policy")])
      .toEqual([200, "text/html; charset=utf-8", "DENY", "frame-ancestors 'none'", "same-origin-allow-popups"]);
    expect(await root.text()).toContain('id="root"');
    const js = await fetch(relay.url + "/app.js");
    expect(await js.text()).toBe(readFileSync(join(web, "app.js"), "utf8"));
    expect(js.headers.get("content-encoding") ?? "gzip").toBe("gzip");
    expect((await fetch(relay.url + "/app.js", { headers: { "if-none-match": js.headers.get("etag")! } })).status).toBe(304);
    for (const path of ["/.hidden", "/outside.txt", "/../outside.txt", "/%2e%2e/outside.txt", "/app.js/", "/nope"]) expect([path, (await fetch(relay.url + path)).status]).toEqual([path, 404]);
    expect((await fetch(relay.url + "/", { method: "POST" })).status).toBe(404);
    for (const path of ["/", "/app.js", "/config.js"]) expect((await fetch(bare.url + path)).status).toBe(404);
    expect(() => relayOf({ webDir: scratch("empty-") })).toThrow("build the page first");
  });

  test("a same-origin GET without Origin is the page's own and passes; cross-site and foreign ones don't; a relay without a page still needs Origin", async () => {
    const at = async (r: Relay, headers: Record<string, string>, method = "GET") => (await fetch(r.url + (method === "GET" ? "/v1/session" : "/v1/factory"), { method, headers })).status;
    expect(await at(relay, { "sec-fetch-site": "same-origin" })).toBe(401);
    expect(await at(relay, { origin: PAGE })).toBe(401);
    expect(await at(relay, { "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await at(relay, { "sec-fetch-site": "same-site" })).toBe(403);
    expect(await at(relay, { origin: "https://foreign.example", "sec-fetch-site": "same-origin" })).toBe(403);
    expect(await at(relay, { "sec-fetch-site": "same-origin" }, "POST")).toBe(403);
    expect(await at(bare, { "sec-fetch-site": "same-origin" })).toBe(403);
    expect(await at(bare, {})).toBe(403);
  });

  test("session: with the connector away nobody is vouched for and no workspace is named; then each account sees only the workspaces that admit it", async () => {
    const session = async (email: string) => {
      const r = await fetch(relay.url + "/v1/session", { headers: { origin: PAGE, authorization: "Bearer " + await personal(email) } });
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    const away = await session(OWNER);
    expect(away).toEqual({ status: 503, body: { error: "Factory is offline." } });
    await connect(relay);
    expect(await session(OWNER)).toEqual({ status: 200, body: { email: OWNER, workspaces: [{ id: W1, name: "Alpha", online: true }, { id: W2, name: "Beta", online: true }] } });
    expect(await session(MATE)).toEqual({ status: 200, body: { email: MATE, workspaces: [{ id: W1, name: "Alpha", online: true }] } });
    expect(await session(STRANGER)).toEqual({ status: 403, body: { error: NOT_INVITED, code: "not_invited" } });
    const op = await fetch(relay.url + "/v1/factory", { method: "POST", headers: { origin: PAGE, "content-type": "application/json", authorization: "Bearer " + await personal(STRANGER) },
      body: JSON.stringify({ op: "owner-request", project: W1 }) });
    expect([op.status, ((await op.json()) as { code?: string }).code]).toEqual([403, "not_invited"]);
    teammates = [];
    expect((await session(MATE)).status).toBe(403);
    teammates = [MATE];
  });

  test("probes: all pass against a healthy deployment, and each names what it got from a wrong one", async () => {
    const via = (base: string) => ((url: string, init?: RequestInit) => fetch(url.replace(PAGE, base), init)) as unknown as typeof fetch;
    const good = await probeRemote({ page: PAGE, transport: via(relay.url) });
    expect(good.map(p => [p.name, p.ok, p.got])).toEqual([["healthz", true, "200"], ["page", true, "200"], ["page_config", true, PAGE], ["unauth_session", true, "401"],
      ["foreign_origin", true, "403"], ["cors_origin", true, PAGE], ["unauth_factory", true, "401"], ["bad_connector", true, "401"]]);
    const noPage = await probeRemote({ page: PAGE, transport: via(bare.url) });
    expect(noPage.filter(p => !p.ok).map(p => [p.name, p.got])).toEqual([["page", "404"], ["page_config", "404"]]);
    const down = await probeRemote({ page: PAGE, transport: via("http://127.0.0.1:1") });
    expect(down.every(p => !p.ok && !/^\d+$/.test(p.got))).toBe(true);
  });
});
