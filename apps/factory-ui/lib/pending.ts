// Outgoing chat messages the host hasn't picked up yet (#745). They live only in the browser,
// keyed by requestKey (#648), and never enter the ledger store. A pending entry leaves when the real
// message.user carrying the same key arrives, never by matching text, so identical sends stay two.
import type { Attachment, Entry, FileAttachment, FileMeta } from "./protocol";
import { chatScope } from "./chat-memory";

// sending: on its way. waiting: the host acked it. failed: delivery is uncertain (5xx including 503
// inbox_unknown, a timeout, a lost ack): the host may hold it, so Retry resends the same payload under
// the same key and the host replays its ack, never a second turn. dropped: it will never run, because
// the host said so (message.dropped, 409 request_dropped) or the send was refused before anything was
// taken (any other 4xx, or the bridge refusing it), so only an explicit Resend with a NEW key sends it
// again. A "removed" input simply goes away. (#648, #745 rules 1-5, #682 r147/r148.)
// "failed" needs a host that replays acks by requestKey. An older host ignores the key, so a retry
// could run the message twice: there an uncertain outcome is "dropped" with unconfirmedText, and
// sending it again is the user's explicit Resend (#1261 rev 19). checking: an uncertain outcome while
// this chat's listing is still in flight, so whether the host replays acks is not known yet: no Retry,
// no Resend. The answer turns it into waiting (the host lists its key), failed (the host replays acks)
// or the unconfirmed drop (no answer) (#1261 rev 25). A 429 is the host refusing for now: "failed"
// with busyText on any host, since nothing was taken.
export type PendingState = "sending" | "waiting" | "checking" | "failed" | "dropped";
export type Pending = {
  key: string; text: string; images: Attachment[]; state: PendingState; error?: string;
  files?: FileAttachment[];  // other files (#1607), their bytes kept in memory for the same-key Retry
  placeholders?: number;   // images listed by the host after a reload: metadata only, bytes not kept
  listedFiles?: FileMeta[]; // files listed by the host after a reload: names and sizes, bytes not kept
  fileError?: number;      // the index of the file a host refusal named (#1607: by index, never by name)
  refused?: true;          // a definite refusal that sending the same again can't fix: no Resend
  awaiting?: true;         // listed as "awaiting_attachment" (#1631): the host waits for this send's images
  expiresAt?: string;      // when the host cancels an awaiting send by itself (ISO)
  imagesUnknown?: true;    // listed with images of unknown count (a record older than image metadata)
  removing?: true;         // a Remove of the host's queued copy is in flight
  steer?: true;            // an explicit /steer: sent with steer:true, settled by the same key rules
  waits?: Waits;           // no account of the sender has room for it: why, and how it goes on (task 1494)
  received?: true;         // the agent had it when that happened: it stands in the chat, so only waits is shown here
  problem?: string;        // why "Send now" didn't work
  steered?: true;          // the host acked it into the running turn: nothing left to remove; it settles
                           // by its key (message.user, or message.dropped if that turn ends first)
};
/** Why a message waits for an account, in the host's words (task 1494). connect: whether one has to be connected or another
 *  would help. ready: there is room again, but it waited more than a day, so it goes only when its sender says so. */
export type Waits = { text: string; since: string; connect?: "first" | "another"; times?: { text: string; at: number }[]; received?: true; ready?: true };
export type Ack = { queued?: boolean; accepted?: boolean; started?: boolean; steered?: boolean; requestKey?: string; position?: number; pickup?: string };
export type Send = (item: Pending) => Promise<Ack>;
// GET /session/:id/queue (#648): the caller's own keyed inputs only.
export type Listed = { requestKey: string; text: string; images?: { mediaType: string; size?: number }[]; files?: FileMeta[];
  position?: number; streamId?: string;
  // #1631: a #1411 image send the host holds until its images come again, with when it gives up.
  state?: "awaiting_attachment"; expiresAt?: string; imagesUnknown?: true; waits?: Waits };
