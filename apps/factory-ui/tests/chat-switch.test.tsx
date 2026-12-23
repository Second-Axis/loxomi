import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { connectLedger, useLedger } from "../lib/client";
import {
  appendFeed, cachedChats, chatLimit, clearDraftIf, draftFor, entryLimit, feedFor, setChatScope,
  subscribeFeed, writeDraft, type Feed,
} from "../lib/chat-memory";
import type { Entry } from "../lib/protocol";

// Synthetic fixtures only: a fake host streams each session's events after the requested cursor,
// with a controlled delay before the first byte, then "live", then any pushed live events.
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const ev = (session: string, n: number): Entry => ({
  id: session + "_" + String(n).padStart(5, "0"), sessionId: session, kind: n % 2 ? "message.agent" : "message.user",
  author: { kind: n % 2 ? "agent" : "user", id: session }, ts: n, payload: session + " says " + n,
} as unknown as Entry);
function fakeHost(history: Record<string, Entry[]>, firstByte: (session: string) => number) {
  const enc = new TextEncoder();
  const calls: { session: string; after: string }[] = [];
  const open = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const line = (o: unknown) => enc.encode(JSON.stringify(o) + "\n");
  const fetcher = async (p: Record<string, unknown>, signal: AbortSignal) => {
    const session = String(p.session), after = String(p.after ?? "");
    calls.push({ session, after });
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        signal.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
        await sleep(firstByte(session));   // keeps going even if aborted: a late response
        const all = history[session] ?? [];
        const from = after ? all.findIndex(e => e.id === after) + 1 : 0;
        try {
          // A reconnect replays one event before the cursor, as a host might on resume.
          for (const e of all.slice(Math.max(0, from - 1))) c.enqueue(line({ type: "event", event: e }));
          c.enqueue(line({ type: "live" }));
          open.set(session, c);
        } catch { /* the reader went away */ }
      },
    });
    return { body } as Pick<Response, "body">;
  };
  const push = (session: string, e: Entry) => {
    (history[session] ??= []).push(e);
    try { open.get(session)?.enqueue(line({ type: "event", event: e })); } catch { /* closed */ }
  };
  const end = (session: string) => { try { open.get(session)?.close(); } catch { /* closed */ } };
  return { fetcher, calls, push, end };
}
// One "mount" of a chat: returns when it first shows the right entries, and a close.
function mount(feed: Feed, session: string, host: ReturnType<typeof fakeHost>, want: number) {
  const t0 = performance.now();
  let status = feed.entries.length ? "Connecting" : "Loading history";
  const correct = () => feed.entries.length >= want && feed.entries.every(e => e.sessionId === session);
  const shown = new Promise<number>(resolve => {
    if (correct()) return resolve(0);
    const off = subscribeFeed(feed, () => { if (correct()) { off(); resolve(performance.now() - t0); } });
  });
  const close = connectLedger({ project: "p1", session, feed, status: s => { status = s; }, fetcher: host.fetcher, flushDelay: 5 });
  return { shown, close, status: () => status };
}
const history = () => Object.fromEntries(["A", "B", "C"].map(s => [s, Array.from({ length: 400 }, (_, i) => ev(s, i + 1))]));
const delays = { A: 120, B: 80, C: 60 } as Record<string, number>;
const ms = (n: number) => Math.round(n) + "ms";

{ // A→B→A and A→B→C, before (fresh state per mount, old behaviour) vs after (per-chat memory).
  setChatScope("owner||p1");
  const run = async (fresh: boolean) => {
    const host = fakeHost(history(), s => delays[s]);
    const feed = (s: string) => fresh ? { entries: [], after: "", seen: new Set<string>(), details: new Map(), listeners: new Set() } as Feed : feedFor("p1\u0000" + s);
    const times: Record<string, number> = {};
    for (const [step, s] of [["A", "A"], ["B", "B"], ["A again", "A"], ["C", "C"], ["B again", "B"]] as const) {
      const m = mount(feed(s), s, host, 400);
      times[step] = await m.shown;
      await sleep(5);
      m.close();
    }
    return { times, calls: host.calls };
  };
  const before = await run(true);
  setChatScope("owner||p1-after");
  const after = await run(false);
  console.log("  switch-to-first-correct-render, before:", Object.entries(before.times).map(([k, v]) => k + " " + ms(v)).join(", "));
  console.log("  switch-to-first-correct-render, after: ", Object.entries(after.times).map(([k, v]) => k + " " + ms(v)).join(", "));
  assert.ok(before.times["A again"] >= delays.A, "before: returning to A waits for a full history replay");
  assert.equal(after.times["A again"], 0, "after: returning to A shows its own events immediately");
  assert.equal(after.times["B again"], 0);
  assert.ok(after.times.A >= delays.A, "a first visit still loads, honestly");
  assert.equal(before.calls.filter(c => c.after === "").length, 5, "before: every switch replays the whole history");
  const returns = after.calls.filter((c, i) => after.calls.findIndex(d => d.session === c.session) !== i);
  assert.ok(returns.length === 2 && returns.every(c => c.after.endsWith("_00400")), "after: a return resumes from its cursor");
  console.log("PASS A→B→A and A→B→C: a returning chat shows its own cached events at 0ms and resumes from its cursor");
}

