// #1631: the host side of an agent inbox's awaiting_attachment rows and the
// expiry drop cause. The inbox is an isolated fake of Roles' keyedInputs: it
// lists job rows, rows waiting for their images again (#1411), and a legacy
// row recorded before image metadata existed. Roles owns the rows; the host
// only renders them on GET …/queue, removes by key, and reports drops.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type ImageAttachment, type Principal,
} from "@secondaxis/core";
import { HarnessServer, SEND_WINDOW_MS, type KeyedInputRow } from "../src/server";

const owner = { kind: "user", id: "aakash" } as const;
const guest = { kind: "user", id: "guest" } as const;
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"); // 16 bytes
const since = Date.parse("2026-12-14T05:00:00.000Z");
const file = { id: "att_AAAAAAAAAAAAAAAAAAAAAAAA", name: "settings.json", mediaType: "application/json", size: 18 };

class FakeInbox {
  rows = new Map<string, { principal: Principal; row: KeyedInputRow }[]>();
  removed: string[] = [];
  ownerMessage = () => Response.json({ queued: true }, { status: 202 });
  keyedInputs = {
    find: () => undefined, // awaiting rows are never returned by find (Roles keeps it jobs-only)
    list: (s: string, p: Principal) => (this.rows.get(s) ?? []).filter(r => r.principal.id === p.id).map(r => r.row),
    remove: (s: string, p: Principal, key: string) => {
      const rows = this.rows.get(s) ?? [];
      const i = rows.findIndex(r => r.principal.id === p.id && r.row.requestKey === key);
      if (i < 0) return false;
      rows.splice(i, 1);
      this.removed.push(key);
      return "removed" as const;
    },
  };
  control = async () => new Response(null);
  webhook = async () => new Response(null);
  stop() {}
}

function host(ledger: Ledger, inbox: FakeInbox, session = ledger.createSession()) {
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(), agents: inbox as never,
    makeLoop: (sessionId, l, broker, awaitApproval) => new AgentLoop({
      sessionId, ledger: l, broker, agent: { kind: "agent", id: "main" }, provider: new FakeProvider([FakeProvider.text("ok")]),
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }), onApprovalNeeded: awaitApproval, tools: [],
    }),
  });
  server.adopt(session);
  (server as unknown as { tokens: Map<string, Principal> }).tokens.set("guest-token", guest);
  (server as unknown as { sessions: Map<string, { members: Map<string, string> }> }).sessions.get(session)!.members.set("user:guest", "driver");
  const call = async (method: string, route: string, token = server.ownerToken) => {
    const r = await server["route"](new Request("http://localhost/session/" + session + route, {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    }), { upgrade: () => false });
    return { status: r!.status, body: await r!.json() as Record<string, unknown> };
  };
  const drops = () => ledger.events(session).filter(e => e.kind === "message.dropped");
  return { server, session, call, drops };
}