type Failure = Error & { status?: number; code?: string; index?: number; limit?: number };

/** How long until the host is asked about a message that waits (ms): at first, and from then on. */
export const pace = { soon: 1500, again: 10_000 };
const KEY = /^[A-Za-z0-9_-]{1,128}$/;
let counter = 0;
export function newKey(random: () => string = () => globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)) {
  return ("pk_" + Date.now().toString(36) + "_" + (++counter).toString(36) + "_" + random()).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128);
}

// Keyed reconciliation is on only when the host declares it: its message.user for this input will
// carry the requestKey. An echoed key alone doesn't count (agent chats echo it on the ack but not on
// the event). The host sets pickup:"keyed" on queued, accepted and replayed acks only on such paths
// (#648, hosting-engineer ad19fc4); today that is plain sessions, not agent chats.
export function keyedPickup(r: unknown) {
  return !!r && typeof r === "object" && (r as { pickup?: unknown }).pickup === "keyed";
}

// What an ack says when its entry leaves on it, i.e. where pickup isn't keyed (an older host): the
// host's queue position, as before #745, or that the message joined the running turn. With keyed
// pickup the entry itself stays until its message arrives, so there is nothing to add.
export function hostNote(ack: Ack, key: string): string | undefined {
  if (keyedPickup(ack) && ack.requestKey === key) return undefined;
  if (ack.queued) return "Queued · position " + (typeof ack.position === "number" ? ack.position : "pending");
  if (ack.steered) return "Sent to the running turn";
  return undefined;
}

// The key one conversation's pending queue and unsent draft live under.
export const chatKey = (s: { project?: unknown; session?: unknown; stream?: unknown }) =>
  JSON.stringify([s.project, s.session, s.stream ?? "main"]);

// The key the host puts at the top level of a message.user event (#648).
export function eventKey(e: Entry): string | undefined {
  const key = (e as { requestKey?: unknown }).requestKey;
  return typeof key === "string" && KEY.test(key) ? key : undefined;
}
const reasons: Record<string, string> = {
  stopped: "it was stopped before it ran", reset: "the session was reset", failed: "the agent couldn't take it", removed: "it was removed",
};
// message.dropped {requestKey, streamId, reason}, shown only to the input's author. Nothing else is a drop.
export function droppedKey(e: Entry): { key: string; reason: string; stream: string; cause?: string } | undefined {
  if (e.kind !== "message.dropped" || !e.payload || typeof e.payload !== "object") return;
  const p = e.payload as Record<string, unknown>;
  if (typeof p.requestKey !== "string" || !KEY.test(p.requestKey)) return;
  return { key: p.requestKey, reason: typeof p.reason === "string" ? p.reason : "failed",
    stream: typeof p.streamId === "string" ? p.streamId : e.streamId ?? "main", ...(typeof p.cause === "string" ? { cause: p.cause } : {}) };
}
// #1631: an image send whose images never came again within the host's window.
export const expiredText = "Not delivered: its images weren't attached again in time.";
// The same send after a reload, while the host still waits: this page no longer has the images.
export const awaitingText = "Not sent yet: this page lost its images after a reload. Remove it and send them again.";
const dropText = (reason: string, cause?: string) =>
  reason === "failed" && cause === "attachment_expired" ? expiredText : "Not delivered: " + (reasons[reason] ?? reasons.failed) + ".";

