// Factory teammates in agent chats (docs/factory-team.md), at the host: the role is computed per request from the
// team record, they can read, watch and post text, and everything else is the owner's. Real HTTP and WebSockets.
import { afterEach, expect, test } from "bun:test";
import { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type Principal } from "@secondaxis/core";
import { HarnessServer, type ServerOpts } from "../src/server";

const owner = { kind: "user", id: "aakash", name: "Aakash" } as const;
const kabir = { kind: "user", id: "kabir" } as const, riya = { kind: "user", id: "riya" } as const;
const stops: (() => void)[] = [];
afterEach(() => { for (const s of stops.splice(0)) s(); });

/** What the CLI's team.db does for HarnessServer, in memory. */
function grantStore(members: Set<string>) {
  const rows = new Map<string, Principal>();
  return { rows, save: (b: string, p: Principal) => void rows.set(b, p), used() {},
    find: (b: string) => { const p = rows.get(b); return p && members.has(p.id) ? p : null; } };
}
function host(o: { members?: Set<string>; grants?: ServerOpts["grants"]; ledger?: Ledger; chat?: string; plain?: string } = {}) {
  const members = o.members ?? new Set(["kabir", "riya"]), posts: { by: string; text: string }[] = [];
  const holder: { server?: HarnessServer } = {};
  const ledger = o.ledger ?? new Ledger(":memory:", { onAppend: e => holder.server?.broadcast(e) });
  const chat = o.chat ?? ledger.createSession(), plain = o.plain ?? ledger.createSession();
  const isMate = (p: Principal) => p.kind === "user" && p.id !== owner.id && members.has(p.id);
  const agents = {
    agentOfSession: (s: string) => s === chat ? "lead" : undefined,
    memberRole: (s: string, p: Principal) => s === chat && isMate(p) ? "driver" as const : null,
    memberAgents: (p: Principal) => isMate(p) ? [{ name: "lead", agentId: chat }] : undefined,
    memberTurns: () => ({ ok: false as const, code: "no_account", message: "Connect an account" }),
    ownerMessage: (s: string, p: Principal, text: string) => { if (s !== chat) return; posts.push({ by: p.id, text }); return Response.json({ accepted: true }, { status: 202 }); },
    control: async () => Response.json({ owner: true }), webhook: async () => new Response(null), stop() {},
  };
  const server = new HarnessServer({ owner, ledger, broker: new CapabilityBroker(), agents: agents as never, ownerTurnsOnly: true, ...(o.grants ? { grants: o.grants } : {}),
    identity: { verify: (t: string) => t.startsWith("code-") ? { principal: { kind: "user" as const, id: t.slice(5) }, org: "f", role: "member" as const } : null } as unknown as NonNullable<ServerOpts["identity"]>,
    makeLoop: (sessionId, l, broker, onApprovalNeeded) => new AgentLoop({ sessionId, ledger: l, broker, agent: { kind: "agent", id: "lead" }, tools: [],
      provider: new FakeProvider([FakeProvider.text("ok")]), workspaces: new WorkspaceManager("none", async () => { throw Error("no workspace"); }), onApprovalNeeded }) });
  holder.server = server;
  server.adopt(chat); server.adopt(plain);
  const { url } = server.start();
  stops.push(() => server.stop());
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(url + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json };
  };
  const signIn = async (id: string) => (await call("", "POST", "/auth", { identityToken: "code-" + id })).json.token as string;
  const watch = async (token: string, session = chat) => {
    const frames: any[] = [], ws = new WebSocket(url.replace("http", "ws") + "/session/" + session + "/events?token=" + token);
    let code = 0;
    ws.onmessage = m => void frames.push(JSON.parse(String(m.data)));
    ws.onclose = e => { code = e.code; };
    await until(() => frames.some(f => f.type === "live") || code > 0);
    return { frames, close: () => ws.close(), code: () => code, present: () => frames.filter(f => f.type === "presence").at(-1)?.present.map((p: any) => p.principal) };
  };
  return { server, ledger, chat, plain, members, posts, call, signIn, watch };
}
async function until(f: () => unknown, ms = 2000) { for (const end = Date.now() + ms; !f(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("timed out: " + f); }

test("a teammate reads and posts in an agent chat, sees who they are, and sees no plain session", async () => {
  const h = host(), t = await h.signIn("kabir");
  const list = await h.call(t, "GET", "/sessions");
  expect(JSON.stringify(list.json)).toContain(h.chat);
  expect(JSON.stringify(list.json)).not.toContain(h.plain);
  expect((await h.call(t, "GET", "/agents")).json).toEqual([{ name: "lead", agentId: h.chat }]);
  const info = (await h.call(t, "GET", "/session/" + h.chat)).json;
  expect([info.role, info.you, info.turns.code, "attachments" in info]).toEqual(["driver", "user:kabir", "no_account", false]);
  expect((await h.call(h.server.ownerToken, "GET", "/session/" + h.chat)).json.turns).toBeUndefined();
  expect((await h.call(t, "GET", "/session/" + h.plain)).status).toBe(403);
  expect((await h.call(t, "POST", "/session/" + h.chat + "/message", { text: "hello" })).status).toBe(202);
  expect(h.posts).toEqual([{ by: "kabir", text: "hello" }]);
  expect((await h.call(t, "POST", "/session/" + h.plain + "/message", { text: "hello" })).status).toBe(403);
});

test("every owner control is 403 for a teammate, and nothing is posted", async () => {
  const h = host(), t = await h.signIn("kabir"), s = "/session/" + h.chat;
  const png = { type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" };
  for (const [method, path, body] of [["POST", s + "/stop", {}], ["POST", s + "/steer", { text: "x" }], ["POST", s + "/model", { model: "auto" }],
    ["POST", s + "/effort", { value: "high" }], ["POST", s + "/branch", { task: "x" }], ["POST", s + "/invite", { role: "driver" }],
    ["POST", s + "/images", { text: "look", images: [png] }], ["POST", s + "/message", { text: "read this", files: [{ name: "a.txt", data: "YQ==" }] }],
    ["POST", "/agents", { name: "x" }], ["PATCH", "/agents/lead/effort", { value: "high" }]] as const)
    expect([path, (await h.call(t, method, path, body)).status]).toEqual([path, 403]);
  expect(h.posts).toEqual([]);
});

test("presence: who has the chat open, live to everyone; the first visit is on the record once, a second tab isn't news", async () => {
  const h = host(), t = await h.signIn("kabir"), joins = () => h.ledger.events(h.chat).filter(e => e.kind.startsWith("presence.")).map(e => e.kind + " " + e.author.id);
  const mine = await h.watch(h.server.ownerToken);
  const one = await h.watch(t);
  await until(() => mine.present()?.length === 2);
  expect(mine.present()).toEqual(["user:aakash", "user:kabir"]);
  expect((await h.call(t, "GET", "/session/" + h.chat)).json.present.map((p: any) => p.principal)).toEqual(["user:aakash", "user:kabir"]);
  const before = mine.frames.filter(f => f.type === "presence").length, two = await h.watch(t);
  one.close();
  await Bun.sleep(30);
  expect(mine.frames.filter(f => f.type === "presence")).toHaveLength(before);
  two.close();
  await until(() => mine.present()?.length === 1);
  expect(mine.frames.at(-1).change).toMatchObject({ kind: "presence.left", principal: "user:kabir" });
  await h.watch(t);
  expect(joins()).toEqual(["presence.joined kabir"]);
});

test("removal closes the open chat, ends the bearer and leaves on the record; the other teammate is untouched", async () => {
  const members = new Set(["kabir", "riya"]), grants = grantStore(members), h = host({ members, grants });
  const t = await h.signIn("kabir"), other = await h.signIn("riya"), open = await h.watch(t), theirs = await h.watch(other);
  members.delete("kabir");
  for (const [b, p] of grants.rows) if (p.id === "kabir") grants.rows.delete(b);
  h.server.revokePrincipal(kabir);
  await until(() => open.code());
  expect(open.code()).toBe(4401);
  for (const path of ["/sessions", "/agents", "/session/" + h.chat]) expect([401, 403]).toContain((await h.call(t, "GET", path)).status);
  expect((await h.call(t, "POST", "/session/" + h.chat + "/message", { text: "still in?" })).status).toBe(401);
  expect(h.ledger.events(h.chat).filter(e => e.kind === "presence.left").map(e => e.author.id)).toEqual(["kabir"]);
  expect(theirs.code()).toBe(0);
  expect((await h.call(other, "GET", "/sessions")).status).toBe(200);
});

test("a member's bearer works after a host restart, a removed member's and the old owner's don't", async () => {
  const members = new Set(["kabir", "riya"]), grants = grantStore(members), first = host({ members, grants });
  const k = await first.signIn("kabir"), r = await first.signIn("riya"), old = first.server.ownerToken;
  // Even a stored row naming the owner never signs the owner in.
  const forged = "sah_" + "f".repeat(32);
  grants.rows.set(forged, owner); members.add("aakash");
  first.server.stop();
  members.delete("riya");
  const next = host({ members, grants, ledger: first.ledger, chat: first.chat, plain: first.plain });
  expect((await next.call(k, "GET", "/session/" + first.chat)).json.you).toBe("user:kabir");
  for (const dead of [r, old, forged, "sah_" + "x".repeat(32)]) expect((await next.call(dead, "GET", "/sessions")).status).toBe(401);
});

test("a teammate is offered, and may answer, only their own turn's question or one asked of them", async () => {
  const h = host(), t = await h.signIn("kabir");
  const ask = (question: string, of?: string) => (h.server as any).askQuestion(h.chat, { question, ...(of ? { of } : {}) });
  void ask("for the owner's turn"); void ask("for kabir", "kabir");
  const mine = (await h.call(t, "GET", "/questions/pending?session=" + h.chat)).json.questions;
  expect(mine.map((q: any) => q.question)).toEqual(["for kabir"]);
  const all = (await h.call(h.server.ownerToken, "GET", "/questions/pending?session=" + h.chat)).json.questions;
  expect(all).toHaveLength(2);
  const other = all.find((q: any) => q.question === "for the owner's turn").id;
  expect((await h.call(t, "POST", "/questions/" + other + "/answer", { answer: "yes" })).status).toBe(403);
  expect((await h.call(t, "POST", "/questions/" + mine[0].id + "/answer", { answer: "yes" })).status).toBe(200);
});
