// requestKey and audience are host-only ledger columns: older databases
// migrate in place, old rows read unchanged, and new values survive a reopen
// and a JSONL export/import.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";

const user = { kind: "user", id: "aakash" } as const;

/** The OS temp dir, or the git-ignored package cache where a sandbox denies /tmp. */
function scratchDir(): string {
  try { return mkdtempSync(join(tmpdir(), "ledger-send-")); } catch {
    const base = join(import.meta.dir, "..", "node_modules", ".cache");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(join(base, "ledger-send-"));
  }
}

test("an older ledger gains the columns, keeps its rows, and round-trips new values across a reopen", () => {
  const dir = scratchDir();
  const path = join(dir, "old.db");
  try {
    const old = new Database(path, { create: true });
    old.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, active_leaf TEXT);
      CREATE TABLE events (id TEXT PRIMARY KEY, parent_id TEXT, session_id TEXT NOT NULL, author TEXT NOT NULL,
        ts TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
      INSERT INTO sessions VALUES ('s1', '2026-01-01T00:00:00.000Z', '00000000000000000000000001');
      INSERT INTO events VALUES ('00000000000000000000000001', NULL, 's1', '{"kind":"user","id":"aakash"}', '2026-01-01T00:00:00.000Z', 'message.user', '"hello"');
    `);
    old.close();

    let ledger = new Ledger(path);
    expect(ledger.events("s1")).toEqual([{
      id: "00000000000000000000000001", parentId: null, sessionId: "s1", author: user, ts: "2026-01-01T00:00:00.000Z", kind: "message.user", payload: "hello",
    }]);
    const sent = ledger.append("s1", { kind: "message.user", author: user, payload: "keyed", requestKey: "k-1" });
    const drop = ledger.append("s1", {
      kind: "message.dropped", author: { kind: "system", id: "queue" },
      payload: { requestKey: "k-2", streamId: "main", reason: "removed" }, requestKey: "k-2", audience: "user:aakash",
    }, { advanceLeaf: false });
    expect(sent.requestKey).toBe("k-1");
    expect(drop).toMatchObject({ requestKey: "k-2", audience: "user:aakash" });
    ledger.close();

    ledger = new Ledger(path);
    const byId = new Map(ledger.events("s1").map((e) => [e.id, e]));
    const again = byId.get(sent.id), dropped = byId.get(drop.id);
    expect(again).toEqual(sent);
    expect(dropped).toEqual(drop);
    expect(again).not.toHaveProperty("audience");
    // Off-branch: the drop never enters the conversation the model reads.
    expect(ledger.branch("s1").map((e) => e.id)).toEqual(["00000000000000000000000001", sent.id]);
    const exported = ledger.exportJsonl("s1");
    ledger.close();

    const copy = new Ledger(":memory:");
    copy.importJsonl(exported);
    const copied = new Map(copy.events("s1").map((e) => [e.id, [e.requestKey, e.audience]]));
    expect([copied.get("00000000000000000000000001"), copied.get(sent.id), copied.get(drop.id)]).toEqual([[undefined, undefined], ["k-1", undefined], ["k-2", "user:aakash"]]);
    copy.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a message.dropped inside a machine turn stays visible to its author", () => {
  const ledger = new Ledger(":memory:");
  const s = ledger.createSession();
  ledger.internalTurn(s, undefined, true);
  const drop = ledger.append(s, {
    kind: "message.dropped", author: { kind: "system", id: "queue" },
    payload: { requestKey: "k", streamId: "main", reason: "failed" }, requestKey: "k", audience: "user:aakash",
  });
  const other = ledger.append(s, { kind: "message.agent", author: { kind: "agent", id: "main" }, payload: "x" });
  expect(drop.internal).toBeUndefined();
  expect(other.internal).toBe(true);
  ledger.close();
});
