// Task 180 (owner): the sidebar footer. The "Local host connected" row, its dot and the refresh icon are gone;
// Settings keeps its place with a gear; the footer shows the host machine's CPU and RAM while the host answers,
// a small "Host disconnected" state instead of stale numbers when it doesn't, and nothing when the host or a relay
// doesn't offer the stats. Stats poll while the page is visible and stop while it's hidden.
// The REAL Page in happy-dom (registered for this file only) against a stub of /api/factory. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { useHostStats } = await import("../app/host-stats");

let failures = 0, passes = 0;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await view?.unmount(); }
}

type Body = Record<string, unknown>;
const GiB = 1024 ** 3;
const STATS = { status: "ok", cpu: { percent: 23.4, cores: 14 },
  memory: { used: Math.round(18.2 * GiB), total: 36 * GiB, percent: 50.6, method: "app-wired-compressed" } };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
// What the stub host answers; each test sets these.
let stats: () => Response = () => reply(200, STATS);
let directory: () => Response = () => reply(200, { workers: [], sessions: [] });
const calls: Body[] = [];
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const body: Body = JSON.parse(init?.body ?? "{}");
  calls.push(body);
  switch (body.op) {
    case "projects": return reply(200, [{ id: "p1", name: "Fixture" }]);
    case "session": return reply(200, { mode: "owner" });
    case "directory": return directory();
    case "host-stats": return stats();
    case "events": return { ok: true, status: 200, body: new NativeStream<Uint8Array>({ start(c) {
      c.enqueue(new TextEncoder().encode(JSON.stringify({ type: "live" }) + "\n"));
    } }) } as unknown as Response;
    default: return reply(404, { error: "Fixture: not answered." });
  }
}) as typeof fetch;

let hidden = false;
Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
const setHidden = (value: boolean) => act(async () => { hidden = value; document.dispatchEvent(new Event("visibilitychange")); });
const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 60 && !check(); i++) await settle(50);
  assert.ok(check(), "timed out waiting for " + what);
}
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const statsCalls = () => calls.filter(c => c.op === "host-stats").length;

let view: { host: HTMLElement; unmount(): Promise<void> } | undefined;
async function mount(node: React.ReactNode) {
  calls.length = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  let open = true;
  view = { host, async unmount() {
    if (!open) return;
    open = false; view = undefined;
    await act(async () => root.unmount()); host.remove(); await settle(10);
  } };
  return view;
}
const rail = () => view!.host.querySelector<HTMLElement>("aside.rail")!;
const footer = () => rail().querySelector<HTMLElement>("footer.hostFooter")!;

await test("the old status row and refresh icon are gone; Settings keeps its place with a gear", async () => {
  await mount(<Page/>);
  await until(() => !!view!.host.querySelector("aside.rail") && clean(footer()?.textContent).includes("CPU"), "the workspace");
  assert.ok(!clean(view!.host.textContent).includes("Local host connected"), "no Local host connected");
  assert.ok(!clean(view!.host.textContent).match(/\bConnecting\b|Reconnecting/), "no old status words");
  assert.equal(view!.host.querySelector('[aria-label="Refresh workspace"]'), null, "no refresh button");
  assert.equal(rail().querySelector("svg.lucide-refresh-cw, svg.lucide-rotate-cw"), null, "no refresh icon in the sidebar");
  assert.equal(rail().querySelector("i"), null, "no status dot");
  const settings = rail().querySelector<HTMLButtonElement>("button.settingsLink")!;
  assert.equal(clean(settings.textContent), "Settings");
  assert.ok(settings.querySelector("svg.lucide-settings"), "gear icon");
  assert.equal(settings.querySelector("svg.lucide-key-round"), null, "no key icon");
  // Same place: last control before the footer, which closes the sidebar.
  assert.equal(settings.nextElementSibling, footer());
  assert.equal(rail().lastElementChild, footer());
  // Same behavior: it opens Settings.
  await act(async () => settings.click());
  await until(() => clean(view!.host.querySelector("main h1")?.textContent) === "Settings", "Settings view");
  assert.equal(settings.getAttribute("aria-current"), "page");
});

await test("the footer shows the host's CPU and RAM, compact, with a bar for each", async () => {
  await mount(<Page/>);
  await until(() => clean(footer()?.textContent).includes("RAM"), "stats");
  assert.deepEqual([...footer().querySelectorAll(".hostMeter")].map(m => clean(m.textContent)), ["CPU 23%", "RAM 18.2/36 GB"]);
  const group = footer().querySelector('[role=group][aria-label="Host machine usage"]')!;
  assert.ok(group, "labelled group");
  const bars = [...footer().querySelectorAll<HTMLElement>(".hostBar > span")].map(b => b.style.width);
  assert.deepEqual(bars, ["23.4%", "50.6%"]);
  assert.match(footer().querySelector<HTMLElement>(".hostMeter[title]")!.title, /14 cores/);
  assert.equal(footer().querySelector('[role=status]'), null, "nothing extra while connected");
});

await test("when the host can't be reached the footer says so instead of keeping stale numbers", async () => {
  await mount(<Page/>);
  await until(() => clean(footer()?.textContent).includes("CPU"), "stats");
  stats = () => reply(503, { error: "Host unavailable. Check lm agents status." });
  await until(() => clean(footer().textContent) === "Host disconnected", "disconnected");
  assert.equal(footer().querySelector(".hostStats"), null, "no stale numbers");
  assert.ok(footer().querySelector("[role=status] svg.lucide-lm-wifi-alert.icon-bad"));
  stats = () => reply(200, STATS);
  await until(() => clean(footer().textContent).includes("CPU 23%"), "numbers again once the host answers");
});

await test("the workspace's own failed poll also shows the disconnected state", async () => {
  directory = () => reply(503, { error: "Host unavailable. Check lm agents status." });
  try {
    await mount(<Page/>);
    await until(() => clean(footer()?.textContent) === "Host disconnected", "disconnected");
  } finally { directory = () => reply(200, { workers: [], sessions: [] }); }
});

await test("a host, connector or relay without the op hides the numbers and stops asking", async () => {
  for (const answer of [() => reply(403, { error: "That action isn't available remotely." }),
    () => reply(400, { error: "Invalid request." }), () => reply(200, { status: "unsupported" })]) {
    stats = answer;
    await mount(<Page/>);
    await until(() => !!view!.host.querySelector("aside.rail"), "the workspace");
    await settle(150);
    assert.equal(clean(footer().textContent), "", "nothing shown");
    assert.equal(statsCalls(), 1, "asked once");
    await view!.unmount();
  }
  stats = () => reply(200, STATS);
});

await test("stats poll every few seconds while visible, park while hidden and read at once when visible", async () => {
  let last: ReturnType<typeof useHostStats> | undefined;
  function Probe() { last = useHostStats("p1", 40); return null; }
  await mount(<Probe/>);
  await settle(220);
  const visible = statsCalls();
  assert.ok(visible >= 4 && visible <= 7, "about one read per interval, got " + visible);
  assert.equal(last?.kind, "ok");
  await setHidden(true);
  await settle(20);
  const parked = statsCalls();
  await settle(240);
  assert.equal(statsCalls(), parked, "no reads while hidden");
  await setHidden(false);
  await settle(10);
  assert.equal(statsCalls(), parked + 1, "one read at once on return");
  await settle(100);
  assert.ok(statsCalls() >= parked + 2, "polling resumes");
});

await GlobalRegistrator.unregister();
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