await (async () => { // A's response arrives late, after the switch to B, and A keeps streaming while B is open.
  setChatScope("owner||p2");
  const host = fakeHost(history(), s => s === "A" ? 150 : 10);
  const A = feedFor("p1\u0000A"), B = feedFor("p1\u0000B");
  const a = mount(A, "A", host, 1);
  await sleep(20);
  a.close();                                  // switch away before A's history arrives
  const b = mount(B, "B", host, 400);
  await b.shown;
  await sleep(200);                           // A's late response lands now
  assert.equal(A.entries.length, 0, "a closed connection never writes, even when its response arrives late");
  assert.ok(B.entries.every(e => e.sessionId === "B"));
  host.push("A", ev("A", 401));               // live activity for A while on B
  host.push("B", ev("B", 401));
  await sleep(30);
  assert.equal(B.entries.length, 401);
  assert.ok(B.entries.every(e => e.sessionId === "B"), "B never receives A's events");
  b.close();
  const back = mount(A, "A", host, 401);
  await back.shown;
  assert.equal(new Set(A.entries.map(e => e.id)).size, A.entries.length, "no duplicates");
  assert.ok(A.entries.every(e => e.sessionId === "A"));
  back.close();
  console.log("PASS late and live events for A while on B stay in A; B never shows them");
})();

await (async () => { // Reconnect: the stream drops, resumes from the cursor, the overlap is not duplicated.
  setChatScope("owner||p3");
  const host = fakeHost(history(), () => 5);
  const A = feedFor("p1\u0000A");
  const m = mount(A, "A", host, 400);
  await m.shown;
  host.push("A", ev("A", 401));
  await sleep(20);
  host.end("A");
  host.push("A", ev("A", 402));
  await sleep(1100);                          // the first reconnect waits 1s
  assert.equal(host.calls.at(-1)!.after, "A_00401");
  await sleep(30);
  assert.deepEqual(A.entries.slice(-3).map(e => e.id), ["A_00400", "A_00401", "A_00402"]);
  assert.equal(new Set(A.entries.map(e => e.id)).size, A.entries.length);
  assert.equal(m.status(), "Live");
  m.close();
  console.log("PASS reconnect resumes from the cursor without duplicates");
})();

await (async () => { // The cache is bounded and forgotten on project change or sign-out; chats on screen are kept whole.
  setChatScope("owner||p4");
  const tick = () => new Promise(r => setTimeout(r, 0));
  const shown = feedFor("p1\u0000S0");
  const off = subscribeFeed(shown, () => {});
  for (let i = 1; i <= 12; i++) feedFor("p1\u0000S" + i);
  assert.equal(cachedChats(), chatLimit);
  assert.equal(feedFor("p1\u0000S0"), shown, "the chat on screen is never evicted");
  // On screen, nothing is trimmed: every event stays, as before the cache.
  shown.details.set("main", { snapshot: true });
  appendFeed(shown, Array.from({ length: entryLimit + 50 }, (_, i) => ev("S0", i)));
  await tick();
  assert.equal(shown.entries.length, entryLimit + 50, "the open chat keeps all its events");
  assert.equal(shown.entries[0].id, ev("S0", 0).id, "including the oldest");
  assert.equal(feedFor("p1\u0000S0"), shown, "still cached while on screen");
  // A re-subscribe in the same task (StrictMode, re-render) never drops it.
  off(); const again = subscribeFeed(shown, () => {}); await tick();
  assert.equal(feedFor("p1\u0000S0"), shown);
  // Leaving with more than entryLimit drops the whole feed (events, cursor, detail snapshot): a
  // return starts empty and replays in full, as dev does on every switch.
  again(); await tick();
  const back = feedFor("p1\u0000S0");
  assert.notEqual(back, shown, "dropped, never trimmed");
  assert.deepEqual([back.entries.length, back.after, back.seen.size, back.details.size], [0, "", 0, 0]);
  // Within the limit, a chat that leaves stays cached for an instant return.
  const small = feedFor("p1\u0000S1");
  appendFeed(small, [ev("S1", 1), ev("S1", 2)]);
  subscribeFeed(small, () => {})(); await tick();
  assert.equal(feedFor("p1\u0000S1"), small);
  // An off-screen feed that a closing connection pushes past the limit is dropped as well.
  appendFeed(small, Array.from({ length: entryLimit }, (_, i) => ev("S1", i + 3))); await tick();
  assert.notEqual(feedFor("p1\u0000S1"), small);
  // Bound: at most chatLimit cached chats, each within entryLimit, plus the open one.
  writeDraft("draft:x", { text: "secret plan" });
  setChatScope("owner||p5");                   // project change
  assert.equal(cachedChats(), 0);
  assert.equal(draftFor("draft:x").text, "");
  writeDraft("draft:y", { text: "keep?" }); feedFor("p1\u0000S1");
  setChatScope("signed-out||p5");             // sign-out
  assert.deepEqual([cachedChats(), draftFor("draft:y").text], [0, ""]);
  console.log("PASS cache bound (" + chatLimit + " chats within " + entryLimit + " events, plus the open chat in full; an oversized chat is dropped on leaving) and cleared on project change and sign-out");
})();

