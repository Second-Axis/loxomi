// One page load of the BUILT hosted app.js, in its own bun process, so every reload starts with
// empty module memory. Fake DOM (happy-dom from the UI root), fake Google Identity Services and a
// fake relay. sessionStorage is loaded from and saved back to a JSON file, the way a browser tab
// keeps it across reloads. Synthetic tokens only; no network, no browser.
//   bun hosted-boot-run.ts <uiRoot> <app.js> <storage.json> <scenario.json>
// Prints one JSON line: the page text, GIS calls, relayed ops, kept-token state and any errors.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { keepBroken } from "../scripts/hosted-load";

const [ui, app, storeFile, scenarioFile] = process.argv.slice(2);
type Answer = { status: number; body?: unknown } | "network";
type Scenario = {
  me?: Answer[]; session?: Answer[]; renew?: string; click?: string[]; waitMs?: number;
  ops?: Record<string, Answer>;
  // A continuous run: the GIS callback fires with this token after the first wait (a user's click),
  // then the page is watched for watchMs. chat: the owner's directory lists one chat whose events
  // stream `history` frames, then live, then `live` more frames every liveEveryMs.
  signIn?: string; watchMs?: number; chat?: { history: number; live: number; liveEveryMs: number; extra?: string[]; revokeAtMs?: number };
  // Watched for this long after the last click; opsAfter lists every relayed call in that time.
  afterMs?: number;
  // The relay-verified address GET /v1/session answers (default owner@example.test).
  email?: string;
  // The deployment's Google Workspace domain ("" when it has none).
  domain?: string;
  // Hosting's stub-DOM style (#1886 r21 comparison): a NEW matchMedia object per call, a Proxy
  // getComputedStyle, rAF as setTimeout 0, and no-op Resize/IntersectionObservers. "hidden" adds its
  // default document.hidden / visibilityState: a truthy Proxy, i.e. a tab that never becomes visible.
  hostile?: boolean | "hidden";
  // Typed into the enrollment code field before the first click.
  code?: string;
};
const sc: Scenario = JSON.parse(readFileSync(scenarioFile!, "utf8"));
const { GlobalRegistrator } = await import(Bun.resolveSync("@happy-dom/global-registrator", ui!));
// Keep one consistent fetch/streams implementation (as a browser has): happy-dom's own Response and
// stream classes don't interoperate with the runtime's, which would break NDJSON reads in the harness.
const native = { Response, Request, Headers, ReadableStream, WritableStream, TransformStream, TextEncoder, TextDecoder, TextDecoderStream, AbortController, AbortSignal };
GlobalRegistrator.register({ url: "https://app.example.test/" });
Object.assign(globalThis, native);
if (sc.hostile) {
  const w = window as unknown as Record<string, unknown>;
  w.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  w.getComputedStyle = () => new Proxy({}, { get: (_t, k) => (k === "getPropertyValue" ? () => "" : "") });
  w.requestAnimationFrame = (f: FrameRequestCallback) => setTimeout(() => f(Date.now()), 0) as unknown as number;
  class Quiet { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  w.ResizeObserver = Quiet; w.IntersectionObserver = Quiet;
  Object.assign(globalThis, { matchMedia: w.matchMedia, getComputedStyle: w.getComputedStyle, requestAnimationFrame: w.requestAnimationFrame,
    ResizeObserver: Quiet, IntersectionObserver: Quiet });
  if (sc.hostile === "hidden") for (const k of ["hidden", "visibilityState"])
    Object.defineProperty(document, k, { configurable: true, get: () => new Proxy({}, {}) });
}
// Which stub style actually ran: hosting's getComputedStyle answers "" for any property name.
const stubbed = { computedProxy: (getComputedStyle(document.body) as unknown as Record<string, unknown>)["fixtureProbe"] === "", hidden: Boolean(document.hidden) };

const errors: string[] = [];
const original = console.error;
console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ").slice(0, 300)); };
window.addEventListener("error", e => errors.push("error: " + String((e as ErrorEvent).message)));
window.addEventListener("unhandledrejection", e => errors.push("rejection: " + String((e as PromiseRejectionEvent).reason)));
process.on("uncaughtException", e => errors.push("uncaught: " + String(e)));

const kept: Record<string, string> = existsSync(storeFile!) ? JSON.parse(readFileSync(storeFile!, "utf8")) : {};
for (const [k, v] of Object.entries(kept)) sessionStorage.setItem(k, v);
document.body.innerHTML = '<div id="root"></div>';
(globalThis as Record<string, unknown>).LOXOMI_REMOTE = Object.freeze({ relayUrl: "https://relay.example.test", clientId: "fixture-client", domain: sc.domain ?? "example.test" });

const gis: string[] = [];
let callback: ((r: { credential?: string }) => void) | undefined;
(globalThis as Record<string, unknown>).google = { accounts: { id: {
  initialize(o: { callback: typeof callback; hd?: string }) { gis.push("initialize" + (o.hd === undefined ? " any account" : "")); callback = o.callback; },
  renderButton() { gis.push("renderButton"); },
  prompt() { gis.push("prompt"); const renewed = sc.renew; if (renewed) setTimeout(() => callback?.({ credential: renewed }), 10); },
  disableAutoSelect() { gis.push("disableAutoSelect"); },
} } };

const ops: string[] = [];
const opened: string[] = [];   // the session of each events request, in order
// The fixture chat: one session, its events, and the open streams to push live frames into.
const SID = "s_fixture1";
const events: unknown[] = [];
const entry = (n: number, kind: string, text: string) => ({ sessionId: SID, id: "e_" + String(n).padStart(4, "0"), ts: new Date(1_700_000_000_000 + n * 1000).toISOString(),
  kind, author: kind === "message.user" ? { kind: "user", id: "owner" } : { kind: "agent", id: "main" }, payload: text });
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
const line = (v: unknown) => new TextEncoder().encode(JSON.stringify(v) + "\n");
if (sc.chat) for (let i = 1; i <= sc.chat.history; i++) events.push(entry(i, i % 2 ? "message.user" : "message.agent", "Fixture history " + i + "."));
let cancelled = 0;   // events streams the page itself aborted (its request's AbortSignal fired)
const open = new Set<ReadableStreamDefaultController<Uint8Array>>();   // every events stream still open
// A browser errors a fetch body when its request is aborted; the fixture does the same and counts it.
function track(c: ReadableStreamDefaultController<Uint8Array>, signal: AbortSignal | undefined) {
  open.add(c);
  signal?.addEventListener("abort", () => {
    if (!open.delete(c)) return;
    streams.delete(c);
    cancelled++;
    try { c.error(new DOMException("aborted", "AbortError")); } catch { /* closed */ }
  });
}
let revokedAt = -1;  // ops.length when the revoke line was sent
function startLive() {
  if (!sc.chat) return;
  // revokeAtMs: the connector ends every open stream with contract v1.3's final owner_revoked line.
  if (sc.chat.revokeAtMs) setTimeout(() => {
    revokedAt = ops.length;
    for (const c of open) try { c.enqueue(line({ type: "error", code: "owner_revoked" })); c.close(); } catch { /* gone */ }
    open.clear();
    streams.clear();
  }, sc.chat.revokeAtMs);
  let sent = 0;
  const timer = setInterval(() => {
    if (sent >= sc.chat!.live) { clearInterval(timer); return; }
    sent++;
    const e = entry(sc.chat!.history + sent, sent % 2 ? "message.agent" : "message.user", "Fixture live " + sent + ".");
    events.push(e);
    for (const c of streams) try { c.enqueue(line({ type: "event", event: e })); } catch { streams.delete(c); }
  }, sc.chat.liveEveryMs);
}
const chatAnswers = (op: string, body: Record<string, unknown>, signal?: AbortSignal): Answer | Response | undefined => {
  if (!sc.chat) return;
  // extra: more chats after s_fixture1, each with one history event of its own ("<id> history.").
  if (op === "directory") return { status: 200, body: { sessions: [SID, ...(sc.chat.extra ?? [])].map(sessionId =>
    ({ sessionId, running: false, role: "owner", events: sessionId === SID ? events.length : 1, members: 1, streams: 0 })), workers: [] } };
  if (op === "detail") return { status: 200, body: { role: "owner", streams: [{ streamId: "main", running: false, queued: 0, task: null }], questions: [], approvals: [], choice: null } };
  if (op === "events" && body.session !== SID) {
    opened.push(String(body.session));
    const sid = String(body.session);
    const own = { ...entry(1, "message.agent", sid + " history."), sessionId: sid, id: "e_" + sid };
    const frames = (body.after ? [] : [{ type: "event", event: own }]).concat({ type: "live" } as never);
    return new Response(new ReadableStream<Uint8Array>({ start(c) { for (const f of frames) c.enqueue(line(f)); track(c, signal); } }),
      { status: 200, headers: { "content-type": "application/x-ndjson" } });
  }
  if (op === "events") {
    opened.push(String(body.session));
    const after = String(body.after ?? "");
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        for (const e of events) if ((e as { id: string }).id > after) c.enqueue(line({ type: "event", event: e }));
        c.enqueue(line({ type: "live" }));
        streams.add(c);
        track(c, signal);
      },
      cancel() { streams.delete(ctrl); open.delete(ctrl); },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
  }
};
const queues = { me: [...(sc.me ?? [])], session: [...(sc.session ?? [])] };
const next = (q: Answer[], fallback: Answer) => (q.length > 1 ? q.shift()! : q[0] ?? fallback);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("https://relay.example.test/")) throw new Error("unexpected fetch " + url);
  const bearer = new Headers(init?.headers).get("authorization")?.startsWith("Bearer ") ? "bearer" : "none";
  const path = url.slice("https://relay.example.test".length);
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const op = path === "/v1/session" ? "GET /v1/session" : String(body?.op);
  ops.push(op + (body ? "@" + String(body.project) : "") + ":" + bearer + (init?.credentials === "omit" ? "" : ":credentials"));
  const special = path === "/v1/session" || op === "session" ? undefined : chatAnswers(op, body ?? {}, init?.signal ?? undefined);
  if (special instanceof Response) return special;
  const answer = path === "/v1/session" ? next(queues.me, { status: 200, body: ME })
    : op === "session" ? next(queues.session, { status: 200, body: { mode: "owner" } })
    : special ?? sc.ops?.[op] ?? { status: 503, body: { error: "Fixture: not answered." } };
  if (answer === "network") throw new TypeError("Failed to fetch");
  return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;
