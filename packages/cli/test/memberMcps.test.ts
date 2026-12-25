// A teammate's own MCP servers (memberMcps.ts, docs/factory-team.md): who sees them, what is stored, what this host
// will call for them, and what a turn gets. The servers are fakes on this machine, so `allowed` is replaced where noted.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityBroker, type Principal, type ToolCtx } from "@secondaxis/core";
import { publicAddress, publicHttps, type MemberMcpOpts } from "../src/memberMcps";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";

const cleanup: (() => unknown)[] = [];
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c(); });
const owner: Principal = { kind: "user", id: "alice" }, bob = { kind: "user", id: "bob" } as const, carol = { kind: "user", id: "carol" } as const;

function mcpServer(respond?: (req: Request) => Response | undefined | Promise<Response | undefined>) {
  const auth: (string | null)[] = [];
  // On 127.0.0.1 by name: without it, macOS can give out a port that another program has on 127.0.0.1, and that one answers.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    auth.push(req.headers.get("authorization") ?? req.headers.get("x-api-key"));
    const special = await respond?.(req.clone());
    if (special) return special;
    if (req.method !== "POST") return new Response("", { status: 405 });
    const m = await req.json() as { id?: number; method: string };
    if (m.id === undefined) return new Response("", { status: 202 });
    const result = m.method === "initialize" ? { serverInfo: { name: "linear" } }
      : m.method === "tools/list" ? { tools: [{ name: "search" }, { name: "whoami" }] }
      : { content: [{ type: "text", text: "you sent " + (req.headers.get("authorization") ?? req.headers.get("x-api-key")) + " to " + req.url }] };
    return Response.json({ jsonrpc: "2.0", id: m.id, result });
  } });
  cleanup.push(() => server.stop(true));
  return { url: "http://127.0.0.1:" + server.port + "/mcp/path-key-81723", auth, stop: () => server.stop(true) };
}
const TOKEN = "lin_test_token_0123456789";

