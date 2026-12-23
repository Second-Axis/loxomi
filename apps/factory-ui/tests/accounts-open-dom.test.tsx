// #1867 (for #1841, owner #682 r292: "when i go to that page that page should fetch the usage"; trigger per r10/r11):
// each genuinely visible Accounts entry sends exactly one explicit open, {op:"team", open:true} (?open=1 at the
// bridge); every other team read is passive (?passive=1). A tab becoming visible again reopens only after 5 minutes.
// The real Settings screen runs in happy-dom against a fake bridge that counts each team read's params. The 15 s poll
// and the 2 s checking re-read are held and fired by hand, the tab's visibility and the clock are set by hand; every
// other timer is real. Synthetic ids, labels and figures only; no host, provider or account is reached. Registers
// happy-dom's globals for this file only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
process.env.TZ = "UTC";

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Settings } = await import("../app/settings");
const { team, CHECK_POLL_MS, LIVE_UNAVAILABLE } = await import("../lib/settings");
const { REOPEN_MS } = await import("../app/accounts");

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}

// ---- Held timers: only the team poll (15 s) and the checking loop (2 s). ----
const POLL = 15000;
const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
const held = new Map<number, { fn: () => void; ms: number }>();
let seq = 0;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
  if (ms === POLL || ms === CHECK_POLL_MS) { const id = -(++seq); held.set(id, { fn, ms }); return id; }
  return realSet(fn, ms, ...rest);
}) as typeof setTimeout;
globalThis.clearTimeout = ((id?: unknown) => {
  if (typeof id === "number" && held.delete(id)) return;
  realClear(id as Parameters<typeof clearTimeout>[0]);
}) as typeof clearTimeout;
const settle = (ms = 40) => act(async () => { await new Promise(resolve => realSet(resolve, ms)); });
// Runs every held timer of that length once (each schedules its own next one), then lets the reads land.
async function fire(ms: number) {
  const due = [...held].filter(([, t]) => t.ms === ms);
  for (const [id] of due) held.delete(id);
  await act(async () => { for (const [, t] of due) t.fn(); });
  await settle();
}

// ---- The tab's visibility and the clock, set by hand. ----
let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
Object.defineProperty(document, "hidden", { configurable: true, get: () => visibility === "hidden" });
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const tabTo = (v: "visible" | "hidden") => act(async () => { visibility = v; document.dispatchEvent(new Event("visibilitychange")); });

// ---- A fake bridge: what the browser sends to /api/factory, and the decoded team view back. ----
type Raw = Record<string, unknown>;
type Read = { factory: string; kind: "open" | "passive" | "plain"; keys: string[]; body: string };
const MIN = 60_000, HOUR = 60 * MIN;
const ISO = (ms: number) => new Date(ms).toISOString();
const ALLOWED = ["factory", "op", "open", "passive", "project"];
let rows: Raw[] = [];
let viewer = { principal: "user:owner", role: "owner" };
let factories = [{ id: "alpha-factory", role: "owner" }, { id: "beta-factory", role: "owner" }];
let failOpens = false;
let onOpen: (factory: string) => void = () => {};
// An open's reply can be held until the test lets it go, to put a new account in front of an open in flight.
let gate: Promise<void> | null = null;
let release = () => {};
const holdOpens = () => { gate = new Promise<void>(resolve => { release = () => { gate = null; resolve(); }; }); };
const reads: Read[] = [];
const ops: Raw[] = [];
const opens = () => reads.filter(r => r.kind === "open");
const passives = () => reads.filter(r => r.kind === "passive");
const plains = () => reads.filter(r => r.kind === "plain");
function reset() {
  rows = []; viewer = { principal: "user:owner", role: "owner" };
  factories = [{ id: "alpha-factory", role: "owner" }, { id: "beta-factory", role: "owner" }];
  failOpens = false; onOpen = () => {}; gate = null; release = () => {}; reads.length = 0; ops.length = 0; held.clear(); visibility = "visible"; skew = 0;
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const body = String(init.body);
  const p = JSON.parse(body) as Raw;
  const reply = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (p.op === "factories") return reply({ status: "ok", factories });
  if (p.op === "team") {
    reads.push({ factory: String(p.factory), kind: p.open === true ? "open" : p.passive === true ? "passive" : "plain", keys: Object.keys(p).sort(), body });
    if (p.open === true) {
      if (gate) await gate;
      if (failOpens) return reply({ error: "Host unavailable." }, 503);
      onOpen(String(p.factory));
    }
    return reply(team({ factory: p.factory, viewer, settings: { capacity: "team", revision: 1 },
      members: [{ principal: "user:owner", role: "owner", status: "active" }, { principal: "user:mira", role: "user", status: "active" }],
      subscriptions: [], credentials: [], models: [], agents: [], accounts: rows, canAdd: {} }));
  }
  if (p.op === "account-refresh") { ops.push(p); return reply({}); }
  return reply({ error: "Unexpected request." }, 400);
}) as typeof fetch;

