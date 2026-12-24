// The capability broker (DESIGN.md §6): capabilities are owned by principals,
// never by sessions. Approvals route to owners and only owners (or
// delegation-grant holders) can resolve them. Grants are durable records —
// and with a persistPath, durable across restarts: a pending approval waits
// out a server reboot, and a consumed once-grant stays consumed.

import { Database } from "bun:sqlite";
import type {
  ApprovalRequest,
  Grant,
  GrantScope,
  Principal,
  SessionRole,
} from "../types";
import { principalKey } from "../types";
import { makeIdGen, type IdGen } from "../ids";

export interface BrokerOpts {
  now?: () => number;
  random?: () => number;
  /** SQLite file backing capabilities, grants, and approvals. Absent →
   *  in-memory only (solo/test behavior, unchanged). */
  persistPath?: string;
}

export type BrokerDecision =
  | { kind: "proceed"; executedAs: Principal; authorizedBy: string | "self" }
  | { kind: "pending"; approval: ApprovalRequest }
  | { kind: "denied"; reason: string };

export class CapabilityBroker {
  private capabilities = new Map<string, Principal>(); // capability -> owner
  private grants = new Map<string, Grant>();
  private approvals = new Map<string, ApprovalRequest>();
  private ids: IdGen;
  private now: () => number;
  private db: Database | null = null;

  constructor(opts: BrokerOpts = {}) {
    this.now = opts.now ?? Date.now;
    this.ids = makeIdGen({ now: this.now, ...(opts.random ? { random: opts.random } : {}) });
    if (opts.persistPath) {
      this.db = new Database(opts.persistPath, { create: true });
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS capabilities (name TEXT PRIMARY KEY, owner TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
      for (const row of this.db.query<{ name: string; owner: string }, []>("SELECT name, owner FROM capabilities").all()) {
        this.capabilities.set(row.name, JSON.parse(row.owner) as Principal);
      }
      for (const row of this.db.query<{ data: string }, []>("SELECT data FROM grants").all()) {
        const g = JSON.parse(row.data) as Grant;
        this.grants.set(g.id, g);
      }
      for (const row of this.db.query<{ data: string }, []>("SELECT data FROM approvals").all()) {
        const a = JSON.parse(row.data) as ApprovalRequest;
        this.approvals.set(a.id, a);
      }
    }
  }

  private saveGrant(g: Grant): void {
    this.db?.query("INSERT OR REPLACE INTO grants (id, data) VALUES (?, ?)").run(g.id, JSON.stringify(g));
  }

  private saveApproval(a: ApprovalRequest): void {
    this.db?.query("INSERT OR REPLACE INTO approvals (id, data) VALUES (?, ?)").run(a.id, JSON.stringify(a));
  }

  registerCapability(name: string, owner: Principal): void {
    this.capabilities.set(name, owner);
    this.db?.query("INSERT OR REPLACE INTO capabilities (name, owner) VALUES (?, ?)").run(name, JSON.stringify(owner));
  }

  ownerOf(name: string): Principal | undefined {
    return this.capabilities.get(name);
  }

  /**
   * Request use of a capability. Self-use by the owner proceeds; anyone else
   * needs a live grant or a pending approval routed to the owner.
   */
  request(
    capability: string,
    requester: Principal,
    sessionId: string,
    toolCall: { tool: string; input: unknown; intent?: string },
    /** A request that still waits for the same action. It is used again instead of a second one. */
    waiting?: ApprovalRequest,
  ): BrokerDecision {
    const owner = this.capabilities.get(capability);
    if (!owner) return { kind: "denied", reason: `unknown capability ${capability}` };

    if (principalKey(owner) === principalKey(requester)) {
      return { kind: "proceed", executedAs: owner, authorizedBy: "self" };
    }
    // Agents act with their principal's authority (onBehalfOf lineage).
    if (requester.kind === "agent" && requester.onBehalfOf) {
      if (principalKey(owner) === `user:${requester.onBehalfOf}`) {
        return { kind: "proceed", executedAs: owner, authorizedBy: "self" };
      }
    }

    const grant = this.liveGrantFor(capability, requester, sessionId);
    if (grant) {
      if (grant.scope === "once") {
        grant.consumedAt = new Date(this.now()).toISOString();
        this.saveGrant(grant); // consumed survives a restart — never spendable twice
      }
      return { kind: "proceed", executedAs: owner, authorizedBy: grant.id };
    }

    if (waiting && !waiting.resolution && waiting.capability === capability) return { kind: "pending", approval: waiting };
    const approval: ApprovalRequest = {
      id: this.ids.next(),
      sessionId,
      capability,
      owner,
      requester,
      toolCall,
    };
    this.approvals.set(approval.id, approval);
    this.saveApproval(approval); // a pending approval waits out a reboot
    return { kind: "pending", approval };
  }

  /**
   * Park a policy confirmation: an "ask" rule matched, so a human must OK
   * this exact call before it runs — even the requester's own. Unlike a
   * capability approval, resolving one mints NO grant: the confirmation
   * covers a single execution and the next matching call asks again.
   */
  requestConfirmation(
    label: string,
    approver: Principal,
    requester: Principal,
    sessionId: string,
    toolCall: { tool: string; input: unknown; intent?: string },
  ): ApprovalRequest {
    const approval: ApprovalRequest = {
      id: this.ids.next(),
      confirmation: true,
      sessionId,
      capability: label,
      owner: approver,
      requester,
      toolCall,
    };
    this.approvals.set(approval.id, approval);
    this.saveApproval(approval);
    return approval;
  }

  /**
   * Resolve a pending approval. ONLY the capability owner (or a principal
   * holding a standing delegation grant for it) may resolve — a viewer or an
   * unrelated driver is rejected regardless of session access.
   */
  resolve(
    approvalId: string,
    resolver: Principal,
    resolution: "approved" | "denied",
    grantScope: GrantScope = "once",
  ): Grant | null {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new Error(`broker: unknown approval ${approvalId}`);
    if (approval.resolution) throw new Error("broker: approval already resolved");

    const isOwner = principalKey(approval.owner) === principalKey(resolver);
    const isDelegate = this.liveGrantFor(approval.capability, resolver, approval.sessionId) !== null;
    if (!isOwner && !isDelegate) {
      throw new Error(
        `broker: ${principalKey(resolver)} cannot resolve an approval owned by ${principalKey(approval.owner)}`,
      );
    }

    approval.resolvedBy = resolver;
    approval.resolution = resolution;
    this.saveApproval(approval);
    if (resolution === "denied") return null;
    // A confirmation authorizes one execution and nothing beyond it. A call that went on without the
    // answer gets it for exactly its action, so "once" leaves no grant that another call could spend.
    if (approval.confirmation || (approval.parked && grantScope === "once")) return null;

    approval.grantScope = grantScope;
    this.saveApproval(approval);
    return this.grant(approval.capability, approval.owner, approval.requester, grantScope, approval.sessionId);
  }

  /** Close a request that can no longer have any effect. Nobody decided it: it reads as denied by the host. */
  close(approvalId: string, by: Principal & { kind: "system" }): void {
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.resolution) return;
    approval.resolvedBy = by;
    approval.resolution = "denied";
    this.saveApproval(approval);
  }

