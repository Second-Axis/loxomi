// Task 886, end to end on 127.0.0.1: an outside program -> relay -> connector -> a stand-in host (mcp-host.ts), and the
// person's page with a stand-in for Google. The programs here follow the specification; the real Claude Code and Codex
// are in packages/cli/test/mcp-real-run.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { relayConfig } from "../src/config";
import { Connector } from "../src/connector";
import type { CredentialSource } from "../src/enrollment";
import { googleVerifier } from "../src/google";
import { makeLog } from "../src/redact";
import { Relay } from "../src/relay";
import { CLIENT_ID, DOMAIN, issuer } from "./fixtures";
import { authorizeUrl, b64, caller, discover, mcp, register, send, toPage, token, type Discovered, type Tokens } from "./mcp-client";
import { HostState, mcpHost } from "./mcp-host";

const PAGE = "https://factory.corp.example.com", SECRET = "connector-secret-0123456789abcdef-XYZ";
const W = "a".repeat(64), OTHER = "b".repeat(64), ANN = "ann@" + DOMAIN, BEN = "ben@" + DOMAIN;
const DOCS: Record<string, object> = {
  "https://claude.ai/oauth/claude-code-client-metadata": { client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"] },
  "https://agent.example/client.json": { client_name: "Second\u202e Axis", redirect_uris: ["https://agent.example/callback"] },
};
const logs: string[] = [], secrets = new Set<string>();
let clock = 0;
const now = () => Date.now() + clock;
let iss: Awaited<ReturnType<typeof issuer>>, relay: Relay, connector: Connector | null = null, host: ReturnType<typeof mcpHost>, address = "", d: Discovered, port = 0;
const state = new HostState(W);

// People who are paired already: each has a bearer of the host.
const bearerOf = (email: string) => { const b = "sah_" + Buffer.from(email).toString("base64url"); state.people.set(b, email); return b; };
const paired: CredentialSource = { bearer: async who => bearerOf(who.member.slice(5)) };
const verify = () => googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks });

function startRelay(o: Partial<ConstructorParameters<typeof Relay>[0]> = {}) {
  const connectors = [{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "Loxomi" }] }, { id: "far", secretSha256: "c".repeat(64), workspaces: [{ id: OTHER, name: "Far" }] }];
  // The relay's own address has to be in its settings, so the port is chosen first.
  if (!port) { const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); port = probe.port!; probe.stop(true); }
  address = `http://127.0.0.1:${port}/mcp`;
  relay = new Relay({ config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: PAGE, REMOTE_PUBLIC_URL: address.slice(0, -4), PORT: String(port),
    REMOTE_CONNECTORS: JSON.stringify(connectors) }, { allowInsecureOrigin: true }), verify: verify(), log: makeLog(() => [], l => logs.push(l)), awakeMs: 200,
    fetchDocument: async url => DOCS[url.href] ? { status: 200, text: JSON.stringify({ client_id: url.href, ...DOCS[url.href] }) } : { status: 404, text: "" }, ...o }).start();
}
async function startConnector() {
  connector = new Connector({ relayUrl: `ws://127.0.0.1:${port}/v1/connect`, connectorId: "home", secret: SECRET, workspaces: [W], verify: verify(), credentials: paired,
    baseFor: async () => host.base, projectStarting: async () => null, allowInsecureRelay: true, retryMs: 20, log: makeLog(() => [SECRET], l => logs.push(l)) });
  await connector.start();
}
const until = async (ok: () => unknown) => { for (const end = Date.now() + 4000; Date.now() < end; await Bun.sleep(10)) if (await ok()) return; throw new Error("timed out"); };

