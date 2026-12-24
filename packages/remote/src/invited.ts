// Sign-in without a Google Workspace domain. google.ts has already verified the token; this
// admits only accounts somebody on this machine chose:
//   - the owner: the account bound in owner.json, or the owner email set with remote access
//     (that one may only ask; the binding still needs approval on this machine);
//   - a teammate: an active member of a Factory in that workspace (Settings › Teammates).
// Everyone else gets NotInvited. The relay keeps no list: it asks the connector, which runs this.
import { NotInvited, type Identity } from "./google";
import { remoteDir } from "./host";
import { isEmailId, plainId } from "./memberid";
import { isOwner } from "./owner";
import type { OwnerDispatch } from "./ownerBridge";

export const NOT_INVITED = "This Google account isn't invited here. Ask the owner to add it in Settings › Teammates.";

export function invitedOnly(o: { verify: (idToken: string) => Promise<Identity>; ownerEmail: string; teammates: (workspace: string, email: string) => Promise<boolean>; ownerDir?: string }) {
  const ownerEmail = o.ownerEmail.toLowerCase();
  return async (idToken: string, workspace: string): Promise<Identity> => {
    const who = await o.verify(idToken);
    if (who.email === ownerEmail || isOwner(who, workspace, o.ownerDir ?? remoteDir())) return who;
    if (await o.teammates(workspace, who.email)) return who;
    throw new NotInvited(NOT_INVITED);
  };
}

/**
 * Looks a teammate up on the host, through the console's own dispatch. A known teammate is
 * remembered for ttlMs; an unknown one is looked up again at most every missMs, so an invitation
 * works at once and strangers can't flood the host. A host that can't answer throws (503, not 403).
 */
export function hostTeammates(dispatch: OwnerDispatch, o: { ttlMs?: number; missMs?: number; now?: () => number } = {}) {
  const now = o.now ?? Date.now, ttl = o.ttlMs ?? 15_000, miss = o.missMs ?? 2_000;
  const known = new Map<string, { at: number; emails: ReadonlySet<string> }>();
  const loading = new Map<string, Promise<ReadonlySet<string>>>();
  async function load(workspace: string): Promise<ReadonlySet<string>> {
    const ask = async (body: Record<string, unknown>) => {
      const r = await dispatch(body, workspace, AbortSignal.timeout(10_000));
      if (!r.ok) throw new Error("teammates unavailable");
      return await r.json() as { factories?: { id?: unknown }[]; members?: { principal?: unknown; status?: unknown }[] };
    };
    const emails = new Set<string>();
    for (const f of (await ask({ op: "factories" })).factories ?? []) {
      if (typeof f.id !== "string") continue;
      for (const m of (await ask({ op: "team", factory: f.id, passive: true })).members ?? []) {
        const id = m.status === "active" && typeof m.principal === "string" ? plainId(m.principal) : null;
        if (id && isEmailId(id)) emails.add(id);
      }
    }
    known.set(workspace, { at: now(), emails });
    return emails;
  }
  return async (workspace: string, email: string): Promise<boolean> => {
    const k = known.get(workspace), age = k ? now() - k.at : Infinity;
    if (k && age < (k.emails.has(email) ? ttl : miss)) return k.emails.has(email);
    let p = loading.get(workspace);
    if (!p) { p = load(workspace).finally(() => loading.delete(workspace)); loading.set(workspace, p); }
    return (await p).has(email);
  };
}