// What an uncertain entry says. The host's own text is never shown for it: it may still deliver.
export const uncertainText = "Delivery uncertain.";
// The same outcome on a host that doesn't replay acks by key: the message may be in the chat already.
export const unconfirmedText = "Couldn't confirm it was sent. Check the chat before you send it again.";
// The same outcome before this chat knows which of the two applies.
export const checkingText = "Checking whether it was sent…";
// A 429: the host's image cap. It took nothing, so the same key is retried as it is.
export const busyText = "Too many images are waiting. Retry in a moment.";
// Definite refusals of attached files (#1607). Nothing was taken and the same files would be refused
// again, so these keep their text and offer only Remove: attach what fits in a new message.
export const storageFullText = "This chat's attachment storage is full. Files are removed 30 days after upload.";
export const remoteTooLargeText = "This message is over the remote size limit.";
export const filesUnsupportedText = "This chat can't take files on this host. Update LM on the host to attach other files.";
const mib = (n: unknown) => typeof n === "number" && n > 0 ? " of " + Math.round(n / 1048576 * 10) / 10 + " MiB" : "";
function fileRefusal(f: Failure, item?: Pick<Pending, "files">): Partial<Pending> | undefined {
  const at = typeof f.index === "number" && Number.isSafeInteger(f.index) ? f.index : undefined;
  const named = at !== undefined ? item?.files?.[at]?.name : undefined;
  const own = named !== undefined ? { fileError: at } : {};
  switch (f.code) {
    case "files_unsupported": return { error: filesUnsupportedText };
    case "storage_full": return { error: storageFullText };
    case "too_many_files": return { error: "Too many files for one message" + (typeof f.limit === "number" ? ": attach up to " + f.limit + "." : ".") };
    case "total_too_large": return { error: "These attachments are over the limit" + mib(f.limit) + " per message." };
    case "file_too_large": return { ...own, error: (named ?? "A file") + ": over the file limit" + mib(f.limit) + "." };
    case "invalid_file": return { ...own, error: (named ?? "A file") + ": couldn't be sent as it is. Remove the message and attach the file again." };
    // #2700: the relay refused the body as too large before anything reached the Mac (relay.ts TOO_LARGE). Its own
    // words; the same body can't go through, so no Retry or Resend.
    case "too_large": return { error: f.message || remoteTooLargeText };
  }
}
// Where a failed send leaves its entry. Only outcomes where the host may hold the message are
// uncertain; a definite refusal keeps its own copy and is never presented as uncertain. replays: the
// host replays acks by requestKey, so a same-key Retry can't run the message twice; undefined while
// that isn't known yet.
export function failureState(e: unknown, replays: boolean | undefined, item?: Pick<Pending, "files">):
  { state: "checking" | "failed" | "dropped"; error: string | undefined; fileError?: number; refused?: true } {
  const f = (e ?? {}) as Failure;
  // Checked first: 507 storage_full is a 5xx, but a definite refusal, never "uncertain".
  const refusal = fileRefusal(f, item);
  if (refusal) return { state: "dropped", error: refusal.error, refused: true, ...(refusal.fileError !== undefined ? { fileError: refusal.fileError } : {}) };
  // #2794: text the chat can't take: the bridge's text_too_long (over agentTextLimit on an agent's chat) or the host's
  // invalid_message (its queue refused the text). Sending the same again can't succeed, so Remove only, as for the
  // refusals above; the entry still shows its text, to copy.
  if (f.code === "text_too_long" || f.code === "invalid_message") return { state: "dropped", error: f.message || "Couldn't send.", refused: true };
  if (f.code === "request_dropped") return { state: "dropped", error: "Not delivered: this message won't run." };
  // A client bug (rule 5): say so and offer Resend under a new key.
  if (f.code === "request_key_conflict") return { state: "dropped", error: "Couldn't send this message. Resend it as a new message." };
  const status = typeof f.status === "number" ? f.status : 0;
  // Refused before anything was taken (#1411: "stays recoverable; retry later with the same key").
  if (status === 429) return { state: "failed", error: busyText };
  if (status >= 400 && status < 500 && status !== 408) return { state: "dropped", error: f.message || "Couldn't send." };
  if (replays === undefined) return { state: "checking", error: undefined };
  return replays ? { state: "failed", error: uncertainText } : { state: "dropped", error: unconfirmedText };
}
// An entry whose delivery is uncertain: the host may hold it under its key.
const uncertain = (i: Pending) => i.state === "checking" || i.state === "failed" || unconfirmed(i);
// Listed after a reload: its attachments' bytes weren't kept, so it is never sent again from here.
export const lost = (i: Pending) => !!i.placeholders || !!i.listedFiles?.length || !!i.imagesUnknown;
// The payload a send, Retry or Resend carries: never its error or display state.
const payload = (i: Pending) => ({ text: i.text, images: i.images, ...(i.files?.length ? { files: i.files } : {}),
  ...(i.steer ? { steer: true as const } : {}) });