{ // Drafts: exact multiline text and attachments per chat; a late success only clears its own, unchanged draft.
  setChatScope("owner||p6");
  const A = "draft:" + JSON.stringify(["p1", "A", "main"]), B = "draft:" + JSON.stringify(["p1", "B", "main"]);
  const img = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
  const text = "line one\n\n  indented two\t\nthree  ";
  writeDraft(A, { text, files: [{ id: "att_1", file: img }] });
  assert.deepEqual(draftFor(B), { text: "", files: [], revision: 0 }, "B starts empty");
  writeDraft(B, { text: "for B" });
  assert.equal(draftFor(A).text, text, "multiline text restored exactly");
  assert.equal(draftFor(A).files[0].file, img, "the same File object is restored");
  // Send A, switch to B, type, then A succeeds: B keeps its draft; A's unchanged draft is cleared.
  const token = draftFor(A).revision;
  writeDraft(B, { text: "for B, more" });
  assert.equal(clearDraftIf(A, token), true);
  assert.deepEqual([draftFor(A).text, draftFor(A).files.length, draftFor(B).text], ["", 0, "for B, more"]);
  // Send A, return to A and edit, then A succeeds late: the edit is kept.
  writeDraft(A, { text: "first" });
  const t2 = draftFor(A).revision;
  writeDraft(A, { text: "first, edited" });
  assert.equal(clearDraftIf(A, t2), false);
  assert.equal(draftFor(A).text, "first, edited");
  // A deleted and retyped draft never matches an older token.
  writeDraft(A, { text: "" }); writeDraft(A, { text: "new" });
  assert.equal(clearDraftIf(A, t2), false);
  // Failure: nothing is cleared, so the draft stays for a retry.
  assert.equal(draftFor(A).text, "new");
  console.log("PASS drafts keep exact text and images per chat; late success clears only its own unchanged draft");
}

{ // Rendering: a chat only ever renders its own cached events, never another chat's.
  setChatScope("owner||p7");
  appendFeed(feedFor("p1\u0000A"), [ev("A", 1), ev("A", 2)]);
  appendFeed(feedFor("p1\u0000B"), [ev("B", 1)]);
  function Probe({ session }: { session: string }) {
    const { entries, status } = useLedger("p1", session);
    return <ul data-status={status}>{entries.map(e => <li key={e.id}>{String(e.payload)}</li>)}</ul>;
  }
  const a = renderToStaticMarkup(<Probe session="A"/>), b = renderToStaticMarkup(<Probe session="B"/>), c = renderToStaticMarkup(<Probe session="C"/>);
  assert.match(a, /A says 1.*A says 2/); assert.doesNotMatch(a, /B says/);
  assert.match(b, /B says 1/); assert.doesNotMatch(b, /A says/);
  assert.match(a, /data-status="Connecting"/, "known chat: its own events while catching up");
  assert.equal(c, '<ul data-status="Loading history"></ul>', "unknown chat: a neutral loading state, nothing else");
  console.log("PASS each chat renders only its own events; an unseen chat shows a neutral loading state");
}
