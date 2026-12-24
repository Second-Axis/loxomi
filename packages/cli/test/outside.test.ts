import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { agentsProcess } from "../src/outside/caller";
import { clean, Outside, type OutsideHost } from "../src/outside/outside";
import { viaOf, type Outgoing, type Progress } from "../src/outside/requests";

const OWNER = "sam", MATE = "kim";
const none: Progress = { running: false, work: [] };
let dir: string, now: number, delivered: Outgoing[], busy: Set<string>, progress: Map<string, Progress>, people: Set<string>, outside: Outside, host: OutsideHost;
const open = () => new Outside(join(dir, "outside.db"), host, { now: () => now, agentCalls: async () => false });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "outside-")); now = 1_800_000_000_000;
  delivered = []; busy = new Set(); progress = new Map(); people = new Set([OWNER, MATE]);
  host = {
    workspace: "0123456789abcdef".repeat(4), project: "shop",
    isPerson: (p) => people.has(p),
    personName: (p) => p === OWNER ? "Sam" : "Kim",
    agentsFor: (p) => [{ id: p === OWNER ? "orchestrator" : "orchestrator-kim", name: "Orchestrator", preselected: true }, { id: "design", name: "Design", preselected: false }],
    deliver: (m) => { delivered.push(m); busy.add(m.key); return "sent"; },
    pending: (_, key) => busy.has(key),
    progress: (via) => progress.get(via) ?? none,
    work: () => [{ name: "Sam", open: [{ title: "Mail sam@example.com about /Users/sam/x" }], done: [] }],
  };
  outside = open();
});
afterEach(() => { outside.close(); rmSync(dir, { recursive: true, force: true }); });

const connect = (person = OWNER, name = "Second Axis") => outside.connections.create({ person, name, via: "key" });
const say = (c: Parameters<Outside["call"]>[0], input: Record<string, unknown>) => outside.call(c)("send_message", input) as Promise<{ request: string; state: string; repeated: boolean; note: string }>;
const read = (c: Parameters<Outside["call"]>[0], input: Record<string, unknown> = {}) =>
  outside.call(c)("read_replies", input) as Promise<{ requests: { id: string; state: string; question?: string; waiting_for?: unknown; work?: unknown[]; note?: string }[]; messages: { number: number; kind: string; text: string }[]; next: number }>;
/** The agent has finished its turn. */
const finish = (m: Outgoing, reply?: string) => { busy.delete(m.key); if (reply) outside.requests.replied(m.via, reply); outside.requests.pump(); };

test("a connection keeps only the hash of its key, belongs to one person and ends at once", () => {
  const { connection, key } = connect();
  expect(key).toMatch(/^lmk_0123456789abcdef_[A-Za-z0-9_-]{43}$/);
  expect(connection).toMatchObject({ name: "Second Axis", person: OWNER, agent: "orchestrator", via: "key", lastUsedAt: null });
  for (const file of ["outside.db", "outside.db-wal"]) expect(readFileSync(join(dir, file), "latin1")).not.toContain(key!.slice(22));
  expect(outside.connections.bySecret(key!)?.id).toBe(connection.id);
  expect(outside.connections.list(MATE)).toEqual([]);
  expect(() => outside.connections.change(connection.id, MATE, { agent: "design" })).toThrow("no such connection");
  expect(() => outside.connections.remove(connection.id, MATE)).toThrow("no such connection");
  expect(() => connect(OWNER, "second axis")).toThrow("already have a connection named");
  expect(outside.connections.change(connection.id, OWNER, { agent: "design" }).agent).toBe("design");
  outside.connections.remove(connection.id, OWNER);
  expect(outside.connections.bySecret(key!)).toBeUndefined();
  expect(outside.connections.nameOf(connection.id)).toBe("Second Axis");
});

test("a person who is out has no connection, also after they come back", () => {
  const { key } = connect(MATE);
  people.delete(MATE);
  expect(outside.connections.bySecret(key!)).toBeUndefined();
  outside.connections.removePerson(MATE);
  people.add(MATE);
  expect(outside.connections.bySecret(key!)).toBeUndefined();
});

