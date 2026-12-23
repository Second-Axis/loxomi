import { useCallback, useState } from "react";
import { account } from "./transport";

// The workspace and chat this tab had open, so a reload comes back to them, locally and in the hosted
// app. Ids only, never content, in this tab's sessionStorage. Each saved id belongs to the verified
// account that chose it: the `session` mode plus the member principal or, hosted, the owner's
// verified email, hashed so key names carry no address. Another account never reads it, ending the
// hosted sign-in forgets it (forgetChoices), and a saved id is used only when the server's own list
// still has it; otherwise the page keeps its usual default.

const PREFIX = "loxomi.remember.";
type Who = { mode: string; principal?: string };
let scope = "";   // the account Page last verified, as a key prefix; "" until `session` answers

function storage(): Storage | undefined {
  try { return typeof sessionStorage === "undefined" ? undefined : sessionStorage; } catch { return undefined; }
}
const read = (key: string) => { try { return storage()?.getItem(key) ?? ""; } catch { return ""; } };
function write(key: string, id: string) {
  // Full or blocked storage: the choice still applies, it just isn't kept for a reload.
  try { if (id) storage()?.setItem(key, id); else storage()?.removeItem(key); } catch { /* not kept */ }
}
// FNV-1a over two 32-bit lanes: stable across reloads, and no address in the key.
function hash(text: string) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
}
export function accountKey(who: Who) {
  const id = who.mode === "member" ? who.principal ?? "" : who.mode === "owner" ? account?.email() ?? "" : "";
  return PREFIX + hash(who.mode + "\u0000" + id) + ".";
}

// Page: the workspace choice. Nothing is read before `session` has answered; Page then keeps its own
// fallback (an id no longer in `projects` opens the first workspace).
// An address with ?project=<id> (each desktop app window) starts on that workspace, ahead of the saved
// one, and a later choice keeps the address in step so a reload and the window's title follow it.
export function useWorkspaceChoice(who: Who | undefined): [string, (id: string) => void] {
  const key = who ? accountKey(who) : "";
  scope = key;
  const [picked, setPicked] = useState<{ key: string; id: string }>();
  const id = picked && picked.key === key ? picked.id : key ? addressProject() || read(key + "workspace") : "";
  const select = useCallback((next: string) => {
    setPicked({ key, id: next });
    if (key) write(key + "workspace", next);
    followAddress(next);
  }, [key]);
  return [id, select];
}
export function addressProject() {
  try { return new URLSearchParams(globalThis.location?.search ?? "").get("project") ?? ""; } catch { return ""; }
}
// Only an address that already names a project changes; a plain tab's address stays as it was.
function followAddress(id: string) {
  try {
    const url = new URL(globalThis.location.href);
    if (!url.searchParams.has("project") || url.searchParams.get("project") === id) return;
    url.searchParams.set("project", id);
    globalThis.history.replaceState(globalThis.history.state, "", url);
  } catch { /* not kept in the address */ }
}

// Workspace: this mount's own chat choice (it starts empty, as before), saved for a reload.
export function useChatChoice(project: string): [string, (id: string) => void] {
  const key = scope && scope + "chat." + project;
  const [selected, setSelected] = useState("");
  const choose = useCallback((id: string) => {
    setSelected(id);
    if (key) write(key, id);
  }, [key]);
  return [selected, choose];
}

// The saved chat, offered as the starting chat only while the directory still lists it.
export function savedChat(project: string, sessions: readonly { sessionId: string }[]) {
  const id = scope ? read(scope + "chat." + project) : "";
  return id && sessions.some(s => s.sessionId === id) ? id : undefined;
}

// The verified account's key prefix, for the other choices kept per account (pins.ts); "" before `session` answers.
export const accountScope = () => scope;

// The hosted sign-in ended (sign out, revoked, expired without renewal): nothing is restored after.
export function forgetChoices() {
  const s = storage();
  if (!s) return;
  try {
    for (let i = s.length - 1; i >= 0; i--) { const k = s.key(i); if (k?.startsWith(PREFIX)) s.removeItem(k); }
  } catch { /* nothing kept */ }
}
