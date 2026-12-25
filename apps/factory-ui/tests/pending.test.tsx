import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import PendingList from "../app/pending-list";
import Composer from "../app/composer";
import { UIProvider } from "../app/ui";
import { admit, actionFeedback } from "../lib/client";
import { streamActivity } from "../lib/activity";
import { PendingQueue, busyText, checkingText, eventKey, failureState, hostNote, newKey, pace, queueFor, uncertainText, unconfirmedText, type Ack, type Listed, type Pending } from "../lib/pending";
import type { Entry } from "../lib/protocol";

// Synthetic data only. A fake host: acks echo the key (#648 proposal), and can be held or failed.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const tick = () => new Promise(r => setTimeout(r, 0));
function host(opts: { fail?: (item: Pending, n: number) => string | undefined; echo?: boolean; keyed?: boolean } = {}) {
  const posts: { key: string; text: string; images: number; at: number }[] = [];
  let open = 0, maxOpen = 0, n = 0;
  const send = async (item: Pending): Promise<Ack> => {
    open++; maxOpen = Math.max(maxOpen, open); n++;
    await tick();
    open--;
    posts.push({ key: item.key, text: item.text, images: item.images.length, at: n });
    const error = opts.fail?.(item, n);
    if (error) throw new Error(error);
    return { queued: true, position: posts.length, ...(opts.echo === false ? {} : { requestKey: item.key }),
      ...(opts.echo === false || opts.keyed === false ? {} : { pickup: "keyed" }) };
  };
  return { send, posts, maxOpen: () => maxOpen };
}
let seq = 0;
const userEvent = (key: string, text: string, stream = "main"): Entry => ({
  id: "ev_" + ++seq, sessionId: "s1", kind: "message.user", author: { kind: "user", id: "aakash" }, ts: Date.now(),
  payload: text, requestKey: key, ...(stream === "main" ? {} : { streamId: stream }),
} as unknown as Entry);
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const dropEvent = (key: string, reason: string, stream = "main"): Entry => ({
  id: "ev_" + ++seq, sessionId: "s1", kind: "message.dropped", author: { kind: "agent", id: "host" }, ts: Date.now(),
  payload: { requestKey: key, streamId: stream, reason },
} as unknown as Entry);
const coded = (code: string, status = 409) => Object.assign(new Error("Host said " + code), { status, code });
// A chat on a #648 host: the composer's listing at mount was answered, so the host replays acks by key.
const keyedQueue = () => { const q = new PendingQueue(); q.restore([]); return q; };

{ // FIFO: three sends, two with identical text, posted one at a time in order with distinct keys.
  const q = new PendingQueue(), h = host();
  q.send = h.send;
  const a = q.add("same text"), b = q.add("same text"), c = q.add("third");
  assert.deepEqual(q.items.map(i => i.text), ["same text", "same text", "third"], "shown at once, in order");
  assert.ok(q.items.every(i => i.state === "sending"));
  await settle();
  assert.deepEqual(h.posts.map(p => p.key), [a, b, c]);
  assert.equal(new Set([a, b, c]).size, 3, "identical texts keep separate keys");
  assert.equal(h.maxOpen(), 1, "one request in flight");
  assert.ok(q.items.every(i => i.state === "waiting"));
  // Pickup by key only: the first identical one becomes real, the second keeps waiting.
  q.seen([userEvent(a, "same text")], "main");
  assert.deepEqual(q.items.map(i => i.key), [b, c]);
  q.seen([userEvent(b, "same text"), userEvent(c, "third")], "main");
  assert.deepEqual(q.items, []);
  console.log("PASS FIFO with identical texts: one at a time, in order, reconciled by key only");
}