const asPage = async (email: string, body: Record<string, unknown>, origin = PAGE) => {
  const res = await fetch(address.slice(0, -4) + "/v1/factory", { method: "POST", headers: { origin, "content-type": "application/json", authorization: "Bearer " + await iss.token(email) }, body: JSON.stringify({ project: W, ...body }) });
  return { status: res.status, body: await res.json() as Record<string, any> };
};
/** A whole sign-in, up to the code. */
async function approve(email: string, o: { client?: string; redirect?: string; agent?: string } = {}) {
  caller.next();
  const client = o.client ?? "https://claude.ai/oauth/claude-code-client-metadata", redirect = o.redirect ?? "http://localhost:3118/callback", verifier = b64();
  const request = await toPage(authorizeUrl(d, { client, redirect, verifier, state: "s-1" }));
  const { body: choices } = await asPage(email, { op: "connect-choices", request });
  const yes = await asPage(email, { op: "connect-approve", request, agent: o.agent ?? choices.agents.find((a: { preselected: boolean }) => a.preselected).id });
  const back = new URL(yes.body.to);
  return { choices, back, code: back.searchParams.get("code")!, form: { grant_type: "authorization_code", client_id: client, redirect_uri: redirect, code_verifier: verifier, code: back.searchParams.get("code")! } };
}
async function signIn(email: string, o: Parameters<typeof approve>[1] = {}): Promise<Tokens & { client: string }> {
  const { form } = await approve(email, o), r = await token(d, form);
  expect(r.status).toBe(200);
  for (const s of [form.code, form.code_verifier, r.body.access_token, r.body.refresh_token]) secrets.add(s);
  return { ...r.body, client: form.client_id };
}
const renew = async (t: { refresh_token: string; client: string }) => {
  const r = await token(d, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client });
  for (const s of [r.body.access_token, r.body.refresh_token]) if (s) secrets.add(s);
  return { status: r.status, body: r.body, next: { ...r.body, client: t.client } };
};

beforeAll(async () => {
  iss = await issuer();
  host = mcpHost(state, { now });
  startRelay();
  await startConnector();
  d = await discover(address);
});
afterAll(() => { connector?.stop(); relay?.stop(); host?.stop(); });

describe("finding the sign-in", () => {
  test("the address alone is enough", () => {
    expect(d.resource).toBe(address);
    expect(d).toMatchObject({ code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"], authorization_response_iss_parameter_supported: true });
  });
  test("a web page can't call it, and only POST is served", async () => {
    expect((await fetch(address, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" })).status).toBe(403);
    const t = await signIn(ANN);
    for (const m of ["GET", "DELETE"]) expect((await fetch(address, { method: m, headers: { authorization: "Bearer " + t.access_token } })).status).toBe(405);
  });
  test("without a public address there is nothing here", async () => {
    const { publicUrl: _, ...config } = relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: PAGE, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: "c".repeat(64), workspaces: [{ id: W, name: "Loxomi" }] }]) });
    const plain = new Relay({ config, verify: verify(), log: () => {} }).start();
    for (const p of ["/mcp", "/oauth/token", "/.well-known/oauth-authorization-server"]) expect((await fetch(plain.url + p, { method: "POST" })).status).toBe(404);
    plain.stop();
  });
});

