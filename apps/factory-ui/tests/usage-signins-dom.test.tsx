// #2442 usage sign-ins in the real Settings screen (happy-dom) against a fake bridge: what the owner sees and does from
// "Add usage sign-in" to the new row, and what goes to /api/factory at each step. The 2 s progress poll (setInterval)
// and the 15 s team poll are held and fired by hand; the tab's visibility and the clock are set by hand; every other
// timer is real. Synthetic ids, labels, codes, links and figures only; no host, provider, browser sign-in or account is
// reached. Registers happy-dom's globals for this file only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
process.env.TZ = "UTC";

const { default: assert } = await import("node:assert/strict");
const { act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Settings } = await import("../app/settings");
const { team } = await import("../lib/settings");
const { SIGNIN_POLL_MS } = await import("../app/usage-signin-dialog");
// The host's contract fixture at 585a4a2 (packages/cli/test/fixtures/usageSignins.json), copied as is.
const { default: HOST } = await import("./fixtures/usage-signins-585a4a2.json");
const NEEDS_UPDATE = HOST.errors.sdkMissing as { status: number; json: { error: string; code: string } };
const NEEDS_VERSION = { status: 409, json: { error: "This needs Claude Code 2.1.330 or later on this host.", code: "unsupported" } };

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}

// ---- Held timers: the team poll (15 s timeout) and the sign-in poll (2 s interval). ----
const POLL = 15000;
const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
const realEvery = globalThis.setInterval, realStop = globalThis.clearInterval;
const heldPoll = new Map<number, () => void>();
const intervals = new Map<number, () => void>();
let seq = 0;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
  if (ms === POLL) { const id = -(++seq); heldPoll.set(id, fn); return id; }
  return realSet(fn, ms, ...rest);
}) as typeof setTimeout;
globalThis.clearTimeout = ((id?: unknown) => {
  if (typeof id === "number" && heldPoll.delete(id)) return;
  realClear(id as Parameters<typeof clearTimeout>[0]);
}) as typeof clearTimeout;
globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
  if (ms === SIGNIN_POLL_MS) { const id = -(++seq); intervals.set(id, fn); return id; }
  return realEvery(fn, ms, ...rest);
}) as typeof setInterval;
globalThis.clearInterval = ((id?: unknown) => {
  if (typeof id === "number" && intervals.delete(id)) return;
  realStop(id as Parameters<typeof clearInterval>[0]);
}) as typeof clearInterval;
const settle = (ms = 40) => act(async () => { await new Promise(resolve => realSet(resolve, ms)); });
// One 2 s tick of every running sign-in poll, then the replies land.
async function tick() {
  await act(async () => { for (const fn of [...intervals.values()]) fn(); });
  await settle();
}
async function teamPoll() {
  const due = [...heldPoll]; heldPoll.clear();
  await act(async () => { for (const [, fn] of due) fn(); });
  await settle();
}

let visibility: "visible" | "hidden" = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
Object.defineProperty(document, "hidden", { configurable: true, get: () => visibility === "hidden" });
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const tabTo = (v: "visible" | "hidden") => act(async () => { visibility = v; document.dispatchEvent(new Event("visibilitychange")); });

// ---- A fake bridge: /api/factory bodies in, the bridge's own reply shapes out. ----
type Raw = Record<string, unknown>;
const MIN = 60_000, HOUR = 60 * MIN;
const ISO = (ms: number) => new Date(ms).toISOString();
const ID = "us_00000000000000b1", ID2 = "us_00000000000000b2";
const CODE = "syntheticPaste#9Zq-Code";
const LINK = "https://claude.ai/oauth/authorize?code=true&state=synthetic-state";
const NOW = Date.now();
let viewer = { principal: "user:owner", role: "owner" };
let canAdd: Raw = { usageSignin: { method: "signin" } };
let rows: Raw[] = [];
let handlers: Record<string, (p: Raw) => [number, unknown]> = {};
const teamReads: ("open" | "passive" | "plain")[] = [];
const ops: Raw[] = [];
const bodies: string[] = [];
const opens = () => teamReads.filter(k => k === "open").length;
const signinOps = (op?: string) => ops.filter(o => String(o.op).startsWith("usage-signin-") && (!op || o.op === op));
const signin = (state: string, extra: Raw = {}): Raw => ({ id: ID, label: "Personal Max", state, ...(state === "waiting" ? { url: LINK } : {}), ...extra });
const HELD = "signin-00000000000000c1";
const heldRow = (id: string, label: string, extra: Raw = {}): Raw => ({ id, provider: "claude", label, holder: "user:owner", mine: true,
  source: "claude-signin", account: { email: "person@example.test", plan: null }, state: "connected", pool: { eligible: true },
  canDisconnect: false, canRefresh: false, usage: "not_reported", windows: null, checkedAt: null, ...extra });
const usageRow = (id: string, label: string, extra: Raw = {}): Raw => ({ id, provider: "claude", label, holder: "user:owner", mine: true,
  source: "usage-signin", kind: "usage_signin", account: null, state: "connected", pool: { eligible: false, reason: "usage_only" },
  canDisconnect: false, canRefresh: true, live: true, usage: "reported", checkedAt: ISO(NOW - 3 * MIN), lastCheck: { at: ISO(NOW - 3 * MIN), ok: true },
  windows: [{ name: "plan", kind: "five_hour", usedPercent: 20, windowMinutes: 300, resetsAt: NOW + 2 * HOUR }], ...extra });
function reset() {
  viewer = { principal: "user:owner", role: "owner" }; canAdd = { usageSignin: { method: "signin" } }; rows = [];
  handlers = {
    "usage-signin-start": () => [200, signin("waiting")],
    "usage-signin-status": () => [200, signin("waiting")],
    "usage-signin-code": () => [200, signin("waiting")],
    "usage-signin-cancel": () => [200, signin("cancelled")],
    "usage-signin-remove": p => [200, { id: p.id, removed: true }],
  };
  teamReads.length = 0; ops.length = 0; bodies.length = 0; heldPoll.clear(); intervals.clear(); visibility = "visible"; skew = 0;
  document.body.innerHTML = "";
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const body = String(init.body);
  bodies.push(body);
  const p = JSON.parse(body) as Raw;
  const reply = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (p.op === "factories") return reply({ status: "ok", factories: [{ id: "alpha-factory", role: viewer.role }] });
  if (p.op === "team") {
    teamReads.push(p.open === true ? "open" : p.passive === true ? "passive" : "plain");
    return reply(team({ factory: p.factory, viewer, settings: { capacity: "team", revision: 1 },
      members: [{ principal: "user:owner", role: "owner", status: "active" }], subscriptions: [], credentials: [], models: [], agents: [],
      accounts: rows, canAdd }));
  }
  ops.push(p);
  const handler = handlers[String(p.op)];
  if (handler) { const [status, v] = handler(p); return reply(v, status); }
  if (p.op === "account-refresh") return reply({});
  return reply({ error: "Unexpected request." }, 400);
}) as typeof fetch;