{ // Attachments travel with the entry and are posted with it.
  const q = new PendingQueue(), h = host();
  q.send = h.send;
  const img = { mediaType: "image/png", data: PNG };
  q.add("look", [img, img]);
  assert.deepEqual(q.items[0].images, [img, img]);
  await settle();
  assert.equal(h.posts[0].images, 2);
  const html = renderToStaticMarkup(<UIProvider><PendingList items={q.items} target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}}/></UIProvider>);
  assert.equal((html.match(/src="data:image\/png;base64,/g) ?? []).length, 2);
  console.log("PASS attachments travel with the pending entry");
}

await (async () => { // Failure shows on the entry; Retry reuses the same key; Remove drops it.
  const q = keyedQueue();
  const h = host({ fail: (_, n) => n === 1 ? "Connection failed (502)" : undefined });
  q.send = h.send;
  const key = q.add("retry me");
  await settle();
  assert.deepEqual([q.items[0].state, q.items[0].error], ["failed", "Delivery uncertain."], "a lost connection is uncertain, never the raw text");
  q.retry(key);
  await settle();
  assert.deepEqual(h.posts.map(p => p.key), [key, key], "the retry carries the same requestKey");
  assert.equal(q.items[0].state, "waiting");
  const other = q.add("drop me");
  q.items.find(i => i.key === other)!.state = "failed";
  q.remove(other);
  assert.ok(!q.items.some(i => i.key === other));
  console.log("PASS failure keeps the entry with Retry (same key) and Remove");
})();

await (async () => { // Replay and reconnect: exactly one user message per key on screen.
  const q = new PendingQueue(), h = host();
  q.send = h.send;
  const a = q.add("one"), b = q.add("two");
  await settle();
  const seen = new Set<string>(), store: Entry[] = [];
  const deliver = (events: Entry[]) => { // what useLedger does: admit() dedupes, then the batch reaches the queue
    const rows = events.flatMap(e => admit({ type: "event", event: e } as never, "s1", seen) ?? []);
    store.push(...rows); q.seen(rows, "main");
  };
  const first = [userEvent(a, "one"), userEvent(b, "two")];
  deliver(first);
  deliver(first); // reconnect replays from the last cursor
  deliver([first[1]]);
  const visible = (key: string) => store.filter(e => eventKey(e) === key).length + q.items.filter(i => i.key === key).length;
  assert.deepEqual([visible(a), visible(b)], [1, 1]);
  // A listing after reload never resurrects something already picked up.
  q.restore([{ requestKey: a, text: "one" }, { requestKey: "pk_left_in_queue", text: "three" }]);
  assert.deepEqual(q.items.map(i => [i.key, i.state]), [["pk_left_in_queue", "waiting"]]);
  // The ack can arrive after the real message: still exactly one.
  const late = new PendingQueue();
  let release!: (v: Ack) => void;
  late.send = item => new Promise(r => { release = r; void item; });
  const k = late.add("fast pickup");
  await tick();
  late.seen([userEvent(k, "fast pickup")], "main");
  release({ queued: true, requestKey: k, pickup: "keyed" });
  await settle();
  assert.deepEqual(late.items, []);
  console.log("PASS replayed or reconnected streams give exactly one user message per key");
})();

await (async () => { // Session switch: send in A, switch to B and type, then A fails. B is untouched.
  const A = queueFor(JSON.stringify(["p", "sA", "main"])), B = queueFor(JSON.stringify(["p", "sB", "main"]));
  assert.notEqual(A, B);
  assert.equal(queueFor(JSON.stringify(["p", "sA", "main"])), A, "the same conversation keeps its queue across remounts");
  let fail!: (e: Error) => void;
  A.send = () => new Promise((_, reject) => { fail = reject; });
  A.restore([]);   // A's host replays acks by key
  A.add("for A");
  B.send = host().send;
  await tick();
  B.add("for B");
  fail(new Error("Host unavailable"));
  await settle();
  assert.deepEqual(A.items.map(i => [i.text, i.state]), [["for A", "failed"]]);
  assert.deepEqual(B.items.map(i => [i.text, i.state]), [["for B", "waiting"]]);
  B.seen([userEvent(A.items[0].key, "for A")], "main"); // A's key never touches B
  // Messages still waiting in A keep going to A while B is open (A's sender stays bound to A).
  const sentA: string[] = [];
  A.send = async item => { sentA.push(item.text); return { queued: true, requestKey: item.key, pickup: "keyed" }; };
  A.retry(A.items[0].key); A.add("second for A");
  await settle();
  assert.deepEqual(sentA, ["for A", "second for A"]);
  assert.deepEqual(B.items.map(i => i.text), ["for B"]);
  assert.equal(B.items.length, 1);
  // A different stream of the same session is a different conversation too.
  const q = new PendingQueue(); q.send = host().send;
  const k = q.add("main only"); await settle();
  q.seen([userEvent(k, "main only", "st_2")], "main");
  assert.equal(q.items.length, 1, "a branch's message.user doesn't reconcile main's entry");
  console.log("PASS session and stream switches keep pending entries separate; A's outcome never reaches B");
})();

await (async () => { // Older hosts (no requestKey echo): drop on ack so the message is never shown twice.
  const q = new PendingQueue(); q.send = host({ echo: false }).send;
  q.add("old host"); await settle();
  assert.deepEqual(q.items, []);
  // A host drop signal (provisional) turns a waiting entry into an actionable failure.
  const d = new PendingQueue(); d.send = host().send;
  const k = d.add("gone"); await settle();
  d.seen([dropEvent(k, "stopped")], "main");
  assert.deepEqual([d.items[0].state, d.items[0].error], ["dropped", "Not delivered: it was stopped before it ran."]);
  assert.match(newKey(), /^[A-Za-z0-9_-]{1,128}$/);
  console.log("PASS older hosts degrade without duplicates; drop signals become failures");
})();

{ // Rendering: no queued, position, sending or count text; accessible busy state; shadcn controls.
  const items: Pending[] = [
    { key: "k1", text: "first", images: [], state: "sending" },
    { key: "k2", text: "first", images: [], state: "waiting" },
    { key: "k3", text: "broken", images: [], state: "failed", error: "Connection failed (502)" },
  ];
  // Rendered without the Mantine provider: the pending UI needs none.
  const html = renderToStaticMarkup(<PendingList items={items} target="frontend-lead" retry={() => {}} resend={() => {}} remove={() => {}}/>);
  const text = html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(text, /Queued|queued|position|Sending|sending/, "no visible queue wording");
  assert.equal((html.match(/aria-busy="true"/g) ?? []).length, 2);
  assert.equal((html.match(/<span class="sr-only">Waiting for frontend-lead<\/span>/g) ?? []).length, 2);
  assert.match(html, /data-slot="alert"[^>]*role="alert"|role="alert"[^>]*data-slot="alert"/);
  assert.match(html, /Delivery uncertain\./);
  assert.doesNotMatch(html, /Connection failed/, "an uncertain entry never shows the host's text");
  assert.equal((html.match(/data-slot="button"/g) ?? []).length, 2, "Retry and Remove are shadcn Buttons");
  assert.match(html, /Retry/); assert.match(html, /Remove/);
  assert.doesNotMatch(html, /mantine-/, "no Mantine in the new UI");
  assert.equal((html.match(/>first</g) ?? []).length, 2, "both identical entries render");
  console.log("PASS pending entries render with no queue wording, aria-busy plus hidden text, and shadcn Retry/Remove");
}

{ // Send is Send while a turn runs; steering is explicit. Queue notices are gone. Task 53: with nothing typed the
  // owner's round button is Stop (composer-stop-dom covers typed text turning it into Send); a member sees Send.
  const compose = (owner:boolean) => renderToStaticMarkup(<UIProvider><Composer target="Loxomi" act={async () => undefined} busy={false} disabled={false}
    owner={owner} canChat reason="" running model="auto" stop={() => {}}/></UIProvider>);
  const html = compose(true) + compose(false);
  assert.match(compose(true), /aria-label="Stop"/);
  assert.match(compose(false), /aria-label="Send message"/);
  assert.doesNotMatch(html, /Steer the current turn|Steer turn/);
  assert.equal(actionFeedback("send", { queued: true, position: 2 }), null);
  const entries = [
    { id: "d1", sessionId: "s1", kind: "draft.updated", author: { kind: "user", id: "aakash" }, ts: 1, payload: { queued: "hi", streamId: "main" } },
    { id: "m1", sessionId: "s1", kind: "message.user", author: { kind: "user", id: "aakash" }, ts: 2, payload: "hi" },
  ] as unknown as Entry[];
  const ids = JSON.stringify(streamActivity(entries, "s1", "main"));
  assert.ok(!ids.includes('"d1"'), "no queued draft row");
  assert.ok(ids.includes('"m1"'));
  console.log("PASS Send stays Send while running; no queued notice, count source or draft row for ordinary sends");
}

await (async () => { // Rule 1: lost ack → Retry with the same key → exactly one message.user.
  const hostKeys = new Map<string, Ack>(); let turns = 0, lose = true;
  const q = keyedQueue();
  q.send = async item => { // the host accepts, then the response is lost once
    let ack = hostKeys.get(item.key);
    if (!ack) { turns++; ack = { queued: true, position: 1, requestKey: item.key, pickup: "keyed" }; hostKeys.set(item.key, ack); }
    if (lose) { lose = false; throw Object.assign(new Error("Connection failed (502)"), { status: 502 }); }
    return ack;   // a replay: the original ack, no second turn
  };
  const k = q.add("deliver once"); await settle();
  assert.equal(q.items[0].state, "failed");
  q.retry(k); await settle();
  assert.deepEqual([turns, q.items[0].key, q.items[0].state], [1, k, "waiting"]);
  q.seen([userEvent(k, "deliver once")], "main");
  assert.deepEqual(q.items, []);
  console.log("PASS lost ack: Retry reuses the key, the host replays its ack, one turn and one message");
})();

await (async () => { // Rule 2 and 4: drop → Resend with a NEW key → one message; stale old-key events change nothing.
  const sent: string[] = [];
  const q = new PendingQueue();
  q.send = async item => { sent.push(item.key); return { queued: true, requestKey: item.key, pickup: "keyed" }; };
  q.add("before"); const old = q.add("resend me"); q.add("after"); await settle();
  q.seen([dropEvent(old, "failed")], "main");
  assert.deepEqual(q.items.map(i => i.state), ["waiting", "dropped", "waiting"]);
  q.retry(old); await settle();
  assert.equal(sent.filter(k => k === old).length, 1, "Retry does nothing for a dropped key: no same-key resend");
  const fresh = q.resend(old)!;
  assert.ok(fresh && fresh !== old);
  await settle();
  assert.deepEqual(q.items.map(i => [i.text, i.state]), [["before", "waiting"], ["resend me", "waiting"], ["after", "waiting"]], "replaced in place");
  assert.equal(q.items[1].key, fresh);
  assert.equal(sent.at(-1), fresh);
  q.seen([dropEvent(old, "stopped"), userEvent(old, "resend me")], "main");   // stale events for the retired key
  assert.deepEqual([q.items[1].key, q.items[1].state], [fresh, "waiting"], "no flip and no reconciliation into the new entry");
  q.seen([userEvent(fresh, "resend me")], "main");
  assert.deepEqual(q.items.map(i => i.text), ["before", "after"]);
  // 409 request_dropped on a same-key retry → dropped (Resend), never the old ack.
  const r = keyedQueue(); let first = true;
  r.send = async item => { if (first) { first = false; throw new Error("network"); } void item; throw coded("request_dropped"); };
  const rk = r.add("x"); await settle(); r.retry(rk); await settle();
  assert.deepEqual([r.items[0].state, r.items[0].error], ["dropped", "Not delivered: this message won't run."], "rev 13: final for that key");
  // Rule 5: 409 request_key_conflict → an error, kept with Resend under a new key.
  const c = new PendingQueue(); c.send = async () => { throw coded("request_key_conflict"); };
  c.add("y"); await settle();
  assert.equal(c.items[0].state, "dropped");
  assert.match(c.items[0].error!, /Resend/);
  console.log("PASS host drop: Resend uses a new key in place, stale old-key events are ignored, 409s are explicit");
})();

await (async () => { // Rule 3: removed goes away and is never resent; Remove on an uncertain entry deletes the host copy.
  const sent: string[] = [], deleted: string[] = [];
  const q = new PendingQueue();
  q.send = async item => { sent.push(item.key); return { queued: true, requestKey: item.key, pickup: "keyed" }; };
  q.unsend = async key => { deleted.push(key); };
  const k = q.add("remove me"); await settle();
  q.seen([dropEvent(k, "removed")], "main");
  assert.deepEqual(q.items, []);
  q.retry(k); q.resend(k); await settle();
  assert.deepEqual(sent, [k], "a removed item is never resent");
  let fail = true;
  q.send = async item => { if (fail) { fail = false; throw new Error("timeout"); } sent.push(item.key); return { queued: true, requestKey: item.key, pickup: "keyed" }; };
  const u = q.add("uncertain"); await settle();
  q.remove(u); await settle();
  assert.deepEqual([q.items.length, deleted], [0, [u]]);
  q.seen([dropEvent(u, "removed"), dropEvent(u, "stopped")], "main");
  assert.deepEqual(q.items, []);
  // Only message.dropped is a drop: other kinds that look like one are ignored.
  const w = q.add("still waiting"); await settle();
  q.seen([{ ...dropEvent(w, "stopped"), kind: "question.cancelled" } as Entry, { ...dropEvent(w, "stopped"), kind: "queue.removed" } as Entry,
    dropEvent(w, "stopped", "st_2")], "main");
  assert.equal(q.items[0].state, "waiting");
  console.log("PASS removed is final and never resent; only message.dropped on this stream counts as a drop");
})();

{ // Reload: the host listing restores only unknown keys for this stream, in position order; images are placeholders.
  const q = new PendingQueue(); q.send = host().send;
  q.restore([
    { requestKey: "pk_2", text: "second", position: 2 },
    { requestKey: "pk_1", text: "first", position: 1, images: [{ mediaType: "image/png", size: 68 }] },
    { requestKey: "pk_b", text: "branch", position: 1, streamId: "st_2" },
  ]);
  assert.deepEqual(q.items.map(i => [i.key, i.state, i.placeholders ?? 0]), [["pk_1", "waiting", 1], ["pk_2", "waiting", 0]]);
  q.seen([dropEvent("pk_1", "reset")], "main");
  assert.equal(q.resend("pk_1"), undefined, "a restored entry without its image bytes can't be resent");
  const html = renderToStaticMarkup(<PendingList items={q.items} target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}}/>);
  assert.match(html, /class="pendingPlaceholder"/);
  assert.match(html, /Not delivered: the session was reset\. Its images weren&#x27;t kept after the reload\./);
  assert.doesNotMatch(html, />\s*Resend/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, " "), /queued|Queued|position/);
  console.log("PASS reload restores from the host listing only, in order, with image placeholders");
}

