// The owner's remote binding: which Google identity may act as this host's
// owner from the hosted site. Nothing here trusts the relay or the browser.
//
// 1. A verified Google identity explicitly asks ({op:"owner-request"}). That
//    records a pending request (owner-pending.json) carrying an unguessable
//    single-use handle that never leaves the Mac, plus a 6-digit display code.
//    At most 3 requests, one per Google subject; a repeat returns the same
//    request, and nobody's request is ever replaced by another identity.
// 2. The owner approves one request in LOCAL Settings on the Mac (the
//    owner-authenticated :3410 bridge). Approval names the handle plus the
//    email and workspace the screen showed; all three are rechecked
//    atomically under a lock, and the handle works once.
// 3. Owner authority needs a verified token whose sub AND email match the
//    binding, unexpired, for a workspace the binding lists. The binding file is
//    re-read on every check, so revoke and expiry apply immediately.
//
// STABLE (#1770 v1.3): file names, field names, error codes.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Identity } from "./google";
import { remoteDir } from "./host";

export const PENDING_TTL_MS = 10 * 60_000;
export const BINDING_TTL_MS = 30 * 24 * 3_600_000;
/** At most this many requests wait at once, one per Google subject. */
export const PENDING_MAX = 3;

export interface OwnerBinding { version: 1; sub: string; email: string; hd: string; workspaces: string[]; approvedAt: number; expiresAt: number }
export interface PendingRequest { handle: string; sub: string; email: string; hd: string; workspace: string; at: number; expiresAt: number }
export interface OwnerPendingFile { version: 1; requests: PendingRequest[] }
export interface PendingView { handle: string; email: string; workspace: string; at: number; expiresAt: number; check: string }
export interface OwnerState {
  binding: { email: string; approvedAt: number; expiresAt: number } | null;
  pending: PendingView[];
}
/** What the requester sees: never the handle. */
export interface OwnerRequestReceipt { at: number; expiresAt: number; check: string }
export class OwnerError extends Error { constructor(public status: number, public code: string, msg: string) { super(msg); } }

/** Display-only code shown on both screens: the first 20 bits of SHA-256(handle), mod 10^6, zero-padded. Never accepted as approval. */
export function checkCode(handle: string): string {
  const d = createHash("sha256").update(handle).digest();
  return String(((d[0]! << 12) | (d[1]! << 4) | (d[2]! >> 4)) % 1_000_000).padStart(6, "0");
}

const files = (dir: string) => ({ binding: join(dir, "owner.json"), pending: join(dir, "owner-pending.json"), lock: join(dir, "owner.lock") });
const WS = /^[0-9a-f]{64}$/;

/** A 0600 regular file owned by this user, or undefined when absent. Anything else is refused. */
function readPrivate<T>(path: string): T | undefined {
  let st;
  try { st = statSync(path, { throwIfNoEntry: false }); } catch { return undefined; }
  if (!st) return undefined;
  if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.() || st.size > 65_536)
    throw new OwnerError(500, "owner_file_unsafe", "The remote owner file must be a 0600 file owned by you.");
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
function writePrivate(path: string, value: unknown) {
  const tmp = path + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(value) + "\n"); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
function withLock<T>(dir: string, fn: () => T): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { lock } = files(dir);
  let fd: number;
  try { fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch {
    // A lock older than 10 s is from a crashed writer.
    const st = statSync(lock, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > 10_000) { rmSync(lock, { force: true }); return withLock(dir, fn); }
    throw new OwnerError(409, "busy", "Another remote owner change is in progress. Try again.");
  }
  try { return fn(); } finally { closeSync(fd); rmSync(lock, { force: true }); }
}
const validBinding = (b: OwnerBinding | undefined, now: number): b is OwnerBinding =>
  !!b && b.version === 1 && typeof b.sub === "string" && typeof b.email === "string" && Array.isArray(b.workspaces) &&
  typeof b.expiresAt === "number" && now < b.expiresAt;
const validRequest = (r: PendingRequest | undefined, now: number): r is PendingRequest =>
  !!r && typeof r.handle === "string" && r.handle.length >= 32 && typeof r.sub === "string" && typeof r.email === "string" &&
  typeof r.workspace === "string" && typeof r.expiresAt === "number" && now < r.expiresAt;
/** The unexpired requests. A malformed file reads as none; an unsafe one throws. */
function readRequests(dir: string, now: number): PendingRequest[] {
  const f = readPrivate<OwnerPendingFile>(files(dir).pending);
  if (!f || f.version !== 1 || !Array.isArray(f.requests)) return [];
  return f.requests.filter(r => validRequest(r, now));
}
function writeRequests(dir: string, requests: PendingRequest[]) {
  const { pending } = files(dir);
  if (requests.length === 0) rmSync(pending, { force: true });
  else writePrivate(pending, { version: 1, requests } satisfies OwnerPendingFile);
}
const view = (r: PendingRequest): PendingView => ({ handle: r.handle, email: r.email, workspace: r.workspace, at: r.at, expiresAt: r.expiresAt, check: checkCode(r.handle) });
const receipt = (r: PendingRequest): OwnerRequestReceipt => ({ at: r.at, expiresAt: r.expiresAt, check: checkCode(r.handle) });

