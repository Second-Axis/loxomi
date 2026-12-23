// Chat switching with the real hooks: useLedger and Composer run on a small hook runtime
// (tests/hook-runtime.ts) with the real fetch path to a fake host behind /api/factory. Each switch
// is a remount, as page.tsx's <Conversation key={sessionId}> does. Synthetic data only.
//
//   bun tests/switch-live.test.tsx [--before=<another lib/client.ts>]   also times that version
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { find, installReact, mount, settle } from "./hook-runtime";
import type { Entry } from "../lib/protocol";

installReact();
const g = globalThis as Record<string, unknown>;
const { useLedger, actionFeedback } = await import("../lib/client");
const { default: Composer, Thumbnails } = await import("../app/composer");
const { default: PendingList } = await import("../app/pending-list");
const { feedFor, setChatScope } = await import("../lib/chat-memory");
const { emptyTranscript, streamActivity } = await import("../lib/activity");
// The composer's effects listen on window and document; stubbed after the imports, so Next's
// modules load as on the server.
g.window ??= { addEventListener() {}, removeEventListener() {} };
g.document ??= { addEventListener() {}, removeEventListener() {}, getElementById: () => null };
const beforeArg = process.argv.find(a => a.startsWith("--before="))?.slice(9);
const before = beforeArg ? (await import(resolve(beforeArg))).useLedger as typeof useLedger : undefined;

let failures = 0;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 12).join("\n   ")); }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// The fake host: each session's events after the requested cursor, after a first-byte delay.
const ev = (session: string, n: number): Entry => ({
  id: session + "_" + String(n).padStart(5, "0"), sessionId: session, kind: n % 2 ? "message.agent" : "message.user",
  author: { kind: n % 2 ? "agent" : "user", id: session }, ts: n, payload: session + " says " + n,
} as unknown as Entry);
const history: Record<string, Entry[]> = Object.fromEntries(["sA", "sB", "sC"].map(s => [s, Array.from({ length: 400 }, (_, i) => ev(s, i + 1))]));
const firstByte: Record<string, number> = { sA: 120, sB: 80, sC: 60 };
const calls: { session: string; after: string }[] = [];
const enc = new TextEncoder();
g.fetch = async (_url: unknown, init: { body: string; signal?: AbortSignal }) => {
  const p = JSON.parse(init.body) as { op: string; session: string; after?: string };
  assert.equal(p.op, "events", "only the ledger reads the host here");
  const after = p.after ?? "";
  calls.push({ session: p.session, after });
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      init.signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
      await sleep(firstByte[p.session] ?? 0);
      const all = history[p.session] ?? [];
      const from = after ? all.findIndex(e => e.id === after) + 1 : 0;
      try {
        for (const e of all.slice(from)) c.enqueue(enc.encode(JSON.stringify({ type: "event", event: e }) + "\n"));
        c.enqueue(enc.encode(JSON.stringify({ type: "live" }) + "\n"));
      } catch { /* the reader went away */ }
    },
  });
  return new Response(body);
};

// A→B→A→C→B, each a fresh mount. Time from mount to the first render showing the selected chat's
// own 400 events, and count renders that ever held another chat's events.
async function switches(impl: typeof useLedger) {
  const times: Record<string, number> = {};
  let crossed = 0, mounted: ReturnType<typeof mount> | undefined;
  const start = calls.length;
  for (const [step, s] of [["A", "sA"], ["B", "sB"], ["A again", "sA"], ["C", "sC"], ["B again", "sB"]] as const) {
    mounted?.unmount();
    const t0 = performance.now();
    let done!: (ms: number) => void, shown = false;
    const first = new Promise<number>(r => (done = r));
    mounted = mount(({ session }: { session: string }) => impl("p1", session), { session: s }, out => {
      const entries = (out as { entries: Entry[] }).entries;
      if (entries.some(e => e.sessionId !== s)) crossed++;
      if (!shown && entries.length >= 400 && entries.every(e => e.sessionId === s)) { shown = true; done(performance.now() - t0); }
    });
    const deadline = sleep(2000).then(() => { throw new Error(step + ": " + s + "'s own events never rendered alone (cross-chat renders " + crossed + ")"); });
    try { times[step] = await Promise.race([first, deadline]); }
    catch (e) { mounted.unmount(); throw e; }
    await sleep(5);
  }
  mounted?.unmount();
  return { times, crossed, fetches: calls.slice(start) };
}
const fmt = (t: Record<string, number>) => Object.entries(t).map(([k, v]) => k + " " + Math.round(v) + "ms").join(", ");