{ // Failure UI: uncertain → Retry + Remove; host drop → Resend + Remove. shadcn only.
  const html = renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} items={[
    { key: "a", text: "a", images: [], state: "failed", error: "Connection failed (502)" },
    { key: "b", text: "b", images: [], state: "dropped", error: "Not delivered: it was stopped before it ran." },
  ]}/>);
  const [a, b] = html.split('<li class="entry pending failed"').slice(1);
  assert.match(a, /Retry/); assert.doesNotMatch(a, /Resend/); assert.match(a, /Remove/);
  assert.match(b, /Resend/); assert.doesNotMatch(b, /Retry/); assert.match(b, /Remove/);
  assert.equal((html.match(/data-slot="button"/g) ?? []).length, 4);
  assert.doesNotMatch(html, /mantine-/);
  console.log("PASS uncertain failures offer Retry, host drops offer Resend, both offer Remove");
}

await (async () => { // pickup:"keyed" gates key reconciliation exactly (#648 ad19fc4).
  const own = (text: string): Entry => ({ ...userEvent("", text), requestKey: undefined } as unknown as Entry);
  // No capability (older hosts, today's agent chats): even an echoed key never reconciles by key or
  // position. The entry leaves on its successful ack; the timeline shows the real message on pickup.
  for (const opts of [{ echo: false }, { keyed: false }]) {
    const q = new PendingQueue(); q.send = host(opts).send;
    const a = q.add("same"), b = q.add("same");
    assert.equal(q.items.length, 2, "shown at once while sending");
    await settle();
    assert.deepEqual(q.items, [], "removed on ack: nothing is guessed");
    q.seen([own("same"), userEvent(a, "same"), userEvent(b, "same")], "main");
    assert.deepEqual(q.items, []);
  }
  // With the capability: key only. A pickup that beats the ack still gives one message, and another
  // tab's message.user (another key, same user, same text) never consumes this entry.
  const q = new PendingQueue();
  let release!: (a: Ack) => void;
  q.send = item => new Promise(r => { release = r; void item; });
  const k = q.add("mine"); await tick();
  q.seen([userEvent(k, "mine")], "main");
  release({ accepted: true, requestKey: k, pickup: "keyed" }); await settle();
  assert.deepEqual(q.items, [], "pickup before ack: exactly one");
  q.send = host().send;
  const k2 = q.add("mine"); await settle();
  q.seen([userEvent("pk_other_tab", "mine"), own("mine")], "main");
  assert.deepEqual(q.items.map(i => [i.key, i.state]), [[k2, "waiting"]], "other keys and unkeyed messages never consume it");
  console.log("PASS pickup:\"keyed\" gates reconciliation: without it the entry leaves on ack; with it, key only");
})();

