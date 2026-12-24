// What may leave a teammate's computer with the agents they bring (task 981). Everything here happens before the person sees
// the text, so the screen shows exactly what would be sent. Nothing is sent in between and nothing here asks a model.
import { visibleText } from "@secondaxis/core";
import { hasSecret, secretText } from "../approvalRelay";

export type Hidden = { credentials: number; paths: number; emails: number; quotes: number };
export const nothingHidden = (): Hidden => ({ credentials: 0, paths: 0, emails: 0, quotes: 0 });

const HID = "[hidden]", PATH = "[private path]", EMAIL = "[email address]";
export const GAP = "[sentence taken out]";
/** NAME_PASSWORD=value, as in an env file. A value that is only a placeholder stays. */
const ASSIGNED = /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*=\s*)("[^"\n]+"|'[^'\n]+'|[^\s"'`]+)/gi;
const PLACEHOLDER = /^["']?(?:\$|<|\{|\.\.\.|…|\*+|x{3,}|your[-_ ]|process\.|import\.|os\.|env\.|null|undefined|true|false|\[hidden\])/i;
/** "the password is hunter2", "api key: abc-123-def". Without a digit or a sign in it, it is an ordinary word. */
const SAID = /\b((?:password|passcode|passphrase|passwd|pwd|secret|token|api[ _-]?key|access[ _-]?key)["'`]?\s*(?::|is|was|=)\s*["'`]?)((?=[^\s"'`]*\d)[^\s"'`]{5,})/gi;
const IN_URL = /(:\/\/[^\s:/@]+:)(?!\[hidden\]@)[^\s@/]+@/g;
const BEARER = /\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{12,}/g;
/** A long run of letters and digits in both cases reads as a key, not as a word. Commit ids and UUIDs have one case. */
const RANDOM = /(?<![\w/.-])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=(?:[A-Za-z0-9_-]*\d){3})[A-Za-z0-9_-]{24,}(?![\w/-])/g;
const LONG_HEX = /\b[0-9a-f]{64,}\b/gi;
const ADDRESS = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const REST = String.raw`(?:\\ |[^\s"'\`)\]}>,;:|])*`;

