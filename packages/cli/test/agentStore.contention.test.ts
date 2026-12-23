import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agentStore";

const owner = { kind: "user", id: "owner" } as const;
function withQueue(readonly: boolean, check: (store: AgentStore, other: Database) => void) {
  const root = mkdtempSync(join(tmpdir(), "lm-agent-queue-"));
  const store = new AgentStore(root, root, true);
  const other = new Database(join(store.dir, "agents.db"), readonly ? { readonly: true } : { readwrite: true });
  try {
    store.claim();
    check(store, other);
  } finally {
    other.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a progress reader can hold a snapshot while workers claim and finish jobs", () => {
  withQueue(true, (store, reader) => {
    const ids = ["one", "two"].map(text => store.push("worker", owner, text)!);
    const states = () => reader.query("SELECT status FROM jobs ORDER BY id").values().flat();
    reader.exec("BEGIN");
    expect(states()).toEqual(["queued", "queued"]);
    for (const id of ids) {
      const job = store.take("worker");
      expect(job?.id).toBe(id);
      store.finish(job!.id, "done");
    }
    expect(store.take("worker")).toBeNull();
    expect(states()).toEqual(["queued", "queued"]);
    reader.exec("COMMIT");
    expect(states()).toEqual(["done", "done"]);
  });
});

test("a busy writer leaves the next job for a later scheduler tick exactly once", () => {
  withQueue(false, (store, writer) => {
    const id = store.push("worker", owner, "run once")!;
    writer.exec("BEGIN IMMEDIATE");
    expect(store.take("worker")).toBeNull();
    expect(store.queuedJobs("worker").map(j => j.id)).toEqual([id]);
    writer.exec("ROLLBACK");
    expect(store.take("worker")?.id).toBe(id);
    expect(store.take("worker")).toBeNull();
  });
});

test("claiming a job still surfaces non-contention errors", () => {
  withQueue(false, (store, writer) => {
    writer.exec("CREATE TRIGGER reject_claim BEFORE UPDATE ON jobs BEGIN SELECT RAISE(ABORT, 'rejected'); END");
    store.push("worker", owner, "hello");
    expect(() => store.take("worker")).toThrow("rejected");
  });
});