await (async () => { // Remove racing pickup: exactly one outcome.
  const mk = () => { const q = new PendingQueue(); q.send = host().send; return q; };
  // The removal wins: gone, and its late message.dropped "removed" changes nothing.
  const a = mk(); const deleted: string[] = [];
  a.unsend = async key => { deleted.push(key); };
  const ka = a.add("drop me"); await settle();
  await a.cancel(ka);
  assert.deepEqual([a.items, deleted], [[], [ka]]);
  a.seen([dropEvent(ka, "removed")], "main");
  assert.deepEqual(a.items, []);
  // Pickup wins: DELETE says not_queued, the entry stays until its message.user, then becomes it once.
  const b = mk();
  b.unsend = async () => { throw coded("not_queued", 404); };
  const kb = b.add("too late"); await settle();
  await b.cancel(kb);
  assert.deepEqual(b.items.map(i => [i.key, i.state, i.removing ?? false]), [[kb, "waiting", false]]);
  b.seen([userEvent(kb, "too late")], "main");
  assert.deepEqual(b.items, []);
  // Pickup arrives while the DELETE is in flight: settled by the event, the 404 changes nothing.
  const c = mk(); let fail!: (e: Error) => void;
  c.unsend = () => new Promise((_, reject) => { fail = reject; });
  const kc = c.add("racing"); await settle();
  const pending = c.cancel(kc);
  assert.equal(c.items[0].removing, true);
  c.seen([userEvent(kc, "racing")], "main");
  fail(coded("not_queued", 404)); await pending;
  assert.deepEqual(c.items, []);
  // Only waiting entries can be removed this way; a network error keeps it waiting.
  const d = mk(); d.unsend = async () => { throw new Error("Connection failed (502)"); };
  const kd = d.add("stays"); await settle();
  await d.cancel(kd);
  assert.deepEqual(d.items.map(i => [i.state, i.removing ?? false]), [["waiting", false]]);
  const html = renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} cancel={() => {}} items={[
    { key: "s", text: "sending", images: [], state: "sending" }, { key: "w", text: "waiting", images: [], state: "waiting" },
  ]}/>);
  assert.equal((html.match(/aria-label="Remove message"/g) ?? []).length, 1, "only a waiting entry offers Remove");
  assert.doesNotMatch(html.replace(/<[^>]+>/g, " "), /Remove|queued|Queued/, "icon only: no visible text");
  console.log("PASS Remove racing pickup: the removal or the pickup wins, never both, never neither");
})();

await (async () => { // An explicit /steer is a keyed entry like any other (#648): the flag travels, the same gate settles it.
  const sent: Pending[] = [];
  const q = new PendingQueue();
  q.send = async item => { sent.push(item); return { steered: true, requestKey: item.key, pickup: "keyed" }; };
  const k = q.add("look at the logs", [], undefined, true); await settle();
  assert.deepEqual([sent[0].steer, q.items[0].state], [true, "waiting"], "a keyed steered ack waits for its own key");
  q.seen([userEvent(k, "look at the logs")], "main");
  assert.deepEqual(q.items, [], "stamped once: the entry becomes the real message");
  // The turn stopped before taking it: dropped with Resend, which keeps it a steer under a NEW key.
  const k2 = q.add("too late", [], undefined, true); await settle();
  q.seen([dropEvent(k2, "stopped")], "main");
  assert.deepEqual([q.items[0].state, q.items[0].error], ["dropped", "Not delivered: it was stopped before it ran."]);
  const k3 = q.resend(k2)!; await settle();
  assert.ok(k3 && k3 !== k2);
  assert.deepEqual([sent.at(-1)!.key, sent.at(-1)!.steer], [k3, true]);
  q.seen([dropEvent(k2, "stopped"), userEvent(k3, "too late")], "main");
  assert.deepEqual(q.items, [], "the retired key's late drop changes nothing");
  // An older host acks a steer without pickup: removed on ack, nothing guessed.
  const old = new PendingQueue();
  old.send = async () => ({ steered: true });
  old.add("older host", [], undefined, true); await settle();
  assert.deepEqual(old.items, []);
  // A plain send never carries the flag.
  const plain = new PendingQueue(); const out: Pending[] = [];
  plain.send = async item => { out.push(item); return { queued: true }; };
  plain.add("plain"); await settle();
  assert.equal(out[0].steer, undefined);
  // The host can't take back a steer it holds for the running turn, so a waiting steer has no Remove.
  const html = renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} cancel={() => {}} items={[
    { key: "st", text: "steer", images: [], state: "waiting", steer: true }, { key: "w", text: "waiting", images: [], state: "waiting" },
  ]}/>);
  assert.equal((html.match(/aria-label="Remove message"/g) ?? []).length, 1, "only the queued send offers Remove");
  console.log("PASS explicit /steer: keyed like a send, stamped once, a stopped steer offers Resend under a new key, no Remove while held");
})();

