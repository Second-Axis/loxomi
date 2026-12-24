// The memory store: layer-0 primitive #2 (DESIGN.md §8).
// One write chokepoint enforcing every invariant; search with namespace
// reachability + redaction inside retrieval; subject facets for drill-down.

import type { Database } from "bun:sqlite";
import type {
  MemoryRecord,
  MemoryType,
  Namespace,
  Principal,
  Provenance,
  SaveResult,
} from "../types";
import { MEMORY_TYPES } from "../types";
import { cosine, type Embedder } from "./embedder";
import { isTypedUpdate } from "./typedDiff";
import { canReach, redactForViewer, type ViewableMemory, type Viewer } from "./namespace";
import { makeIdGen, type IdGen } from "../ids";
import { openShared } from "../sqlite";

export interface MemoryStoreOpts {
  embedder: Embedder;
  subjects: readonly string[];
  now?: () => number;
  random?: () => number;
  /** Cosine at/above which a candidate is a near-duplicate. */
  dedupThreshold?: number;
  /** Cosine at/above which a candidate is an exact duplicate. */
  exactThreshold?: number;
  /** Recent-window seconds for the strongly-consistent first dedup pass. */
  recentWindowSecs?: number;
  /** Minimum shelf life (days) clamped onto validUntil. */
  minShelfLifeDays?: number;
  /** Provenance kinds barred from org scope (default: ["email"]). */
  orgBarredProvenance?: string[];
}

export interface SaveInput {
  content: string;
  memoryType: MemoryType;
  subject: string;
  namespace: Namespace;
  provenance: Provenance;
  author: Principal;
  alwaysInject?: boolean;
  validUntil?: string | null;
  supersedes?: string;
  sessionId?: string;
}

export interface SearchOpts {
  k?: number;
  subject?: string;
  orgVisibility?: "namespace" | "private";
  includeExpired?: boolean;
}

export interface SearchResult {
  results: Array<{ memory: ViewableMemory; score: number }>;
  /** Subject facet counts over the full candidate pool — the drill-down footer. */
  facets: Record<string, number>;
}

interface Row {
  id: string;
  content: string;
  memory_type: string;
  subject: string;
  ns_org: string;
  ns_namespace: string | null;
  ns_user: string | null;
  ns_project: string | null;
  always_inject: number;
  embedding: Uint8Array;
  valid_from: string;
  valid_until: string | null;
  supersedes: string | null;
  superseded_by: string | null;
  chain: string | null;
  provenance: string;
  author: string;
  session_id: string | null;
  created_at: string;
}

function rowToRecord(r: Row): MemoryRecord {
  return {
    id: r.id,
    content: r.content,
    memoryType: r.memory_type as MemoryType,
    subject: r.subject,
    namespace: {
      org: r.ns_org,
      ...(r.ns_namespace !== null ? { namespace: r.ns_namespace } : {}),
      ...(r.ns_user !== null ? { user: r.ns_user } : {}),
      ...(r.ns_project !== null ? { project: r.ns_project } : {}),
    },
    alwaysInject: r.always_inject === 1,
    embedding: new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength / 4),
    validFrom: r.valid_from,
    validUntil: r.valid_until,
    supersedes: r.supersedes,
    supersededBy: r.superseded_by,
    chain: r.chain,
    provenance: JSON.parse(r.provenance) as Provenance,
    author: JSON.parse(r.author) as Principal,
    ...(r.session_id !== null ? { sessionId: r.session_id } : {}),
    createdAt: r.created_at,
  };
}

export class MemoryStore {
  private db: Database;
  private embedder: Embedder;
  private subjects: readonly string[];
  private now: () => number;
  private ids: IdGen;
  private dedupThreshold: number;
  private exactThreshold: number;
  private recentWindowSecs: number;
  private minShelfLifeDays: number;
  private orgBarred: Set<string>;