test("a retry orders nothing twice", async () => {
  const { connection } = connect();
  const first = await say(connection, { text: "Add search", request_id: "a1" });
  expect(first).toMatchObject({ request: "a1", state: "working", repeated: false });
  expect(await say(connection, { text: "Add search", request_id: "a1" })).toMatchObject({ request: "a1", repeated: true });
  await expect(say(connection, { text: "Another", request_id: "a1" })).rejects.toThrow("already used");
  // Without an id the same words within ten minutes are a retry too.
  const second = await say(connection, { text: "Fix the footer" });
  expect(await say(connection, { text: "Fix the footer" })).toMatchObject({ request: second.request, repeated: true });
  now += 11 * 60_000;
  expect((await say(connection, { text: "Fix the footer" })).request).not.toBe(second.request);
  expect(delivered).toHaveLength(1);
});

test("fifty messages wait in line one behind the other, and more get a clear answer", async () => {
  const { connection } = connect();
  const answers = await Promise.all(Array.from({ length: 51 }, (_, i) => say(connection, { text: "Request " + i })));
  expect(delivered).toHaveLength(1);
  expect(answers[50]).toMatchObject({ state: "in_line", note: "LM has it. 50 messages are before it in line." });
  await expect(say(connection, { text: "One more" })).rejects.toThrow("50 messages of this connection are waiting in line");
  for (let i = 0; i < 51; i++) finish(delivered[i]!, "Answer " + i);
  expect(delivered.map((m) => m.text)).toEqual(Array.from({ length: 51 }, (_, i) => "Request " + i));
  for (let i = 0; i < 9; i++) await say(connection, { text: "Later " + i });
  await expect(say(connection, { text: "Too many" })).rejects.toThrow("60 messages in the last hour");
});

test("connections take turns, and an answer goes first", async () => {
  const loop = connect(OWNER, "Loop").connection, calm = connect(OWNER, "Calm").connection;
  for (let i = 0; i < 5; i++) await say(loop, { text: "Loop " + i });
  await say(calm, { text: "Calm" });
  finish(delivered[0]!);
  expect(delivered[1]!.text).toBe("Calm");
  outside.requests.ask(delivered[0]!.via, "Which color?");
  await say(loop, { text: "Blue", reply_to: "lm-1" });
  finish(delivered[1]!);
  expect(delivered[2]).toMatchObject({ text: "Blue", question: "Which color?", via: delivered[0]!.via });
});

test("the states of a request, from the line to the result", async () => {
  const { connection } = connect();
  const { request } = await say(connection, { text: "Add search" });
  const via = delivered[0]!.via;
  const state = async () => (await read(connection, { request })).requests[0]!;
  expect((await state()).state).toBe("working");
  outside.requests.ask(via, "In the header?");
  finish(delivered[0]!);
  expect(await state()).toMatchObject({ state: "question", question: "In the header?" });
  await say(connection, { text: "Yes", reply_to: request });
  finish(delivered[1]!, "Ordered.");
  progress.set(via, { running: false, work: [{ task: 7, title: "Add search", status: "in_progress" }], waiting: { person: "Sam", question: "Push to main?" } });
  expect(await state()).toMatchObject({ state: "waiting_for_person", waiting_for: { person: "Sam", question: "Push to main?" }, note: "Only Sam can answer this, in LM. LM goes on by itself after that." });
  progress.set(via, { running: false, work: [{ task: 7, title: "Add search", status: "done", result: "Done. Ask sam@example.com." }] });
  expect(await state()).toMatchObject({ state: "done", work: [{ task: 7, status: "done", result: "Done. Ask [email address]." }] });
  const all = await read(connection);
  expect(all.messages.map((m) => [m.kind, m.text])).toEqual([["question", "In the header?"], ["reply", "Ordered."]]);
  expect((await read(connection, { after: all.next })).messages).toEqual([]);
});

test("a wait ends with the news, and one connection never reads another's requests", async () => {
  const { connection } = connect(), other = connect(MATE, "Mine").connection;
  const { request } = await say(connection, { text: "Add search" });
  const waiting = read(connection, { request, wait_seconds: 20 });
  await Bun.sleep(20);
  finish(delivered[0]!, "Here it is.");
  expect((await waiting).messages[0]!.text).toBe("Here it is.");
  // Without after, it waits for what this connection hasn't been given yet, and not at all once nothing runs.
  const via = viaOf(connection.id, 1), work = (status: string) => progress.set(via, { running: false, work: [{ task: 1, title: "Add search", status }] });
  work("queued");
  await read(connection, { request });
  const next = read(connection, { request, wait_seconds: 20 });
  expect(await Promise.race([next, Bun.sleep(50)])).toBeUndefined();
  work("in_progress");
  expect((await next).requests[0]!.work).toMatchObject([{ status: "in_progress" }]);
  work("done");
  const at = Date.now();
  for (const input of [{ request }, { request }, {}, {}]) expect((await read(connection, { ...input, wait_seconds: 20 })).requests.every((r) => r.state === "done")).toBe(true);
  expect(Date.now() - at).toBeLessThan(400);
  await expect(read(other, { request })).rejects.toThrow("no request");
  expect((await read(other)).messages).toEqual([]);
});