await (async () => { // #1261 rev 16: an entry the host acked "steered" already joined the running turn. No Remove; it settles once by key.
  const deletes: string[] = [];
  const q = new PendingQueue();
  q.unsend = async key => { deletes.push(key); return {}; };
  // Owner text to a busy agent steers in; an image send waits as a queued job (#986).
  q.send = async item => item.images.length ? { queued: true, position: 1, requestKey: item.key, pickup: "keyed" }
    : { steered: true, requestKey: item.key, pickup: "keyed" };
  const ks = q.add("also check the logs"), ki = q.add("with a picture", [{ mediaType: "image/png", data: "AAAA" }]); await settle();
  assert.deepEqual(q.items.map(i => [i.key, i.state, i.steered]), [[ks, "waiting", true], [ki, "waiting", undefined]],
    "the steered ack is marked; the queued image job is not");
  const render = () => renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} cancel={() => {}} items={q.items}/>);
  const rows = render().split("<li ").filter(r => r.includes("entry pending"));
  assert.equal(rows.length, 2);
  assert.doesNotMatch(rows[0], /Remove|Retry|Resend|<button/, "the steered entry offers no actions");
  assert.match(rows[0], /Sending to the running turn/, "it says where it went, quietly");
  assert.match(rows[0], /aria-busy="true"/);
  assert.doesNotMatch(rows[0], /Waiting for Loxomi/, "one state, not two");
  assert.match(rows[1], /aria-label="Remove message"/, "the queued image job keeps Remove");
  assert.doesNotMatch(rows[1], /Sending to the running turn/);
  // Even if asked, the queue sends no DELETE for it: the host holds no copy (it would answer 404).
  await q.cancel(ks);
  assert.deepEqual([deletes, q.items[0].state, q.items[0].removing], [[], "waiting", undefined]);
  // Its own message.user settles it, once: a replay, a reconnect or a later listing never brings it back.
  q.seen([userEvent(ks, "also check the logs")], "main");
  q.seen([userEvent(ks, "also check the logs")], "main");
  q.restore([{ requestKey: ks, text: "also check the logs" }]);
  assert.deepEqual(q.items.map(i => i.key), [ki], "settled exactly once by key");
  await q.cancel(ki);
  assert.deepEqual([deletes, q.items], [[ki], []], "Remove on the queued image job still deletes it");
  // If that turn ends before taking it, the host drops it to its author: the normal rules apply again.
  const k2 = q.add("too late"); await settle();
  assert.equal(q.items[0].steered, true);
  q.seen([dropEvent(k2, "stopped")], "main");
  const dropped = render();
  assert.match(dropped, /Not delivered: it was stopped before it ran\./);
  assert.match(dropped, /Resend/); assert.match(dropped, /Remove/);
  assert.doesNotMatch(dropped, /Sending to the running turn/);
  // A lost ack retried under the same key gets the replayed steered ack: marked again, still no Remove.
  let lose = true;
  const r = keyedQueue();
  r.send = async item => { if (lose) { lose = false; throw Object.assign(new Error("Connection failed (502)"), { status: 502 }); }
    return { steered: true, requestKey: item.key, pickup: "keyed" }; };
  const k3 = r.add("retry me"); await settle();
  assert.equal(r.items[0].state, "failed");
  r.retry(k3); await settle();
  assert.deepEqual([r.items[0].state, r.items[0].steered], ["waiting", true]);
  // An older host's steered ack without keyed pickup: the entry leaves on the ack, as before.
  const old = new PendingQueue();
  old.send = async () => ({ steered: true });
  old.add("older host"); await settle();
  assert.deepEqual(old.items, []);
  console.log("PASS steered ack: no Remove or DELETE, a quiet \"Sending to the running turn\", settles once by key; a drop or lost ack follows the normal rules; queued images keep Remove");
})();

await (async () => { // rev 19: where pickup isn't keyed the entry leaves on its ack, so the host's own queued state shows.
  const k = "pk_note";
  const notes: [string, Ack, string | undefined][] = [
    ["older host, queued behind a turn", { queued: true, position: 2 }, "Queued · position 2"],
    ["older host, queued, no position", { queued: true }, "Queued · position pending"],
    ["older host, steered into the running turn", { steered: true }, "Sent to the running turn"],
    ["older host, started at once", { accepted: true }, undefined],
    ["echoed key without keyed pickup (5ffde12 agent chat)", { queued: true, position: 1, requestKey: k }, "Queued · position 1"],
    ["keyed pickup, queued: the entry stays and says it", { queued: true, position: 1, requestKey: k, pickup: "keyed" }, undefined],
    ["keyed pickup, steered: the entry stays and says it", { steered: true, requestKey: k, pickup: "keyed" }, undefined],
    ["keyed pickup for another key", { queued: true, position: 1, requestKey: "pk_other", pickup: "keyed" }, "Queued · position 1"],
  ];
  for (const [name, ack, note] of notes) assert.equal(hostNote(ack, k), note, name);
  // pickup: learned only from the host's declaration, and it wakes the subscribers (the conversation's count).
  const q = new PendingQueue(); let wakes = 0;
  q.subscribe(() => wakes++);
  const acks: Ack[] = [{ queued: true, position: 1 }, { steered: true }, { accepted: true, requestKey: "" }];
  q.send = async item => { const a = acks.shift(); return a ? { ...a, ...(a.requestKey === "" ? { requestKey: item.key } : {}) } : { queued: true, requestKey: item.key, pickup: "keyed" }; };
  q.add("a"); q.add("b"); q.add("c"); await settle();
  assert.deepEqual([q.pickup, q.items], [false, []], "older-host acks: each entry left on its ack, no keyed pickup");
  q.restore([]);
  assert.equal(q.pickup, false, "an empty listing says nothing about pickup");
  const before = wakes;
  q.add("d"); await settle();
  assert.deepEqual([q.pickup, q.items.map(i => i.state)], [true, ["waiting"]]);
  assert.ok(wakes > before, "subscribers hear it");
  const r = new PendingQueue();
  r.restore([{ requestKey: "pk_listed", text: "held" }]);
  assert.equal(r.pickup, true, "a listing that restores keyed entries means they settle by key");
  console.log("PASS older host: a queued or steered ack that the entry leaves on says what the host did; pickup comes only from the host's declaration");
})();

// #1261 rev 13/14 (#682 r147/r148): definite vs uncertain failures, Retry, placeholders, Remove.
const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);
const render = (items: Pending[]) => renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} items={items}/>);