const unconfirmed = (i: Pending) => i.state === "dropped" && i.error === unconfirmedText;

// One queue per conversation scope (project, session, stream). FIFO, one request in flight, so
// the host receives sends in the order they were made.
export class PendingQueue {
  items: Pending[] = [];
  private picked = new Set<string>();    // keys whose real message.user has arrived
  private retired = new Set<string>();   // keys replaced by a Resend or removed: their late events change nothing
  private inflight: string | null = null;
  private listeners = new Set<() => void>();
  send: Send | null = null;
  unsend: ((key: string) => Promise<unknown>) | null = null;   // DELETE the host's queued copy
  now: ((key: string) => Promise<unknown>) | null = null;      // it goes although it waited so long (Waits.ready)
  // While a message waits, the host says why, and that changes there: the plan has room again, or an account was connected.
  private list: (() => Promise<Listed[]>) | null = null;
  private stream = "main";
  private look: { at: number; timer: ReturnType<typeof setTimeout> } | null = null;
  loaded = false;                        // the host listing was asked for once per page load
  private closed = false;                // its identity or project went away: it never sends again
  // The host replays acks by requestKey (#648): one of this chat's acks echoed its key, or the host
  // answered the queue listing. Both are the host's own successful answers; a failure tells nothing.
  // Until then a same-key Retry isn't offered, since an older host ignores the key.
  replays = false;
  // This chat's listing is in flight, so `replays` may still turn true: an uncertain outcome is
  // "checking" until it settles (#1261 rev 25).
  asking = false;
  private get support() { return this.replays ? true : this.asking ? undefined : false; }
  // This chat's entries wait for their own key: an ack declared keyed pickup, or the listing restored
  // keyed entries. Until then each entry leaves on its ack, so the host's own queued state is shown
  // instead (hostNote, and the conversation's queued count).
  pickup = false;

