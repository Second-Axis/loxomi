// #1675: which failed turns may announce (role=alert). Failures already in the transcript when the chat
// first goes live are history; one that arrives after that is new. Runs useNewFailures across renders
// with the DOM-free hook runtime. Synthetic events only.
import assert from "node:assert/strict";
import { installReact, mount } from "./hook-runtime";
import type { Entry } from "../lib/protocol";

installReact();
const { useNewFailures } = await import("../lib/activity");

let passes = 0;
function test(name: string, check: () => void) { check(); passes++; console.log("PASS", name); }

const at = "2026-12-13T10:00:00.000Z";
const failure = (id: string): Entry => ({ sessionId:"s", id, ts:at, kind:"turn.completed", author:{ kind:"agent", id:"main" },
  payload:{ stopReason:"error", error:"Login unavailable." } });
const message = (id: string): Entry => ({ sessionId:"s", id, ts:at, kind:"message.user", author:{ kind:"user", id:"aakash" }, payload:"hi" });
type Props = { rows: Entry[]; live: boolean };
// Timeline asks only about failed turns, so the probe does too.
const probe = ({ rows, live }: Props) => {
  const announce = useNewFailures(rows, live);
  return rows.filter(r => r.kind === "turn.completed").map(r => announce(r.id));
};

test("a reload: failures present on the first live render never announce", () => {
  const view = mount(probe, { rows:[message("m1"), failure("f1"), failure("f2")], live:true });
  assert.deepEqual(view.out, [false, false]);
  view.update({ rows:[message("m1"), failure("f1"), failure("f2"), message("m2")], live:true });
  assert.deepEqual(view.out, [false, false], "later renders keep them as history");
  view.unmount();
});

test("history replayed before the chat is live stays quiet; the snapshot is taken when it goes live", () => {
  const view = mount(probe, { rows:[], live:false });
  view.update({ rows:[failure("f1")], live:false });
  assert.deepEqual(view.out, [false], "not live yet: nothing announces");
  view.update({ rows:[failure("f1"), failure("f2")], live:true });
  assert.deepEqual(view.out, [false, false], "the replay flushed in the same render as live is history too");
  view.unmount();
});

test("a failure that arrives after the chat is live announces, and only that one", () => {
  const view = mount(probe, { rows:[failure("f1")], live:true });
  view.update({ rows:[failure("f1"), message("m1"), failure("f2")], live:true });
  assert.deepEqual(view.out, [false, true]);
  // A reconnect: the chat drops out of live, and catch-up delivers what it missed. That is new to this view.
  view.update({ rows:[failure("f1"), message("m1"), failure("f2"), failure("f3")], live:false });
  assert.deepEqual(view.out, [false, true, true]);
  view.unmount();
});

test("a new mount (chat or stream switch, reopen) starts over: everything there is history", () => {
  const view = mount(probe, { rows:[failure("f1"), failure("f2"), failure("f3")], live:true });
  assert.deepEqual(view.out, [false, false, false]);
  view.unmount();
});

console.log(`${passes} passed`);