{ // Each kind of failure lands in exactly one state, so definite and uncertain can't be mixed up.
  const kinds: [string, unknown, "failed" | "dropped", string][] = [
    ["bridge refusal before any host call (400)", err("Explicit steering accepts text only.", { status: 400 }), "dropped", "Explicit steering accepts text only."],
    ["bridge validation (400 invalid)", err("Write a message.", { status: 400, code: "invalid" }), "dropped", "Write a message."],
    ["host 403", err("Viewers can't send.", { status: 403 }), "dropped", "Viewers can't send."],
    ["host 404", err("No such session.", { status: 404, code: "not_found" }), "dropped", "No such session."],
    ["host 413", err("Too large.", { status: 413 }), "dropped", "Too large."],
    ["409 request_dropped", err("This input was not delivered.", { status: 409, code: "request_dropped" }), "dropped", "Not delivered: this message won't run."],
    ["409 request_key_conflict", err("requestKey was already used", { status: 409, code: "request_key_conflict" }), "dropped", "Couldn't send this message. Resend it as a new message."],
    ["503 inbox_unknown", err("inbox state unknown: task t_9 (raw host text)", { status: 503, code: "inbox_unknown" }), "failed", uncertainText],
    ["500", err("lm rejected the request (500).", { status: 500 }), "failed", uncertainText],
    ["502", err("Connection failed (502)", { status: 502 }), "failed", uncertainText],
    ["504 timeout", err("Gateway timeout", { status: 504 }), "failed", uncertainText],
    ["408 timeout", err("Request timeout", { status: 408 }), "failed", uncertainText],
    ["lost ack (network error, no status)", new TypeError("Failed to fetch"), "failed", uncertainText],
    ["aborted request (no status)", Object.assign(new Error("The operation was aborted."), { name: "AbortError" }), "failed", uncertainText],
  ];
  for (const [name, e, state, error] of kinds) assert.deepEqual(failureState(e, true), { state, error }, name);
  // rev 19: on a host that doesn't replay acks by key, the uncertain kinds can't offer a same-key Retry (it could
  // run the message twice): "couldn't confirm" with Resend. The definite kinds are the same on every host.
  for (const [name, e, state, error] of kinds)
    assert.deepEqual(failureState(e, false), state === "failed" ? { state: "dropped", error: unconfirmedText } : { state, error }, "older host: " + name);
  // Through the queue as well: the raw host text of an uncertain failure never reaches the entry or the row.
  const q = keyedQueue();
  q.send = async () => { throw kinds[7][1]; };
  q.add("is it there?"); await settle();
  assert.deepEqual([q.items[0].state, q.items[0].error], ["failed", uncertainText]);
  const html = render(q.items);
  assert.match(html, /Delivery uncertain\./); assert.match(html, /Retry/); assert.doesNotMatch(html, /Resend|raw host text|t_9/);
  const refused = new PendingQueue();
  refused.send = async () => { throw kinds[0][1]; };
  refused.add("with images"); await settle();
  const rhtml = render(refused.items);
  assert.match(rhtml, /Explicit steering accepts text only\./); assert.match(rhtml, /Resend/);
  assert.doesNotMatch(rhtml, /Delivery uncertain|Retry/, "a definite refusal is never presented as uncertain");
  // An older host: no ack ever echoed a key and the listing was never answered (a 404 tells nothing).
  const old = new PendingQueue();
  let tries = 0;
  old.send = async () => { tries++; throw kinds[9][1]; };
  const ok = old.add("did it arrive?"); await settle();
  assert.equal(old.replays, false);
  assert.deepEqual([old.items[0].state, old.items[0].error], ["dropped", unconfirmedText]);
  const ohtml = render(old.items);
  assert.match(ohtml, /Couldn(&#x27;|')t confirm it was sent\. Check the chat before you send it again\./);
  assert.match(ohtml, /Resend/); assert.match(ohtml, /Remove/);
  assert.doesNotMatch(ohtml, /Delivery uncertain|Retry|Connection failed/, "no same-key Retry where the host ignores keys");
  old.retry(ok); await settle();
  assert.equal(tries, 1, "Retry is inert: nothing is resent under the same key");
  // Once an ack echoes its key, the host has shown it replays acks: the next uncertain failure is "Delivery uncertain".
  let fail = false;
  old.send = async item => { if (fail) throw kinds[9][1]; return { accepted: true, requestKey: item.key }; };
  old.remove(ok); old.add("echoed"); await settle();
  assert.equal(old.replays, true);
  fail = true; old.add("now uncertain"); await settle();
  assert.deepEqual(old.items.map(i => [i.text, i.state]), [["now uncertain", "failed"]]);
  console.log("PASS failures: bridge refusals and 4xx are definite with their own copy; 5xx, inbox_unknown, timeouts and lost acks are \"Delivery uncertain\" where the host replays acks by key, and \"couldn't confirm\" with Resend where it doesn't");
}

await (async () => { // #1261 rev 23/25 A: a 429 (the host's image cap) took nothing, so it keeps the same-key Retry on every host.
  const busy = () => err("Wait for the queued images to be delivered first.", { status: 429 });
  for (const replays of [true, false, undefined])
    assert.deepEqual(failureState(busy(), replays), { state: "failed", error: busyText }, "429 with replays " + replays);
  const image = { mediaType: "image/png", data: PNG };
  // An older host (no key echo, no listing) and a keyed host.
  for (const [name, q, ack] of [["older host", new PendingQueue(), (_: Pending): Ack => ({ queued: true, position: 1 })],
    ["keyed host", keyedQueue(), (item: Pending): Ack => ({ queued: true, position: 1, requestKey: item.key, pickup: "keyed" })]] as const) {
    const bodies: { key: string; text: string; images: number }[] = [];
    q.send = async item => { bodies.push({ key: item.key, text: item.text, images: item.images.length }); if (bodies.length === 1) throw busy(); return ack(item); };
    const k = q.add("two images", [image, image]); await settle();
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[k, "failed", busyText]], name + ": the same entry, same key");
    const html = render(q.items);
    assert.match(html, /Too many images are waiting\. Retry in a moment\./, name);
    assert.match(html, /Retry/, name);
    assert.doesNotMatch(html, /Resend|Delivery uncertain|Wait for the queued images|confirm it was sent/, name + ": never uncertain, the host's text or a new key");
    q.resend(k); await settle();
    assert.equal(bodies.length, 1, name + ": no new-key Resend for a 429");
    q.retry(k); await settle();
    assert.deepEqual(bodies[1], bodies[0], name + ": Retry resends the same key, text and images");
    assert.deepEqual(q.items.map(i => i.state), name === "keyed host" ? ["waiting"] : [], name + ": then the host's answer applies");
  }
  console.log("PASS 429: same-key Retry with \"Too many images are waiting. Retry in a moment.\" on older and keyed hosts; never uncertain, never host text, never a new key");
})();

