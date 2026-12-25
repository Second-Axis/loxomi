// Claude sign-in accounts as agent capacity, on whichever machine this host runs:
//   - on this Mac: the store (store.ts), through the broker, which refreshes;
//   - on an SSH machine: the access tokens the Mac delivered into
//     ~/.loxomi/claude-access (remote.ts). A remote host never refreshes: it
//     only reads what the Mac wrote, and drops a token before it expires.
// The routing name is the sign-in id ("signin-…"). Only a fresh access token
// ever reaches an agent, as CLAUDE_CODE_OAUTH_TOKEN.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Account } from "@secondaxis/core";
import { label as slug } from "../accounts";
import { ClaudeSigninError, SIGNIN_ACCOUNT, type RemoteAccessFile } from "./contract";
import type { ClaudeSignins } from "./store";

/** A delivered token is used only while at least this much of it is left (or a quarter of what it had when delivered). */
const REMOTE_MIN_LEFT_MS = 5 * 60_000;

/** A delivered access file, if it is one, with its expiry moved onto this machine's clock. */
export function readDelivered(dir: string, name: string, now = Date.now()): (RemoteAccessFile & { localExpiresAt?: number }) | undefined {
  if (!SIGNIN_ACCOUNT.test(name)) return undefined;
  const path = join(dir, name + ".json");
  let f: RemoteAccessFile, mtime: number;
  try {
    f = JSON.parse(readFileSync(path, "utf8"));
    mtime = statSync(path).mtimeMs;
  } catch { return undefined; }
  if (!f || f.version !== 1 || f.account !== name || typeof f.label !== "string" || typeof f.deliveredAt !== "number") return undefined;
  if (f.state === "resignin") return { version: 1, account: name, label: f.label, state: "resignin", deliveredAt: f.deliveredAt };
  if (f.state !== "ok" || typeof f.accessToken !== "string" || !f.accessToken || typeof f.expiresAt !== "number") return undefined;
  // The file was written moments after deliveredAt (the Mac's clock); its mtime is this machine's clock.
  const skew = Math.abs(mtime - f.deliveredAt) < 24 * 3600_000 ? mtime - f.deliveredAt : 0;
  return { ...f, localExpiresAt: f.expiresAt + skew };
}
function deliveredUsable(f: { localExpiresAt?: number; deliveredAt: number; expiresAt?: number }, now: number) {
  if (f.localExpiresAt === undefined || f.expiresAt === undefined) return false;
  const margin = Math.min(REMOTE_MIN_LEFT_MS, (f.expiresAt - f.deliveredAt) / 4);
  return f.localExpiresAt - now > margin;
}

export type SigninCredential = { token: string; expiresAt: number };
export type SigninNeeded = { account: string; label: string; reason: "resignin" | "unavailable" | "not_delivered" };

export class ClaudeSigninSource {
  constructor(
    /** This Mac's store, or undefined on a machine with none. */
    readonly store: ClaudeSignins | undefined,
    /** Where the Mac delivers access tokens on an SSH machine. */
    readonly deliveredDir: string,
    private now: () => number = Date.now,
  ) {}

  private delivered(): string[] {
    try { return readdirSync(this.deliveredDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => SIGNIN_ACCOUNT.test(n)); }
    catch { return []; }
  }
  private tags(label: string) {
    try { return [slug(label.replace(/\s+/g, "-").slice(0, 40))]; } catch { return []; }
  }

  /** The name its owner gave this sign-in. */
  labelOf(name: string): string | undefined {
    return this.store?.list().find((v) => v.id === name)?.label ?? readDelivered(this.deliveredDir, name, this.now())?.label;
  }

  /** Agent capacity: every sign-in an agent turn can use now. Never refreshes, never decrypts. */
  accounts(): Account[] {
    const out: Account[] = [];
    const local = new Set<string>();
    for (const v of this.store?.list() ?? []) {
      local.add(v.id);
      if (this.store!.usable(v.id)) out.push({ provider: "claude", name: v.id, tags: this.tags(v.label) });
    }
    const now = this.now();
    for (const name of this.delivered()) {
      if (local.has(name)) continue;
      const f = readDelivered(this.deliveredDir, name, now);
      if (f && f.state === "ok" && deliveredUsable(f, now)) out.push({ provider: "claude", name, tags: this.tags(f.label) });
    }
    return out;
  }

  /** Sign-ins that exist here but cannot serve a turn, for the "sign in again" state and turn errors. */
  needed(): SigninNeeded[] {
    const out: SigninNeeded[] = [];
    const local = new Set<string>();
    for (const v of this.store?.list() ?? []) {
      local.add(v.id);
      if (v.state === "resignin") out.push({ account: v.id, label: v.label, reason: "resignin" });
      else if (!this.store!.usable(v.id)) out.push({ account: v.id, label: v.label, reason: "unavailable" });
    }
    const now = this.now();
    for (const name of this.delivered()) {
      if (local.has(name)) continue;
      const f = readDelivered(this.deliveredDir, name, now);
      if (!f) continue;
      if (f.state === "resignin") out.push({ account: name, label: f.label, reason: "resignin" });
      else if (!deliveredUsable(f, now)) out.push({ account: name, label: f.label, reason: "not_delivered" });
    }
    return out;
  }

  /** The access token for one turn, or undefined when this account cannot serve one now. */
  async credential(name: string): Promise<SigninCredential | undefined> {
    if (!SIGNIN_ACCOUNT.test(name)) return undefined;
    if (this.store?.get(name)) {
      try {
        const a = await this.store.access(name);
        return { token: a.accessToken, expiresAt: a.expiresAt };
      } catch (e) {
        if (e instanceof ClaudeSigninError) return undefined;
        throw e;
      }
    }
    const now = this.now();
    const f = readDelivered(this.deliveredDir, name, now);
    if (!f || f.state !== "ok" || !deliveredUsable(f, now)) return undefined;
    return { token: f.accessToken!, expiresAt: f.localExpiresAt! };
  }
}

/** The fixed sentence a turn reports when Claude capacity is missing because a sign-in needs attention. */
export function signinNeededMessage(needed: SigninNeeded[]): string | undefined {
  if (!needed.length) return undefined;
  const names = needed.map((n) => "\"" + n.label + "\"").join(", ");
  if (needed.every((n) => n.reason === "not_delivered"))
    return "Claude sign-in " + names + " has not reached this machine. Connect it from LM on your Mac.";
  return "Claude sign-in " + names + " needs you to sign in again: Settings → Accounts → Sign in again.";
}
