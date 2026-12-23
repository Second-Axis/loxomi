// The Orchestrator's approvals without the empty banner (#1851, Aakash #1850): the real Approvals (its
// usePoll and decide path) mounted with React in happy-dom (registered for this file only), against a fake
// /api/factory. Nothing renders while loading, for an empty list or an older host; rows and controls when
// something waits; after the last decision only its confirmation, then nothing, with no wrapper left. A
// remount (agent switch) never flashes an empty card. A failed load is a compact Alert with Retry.
// Out of scope: appearance. Synthetic approvals only, no real decision.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Approvals, CONFIRM_MS } = await import("../app/approvals");

// Timers of a second or more (the 5 s poll, the confirmation) run on a fake clock; React's own stay real.
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
const slow = new Map<number, { at: number; fn: () => void }>();
let clock = 0, nextSlow = 1_000_000;
globalThis.setTimeout = ((fn: () => void, ms = 0, ...rest: unknown[]) => {
  if (ms < 1000) return realSetTimeout(fn, ms, ...rest);
  const id = nextSlow++; slow.set(id, { at:clock + ms, fn }); return id;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((id: number) => { if (!slow.delete(id)) realClearTimeout(id); }) as unknown as typeof clearTimeout;
const settle = (ms = 30) => act(async () => { await new Promise(resolve => realSetTimeout(resolve, ms)); });
async function advance(ms: number) {
  clock += ms;
  for (const [id, t] of [...slow].sort((a, b) => a[1].at - b[1].at)) {
    if (t.at > clock) continue;
    slow.delete(id);
    await act(async () => { t.fn(); });
  }
  await settle();
}

// The fake bridge: each approvals request waits for the test to answer it, so loading can be observed.
type Answer = { status?: number; json: unknown };
let pending: ((a: Answer) => void)[] = [];
const ops: string[] = [];
let decide: Answer = { json:{ resolved:"approved" } };
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { op: string };
  ops.push(body.op);
  const answer = body.op === "approvals" ? await new Promise<Answer>(r => pending.push(r)) : decide;
  return new Response(JSON.stringify(answer.json), { status:answer.status ?? 200, headers:{ "content-type":"application/json" } });
}) as typeof fetch;
async function answer(a: Answer) {
  for (let i = 0; i < 50 && !pending.length; i++) await settle(5);
  assert.ok(pending.length, "a request is waiting");
  const reply = pending.shift()!;
  await act(async () => { reply(a); });
  await settle();
}
const row = (id: string, worker = "queue-runtime") => ({ id, sessionId:"s_" + id, worker, tool:"bash", capability:"bash",
  confirmation:true, reason:"run the release check" });
const ok = (...rows: ReturnType<typeof row>[]): Answer => ({ json:{ status:"ok", factory:"software-factory", approvals:rows } });