await (async () => { // #1261 rev 25 C: whether the host replays acks by key is unknown until this chat's listing settles.
  // The mount listing, held until the test answers it.
  const held = () => {
    let answer!: (l: Listed[]) => void, fail!: (e: unknown) => void;
    const p = new Promise<Listed[]>((a, f) => { answer = a; fail = f; });
    return { list: () => p, answer, fail };
  };
  const lost = () => new TypeError("Failed to fetch");
  const keyedAck = (item: Pending): Ack => ({ queued: true, position: 1, requestKey: item.key, pickup: "keyed" });
  { // A lost first ack while the listing is in flight: checking. Then the listing lists its key: the SAME entry waits.
    const q = new PendingQueue(), l = held(); const keys: string[] = [];
    q.send = async item => { keys.push(item.key); throw lost(); };
    q.load(l.list);
    const k = q.add("first message"); await settle();
    assert.deepEqual(keys, [k], "sending never waits for the listing");
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[k, "checking", undefined]]);
    const html = render(q.items);
    assert.match(html, /Checking whether it was sent…/); assert.match(html, /aria-busy="true"/); assert.match(html, /first message/);
    assert.doesNotMatch(html, /Retry|Resend|Remove|Delivery uncertain|confirm it was sent|role="alert"/, "no action while capability is pending");
    q.retry(k); q.resend(k); q.remove(k); await settle();
    assert.deepEqual([keys.length, q.items.map(i => [i.key, i.state])], [1, [[k, "checking"]]], "Retry, Resend and Remove are inert while checking");
    l.answer([{ requestKey: k, text: "first message", position: 1 }]); await settle();
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[k, "waiting", undefined]], "reconciled onto the existing entry, no second row");
    assert.deepEqual([q.replays, q.pickup], [true, true]);
    q.seen([userEvent(k, "first message")], "main"); q.seen([userEvent(k, "first message")], "main");
    assert.deepEqual([q.items, keys.length], [[], 1], "its own message.user settles it once; nothing sent again");
  }
  { // The listing answers without its key: "Delivery uncertain" with the same-key Retry.
    const q = new PendingQueue(), l = held(); const keys: string[] = []; let fail = true;
    q.send = async item => { keys.push(item.key); if (fail) throw lost(); return keyedAck(item); };
    q.load(l.list);
    const k = q.add("not listed"); await settle();
    l.answer([]); await settle();
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[k, "failed", uncertainText]]);
    assert.match(render(q.items), /Retry/); assert.doesNotMatch(render(q.items), /Resend|Checking/);
    fail = false; q.retry(k); await settle();
    assert.deepEqual([keys, q.items.map(i => i.state)], [[k, k], ["waiting"]], "the original key");
  }
  { // Delivered before the listing answers: its message.user settles the checking entry; the answer brings nothing back.
    const q = new PendingQueue(), l = held(); let posts = 0;
    q.send = async () => { posts++; throw lost(); };
    q.load(l.list);
    const k = q.add("delivered first"); await settle();
    q.seen([userEvent(k, "delivered first")], "main");
    assert.deepEqual(q.items, []);
    l.answer([{ requestKey: k, text: "delivered first" }]); await settle();
    assert.deepEqual([q.items, posts], [[], 1], "no resurrection, no second send");
  }
  { // No answer (an older host's 404): today's check-chat warning with Resend, no Retry, nothing sent again.
    const q = new PendingQueue(), l = held(); const keys: string[] = []; let echo = false;
    q.send = async item => { keys.push(item.key); if (!echo) throw lost(); return { accepted: true, requestKey: item.key }; };
    q.load(l.list);
    const a = q.add("older host one"); await settle();
    const b = q.add("older host two"); await settle();
    assert.deepEqual(q.items.map(i => i.state), ["checking", "checking"]);
    l.fail(Object.assign(new Error("Not found"), { status: 404 })); await settle();
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[a, "dropped", unconfirmedText], [b, "dropped", unconfirmedText]]);
    const html = render(q.items);
    assert.match(html, /Resend/); assert.doesNotMatch(html, /Retry|Checking|Delivery uncertain/);
    assert.deepEqual([q.replays, keys.length], [false, 2], "nothing inferred, no automatic retry");
    // Support confirmed later by a key-echoing ack: the warning becomes "Delivery uncertain" with Retry on
    // its ORIGINAL key. An entry the user already resent stays its own entry under its new key.
    echo = true;
    const b2 = q.resend(b)!; await settle();
    assert.equal(q.replays, true);
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[a, "failed", uncertainText]], "the resent one left on its ack");
    assert.deepEqual(keys, [a, b, b2]);
    q.retry(a); await settle();
    assert.deepEqual([keys.at(-1), q.items.length], [a, 0], "Retry on the original key");
  }
  { // No answer within the wait: the same as a 404. A late answer still confirms support and upgrades a listed key.
    // The wait's own timer is captured and fired here: a real 30 ms timer raced settle()'s twenty ticks on a busy machine.
    const q = new PendingQueue(), l = held();
    q.send = async () => { throw lost(); };
    const armed: { fire: () => void; ms?: number }[] = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((fire: () => void, ms?: number) => { armed.push({ fire, ms }); return real(() => {}, 0); }) as typeof setTimeout;
    try { q.load(l.list, "main", 30); } finally { globalThis.setTimeout = real; }
    assert.deepEqual(armed.map(t => t.ms), [30], "load arms one timer for its wait");
    const a = q.add("slow listing"), b = q.add("slow listing two"); await settle();
    assert.deepEqual(q.items.map(i => i.state), ["checking", "checking"]);
    armed[0].fire();   // the wait runs out with no answer
    assert.deepEqual(q.items.map(i => [i.state, i.error]), [["dropped", unconfirmedText], ["dropped", unconfirmedText]]);
    l.answer([{ requestKey: b, text: "slow listing two" }]); await settle();
    assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[a, "failed", uncertainText], [b, "waiting", undefined]]);
  }
  { // Without a listing (an unscoped chat) nothing is pending: the cautious answer at once, as before.
    const q = new PendingQueue();
    q.send = async () => { throw lost(); };
    q.add("no listing"); await settle();
    assert.deepEqual([q.items[0].state, q.items[0].error, checkingText], ["dropped", unconfirmedText, "Checking whether it was sent…"]);
  }
  console.log("PASS replay support unknown → checking (no Retry/Resend/Remove, aria-busy); a listed key → the same entry waits; answered → Delivery uncertain + same-key Retry; no answer, 404 or timeout → check-chat warning + Resend; a later echo or answer upgrades on the original key");
})();

await (async () => { // Retry resends the ORIGINAL payload under the original key; its three outcomes.
  const bodies: { key: string; text: string; images: string[]; steer: boolean }[] = [];
  const outcomes: (Ack | Error | "keyed")[] = [];
  const q = keyedQueue();
  q.send = async item => {
    bodies.push({ key: item.key, text: item.text, images: item.images.map(i => i.data), steer: !!item.steer });
    const next = outcomes.shift()!;
    if (next instanceof Error) throw next;
    return next === "keyed" ? { queued: true, position: 1, requestKey: item.key, pickup: "keyed" } : next;
  };
  const unknown = () => err("raw", { status: 503, code: "inbox_unknown" });
  // (a) inbox_unknown, then accepted/queued: waiting, settled by key.
  outcomes.push(unknown(), "keyed");
  const a = q.add("with an image", [{ mediaType: "image/png", data: PNG }]);
  await settle();
  assert.equal(q.items[0].state, "failed");
  q.retry(a); await settle();
  assert.deepEqual(bodies[1], bodies[0], "same key, same text, same images, same steer flag");
  assert.deepEqual([bodies[1].key, bodies[1].images.length], [a, 1]);
  assert.equal(q.items[0].state, "waiting");
  q.seen([userEvent(a, "with an image")], "main");
  assert.deepEqual(q.items, [], "settled by its key");
  // (b) inbox_unknown, then 409 request_dropped: dropped, won't run, only Resend with a new key.
  outcomes.push(unknown(), err("This input was not delivered.", { status: 409, code: "request_dropped" }));
  const b = q.add("dropped later", [], undefined, true); await settle();
  q.retry(b); await settle();
  assert.deepEqual([bodies[3].key, bodies[3].steer], [b, true], "a steer retries as a steer");
  assert.deepEqual([q.items[0].state, q.items[0].error], ["dropped", "Not delivered: this message won't run."]);
  const sent = bodies.length;
  q.retry(b); await settle();
  assert.equal(bodies.length, sent, "request_dropped is final for that key: Retry does nothing");
  outcomes.push({ queued: true, position: 1 });
  const fresh = q.resend(b)!; await settle();
  assert.notEqual(fresh, b); assert.deepEqual([bodies.at(-1)!.key, bodies.at(-1)!.text], [fresh, "dropped later"]);
  // (c) inbox_unknown twice: still "Delivery uncertain" with Retry, same key, no second entry.
  outcomes.push(unknown(), unknown());
  const c = q.add("still unknown"); await settle();
  q.retry(c); await settle();
  assert.deepEqual(q.items.map(i => [i.key, i.state, i.error]), [[c, "failed", uncertainText]]);
  assert.deepEqual(bodies.slice(-2).map(x => x.key), [c, c]);
  console.log("PASS Retry: the original payload under the original key; accepted → waiting, request_dropped → dropped with Resend (new key), inbox_unknown → still uncertain");
})();