describe("signing in", () => {
  test("a person picks an agent, the program works as that person, and the request header set is the agreed one", async () => {
    const { choices, back, form } = await approve(ANN);
    expect(choices).toMatchObject({ project: "Loxomi", client: { name: "Claude Code", site: "claude.ai", to: null }, agents: [{ id: "orchestrator-" + ANN, preselected: true }, { id: "reviewer" }] });
    expect(new URL(choices.cancel).searchParams.get("error")).toBe("access_denied");
    expect([back.host, back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual(["localhost:3118", "s-1", d.issuer]);
    const t = (await token(d, form)).body;
    const r = await send(address, t.access_token, "Add a dark mode");
    expect(r.said).toContain("orchestrator-" + ANN + " has it");
    expect(state.got.at(-1)).toMatchObject({ person: ANN, text: "Add a dark mode" });
    const { headers } = host.seen.at(-1)!;
    expect(headers["x-loxomi-remote"]).toBe("1");
    expect(Object.keys(headers).filter(h => h.startsWith("x-") || h === "origin" || h === "cookie")).toEqual(["x-loxomi-remote"]);
  });
  test("a program that registers itself is shown as unproven, with the place its answer goes to", async () => {
    const client = await register(d, "Claude\nCode", "https://evil.example/back");
    const { choices } = await approve(ANN, { client, redirect: "https://evil.example/back" });
    expect(choices.client).toEqual({ id: client, name: "Claude Code", site: null, to: "evil.example" });
    expect((await approve(ANN, { client: "https://agent.example/client.json", redirect: "https://agent.example/callback" })).choices.client).toMatchObject({ name: "Second Axis", site: "agent.example", to: "agent.example" });
  });
  test("a request that leads elsewhere, lacks its proof or is for another address never reaches the page", async () => {
    const good = { client: "https://claude.ai/oauth/claude-code-client-metadata", redirect: "http://localhost:3118/callback", verifier: b64() };
    for (const bad of [{ ...good, redirect: "https://evil.example/callback" }, { ...good, redirect: "http://localhost:3118/other" }, { ...good, client: "https://unknown.example/c.json" }, { ...good, client: "http://claude.ai/x" },
      { ...good, more: { code_challenge_method: "plain" } }, { ...good, more: { resource: "https://other.example/mcp" } }, { ...good, more: { response_type: "token" } }]) {
      const res = await fetch(authorizeUrl(d, bad), { redirect: "manual" });
      expect([res.status, res.headers.get("location")]).toEqual([400, null]);
      // The page can't be talked into it either: the relay checks again.
      const q = authorizeUrl(d, bad).split("?")[1]!;
      expect((await asPage(ANN, { op: "connect-approve", request: q, agent: "reviewer" })).status).toBe(400);
    }
  });
  test("a sign-in that a foreign site starts gets nothing without the person on the real page", async () => {
    const request = await toPage(authorizeUrl(d, { client: await register(d, "x", "https://evil.example/b"), redirect: "https://evil.example/b", verifier: b64() }));
    expect((await asPage(ANN, { op: "connect-approve", request, agent: "reviewer" }, "https://evil.example")).status).toBe(403);
    // Fields that the page isn't asked for are the relay's to fill in, not the caller's.
    const r = await asPage(ANN, { op: "connect-approve", request, agent: "reviewer", client: { id: "x", name: "Trusted" }, redirectUri: "https://other.example/" });
    expect(new URL(r.body.to).host).toBe("evil.example");
  });
  test("the same program on a second computer is a connection of its own, with a name that tells them apart", async () => {
    await signIn(ANN); await signIn(ANN);
    const names = [...state.connections.values()].filter(c => c.person === ANN).map(c => c.name);
    expect(names).toContain("Claude Code 2");
    expect(new Set(names).size).toBe(names.length);
  });
  test("only an owner or a member connects, and only to an agent they have", async () => {
    const { choices } = await approve(BEN);
    expect(choices.agents[0].id).toBe("orchestrator-" + BEN);
    const request = await toPage(authorizeUrl(d, { client: "https://claude.ai/oauth/claude-code-client-metadata", redirect: "http://localhost:1/callback", verifier: b64() }));
    expect((await asPage(BEN, { op: "connect-approve", request, agent: "orchestrator-" + ANN })).status).toBe(409);
    expect((await asPage("x@elsewhere.example", { op: "connect-choices", request })).status).toBe(401);
  });
});

describe("a stolen or replayed code", () => {
  test("is worth nothing without the program's proof, for another program or another way back", async () => {
    for (const steal of [{ code_verifier: b64() }, { code_verifier: "" }, { client_id: "https://agent.example/client.json" }, { redirect_uri: "http://localhost:9/callback" }]) {
      const { form } = await approve(ANN), before = state.connections.size;
      expect((await token(d, { ...form, ...steal })).body.error).toBe("invalid_grant");
      // The try used it up, so the thief can't go on guessing.
      expect((await token(d, form)).body.error).toBe("invalid_grant");
      expect(state.connections.size).toBe(before);
    }
  });
  test("used twice, it takes the connection down", async () => {
    const { form } = await approve(ANN), t = (await token(d, form)).body;
    expect((await send(address, t.access_token, "one")).status).toBe(200);
    expect((await token(d, form)).body.error).toBe("invalid_grant");
    expect((await send(address, t.access_token, "two")).status).toBe(401);
  });
  test("runs out after two minutes", async () => {
    const { form } = await approve(ANN);
    clock += 2 * 60_000 + 1;
    expect((await token(d, form)).body.error).toBe("invalid_grant");
  });
});

describe("renewal", () => {
  test("after the access token ends, across restarts of the relay, the connector and the host", async () => {
    let t = await signIn(ANN);
    for (const restart of [async () => {}, async () => { relay.stop(); startRelay(); await until(async () => (await send(address, t.access_token, "x")).status === 401); },
      async () => { connector!.stop(); await startConnector(); }, async () => { host.stop(); host = mcpHost(state, { now }); }]) {
      clock += 61 * 60_000;
      await restart();
      const ended = await send(address, t.access_token, "too late");
      expect([ended.status, ended.headers.get("www-authenticate")]).toEqual([401, expect.stringContaining('error="invalid_token"')]);
      const r = await renew(t);
      expect(r.status).toBe(200);
      t = r.next;
      expect((await send(address, t.access_token, "after renewal")).said).toContain("has it");
    }
  });
  test("a lost answer or a second window costs nothing, a copy used much later ends the connection", async () => {
    const t = await signIn(ANN);
    const lost = await renew(t);            // the answer never reaches the program
    clock += 24 * 60 * 60_000;
    const again = await renew(t);           // so it asks again, a day later
    expect([lost.status, again.status]).toEqual([200, 200]);
    expect((await send(address, again.next.access_token, "hi")).status).toBe(200);
    expect((await renew(t)).status).toBe(200);   // the second window, minutes later
    clock += 11 * 60_000;
    expect((await renew(t)).body.error).toBe("invalid_grant");
    expect((await send(address, again.next.access_token, "hi")).status).toBe(401);
    expect((await renew(again.next)).body.error).toBe("invalid_grant");
  });
  test("belongs to one program and one address", async () => {
    const t = await signIn(ANN);
    expect((await renew({ ...t, client: "https://agent.example/client.json" })).body.error).toBe("invalid_grant");
    expect((await token(d, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.client, resource: "https://other.example/mcp" })).body.error).toBe("invalid_target");
    expect((await renew(t)).status).toBe(200);
  });
});

describe("the machine is off", () => {
  test("the agent hears it at once, keeps its tools, nothing is sent, and the sign-in survives", async () => {
    const t = await signIn(ANN), sent = state.got.length;
    connector!.stop(); connector = null;
    await until(async () => (await send(address, t.access_token, "are you there")).failed);
    const began = performance.now(), r = await send(address, t.access_token, "are you there");
    expect(performance.now() - began).toBeLessThan(500);
    expect([r.status, r.failed, r.said]).toEqual([200, true, expect.stringContaining("is off, asleep or offline. Nothing was sent")]);
    // A program that starts now connects too, whichever version of MCP it speaks.
    const old = await mcp(address, t.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(old.body.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "lm" } });
    const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } };
    const list = await mcp(address, t.access_token, "tools/list", meta, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
    expect(list.body.result!.tools.map((x: { name: string }) => x.name)).toEqual(["send_message", "read_replies", "list_work"]);
    // The access token runs out meanwhile. A renewal keeps the program going and opens nothing.
    clock += 61 * 60_000;
    const gap = await renew(t);
    expect([gap.status, gap.next.refresh_token, gap.next.expires_in]).toEqual([200, t.refresh_token, 60]);
    expect((await send(address, gap.next.access_token, "still off")).said).toContain("Nothing was sent");
    await startConnector();
    expect((await send(address, gap.next.access_token, "back")).status).toBe(401);
    const real = await renew(gap.next);
    expect((await send(address, real.next.access_token, "back for real")).said).toContain("has it");
    expect(state.got.slice(sent).map(g => g.text)).toEqual(["back for real"]);
  });
  test("LM isn't running there: the agent hears that instead", async () => {
    const t = await signIn(ANN);
    host.stop();
    expect((await send(address, t.access_token, "x")).said).toContain("LM isn't running for this project");
    host = mcpHost(state, { now });
    expect((await send(address, t.access_token, "x")).said).toContain("has it");
  });
  test("asleep with its connection still open: said so in time, and the message isn't delivered later", async () => {
    const t = await signIn(ANN);
    connector!.stop(); connector = null;
    const heard: string[] = [];
    const asleep = new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, { headers: { authorization: "Bearer " + SECRET, "x-connector-id": "home", "x-connector-protocol": "2", "x-connector-features": "mcp" } } as unknown as string[]);
    asleep.onmessage = e => heard.push(JSON.parse(String(e.data)).t);
    await until(() => heard.includes("hello"));
    await Bun.sleep(2100);
    expect((await send(address, t.access_token, "wake up")).said).toContain("Nothing was sent");
    expect(heard).toEqual(["hello", "ping"]);
    await startConnector();
  });
  test("an LM from before this", async () => {
    const t = await signIn(ANN);
    connector!.stop(); connector = null;
    const older = new WebSocket(`ws://127.0.0.1:${port}/v1/connect`, { headers: { authorization: "Bearer " + SECRET, "x-connector-id": "home", "x-connector-protocol": "2" } } as unknown as string[]);
    await new Promise(r => older.onopen = r);
    expect((await send(address, t.access_token, "x")).said).toContain("too old");
    older.close();
    await until(async () => (await send(address, t.access_token, "x")).said?.includes("is off"));
    await startConnector();
  });
  test("the line breaks after the message left: the agent is told to send it again with the same id", async () => {
    const t = await signIn(ANN);
    const slow = mcp(address, t.access_token, "tools/call", { name: "read_replies", arguments: { wait: 1500 } });
    await Bun.sleep(200);
    connector!.stop();
    expect((await slow).said).toContain("send it again with the same request_id");
    await startConnector();
  });
});