await test("real useLedger: a returning chat renders its own events at once and resumes from its cursor; no cross-chat render", async () => {
  if (before) {
    const b = await switches(before);
    console.log("   before (" + beforeArg + "): " + fmt(b.times) + "; full replays " + b.fetches.filter(f => !f.after).length + "/5; cross-chat renders " + b.crossed);
  }
  setChatScope("owner||p1|timing");
  const a = await switches(useLedger);
  console.log("   after (this tree): " + fmt(a.times) + "; full replays " + a.fetches.filter(f => !f.after).length + "/5; cross-chat renders " + a.crossed);
  assert.equal(a.crossed, 0);
  assert.ok(a.times["A again"] < 10 && a.times["B again"] < 10, "returning chats show at once");
  assert.deepEqual(a.fetches.filter(f => f.after).map(f => [f.session, f.after]), [["sA", "sA_00400"], ["sB", "sB_00400"]], "returns resume from the cursor");
});

await test("real useLedger without a remount: the old chat's in-flight load never renders in the new one", async () => {
  setChatScope("owner||p1|same-mount");
  const shown: string[] = [];
  const m = mount(({ session }: { session: string }) => useLedger("p1", session), { session: "sA" }, out => {
    for (const e of (out as { entries: Entry[] }).entries) shown.push(e.sessionId);
  });
  await sleep(20);                       // sA's first byte is 120ms away
  m.update({ session: "sB" });
  await sleep(300);                      // long past both loads
  const entries = (m.out as { entries: Entry[] }).entries;
  m.unmount();
  assert.equal(entries.length, 400);
  assert.ok(entries.every(e => e.sessionId === "sB"));
  assert.ok(!shown.includes("sA"), "sA's late load never rendered");
});

await test("real useLedger: an open chat past entryLimit keeps every event; leaving drops it, detail too, and a return replays it in full", async () => {
  setChatScope("owner||p1|big");
  const big = 6000;
  history.sBig = Array.from({ length: big }, (_, i) => ev("sBig", i + 1));
  const until = async (ok: () => boolean, what: string) => {
    const end = Date.now() + 5000;
    while (!ok()) { if (Date.now() > end) throw new Error("timed out: " + what); await sleep(5); }
  };
  type Out = { entries: Entry[]; status: string };
  let last: Out = { entries: [], status: "" }, first: Out | undefined;
  const view = (out: unknown) => { last = out as Out; first ??= last; };
  let m = mount(({ session }: { session: string }) => useLedger("p1", session), { session: "sBig" }, view);
  await until(() => last.entries.length >= big, "first load");
  await sleep(100);
  assert.equal(last.entries.length, big, "on screen, every event stays");
  assert.equal(new Set(last.entries.map(e => e.id)).size, big);
  assert.equal(last.entries[0].id, "sBig_00001", "including the oldest");
  const shown = feedFor("p1\u0000sBig");
  assert.equal(shown.entries.length, big, "the open chat's feed is the one rendered");
  shown.details.set("main", { snapshot: true });
  m.unmount(); await settle();
  const back = feedFor("p1\u0000sBig");
  assert.notEqual(back, shown, "leaving with more than entryLimit drops the feed");
  assert.deepEqual([back.entries.length, back.after, back.details.size], [0, "", 0], "events, cursor and detail snapshot together");
  const from = calls.length; first = undefined;
  m = mount(({ session }: { session: string }) => useLedger("p1", session), { session: "sBig" }, view);
  assert.deepEqual([first!.entries.length, first!.status], [0, "Loading history"], "a neutral loading state, as dev on every switch");
  await until(() => last.entries.length >= big, "replay");
  await sleep(100);
  m.unmount();
  assert.deepEqual(calls.slice(from).map(c => [c.session, c.after]), [["sBig", ""]], "a full replay from the start");
  assert.equal(last.entries.length, big);
  assert.equal(new Set(last.entries.map(e => e.id)).size, big, "no duplicates");
});