const ME = { email: sc.email ?? "owner@example.test", workspaces: [{ id: "ws1", name: "Fixture workspace", online: true }] };

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
// Render activity, per second: a runaway update loop shows as an unbounded count (or React #185).
let mutations = 0;
const perSecond: number[] = [];
// Every page title shown, in order, however briefly: a chat that flashed would be listed here.
const headings: string[] = [];
new MutationObserver(list => {
  mutations += list.length;
  const h = document.querySelector("h1")?.textContent?.trim();
  if (h && headings[headings.length - 1] !== h) headings.push(h);
}).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
const tick = setInterval(() => { perSecond.push(mutations); mutations = 0; }, 1000);
await import(app!);
await wait(sc.waitMs ?? 600);
if (sc.signIn) {
  if (!callback) errors.push("GIS was never initialised");
  callback?.({ credential: sc.signIn });
  startLive();
  await wait(sc.watchMs ?? 1000);
}
const pageText = () => document.getElementById("root")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
const steps = [pageText()];
if (sc.code) {
  const field = document.querySelector<HTMLInputElement>('input[name="code"]');
  if (field) field.value = sc.code; else errors.push("no code field");
}
let lastClick = ops.length;
for (const label of sc.click ?? []) {
  // A button's own text, or a session-list entry's label (its text also carries the event count).
  const button = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label)
    ?? [...document.querySelectorAll<HTMLButtonElement>("nav button")].find(b => b.querySelector(".mantine-NavLink-label")?.textContent?.trim() === label);
  if (!button) { errors.push("no button " + label); break; }
  lastClick = ops.length;
  button.click();
  await wait(sc.waitMs ?? 600);
  steps.push(pageText());
}
if (sc.afterMs) await wait(sc.afterMs);
const opsAfter = ops.slice(lastClick);   // from the moment the last button was pressed
// A name that is missing from the built file is the build's fault, not the page's (task 1509): keep that file.
if (errors.some(e => /ReferenceError|SyntaxError/.test(e))) errors.push("app.js: " + keepBroken(app!));
const store: Record<string, string> = {};
for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i)!; store[k] = sessionStorage.getItem(k)!; }
writeFileSync(storeFile!, JSON.stringify(store));
console.error = original;
clearInterval(tick);
const seenText = pageText();
const rows: Record<string, number> = {};
for (const e of events) { const t = (e as { payload: string }).payload; rows[t] = seenText.split(t).length - 1; }
const opsAfterRevoke = revokedAt < 0 ? null : ops.slice(revokedAt);
console.log(JSON.stringify({ text: seenText, steps, gis, ops, opsAfter, opsAfterRevoke, cancelled, openStreams: open.size, opened, headings, rows, perSecond, stubbed, keys: Object.keys(store),
  token: store["loxomi.remote.idToken"] ?? null, errors }));
await GlobalRegistrator.unregister();
process.exit(0);