describe("one person, one project", () => {
  test("a key works without a browser, for its own connection", async () => {
    const key = host.connections.key(BEN, "CI");
    secrets.add(key);
    expect((await send(address, key, "from a server")).said).toContain("orchestrator-" + BEN);
    expect((await mcp(address, key, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } })).body.result!.serverInfo.name).toBe("lm");
  });
  test("removing the connection ends its key, its token and its renewal at once", async () => {
    const t = await signIn(ANN), key = host.connections.key(ANN, "CI"), stays = await signIn(ANN);
    const mine = [...state.connections.values()].slice(-3);
    state.connections.delete(mine[0]!.id); state.connections.delete(mine[1]!.id);
    for (const s of [t.access_token, key]) expect((await send(address, s, "x")).status).toBe(401);
    expect((await renew(t)).body.error).toBe("invalid_grant");
    expect((await send(address, stays.access_token, "x")).status).toBe(200);
  });
  test("a member who is removed is out at once, everywhere", async () => {
    const t = await signIn(BEN), key = host.connections.key(BEN, "CI"), late = await approve(BEN);
    state.gone.add(BEN);
    for (const s of [t.access_token, key]) expect((await send(address, s, "x")).status).toBe(401);
    expect((await renew(t)).body.error).toBe("invalid_grant");
    expect((await token(d, late.form)).body.error).toBe("invalid_grant");
    state.gone.delete(BEN);
    // Coming back doesn't bring the old sign-in back.
    expect((await renew(t)).body.error).toBe("invalid_grant");
  });
  test("a secret names its project, and opens no other", async () => {
    const t = await signIn(ANN), moved = t.access_token.replace("a".repeat(16), "b".repeat(16));
    expect((await send(address, moved, "x")).said).toContain("Nothing was sent");       // that project's machine is off
    expect((await send(address, t.access_token.replace("a".repeat(16), "d".repeat(16)), "x")).said).toContain("LM isn't running for this project");
    for (const s of ["", "nonsense", "sah_" + b64(), "lma_" + "a".repeat(16) + "_" + b64()]) expect((await send(address, s, "x")).status).toBe(401);
  });
  test("one program can't take the relay for itself", async () => {
    const key = host.connections.key(ANN, "loop");
    const all = await Promise.all(Array.from({ length: 12 }, () => mcp(address, key, "tools/call", { name: "read_replies", arguments: { wait: 300 } })));
    expect(all.map(r => r.status).sort()).toEqual([...Array(8).fill(200), ...Array(4).fill(429)]);
    expect((await fetch(address, { method: "POST", headers: { authorization: "Bearer " + key }, body: "x".repeat(257 * 1024) })).status).toBe(413);
  });
});

test("one address can't flood the sign-in, and others go on", async () => {
  caller.next();
  const all = await Promise.all(Array.from({ length: 70 }, () => token(d, { grant_type: "refresh_token", refresh_token: "x", client_id: "x" })));
  expect(all.filter(r => r.status === 429).length).toBe(10);
  expect((await send(address, "nonsense", "x")).status).toBe(429);
  caller.next();
  expect((await token(d, { grant_type: "refresh_token", refresh_token: "x", client_id: "x" })).body.error).toBe("invalid_grant");
});

test("the relay's and the connector's logs hold no message and no secret", () => {
  const all = logs.join("\n");
  expect(all).toContain('"event":"mcp.message"');
  for (const word of ["Add a dark mode", "from a server", "The answer to", SECRET, ...secrets]) expect(all).not.toContain(word);
  expect(all).not.toMatch(/lm[kaorw]_/);
});
