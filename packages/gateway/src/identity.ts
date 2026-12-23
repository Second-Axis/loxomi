// Identity on the org plane (org server phase 1): the registry of an org's
// users, each holding a personal bearer token. A token — never a typed name —
// is what resolves to a principal, so a join verified here cannot impersonate
// by name collision.
//
// Tokens are stored as SHA-256 hashes: the registry can verify a presented
// token but never re-reveal one. The optional persistence is a plain JSON
// snapshot; phase 5 moves it to SQLite with the plane's other durable state.

import type { VerifiedIdentity } from "@secondaxis/core";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type OrgRole = "admin" | "member";

interface OrgUserRecord {
  id: string;
  name?: string;
  role: OrgRole;
  tokenHash: string;
  createdAt: string;
  revoked?: boolean;
  /** Phase 2: contracts, skills, pins synced from the user's CLI. */
  profile?: Record<string, unknown>;
}

/** What listUsers exposes — everything except the token hash. */
export interface OrgUser {
  id: string;
  name?: string;
  role: OrgRole;
  createdAt: string;
  revoked: boolean;
}

export interface IdentityRegistryOpts {
  org: string;
  /** JSON snapshot path; absent → in-memory only. */
  persistPath?: string;
  now?: () => number;
  /** Which user ids may be enrolled. Defaults to the org id charset below;
   *  a narrower or wider rule belongs to the caller that owns the ids. */
  validId?: (id: string) => boolean;
}

const defaultValidId = (id: string) => id !== "" && !/[^a-zA-Z0-9._@-]/.test(id);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export class IdentityRegistry {
  readonly org: string;
  private users = new Map<string, OrgUserRecord>();
  private byHash = new Map<string, string>(); // tokenHash -> user id
  private now: () => number;

  constructor(private opts: IdentityRegistryOpts) {
    this.org = opts.org;
    this.now = opts.now ?? Date.now;
    if (opts.persistPath) this.load(opts.persistPath);
  }

  /** Enroll a user and mint their token. The raw token is returned exactly
   *  once — only its hash survives here. */
  addUser(id: string, o: { name?: string; role?: OrgRole } = {}): { user: OrgUser; token: string } {
    if (!(this.opts.validId ?? defaultValidId)(id)) throw new Error(`identity: invalid user id '${id}'`);
    const existing = this.users.get(id);
    if (existing && !existing.revoked) throw new Error(`identity: user '${id}' already enrolled`);
    const token = `sau_${randomBytes(24).toString("base64url")}`;
    const record: OrgUserRecord = {
      id,
      ...(o.name !== undefined ? { name: o.name } : {}),
      role: o.role ?? "member",
      tokenHash: sha256(token),
      createdAt: new Date(this.now()).toISOString(),
      ...(existing?.profile ? { profile: existing.profile } : {}),
    };
    if (existing) this.byHash.delete(existing.tokenHash);
    this.users.set(id, record);
    this.byHash.set(record.tokenHash, id);
    this.save();
    return { user: this.publicOf(record), token };
  }

  /** Replace a user's token (lost laptop, rotation). Old token dies now. */
  reissueToken(id: string): { user: OrgUser; token: string } {
    const record = this.users.get(id);
    if (!record) throw new Error(`identity: no user '${id}'`);
    this.byHash.delete(record.tokenHash);
    const token = `sau_${randomBytes(24).toString("base64url")}`;
    record.tokenHash = sha256(token);
    record.revoked = false;
    this.byHash.set(record.tokenHash, id);
    this.save();
    return { user: this.publicOf(record), token };
  }

  revoke(id: string): void {
    const record = this.users.get(id);
    if (!record) throw new Error(`identity: no user '${id}'`);
    record.revoked = true;
    this.save();
  }

  verify(token: string): VerifiedIdentity | null {
    const id = this.byHash.get(sha256(token));
    if (id === undefined) return null;
    const record = this.users.get(id);
    if (!record || record.revoked) return null;
    return {
      principal: { kind: "user", id: record.id, ...(record.name !== undefined ? { name: record.name } : {}) },
      org: this.org,
      role: record.role,
    };
  }

  listUsers(): OrgUser[] {
    return [...this.users.values()].map((r) => this.publicOf(r));
  }

  /** Enrolled and not revoked — the membership test org-owned mounts use. */
  isActiveUser(id: string): boolean {
    const record = this.users.get(id);
    return record !== undefined && record.revoked !== true;
  }

  /** The user's synced personal layer: contracts now, skills/pins later.
   *  Replaced whole — the CLI owns the source of truth and pushes it. */
  setProfile(id: string, profile: Record<string, unknown>): void {
    const record = this.users.get(id);
    if (!record) throw new Error(`identity: no user '${id}'`);
    record.profile = profile;
    this.save();
  }

  profileOf(id: string): Record<string, unknown> | undefined {
    return this.users.get(id)?.profile;
  }

  private publicOf(r: OrgUserRecord): OrgUser {
    return {
      id: r.id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      role: r.role,
      createdAt: r.createdAt,
      revoked: r.revoked === true,
    };
  }

  private load(path: string): void {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return; // first boot — nothing persisted yet
    }
    const snapshot = JSON.parse(raw) as { org?: string; users?: OrgUserRecord[] };
    if (snapshot.org !== undefined && snapshot.org !== this.org) {
      throw new Error(`identity: ${path} belongs to org '${snapshot.org}', this registry is '${this.org}'`);
    }
    for (const r of snapshot.users ?? []) {
      this.users.set(r.id, r);
      this.byHash.set(r.tokenHash, r.id);
    }
  }

  private save(): void {
    if (!this.opts.persistPath) return;
    mkdirSync(dirname(this.opts.persistPath), { recursive: true });
    writeFileSync(
      this.opts.persistPath,
      JSON.stringify({ org: this.org, users: [...this.users.values()] }, null, 2),
      { mode: 0o600 },
    );
  }
}
