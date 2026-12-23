// #2782 step 3, late data: the Sessions list's words come from the directory poll (page.tsx, usePoll every
// 4.5 s), and that poll never lets an older response replace a newer one. Checked with the real usePoll
// and Navigation in happy-dom (registered for this file only) against a fake /api/factory whose responses
// are released by hand: one request in flight at a time, and a response that arrives after a refresh is
// dropped. So no newest-wins or host `at` is needed for sessions. Synthetic rows only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Navigation } = await import("../app/navigation");
const { usePoll } = await import("../lib/client");
type Directory = import("../lib/protocol").Directory;
type Session = import("../lib/protocol").Session;

let failures = 0, passes = 0;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
}
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

// The fake /api/factory: each directory request waits until the test releases it with its rows. It
// ignores the abort signal on purpose, so a superseded request can still "arrive" late.
type Pending = { release(sessions: Session[]): void };
let requests: Pending[] = [];
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { op: string };
  assert.equal(body.op, "directory");
  return await new Promise<Response>(resolve => {
    requests.push({ release: sessions => resolve(Response.json({ sessions, workers: [] } satisfies Directory)) });
  });
}) as typeof fetch;

const ID = "chat_late_0001";
const row = (running: boolean, waiting?: Session["waiting"]): Session =>
  ({ sessionId: ID, role: "owner", members: 1, events: 3, running, streams: 0, ...(waiting ? { waiting } : {}) });

let refresh = () => {};
function Harness({ interval }: { interval: number }) {
  const poll = usePoll<Directory>({ op: "directory", project: "p_fixture" }, interval);
  refresh = poll.refresh;
  return <Navigation data={poll.data} disabled={false} offline={!!poll.error} open={() => {}} createAgent={() => {}}
    {...({ createSession: () => {} } as object)}/>;
}
async function mount(interval: number) {
  requests = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(<UIProvider><Harness interval={interval}/></UIProvider>); });
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); } };
}
// The Sessions row's status word, or null when the row isn't there yet.
function word(host: HTMLElement) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Session " + ID.slice(-8)));
  if (!button) return null;
  return button.querySelector("[data-slot=badge], small")?.textContent ?? null;
}

await test("a response that arrives after a refresh is dropped: the newer poll's word stays", async () => {
  const view = await mount(0);
  try {
    assert.equal(requests.length, 1);
    const older = requests[0]!;
    await act(async () => { refresh(); });
    await settle();
    assert.equal(requests.length, 2, "the refresh asked again");
    await act(async () => { requests[1]!.release([row(true)]); });
    await settle();
    assert.equal(word(view.host), "Working");
    // The superseded request, which saw the chat waiting, comes back last.
    await act(async () => { older.release([row(true, "approval")]); });
    await settle();
    assert.equal(word(view.host), "Working", "an older poll replaced a newer one");
  } finally { await view.unmount(); }
});

await test("polling keeps one request in flight: the next starts only after the last has answered", async () => {
  const view = await mount(20);
  try {
    await settle(120);
    assert.equal(requests.length, 1, "a second poll started while the first was pending");
    await act(async () => { requests[0]!.release([row(true, "answer")]); });
    await settle();
    assert.equal(word(view.host), "Needs your answer");
    await settle(80);
    assert.equal(requests.length, 2, "the next poll followed its interval");
    await act(async () => { requests[1]!.release([row(false)]); });
    await settle();
    assert.equal(word(view.host), "3 events");
  } finally { await view.unmount(); }
});

await GlobalRegistrator.unregister();
assert.equal(typeof (globalThis as { document?: unknown }).document, "undefined", "happy-dom globals removed");
passes++;
console.log("PASS happy-dom globals registered only for this file and removed at the end");
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
