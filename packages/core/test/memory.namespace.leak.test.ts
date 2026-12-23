// TESTING.md layer 3: namespace isolation — generated corpora, zero leaks.
// The invariant: for every (viewer, query), not one record outside the
// viewer's reachable namespaces appears in results, and org-private content
// is redacted INSIDE retrieval.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { MemoryStore } from "../src/memory/store";
import { HashEmbedder } from "../src/memory/embedder";
import { isRedacted, type Viewer } from "../src/memory/namespace";
import { DEFAULT_SUBJECTS, type Namespace } from "../src/types";

const USERS = ["alice", "bob", "carol", "dave"] as const;
const TEAMS = ["platform", "growth"] as const;
const ORGS = ["acme", "globex"] as const;

const nsArb: fc.Arbitrary<Namespace> = fc.oneof(
  // personal
  fc.record({ org: fc.constantFrom(...ORGS), user: fc.constantFrom(...USERS) }),
  // org/namespace
  fc.record({ org: fc.constantFrom(...ORGS), namespace: fc.constantFrom(...TEAMS) }),
);

const corpusArb = fc.array(
  fc.record({
    ns: nsArb,
    content: fc
      .tuple(fc.constantFrom("deploy", "billing", "tests", "roadmap"), fc.string({ minLength: 3, maxLength: 12 }))
      .map(([topic, noise]) => `${topic} note ${noise} secret-${topic}`),
    author: fc.constantFrom(...USERS),
  }),
  { minLength: 5, maxLength: 40 },
);

const viewerArb: fc.Arbitrary<Viewer> = fc.record({
  principal: fc.constantFrom(...USERS).map((id) => ({ kind: "user" as const, id })),
  org: fc.constantFrom(...ORGS),
  namespaces: fc.uniqueArray(fc.constantFrom(...TEAMS), { maxLength: 2 }),
});

function reachable(viewer: Viewer, ns: Namespace): boolean {
  if (ns.org !== viewer.org) return false;
  if (ns.user !== undefined) return ns.user === viewer.principal.id;
  if (ns.namespace !== undefined) return viewer.namespaces.includes(ns.namespace);
  return true;
}

describe("namespace isolation", () => {
  test("no (viewer, query) pair ever surfaces an unreachable record — search and pins", () => {
    fc.assert(
      fc.property(corpusArb, viewerArb, fc.constantFrom("deploy", "billing", "tests", "roadmap", "secret"), (corpus, viewer, query) => {
        let t = 1_700_000_000_000;
        const store = new MemoryStore(":memory:", {
          embedder: new HashEmbedder(),
          subjects: DEFAULT_SUBJECTS,
          now: () => t++,
          dedupThreshold: 1.01, // disable dedup so every generated record lands
        });
        for (const item of corpus) {
          store.save({
            content: item.content,
            memoryType: "fact",
            subject: "general",
            namespace: item.ns,
            provenance: { kind: "chat", tool: "test", ref: "e", occurredAt: "2026-08-01T00:00:00Z" },
            author: { kind: "user", id: item.author },
          });
        }
        const { results } = store.search(query, viewer, { k: 50 });
        for (const { memory } of results) {
          expect(reachable(viewer, memory.namespace)).toBe(true);
        }
        for (const pin of store.pinned(viewer)) {
          expect(reachable(viewer, pin.namespace)).toBe(true);
        }
        store.close();
      }),
      { numRuns: 60 },
    );
  });

  test("org-private: teammates see existence + size, never content or provenance labels", () => {
    let t = 1_700_000_000_000;
    const store = new MemoryStore(":memory:", {
      embedder: new HashEmbedder(),
      subjects: DEFAULT_SUBJECTS,
      now: () => t++,
    });
    store.save({
      content: "Q4 pricing changes to $150 per seat — do not announce yet",
      memoryType: "decision",
      subject: "product",
      namespace: { org: "acme", namespace: "platform" },
      provenance: {
        kind: "meeting",
        tool: "fireflies",
        ref: "m1",
        label: "Pricing war-room — CONFIDENTIAL",
        occurredAt: "2026-08-01T00:00:00Z",
      },
      author: { kind: "user", id: "alice" },
    });

    const bob: Viewer = { principal: { kind: "user", id: "bob" }, org: "acme", namespaces: ["platform"] };
    const { results } = store.search("pricing per seat", bob, { k: 5, orgVisibility: "private" });
    expect(results.length).toBe(1);
    const m = results[0]!.memory;
    expect(isRedacted(m)).toBe(true);
    if (isRedacted(m)) {
      expect(m.contentChars).toBeGreaterThan(0);
      expect(JSON.stringify(m)).not.toContain("150");
      expect(JSON.stringify(m)).not.toContain("CONFIDENTIAL");
      expect(m.provenance.tool).toBe("fireflies"); // source logo survives
    }

    // The author still sees their own org memory in full.
    const alice: Viewer = { principal: { kind: "user", id: "alice" }, org: "acme", namespaces: ["platform"] };
    const own = store.search("pricing per seat", alice, { k: 5, orgVisibility: "private" });
    expect(isRedacted(own.results[0]!.memory)).toBe(false);

    // With visibility opened to "team", bob sees content.
    const opened = store.search("pricing per seat", bob, { k: 5, orgVisibility: "namespace" });
    expect(isRedacted(opened.results[0]!.memory)).toBe(false);
    store.close();
  });

  test("privacy fails closed: unspecified visibility means private", () => {
    let t = 1_700_000_000_000;
    const store = new MemoryStore(":memory:", {
      embedder: new HashEmbedder(),
      subjects: DEFAULT_SUBJECTS,
      now: () => t++,
    });
    store.save({
      content: "Org convention: squash merges only",
      memoryType: "convention",
      subject: "conventions",
      namespace: { org: "acme", namespace: "platform" },
      provenance: { kind: "chat", tool: "t", ref: "r", occurredAt: "2026-08-01T00:00:00Z" },
      author: { kind: "user", id: "alice" },
    });
    const bob: Viewer = { principal: { kind: "user", id: "bob" }, org: "acme", namespaces: ["platform"] };
    const { results } = store.search("merge convention", bob, { k: 5 }); // no orgVisibility passed
    expect(results.length).toBe(1);
    expect(isRedacted(results[0]!.memory)).toBe(true);
    store.close();
  });

  test("subject facets cover the reachable pool for drill-down", () => {
    let t = 1_700_000_000_000;
    const store = new MemoryStore(":memory:", {
      embedder: new HashEmbedder(),
      subjects: DEFAULT_SUBJECTS,
      now: () => t++,
      dedupThreshold: 1.01,
    });
    const alice: Viewer = { principal: { kind: "user", id: "alice" }, org: "acme", namespaces: [] };
    for (const [subject, n] of [["testing", 3], ["deployment", 2], ["product", 1]] as const) {
      for (let i = 0; i < n; i++) {
        store.save({
          content: `${subject} note number ${i} with distinct words ${subject}${i}`,
          memoryType: "fact",
          subject,
          namespace: { org: "acme", user: "alice" },
          provenance: { kind: "chat", tool: "t", ref: "r", occurredAt: "2026-08-01T00:00:00Z" },
          author: { kind: "user", id: "alice" },
        });
      }
    }
    const { facets } = store.search("note", alice, { k: 2 });
    expect(facets).toEqual({ testing: 3, deployment: 2, product: 1 });
    // Drill-down with the facet narrows results.
    const drilled = store.search("note", alice, { k: 10, subject: "deployment" });
    expect(drilled.results.length).toBe(2);
    store.close();
  });
});