  constructor(path: string = ":memory:", opts: MemoryStoreOpts) {
    // Every host on this computer opens this file.
    this.db = openShared(path, (db) => {
      // Databases written before the team -> namespace rename carry ns_team.
      // CREATE TABLE IF NOT EXISTS won't touch them, so migrate in place; the
      // ledger does the same for its stream_id column.
      const cols = db.query<{ name: string }, []>("PRAGMA table_info(memories)").all();
      if (cols.some((c) => c.name === "ns_team") && !cols.some((c) => c.name === "ns_namespace")) {
        db.exec("ALTER TABLE memories RENAME COLUMN ns_team TO ns_namespace");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          memory_type TEXT NOT NULL,
          subject TEXT NOT NULL,
          ns_org TEXT NOT NULL,
          ns_namespace TEXT,
          ns_user TEXT,
          ns_project TEXT,
          always_inject INTEGER NOT NULL,
          embedding BLOB NOT NULL,
          valid_from TEXT NOT NULL,
          valid_until TEXT,
          supersedes TEXT,
          superseded_by TEXT,
          chain TEXT,
          provenance TEXT NOT NULL,
          author TEXT NOT NULL,
          session_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mem_ns ON memories(ns_org, ns_namespace, ns_user, ns_project);
        CREATE INDEX IF NOT EXISTS mem_active ON memories(superseded_by, valid_until);
        CREATE INDEX IF NOT EXISTS mem_created ON memories(created_at);
        CREATE INDEX IF NOT EXISTS mem_chain ON memories(chain);
      `);
    });
    this.embedder = opts.embedder;
    this.subjects = opts.subjects;
    this.now = opts.now ?? Date.now;
    this.ids = makeIdGen({ now: this.now, ...(opts.random ? { random: opts.random } : {}) });
    this.dedupThreshold = opts.dedupThreshold ?? 0.8;
    this.exactThreshold = opts.exactThreshold ?? 0.96;
    this.recentWindowSecs = opts.recentWindowSecs ?? 900;
    this.minShelfLifeDays = opts.minShelfLifeDays ?? 7;
    this.orgBarred = new Set(opts.orgBarredProvenance ?? ["email"]);
  }

  // -------------------------------------------------------------- chokepoint

  save(input: SaveInput): SaveResult {
    this.validate(input);
    const nowIso = new Date(this.now()).toISOString();

    if (input.supersedes) {
      const prev = this.getById(input.supersedes);
      if (!prev) throw new Error(`memory: supersedes target ${input.supersedes} not found`);
      if (!this.sameNamespace(prev.namespace, input.namespace)) {
        // Scope escalation via supersede is the classic bypass — refuse it here,
        // in the chokepoint, not in a hook.
        throw new Error("memory: cannot supersede across namespaces");
      }
      const record = this.insert(input, nowIso, prev.chain ?? this.ids.next());
      this.markSuperseded(prev.id, record.id, nowIso);
      return { status: "chained", record, existing: prev };
    }

    const embedding = this.embedder.embed(input.content, "document");
    const candidate = this.findSimilarActive(input.namespace, embedding, nowIso);

    if (candidate) {
      // Typed-value diff BEFORE the similarity verdict (DESIGN.md §8.2).
      if (isTypedUpdate(candidate.record.content, input.content)) {
        const record = this.insert(input, nowIso, candidate.record.chain ?? this.ids.next());
        this.markSuperseded(candidate.record.id, record.id, nowIso);
        return { status: "update_required", record, existing: candidate.record };
      }
      if (candidate.score >= this.exactThreshold) {
        return { status: "exact_duplicate", existing: candidate.record };
      }
      if (candidate.score >= this.dedupThreshold) {
        return { status: "similar_found", existing: candidate.record };
      }
    }

    const record = this.insert(input, nowIso, null);
    return { status: "saved", record };
  }

  /** Link two existing records into a chain without minting a third copy. */
  link(supersededId: string, successorId: string): void {
    const prev = this.getById(supersededId);
    const next = this.getById(successorId);
    if (!prev || !next) throw new Error("memory: link target not found");
    if (!this.sameNamespace(prev.namespace, next.namespace)) {
      throw new Error("memory: cannot link across namespaces");
    }
    if (prev.supersededBy) throw new Error("memory: record already superseded");
    const nowIso = new Date(this.now()).toISOString();
    const chain = prev.chain ?? next.chain ?? this.ids.next();
    this.db
      .query("UPDATE memories SET chain = ? WHERE id = ? AND chain IS NULL")
      .run(chain, prev.id);
    this.db
      .query("UPDATE memories SET chain = ? WHERE id = ? AND chain IS NULL")
      .run(chain, next.id);
    this.markSuperseded(prev.id, next.id, nowIso);
  }

  forget(id: string, reason: string): void {
    const rec = this.getById(id);
    if (!rec) throw new Error(`memory: ${id} not found`);
    const nowIso = new Date(this.now()).toISOString();
    // Soft delete only: expiry, never row deletion (audit survives).
    this.db
      .query("UPDATE memories SET valid_until = ? WHERE id = ?")
      .run(nowIso, id);
    this.db
      .query("UPDATE memories SET provenance = json_set(provenance, '$.forgottenReason', ?) WHERE id = ?")
      .run(reason, id);
  }

  // ---------------------------------------------------------------- reading

  search(query: string, viewer: Viewer, opts: SearchOpts = {}): SearchResult {
    const k = opts.k ?? 5;
    const nowIso = new Date(this.now()).toISOString();
    const qv = this.embedder.embed(query, "query");
    const qTokens = new Set(
      query.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 1),
    );

    const rows = this.db.query<Row, []>("SELECT * FROM memories WHERE superseded_by IS NULL").all();
    const facets: Record<string, number> = {};
    const scored: Array<{ record: MemoryRecord; score: number }> = [];

    for (const row of rows) {
      const rec = rowToRecord(row);
      if (!canReach(viewer, rec.namespace)) continue;
      if (!opts.includeExpired && rec.validUntil !== null && rec.validUntil <= nowIso) continue;
      facets[rec.subject] = (facets[rec.subject] ?? 0) + 1;
      if (opts.subject && rec.subject !== opts.subject) continue;

      const sim = cosine(qv, rec.embedding);
      const ageDays = (this.now() - Date.parse(rec.createdAt)) / 86_400_000;
      const recency = Math.max(0, 1 - ageDays / 365);
      let kw = 0;
      if (qTokens.size > 0) {
        const rTokens = rec.content.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/);
        let hits = 0;
        for (const t of qTokens) if (rTokens.includes(t)) hits++;
        kw = hits / qTokens.size;
      }
      let score = 0.6 * sim + 0.2 * recency + 0.2 * kw;
      if (rec.memoryType === "reference") score += 0.08;
      scored.push({ record: rec, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const visibility = opts.orgVisibility ?? "private"; // privacy fails closed
    return {
      results: scored.slice(0, k).map(({ record, score }) => ({
        memory: redactForViewer(record, viewer, visibility),
        score,
      })),
      facets,
    };
  }

  /** Active always-inject records reachable by the viewer (identity-card source). */
  pinned(viewer: Viewer, orgVisibility: "namespace" | "private" = "private"): ViewableMemory[] {
    const nowIso = new Date(this.now()).toISOString();
    const rows = this.db
      .query<Row, []>("SELECT * FROM memories WHERE superseded_by IS NULL AND always_inject = 1 ORDER BY created_at")
      .all();
    const out: ViewableMemory[] = [];
    for (const row of rows) {
      const rec = rowToRecord(row);
      if (!canReach(viewer, rec.namespace)) continue;
      if (rec.validUntil !== null && rec.validUntil <= nowIso) continue;
      out.push(redactForViewer(rec, viewer, orgVisibility));
    }
    return out;
  }

  getById(id: string): MemoryRecord | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM memories WHERE id = ?").get(id);
    return row ? rowToRecord(row) : null;
  }

  /** All records in a chain, oldest first — the decision timeline. */
  chainHistory(chain: string): MemoryRecord[] {
    return this.db
      .query<Row, [string]>("SELECT * FROM memories WHERE chain = ? ORDER BY created_at")
      .all(chain)
      .map(rowToRecord);
  }

  activeChainHeads(chain: string): MemoryRecord[] {
    return this.chainHistory(chain).filter((r) => r.supersededBy === null);
  }

  close(): void {
    this.db.close();
  }

  // --------------------------------------------------------------- internals

  private validate(input: SaveInput): void {
    if (!input.content || input.content.trim().length === 0) {
      throw new Error("memory: empty content");
    }
    // Providers do not reliably enforce tool schemas — re-validate everything
    // server-side (a production lesson that stands).
    if (!MEMORY_TYPES.includes(input.memoryType)) {
      throw new Error(`memory: invalid memoryType ${input.memoryType}`);
    }
    if (!this.subjects.includes(input.subject)) {
      throw new Error(`memory: invalid subject ${input.subject}`);
    }
    const p = input.provenance;
    if (!p || !p.kind || !p.tool || !p.ref || !p.occurredAt) {
      throw new Error("memory: provenance {kind, tool, ref, occurredAt} is mandatory");
    }
    if (!input.author || !input.author.kind || !input.author.id) {
      throw new Error("memory: author principal is mandatory");
    }
    const ns = input.namespace;
    if (!ns.org) throw new Error("memory: namespace.org is mandatory");
    const orgScoped = ns.user === undefined;
    if (orgScoped) {
      if (!ns.namespace) throw new Error("memory: org-scoped memory requires a namespace");
      if (this.orgBarred.has(p.kind)) {
        throw new Error(`memory: provenance kind '${p.kind}' is barred from org scope`);
      }
    }
  }

  private insert(input: SaveInput, nowIso: string, chain: string | null): MemoryRecord {
    const orgScoped = input.namespace.user === undefined;
    const alwaysInject =
      input.alwaysInject !== undefined
        ? orgScoped
          ? false // org memories are never auto-pinned; pinning is personal-scope
          : input.alwaysInject
        : !orgScoped && (input.memoryType === "identity" || input.memoryType === "preference");

    let validUntil = input.validUntil ?? null;
    if (validUntil !== null) {
      const minUntil = new Date(this.now() + this.minShelfLifeDays * 86_400_000).toISOString();
      if (validUntil < minUntil) validUntil = minUntil;
    }

    const record: MemoryRecord = {
      id: this.ids.next(),
      content: input.content,
      memoryType: input.memoryType,
      subject: input.subject,
      namespace: input.namespace,
      alwaysInject,
      embedding: this.embedder.embed(input.content, "document"),
      validFrom: nowIso,
      validUntil,
      supersedes: input.supersedes ?? null,
      supersededBy: null,
      chain,
      provenance: input.provenance,
      author: input.author,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      createdAt: nowIso,
    };
    this.db
      .query(
        `INSERT INTO memories (id, content, memory_type, subject, ns_org, ns_namespace, ns_user, ns_project,
          always_inject, embedding, valid_from, valid_until, supersedes, superseded_by, chain,
          provenance, author, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.content,
        record.memoryType,
        record.subject,
        record.namespace.org,
        record.namespace.namespace ?? null,
        record.namespace.user ?? null,
        record.namespace.project ?? null,
        record.alwaysInject ? 1 : 0,
        new Uint8Array(record.embedding.buffer.slice(0)),
        record.validFrom,
        record.validUntil,
        record.supersedes,
        record.chain,
        JSON.stringify(record.provenance),
        JSON.stringify(record.author),
        record.sessionId ?? null,
        record.createdAt,
      );
    return record;
  }

  private markSuperseded(prevId: string, byId: string, nowIso: string): void {
    this.db
      .query("UPDATE memories SET superseded_by = ?, valid_until = ? WHERE id = ?")
      .run(byId, nowIso, prevId);
    // Chain propagation: successor inherits/creates the chain in insert();
    // ensure the predecessor carries it too.
    const next = this.getById(byId);
    if (next?.chain) {
      this.db.query("UPDATE memories SET chain = ? WHERE id = ? AND chain IS NULL").run(next.chain, prevId);
    }
  }

  /**
   * Two-pass dedup (DESIGN.md §8.2): a strongly-consistent recent-window scan
   * first (vector indexes ingest asynchronously; burst saves in one session
   * must still dedup), then the full-corpus vector pass.
   */
  private findSimilarActive(
    ns: Namespace,
    embedding: Float32Array,
    nowIso: string,
  ): { record: MemoryRecord; score: number } | null {
    const windowStart = new Date(this.now() - this.recentWindowSecs * 1000).toISOString();
    const scan = (rows: Row[]): { record: MemoryRecord; score: number } | null => {
      let best: { record: MemoryRecord; score: number } | null = null;
      for (const row of rows) {
        const rec = rowToRecord(row);
        if (!this.sameNamespace(rec.namespace, ns)) continue;
        if (rec.validUntil !== null && rec.validUntil <= nowIso) continue; // expired can't suppress new writes
        const score = cosine(embedding, rec.embedding);
        if (score >= this.dedupThreshold && (best === null || score > best.score)) {
          best = { record: rec, score };
        }
      }
      return best;
    };

    const recent = this.db
      .query<Row, [string]>(
        "SELECT * FROM memories WHERE superseded_by IS NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 500",
      )
      .all(windowStart);
    const pass1 = scan(recent);
    if (pass1) return pass1;

    const all = this.db.query<Row, []>("SELECT * FROM memories WHERE superseded_by IS NULL").all();
    return scan(all);
  }

  private sameNamespace(a: Namespace, b: Namespace): boolean {
    return (
      a.org === b.org &&
      (a.namespace ?? null) === (b.namespace ?? null) &&
      (a.user ?? null) === (b.user ?? null) &&
      (a.project ?? null) === (b.project ?? null)
    );
  }
}