// The composer: real Composer, driven through its own handlers. With the pending queue (#745) a send
// leaves the draft at once for a pending entry in its own chat, and the entry carries any failure.
type Call = { params: Record<string, unknown>; resolve(v: unknown): void; reject(e: Error): void };
function fakeAct(session: string, stream = "main", older = false, listing?: Promise<unknown>) {
  const sent: Call[] = [];
  const act = Object.assign((params: Record<string, unknown>) => {
    // The reload listing: nothing held. An older host has no such route (404). `listing`: held by the test.
    if (params.op === "queued") return listing ?? (older ? Promise.reject(Object.assign(new Error("Not found"), { status: 404 })) : Promise.resolve({ inputs: [] }));
    if (params.op === "unsend") return Promise.resolve({});
    return new Promise((res, rej) => sent.push({ params, resolve: res, reject: rej }));
  }, { scope: { project: "p1", session, stream } });
  return { act, sent };
}
const props = (target: string, act: unknown, extra: Record<string, unknown> = {}) => ({
  target, act, busy: false, disabled: false, owner: true, canChat: true, reason: "", model: "auto", stop() {}, running: false, ...extra,
}) as Parameters<typeof Composer>[0];
type M = ReturnType<typeof mount>;
const open = (target: string, act: unknown, extra?: Record<string, unknown>) => mount(Composer, props(target, act, extra));
const box = (m: M) => find(m.out, el => typeof el.props["aria-label"] === "string" && (el.props["aria-label"] as string).startsWith("Message "))[0];
const text = (m: M) => box(m).props.value as string;
const type = (m: M, value: string) => (box(m).props.onChange as (e: unknown) => void)({ target: { value } });
const enter = (m: M) => (box(m).props.onKeyDown as (e: unknown) => void)({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
const thumbs = (m: M) => (find(m.out, el => el.type === Thumbnails)[0]?.props.items ?? []) as { id: string; file: File }[];
const pending = (m: M) => (find(m.out, el => el.type === PendingList)[0]?.props.items ?? []) as { text: string; state: string; key: string }[];
// The composer's native picker (#1611): a type=file input whose change event carries the chosen files.
const attach = (m: M, files: File[]) => (find(m.out, el => el.type === "input" && el.props.type === "file")[0].props.onChange as (e: unknown) => void)(
  { currentTarget: { files, value: "chosen" } });
const detail = (m: M) => JSON.stringify(find(m.out, el => el.props.id === "composeDetail").map(el => el.props.children));
const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], name, { type: "image/png" });
// An image whose bytes take a while to read, so the composer is still encoding when the user moves on.
class SlowFile extends File {
  constructor(name: string, private wait: number) { super([new Uint8Array([137, 80, 78, 71, 9])], name, { type: "image/png" }); }
  override async arrayBuffer() { await sleep(this.wait); return super.arrayBuffer(); }
}
const sends = (c: Call[]) => c.map(x => [x.params.op, x.params.text]);

await test("composer: multiline drafts and attachments are per chat and come back exactly; removal works", async () => {
  setChatScope("owner||p1|drafts");
  const A = fakeAct("dA"), B = fakeAct("dB");
  const image = png("a.png");
  let a = open("A", A.act);
  type(a, "line 1\n  line 2\n"); attach(a, [image]); await settle();
  assert.deepEqual([text(a), thumbs(a).length], ["line 1\n  line 2\n", 1]);
  a.unmount();
  const b = open("B", B.act); await settle();
  assert.deepEqual([text(b), thumbs(b).length], ["", 0], "B never shows A's draft or images");
  type(b, "b draft"); await settle();
  b.unmount();
  a = open("A", A.act); await settle();
  assert.equal(text(a), "line 1\n  line 2\n", "exact text, whitespace and newlines");
  assert.equal(thumbs(a)[0]?.file, image, "the same File comes back");
  (find(a.out, el => el.type === Thumbnails)[0].props.remove as (id: string) => void)(thumbs(a)[0].id); await settle();
  assert.deepEqual([thumbs(a).length, text(a)], [0, "line 1\n  line 2\n"], "Remove drops the image only");
  a.unmount();
  const again = open("B", B.act); await settle();
  assert.equal(text(again), "b draft");
  again.unmount();
});