  /** Whether the call that made this request went on without the answer. */
  park(approvalId: string, parked: boolean): void {
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.resolution || !!approval.parked === parked) return;
    if (parked) approval.parked = true;
    else delete approval.parked;
    this.saveApproval(approval);
  }

  grant(
    capability: string,
    owner: Principal,
    grantee: Principal,
    scope: GrantScope,
    sessionId?: string,
    expiresAt?: string,
  ): Grant {
    const registeredOwner = this.capabilities.get(capability);
    if (!registeredOwner || principalKey(registeredOwner) !== principalKey(owner)) {
      throw new Error("broker: only the capability owner can grant it");
    }
    const g: Grant = {
      id: this.ids.next(),
      capability,
      owner,
      grantee,
      scope,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    this.grants.set(g.id, g);
    this.saveGrant(g);
    return g;
  }

  revoke(grantId: string, revoker: Principal): void {
    const g = this.grants.get(grantId);
    if (!g) throw new Error(`broker: unknown grant ${grantId}`);
    if (principalKey(g.owner) !== principalKey(revoker)) {
      throw new Error("broker: only the grant owner can revoke it");
    }
    g.revokedAt = new Date(this.now()).toISOString();
    this.saveGrant(g);
  }

  pendingFor(owner: Principal): ApprovalRequest[] {
    return [...this.approvals.values()].filter(
      (a) => !a.resolution && principalKey(a.owner) === principalKey(owner),
    );
  }

  getApproval(id: string): ApprovalRequest | undefined {
    return this.approvals.get(id);
  }

  private liveGrantFor(capability: string, grantee: Principal, sessionId: string): Grant | null {
    const nowIso = new Date(this.now()).toISOString();
    for (const g of this.grants.values()) {
      if (g.capability !== capability) continue;
      if (principalKey(g.grantee) !== principalKey(grantee)) continue;
      if (g.revokedAt) continue;
      if (g.consumedAt) continue;
      if (g.expiresAt && g.expiresAt <= nowIso) continue;
      if (g.scope === "session" && g.sessionId !== sessionId) continue;
      if (g.scope === "once" && g.sessionId !== undefined && g.sessionId !== sessionId) continue;
      return g;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session-level role authorization (DESIGN.md §5.3). Kept beside the broker so
// the authz matrix test (TESTING.md layer 2) covers both in one place.

export type SessionAction =
  | "chat"
  | "steer"
  | "fork"
  | "stop"
  | "invite"
  | "change-sharing"
  | "view";

const ROLE_ACTIONS: Record<SessionRole, ReadonlySet<SessionAction>> = {
  owner: new Set(["chat", "steer", "fork", "stop", "invite", "change-sharing", "view"]),
  driver: new Set(["chat", "steer", "fork", "view"]),
  viewer: new Set(["view"]),
};

export function roleAllows(role: SessionRole | null, action: SessionAction): boolean {
  if (role === null) return false; // non-members can do nothing, including view
  return ROLE_ACTIONS[role].has(action);
}
