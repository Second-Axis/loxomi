// #1573 (M3, for #772): the Monitors section in happy-dom, mounted inside app/ui's Dialog the way
// page.tsx's Configure dialog holds it. Remove's AlertDialog over the Dialog, Escape order and focus,
// the exact change payloads, busy rows and Retry. Out of scope: appearance. Registers happy-dom's
// globals for this file only. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Dialog, UIProvider } = await import("../app/ui");
const { MonitorsView } = await import("../app/monitors");
const { decodeMonitor } = await import("../lib/monitors");
type MonitorList = import("../lib/monitors").MonitorList;

let failures = 0, passes = 0;
// Each test's mount is removed even when an assertion fails, so the next test starts clean.
let mounted: { unmount(): Promise<void> } | null = null;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await mounted?.unmount(); }
}
// Radix moves focus and finishes transitions in effects, timers and animation frames.
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function press(target: Element, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })); });
  await settle();
}
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
const active = () => document.activeElement as HTMLElement | null;
const bySlot = (slot: string) => document.querySelector<HTMLElement>(`[data-slot="${slot}"]`);

const H = 3_600_000, NOW = 1_800_000_000_000;
const caps = { canPause: true, canResume: true, canRemove: true };
const monitor = (over: Record<string, unknown>) => decodeMonitor({
  id: "mon_1", worker: "orchestrator", reason: "every five hours check CI", schedule: { kind: "every", everyMs: 5 * H },
  scheduleText: "Every 5 hours", state: "active", nextWakeAt: NOW + 4 * H, lastWakeAt: NOW - 2 * H,
  lastOutcome: { at: NOW - 2 * H, status: "ok" }, createdBy: { kind: "agent", id: "orchestrator" },
  createdAt: NOW - 10 * H, updatedAt: NOW - 2 * H, revision: 3, caps, ...over,
})!;
const two: MonitorList = { status: "ok", monitors: [
  monitor({}),
  monitor({ id: "mon_2", state: "paused", nextWakeAt: null, reason: "weekly digest", revision: 5 }),
] };

type Props = { list?: MonitorList; error?: string; pending?: string | null };
const changes: unknown[] = [];
let retries = 0, closes = 0;
function Configure({ list, error = "", pending = null }: Props) {
  return <UIProvider>
    <Dialog title="Configure orchestrator" close={() => closes++}>
      <MonitorsView list={list} error={error} now={NOW} pending={pending} errors={{}} notice=""
        change={c => changes.push(c)} retry={() => retries++}/>
    </Dialog>
  </UIProvider>;
}
async function mount(props: Props) {
  changes.length = 0; retries = 0; closes = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Configure {...props}/>));
  await settle();
  let live = true;
  const view = {
    async update(next: Props) { await act(async () => root.render(<Configure {...next}/>)); await settle(); },
    async unmount() {
      if (!live) return;
      live = false; mounted = null;
      await act(async () => root.unmount()); host.remove(); await settle(80);
    },
  };
  mounted = view;
  return view;
}
const dialog = () => bySlot("dialog-content");
const rows = () => [...dialog()!.querySelectorAll<HTMLLIElement>("#monitors-heading ~ ul > li")];
const button = (scope: Element, label: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === label);

await test("Remove opens the AlertDialog over Configure; Escape closes only the AlertDialog, Configure stays open and focus returns to Remove", async () => {
  const view = await mount({ list: two });
  assert.ok(dialog(), "Configure is open");
  assert.ok(dialog()!.querySelector('section[aria-labelledby="monitors-heading"]'), "the section is inside the Dialog");
  const remove = button(rows()[0]!, "Remove")!;
  remove.focus();
  await click(remove);
  assert.ok(bySlot("alert-dialog-content"), "the AlertDialog is open");
  assert.match(bySlot("alert-dialog-content")!.textContent ?? "", /Remove this monitor\?.*The agent stops waking for: every five hours check CI/s);
  assert.equal(active(), bySlot("alert-dialog-cancel"), "Cancel has focus first");
  await press(active()!, "Escape");
  await settle(80);
  assert.equal(bySlot("alert-dialog-content"), null, "the AlertDialog closed");
  assert.ok(dialog(), "Configure is still open");
  assert.equal(closes, 0, "Configure's close() never ran");
  assert.equal(active(), remove, "focus is back on Remove");
  assert.deepEqual(changes, [], "nothing was removed");
  await view.unmount();
});

await test("confirming Remove calls change once with {op:\"monitor-remove\", id}", async () => {
  const view = await mount({ list: two });
  await click(button(rows()[1]!, "Remove")!);
  await click(bySlot("alert-dialog-action")!);
  assert.deepEqual(changes, [{ op: "monitor-remove", id: "mon_2" }]);
  assert.equal(bySlot("alert-dialog-content"), null);
  assert.ok(dialog(), "Configure stays open");
  assert.equal(closes, 0);
  await view.unmount();
});

await test("Pause and Resume send the right paused flag and revision; while one change is pending every row's controls are disabled", async () => {
  const view = await mount({ list: two });
  await click(button(rows()[0]!, "Pause")!);
  await click(button(rows()[1]!, "Resume")!);
  assert.deepEqual(changes, [
    { op: "monitor-pause", id: "mon_1", paused: true, revision: 3 },
    { op: "monitor-pause", id: "mon_2", paused: false, revision: 5 },
  ]);
  changes.length = 0;
  await view.update({ list: two, pending: "mon_1" });
  const controls = rows().flatMap(r => [...r.querySelectorAll<HTMLButtonElement>("button")]);
  assert.deepEqual(controls.map(b => b.textContent?.trim()), ["Saving…", "Remove", "Resume", "Remove"]);
  assert.ok(controls.every(b => b.disabled), "every row's controls are disabled");
  for (const b of controls) await click(b);
  assert.equal(bySlot("alert-dialog-content"), null, "a disabled Remove can't open the AlertDialog");
  assert.deepEqual(changes, [], "nothing is sent while busy");
  await view.update({ list: two, pending: null });
  assert.ok(rows().flatMap(r => [...r.querySelectorAll<HTMLButtonElement>("button")]).every(b => !b.disabled), "enabled again");
  await view.unmount();
});

await test("Retry calls retry once", async () => {
  const view = await mount({ error: "Host unavailable." });
  const alert = dialog()!.querySelector<HTMLElement>('[role="alert"]')!;
  assert.match(alert.textContent ?? "", /Couldn't load monitors\. Host unavailable\./);
  await click(button(alert, "Retry")!);
  assert.equal(retries, 1);
  assert.equal(closes, 0);
  await view.unmount();
});

await GlobalRegistrator.unregister();
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
console.log("PASS happy-dom globals registered only for this file and removed at the end");
