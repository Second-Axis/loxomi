// The running turn's line over time (#1851; frontend-lead #1903 r5): useActivityLine and useAnnounced on the
// DOM-free hook runtime with a fake clock. The directory's running flag polls, so the line trusts a
// completion event over it; a brief call stays on the line for MIN_CALL_MS; announcements are polite and
// never debounced. Synthetic events only.
import assert from "node:assert/strict";
import { installReact, mount } from "./hook-runtime";
import type { Entry } from "../lib/protocol";

installReact();
const { useActivityLine, useAnnounced, streamActivity, MIN_CALL_MS, SUPERSEDE_MS, THINKING } = await import("../lib/activity");

// A fake clock for every timer and Date.now. The hook runtime re-renders on microtasks, so flush() is enough.
let now = 1_765_000_000_000;
const timers = new Map<number, { at: number; fn: () => void }>();
let nextTimer = 1;
globalThis.setTimeout = ((fn: () => void, ms = 0) => { const id = nextTimer++; timers.set(id, { at:now + ms, fn }); return id; }) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout;
Date.now = () => now;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
async function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    timers.delete(due[0]);
    now = Math.max(now, due[1].at);
    due[1].fn();
    await flush();
  }
  now = end;
  await flush();
}

let passes = 0;
async function test(name: string, check: () => Promise<void>) { await check(); passes++; console.log("PASS", name); }

let seq = 0;
const ev = (kind: string, payload: unknown = null): Entry => ({ sessionId:"s", id:"e" + String(++seq).padStart(4, "0"),
  ts:new Date(now).toISOString(), kind, author:{ kind:"agent", id:"main" }, payload } as Entry);
const say = () => ({ ...ev("message.user", "go"), author:{ kind:"user", id:"aakash" } }) as Entry;
const call = (id: string, intent: string) => ev("tool.call", { tool:"read", callId:id, intent, input:{ secret:"x" } });
const result = (id: string) => ev("tool.result", { callId:id, output:"ok" });
const done = (stopReason = "end_turn") => ev("turn.completed", { stopReason });

type Props = { entries: Entry[]; running: boolean; live: boolean; decisions?: boolean };
const probe = ({ entries, running, live, decisions }: Props) =>
  useActivityLine(streamActivity(entries, "s", "main").turn, running, live, decisions);
function view(props: Props) {
  let state = props;
  const m = mount(probe, state);
  return {
    get line() { return m.out as string | null; },
    async set(next: Partial<Props>) { state = { ...state, ...next }; m.update(state); await flush(); },
    unmount: () => m.unmount(),
  };
}

await test("the reply arrives while the directory still says running: the line goes at once and stays gone", async () => {
  const turn = [say(), call("a", "Checking configuration")];
  const v = view({ entries:turn, running:true, live:true });
  assert.equal(v.line, "Read · Checking configuration");
  await v.set({ entries:[...turn, result("a"), ev("message.agent", "Done."), done()] });
  assert.equal(v.line, null, "the completion beats the polled running flag");
  await advance(4500);
  assert.equal(v.line, null, "through a whole poll interval of stale running");
  await v.set({ running:false });
  assert.equal(v.line, null);
  // A stop or failure ends it the same way.
  for (const stopReason of ["aborted", "error"]) {
    const w = view({ entries:turn, running:true, live:true });
    await w.set({ entries:[...turn, done(stopReason)] });
    assert.equal(w.line, null, stopReason);
    w.unmount();
  }
  v.unmount();
});

await test("the directory keeps saying running past SUPERSEDE_MS (a queue-wake turn this chat can't see): Thinking…", async () => {
  const finished = [say(), ev("message.agent", "Done."), done()];
  const v = view({ entries:finished, running:true, live:true });
  assert.equal(v.line, null, "first: the completion is last");
  await advance(SUPERSEDE_MS - 1);
  assert.equal(v.line, null);
  await advance(1);
  assert.equal(v.line, THINKING, "a later turn is running: work is visible");
  // The next visible turn reads its own events.
  await v.set({ entries:[...finished, say(), call("b", "Reading files")] });
  assert.equal(v.line, "Read · Reading files");
  await v.set({ running:false });
  assert.equal(v.line, null);
  v.unmount();
});

await test("idle → running while live: a new turn shows Thinking… at once, before any event", async () => {
  const finished = [say(), ev("message.agent", "Done."), done()];
  const v = view({ entries:finished, running:false, live:true });
  assert.equal(v.line, null);
  await v.set({ running:true });
  assert.equal(v.line, THINKING, "running switched on: the old completion is an earlier turn");
  await v.set({ entries:[...finished, say()] });
  assert.equal(v.line, THINKING);
  v.unmount();
});