await test("composer: a send becomes its own chat's pending entry; a late ack after a switch never touches another chat; typing while images encode is kept", async () => {
  setChatScope("owner||p1|late");
  const D = fakeAct("lD"), E = fakeAct("lE");
  let d = open("D", D.act);
  type(d, "send me"); await settle(); enter(d); await settle();
  assert.deepEqual(sends(D.sent), [["send", "send me"]]);
  assert.match(String(D.sent[0].params.requestKey), /^pk_/, "sent under its own requestKey");
  assert.deepEqual([text(d), pending(d).map(i => [i.text, i.state])], ["", [["send me", "sending"]]], "the message left the draft for its entry");
  d.unmount();
  const e = open("E", E.act); await settle();
  assert.deepEqual(pending(e), [], "E never shows D's entry");
  type(e, "e is typing"); await settle();
  D.sent[0].resolve({ accepted: true }); await settle();
  assert.equal(text(e), "e is typing", "the late ack never touches E");
  assert.deepEqual(E.sent, [], "nothing was sent to E");
  e.unmount();
  d = open("D", D.act); await settle();
  assert.deepEqual([text(d), pending(d).length], ["", 0], "D's entry settled on its ack");
  // Typing on a remount while the first mount is still encoding images: the edit is kept, the entry
  // holds exactly what was submitted.
  attach(d, [new SlowFile("slow.png", 80)]); type(d, "second"); await settle(); enter(d);
  d.unmount();
  d = open("D", D.act); await settle();
  type(d, "second, edited"); await settle();
  await sleep(150); await settle();
  assert.equal(text(d), "second, edited", "newer typing is kept");
  assert.deepEqual(D.sent.slice(1).map(c => [c.params.text, (c.params.images as unknown[]).length]), [["second", 1]]);
  d.unmount();
});

await test("composer: a send that fails after a switch keeps its text on its entry and never warns in the other chat", async () => {
  setChatScope("owner||p1|fail");
  const F = fakeAct("fF"), G = fakeAct("fG");
  let f = open("F", F.act);
  type(f, "will fail\nline two"); await settle(); enter(f); await settle();
  f.unmount();
  const gm = open("G", G.act); await settle();
  type(gm, "g"); await settle();
  F.sent[0].reject(Object.assign(new Error("Connection failed (502)"), { status: 502 })); await settle();
  assert.ok(!detail(gm).includes("Connection failed"), "no warning in G");
  assert.deepEqual([text(gm), pending(gm)], ["g", []]);
  gm.unmount();
  f = open("F", F.act); await settle();
  assert.deepEqual(pending(f).map(i => [i.text, i.state]), [["will fail\nline two", "failed"]], "the text stays on its entry, with Retry");
  assert.equal(text(f), "");
  f.unmount();
});

await test("composer: the target binds at submit; a stream switch while images encode can't redirect the send", async () => {
  setChatScope("owner||p1|bind");
  const main = fakeAct("bS", "main"), side = fakeAct("bS", "st_2");
  const m = open("S", main.act);
  attach(m, [new SlowFile("s.png", 30)]); type(m, "with image"); await settle();
  enter(m);
  m.update(props("S", side.act));           // same mount, another stream, before encoding finishes
  await sleep(80); await settle(5);
  assert.deepEqual([sends(main.sent), sends(side.sent)], [[["send", "with image"]], []]);
  assert.equal((main.sent[0].params.images as unknown[]).length, 1);
  assert.deepEqual([text(m), pending(m)], ["", []], "the other stream shows its own (empty) draft and entries");
  m.unmount();
});