test("everything waits for a client that was away, and the line goes on after a host restart", async () => {
  const { connection, key } = connect();
  await say(connection, { text: "One" }); await say(connection, { text: "Two" });
  outside.close();
  outside = open();
  expect(outside.connections.bySecret(key!)?.id).toBe(connection.id);
  finish(delivered[0]!, "First");
  expect(delivered.map((m) => m.text)).toEqual(["One", "Two"]);
  expect((await read(connection)).messages.map((m) => m.text)).toEqual(["First"]);
});

test("removing a connection empties its line", async () => {
  const { connection } = connect();
  await say(connection, { text: "One" }); await say(connection, { text: "Two" });
  outside.connections.remove(connection.id, OWNER);
  finish(delivered[0]!);
  expect(delivered).toHaveLength(1);
});

test("what leaves LM holds no address, login name, secret or LM link, and ordinary words stay", async () => {
  expect(clean("Ask sam@example.com, see /Users/sam/shop/a.ts and [Task #12](lm:task/12). Key lmk_0123456789abcdef_" + "a".repeat(43)))
    .toBe("Ask [email address], see ~/shop/a.ts and Task #12. Key [hidden]");
  const plain = "I added basic authentication and a token counter. See https://example.com/home/page and src/home/index.ts.";
  expect(clean(plain)).toBe(plain);
  expect(await outside.call(connect().connection)("list_work", {})).toMatchObject({ person: "Sam", project: "shop", main_agent: "Orchestrator",
    agents: [{ id: "orchestrator", name: "Orchestrator" }, { id: "design", name: "Design" }], work: [{ open: [{ title: "Mail [email address] about ~/x" }] }] });
});

test("a call from below an LM host is refused, except the connector and the person's own lm mcp", () => {
  const host = "/x/bun /y/packages/cli/src/main.ts serve --agents", child = "/x/bun /y/packages/cli/src/remoteConnectorChild.ts /z", mcp = "/x/bun /y/packages/cli/src/main.ts mcp ab";
  expect(agentsProcess(["claude", "-zsh", "/Applications/Terminal"])).toBe(false);
  expect(agentsProcess([mcp, "claude", "-zsh"])).toBe(false);
  expect(agentsProcess([mcp, "claude", host, "launchd"])).toBe(true);
  expect(agentsProcess(["curl", "/bin/bash", "claude", host])).toBe(true);
  expect(agentsProcess([child, host])).toBe(false);
  expect(agentsProcess([child, "/bin/bash", host])).toBe(true);
});

let clients = 0;
async function served(run: (url: URL, key: string) => Promise<void>, agentCalls = async () => false) {
  outside.close();
  outside = new Outside(join(dir, "outside.db"), host, { now: () => now, agentCalls });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, s) => outside.routes.route(req, new URL(req.url).pathname, {
    person: req.headers.get("authorization") === "Bearer owner" ? { kind: "user", id: OWNER, name: "Sam" } : null,
    owner: req.headers.get("authorization") === "Bearer owner", port: s.requestIP(req)?.port, hostPort: s.port!, stopping: false }) });
  try { await run(new URL("http://127.0.0.1:" + server.port + "/mcp"), connect(OWNER, "Client " + ++clients).key!); } finally { server.stop(true); }
}

test("an older client connects, lists three tools and gets answers", () => served(async (url, key) => {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer " + key } } }));
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["send_message", "read_replies", "list_work"]);
  const sent = await client.callTool({ name: "send_message", arguments: { text: "Hello" } });
  expect(JSON.parse((sent.content as { text: string }[])[0]!.text)).toMatchObject({ request: "lm-1", state: "working" });
  expect((await client.callTool({ name: "send_message", arguments: {} })).isError).toBe(true);
  expect(outside.connections.list(OWNER)[0]!.lastUsedAt).not.toBeNull();
  await client.close();
}));