// Synthetic rows in #1878's shape: ISO times on the wire, live on every row.
const NOW = Date.now();
const codex = (id: string, label: string, extra: Raw = {}): Raw => ({ id, provider: "codex", label, holder: "user:owner",
  mine: viewer.principal === "user:owner", source: "codex-login", state: "connected", pool: { eligible: true }, canDisconnect: false,
  canRefresh: viewer.principal === "user:owner", live: true, usage: "reported",
  windows: [{ name: "primary", usedPercent: 30, windowMinutes: 300, resetsAt: NOW + 2 * HOUR }],
  checkedAt: ISO(NOW - 10 * MIN), lastCheck: { at: ISO(NOW - 10 * MIN), ok: true }, ...extra });
const device = (id: string, label: string, holder: string, extra: Raw = {}): Raw => ({ id, provider: "codex", label, holder,
  mine: holder === viewer.principal, source: "device-login", state: "connected", pool: { eligible: true },
  canDisconnect: holder === viewer.principal, canRefresh: holder === viewer.principal, live: true, usage: "not_reported",
  windows: null, checkedAt: null, ...extra });
const setupToken = (id: string, label: string): Raw => ({ id, provider: "claude", label, holder: "user:owner", mine: true,
  source: "setup-token", state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: false, live: false,
  usage: "reported", windows: [{ name: "observed", kind: "five_hour", usedPercent: 25, windowMinutes: 300, resetsAt: NOW + HOUR }],
  checkedAt: ISO(NOW - 3 * HOUR) });
const loginClaude = (extra: Raw = {}): Raw => ({ id: "login_claude", provider: "claude", label: "Claude Code sign-in on this host",
  holder: "user:owner", mine: true, source: "claude-code-login", hint: "Claude Code's own sign-in is not shared with agents.",
  state: "unavailable", reason: "not_used_by_agents", pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false,
  canRefresh: true, live: true, usage: "reported", checkedAt: ISO(NOW - 20_000), lastCheck: { at: ISO(NOW - 20_000), ok: true },
  windows: [{ name: "plan", kind: "five_hour", usedPercent: 40, windowMinutes: 300, resetsAt: NOW + 2 * HOUR },
    { name: "plan", kind: "seven_day", usedPercent: 9, windowMinutes: 10080, resetsAt: NOW + 3 * 24 * HOUR }], ...extra });