// ---- Screen helpers. ----
// strict: as next dev renders it (React StrictMode mounts, unmounts and remounts every component once).
async function mount(strict = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const page = <UIProvider><Settings project="synthetic-project" workspace="Synthetic" initial="accounts"/></UIProvider>;
  await act(async () => root.render(strict ? <StrictMode>{page}</StrictMode> : page));
  await settle(80);
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
async function press(target: Element, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })); });
  await settle();
}
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(form: HTMLFormElement) {
  await act(async () => { form.requestSubmit(); });
  await settle();
}
const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll<HTMLElement>("button")].find(b => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
const dialog = () => document.querySelector<HTMLElement>("[data-usage-signin-dialog]");
// Elements are compared by identity and reported by name: printing a happy-dom node on a failed assert.equal never ends.
const same = (actual: unknown, expected: unknown, message = "same element") => assert.ok(actual === expected, message);
const none = (actual: unknown, message = "absent") => assert.ok(!actual, message);
const field = (label: string) => {
  const l = [...dialog()!.querySelectorAll("label")].find(x => x.textContent === label);
  assert.ok(l, "field " + label);
  return document.getElementById(l.htmlFor) as HTMLInputElement;
};
const group = () => document.querySelector<HTMLElement>("[data-usage-signins]");
// Task 38: the one Sign in with Claude, in the Claude Code accounts card. It replaced the usage card's Add.
const addButton = () => button(document, "Sign in with Claude");
const claudeCard = () => document.querySelector<HTMLElement>('section[aria-labelledby="accounts-claude"]');
const row = (id: string) => document.querySelector<HTMLElement>(`li[aria-labelledby="account-${id}"]`);
const words = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
async function openAndStart(name = "Personal Max") {
  await click(addButton()!);
  await type(field("Name"), name);
  await submit(dialog()!.querySelector("form")!);
}

try {
  await test("Sign in with Claude shows only when canAdd.usageSignin is present (any value), only for the owner", async () => {
    for (const [given, shown] of [[{ usageSignin: { method: "signin" } }, true], [{ usageSignin: { method: "other" } }, true], [{}, false]] as const) {
      reset(); canAdd = given as Raw;
      const page = await mount();
      assert.equal(!!addButton(), shown, JSON.stringify(given));
      if (shown) assert.ok(claudeCard()!.contains(addButton()!), "in the Claude Code accounts card");
      none(group(), "no usage sign-ins: no usage card, whatever the capability");
      none(button(document, "Add usage sign-in"), "one sign-in flow only");
      await page.unmount();
    }
    reset(); viewer = { principal: "user:mira", role: "user" }; rows = [usageRow(ID, "Personal Max")];
    const page = await mount();
    assert.ok(page.host.textContent!.length > 0, "the member's Accounts rendered");
    none(group()); none(addButton());
    none(row(ID), "no usage sign-in row for a member");
    await tick(); await teamPoll();
    assert.equal(signinOps().length, 0, "a member's page sends no usage sign-in op");
    await page.unmount();
  });

  // Task 38: next dev (how LM serves this page) runs React's StrictMode, which remounts the dialog once. A dialog that
  // stayed marked closed after that cancelled every sign-in the moment its start returned.
  await test("under StrictMode a started sign-in waits: no cancel is sent until the owner cancels or leaves", async () => {
    reset();
    const page = await mount(true);
    await openAndStart();
    assert.equal(signinOps("usage-signin-start").length, 1);
    assert.equal(signinOps("usage-signin-cancel").length, 0, "not cancelled by the remount");
    assert.ok(dialog()!.querySelector('a[href="' + LINK + '"]'), "waiting, with the sign-in link");
    await tick();
    assert.equal(signinOps("usage-signin-status").length, 1, "and polling");
    await click(button(dialog()!, "Cancel sign-in")!);
    assert.equal(signinOps("usage-signin-cancel").length, 1, "one cancel, the owner's");
    await page.unmount();
  });

  // Task 171 (owner): the dialog no longer carries the "full Claude sign-in" paragraph, and nothing replaces it. The name
  // field, Cancel and Start sign-in stay.
  await test("no sign-in paragraph; the name field, Cancel and Start sign-in are there; nothing is sent before Start sign-in", async () => {
    reset();
    const page = await mount();
    await click(addButton()!);
    assert.ok(dialog(), "the dialog opened");
    const PARAGRAPH = "This is a full Claude sign-in. LM keeps it on the Mac and refreshes it there. Agents on the Mac and on your SSH machines get only short-lived access from it. It doesn't use your personal Claude Code settings in ~/.claude. Your organization's managed policies and environment restrictions still apply.";
    for (const piece of [PARAGRAPH, "full Claude sign-in", "short-lived access", "~/.claude", "managed policies"])
      assert.equal(document.body.textContent!.includes(piece), false, "absent: " + piece);
    none(dialog()!.querySelector("[data-disclosure]"), "no paragraph element");
    assert.deepEqual([...dialog()!.querySelectorAll("form > p")].map(words), [], "no paragraph between the field and the buttons");
    const start = button(dialog()!, "Start sign-in")!;
    assert.ok(start, "Start sign-in");
    assert.ok(button(dialog()!, "Cancel"), "Cancel");
    assert.equal(start.getAttribute("aria-describedby"), null, "Start points at no removed text");
    same(document.activeElement, field("Name"), "focus starts on the name");
    await type(field("Name"), "Personal Max");
    await tick(); await teamPoll();
    assert.equal(signinOps().length, 0, "typing, polls and time start nothing");
    // An empty name is said at the field; still nothing sent.
    await type(field("Name"), "   ");
    await click(start);
    assert.match(words(dialog()!.querySelector("[data-field-error]")), /Name this sign-in \(up to 60 characters\)\./);
    assert.equal(signinOps().length, 0);
    await type(field("Name"), "  Personal Max ");
    await click(button(dialog()!, "Start sign-in")!);
    assert.deepEqual(signinOps().map(o => [o.op, o.label]), [["usage-signin-start", "Personal Max"]], "one start, on the click");
    assert.deepEqual(Object.keys(signinOps()[0]).sort(), ["factory", "label", "op", "project"]);
    await page.unmount();
  });

  await test("waiting: an allowed link opens in a new tab; any other link is an error, never a link", async () => {
    reset();
    let page = await mount();
    await openAndStart();
    const link = [...dialog()!.querySelectorAll("a")].find(a => words(a) === "Open Claude sign-in")!;
    assert.ok(link, "the link");
    assert.equal(link.getAttribute("href"), LINK);
    assert.equal(link.getAttribute("target"), "_blank");
    assert.equal(link.getAttribute("rel"), "noopener noreferrer");
    same(document.activeElement, link, "focus moves to the next step");
    assert.ok(field("Paste code") && button(dialog()!, "Submit") && button(dialog()!, "Cancel sign-in"));
    await page.unmount();
    for (const url of ["https://claude.ai.evil.example/oauth", "http://claude.ai/oauth", "https://user:pw@claude.ai/x", "https://evil.example/?claude.ai"]) {
      reset(); handlers["usage-signin-start"] = () => [200, signin("waiting", { url })];
      page = await mount();
      await openAndStart();
      assert.equal([...document.querySelectorAll("a")].filter(a => (a.getAttribute("href") ?? "").includes("evil") || a.getAttribute("href") === url).length, 0, url);
      assert.equal([...dialog()!.querySelectorAll("a")].length, 0, "no link at all: " + url);
      assert.match(words(dialog()!.querySelector("[data-bad-url]")), /isn't on claude\.ai, claude\.com or anthropic\.com/);
      assert.ok(!document.body.innerHTML.includes("evil.example") && !document.body.innerHTML.includes("user:pw"), "the bad link isn't shown as text either");
      same(document.activeElement, button(dialog()!, "Cancel sign-in"), "focus on Cancel when there's no link");
      await page.unmount();
    }
    // A progress read that later brings a link outside the allowlist takes the link away: every reply is checked.
    reset();
    page = await mount();
    await openAndStart();
    assert.ok([...dialog()!.querySelectorAll("a")].some(a => a.getAttribute("href") === LINK));
    handlers["usage-signin-status"] = () => [200, signin("waiting", { url: "https://claude.ai.evil.example/later" })];
    await tick();
    assert.equal([...document.querySelectorAll("a")].filter(a => (a.getAttribute("href") ?? "").includes("evil")).length, 0, "no link to it");
    assert.equal([...dialog()!.querySelectorAll("a")].length, 0, "and the old link is gone too");
    assert.ok(dialog()!.querySelector("[data-bad-url]"), "said as an error");
    await page.unmount();
  });

  await test("progress is read every 2 s while the dialog is open and the tab visible; it stops when hidden, closed or unmounted", async () => {
    reset();
    let page = await mount();
    await openAndStart();
    assert.equal(signinOps("usage-signin-status").length, 0, "start's reply already had the link");
    const reads = teamReads.length;
    await tick(); await tick();
    assert.deepEqual(signinOps("usage-signin-status").map(o => o.id), [ID, ID], "one read per 2 s");
    assert.equal(teamReads.length - reads, 0, "progress reads never read the team or its usage");
    assert.deepEqual(Object.keys(signinOps("usage-signin-status")[0]).sort(), ["factory", "id", "op", "project"]);
    await tabTo("hidden");
    assert.equal(intervals.size, 0, "hidden: the poll stops");
    await tick();
    assert.equal(signinOps("usage-signin-status").length, 2);
    skew += 3 * SIGNIN_POLL_MS;
    await tabTo("visible");
    await settle();
    assert.equal(signinOps("usage-signin-status").length, 3, "visible again: one read at once, then every 2 s");
    await tick();
    assert.equal(signinOps("usage-signin-status").length, 4);
    // Closing (Escape) stops the poll and cancels the waiting sign-in on the host.
    await press(dialog()!, "Escape");
    none(dialog(), "closed");
    assert.equal(intervals.size, 0);
    assert.deepEqual(signinOps("usage-signin-cancel").map(o => o.id), [ID], "closing cancels it on the host");
    await tick();
    assert.equal(signinOps("usage-signin-status").length, 4);
    same(document.activeElement, addButton(), "focus back on Sign in with Claude");
    // Unmounting the page while waiting stops the poll too, and cancels.
    await openAndStart();
    await page.unmount();
    assert.equal(intervals.size, 0, "unmounted: no poll");
    assert.equal(signinOps("usage-signin-cancel").length, 2);
    page = await mount(); await page.unmount();
  });

  await test("a click outside the dialog while waiting keeps it open and cancels nothing; Escape still cancels once", async () => {
    reset();
    const page = await mount();
    const outside = async () => {
      await act(async () => {
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"])
          page.host.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0 }));
        page.host.click();
      });
      await settle(80);
    };
    // The form step keeps the usual dismissal: nothing has started, so nothing is cancelled.
    await click(addButton()!);
    await outside();
    none(dialog(), "an outside click closes the form step");
    assert.equal(signinOps().length, 0);
    // Waiting: the owner comes back with a code and clicks the page beside the field.
    await openAndStart();
    await outside();
    assert.ok(dialog(), "still open");
    assert.equal(signinOps("usage-signin-cancel").length, 0, "nothing cancelled");
    assert.ok([...dialog()!.querySelectorAll("a")].some(a => a.getAttribute("href") === LINK), "still waiting, with its link");
    await tick();
    assert.equal(signinOps("usage-signin-status").length, 1, "and still reading progress");
    await press(dialog()!, "Escape");
    none(dialog(), "Escape closes");
    assert.deepEqual(signinOps("usage-signin-cancel").map(o => o.id), [ID], "and cancels exactly once");
    await page.unmount();
    assert.equal(signinOps("usage-signin-cancel").length, 1, "unmount after closing sends no second cancel");
  });

  await test("the code: sent once, trimmed, cleared from the field as it's sent, never in the page or any log", async () => {
    reset();
    const seen: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const saved = methods.map(m => console[m]);
    for (const m of methods) console[m] = (...args: unknown[]) => { seen.push(args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")); };
    let page: Awaited<ReturnType<typeof mount>>;
    try {
      page = await mount();
      await openAndStart();
      const input = field("Paste code");
      // Not a valid code: said at the field, nothing sent, the text stays to fix.
      await type(input, "two words");
      await submit(input.form!);
      assert.match(words(dialog()!.querySelector("[data-field-error]")), /Paste the code exactly as Claude shows it/);
      assert.equal(input.getAttribute("aria-invalid"), "true");
      assert.equal(signinOps("usage-signin-code").length, 0);
      await type(input, "  " + CODE + "  ");
      await submit(input.form!);
      assert.deepEqual(signinOps("usage-signin-code").map(o => [o.id, o.code]), [[ID, CODE]], "once, trimmed");
      assert.deepEqual(Object.keys(signinOps("usage-signin-code")[0]).sort(), ["code", "factory", "id", "op", "project"]);
      assert.equal(field("Paste code").value, "", "the field is empty");
      assert.ok(!document.documentElement.outerHTML.includes(CODE), "not in the page");
      await tick(); await tick();
      assert.equal(bodies.filter(b => b.includes(CODE)).length, 1, "no other request carries it");
      // The host's 400 invalid is said at the same field.
      handlers["usage-signin-code"] = () => [400, { error: "That code isn't valid.", code: "invalid" }];
      await type(field("Paste code"), CODE + "2");
      await submit(field("Paste code").form!);
      assert.equal(words(dialog()!.querySelector("[data-field-error]")), "That code isn't valid.");
      assert.equal(field("Paste code").value, "");
      assert.ok(!document.documentElement.outerHTML.includes(CODE));
      await page.unmount();
    } finally { methods.forEach((m, i) => { console[m] = saved[i]; }); }
    assert.ok(!seen.some(line => line.includes(CODE)), "never logged");
  });

  await test("cancel mid-wait: one cancel, a cancelled note with Try again, and no more progress reads", async () => {
    reset();
    const page = await mount();
    await openAndStart();
    await tick();
    await click(button(dialog()!, "Cancel sign-in")!);
    assert.deepEqual(signinOps("usage-signin-cancel").map(o => o.id), [ID]);
    assert.equal(words(dialog()!.querySelector("[data-ended]")), "Sign-in cancelled. Nothing was added.");
    assert.equal(dialog()!.querySelector("[data-ended]")!.getAttribute("role"), "alert");
    same(document.activeElement, button(dialog()!, "Try again"));
    const n = signinOps("usage-signin-status").length;
    await tick();
    assert.equal(signinOps("usage-signin-status").length, n, "the wait is over");
    assert.equal(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length, 1, "no popup beyond the dialog");
    await page.unmount();
  });

  await test("a failed sign-in (expiry included) is said in the dialog with Try again, which starts over with the name kept", async () => {
    const copy: Record<string, string> = {
      expired: "The sign-in expired after 10 minutes.", did_not_start: "The sign-in didn't start.",
      login_failed: "The sign-in didn't finish.", not_signed_in: "Claude didn't report a completed sign-in.",
    };
    for (const [error, text] of Object.entries(copy)) {
      reset();
      const page = await mount();
      await openAndStart();
      handlers["usage-signin-status"] = () => [200, signin("failed", { error })];
      await tick();
      const ended = dialog()!.querySelector("[data-ended]")!;
      assert.equal(words(ended), text, error);
      assert.equal(ended.getAttribute("data-ended"), "failed");
      assert.equal([...dialog()!.querySelectorAll("a")].length, 0, "no link once it's over");
      assert.equal(intervals.size, 0, "no more reads");
      await click(button(dialog()!, "Try again")!);
      assert.equal(field("Name").value, "Personal Max", "the name is kept");
      await settle(40);
      same(document.activeElement, field("Name"));
      assert.equal(signinOps("usage-signin-start").length, 1, "Try again doesn't start by itself");
      handlers["usage-signin-status"] = () => [200, signin("waiting")];
      await click(button(dialog()!, "Start sign-in")!);
      assert.equal(signinOps("usage-signin-start").length, 2);
      await page.unmount();
    }
    // The host no longer knows the sign-in (404 on a progress read): the wait ends the same way.
    reset();
    const page = await mount();
    await openAndStart();
    handlers["usage-signin-status"] = () => [404, { error: "Usage sign-in not found", code: "not_found" }];
    await tick();
    assert.equal(words(dialog()!.querySelector("[data-ended]")), "Usage sign-in not found");
    assert.ok(button(dialog()!, "Try again"));
    await page.unmount();
  });

  // Task 38: Sign in with Claude makes an agent account, listed with the Claude Code accounts, not a usage sign-in.
  await test("signed in: the dialog closes, the new row shows with the Claude Code accounts with focus, and no usage read starts", async () => {
    reset();
    rows = [usageRow(ID2, "Older One")];
    const page = await mount();
    assert.equal(opens(), 1, "the entry open");
    await openAndStart();
    await tick();
    handlers["usage-signin-status"] = () => { rows = [...rows, heldRow(HELD, "Personal Max")]; return [200, signin("signed_in", { account: HELD })]; };
    await tick();
    await settle(80);
    none(dialog(), "closed");
    const li = row(HELD)!;
    assert.ok(li && claudeCard()!.contains(li), "the new row, in the Claude Code accounts card");
    none(group()!.querySelector('[aria-labelledby="account-' + HELD + '"]'), "not in the usage sign-ins card");
    same(document.activeElement, li, "focus on the new row");
    assert.match(words(li), /Personal Max.*person@example\.test/);
    assert.doesNotMatch(words(li), /Usage only/);
    assert.ok([...document.querySelectorAll('[role="status"]')].some(e => /Connected Personal Max\./.test(words(e))), "said once");
    await teamPoll(); await tick(); await teamPoll();
    assert.equal(opens(), 1, "a held sign-in has no usage read, so no extra open");
    assert.equal(signinOps("usage-signin-cancel").length, 0, "a finished sign-in is never cancelled");
    assert.equal(intervals.size, 0);
    await page.unmount();
  });

  await test("a start that answers 404: the host's sentence, and Add stays hidden afterwards", async () => {
    reset();
    handlers["usage-signin-start"] = () => [404, { error: "Usage sign-ins are not available on this host", code: "not_found" }];
    const page = await mount();
    await openAndStart();
    assert.equal(words(dialog()!.querySelector("[data-unavailable]")), "Usage sign-ins are not available on this host");
    none(button(dialog()!, "Start sign-in"), "no way to start again");
    await click(button(dialog()!, "Close")!);
    none(dialog());
    none(addButton(), "Add is gone");
    await teamPoll();
    none(addButton(), "and stays gone across reads");
    assert.equal(signinOps().length, 1, "never probed again");
    await page.unmount();
  });

  await test("other start refusals keep the form: the host's own text, or a name error at the field", async () => {
    reset();
    handlers["usage-signin-start"] = () => [409, { error: "A usage sign-in with this name already exists.", code: "conflict" }];
    const page = await mount();
    await openAndStart();
    assert.match(words(dialog()!.querySelector('[role="alert"]')), /A usage sign-in with this name already exists\./);
    assert.ok(button(dialog()!, "Start sign-in"), "the form stays to change the name");
    handlers["usage-signin-start"] = () => [400, { error: "Name this sign-in (up to 60 characters).", code: "invalid" }];
    await click(button(dialog()!, "Start sign-in")!);
    assert.equal(words(dialog()!.querySelector("[data-field-error]")), "Name this sign-in (up to 60 characters).");
    same(document.activeElement, field("Name"));
    await page.unmount();
  });

  // Task 343 (owner, replacing task 171's "no delete here"): every account row in Settings › Accounts has Delete below
  // Details, where the host says this viewer may (canDelete). In the real screen, on every row type: nothing is sent
  // before the confirmation, which names the account; one op goes out; the row leaves with the re-read.
  const SETUP = "acc_00000000000000e1", ENDED = "signin-00000000000000c2", CODEX = "ms_00000000000000d1", CLI = "acc_00000000000000e2",
    FILE_VAR = "env_claude_1", SHELL_VAR = "env_codex_4", LOGIN = "login_claude";
  const more = (label: string) => button(document, "More for " + label);
  const menu = async (label: string) => {
    const trigger = more(label)!;
    assert.ok(trigger, "More on " + label);
    trigger.focus();
    await press(trigger, "Enter");
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    return { items, names: items.map(words), item: (name: string) => items.find(i => words(i) === name) };
  };
  const closeMenu = async () => {
    const open = document.querySelector('[role="menu"]');
    if (open) await press(open, "Escape");
    none(document.querySelector('[role="menu"]'), "menu closed");
  };
  const confirmation = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const removals = () => ops.filter(o => /remove/.test(String(o.op)));
  const DEL = { canDelete: true };
  const notUsedRow = { holder: "user:owner", mine: true, state: "unavailable", reason: "not_used_by_agents",
    pool: { eligible: false, reason: "not_used_by_agents" }, canDisconnect: false, canRefresh: false, live: false, usage: "unsupported", windows: null, checkedAt: null };
  const everyRow = (): Raw[] => [
    { id: SETUP, provider: "claude", label: "claude-work", holder: "user:owner", mine: true, source: "setup-token", state: "connected",
      pool: { eligible: true }, canDisconnect: false, canRefresh: false, live: false, usage: "not_reported", windows: null, checkedAt: null, ...DEL },
    heldRow(HELD, "Work", DEL),
    heldRow(ENDED, "Personal", { state: "unavailable", reason: "sign_in_again", pool: { eligible: false, reason: "sign_in_again" }, ...DEL }),
    usageRow(ID, "Personal Max", DEL),
    { id: CODEX, provider: "codex", label: "kabir-plus", holder: "user:owner", mine: true, source: "device-login", state: "connected",
      pool: { eligible: true }, canDisconnect: true, canRefresh: true, live: true, usage: "reported", checkedAt: ISO(NOW - 3 * MIN),
      windows: [{ name: "primary", usedPercent: 12, windowMinutes: 300, resetsAt: NOW + 2 * HOUR }], ...DEL },
    { id: CLI, provider: "codex", label: "codex-local", holder: "user:owner", mine: true, source: "codex-login", state: "connected",
      pool: { eligible: true }, canDisconnect: false, canRefresh: true, live: true, usage: "not_reported", windows: null, checkedAt: null, ...DEL },
    { id: FILE_VAR, provider: "claude", label: "ANTHROPIC_API_KEY", source: "env", env: { where: "file", file: ".env", loaded: true }, ...notUsedRow, ...DEL },
    { id: SHELL_VAR, provider: "codex", label: "OPENAI_API_KEY", source: "env", env: { where: "environment" }, ...notUsedRow, ...DEL },
    { id: LOGIN, provider: "claude", label: "Claude Code sign-in on this host", source: "claude-code-login", ...notUsedRow },
  ];
  // The host's answer to a delete: the row is gone from the next read.
  const deletes = () => {
    handlers["account-remove"] = p => {
      const gone = rows.find(r => r.id === p.id)!;
      rows = rows.filter(r => r.id !== p.id);
      return [200, { ...gone, state: "unavailable", reason: "disconnected", canDelete: undefined }];
    };
    handlers["usage-signin-remove"] = p => { rows = rows.filter(r => r.id !== p.id); return [200, { id: p.id, removed: true }]; };
  };
  const showUnused = async () => { await click([...document.querySelectorAll<HTMLElement>("button")].find(b => /not used by agents/.test(words(b)))!); };

  await test("task 343: every row type has Details, then Delete; nothing is sent before the confirmation, which names the account and what goes", async () => {
    reset(); rows = everyRow(); deletes();
    const page = await mount();
    await showUnused();
    const expected: [string, string, string[], RegExp, string, string][] = [
      [SETUP, "claude-work", [], /deletes this setup token from this Mac, and agents stop using it/, "account-remove", "accounts-claude"],
      [HELD, "Work", ["Sign in again…"], /deletes this Claude sign-in from this Mac\. Agents here and on your SSH machines stop using it/, "usage-signin-remove", "accounts-claude"],
      [ENDED, "Personal", ["Sign in again…"], /deletes this Claude sign-in from this Mac/, "usage-signin-remove", "accounts-claude"],
      [ID, "Personal Max", [], /signs this usage sign-in out on this Mac and deletes it/, "usage-signin-remove", "accounts-usage-signins"],
      [CODEX, "kabir-plus", [], /deletes this sign-in from this Mac, and your jobs stop using it/, "account-remove", "accounts-codex"],
      [CLI, "codex-local", [], /The CLI stays signed in\..*lm accounts add codex codex-local/, "account-remove", "accounts-codex"],
      [FILE_VAR, "ANTHROPIC_API_KEY", [], /ignore the ANTHROPIC_API_KEY variable in every project on this Mac\. LM can't unset it.*from \.env in this project/, "account-remove", "accounts-unused"],
      [SHELL_VAR, "OPENAI_API_KEY", [], /ignore the OPENAI_API_KEY variable.*where you set it, such as your shell profile/, "account-remove", "accounts-unused"],
    ];
    for (const [id, label, between, says, op, heading] of expected) {
      const names = ["Details", ...between, "Delete…"];
      let m = await menu(label);
      assert.deepEqual(m.names, names, label + ": More offers " + names.join(", "));
      await click(m.item("Details")!);
      const details = document.querySelector<HTMLElement>('[aria-label="Details for ' + label + '"]');
      assert.ok(details, label + ": Details opens");
      assert.doesNotMatch(words(details), /Managed on the host/, label + ": it can be deleted here");
      m = await menu(label);
      assert.deepEqual(m.names, ["Hide details", ...names.slice(1)], label);
      // Cancel: nothing is sent, the row stays and More has focus.
      await click(m.item("Delete…")!);
      assert.equal(words(confirmation()!.querySelector("h2")), "Delete " + label + "?", "the confirmation names the account");
      assert.match(words(confirmation()), says, label);
      assert.doesNotMatch(words(confirmation()), /last account/, label + ": not the last one");
      const sent = removals().length;
      await click(button(confirmation()!, "Cancel")!);
      none(confirmation(), "closed");
      assert.equal(removals().length, sent, label + ": nothing sent before confirming");
      same(document.activeElement, more(label), label + ": focus back on More");
      // Delete: one op, for this account only.
      await click((await menu(label)).item("Delete…")!);
      assert.equal(removals().length, sent, label + ": still nothing sent");
      await click(button(confirmation()!, "Delete")!);
      await settle();
      const { op: sentOp, id: sentId, confirm } = removals().at(-1)!;
      assert.deepEqual([removals().length, sentOp, sentId, confirm], [sent + 1, op, id, id], label);
      none(more(label), label + ": the row is gone");
      assert.ok(page.host.textContent!.includes("Deleted " + label + "."), label + ": the notice says so");
      // The usage sign-ins and the unused section go with their last row: focus is then on the first group.
      same(document.activeElement, document.getElementById(heading) ?? document.getElementById("accounts-claude"), label + ": focus on its group");
    }
    // Claude Code's own sign-in still isn't listed (task 171).
    none(row(LOGIN), "no Claude Code sign-in row");
    none(document.querySelector('[aria-labelledby="accounts-signin"], [data-signin]'), "no Claude Code sign-in card");
    await page.unmount();
  });

  await test("task 343: the last account agents can run on says they stop, and can still be deleted", async () => {
    reset(); rows = [{ ...everyRow()[0], lastRunnable: true }]; deletes();
    const page = await mount();
    await click((await menu("claude-work")).item("Delete…")!);
    assert.match(words(confirmation()), /This is the last account your agents can run on, so they stop until another one is connected\./);
    await click(button(confirmation()!, "Delete")!);
    await settle();
    assert.deepEqual(removals().map(o => o.id), [SETUP]);
    none(row(SETUP), "deleted");
    await page.unmount();
  });

  await test("task 343: a Delete the host refuses leaves the row, says why on it and returns focus to More", async () => {
    reset(); rows = everyRow();
    handlers["account-remove"] = () => [503, { error: "The Keychain didn't allow it, so nothing was deleted.", code: "keychain_locked" }];
    handlers["usage-signin-remove"] = () => [502, { error: "Couldn't sign out.", code: "sign_out_failed" }];
    const page = await mount();
    await showUnused();
    for (const [label, why] of [["claude-work", /nothing was deleted/], ["Personal Max", /Couldn't sign out/], ["OPENAI_API_KEY", /nothing was deleted/]] as const) {
      await click((await menu(label)).item("Delete…")!);
      await click(button(confirmation()!, "Delete")!);
      await settle();
      const li = more(label)!.closest("li")!;
      assert.match(words(li.querySelector('[role="alert"]')), why, label);
      same(document.activeElement, more(label), label + ": focus on More");
    }
    await page.unmount();
  });

  await test("task 343: no Delete on a row the host didn't mark (a relayed read, an older host, another person's account)", async () => {
    reset(); rows = everyRow().map(({ canDelete: _, ...r }) => r);
    const page = await mount();
    await showUnused();
    for (const label of ["claude-work", "Personal Max", "kabir-plus", "codex-local", "OPENAI_API_KEY"]) {
      assert.deepEqual((await menu(label)).names, ["Details"], label);
      await closeMenu();
    }
    assert.deepEqual((await menu("Work")).names, ["Details", "Sign in again…"]);
    // Sign in again still opens the sign-in for that account.
    await click(document.querySelectorAll<HTMLElement>('[role="menuitem"]')[1]!);
    assert.match(words(dialog()!.querySelector("h2")), /^Sign in to Work again$/);
    await click(button(dialog()!, "Cancel")!);
    assert.deepEqual(removals(), []);
    await page.unmount();
  });
  // ---- Task 453: a teammate's own Claude. ----
  const OWN = "ms_00000000000000e1", THEIRS = "ms_00000000000000e2";
  const ownRow = (id: string, label: string, extra: Raw = {}): Raw => ({ id, provider: "claude", label, holder: "user:mira", mine: true, source: "claude-signin",
    state: "connected", pool: { eligible: true }, canDisconnect: true, canRefresh: false, live: true, usage: "not_reported", windows: null, checkedAt: null, ...extra });
  const asTeammate = () => { reset(); viewer = { principal: "user:mira", role: "user" }; canAdd = { codex: { method: "device" }, claudeSignin: { method: "signin" } }; };

  await test("task 453: a teammate confirms the notice before anything is sent; the start carries their confirmation", async () => {
    asTeammate();
    let page = await mount();
    assert.match(words(claudeCard()), /Sign in with Claude to run your messages on your own plan/);
    await click(addButton()!);
    const notice = words(dialog()!.querySelector("[data-notice]"));
    assert.equal(dialog()!.querySelectorAll("[data-notice] li").length, 3);
    for (const said of [/stored on the owner's Mac, encrypted/, /used for your own messages/, /remove it at any time/]) assert.match(notice, said);
    none(button(dialog()!, "Start sign-in"), "no start beside the notice");
    await click(button(dialog()!, "Cancel")!);
    none(dialog(), "Cancel closes");
    await click(addButton()!);
    await click(button(dialog()!, "I understand, continue")!);
    assert.equal(signinOps().length, 0, "confirming the notice sends nothing yet");
    none(dialog()!.querySelector("[data-notice]"), "on to the name");
    assert.match(words(dialog()), /The owner and teammates see this name/);
    await type(field("Name"), "Personal Max");
    await submit(dialog()!.querySelector("form")!);
    assert.deepEqual(signinOps(), [{ op: "usage-signin-start", label: "Personal Max", accept: true, project: "synthetic-project", factory: "alpha-factory" }]);
    rows = [ownRow(OWN, "Personal Max")];
    handlers["usage-signin-status"] = () => [200, signin("signed_in", { account: OWN })];
    await tick();
    none(dialog(), "signed in: closed");
    same(document.activeElement, row(OWN), "focus on the new row");
    await page.unmount();
    // A host that doesn't offer it: no button.
    asTeammate(); canAdd = { codex: { method: "device" } };
    page = await mount();
    none(addButton(), "not offered");
    await page.unmount();
  });

  await test("task 453: a teammate turns their Claude off and on, signs in again after the notice, and deletes it; the owner can't sign in for them", async () => {
    asTeammate(); rows = [ownRow(OWN, "Personal Max"), ownRow(THEIRS, "Kabir Max", { holder: "user:kabir", mine: false, canDisconnect: false })];
    handlers["subscription-toggle"] = p => {
      rows = rows.map(r => r.id === p.id ? p.enabled ? ownRow(OWN, "Personal Max") : { ...r, state: "unavailable", reason: "disabled", pool: { eligible: false, reason: "disabled" } } : r);
      return [200, {}];
    };
    handlers["subscription-remove"] = p => { rows = rows.filter(r => r.id !== p.id); return [200, {}]; };
    let page = await mount();
    assert.deepEqual((await menu("Kabir Max")).names, ["Details"], "another teammate's: read only");
    await closeMenu();
    let m = await menu("Personal Max");
    assert.deepEqual(m.names, ["Details", "Sign in again…", "Turn off", "Delete…"]);
    await click(m.item("Turn off")!);
    assert.match(words(row(OWN)), /Turned off/);
    m = await menu("Personal Max");
    assert.deepEqual(m.names, ["Details", "Sign in again…", "Turn on", "Delete…"]);
    await click(m.item("Turn on")!);
    assert.deepEqual(ops.filter(o => o.op === "subscription-toggle").map(o => [o.id, o.enabled]), [[OWN, false], [OWN, true]]);
    await click((await menu("Personal Max")).item("Sign in again…")!);
    assert.ok(dialog()!.querySelector("[data-notice]"), "the notice again");
    await click(button(dialog()!, "I understand, continue")!);
    assert.deepEqual(signinOps().map(o => [o.op, o.label, o.replace, o.accept]), [["usage-signin-start", "Personal Max", OWN, true]]);
    await click(button(dialog()!, "Cancel sign-in")!);
    await click(button(dialog()!, "Close")!);
    await click((await menu("Personal Max")).item("Delete…")!);
    assert.match(words(confirmation()), /deletes this Claude login from the owner's Mac\. Your messages stop using it\./);
    assert.deepEqual(removals(), []);
    await click(button(confirmation()!, "Delete")!);
    assert.deepEqual(removals().map(o => [o.op, o.id, o.confirm]), [["subscription-remove", OWN, OWN]]);
    none(row(OWN), "gone");
    await page.unmount();
    // The owner sees a teammate's account and its state, and never a way to sign in for them.
    reset(); rows = [ownRow(OWN, "Personal Max", { mine: false, state: "unavailable", reason: "sign_in_again", pool: { eligible: false, reason: "sign_in_again" }, canDelete: true })];
    page = await mount();
    assert.match(words(row(OWN)), /Login ended/);
    assert.doesNotMatch(words(row(OWN)), /Sign in again/);
    assert.deepEqual((await menu("Personal Max")).names, ["Details", "Delete…"]);
    await page.unmount();
  });
  // ---- #2442 r27: a host that can't run usage sign-ins (585a4a2: no Agent SDK, or an older Claude Code). ----

  await test("no Agent SDK: canAdd absent and an inert row; the card stays with no Add, Refresh or figures, and More offers Details only", async () => {
    reset();
    canAdd = {};
    // As 585a4a2 sends a row it can't read: live false, canRefresh false, usage unsupported, no windows; the earlier check kept.
    rows = [usageRow(ID, "Personal Max", { live: false, canRefresh: false, usage: "unsupported", windows: null, checkedAt: null })];
    const page = await mount();
    assert.ok(group(), "the card renders");
    none(addButton(), "no Add");
    none(button(row(ID)!, "Check usage for Personal Max"), "no Refresh");
    none(row(ID)!.querySelector('[role="meter"]'), "no meter");
    assert.doesNotMatch(words(row(ID)), /\d+ ?%/, "no figures");
    assert.match(words(row(ID)), /This Mac can't read usage for this sign-in\./);
    assert.equal(opens(), 1, "the entry's one open");
    assert.deepEqual((await menu("Personal Max")).names, ["Details"], "Details only: the host didn't mark it");
    await closeMenu();
    assert.equal(signinOps().length, 0, "nothing was sent");
    await page.unmount();
  });

  await test("start answers 409 unsupported: the host's sentence as is, no Start, Close focused, and Add stays hidden after (both sentences)", async () => {
    for (const reply of [NEEDS_UPDATE, NEEDS_VERSION]) {
      reset();
      handlers["usage-signin-start"] = () => [reply.status, reply.json];
      const page = await mount();
      assert.ok(addButton(), "opened while canAdd was present");
      await openAndStart();
      assert.equal(words(dialog()!.querySelector("[data-unavailable]")), reply.json.error);
      none(button(dialog()!, "Start sign-in"), "no way to start again");
      none(dialog()!.querySelector("form"), "the form is gone");
      same(document.activeElement, button(dialog()!, "Close"), "focus on Close");
      assert.doesNotMatch(words(dialog()), /Still waiting/);
      await click(button(dialog()!, "Close")!);
      none(dialog());
      none(addButton(), "Add is hidden");
      await teamPoll();
      none(addButton(), "and stays hidden, even though this host's reads still offer it");
      assert.deepEqual(signinOps().map(o => o.op), ["usage-signin-start"], "one start, nothing else");
      await page.unmount();
    }
  });

  await test("a code answered 409 unsupported: the host's sentence, the wait ends, one cancel, no Still waiting, the code nowhere", async () => {
    reset();
    handlers["usage-signin-code"] = () => [NEEDS_UPDATE.status, NEEDS_UPDATE.json];
    const page = await mount();
    await openAndStart();
    assert.equal(intervals.size, 1, "waiting: the progress poll runs");
    await type(field("Paste code"), CODE);
    await submit(field("Paste code").form!);
    await settle();
    assert.equal(words(dialog()!.querySelector("[data-unavailable]")), NEEDS_UPDATE.json.error);
    assert.doesNotMatch(words(dialog()), /Still waiting/);
    assert.ok(!document.documentElement.outerHTML.includes(CODE), "the code is not in the page");
    assert.equal(intervals.size, 0, "the progress poll stopped");
    assert.deepEqual(signinOps("usage-signin-cancel").map(o => o.id), [ID], "one best-effort cancel frees the host's slot");
    const reads = signinOps("usage-signin-status").length;
    await tick(); await tick();
    assert.equal(signinOps("usage-signin-status").length, reads, "no progress read after");
    same(document.activeElement, button(dialog()!, "Close"), "focus on Close");
    await click(button(dialog()!, "Close")!);
    none(addButton(), "Add is hidden");
    await page.unmount();
    assert.equal(signinOps("usage-signin-cancel").length, 1, "closing and leaving cancel nothing more");
  });

  await test("a code answered 409 conflict (not waiting): no Still waiting, one immediate progress read, then the host's state", async () => {
    // The host ended it: the dialog shows how.
    reset();
    handlers["usage-signin-code"] = () => [409, HOST.errors.notWaiting.json];
    handlers["usage-signin-status"] = () => [200, signin("failed", { error: "login_failed" })];
    let page = await mount();
    await openAndStart();
    const before = signinOps("usage-signin-status").length;
    await type(field("Paste code"), CODE);
    await submit(field("Paste code").form!);
    await settle();
    assert.equal(signinOps("usage-signin-status").length, before + 1, "exactly one immediate read");
    assert.equal(dialog()!.querySelector("[data-ended]")?.getAttribute("data-ended"), "failed", "the host's final state");
    assert.doesNotMatch(words(dialog()), /Still waiting/);
    await page.unmount();
    // The host finished it meanwhile: signed in, the dialog closes as usual.
    reset();
    handlers["usage-signin-code"] = () => [409, HOST.errors.notWaiting.json];
    handlers["usage-signin-status"] = () => { rows = [heldRow(HELD, "Personal Max")]; return [200, signin("signed_in", { account: HELD })]; };
    page = await mount();
    await openAndStart();
    await type(field("Paste code"), CODE);
    await submit(field("Paste code").form!);
    await settle(80);
    none(dialog(), "signed in: closed");
    assert.ok([...document.querySelectorAll('[role="status"]')].some(e => /Connected Personal Max\./.test(words(e))), "said");
    await page.unmount();
    // Still waiting by the host's account: its sentence stays, with nothing added to it.
    reset();
    handlers["usage-signin-code"] = () => [409, HOST.errors.notWaiting.json];
    page = await mount();
    await openAndStart();
    await type(field("Paste code"), CODE);
    await submit(field("Paste code").form!);
    await settle();
    assert.equal(words(dialog()!.querySelector('[role="alert"]')), HOST.errors.notWaiting.json.error);
    assert.equal(intervals.size, 1, "and the wait goes on");
    await page.unmount();
  });

  await test("Still waiting is said only when the sign-in still waits: no answer, a 5xx or a 429 on code, progress or cancel", async () => {
    const STILL = "Still waiting. You can cancel and start again.";
    reset();
    const page = await mount();
    await openAndStart();
    handlers["usage-signin-code"] = () => [503, { error: "The host is busy.", code: "unavailable" }];
    await type(field("Paste code"), CODE);
    await submit(field("Paste code").form!);
    assert.equal(words(dialog()!.querySelector('[role="alert"]')), "The host is busy. " + STILL, "code 503");
    handlers["usage-signin-status"] = () => [429, { error: "Too many requests.", code: "rate_limited" }];
    await tick();
    assert.equal(words(dialog()!.querySelector('[role="alert"]')), "Too many requests. " + STILL, "progress 429");
    handlers["usage-signin-status"] = () => [200, signin("waiting")];
    // No answer at all: the browser's fetch fails.
    const working = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => JSON.parse(String(init.body)).op === "usage-signin-cancel"
      ? Promise.reject(new TypeError("Failed to fetch")) : working(url, init)) as typeof fetch;
    try { await click(button(dialog()!, "Cancel sign-in")!); } finally { globalThis.fetch = working; }
    assert.equal(words(dialog()!.querySelector('[role="alert"]')), "Failed to fetch " + STILL, "cancel with no answer");
    // Any other refusal is the host's sentence alone.
    handlers["usage-signin-code"] = () => [403, { error: "Only the Factory owner can manage usage sign-ins", code: "forbidden" }];
    await type(field("Paste code"), CODE);
    await submit(field("Paste code").form!);
    assert.equal(words(dialog()!.querySelector('[role="alert"]')), "Only the Factory owner can manage usage sign-ins", "a 403 has no suffix");
    await page.unmount();
  });

  // Task 33. The link is the page that ends with a code (any browser). Only when this page itself is served from the
  // host's machine (a loopback origin) is the same login's loopback page the link, with "Get a code instead" kept.
  await test("task 33: on a loopback page the link returns to the host, with a code fallback; anywhere else only the code page", async () => {
    const LOOPBACK = "https://claude.ai/oauth/authorize?state=synthetic-state&redirect_uri=" + encodeURIComponent("http://localhost:54545/callback");
    const links = () => [...dialog()!.querySelectorAll("a")].map(a => [words(a), a.getAttribute("href"), a.getAttribute("data-returns")]);
    const setPage = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);
    try {
      for (const origin of ["http://127.0.0.1:3410/", "http://localhost:3410/"]) {
        reset(); setPage(origin);
        handlers["usage-signin-start"] = handlers["usage-signin-status"] = () => [200, signin("waiting", { localUrl: LOOPBACK })];
        const page = await mount();
        await openAndStart();
        assert.deepEqual(links(), [["Open Claude sign-in", LOOPBACK, "here"], ["Get a code instead", LINK, "code"]], origin);
        assert.match(words(dialog()), /When you finish, the sign-in completes here on its own\./);
        assert.match(words(dialog()), /2\. Signing in on another device, or Claude shows a code\? Get a code instead, then paste it here\./);
        assert.ok(field("Paste code") && button(dialog()!, "Submit"), "the code field stays");
        same(document.activeElement, dialog()!.querySelector('a[data-returns="here"]'), "focus on the sign-in link");
        await tick();
        assert.deepEqual(links()[0], ["Open Claude sign-in", LOOPBACK, "here"], "progress keeps it");
        await page.unmount();
      }
      // Another device's page (a LAN name, the hosted origin): the loopback page is never offered, even if a host sent it.
      for (const origin of ["http://mac.example.test:3410/", "https://lm.example.com/"]) {
        reset(); setPage(origin);
        handlers["usage-signin-start"] = handlers["usage-signin-status"] = () => [200, signin("waiting", { localUrl: LOOPBACK })];
        const page = await mount();
        await openAndStart();
        assert.deepEqual(links(), [["Open Claude sign-in", LINK, "code"]], origin);
        assert.ok(!document.body.innerHTML.includes("localhost%3A54545"), "no loopback link anywhere: " + origin);
        assert.match(words(dialog()), /2\. Claude shows a code when you finish\. Paste it here\./);
        await page.unmount();
      }
      // A loopback page without a code page, or one that doesn't return to a loopback port, is dropped.
      for (const localUrl of ["https://claude.ai/oauth/authorize?redirect_uri=" + encodeURIComponent("http://localhost/callback"),
        "https://claude.ai/oauth/authorize?redirect_uri=" + encodeURIComponent("http://evil.example:80/callback"),
        "http://claude.ai/oauth/authorize?redirect_uri=" + encodeURIComponent("http://localhost:1/callback")]) {
        reset(); setPage("http://127.0.0.1:3410/");
        handlers["usage-signin-start"] = () => [200, signin("waiting", { localUrl })];
        const page = await mount();
        await openAndStart();
        assert.deepEqual(links(), [["Open Claude sign-in", LINK, "code"]], localUrl);
        await page.unmount();
      }
    } finally { setPage("about:blank"); }
  });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear;
  globalThis.setInterval = realEvery; globalThis.clearInterval = realStop;
  await GlobalRegistrator.unregister();
  // A failed check can leave a dialog and its timers behind; don't wait on them.
  if (process.exitCode) process.exit(process.exitCode);
}