test("GET …/queue renders awaiting_attachment rows: position null, state, ISO expiresAt, task, metadata-only images and files; legacy rows say imagesUnknown; job rows unchanged", async () => {
  const ledger = new Ledger(":memory:");
  const inbox = new FakeInbox();
  const h = host(ledger, inbox);
  const held: ImageAttachment = { mediaType: "image/png", data: PNG.toString("base64") };
  inbox.rows.set(h.session, [
    { principal: owner, row: { requestKey: "job-1", text: "queued job", images: [held], position: 1, queuedAt: since } },
    { principal: owner, row: { requestKey: "await-img", text: "look at this", images: [{ mediaType: "image/png", size: 51234 }, { mediaType: "image/jpeg", size: 7 }],
      position: null, queuedAt: since, state: "awaiting_attachment", expiresAt: since + SEND_WINDOW_MS, task: 41 } },
    { principal: owner, row: { requestKey: "await-mix", text: "with a file", images: [{ mediaType: "image/webp", size: 99 }],
      files: [{ ...file, sha256: "f".repeat(64) } as never], position: null, queuedAt: since + 1000, state: "awaiting_attachment",
      expiresAt: since + 1000 + SEND_WINDOW_MS, task: 42 } },
    { principal: owner, row: { requestKey: "await-legacy", text: "old record", imagesUnknown: true,
      position: null, queuedAt: since, state: "awaiting_attachment", expiresAt: since + SEND_WINDOW_MS, task: 43 } },
    { principal: guest, row: { requestKey: "await-guest", text: "not yours", images: [{ mediaType: "image/png", size: 1 }],
      position: null, queuedAt: since, state: "awaiting_attachment", expiresAt: since + SEND_WINDOW_MS, task: 44 } },
  ]);
  const r = await h.call("GET", "/queue");
  expect(r.status).toBe(200);
  const expires = new Date(since + SEND_WINDOW_MS).toISOString();
  expect(r.body.inputs).toEqual([
    { requestKey: "job-1", text: "queued job", images: [{ mediaType: "image/png", size: 16 }], position: 1, queuedAt: new Date(since).toISOString(), streamId: "main" },
    { requestKey: "await-img", text: "look at this", images: [{ mediaType: "image/png", size: 51234 }, { mediaType: "image/jpeg", size: 7 }],
      position: null, queuedAt: new Date(since).toISOString(), state: "awaiting_attachment", expiresAt: expires, task: 41, streamId: "main" },
    { requestKey: "await-mix", text: "with a file", images: [{ mediaType: "image/webp", size: 99 }], files: [file],
      position: null, queuedAt: new Date(since + 1000).toISOString(), state: "awaiting_attachment",
      expiresAt: new Date(since + 1000 + SEND_WINDOW_MS).toISOString(), task: 42, streamId: "main" },
    { requestKey: "await-legacy", text: "old record", imagesUnknown: true,
      position: null, queuedAt: new Date(since).toISOString(), state: "awaiting_attachment", expiresAt: expires, task: 43, streamId: "main" },
  ]);
  // Job rows keep exactly their old keys.
  expect(Object.keys((r.body.inputs as object[])[0]!).sort()).toEqual(["images", "position", "queuedAt", "requestKey", "streamId", "text"]);
  // Another principal sees only their own row.
  const g = await h.call("GET", "/queue", "guest-token");
  expect((g.body.inputs as { requestKey: string }[]).map(i => i.requestKey)).toEqual(["await-guest"]);
});

test("DELETE on an awaiting row: removed by the inbox, one message.dropped \"removed\" for its author, the key retired", async () => {
  const ledger = new Ledger(":memory:");
  const inbox = new FakeInbox();
  const h = host(ledger, inbox);
  inbox.rows.set(h.session, [{ principal: owner, row: { requestKey: "await-img", text: "look", images: [{ mediaType: "image/png", size: 5 }],
    position: null, queuedAt: since, state: "awaiting_attachment", expiresAt: since + SEND_WINDOW_MS, task: 41 } }]);
  expect(await h.call("DELETE", "/queue/await-img")).toEqual({ status: 200, body: { removed: true, requestKey: "await-img", streamId: "main" } });
  expect(inbox.removed).toEqual(["await-img"]);
  expect(h.drops().map(e => [e.payload, e.audience])).toEqual([[{ requestKey: "await-img", streamId: "main", reason: "removed" }, "user:aakash"]]);
  expect((await h.call("GET", "/queue")).body.inputs).toEqual([]);
  expect((await h.call("DELETE", "/queue/await-img")).status).toBe(404);
  expect(h.drops()).toHaveLength(1);
});

test("inputDropped with cause attachment_expired: reason stays \"failed\", the payload adds cause, it survives a ledger reopen, and a key drops once", () => {
  const root = mkdtempSync(join(tmpdir(), "lm-awaiting-"));
  roots.push(root);
  const path = join(root, "ledger.db");
  const ledger = new Ledger(path);
  const inbox = new FakeInbox();
  const h = host(ledger, inbox);
  h.server.inputDropped(h.session, owner, "await-img", "failed", "main", { cause: "attachment_expired" });
  h.server.inputDropped(h.session, owner, "await-img", "failed", "main", { cause: "attachment_expired" });
  h.server.inputDropped(h.session, owner, "plain-fail", "failed");
  const expected = [
    { requestKey: "await-img", streamId: "main", reason: "failed", cause: "attachment_expired" },
    { requestKey: "plain-fail", streamId: "main", reason: "failed" },
  ];
  expect(h.drops().map(e => e.payload)).toEqual(expected);
  expect(h.drops().map(e => [e.requestKey, e.audience])).toEqual([["await-img", "user:aakash"], ["plain-fail", "user:aakash"]]);
  ledger.close();
  const reopened = new Ledger(path);
  expect(reopened.events(h.session).filter(e => e.kind === "message.dropped").map(e => e.payload)).toEqual(expected);
  reopened.close();
});