await (async () => { // Images restored as placeholders: never retried as text only, and the row says why.
  const q = new PendingQueue(); let posts = 0;
  q.send = async () => { posts++; return {}; };
  q.restore([{ requestKey: "pk_restored_1", text: "had two images", images: [{ mediaType: "image/png" }, { mediaType: "image/png" }] }]);
  q.items[0].state = "failed";   // uncertain, with no bytes to resend
  q.retry("pk_restored_1"); await settle();
  assert.deepEqual([posts, q.items[0].state], [0, "failed"], "no text-only resend");
  const html = render(q.items);
  assert.doesNotMatch(html, />\s*(<svg[^]*?<\/svg>)?\s*Retry/, "no Retry button");
  assert.match(html, /Its images weren(&#x27;|')t kept after the reload, so it can(&#x27;|')t be retried\./);
  assert.match(html, /Remove/);
  q.remove("pk_restored_1");
  assert.deepEqual(q.items, [], "Remove still works");
  console.log("PASS uncertain entry with placeholder images: no Retry, one line saying why, Remove available");
})();

await (async () => { // Remove on an uncertain entry: best-effort DELETE; a late delivery never resurrects a row.
  const q = keyedQueue(); const deleted: string[] = [];
  q.send = async () => { throw err("raw", { status: 503, code: "inbox_unknown" }); };
  q.unsend = async key => { deleted.push(key); throw err("gone", { status: 404, code: "not_queued" }); };
  const k = q.add("maybe delivered"); await settle();
  q.remove(k); await settle();
  assert.deepEqual([q.items, deleted], [[], [k]], "the row goes, the host's copy is deleted best effort");
  q.restore([{ requestKey: k, text: "maybe delivered" }]);   // a listing that still has it, before any delivery
  assert.deepEqual(q.items, [], "a listing never brings the removed row back");
  q.seen([dropEvent(k, "failed")], "main");
  q.seen([userEvent(k, "maybe delivered")], "main");   // the host delivered it anyway: the timeline shows it
  assert.deepEqual(q.items, [], "the retired key never brings a pending row back");
  console.log("PASS Remove on an uncertain entry: best-effort DELETE; a late message.user, listing or drop never resurrects it");
})();

await (async () => { // rev 11 (3): Remove of an input held by the running turn → 409 delivering.
  const q = new PendingQueue();
  q.send = async item => ({ queued: true, position: 1, requestKey: item.key, pickup: "keyed" });
  let calls = 0;
  q.unsend = async () => { calls++; throw err("It's being delivered to the running turn now.", { status: 409, code: "delivering" }); };
  const k = q.add("held"); await settle();
  await q.cancel(k);
  assert.equal(calls, 1);
  assert.deepEqual(q.items.map(i => [i.key, i.state, i.error, i.removing ?? false]), [[k, "waiting", undefined, false]],
    "stays: not an error, not gone, removable again");
  const html = renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} cancel={() => {}} items={q.items}/>);
  assert.doesNotMatch(html, /role="alert"/); assert.match(html, /aria-label="Remove message"/);
  q.seen([userEvent(k, "held")], "main");
  q.seen([userEvent(k, "held")], "main");   // a replay of the same event
  assert.deepEqual(q.items, [], "it becomes the real message exactly once");
  console.log("PASS 409 delivering: the entry stays waiting with no error and becomes the real message once");
})();

await (async () => { // Task 1494: messages that wait for an account. The host says why, and the page asks as long as one waits.
  Object.assign(pace, { soon: 5, again: 10 });
  const q = new PendingQueue(), off = q.subscribe(() => {}), text = "Your Codex plan is used up until 2:05 PM. Your message waits and is answered then.";
  const since = new Date().toISOString(), waits = { text, since, connect: "another" as const };
  let listed: Listed[] = [], asked = 0;
  const gone: string[] = [], sent: string[] = [], pause = (ms = 60) => new Promise(r => setTimeout(r, ms));
  q.send = async item => ({ queued: true, position: 1, requestKey: item.key, pickup: "keyed" });
  q.unsend = async key => { gone.push(key); listed = listed.filter(l => l.requestKey !== key); };
  q.now = async key => { sent.push(key); if (sent.length === 1) throw err("no", { status: 500 }); listed = listed.filter(l => l.requestKey !== key); };
  await q.load(async () => { asked++; return listed; });
  await pause();
  assert.equal(asked, 1, "nothing waits, so nothing is asked");
  const a = q.add("first"), b = q.add("second"); await settle();
  // The first one began its turn, which no account could run. It stands in the chat. The second never started.
  listed = [{ requestKey: a, text: "first", waits: { ...waits, received: true } }, { requestKey: b, text: "second", waits }];
  q.seen([userEvent(a, "first"), { ...userEvent(a, ""), kind: "turn.completed", payload: { stopReason: "error", code: "no_account", noAccount: { waits: true } } } as Entry], "main");
  await pause();
  assert.deepEqual(q.items.map(i => [i.key, !!i.received, i.waits?.text]).sort(), [[a, true, text], [b, false, text]].sort());
  const html = () => renderToStaticMarkup(<PendingList target="Loxomi" retry={() => {}} resend={() => {}} remove={() => {}} cancel={() => {}} sendNow={() => {}} connect={() => {}} items={q.items}/>);
  assert.equal(html().split("is used up until").length, 2, "the reason once, though two wait");
  assert.equal(html().split(">Take back<").length, 3);
  assert.equal(html().split('aria-label="User message"').length, 2, "no second bubble for the one in the chat");
  assert.match(html(), /Waiting since /); assert.match(html(), />Open Settings › Accounts</); assert.doesNotMatch(html(), />Send now<|role="alert"/);
  // A reload that reads the chat after the listing keeps it, and never as a bubble.
  const r = new PendingQueue(); r.restore(listed); assert.deepEqual(r.items.map(i => i.key), [b]);
  await r.load(async () => listed); r.seen([userEvent(a, "first")], "main");
  assert.deepEqual(r.items.map(i => [i.key, !!i.received]).sort(), [[a, true], [b, false]].sort());
  // Too old to go by itself: only its sender sends it.
  listed = listed.map(l => ({ ...l, waits: { ...l.waits!, text: "There is room again. This message has waited since 2:05 PM, so LM didn't send it by itself.", connect: undefined, ready: true as const } }));
  await pause();
  assert.equal(html().split(">Send now<").length, 3); assert.doesNotMatch(html(), /Waiting since |Settings › Accounts/);
  await q.sendNow(b);
  assert.match(html(), /That didn&#x27;t work\. Try again\./, "a refusal is said and the button stays");
  assert.ok(!q.items.find(i => i.key === b)!.removing);
  await q.sendNow(b);
  assert.deepEqual(sent, [b, b]);
  await pause();
  assert.equal(q.items.find(i => i.key === b)?.waits, undefined, "it goes");
  q.seen([userEvent(b, "second")], "main");
  await q.cancel(a);
  assert.deepEqual([gone, q.items], [[a], []]);
  const before = asked; await pause();
  assert.ok(asked - before <= 1, "nothing waits any more, so nothing is asked");
  off();
  console.log("PASS messages that wait for an account: why, once; take back; send now; and the page asks only while one waits");
})();
