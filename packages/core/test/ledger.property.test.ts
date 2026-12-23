// TESTING.md layer 1: the ledger is math.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { Ledger } from "../src/ledger";
import { contextProjection } from "../src/projection";
import type { NewEvent, Principal } from "../src/types";

const userArb: fc.Arbitrary<Principal> = fc.record({
  kind: fc.constant<"user">("user"),
  id: fc.constantFrom("alice", "bob", "carol"),
});

const eventArb: fc.Arbitrary<NewEvent> = fc.oneof(
  fc.record({
    kind: fc.constant<"message.user">("message.user"),
    author: userArb,
    payload: fc.string({ minLength: 1, maxLength: 40 }),
  }),
  fc.record({
    kind: fc.constant<"message.agent">("message.agent"),
    author: fc.constant<Principal>({ kind: "agent", id: "main" }),
    payload: fc.string({ minLength: 1, maxLength: 40 }),
  }),
);

function freshLedger(): Ledger {
  let t = 1_700_000_000_000;
  return new Ledger(":memory:", { now: () => t++, random: () => 0.42 });
}

describe("ledger properties", () => {
  test("append-only: events are immutable at the storage layer", () => {
    const ledger = freshLedger();
    const s = ledger.createSession();
    const e = ledger.append(s, {
      kind: "message.user",
      author: { kind: "user", id: "alice" },
      payload: "hi",
    });
    // Reach around the API to prove the DB itself refuses mutation.
    const db = (ledger as unknown as { db: import("bun:sqlite").Database }).db;
    expect(() => db.query("UPDATE events SET payload = '\"tampered\"' WHERE id = ?").run(e.id)).toThrow();
    expect(() => db.query("DELETE FROM events WHERE id = ?").run(e.id)).toThrow();
    expect(ledger.get(e.id)?.payload).toBe("hi");
  });

  test("archiving retires only selected sessions while retaining audit events", () => {
    const ledger = freshLedger();
    const [one, two, other] = [ledger.createSession(), ledger.createSession(), ledger.createSession()];
    const message = { kind: "message.user", author: { kind: "user", id: "alice" }, payload: "hello" } as const;
    const event = ledger.append(one, message);
    ledger.append(other, message);
    ledger.archiveSessions([one, two, one]);
    expect(ledger.sessions().map(s => s.id)).toEqual([other]);
    expect(ledger.events(one)).toEqual([event]);
    expect(() => ledger.append(one, message)).toThrow("unknown session");
    ledger.append(other, message);
    expect(ledger.branch(other)).toHaveLength(2);
    ledger.close();
  });

  test("a failed archive leaves all chats active", () => {
    const ledger = freshLedger();
    const id = ledger.createSession();
    function* broken() {
      yield id;
      throw new Error("interrupted");
    }
    expect(() => ledger.archiveSessions(broken())).toThrow("interrupted");
    expect(ledger.sessions().map(s => s.id)).toEqual([id]);
    ledger.close();
  });

  test("every event requires an author", () => {
    const ledger = freshLedger();
    const s = ledger.createSession();
    expect(() =>
      ledger.append(s, { kind: "message.user", author: undefined as unknown as Principal, payload: "x" }),
    ).toThrow(/author/);
    expect(() =>
      ledger.append(s, {
        kind: "message.user",
        author: { kind: "user", id: "" } as Principal,
        payload: "x",
      }),
    ).toThrow(/author/);
  });

  test("projection determinism: same branch, same projection — including after export/import", () => {
    fc.assert(
      fc.property(fc.array(eventArb, { minLength: 1, maxLength: 30 }), (events) => {
        const ledger = freshLedger();
        const s = ledger.createSession();
        for (const e of events) ledger.append(s, e);

        const branch = ledger.branch(s);
        const p1 = contextProjection(branch);
        const p2 = contextProjection(ledger.branch(s));
        expect(p2).toEqual(p1);

        const other = freshLedger();
        const imported = other.importJsonl(ledger.exportJsonl(s));
        expect(contextProjection(other.branch(imported))).toEqual(p1);
        ledger.close();
        other.close();
      }),
      { numRuns: 50 },
    );
  });

  test("branch walk always terminates at root and stays in-session", () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { minLength: 1, maxLength: 25 }),
        fc.nat(),
        (events, forkSeed) => {
          const ledger = freshLedger();
          const s = ledger.createSession();
          const appended = events.map((e) => ledger.append(s, e));
          // Fork from a random earlier point, then append more.
          const forkFrom = appended[forkSeed % appended.length]!;
          ledger.checkout(s, forkFrom.id);
          const extra = ledger.append(s, {
            kind: "message.user",
            author: { kind: "user", id: "alice" },
            payload: "branched",
          });
          const branch = ledger.branch(s);
          expect(branch[0]!.parentId).toBeNull();
          expect(branch[branch.length - 1]!.id).toBe(extra.id);
          // The path is parent-linked with no gaps.
          for (let i = 1; i < branch.length; i++) {
            expect(branch[i]!.parentId).toBe(branch[i - 1]!.id);
          }
          // Forking never orphans events: total event count is all appends.
          expect(ledger.events(s).length).toBe(appended.length + 1);
          ledger.close();
        },
      ),
      { numRuns: 50 },
    );
  });

  test("ids are strictly increasing (total order within a session)", () => {
    const ledger = freshLedger();
    const s = ledger.createSession();
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) {
      ids.push(
        ledger.append(s, { kind: "message.user", author: { kind: "user", id: "alice" }, payload: i }).id,
      );
    }
    for (let i = 1; i < ids.length; i++) expect(ids[i]! > ids[i - 1]!).toBe(true);
  });

  test("cross-session parent references are rejected", () => {
    const ledger = freshLedger();
    const s1 = ledger.createSession();
    const s2 = ledger.createSession();
    const e1 = ledger.append(s1, {
      kind: "message.user",
      author: { kind: "user", id: "alice" },
      payload: "a",
    });
    expect(() =>
      ledger.append(s2, {
        kind: "message.user",
        author: { kind: "user", id: "bob" },
        payload: "b",
        parentId: e1.id,
      }),
    ).toThrow(/different session/);
  });
});