test("a client of 2026-07-28 gets one JSON answer without a session", () => served(async (url, key) => {
  const call = (method: string, params: Record<string, unknown>, headers: Record<string, string> = {}, m = "POST") => fetch(url, { method: m,
    headers: { authorization: "Bearer " + key, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(params.name ? { "mcp-name": String(params.name) } : {}), ...headers },
    ...(m === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }) } : {}) });
  const found = await call("server/discover", {});
  expect([found.status, found.headers.get("content-type"), found.headers.get("mcp-session-id")]).toEqual([200, "application/json", null]);
  const list = await call("tools/call", { name: "list_work", arguments: {} });
  expect(JSON.parse(((await list.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text).person).toBe("Sam");
  expect((await call("subscriptions/listen", {})).status).toBe(404);
  expect((await call("x", {}, {}, "GET")).status).toBe(405);
  expect((await call("x", {}, {}, "DELETE")).status).toBe(405);
  expect((await call("server/discover", {}, { authorization: "Bearer lmk_nothing" })).status).toBe(401);
  expect((await call("server/discover", {}, { origin: "https://evil.example" })).status).toBe(403);
  expect((await fetch(url, { method: "POST", headers: { authorization: "Bearer " + key }, body: "x".repeat(300_000) })).status).toBe(413);
  outside.connections.remove(outside.connections.list(OWNER)[0]!.id, OWNER);
  expect((await call("server/discover", {})).status).toBe(401);
}));

test("an agent's process is refused whatever key it has, and Settings needs the person's own bearer", async () => {
  await served(async (url, key) => {
    expect((await fetch(url, { method: "POST", headers: { authorization: "Bearer " + key }, body: "{}" })).status).toBe(403);
    expect((await fetch(url + "/token", { method: "POST" })).status).toBe(403);
    expect((await fetch(url + "/connections", { headers: { authorization: "Bearer " + key } })).status).toBe(401);
    // Not even with the host's own token: it makes, changes and removes none.
    for (const [method, path] of [["POST", ""], ["PATCH", "/" + outside.connections.list(OWNER)[0]!.id], ["DELETE", "/" + outside.connections.list(OWNER)[0]!.id]] as const)
      expect((await fetch(url + "/connections" + path, { method, headers: { authorization: "Bearer owner" }, body: JSON.stringify({ name: "Mine", via: "key" }) })).status).toBe(403);
    expect(outside.connections.list(OWNER)).toHaveLength(1);
  }, async () => true);
  await served(async (url) => {
    const ask = async (method: string, path = "", body?: unknown) => {
      const r = await fetch(url + "/connections" + path, { method, headers: { authorization: "Bearer owner" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return [r.status, await r.json()] as [number, Record<string, any>];
    };
    outside.connections.removePerson(OWNER);
    const [, made] = await ask("POST", "", { name: "Codex", via: "local" });
    expect(made).toMatchObject({ connection: { name: "Codex", agent: "orchestrator", via: "local" } });
    expect(made.key).toBeUndefined();
    const [, listed] = await ask("GET");
    expect(listed).toMatchObject({ project: "shop", connections: [{ name: "Codex" }], agents: [{ id: "orchestrator", preselected: true }, { id: "design" }] });
    expect((await ask("PATCH", "/" + made.connection.id, { agent: "design" }))[1]).toMatchObject({ connection: { agent: "design", name: "Codex" } });
    expect((await ask("PATCH", "/" + made.connection.id, { agent: "nobody" }))[0]).toBe(400);
    const local = (body: unknown) => fetch(url + "/local", { method: "POST", headers: { authorization: "Bearer owner" }, body: JSON.stringify(body) });
    expect(await (await local({ connection: made.connection.id, tool: "send_message", input: { text: "Hi" } })).json()).toMatchObject({ answer: { request: "lm-1" } });
    expect(await (await local({ connection: made.connection.id, tool: "send_message", input: { text: "" } })).json()).toEqual({ problem: "The text is empty." });
    expect((await ask("DELETE", "/" + made.connection.id))[0]).toBe(200);
    expect((await local({ connection: made.connection.id, tool: "list_work" })).status).toBe(404);
  });
});
