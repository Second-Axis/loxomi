// What LM says the first time somebody quits it while an agent works: the agents go on, and where to stop them (task 1577).
// main.ts asks only for LM's own Quit, in the menu and with ⌘Q. Free of Electron, so that it can be tested.
import { KEY_HEADER, ownerCookie, type OwnerKeys } from "../../factory-ui/lib/owner-keys";

/** A project that LM shows. on: the other computer that its agents run on. team: somebody else's, so only they can stop them. */
export type Place = { id: string; on?: string; team?: true };
export type Notice = { message: string; detail: string };
export const BUTTONS = ["Quit", "Cancel"];
/** Without an answer LM quits, as the person asked it to. macOS may turn away an update's quit while the message is open, and
 *  the update waits a minute for LM to end. */
const ANSWER_MS = 45_000;

type Rows = { workers?: { agentId?: string; running?: boolean; waitingApproval?: number; activity?: { state?: string } }[]; sessions?: { sessionId?: string; running?: boolean; waiting?: string }[] };
/** Whether the project's window says "Working" anywhere (apps/factory-ui/lib/activity.ts). */
export function works({ workers = [], sessions = [] }: Rows) {
  const agents = new Set(workers.map(w => w.agentId));
  return workers.some(w => w.activity ? w.activity.state === "working" : !!w.running && !w.waitingApproval)
    || sessions.some(s => !!s.running && !s.waiting && !agents.has(s.sessionId));
}

/** The places with an agent at work, from the app's own web server. It reaches projects here, on other computers and in teams
 *  alike. A project that doesn't answer in time counts as quiet: nobody waits long to quit. */
export async function working(base: string, places: Place[], keys: Pick<OwnerKeys, "issue" | "revoke">, ms = 3000): Promise<Place[]> {
  if (!places.length) return [];
  const { port, origin } = new URL(base), key = keys.issue(Number(port)), signal = AbortSignal.timeout(ms);
  const headers = { origin, "content-type": "application/json", "x-factory": "1", cookie: ownerCookie(Number(port)) + "=" + key.cookie, [KEY_HEADER]: key.page };
  try {
    const found = await Promise.all(places.map(async p => {
      try {
        const r = await fetch(origin + "/api/factory", { method: "POST", headers, signal, body: JSON.stringify({ op: "directory", project: p.id }) });
        return r.ok && works(await r.json() as Rows);
      } catch { return false; }
    }));
    return places.filter((_, i) => found[i]);
  } finally { keys.revoke(key); }
}

export function notice(places: Place[]): Notice {
  const names = (of: Place[]) => new Intl.ListFormat("en").format([...new Set(of.map(p => p.on!))]);
  const here = places.some(p => !p.on), theirs = places.filter(p => p.team), remote = places.filter(p => p.on && !p.team);
  const mixed = [here, theirs.length, remote.length].filter(Boolean).length > 1;
  const away = (of: Place[]) => mixed ? `The agents on ${names(of)} don't run on this Mac.` : `They run on ${names(of)}, not on this Mac.`;
  return { message: "Your agents keep working after you quit LM", detail: [
    here && `To stop ${mixed ? "the ones on this Mac" : "them"}, click Cancel, then Stop Agents next to the project in the Projects window (⌘1).`,
    remote.length && away(remote) + " To stop one, click Cancel, open its chat and click Stop.",
    theirs.length && away(theirs),
  ].filter(Boolean).join("\n") };
}

/** Whether LM quits now. signal: something else ends LM meanwhile, which nothing here may hold up. */
export async function mayQuit(o: { said: boolean; saidNow(): void; working(): Promise<Place[]>; show(n: Notice, signal: AbortSignal): Promise<number>; signal: AbortSignal; ms?: number }) {
  if (o.said) return true;
  const places = await o.working().catch(() => []);
  if (!places.length || o.signal.aborted) return true;
  const over = AbortSignal.any([o.signal, AbortSignal.timeout(o.ms ?? ANSWER_MS)]);
  const button = await Promise.race([o.show(notice(places), over).catch(() => undefined),
    new Promise<undefined>(done => over.addEventListener("abort", () => done(undefined), { once: true }))]);
  // Nobody may have read it, so it comes again the next time.
  if (over.aborted || button === undefined) return true;
  try { o.saidNow(); } catch { /* It comes once more. The answer counts all the same. */ }
  return BUTTONS[button] === "Quit";
}