// ---- Screen helpers. ----
async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  await settle(80);
  return {
    host,
    async render(next: React.ReactNode) { await act(async () => root.render(<UIProvider>{next}</UIProvider>)); await settle(); },
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}
const screen = (initial?: "accounts" | "models" | "teammates" | "resources") =>
  <Settings project="synthetic-project" workspace="Synthetic" {...(initial ? { initial } : {})}/>;
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
async function press(target: Element, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })); });
  await settle();
}
const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll<HTMLElement>("button")].find(b => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
const tab = (scope: ParentNode, name: string) => {
  const t = [...scope.querySelectorAll<HTMLElement>('[role="tab"]')].find(b => b.textContent?.trim() === name);
  assert.ok(t, "tab " + name);
  return t;
};
const row = (scope: ParentNode, id: string) => scope.querySelector<HTMLElement>(`li[aria-labelledby="account-${id}"]`);
const note = (li: HTMLElement) => li.querySelector('span[aria-live="polite"]')?.textContent ?? "";
const meters = (li: HTMLElement) => [...li.querySelectorAll('[role="meter"]')].map(m => m.getAttribute("aria-valuenow"));
// The Factory Select, keyboard only: Enter opens it, arrows reach the option, Enter picks.
async function pickFactory(scope: ParentNode, option: string) {
  const label = [...scope.querySelectorAll("label")].find(l => l.textContent === "Factory")!;
  const trigger = document.getElementById(label.htmlFor)!;
  trigger.focus();
  await press(trigger, "Enter");
  const active = () => document.activeElement as HTMLElement;
  for (let n = 0; n < 5 && active().textContent !== option; n++) await press(active(), "ArrowDown");
  assert.equal(active().textContent, option);
  await press(active(), "Enter");
  await settle(80);
}
// Isolation: a team read carries the Factory and at most one flag, never an account id or anything else.
function isolated(ids: string[]) {
  for (const r of reads) {
    assert.ok(r.keys.every(k => ALLOWED.includes(k)), "team read fields: " + r.keys.join(","));
    for (const id of ids) assert.ok(!r.body.includes(id), "no account id on a team read: " + id);
    assert.ok(!(r.body.includes('"open"') && r.body.includes('"passive"')), "never both flags");
    if (r.kind === "open") assert.match(r.body, /"open":true/);
    if (r.kind === "passive") assert.match(r.body, /"passive":true/);
  }
}

await test("One visible Accounts entry: exactly one open:true; polls, checking re-reads, a change's re-read, re-renders and window focus are all passive", async () => {
  reset();
  rows = [codex("acc_x1", "codex-one")];
  const page = await mount(screen());
  assert.equal(reads[0]?.kind, "passive", "Settings' first read is its poll; Accounts mounts on its data");
  assert.equal(opens().length, 1, "one explicit open");
  assert.equal(plains().length, 0, "no unflagged read");
  assert.ok(passives().length >= 2, "the first poll and the re-read after the open are passive");
  const afterOpen = reads.findIndex(r => r.kind === "open");
  assert.equal(reads[afterOpen + 1]?.kind, "passive", "the open's reply is dropped; a passive re-read follows");
  for (let i = 0; i < 3; i++) {
    const n = passives().length;
    await fire(POLL);
    assert.equal(passives().length, n + 1, "15 s poll " + (i + 1) + " is passive");
  }
  // The host is checking: the 2 s loop follows it with passive reads.
  rows = [codex("acc_x1", "codex-one", { checking: true })];
  await fire(POLL);
  for (let i = 0; i < 2; i++) {
    const n = passives().length;
    await fire(CHECK_POLL_MS);
    assert.equal(passives().length, n + 1, "checking re-read " + (i + 1) + " is passive");
  }
  rows = [codex("acc_x1", "codex-one")];
  await fire(CHECK_POLL_MS);
  assert.equal([...held.values()].filter(t => t.ms === CHECK_POLL_MS).length, 0, "the loop stops when the check is done");
  // A change: manual Refresh is unchanged (account-refresh), and useMutate's re-read is passive.
  let n = passives().length;
  await click(button(page.host, "Check usage for codex-one")!);
  assert.deepEqual(ops.map(o => [o.op, o.id]), [["account-refresh", "acc_x1"]]);
  assert.equal(passives().length, n + 1, "the re-read after a change is passive");
  // Re-render and window focus read nothing.
  n = reads.length;
  await page.render(screen());
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settle();
  assert.equal(reads.length, n, "neither reads anything");
  assert.equal(opens().length, 1, "still the one open");
  isolated(["acc_x1"]);
  await page.unmount();
  const total = reads.length;
  await fire(POLL); await fire(CHECK_POLL_MS); await tabTo("hidden"); skew += REOPEN_MS; await tabTo("visible"); await settle();
  assert.equal(reads.length, total, "nothing after leaving, not even on a visibility return");
});

await test("Re-entry from another tab, a remount and a Factory switch each send one more open; two mounts at once open once each", async () => {
  reset();
  rows = [codex("acc_x1", "codex-one")];
  let page = await mount(screen());
  assert.equal(opens().length, 1);
  await click(tab(page.host, "Teammates"));
  assert.equal(opens().length, 1, "leaving Accounts sends nothing");
  await fire(POLL);
  assert.equal(opens().length, 1, "polls on another tab stay passive");
  await click(tab(page.host, "Accounts"));
  assert.equal(opens().length, 2, "coming back to Accounts is a new entry");
  await click(tab(page.host, "Models"));
  await click(tab(page.host, "Accounts"));
  assert.equal(opens().length, 3);
  await page.unmount();
  page = await mount(screen());
  assert.deepEqual(opens().map(o => o.factory), ["alpha-factory", "alpha-factory", "alpha-factory", "alpha-factory"], "a remount is a new entry");
  await pickFactory(page.host, "beta-factory");
  assert.deepEqual(opens().map(o => o.factory).slice(-1), ["beta-factory"], "a Factory switch is a new entry, for the new Factory");
  assert.equal(opens().length, 5);
  await fire(POLL);
  assert.equal(opens().length, 5);
  await page.unmount();
  const before = opens().length;
  const one = await mount(screen()), two = await mount(screen());
  assert.equal(opens().length, before + 2, "one open per mount; deduping two tabs is the host's job");
  await fire(POLL);
  assert.equal(opens().length, before + 2);
  await one.unmount(); await two.unmount();
});

await test("Settings opened on another tab sends no open until Accounts shows; API keys with no keys shows Accounts, so it opens", async () => {
  reset();
  rows = [codex("acc_x1", "codex-one")];
  let page = await mount(screen("teammates"));
  assert.equal(opens().length, 0, "Teammates: passive reads only");
  assert.ok(passives().length >= 1);
  await fire(POLL);
  assert.equal(opens().length, 0);
  await click(tab(page.host, "Accounts"));
  assert.equal(opens().length, 1, "the open goes when Accounts is shown");
  await page.unmount();
  reset();
  rows = [codex("acc_x1", "codex-one")];
  page = await mount(screen("resources"));
  assert.equal(opens().length, 1, "no keys: Accounts shows, and that's an entry");
  assert.ok(row(page.host, "acc_x1"));
  await fire(POLL);
  assert.equal(opens().length, 1);
  await page.unmount();
});

await test("Only a visible entry opens: mounted hidden waits for visible; visibility events during an open coalesce; a return reopens only after 5 minutes", async () => {
  // Mounted while the tab is hidden: nothing until it's visible, then exactly one.
  reset();
  rows = [codex("acc_x1", "codex-one")];
  visibility = "hidden";
  let page = await mount(screen());
  assert.ok(row(page.host, "acc_x1"), "Accounts is mounted");
  assert.equal(opens().length, 0, "hidden: no open");
  await fire(POLL);
  assert.equal(opens().length, 0, "a poll while hidden doesn't open either");
  await act(async () => { visibility = "visible"; for (let i = 0; i < 3; i++) document.dispatchEvent(new Event("visibilitychange")); });
  await settle();
  assert.equal(opens().length, 1, "visible: exactly one, however many events arrive together");
  await page.unmount();
  // Visibility events and a re-render while the open is in flight: still one.
  reset();
  rows = [codex("acc_x1", "codex-one")];
  onOpen = () => { for (let i = 0; i < 3; i++) document.dispatchEvent(new Event("visibilitychange")); };
  page = await mount(screen());
  await page.render(screen());
  assert.equal(opens().length, 1, "one in-flight guard per mount");
  // A return within 5 minutes: nothing. At 5 minutes: one. Right after that: nothing.
  onOpen = () => {};
  await tabTo("hidden");
  skew += REOPEN_MS - 60_000;
  await tabTo("visible");
  await settle();
  assert.equal(opens().length, 1, "back within 5 minutes: no open");
  await tabTo("hidden");
  skew += 60_000;
  await tabTo("visible");
  await settle();
  assert.equal(opens().length, 2, "back 5 minutes after the last open: one");
  await tabTo("hidden");
  await tabTo("visible");
  await settle();
  assert.equal(opens().length, 2, "and the floor counts from that open");
  await fire(POLL);
  assert.equal(opens().length, 2, "polls never open, however old the last open");
  isolated(["acc_x1"]);
  await page.unmount();
});

await test("A connected account that appears while Accounts shows gets exactly one open of its own, then passive reads; once per id; others' accounts, live:false and unavailable rows get none", async () => {
  reset();
  rows = [codex("acc_x1", "codex-one")];
  // The entry's open checks codex-one; later opens don't (the host's TTL).
  onOpen = () => { const at = ISO(Date.now()); rows = rows.map(r => r.id === "acc_x1" ? { ...r, checkedAt: at, lastCheck: { at, ok: true } } : r); onOpen = () => {}; };
  const page = await mount(screen());
  assert.deepEqual([opens().length, plains().length], [1, 0]);
  assert.equal(note(row(page.host, "acc_x1")!), "Checked just now", "checked on entry");
  // Connect, two minutes later: the next read shows the new account, so exactly one more open, then one passive re-read.
  skew += 2 * MIN;
  rows = [...rows, codex("acc_x2", "codex-two", { windows: null, checkedAt: null, lastCheck: undefined, usage: "not_reported" })];
  const before = reads.length;
  await fire(POLL);
  assert.deepEqual(reads.slice(before).map(r => r.kind), ["passive", "open", "passive"], "the poll that shows it, its one open, the re-read after");
  assert.match(note(row(page.host, "acc_x1")!), /^Checked \d+ min ago$/, "the entry's open time doesn't move: a row checked on entry still says Checked, not As of");
  await fire(POLL); await fire(POLL);
  assert.equal(opens().length, 2, "once per id");
  assert.ok(reads.slice(before + 2).every(r => r.kind === "passive"), "then passive");
  // Not checkable by this viewer (a teammate's), live:false, or unavailable: no open.
  rows = [...rows, device("sub_mira1", "mira-plus", "user:mira"), setupToken("acc_c9", "claude-new"),
    codex("acc_x3", "codex-off", { state: "unavailable", reason: "signed_out" })];
  await fire(POLL);
  assert.equal(opens().length, 2, "not checkable by this viewer: no open");
  // Gone and back is the same id: never again.
  rows = rows.filter(r => r.id !== "acc_x2");
  await fire(POLL);
  rows = [...rows, codex("acc_x2", "codex-two")];
  await fire(POLL);
  assert.equal(opens().length, 2, "gone and back is still the same id");
  // Two new at once: one open covers both.
  rows = [...rows, codex("acc_x4", "codex-four"), codex("acc_x5", "codex-five")];
  await fire(POLL);
  assert.equal(opens().length, 3, "two new at once: one open");
  // One in-flight guard: a new id that shows up while an open is out waits for it, then gets exactly one more.
  holdOpens();
  rows = [...rows, codex("acc_x6", "codex-six")];
  await fire(POLL);
  assert.equal(opens().length, 4, "acc_x6's open is out (held)");
  rows = [...rows, codex("acc_x7", "codex-seven")];
  await fire(POLL);
  await page.render(screen());
  assert.equal(opens().length, 4, "acc_x7 appeared during an open in flight: no second open at once, re-render included");
  await act(async () => { release(); });
  await settle(80);
  assert.equal(opens().length, 5, "once that open settles, one more for acc_x7");
  await fire(POLL); await fire(POLL);
  assert.equal(opens().length, 5, "and nothing after");
  // Hidden tab: a new id waits for the tab to be visible, then gets one open.
  await tabTo("hidden");
  rows = [...rows, codex("acc_x8", "codex-eight")];
  await fire(POLL);
  assert.equal(opens().length, 5, "hidden: no open");
  await tabTo("visible");
  await settle(80);
  assert.equal(opens().length, 6, "visible again: one open for acc_x8 (the entry's 5-minute floor doesn't hold it back)");
  await tabTo("hidden"); await tabTo("visible");
  await settle();
  assert.equal(opens().length, 6, "and the entry's 5-minute floor still holds for the visibility return itself");
  isolated(["acc_x1", "acc_x2", "acc_x3", "acc_x4", "acc_x5", "acc_x6", "acc_x7", "acc_x8", "sub_mira1", "acc_c9"]);
  await page.unmount();
  rows = [...rows, codex("acc_x9", "codex-nine")];
  await fire(POLL); await tabTo("hidden"); await tabTo("visible"); await settle();
  assert.equal(opens().length, 6, "nothing after unmount");
});

await test("A member opens for themselves: the read carries no ids, a teammate's new account sends nothing, their own new sign-in sends one open", async () => {
  reset();
  viewer = { principal: "user:mira", role: "user" };
  factories = [{ id: "alpha-factory", role: "user" }];
  rows = [codex("acc_x1", "codex-one"), device("sub_mira1", "mira-plus", "user:mira")];
  const page = await mount(screen());
  assert.equal(opens().length, 1, "the host scopes a member's open to their own accounts");
  assert.equal(button(page.host, "Check usage for codex-one"), undefined, "the owner's row has no Refresh for a member");
  rows = [...rows, device("sub_owner2", "owner-plus", "user:owner")];
  await fire(POLL);
  assert.equal(opens().length, 1, "a teammate's account: nothing");
  rows = [...rows, device("sub_mira2", "mira-pro", "user:mira")];
  await fire(POLL);
  assert.equal(opens().length, 2, "their own new sign-in: one open");
  assert.equal(plains().length, 0, "never an unflagged read");
  assert.equal(page.host.textContent?.includes("Claude Code sign-in on this host"), false, "no login row for a member");
  isolated(["acc_x1", "sub_mira1", "sub_owner2", "sub_mira2"]);
  await page.unmount();
});

await test("Open → checking → fresh: last-known windows stay with Checking…, then Checked just now; 0% used reads 100% left", async () => {
  reset();
  rows = [codex("acc_x1", "codex-one")];
  onOpen = () => { rows = [codex("acc_x1", "codex-one", { checking: true })]; };
  const page = await mount(screen());
  let li = row(page.host, "acc_x1")!;
  assert.equal(note(li), "Checking…");
  assert.deepEqual(meters(li), ["70"], "the last-known window stays");
  assert.equal(li.getAttribute("aria-busy"), "true");
  const at = Date.now();
  rows = [codex("acc_x1", "codex-one", { windows: [{ name: "primary", usedPercent: 0, windowMinutes: 300, resetsAt: NOW + 2 * HOUR }],
    checkedAt: ISO(at), lastCheck: { at: ISO(at), ok: true } })];
  await fire(CHECK_POLL_MS);
  li = row(page.host, "acc_x1")!;
  assert.equal(note(li), "Checked just now");
  assert.deepEqual(meters(li), ["100"]);
  assert.ok(li.textContent!.includes("100% left"));
  assert.equal(opens().length, 1);
  await page.unmount();
  // Data from before the open, with no check running, says its age.
  reset();
  rows = [codex("acc_x1", "codex-one")];
  const again = await mount(screen());
  assert.equal(note(row(again.host, "acc_x1")!), "As of 10m ago");
  await again.unmount();
});

await test("A failed open is tried again when a later read lands, three tries at most; once one gets through there are no more", async () => {
  reset();
  failOpens = true;
  rows = [codex("acc_x1", "codex-one")];
  let page = await mount(screen());
  assert.ok(opens().length >= 1 && opens().length <= 2, "the open, and maybe one retry when the re-read lands after it failed");
  assert.ok(row(page.host, "acc_x1"), "the passive reads still show the page");
  await fire(POLL); await fire(POLL); await fire(POLL); await fire(POLL);
  assert.equal(opens().length, 3, "three tries, then the page stays passive");
  await page.unmount();
  reset();
  failOpens = true;
  rows = [codex("acc_x1", "codex-one")];
  page = await mount(screen());
  const failed = opens().length;
  failOpens = false;
  await fire(POLL);
  assert.equal(opens().length, failed + 1, "the next try gets through");
  await fire(POLL); await fire(POLL);
  assert.equal(opens().length, failed + 1, "no more after one got through");
  await page.unmount();
});

await test("task 171: Claude Code's own sign-in (live) isn't listed, its figures never reach the agents' rows, and setup-token rows say live usage isn't available", async () => {
  reset();
  rows = [setupToken("acc_c1", "claude-one"), loginClaude()];
  // The open reads the sign-in (#1878 checkClaudeLogin); setup tokens have no read and stay as they were.
  onOpen = () => { const at = ISO(Date.now()); rows = [setupToken("acc_c1", "claude-one"), loginClaude({ checkedAt: at, lastCheck: { at, ok: true } })]; };
  const page = await mount(screen());
  assert.equal(row(page.host, "login_claude"), null, "not listed");
  assert.equal(page.host.querySelector('[aria-labelledby="accounts-signin"], [data-signin]'), null, "no Claude Code sign-in card");
  assert.equal(page.host.textContent!.includes("Claude Code sign-in on this host"), false);
  assert.equal(page.host.textContent!.includes("Found on this host"), false, "nothing else found: no section");
  const claude = row(page.host, "acc_c1")!;
  assert.equal(claude.querySelector("[data-statement]")?.textContent, LIVE_UNAVAILABLE);
  assert.equal(note(claude), "Last run 3h ago", "its windows came from a run (r8)");
  assert.deepEqual(meters(claude), ["75"], "its own last-known window from a run");
  for (const t of ["60% left", "91% left"]) assert.equal(page.host.textContent!.includes(t), false, "the page never shows " + t);
  assert.equal(opens().length, 1, "the entry's one open");
  assert.deepEqual(ops, [], "nothing sent for the unlisted sign-in");
  await page.unmount();
});

globalThis.fetch = realFetch;
Date.now = realNow;
globalThis.setTimeout = realSet;
globalThis.clearTimeout = realClear;
await GlobalRegistrator.unregister();
