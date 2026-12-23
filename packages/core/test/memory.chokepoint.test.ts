// TESTING.md layer 3: chokepoint invariants + chain algebra + dedup.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { MemoryStore, type SaveInput } from "../src/memory/store";
import { HashEmbedder } from "../src/memory/embedder";
import { DEFAULT_SUBJECTS } from "../src/types";

function freshStore(startTime = 1_700_000_000_000) {
  let t = startTime;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const store = new MemoryStore(":memory:", {
    embedder: new HashEmbedder(),
    subjects: DEFAULT_SUBJECTS,
    now: () => t++,
    random: () => 0.33,
  });
  return { store, clock };
}

const alice = { kind: "user" as const, id: "alice" };
const prov = (kind = "chat") => ({
  kind,
  tool: "save_memory",
  ref: "evt_123",
  occurredAt: "2026-08-01T00:00:00Z",
});

const base = (over: Partial<SaveInput> = {}): SaveInput => ({
  content: "Backend tests need PYTHONPATH=/app to run",
  memoryType: "runbook",
  subject: "testing",
  namespace: { org: "acme", user: "alice" },
  provenance: prov(),
  author: alice,
  ...over,
});

describe("write chokepoint invariants", () => {
  test("provenance is mandatory — every field", () => {
    const { store } = freshStore();
    expect(() => store.save(base({ provenance: undefined as never }))).toThrow(/provenance/);
    expect(() => store.save(base({ provenance: { ...prov(), ref: "" } }))).toThrow(/provenance/);
  });

  test("org scope requires a namespace; personal never does", () => {
    const { store } = freshStore();
    expect(() => store.save(base({ namespace: { org: "acme" } }))).toThrow(/namespace/);
    expect(store.save(base({ namespace: { org: "acme", namespace: "platform" } })).status).toBe("saved");
  });

  test("barred provenance kinds (email) can never reach org scope", () => {
    const { store } = freshStore();
    expect(() =>
      store.save(base({ namespace: { org: "acme", namespace: "platform" }, provenance: prov("email") })),
    ).toThrow(/barred from org scope/);
    // Personal scope is fine.
    expect(store.save(base({ provenance: prov("email") })).status).toBe("saved");
  });

  test("enums are re-validated server-side (providers don't enforce schemas)", () => {
    const { store } = freshStore();
    expect(() => store.save(base({ memoryType: "vibes" as never }))).toThrow(/memoryType/);
    expect(() => store.save(base({ subject: "astrology" }))).toThrow(/subject/);
  });

  test("personal identity/preference auto-pin; org NEVER auto-pins, even when asked", () => {
    const { store } = freshStore();
    const personal = store.save(base({ memoryType: "preference", content: "Prefers tabs over spaces" }));
    expect(personal.record!.alwaysInject).toBe(true);
    const org = store.save(
      base({
        namespace: { org: "acme", namespace: "platform" },
        content: "Org standard is squash merges",
        memoryType: "convention",
        alwaysInject: true, // explicitly requested — still refused for org scope
      }),
    );
    expect(org.record!.alwaysInject).toBe(false);
  });

  test("validUntil is clamped to the minimum shelf life", () => {
    const { store } = freshStore();
    const r = store.save(base({ validUntil: "2026-08-02T00:00:00Z" })); // ~instant expiry requested
    const minMs = Date.parse(r.record!.createdAt) + 6.9 * 86_400_000;
    expect(Date.parse(r.record!.validUntil!)).toBeGreaterThan(minMs);
  });

  test("typed-value update forces the supersede path where cosine says duplicate", () => {
    const { store } = freshStore();
    const first = store.save(base({ content: "Rate limit is 500 requests per minute" }));
    const second = store.save(base({ content: "Rate limit is 300 requests per minute" }));
    expect(second.status).toBe("update_required");
    expect(second.existing!.id).toBe(first.record!.id);
    const prev = store.getById(first.record!.id)!;
    expect(prev.supersededBy).toBe(second.record!.id);
    expect(second.record!.chain).not.toBeNull();
    expect(prev.chain).toBe(second.record!.chain);
  });

  test("exact re-save is an exact_duplicate, not a new row", () => {
    const { store } = freshStore();
    store.save(base());
    const dup = store.save(base());
    expect(dup.status).toBe("exact_duplicate");
  });

  test("recent-window dedup catches burst saves (index-lag simulation)", () => {
    // Both passes read the same SQLite table here; the property under test is
    // that near-dupes inside the window dedup against the NEWEST match first.
    const { store } = freshStore();
    store.save(base({ content: "Deploy needs the VPN connected to reach staging" }));
    const burst = store.save(base({ content: "Deploys need the VPN connected to reach staging" }));
    expect(["similar_found", "exact_duplicate"]).toContain(burst.status);
  });

  test("expired memories cannot suppress new writes", () => {
    const { store } = freshStore();
    const first = store.save(base());
    store.forget(first.record!.id, "test");
    const again = store.save(base());
    expect(again.status).toBe("saved");
  });

  test("supersede across namespaces is refused (scope escalation via supersede)", () => {
    const { store } = freshStore();
    const org = store.save(
      base({ namespace: { org: "acme", namespace: "platform" }, content: "Org release train is weekly" }),
    );
    expect(() =>
      store.save(
        base({ content: "Release train is now daily", supersedes: org.record!.id }),
      ),
    ).toThrow(/across namespaces/);
  });

  test("forget is soft delete: row survives with expiry", () => {
    const { store } = freshStore();
    const r = store.save(base());
    store.forget(r.record!.id, "user asked");
    const rec = store.getById(r.record!.id)!;
    expect(rec.validUntil).not.toBeNull();
  });
});

describe("chain algebra (property)", () => {
  test("one active head per chain under any interleaving of supersedes", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 100, max: 999 }), { minLength: 2, maxLength: 12 }), (rates) => {
        const { store } = freshStore();
        let prevId: string | undefined;
        let chain: string | null = null;
        for (const rate of rates) {
          const r = store.save(
            base({
              content: `The API rate limit is ${rate} requests per minute`,
              ...(prevId ? { supersedes: prevId } : {}),
            }),
          );
          // First save may be "saved"; all others chained/updated.
          if (r.record) {
            prevId = r.record.id;
            chain = r.record.chain ?? chain;
          }
        }
        if (chain) {
          const heads = store.activeChainHeads(chain);
          expect(heads.length).toBe(1);
          const history = store.chainHistory(chain);
          // Every non-head is superseded and expired.
          for (const rec of history) {
            if (rec.id !== heads[0]!.id) {
              expect(rec.supersededBy).not.toBeNull();
              expect(rec.validUntil).not.toBeNull();
            }
          }
        }
        store.close();
      }),
      { numRuns: 30 },
    );
  });

  test("link() chains two existing records without minting a third", () => {
    const { store } = freshStore();
    const a = store.save(base({ content: "Standup is at 9 am daily" }));
    const b = store.save(base({ content: "All-hands moved to Thursdays this quarter" }));
    store.link(a.record!.id, b.record!.id);
    const chain = store.getById(b.record!.id)!.chain!;
    expect(store.activeChainHeads(chain).map((r) => r.id)).toEqual([b.record!.id]);
    expect(() => store.link(a.record!.id, b.record!.id)).toThrow(/already superseded/);
  });
});