/** Owner authority for one verified identity and workspace, re-read from disk on every call. */
export function isOwner(identity: Identity, workspace: string, dir = remoteDir(), now = Date.now()): boolean {
  return ownerBinding(identity, workspace, dir, now) !== null;
}

/** The binding this identity holds for this workspace, or null. Any read problem is null. */
export function ownerBinding(identity: Identity, workspace: string, dir = remoteDir(), now = Date.now()): OwnerBinding | null {
  let b: OwnerBinding | undefined;
  try { b = readPrivate<OwnerBinding>(files(dir).binding); } catch { return null; }
  return validBinding(b, now) && b.sub === identity.sub && b.email === identity.email && b.workspaces.includes(workspace) ? b : null;
}

/**
 * {op:"owner-request"} from a verified identity that isn't the bound owner. Creates its request, or
 * returns the one it already has. Never replaces another identity's request; full → 429. Grants nothing.
 * The same subject asking for another workspace (or under a changed email) replaces only its own request.
 */
export function requestOwner(identity: Identity, workspace: string, dir = remoteDir(), now = Date.now()): OwnerRequestReceipt {
  if (!WS.test(workspace)) throw new OwnerError(400, "invalid", "Unknown workspace.");
  return withLock(dir, () => {
    const live = readRequests(dir, now);
    const mine = live.find(r => r.sub === identity.sub);
    if (mine && mine.email === identity.email && mine.workspace === workspace) return receipt(mine);
    const others = live.filter(r => r.sub !== identity.sub);
    if (others.length >= PENDING_MAX) throw new OwnerError(429, "too_many_requests", "Too many requests are waiting on this Mac.");
    const r: PendingRequest = {
      handle: randomBytes(32).toString("base64url"), sub: identity.sub, email: identity.email, hd: identity.hd,
      workspace, at: now, expiresAt: now + PENDING_TTL_MS,
    };
    writeRequests(dir, [...others, r]);
    return receipt(r);
  });
}

/** This identity's own unexpired request for this workspace (for session's owner:"pending"), or null. */
export function pendingFor(identity: Identity, workspace: string, dir = remoteDir(), now = Date.now()): OwnerRequestReceipt | null {
  let live: PendingRequest[];
  try { live = readRequests(dir, now); } catch { return null; }
  const r = live.find(x => x.sub === identity.sub && x.email === identity.email && x.workspace === workspace);
  return r ? receipt(r) : null;
}

/** For the local Settings screen ({op:"remote-owner"}). Handles are shown only to the local owner. Without a workspace: every request. */
export function ownerState(workspace?: string, dir = remoteDir(), now = Date.now()): OwnerState {
  const b = readPrivate<OwnerBinding>(files(dir).binding);
  const live = readRequests(dir, now);
  return {
    binding: validBinding(b, now) && (workspace === undefined || b.workspaces.includes(workspace))
      ? { email: b.email, approvedAt: b.approvedAt, expiresAt: b.expiresAt } : null,
    pending: live.filter(r => workspace === undefined || r.workspace === workspace).map(view),
  };
}

/** {op:"remote-owner-approve", handle, email, workspace} from the local owner session. Single use, atomic. Binds exactly that request's identity. */
export function approveOwner(input: { handle: unknown; email: unknown; workspace: unknown }, dir = remoteDir(), now = Date.now()): OwnerState["binding"] {
  if (typeof input.handle !== "string" || typeof input.email !== "string" || typeof input.workspace !== "string" || !WS.test(input.workspace))
    throw new OwnerError(400, "invalid", "Approve the sign-in shown on this screen.");
  return withLock(dir, () => {
    const { binding } = files(dir);
    const f = readPrivate<OwnerPendingFile>(files(dir).pending);
    const all = f && f.version === 1 && Array.isArray(f.requests) ? f.requests : [];
    const p = all.find(r => r && r.handle === input.handle);
    if (!p || p.email !== input.email || p.workspace !== input.workspace)
      throw new OwnerError(409, "pending_changed", "That sign-in request changed. Check the request on screen and approve again.");
    const rest = all.filter(r => r !== p && validRequest(r, now));
    if (now >= p.expiresAt) {
      writeRequests(dir, rest);
      throw new OwnerError(410, "pending_expired", "That sign-in request expired. Ask again from the hosted site.");
    }
    const b: OwnerBinding = { version: 1, sub: p.sub, email: p.email, hd: p.hd, workspaces: [p.workspace], approvedAt: now, expiresAt: now + BINDING_TTL_MS };
    writePrivate(binding, b);
    writeRequests(dir, rest);
    return { email: b.email, approvedAt: b.approvedAt, expiresAt: b.expiresAt };
  });
}

/** {op:"remote-owner-revoke"}: removes the binding and every pending request. Open streams end within one check. */
export function revokeOwner(dir = remoteDir()): { binding: null } {
  return withLock(dir, () => {
    const { pending, binding } = files(dir);
    rmSync(binding, { force: true });
    rmSync(pending, { force: true });
    return { binding: null };
  });
}
