import type { Entry } from "./protocol";

// What the browser remembers about chats it has shown, so switching back is instant and an unsent
// message survives. Memory only: nothing here is written to localStorage, IndexedDB or disk.
// Everything is scoped to one signed-in identity and project; changing either forgets it all.

export const chatLimit = 8;       // chats whose ledger is kept, least recently used dropped first
export const entryLimit = 5000;   // a chat off screen with more events than this is dropped, never trimmed

type Listener = () => void;
export type Feed = {
  key: string;                    // where it is cached, so it can be dropped when it leaves the screen
  entries: Entry[];               // replaced, never mutated, so React sees each change
  after: string;                  // resume cursor: the last in-session event id received
  seen: Set<string>;              // ids already admitted, so a replay from the cursor never duplicates
  details: Map<string, unknown>;  // the last detail snapshot per stream, refreshed in the background
  listeners: Set<Listener>;
};
export type DraftFile = { id: string; file: File };
export type Draft = { text: string; files: DraftFile[]; revision: number };

let scope = "";
let clock = 0;   // draft revisions are global, so a deleted-then-retyped draft never reuses an old token
const feeds = new Map<string, Feed>();
const drafts = new Map<string, Draft>();
const draftListeners = new Map<string, Set<Listener>>();
const empty: Draft = Object.freeze({ text: "", files: [], revision: 0 }) as Draft;

// Called with "<identity>|<project>" whenever the page renders. Idempotent; a new value clears everything.
export function setChatScope(next: string) {
  if (next === scope) return;
  scope = next;
  feeds.clear();
  const keys = [...drafts.keys()];
  drafts.clear();
  for (const key of keys) draftListeners.get(key)?.forEach(fn => fn());
}
export const chatScope = () => scope;
const scoped = (key: string) => scope + "\u0000" + key;

// Ledger -------------------------------------------------------------------------------------------

export function feedFor(chat: string): Feed {
  const key = scoped(chat);
  let feed = feeds.get(key);
  if (feed) feeds.delete(key);
  else feed = { key, entries: [], after: "", seen: new Set(), details: new Map(), listeners: new Set() };
  feeds.set(key, feed);   // most recently used last
  for (const [old, f] of feeds) {
    if (feeds.size <= chatLimit) break;
    if (f.listeners.size) continue;   // a chat on screen is never evicted
    feeds.delete(old);
  }
  return feed;
}
export const cachedChats = () => feeds.size;

// A chat on screen keeps every event, as before the cache. Off screen, a chat within entryLimit
// stays cached for an instant return; a larger one is dropped whole (events, cursor and detail
// snapshot together), so returning to it replays it in full like a first visit. Checked after the
// current task, so React re-subscribing the same feed (StrictMode, a re-render) never drops it.
function release(feed: Feed) {
  queueMicrotask(() => {
    if (feed.listeners.size || feed.entries.length <= entryLimit) return;
    if (feeds.get(feed.key) === feed) feeds.delete(feed.key);
  });
}
export function appendFeed(feed: Feed, rows: Entry[]) {
  if (!rows.length) return;
  feed.entries = feed.entries.concat(rows);
  feed.listeners.forEach(fn => fn());
  if (!feed.listeners.size) release(feed);
}
export function subscribeFeed(feed: Feed, fn: Listener) {
  feed.listeners.add(fn);
  return () => { feed.listeners.delete(fn); if (!feed.listeners.size) release(feed); };
}

// Drafts -------------------------------------------------------------------------------------------

export function draftFor(chat: string): Draft { return drafts.get(scoped(chat)) ?? empty; }
export function subscribeDraft(chat: string, fn: Listener) {
  const key = scoped(chat);
  const set = draftListeners.get(key) ?? new Set();
  draftListeners.set(key, set);
  set.add(fn);
  return () => { set.delete(fn); if (!set.size) draftListeners.delete(key); };
}
export function writeDraft(chat: string, patch: Partial<Omit<Draft, "revision">>) {
  const key = scoped(chat);
  const old = drafts.get(key) ?? empty;
  const next = { ...old, ...patch, revision: ++clock };
  if (!next.text && !next.files.length) drafts.delete(key);
  else drafts.set(key, next);
  draftListeners.get(key)?.forEach(fn => fn());
  return next;
}
// A send that finishes late clears its own chat's draft only if nobody changed it since submit.
export function clearDraftIf(chat: string, revision: number) {
  if (draftFor(chat).revision !== revision) return false;
  writeDraft(chat, { text: "", files: [] });
  return true;
}