await test("composer on a host without keyed sends (rev 19): the host's queued state shows in its own chat; an uncertain failure offers Resend, not Retry", async () => {
  setChatScope("owner||p1|older");
  const O = fakeAct("oO", "main", true), P = fakeAct("oP", "main", true), K = fakeAct("oK");
  const o = open("O", O.act, { running: true }); await settle();
  type(o, "behind the turn"); await settle(); enter(o); await settle();
  O.sent[0].resolve({ queued: true, position: 2, streamId: "main" }); await settle();
  assert.deepEqual(pending(o), [], "the entry leaves on its ack: there is no key to settle it by");
  assert.match(detail(o), /Queued · position 2/, "the host's queue position, as before #745");
  type(o, "/steer look at the logs"); await settle(); enter(o); await settle();
  assert.doesNotMatch(detail(o), /Queued/, "a new send clears it");
  assert.deepEqual([O.sent[1].params.steer, O.sent[1].params.text], [true, "look at the logs"]);
  O.sent[1].resolve({ steered: true, streamId: "main" }); await settle();
  assert.match(detail(o), /Sent to the running turn/, "an older host's steer says where it went");
  // Same mount, another stream before the ack: the note belongs to the stream it was sent from.
  type(o, "late one"); await settle(); enter(o); await settle();
  const side = fakeAct("oO", "st_2", true);
  o.update(props("O", side.act, { running: true })); await settle();
  O.sent[2].resolve({ queued: true, position: 3 }); await settle();
  assert.doesNotMatch(detail(o), /Queued|Sent to/, "main's late ack never shows on st_2");
  type(o, "late two"); await settle(); enter(o); await settle();
  o.unmount();
  const p = open("P", P.act, { running: true }); await settle();
  side.sent[0].resolve({ queued: true, position: 4 }); await settle();
  assert.doesNotMatch(detail(p), /Queued|Sent to/, "O's late ack never shows in P");
  type(p, "lost on the way"); await settle(); enter(p); await settle();
  P.sent[0].reject(Object.assign(new Error("Connection failed (502)"), { status: 502 })); await settle();
  assert.deepEqual(pending(p).map(i => [i.text, i.state]), [["lost on the way", "dropped"]], "kept, with Resend: the host ignores keys");
  p.unmount();
  const k = open("K", K.act, { running: true }); await settle();
  type(k, "keyed"); await settle(); enter(k); await settle();
  K.sent[0].resolve({ queued: true, position: 1, requestKey: K.sent[0].params.requestKey, pickup: "keyed" }); await settle();
  assert.deepEqual(pending(k).map(i => i.state), ["waiting"], "a keyed host: the entry waits for its key");
  assert.doesNotMatch(detail(k), /Queued|Sent to/, "and no notice repeats it");
  k.unmount();
});

await test("composer first-ack timing (rev 25): sending doesn't wait for the listing; a lost first ack is checking until it settles; a listed key keeps its entry; a 404 gives the check-chat warning", async () => {
  setChatScope("owner||p1|timing");
  const hold = () => { let answer!: (v: unknown) => void; const p = new Promise((a, f) => { answer = v => v instanceof Error ? f(v) : a(v); }); return { p, answer }; };
  const kl = hold(), K = fakeAct("tK", "main", false, kl.p);
  const k = open("K", K.act, { running: true }); await settle();
  type(k, "first words"); await settle(); enter(k); await settle();
  assert.equal(K.sent.length, 1, "sent while the listing is still in flight");
  const key = K.sent[0].params.requestKey as string;
  K.sent[0].reject(new TypeError("Failed to fetch")); await settle();
  assert.deepEqual(pending(k).map(i => [i.key, i.state]), [[key, "checking"]], "no Retry or Resend yet");
  kl.answer({ inputs: [{ requestKey: key, text: "first words", position: 1 }] }); await settle();
  assert.deepEqual(pending(k).map(i => [i.key, i.state]), [[key, "waiting"]], "the host holds it: the same entry waits for its key");
  assert.equal(K.sent.length, 1, "nothing sent again");
  k.unmount();
  const ol = hold(), O = fakeAct("tO", "main", true, ol.p);
  const o = open("O", O.act, { running: true }); await settle();
  type(o, "older words"); await settle(); enter(o); await settle();
  O.sent[0].reject(new TypeError("Failed to fetch")); await settle();
  assert.deepEqual(pending(o).map(i => i.state), ["checking"]);
  ol.answer(Object.assign(new Error("Not found"), { status: 404 })); await settle();
  assert.deepEqual(pending(o).map(i => [i.text, i.state]), [["older words", "dropped"]], "check-chat warning with Resend, as before");
  assert.equal(O.sent.length, 1, "no automatic retry");
  o.unmount();
});