let failures = 0, passes = 0;
let mounted: { unmount(): Promise<void> } | null = null;
async function test(name: string, check: () => Promise<void>) {
  pending = []; ops.length = 0; decide = { json:{ resolved:"approved" } };
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await mounted?.unmount(); }
}
async function mount() {
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider><Approvals project="alpha"/></UIProvider>));
  await settle();
  let open = true;
  const view = {
    host,
    async unmount() {
      if (!open) return;
      open = false; mounted = null;
      await act(async () => root.unmount()); host.remove(); await settle();
    },
  };
  mounted = view;
  return view;
}
// The panel's own markup: UIProvider adds nothing visible, so an empty panel leaves no element behind.
const panel = (host: Element) => host.querySelector("section.approvals, [data-slot=alert]");
const nothing = (host: Element, label: string) => {
  assert.equal(panel(host), null, label + ": no section or alert");
  assert.doesNotMatch(host.innerHTML, /data-slot="card"|Waiting on you|Nothing waiting|Loading approvals|pending"/, label);
  assert.equal(host.querySelectorAll("button,h2,[role=status]").length, 0, label + ": no control, heading or status");
};

await test("loading, an empty list and an older host render nothing, from the first render on", async () => {
  const view = await mount();
  assert.deepEqual(ops, ["approvals"]);
  nothing(view.host, "loading");
  await answer(ok());
  nothing(view.host, "empty list");
  await advance(5000); // the next poll
  await answer({ json:{ status:"unsupported", message:"This host version doesn't list approvals here yet." } });
  nothing(view.host, "older host");
});

await test("pending → rows and controls; the last decision → only its confirmation → nothing, with no wrapper left", async () => {
  const view = await mount();
  await answer(ok(row("apr_1")));
  const section = view.host.querySelector("section.approvals")!;
  assert.ok(section, "a section when something waits");
  assert.equal(section.querySelector("h2")?.textContent, "Waiting on you");
  assert.equal(section.querySelector('[data-slot="badge"]')?.getAttribute("aria-label"), "1 pending");
  const approve = section.querySelector<HTMLButtonElement>('button[aria-label="Approve bash for queue-runtime"]')!;
  assert.ok(approve && section.querySelector('button[aria-label="Deny bash for queue-runtime"]'), "Approve and Deny");
  const region = section.querySelector('[role="status"][aria-live="polite"]')!;
  await act(async () => { approve.click(); });
  await settle();
  assert.ok(ops.includes("approval-decide"), "the decision went through the bridge op");
  // The refresh after deciding: the host no longer lists it.
  await answer(ok());
  const after = view.host.querySelector("section.approvals")!;
  assert.ok(after, "the confirmation is still showing");
  assert.ok(after.querySelector('[role="status"][aria-live="polite"]') === region, "the same live region element");
  assert.equal(region.textContent, "Approved bash for queue-runtime once.");
  assert.equal(after.querySelector("h2, ul, button, [data-slot=badge]"), null, "no heading, list, control or count");
  assert.doesNotMatch(after.textContent ?? "", /Waiting on you|Nothing waiting/);
  await advance(CONFIRM_MS);
  nothing(view.host, "after the confirmation");
  // MantineProvider's own <style> tags are all that's left: no wrapper, placeholder or reserved space.
  assert.deepEqual([...view.host.children].map(c => c.tagName), [...view.host.children].map(() => "STYLE"), "no leftover wrapper");
  assert.equal(view.host.querySelectorAll(":not(style)").length, 0, "no element besides those styles");
});

await test("an agent switch (unmount, remount) never flashes an empty card; it appears only with rows", async () => {
  let view = await mount();
  await answer(ok(row("apr_1")));
  assert.ok(view.host.querySelector("section.approvals"));
  await view.unmount(); // another agent: page.tsx doesn't mount it
  view = await mount();
  nothing(view.host, "back on the Orchestrator, still loading");
  await answer(ok(row("apr_1"), row("apr_2", "kabir")));
  assert.equal(view.host.querySelectorAll("section.approvals li").length, 2);
  await view.unmount();
  view = await mount();
  await answer(ok());
  nothing(view.host, "remounted with nothing waiting");
});

await test("a failed load is a compact Alert with Retry, never the Waiting on you card; Retry recovers", async () => {
  const view = await mount();
  await answer({ status:502, json:{ error:"Host unavailable." } });
  const alert = view.host.querySelector('[data-slot="alert"]')!;
  assert.ok(alert, "an Alert");
  assert.equal(alert.getAttribute("role"), "alert");
  assert.match(alert.textContent ?? "", /Couldn't load approvals\. Host unavailable\./);
  assert.equal(view.host.querySelector("section, h2, [data-slot=card]"), null, "no card or heading");
  const retry = [...alert.querySelectorAll("button")].find(b => /Retry/.test(b.textContent ?? ""))!;
  await act(async () => { retry.click(); });
  await answer(ok(row("apr_1")));
  assert.equal(view.host.querySelector('[data-slot="alert"]'), null, "the error clears");
  assert.ok(view.host.querySelector('section.approvals button[aria-label="Approve bash for queue-runtime"]'));
});

await GlobalRegistrator.unregister();
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
console.log("PASS happy-dom globals registered only for this file and removed at the end");