/** Every credential in a text, replaced by what `hid` gives for it. */
function withoutCredentials(text: string, hid: (by: string) => string) {
  let out = text.replace(IN_URL, (_, start: string) => hid(start + HID + "@"))
    .replace(BEARER, (_, kind: string) => hid(kind + " " + HID))
    .replace(ASSIGNED, (all, name: string, value: string) => PLACEHOLDER.test(value) ? all : hid(name + HID))
    .replace(SAID, (all, start: string, value: string) => PLACEHOLDER.test(value) ? all : hid(start + HID));
  for (const pattern of [...secretText, LONG_HEX, RANDOM]) out = out.replace(pattern, () => hid(HID));
  return out;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Takes credentials, private paths, email addresses and characters nobody can see out of a text. `checkouts` are this
 *  project's folders on this computer: a path inside one becomes a path in the project, as everybody has it. */
export function cleaner(checkouts: string[], home: string) {
  const roots = [...new Set(checkouts.filter((c) => c.length > 1))].sort((a, b) => b.length - a.length).map(escaped);
  const own = home.length > 1 ? new RegExp(escaped(home) + "(?=[/\\s\"'`),;:]|$)", "g") : undefined;
  return (text: string, hid: Hidden = nothingHidden()): string => {
    const count = (kind: keyof Hidden, by: string) => { hid[kind]++; return by; };
    /** The sentence around a path keeps its end. */
    const path = (all: string) => count("paths", PATH + /[.!?]*$/.exec(all)![0]);
    let out = visibleText(text).replace(/\[U\+[0-9A-F]{4,6}\]/g, "");
    out = withoutCredentials(out, (by) => count("credentials", by));
    out = out.replace(ADDRESS, (all) => /^git@/.test(all) || /@example\.(?:com|org|net|invalid)$/i.test(all) ? all : count("emails", EMAIL));
    // "/Users/anna/shop/src/a.ts" is "src/a.ts" for everybody else.
    // The longest folder first, as a worktree can be inside the main checkout.
    for (const root of roots) out = out.replace(new RegExp(root + "/(?=[\\w.@-])", "g"), "").replace(new RegExp(root + "/?(?=\\.(?!\\w))", "g"), "the project folder")
      .replace(new RegExp(root + "/?(?![\\w-]|\\.\\w)", "g"), ".");
    if (own) out = out.replace(own, "~");
    // Settings folders such as ~/.config exist on every computer. Other places in a home folder are only this person's.
    return out.replace(new RegExp("(?<![\\w.~-])(?:~|/(?:Users|home)/[^/\\s\"'`)]+)/(" + REST + ")", "g"), (_, rest: string) => rest.startsWith(".") ? "~/" + rest : path(rest))
      .replace(new RegExp("(?<![\\w.~-])/(?:Users|home)/(?!\\s)" + REST, "g"), path)
      .replace(new RegExp("(?<![\\w.~-])(?:/private)?/(?:var/folders|tmp|Volumes)/" + REST, "g"), path);
  };
}

const RUN = 8;
const words = (text: string) => [...text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((m) => m[0]);

/** Remembers what was said in the sessions, so that no sentence of it can leave word for word. */
export class Quotes {
  private readonly runs = new Set<bigint | number>();
  add(text: string) {
    // A line at a time: a run across two messages is nobody's sentence.
    for (const line of text.split("\n")) { const w = words(line); for (let i = 0; i + RUN <= w.length; i++) this.runs.add(Bun.hash(w.slice(i, i + RUN).join(" "))); }
  }
  has(text: string) {
    const w = words(text);
    for (let i = 0; i + RUN <= w.length; i++) if (this.runs.has(Bun.hash(w.slice(i, i + RUN).join(" ")))) return true;
    return false;
  }
  /** The text without the sentences that repeat a session: eight words in a row are a quote. `gap` stands where one was,
   *  as the sentence after it can need it: "[sentence taken out] It must never become 0." */
  strip(text: string, hid: Hidden = nothingHidden(), gap = ""): string {
    let left = false;
    const out = text.split("\n").map((line) => {
      if (!this.has(line)) { left ||= !!line.trim(); return line; }
      const mark = /^\s*(?:[-*+]|\d+[.)]|#+|>)?\s*/.exec(line)![0];
      const kept = line.slice(mark.length).split(/(?<=[.!?:;])\s+/).map((s) => this.has(s) ? (hid.quotes++, gap) : s).filter((s, i, all) => s && !(s === gap && all[i - 1] === gap));
      // The run can cross from one sentence into the next.
      if (this.has(kept.filter((s) => s !== gap).join(" "))) { hid.quotes++; kept.splice(0, kept.length, ...(gap ? [gap] : [])); }
      left ||= kept.some((s) => s !== gap);
      return kept.length ? mark + kept.join(" ") : undefined;
    }).filter((line) => line !== undefined).join("\n");
    return left ? out : "";
  }
}

/** Why a text may not go out, or come in: the host asks the same question again. */
export function holdsCredential(text: string) {
  let found = hasSecret(text);
  withoutCredentials(text, (by) => { found = true; return by; });
  return found ? "holds something that looks like a password or key. Take it out, then try again." : undefined;
}

/** "Hidden before you see it: 2 credentials and 1 private path." */
export function hiddenText(h: Hidden): string | undefined {
  const parts = ([["credentials", "credential"], ["paths", "private path"], ["emails", "email address"], ["quotes", "sentence that repeated a session word for word"]] as const)
    .filter(([k]) => h[k]).map(([k, one]) => h[k] + " " + (h[k] === 1 ? one : k === "emails" ? "email addresses" : k === "quotes" ? "sentences that repeated a session word for word" : one + "s"));
  return parts.length ? "Taken out: " + (parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " : "") + parts.at(-1) + "." : undefined;
}
