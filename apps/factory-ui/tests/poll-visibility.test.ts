// #1886 item 3: usePoll pauses while the tab is hidden and reads once at once when it becomes visible
// again; everything else about it is unchanged, and every screen polls through it. The real
// lib/client usePoll on tests/hook-runtime.ts (no DOM), the local transport with a stub fetch, and a
// stand-in document (an EventTarget with `hidden`), switched as a browser does: set hidden, then
// dispatch visibilitychange. Real timers on a short interval. Synthetic fixtures only.
import assert from "node:assert/strict";
import { installReact, mount, settle } from "./hook-runtime";

installReact();
const { usePoll } = await import("../lib/client");

const INTERVAL = 40;
let reads = 0;
let gate: Promise<void> | null = null;   // when set, each read waits for it (a slow response)
globalThis.fetch = (async () => {
  reads++;
  const n = reads;
  if (gate) await gate;
  return { ok: true, status: 200, json: async () => ({ n }) } as unknown as Response;
}) as typeof fetch;

class Page extends EventTarget {
  hidden = false;
  set(hidden: boolean) { this.hidden = hidden; this.dispatchEvent(new Event("visibilitychange")); }
}
let page: Page | undefined;
function withDocument(next: Page | undefined) {
  page = next;
  if (next) (globalThis as { document?: unknown }).document = next;
  else delete (globalThis as { document?: unknown }).document;
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
function poll(interval: number) {
  let last: { data?: { n: number }; refresh: () => void } | undefined;
  const view = mount(() => { last = usePoll<{ n: number }>({ op: "directory", project: "p1" }, interval); return null; }, {});
  return { view, data: () => last?.data, refresh: () => last!.refresh() };
}
async function test(name: string, check: () => Promise<void>) {
  reads = 0; gate = null;
  await check();
  console.log("PASS", name);
}

await test("visible tab (the default): one read at once, then one per interval, as before", async () => {
  withDocument(new Page());
  const p = poll(INTERVAL);
  await settle();
  assert.equal(reads, 1);
  await wait(INTERVAL * 5.5);
  assert.ok(reads >= 5 && reads <= 7, "about one read per interval, got " + reads);
  assert.ok(p.data()?.n, "the latest read is shown");
  p.view.unmount();
});

await test("no document at all (server render, tests): polls exactly as before", async () => {
  withDocument(undefined);
  const p = poll(INTERVAL);
  await wait(INTERVAL * 4.5);
  assert.ok(reads >= 4 && reads <= 6, "got " + reads);
  p.view.unmount();
});

await test("a one-shot read (interval 0) reads once and ignores visibility", async () => {
  withDocument(new Page());
  const p = poll(0);
  await settle();
  page!.set(true);
  page!.set(false);
  await wait(INTERVAL * 3);
  assert.equal(reads, 1);
  p.view.unmount();
});

await test("hidden: the waiting read is cancelled and nothing is read while hidden", async () => {
  withDocument(new Page());
  const p = poll(INTERVAL);
  await settle();
  assert.equal(reads, 1);
  page!.set(true);
  await wait(INTERVAL * 10);
  assert.equal(reads, 1, "no read while hidden");
  p.view.unmount();
});

await test("visible again: exactly one read at once, then the interval resumes", async () => {
  withDocument(new Page());
  const p = poll(INTERVAL);
  await settle();
  page!.set(true);
  await wait(INTERVAL * 4);
  assert.equal(reads, 1);
  page!.set(false);
  await settle();
  assert.equal(reads, 2, "one read as soon as the tab is visible, without waiting an interval");
  await wait(INTERVAL * 3.5);
  assert.ok(reads >= 4 && reads <= 6, "the interval resumed, got " + reads);
  p.view.unmount();
});

await test("a visibilitychange while already visible adds no read (no double polling)", async () => {
  withDocument(new Page());
  const p = poll(INTERVAL * 10);
  await settle();
  page!.set(false);
  page!.set(false);
  await settle();
  assert.equal(reads, 1);
  p.view.unmount();
});

await test("hidden during a slow read: that read still lands, then polling parks until visible", async () => {
  withDocument(new Page());
  let release!: () => void;
  gate = new Promise(r => { release = r; });
  const p = poll(INTERVAL);
  await settle();
  assert.equal(reads, 1);
  page!.set(true);   // while the first read is still waiting for its response
  release();
  gate = null;
  await settle(5);
  assert.equal(p.data()?.n, 1, "the read that was already under way is shown");
  await wait(INTERVAL * 5);
  assert.equal(reads, 1, "parked after it, not rescheduled");
  page!.set(false);
  await settle();
  assert.equal(reads, 2);
  p.view.unmount();
});

await test("refresh while hidden still reads (the person asked for it), then stays parked", async () => {
  withDocument(new Page());
  const p = poll(INTERVAL);
  await settle();
  page!.set(true);
  p.refresh();
  await settle();
  assert.equal(reads, 2);
  await wait(INTERVAL * 5);
  assert.equal(reads, 2);
  p.view.unmount();
});

await test("unmount removes the listener and the timer: nothing reads afterwards, hidden or visible", async () => {
  withDocument(new Page());
  const p = poll(INTERVAL);
  await settle();
  p.view.unmount();
  page!.set(true);
  page!.set(false);
  await wait(INTERVAL * 4);
  assert.equal(reads, 1);
});

withDocument(undefined);