await test("a reconnect isn't a start: a turn that completed while disconnected never shows a stale line", async () => {
  const turn = [say(), call("a", "Deploying staging")];
  const v = view({ entries:turn, running:true, live:true });
  assert.equal(v.line, "Read · Deploying staging");
  await v.set({ live:false, running:false }); // Conversation passes running && available
  assert.equal(v.line, null, "disconnected: nothing");
  await v.set({ entries:[...turn, done()], live:true, running:true }); // caught up; the directory hasn't yet
  assert.equal(v.line, null, "the completion it missed is last");
  await v.set({ running:false });
  assert.equal(v.line, null);
  v.unmount();
});

await test("a brief call stays for MIN_CALL_MS, a newer one waits its turn, then the line follows the turn again", async () => {
  const start = [say()];
  const v = view({ entries:start, running:true, live:true });
  assert.equal(v.line, THINKING);
  const a = [...start, call("a", "Reading a")];
  await v.set({ entries:a });
  assert.equal(v.line, "Read · Reading a");
  await advance(50);
  await v.set({ entries:[...a, result("a")] });
  assert.equal(v.line, "Read · Reading a", "finished after 50 ms, still shown");
  await advance(MIN_CALL_MS - 50);
  assert.equal(v.line, THINKING, "then back to Thinking…");
  // B arrives and finishes, C arrives 100 ms later: B gets its full time first ("whichever is later").
  const b = [...a, result("a"), call("b", "Reading b"), result("b")];
  await v.set({ entries:b });
  assert.equal(v.line, "Read · Reading b");
  await advance(100);
  await v.set({ entries:[...b, call("c", "Reading c")] });
  assert.equal(v.line, "Read · Reading b", "C waits until B has had MIN_CALL_MS");
  await advance(MIN_CALL_MS - 100);
  assert.equal(v.line, "Read · Reading c");
  await advance(MIN_CALL_MS);
  assert.equal(v.line, "Read · Reading c", "C is still running: it stays as the current call");
  v.unmount();
});

await test("a burst of parallel calls: at most three wait their turn, in order, then the latest still running", async () => {
  const start = [say()];
  const v = view({ entries:start, running:true, live:true });
  const burst = ["1", "2", "3", "4", "5", "6"].map(n => call(n, "Step " + n));
  await v.set({ entries:[...start, ...burst, result("6"), result("5")] });
  const seen = [v.line];
  for (let i = 0; i < 3; i++) { await advance(MIN_CALL_MS); seen.push(v.line); }
  assert.deepEqual(seen, ["Read · Step 4", "Read · Step 5", "Read · Step 6", "Read · Step 4"],
    "the oldest three are skipped; 4, 5, 6 each get their time; then 4, the latest still running (5 and 6 ended)");
  v.unmount();
});

await test("the turn ending clears the line at once, even mid-display; a decision hides it and nothing replays after", async () => {
  const a = [say(), call("a", "Reading a")];
  const v = view({ entries:a, running:true, live:true });
  await v.set({ entries:[...a, result("a"), call("b", "Deploying"), done()] });
  assert.equal(v.line, null, "completion beats the minimum display");
  const w = view({ entries:a, running:true, live:true });
  const asked = [...a, call("d", "Deploying"), ev("approval.requested", { approvalId:"apr_1", callId:"d" })];
  await w.set({ entries:asked });
  assert.equal(w.line, null, "waiting on an approval: nothing");
  await w.set({ entries:[...asked, ev("approval.resolved", { approvalId:"apr_1", resolution:"approved" })] });
  assert.equal(w.line, "Read · Deploying", "resolved: the call that's running, no replay of a hidden one");
  await w.set({ decisions:true });
  assert.equal(w.line, null, "Decisions showing below: nothing");
  v.unmount(); w.unmount();
});

await test("a reload mid-turn shows the current state without replaying the turn's earlier calls", async () => {
  const v = view({ entries:[say(), call("a", "Reading a"), result("a"), call("b", "Reading b")], running:true, live:true });
  assert.equal(v.line, "Read · Reading b");
  const w = view({ entries:[say(), call("a", "Reading a"), result("a")], running:true, live:true });
  assert.equal(w.line, THINKING);
  // Not live yet (the history is still loading): no line, whatever the cache says.
  const x = view({ entries:[say(), call("a", "Reading a")], running:true, live:false });
  assert.equal(x.line, null);
  v.unmount(); w.unmount(); x.unmount();
});

await test("announcements: polite and immediate, every call the line shows, the first Thinking…, no repeats of Thinking…", async () => {
  const said = mount(({ text }: { text: string }) => useAnnounced(text), { text:THINKING });
  assert.equal(said.out, "", "empty on mount, so the live region exists before its first text");
  await flush();
  assert.equal(said.out, THINKING, "then the first Thinking… (no timer)");
  for (const [text, want] of [["Read · Checking configuration", "Read · Checking configuration"], [THINKING, "Read · Checking configuration"],
    ["Bash · Running tests", "Bash · Running tests"], ["Get pr", "Get pr"]] as const) {
    said.update({ text });
    await flush();
    assert.equal(said.out, want, text);
  }
  assert.equal(timers.size, 0, "no debounce timer");
  said.unmount();
});

console.log(`${passes} passed`);