function rig(mcp: Pick<MemberMcpOpts, "allowed" | "openMs"> = { allowed: async () => {} }, secretStore?: Partial<Record<"get" | "set" | "delete", () => Promise<never>>>) {
  const dir = mkdtempSync(join(tmpdir(), "member-mcp-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const secrets = new Map<string, string>();
  const keys = {
    async get(o: { service: string; name: string }) { return secrets.get(o.service + "|" + o.name) ?? null; },
    async set(o: { service: string; name: string; value: string }) { secrets.set(o.service + "|" + o.name, o.value); },
    async delete(o: { service: string; name: string }) { return secrets.delete(o.service + "|" + o.name); },
    ...secretStore,
  } as unknown as typeof Bun.secrets;
  let now = 1_800_000_000_000;
  const store = new TeamStore(join(dir, "team"), "atlas", owner, { keys, mcp, now: () => now });
  cleanup.push(() => store.close());
  store.setMember(owner, "atlas", "bob", "user");
  store.setMember(owner, "atlas", "carol", "admin");
  const api = teamSettingsApi(store);
  const call = async (who: Principal, method: string, path = "", body?: unknown) => {
    const r = await api(new Request("http://127.0.0.1/", { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), who, "/factories/atlas/mcp" + path);
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  const broker = new CapabilityBroker();
  const turn = (who: { kind: "user"; id: string }, signal = new AbortController().signal) => store.mcps.tools(who, signal, broker);
  return { dir, store, secrets, call, broker, turn, wait: (ms: number) => { now += ms; } };
}
const ctx = { signal: undefined } as unknown as ToolCtx;

test("a teammate adds a server under their name; nobody else can see, use or remove it, whatever their role", async () => {
  const s = mcpServer(), h = rig();
  const added = await h.call(bob, "POST", "", { name: "linear", url: s.url, token: TOKEN });
  expect([added.status, added.json.server.name, added.json.server.tools, added.json.server.hasToken]).toEqual([201, "linear", 2, true]);
  expect((await h.call(bob, "GET")).json.servers).toHaveLength(1);
  expect((await h.call(carol, "GET")).json.servers).toEqual([]);
  expect((await h.call(carol, "DELETE", "/" + added.json.server.id)).status).toBe(404);
  for (const [method, path, body] of [["GET", ""], ["POST", "", { name: "x", url: s.url }], ["DELETE", "/" + added.json.server.id]] as const)
    expect((await h.call(owner, method, path, body)).status).toBe(403);
  expect((await h.call({ kind: "user", id: "mallory" }, "GET")).status).toBe(404);
  expect(JSON.stringify(h.store.team(owner, "atlas", true))).not.toContain("linear");
});

test("no answer, file or tool result holds the token or the address's path", async () => {
  const s = mcpServer(), h = rig();
  const added = await h.call(bob, "POST", "", { name: "linear", url: s.url, token: TOKEN });
  const listed = await h.call(bob, "GET");
  const opened = (await h.turn(bob))!;
  const said = await opened.tools.find(t => t.spec.name === "mcp__linear__whoami")!.run({}, ctx);
  opened.close();
  expect(s.auth.filter(Boolean).every(a => a === "Bearer " + TOKEN)).toBe(true);
  expect(said).toBe("you sent [hidden] to [hidden]");
  h.store.close();
  const files = readdirSync(h.dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => readFileSync(join(f.parentPath, f.name), "latin1"));
  for (const text of [added.text, listed.text, said, ...files, [...h.secrets].join()]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("path-key-81723");
  }
});

test("the servers open on their holder's turn only, with an approval that belongs to them", async () => {
  const s = mcpServer(), h = rig();
  await h.call(bob, "POST", "", { name: "linear", url: s.url, token: TOKEN, header: "X-Api-Key" });
  expect(s.auth.at(-1)).toBe(TOKEN);
  const opened = (await h.turn(bob))!;
  expect(opened.tools.map(t => t.spec.name)).toEqual(["mcp__linear__search", "mcp__linear__whoami"]);
  expect(h.broker.ownerOf(opened.tools[0]!.capability({})!)).toEqual(bob);
  expect(await h.turn(carol)).toBeUndefined();
  expect(await h.turn(owner as typeof bob)).toBeUndefined();
  expect(await h.turn({ kind: "user", id: "mallory" })).toBeUndefined();
  opened.close();
});

test("removing a server, or the teammate, ends it at once, also inside a running turn; joining again brings nothing back", async () => {
  const s = mcpServer(), h = rig();
  const one = (await h.call(bob, "POST", "", { name: "one", url: s.url, token: TOKEN })).json.server;
  await h.call(bob, "POST", "", { name: "two", url: s.url });
  const opened = (await h.turn(bob))!, before = s.auth.length;
  expect((await h.call(bob, "DELETE", "/" + one.id)).status).toBe(200);
  expect(await opened.tools.find(t => t.spec.name === "mcp__one__search")!.run({}, ctx)).toBe("error: this MCP server was removed");
  expect(h.secrets.size).toBe(1);
  h.store.removeMember(owner, "atlas", "bob");
  expect(await opened.tools.find(t => t.spec.name === "mcp__two__search")!.run({}, ctx)).toBe("error: this MCP server was removed");
  expect(s.auth.length).toBe(before);
  expect(await h.turn(bob)).toBeUndefined();
  h.store.setMember(owner, "atlas", "bob", "user");
  expect((await h.call(bob, "GET")).json.servers).toEqual([]);
  expect(h.secrets.size).toBe(0);
});

test("a server that is down or slow costs only its own tools, says why to its holder, and is tried again later", async () => {
  let mode: "up" | "hang" | "down" = "up";
  const good = mcpServer(), bad = mcpServer(async () => mode === "up" ? undefined : mode === "down" ? new Response("secret detail", { status: 500 }) : new Promise<Response>(() => {}));
  const h = rig({ allowed: async () => {}, openMs: 300 });
  await h.call(bob, "POST", "", { name: "good", url: good.url });
  await h.call(bob, "POST", "", { name: "bad", url: bad.url });
  const names = async () => { const o = (await h.turn(bob))!; o.close(); return o.tools.map(t => t.spec.name.split("__")[1]); };
  mode = "hang";
  expect(new Set(await names())).toEqual(new Set(["good"]));
  expect((await h.call(bob, "GET")).json.servers.map((x: { problem?: string }) => x.problem)).toEqual([undefined, "The server didn't answer in time."]);
  mode = "up";
  expect(new Set(await names())).toEqual(new Set(["good"]));
  h.wait(60_000);
  expect(new Set(await names())).toEqual(new Set(["good", "bad"]));
  expect((await h.call(bob, "GET")).json.servers.some((x: { problem?: string }) => x.problem)).toBe(false);
});

test("a server is kept only if it can be used: a refused token, a dead address and a locked keychain are told apart", async () => {
  const h = rig(), refuses = mcpServer(() => new Response("bad token " + TOKEN, { status: 401 })), dead = mcpServer();
  dead.stop();
  const refused = await h.call(bob, "POST", "", { name: "a", url: refuses.url, token: TOKEN });
  expect([refused.status, refused.json.error]).toEqual([422, "The server refused the token. Servers that only offer a browser sign-in can't be used yet."]);
  const gone = await h.call(bob, "POST", "", { name: "a", url: dead.url, token: TOKEN });
  expect(gone.status).toBe(422);
  expect(refused.text + gone.text).not.toContain(TOKEN);
  expect((await h.call(bob, "GET")).json.servers).toEqual([]);
  const locked = rig(undefined, { set: async () => { throw new Error("locked"); } });
  const r = await locked.call(bob, "POST", "", { name: "a", url: mcpServer().url });
  expect([r.status, r.json.code]).toEqual([503, "locked"]);
  expect((await locked.call(bob, "GET")).json.servers).toEqual([]);
});

test("names, headers, repeats and the limit", async () => {
  const s = mcpServer(), h = rig(), add = (body: object) => h.call(bob, "POST", "", { name: "a", url: s.url, ...body });
  for (const body of [{ name: "" }, { name: "Has Space" }, { name: "a__b" }, { name: 4 }, { url: "not an address" }, { url: "https://user:pw@example.com/" },
    { token: "line\nbreak" }, { token: "x", header: "Host" }, { token: "x", header: "Mcp-Session-Id" }, { token: "x", header: "a: b" }])
    expect([JSON.stringify(body), (await add(body)).status]).toEqual([JSON.stringify(body), 400]);
  for (let i = 0; i < 10; i++) expect((await add({ name: "s" + i })).status).toBe(201);
  expect((await add({ name: "s1" })).json.code).toBe("conflict");
  expect((await add({ name: "s10" })).json.code).toBe("limit");
});

test("this host calls only https servers on public addresses for a teammate, and follows no redirect", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "not-an-ip"]) expect([ip, publicAddress(ip)]).toEqual([ip, false]);
  for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111"]) expect([ip, publicAddress(ip)]).toEqual([ip, true]);
  const refused = (url: string) => publicHttps(new URL(url)).then(() => "allowed", (e: { code?: string }) => e.code);
  expect(await Promise.all(["http://1.1.1.1/mcp", "https://127.0.0.1:8443/mcp", "https://[::1]/", "https://169.254.169.254/latest", "https://2130706433/", "https://localhost/mcp"].map(refused)))
    .toEqual(["invalid", "not_public", "not_public", "not_public", "not_public", "not_public"]);
  // The real rule, on the real path: nothing is asked and nothing is kept.
  const s = mcpServer(), h = rig({});
  expect((await h.call(bob, "POST", "", { name: "a", url: s.url })).status).toBe(400);
  expect((await h.call(bob, "POST", "", { name: "a", url: s.url.replace("http:", "https:") })).json.code).toBe("not_public");
  expect(s.auth).toEqual([]);
  const inner = mcpServer(), moved = mcpServer(() => Response.redirect(inner.url, 307)), open = rig();
  expect((await open.call(bob, "POST", "", { name: "a", url: moved.url, token: TOKEN })).status).toBe(422);
  expect(inner.auth).toEqual([]);
});

test("nothing a teammate types is read from this host's environment", async () => {
  process.env.LM_TEST_HOST_SECRET = "host-secret";
  const s = mcpServer(), h = rig();
  try {
    await h.call(bob, "POST", "", { name: "a", url: s.url + "/${LM_TEST_HOST_SECRET}", token: "${LM_TEST_HOST_SECRET}" });
    expect(s.auth[0]).toBe("Bearer ${LM_TEST_HOST_SECRET}");
  } finally { delete process.env.LM_TEST_HOST_SECRET; }
});
