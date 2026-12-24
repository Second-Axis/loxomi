// A teammate's own Claude sign-ins (task 453). The same login, sealed record, broker and usage read as the owner's
// (login.ts, store.ts, usage.ts), in a separate store per teammate under the Factory's private team directory:
//   <root>/<teammate>/signin-….json   the sealed sign-in, without the account's email or id;
//   <root>/<teammate>/home-<id>/      Claude Code's config directory for that account's turns.
// They are never in ~/.loxomi/claude-signins, so the owner's agents, `lm accounts` and the delivery to SSH machines
// (remote.ts) don't know them. One store per teammate also keeps names, waiting sign-ins and ids apart: nobody can
// reach another person's by id. Who holds a sign-in, and whether it may run, is teamCredentials.ts's record.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { privateDir } from "../accounts";
import { ClaudeSigninError, SIGNIN_ACCOUNT, type ClaudeSigninGrant } from "./contract";
import { ClaudeLogins } from "./login";
import { ClaudeSignins, type ClaudeSigninsOptions } from "./store";

export type MemberSigninsOptions = Omit<ClaudeSigninsOptions, "anonymous" | "newId">;
type Save = (member: string, store: ClaudeSignins, input: { label: string; grant: ClaudeSigninGrant; replace?: string }) => Promise<{ id: string }>;

const MEMBER_DIR = /^m-[0-9a-f]{32}$/;

export class MemberSignins {
  private stores = new Map<string, ClaudeSignins>();
  private flows = new Map<string, ClaudeLogins>();
  /** `live`: the sign-in still has a holder. sweep() deletes any that has none. */
  constructor(readonly root: string, private o: MemberSigninsOptions, private save: Save, private live: (id: string) => boolean) {}

  private dir(member: string) {
    return "m-" + createHash("sha256").update(member).digest("hex").slice(0, 32);
  }
  private open(dir: string) {
    let store = this.stores.get(dir);
    if (!store) this.stores.set(dir, store = new ClaudeSignins(join(this.root, dir), { ...this.o, anonymous: true }));
    return store;
  }
  /** One teammate's store. `member` is the principal key ("user:…"). */
  store(member: string) { return this.open(this.dir(member)); }
  /** One teammate's sign-in flow: one at a time per person, and only their own ids. */
  logins(member: string) {
    let flow = this.flows.get(member);
    if (!flow) this.flows.set(member, flow = new ClaudeLogins(this.store(member), {
      ...(this.o.fetch ? { fetch: this.o.fetch } : {}), save: (input) => this.save(member, this.store(member), input) }));
    return flow;
  }
  /** Claude Code's private config directory for one account. */
  home(member: string, id: string) {
    privateDir(this.root);
    privateDir(this.store(member).root);
    return privateDir(join(this.store(member).root, "home-" + id));
  }

  private async drop(store: ClaudeSignins, id: string) {
    try { await store.remove(id); } catch (e) {
      if (!(e instanceof ClaudeSigninError) || e.code !== "not_found") throw e;
    }
    rmSync(join(store.root, "home-" + id), { recursive: true, force: true });
  }
  /** Deletes one sign-in: the sealed record, its key, its usage and its config directory. */
  remove(member: string, id: string) { return this.drop(this.store(member), id); }

  private all(): ClaudeSignins[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).filter((d) => MEMBER_DIR.test(d)).map((d) => this.open(d));
  }
  /** Finishes any deletion a crash or a busy lock left behind: a sign-in without a holder is never kept. */
  async sweep() {
    for (const store of this.all()) {
      const ids = new Set(existsSync(store.root) ? readdirSync(store.root).flatMap((f) => {
        const id = /^(?:home-)?(signin-[0-9a-f]{16})(?:\.json)?$/.exec(f)?.[1];
        return id && SIGNIN_ACCOUNT.test(id) ? [id] : [];
      }) : []);
      for (const id of ids) if (!this.live(id)) await this.drop(store, id).catch(() => { /* the next pass */ });
    }
  }

  // The background refresher's two steps (store.ts startRefresher), over every teammate's sign-ins.
  async refreshDue() {
    await this.sweep();
    for (const store of this.all()) await store.refreshDue();
  }
  readonly usage = { pollDue: async () => { for (const store of this.all()) await store.usage.pollDue(); } };
}