  subscribe = (fn: () => void) => { this.listeners.add(fn); this.follow(); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.items;
  private set(items: Pending[]) { this.items = items; for (const fn of this.listeners) fn(); this.follow(); }
  // Asks again as long as a message waits and somebody looks at this chat. soon: one just began to wait, or its turn ended
  // without an account.
  private follow(soon = false) {
    const items = this.items.filter(i => i.state === "waiting");
    if (this.closed || !this.list || !this.listeners.size || (!items.length && !soon)) return;
    const wait = soon || items.some(i => !i.waits && !i.awaiting) && !this.told ? pace.soon : pace.again, at = Date.now() + wait;
    if (this.look && this.look.at <= at) return;
    if (this.look) clearTimeout(this.look.timer);
    const timer = setTimeout(() => {
      this.look = null;
      this.told = true;
      void (globalThis.document?.hidden ? Promise.resolve() : this.list!().then(l => this.waits(l), () => {})).finally(() => this.follow());
    }, wait);
    (timer as { unref?: () => void }).unref?.();
    this.look = { at, timer };
  }
  private told = false;   // the host was asked since the last message began to wait
  /** What the host says about the messages that wait. */
  private waits(listed: Listed[]) {
    const by = new Map(listed.filter(l => typeof l?.requestKey === "string" && (l.streamId ?? this.stream) === this.stream).map(l => [l.requestKey, l]));
    const items = this.items.flatMap(i => {
      const now = by.get(i.key)?.waits;
      if (i.received && !now?.received) return [];
      if (i.state !== "waiting" || JSON.stringify(now) === JSON.stringify(i.waits)) return [i];
      const next = { ...i, waits: now! };
      if (!now) delete (next as Pending).waits;
      return [next];
    });
    const known = new Set(items.map(i => i.key));
    for (const l of by.values()) if (l.waits?.received && !known.has(l.requestKey) && !this.retired.has(l.requestKey))
      items.push({ key: l.requestKey, text: l.text, images: [], state: "waiting", waits: l.waits, received: true });
    if (items.length !== this.items.length || items.some((i, n) => i !== this.items[n])) this.set(items);
  }
  private patch(key: string, change: Partial<Pending>) {
    if (this.items.some(i => i.key === key)) this.set(this.items.map(i => i.key === key ? { ...i, ...change } : i));
  }

  add(text: string, images: Attachment[] = [], key = newKey(), steer = false, files: FileAttachment[] = []) {
    if (this.closed) return key;
    this.set([...this.items, { key, text, images, ...(files.length ? { files } : {}), state: "sending", ...(steer ? { steer: true as const } : {}) }]);
    void this.pump();
    return key;
  }
  // Rule 1: uncertain delivery. The same key and the same payload (text, images, files, steer), so the
  // host replays its ack instead of queueing twice. Attachments restored as placeholders have no
  // bytes: such an entry is never retried as text only.
  retry(key: string) {
    const item = this.items.find(i => i.key === key);
    if (!item || item.state !== "failed" || lost(item)) return;
    this.patch(key, { state: "sending", error: undefined });
    void this.pump();
  }
  // Rule 2: after an authoritative drop, an explicit resend under a NEW key, in the same place.
  resend(key: string) {
    const item = this.items.find(i => i.key === key);
    if (!item || item.state !== "dropped" || lost(item) || item.refused) return;
    const next = newKey();
    this.retired.add(key);
    this.set(this.items.map(i => i.key === key ? { key: next, ...payload(i), state: "sending" } : i));
    void this.pump();
    return next;
  }
  // Rule 3: the user's Remove. The entry goes away and is never resent; if the host may still hold
  // it (an uncertain failure), its queued copy is deleted too, best effort.
  remove(key: string) {
    const item = this.items.find(i => i.key === key);
    if (!item || item.state === "checking") return;
    this.retired.add(key);
    this.set(this.items.filter(i => i.key !== key));
    if (item.state === "failed") void this.unsend?.(key).catch(() => {});
  }
  // The sender's own yes to a message that waited more than a day.
  async sendNow(key: string) {
    const item = this.items.find(i => i.key === key);
    if (!item?.waits?.ready || item.removing || !this.now) return;
    this.patch(key, { removing: true, problem: undefined });
    try { await this.now(key); } catch { this.patch(key, { problem: "That didn't work. Try again." }); }
    this.patch(key, { removing: undefined });
    this.follow(true);
  }
  // Remove a message the host is holding. Either the removal wins (the input never runs; its
  // message.dropped "removed" is then ignored) or pickup wins (404 not_queued) and the entry becomes
  // the real message when it arrives. Never both, never neither. Other errors keep it waiting.
  async cancel(key: string) {
    const item = this.items.find(i => i.key === key);
    // A steered entry already joined the running turn: the host holds no copy to delete (it would 404).
    if (!item || item.state !== "waiting" || item.steered || item.removing || !this.unsend) return;
    this.patch(key, { removing: true });
    try {
      await this.unsend(key);
      this.retired.add(key);
      this.set(this.items.filter(i => i.key !== key));
    } catch {
      this.set(this.items.map(i => { if (i.key !== key) return i; const kept = { ...i }; delete kept.removing; return kept; }));
    }
  }
  // The real message arrived (live, replayed or after a reconnect): the entry becomes it, once.
  seen(events: Entry[], stream: string) {
    let items = this.items, wait = false;
    for (const e of events) {
      if (e.kind === "turn.completed" && (e.payload as { code?: unknown } | null)?.code === "no_account" && (e.streamId ?? "main") === stream) wait = true;
      if (e.kind === "message.user") {
        const key = eventKey(e);
        if (!key || (e.streamId ?? "main") !== stream) continue;
        this.picked.add(key);
        items = items.filter(i => i.key !== key || i.received);
        continue;
      }
      const drop = droppedKey(e);
      // Rule 4: a drop for a retired key, or one already picked up, changes nothing.
      if (!drop || drop.stream !== stream || this.retired.has(drop.key) || this.picked.has(drop.key) && !items.some(i => i.received && i.key === drop.key)) continue;
      items = drop.reason === "removed" ? items.filter(i => i.key !== drop.key)
        : items.map(i => i.key === drop.key ? { ...i, state: "dropped" as const, error: dropText(drop.reason, drop.cause) } : i);
      if (drop.reason === "removed") this.retired.add(drop.key);
    }
    if (items !== this.items) this.set(items);
    if (wait) this.follow(true);
  }
  // Once per page load, as the chat mounts: ask the host for this chat's keyed inputs. Sending never
  // waits for it. Until it settles an uncertain outcome is "checking"; an answer is restore(), and no
  // answer (an older host's 404, an error, or none within `wait`) infers nothing.
  load(list: () => Promise<Listed[]>, stream = "main", wait = 15000): Promise<void> {
    this.list = list;
    this.stream = stream;
    if (this.loaded || this.closed) return Promise.resolve();
    this.loaded = true;
    if (!this.replays) this.asking = true;
    const timer = setTimeout(() => this.unanswered(), wait);
    (timer as { unref?: () => void }).unref?.();
    return list().then(inputs => { this.restore(inputs, stream); this.waits(inputs); }, () => this.unanswered()).finally(() => clearTimeout(timer));
  }
  // The listing settled without an answer: what's still checking gets the unconfirmed drop, with the
  // user's explicit Resend. A later key-echoing ack or answer still turns it into the same-key Retry.
  unanswered() {
    if (!this.asking) return;
    this.asking = false;
    if (this.replays) return;
    const items = this.items.map(i => i.state === "checking" ? { ...i, state: "dropped" as const, error: unconfirmedText } : i);
    if (items.some((i, n) => i !== this.items[n])) this.set(items);
  }
  // The host replays acks by key: every uncertain entry gets the same-key Retry on its ORIGINAL key.
  private confirm() {
    if (this.replays) return;
    this.replays = true;
    const items = this.items.map(i => i.state === "checking" || unconfirmed(i) ? { ...i, state: "failed" as const, error: uncertainText } : i);
    if (items.some((i, n) => i !== this.items[n])) this.set(items);
  }
  // Reload: rebuild entries from the host's listing only. Nothing is resurrected from storage. An
  // uncertain entry this page still shows, whose key the host lists, is that input: it waits for its
  // own key in its place, never as a second row.
  restore(listed: Listed[], stream = "main") {
    this.asking = false;
    const valid = listed.filter(l => typeof l?.requestKey === "string" && KEY.test(l.requestKey) && typeof l.text === "string"
      && (l.streamId ?? stream) === stream && !this.picked.has(l.requestKey) && !this.retired.has(l.requestKey));
    const held = new Set(valid.map(l => l.requestKey));   // A received one stands in the chat, so it is no bubble here (waits).
    // #1631: a row "awaiting_attachment" is a send the host holds WITHOUT its images. If this page still
    // has them, the entry stays uncertain with its same-key Retry, which delivers them (202 on the
    // original task). Only a row without that state means the host has the whole message.
    const awaits = new Set(valid.filter(l => l.state === "awaiting_attachment").map(l => l.requestKey));
    const bytes = (i: Pending) => i.images.length > 0 || !!i.files?.length;
    const items = this.items.map(i => uncertain(i) && held.has(i.key) && !(awaits.has(i.key) && bytes(i))
      ? { key: i.key, ...payload(i), state: "waiting" as const } : i);
    const upgraded = items.some((i, n) => i !== this.items[n]);
    if (upgraded) this.set(items);
    this.confirm();   // only a host with keyed sends (#648) answers the listing
    const known = new Set(this.items.map(i => i.key));
    const add = valid.filter(l => !known.has(l.requestKey) && !l.waits?.received)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map(l => ({ key: l.requestKey, text: l.text, images: [], state: "waiting" as const,
        ...(l.images?.length ? { placeholders: l.images.length } : {}), ...(l.files?.length ? { listedFiles: l.files } : {}),
        ...(l.imagesUnknown === true ? { imagesUnknown: true as const } : {}),
        ...(l.state === "awaiting_attachment" ? { awaiting: true as const, ...(typeof l.expiresAt === "string" ? { expiresAt: l.expiresAt } : {}) } : {}) }));
    if (add.length || upgraded) this.pickup = true;
    if (add.length) this.set([...add, ...this.items]);
  }

  // Sign-out, another identity or another project: forget the entries and send nothing more. A
  // request already on the wire can't be recalled; nothing queued behind it goes out.
  close() {
    this.closed = true;
    this.send = null;
    this.unsend = null;
    this.now = null;
    this.list = null;
    if (this.look) clearTimeout(this.look.timer);
    this.set([]);
  }

  async pump() {
    if (this.closed || this.inflight || !this.send) return;
    const next = this.items.find(i => i.state === "sending" && !lost(i));
    if (!next) return;
    this.inflight = next.key;
    try {
      const ack = await this.send(next);
      if (ack.requestKey === next.key) this.confirm();
      // Without declared keyed pickup there is no way to know which message.user is this one, so
      // nothing is guessed (no text, no position): the entry leaves on its successful ack and the
      // timeline shows the real message on pickup. With it, the entry waits for its own key.
      const keyed = keyedPickup(ack) && ack.requestKey === next.key;
      if (keyed) { this.pickup = true; this.told = false; }
      if (this.picked.has(next.key) || !keyed) this.set(this.items.filter(i => i.key !== next.key));
      else this.patch(next.key, { state: "waiting", ...(ack.steered ? { steered: true as const } : {}) });
    } catch (e) {
      this.patch(next.key, failureState(e, this.support, next));
    } finally {
      this.inflight = null;
    }
    void this.pump();
  }
}

const queues = new Map<string, PendingQueue>();
let queuesFor = "";
// Per conversation, so each session and stream keeps its own entries across remounts. Like the rest
// of chat memory (lib/chat-memory) they belong to one signed-in identity and project: when that
// changes, every queue is closed and forgotten before the next one is handed out.
export function queueFor(scope: string) {
  if (chatScope() !== queuesFor) {
    queuesFor = chatScope();
    for (const q of queues.values()) q.close();
    queues.clear();
  }
  let q = queues.get(scope);
  if (!q) queues.set(scope, q = new PendingQueue());
  return q;
}

// Live events reach the pending queues from the ledger stream (lib/client useLedger), batched with
// the store update so an entry and its real message never show at the same time.
type Listener = (events: Entry[]) => void;
const ledgerListeners = new Map<string, Set<Listener>>();
export function onLedger(session: string, fn: Listener) {
  let set = ledgerListeners.get(session);
  if (!set) ledgerListeners.set(session, set = new Set());
  set.add(fn);
  return () => { set!.delete(fn); };
}
export function publishLedger(session: string, events: Entry[]) {
  for (const fn of ledgerListeners.get(session) ?? []) fn(events);
}