await test("composer: sign-out or a project change forgets drafts and pending entries and stops their sends; Send queues while running, /steer steers, no queued notice", async () => {
  setChatScope("owner||p1|scope");
  const X = fakeAct("sX");
  let x = open("X", X.act);
  type(x, "private draft"); await settle();
  x.unmount();
  setChatScope("member|someone|p1|scope");
  x = open("X", X.act); await settle();
  assert.equal(text(x), "", "another identity never sees it");
  x.unmount();
  setChatScope("owner||p2|scope");
  x = open("X", X.act); await settle();
  assert.equal(text(x), "");
  x.unmount();
  setChatScope("owner||p1|scope");          // the original identity and project again
  x = open("X", X.act); await settle();
  assert.equal(text(x), "", "forgotten, not just hidden");
  // Pending entries: one on the wire, one behind it. A sign-out forgets both; the second never goes.
  type(x, "on the wire"); await settle(); enter(x); await settle();
  type(x, "behind it"); await settle(); enter(x); await settle();
  assert.deepEqual([sends(X.sent), pending(x).length], [[["send", "on the wire"]], 2]);
  x.unmount();
  setChatScope("signed-out||p1|scope");
  setChatScope("member|someone|p1|scope");
  x = open("X", X.act); await settle();
  assert.deepEqual(pending(x), [], "another identity never sees the entries");
  X.sent[0].resolve({ accepted: true }); await settle(20);
  assert.deepEqual(sends(X.sent), [["send", "on the wire"]], "nothing queued behind it is sent after the change");
  x.unmount();
  // A send still encoding its images when the identity changes never goes out afterwards.
  setChatScope("owner||p1|scope-encoding");
  const Y = fakeAct("sY");
  const y = open("Y", Y.act);
  attach(y, [new SlowFile("late.png", 60)]); type(y, "still encoding"); await settle(); enter(y);
  setChatScope("signed-out||p1|scope-encoding");
  y.update(props("Y", Y.act));               // the page re-renders after the change
  await sleep(120); await settle(20);
  assert.deepEqual(sends(Y.sent), [], "not sent under the next sign-in");
  y.unmount();
  // #745: Send stays Send behind a running turn; steering is only the explicit /steer. Task 53: with nothing
  // typed, the owner's round button is Stop; typed text turns it back into Send.
  const r = open("X", X.act, { running: true }); await settle();
  assert.equal(find(r.out, el => el.props["aria-label"] === "Stop").length, 1);
  type(r, "keep going"); await settle();
  assert.equal(find(r.out, el => el.props["aria-label"] === "Send message").length, 1);
  type(r, "/steer fix it"); await settle();
  assert.equal(find(r.out, el => el.props["aria-label"] === "Steer turn").length, 1);
  r.unmount();
  assert.equal(actionFeedback("send", { queued: true, position: 2 }), null, "the pending entry replaces the queued notice");
});

// #1738: rapid out-of-order switches. The transcript's empty state comes from emptyTranscript (what
// Timeline renders), with live = this chat's own ledger status "Live", as conversation.tsx's `available`
// requires. wB's history arrives only after wC is selected; wC's history is empty; wD is cached.
history.wA = [ev("wA", 1), ev("wA", 2)];
history.wB = [ev("wB", 1), ev("wB", 2), ev("wB", 3)];
history.wC = [];
history.wD = [ev("wD", 1), ev("wD", 2), ev("wD", 3)];
Object.assign(firstByte, { wA: 10, wB: 150, wC: 40, wD: 40 });
type View = { session: string; ids: string[]; status: string; empty: ReturnType<typeof emptyTranscript> };
function view({ session }: { session: string }): View {
  const { entries, status } = useLedger("p1", session);
  const rows = streamActivity(entries, session, "main").rows;
  return { session, ids: entries.map(e => e.sessionId), status, empty: emptyTranscript(rows.length, status === "Live", false, false) };
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 400 && !check(); i++) await sleep(5);
  assert.ok(check(), "timed out: " + what);
}

await test("A→B→C, with B's history arriving after C is selected: C shows only its own status, B's late load never reaches C, C's welcome waits for C's live frame", async () => {
  setChatScope("owner||p1|abc");
  const seen: View[] = [];
  let m = mount(view, { session: "wA" }, out => seen.push(out as View));
  await until(() => (m.out as View).status === "Live", "A live");
  assert.deepEqual((m.out as View).ids, ["wA", "wA"]);
  m.unmount();
  m = mount(view, { session: "wB" }, out => seen.push(out as View));
  await sleep(10);                                   // wB's first byte is 150ms away
  assert.equal((m.out as View).empty, "loading", "B is loading when the user moves on");
  m.unmount();
  const fromC = seen.length;
  m = mount(view, { session: "wC" }, out => seen.push(out as View));
  const first = seen[fromC]!;
  assert.deepEqual([first.session, first.ids, first.empty], ["wC", [], "loading"], "C's first render: C's own status, nothing of A or B");
  await sleep(250);                                  // past wB's first byte and wC's live frame
  const c = seen.slice(fromC);
  assert.ok(c.every(v => v.ids.every(id => id === "wC")), "no C render ever held another chat's events");
  const liveAt = c.findIndex(v => v.status === "Live");
  assert.ok(liveAt > 0, "C went live after its first render");
  assert.ok(c.slice(0, liveAt).every(v => v.empty === "loading"), "the status until C's own live frame");
  assert.ok(c.slice(liveAt).every(v => v.empty === "welcome"), "the welcome only from C's live frame on");
  assert.ok(feedFor("p1\u0000wB").entries.every(e => e.sessionId === "wB"), "B's feed holds only B's events");
  assert.deepEqual(feedFor("p1\u0000wC").entries, [], "C's feed got nothing of B's late load");
  m.unmount();
  // Back to B: its own history, from its own feed, then live.
  m = mount(view, { session: "wB" }, out => seen.push(out as View));
  await until(() => (m.out as View).status === "Live", "B live");
  assert.deepEqual([(m.out as View).ids, (m.out as View).empty], [["wB", "wB", "wB"], null]);
  m.unmount();
});

await test("A→B→D with D cached: D's first render is its own rows, no status and no welcome, while it reconnects", async () => {
  setChatScope("owner||p1|abd");
  feedFor("p1\u0000wD").entries = history.wD!.slice(0, 2);   // seen before: two rows cached
  feedFor("p1\u0000wD").after = "wD_00002";
  const seen: View[] = [];
  let m = mount(view, { session: "wA" }, out => seen.push(out as View));
  await until(() => (m.out as View).status === "Live", "A live");
  m.unmount();
  m = mount(view, { session: "wB" }, out => seen.push(out as View));
  await sleep(10);
  m.unmount();
  const fromD = seen.length;
  m = mount(view, { session: "wD" }, out => seen.push(out as View));
  assert.deepEqual([seen[fromD]!.ids, seen[fromD]!.status, seen[fromD]!.empty], [["wD", "wD"], "Connecting", null], "cached rows at once");
  await until(() => (m.out as View).status === "Live", "D live");
  assert.ok(seen.slice(fromD).every(v => v.empty === null && v.ids.every(id => id === "wD")), "never the status or the welcome over D's rows");
  assert.deepEqual((m.out as View).ids, ["wD", "wD", "wD"], "it resumed from its cursor");
  m.unmount();
});

await test("A→B→C: A's draft and pending entry never show in C, and C's send goes to C only", async () => {
  setChatScope("owner||p1|abc-composer");
  const A = fakeAct("cA"), B = fakeAct("cB"), C = fakeAct("cC");
  let a = open("A", A.act);
  type(a, "a sent"); await settle(); enter(a); await settle();
  type(a, "a draft"); await settle();
  assert.deepEqual([text(a), pending(a).map(i => i.text)], ["a draft", ["a sent"]]);
  a.unmount();
  const b = open("B", B.act); await settle(); b.unmount();
  const c = open("C", C.act); await settle();
  assert.deepEqual([text(c), pending(c), thumbs(c).length], ["", [], 0], "nothing of A's in C");
  type(c, "c sends"); await settle(); enter(c); await settle();
  assert.deepEqual([sends(A.sent), sends(B.sent), sends(C.sent)], [[["send", "a sent"]], [], [["send", "c sends"]]]);
  A.sent[0]!.resolve({ accepted: true }); await settle();
  assert.deepEqual(pending(c).map(i => i.text), ["c sends"], "A's late ack never touches C");
  c.unmount();
  a = open("A", A.act); await settle();
  assert.equal(text(a), "a draft", "A's draft is still A's");
  a.unmount();
});

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
