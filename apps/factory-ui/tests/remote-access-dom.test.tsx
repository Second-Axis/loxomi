// #1937: Settings → Remote access in happy-dom against a fake /api/factory. Covers the connector toggle (in
// flight, failure + Retry, focus stays on the Switch), 0/1/2 pending cards (code line, expired hidden, Approve
// sends that card's {handle, email, workspace}), 409/410, busy, bound + revoke behind the confirm, load error +
// Retry, polling that stops when hidden or unmounted, and the full first-run flow. Appearance is out of scope.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
process.env.TZ = "UTC";

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: RemoteAccess, changedText, until } = await import("../app/remote-access");

async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }

type Item = { handle: string; email: string; workspace: string; at: number; expiresAt: number; check?: string };
type State = { connector: { enabled: boolean; state: string; detail?: string }; binding: null | { email: string; approvedAt: number; expiresAt: number };
  pending: Item[] };
type Relay = { on: boolean; publicUrl: string; host: string; port: number; googleClientId: string; workspaceDomain: string; ownerEmail: string };
const NO_RELAY: Relay = { on: false, publicUrl: "", host: "127.0.0.1", port: 8787, googleClientId: "", workspaceDomain: "", ownerEmail: "" };
type Fail = { status: number; code?: string; error: string };
const server = {
  state: null as unknown as State,
  calls: [] as Record<string, unknown>[],
  fail: {} as Record<string, Fail | undefined>,
  gate: null as Promise<void> | null,
  relay: NO_RELAY,
  onSet: (enabled: boolean) => { server.state.connector = { enabled, state: enabled ? "connected" : "off" }; },
  onApprove: (body: Record<string, unknown>) => {
    const item = server.state.pending.find(p => p.handle === body.handle)!;
    server.state.pending = server.state.pending.filter(p => p !== item);
    server.state.binding = { email: item.email, approvedAt: Date.now(), expiresAt: Date.now() + 30 * 86_400_000 };
    return { binding: server.state.binding };
  },
};
const NOW = Date.now();
const item = (n: number, extra: Partial<Item> = {}): Item => ({ handle: "h_" + n, email: "owner" + n + "@example.test", workspace: "alpha",
  at: NOW - n * 120_000, expiresAt: NOW + 9 * 60_000, ...extra });
function reset(state: Partial<State> = {}) {
  server.state = { connector: { enabled: false, state: "off" }, binding: null, pending: [], ...state };
  server.calls = []; server.fail = {}; server.gate = null; server.relay = NO_RELAY;
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  server.calls.push(body);
  const op = body.op as string;
  if (op !== "remote-connector" && op !== "remote-owner" && op !== "remote-local" && server.gate) await server.gate;
  const fail = server.fail[op];
  if (fail) return new Response(JSON.stringify({ error: fail.error, ...(fail.code ? { code: fail.code } : {}) }), { status: fail.status, headers: { "content-type": "application/json" } });
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  if (op === "remote-connector") return json(server.state.connector);
  if (op === "remote-owner") return json({ binding: server.state.binding, pending: server.state.pending });
  if (op === "remote-local") return json(server.relay);
  if (op === "remote-local-set") {
    const { op: _op, project: _project, enabled, ...settings } = body;
    server.relay = { ...server.relay, ...settings, on: enabled as boolean };
    return json(server.relay);
  }
  if (op === "remote-connector-set") { server.onSet(body.enabled as boolean); return json(server.state.connector); }
  if (op === "remote-owner-approve") return json(server.onApprove(body));
  if (op === "remote-owner-revoke") { server.state.binding = null; return json({ binding: null }); }
  return new Response("{}", { status: 400 });
}) as typeof fetch;

const settle = (ms = 30) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
async function mount(interval = 40) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider><RemoteAccess project="alpha" workspace="Alpha workspace" interval={interval}/></UIProvider>));
  await settle();
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
async function click(target: Element | null | undefined) {
  assert.ok(target, "target exists");
  await act(async () => { (target as HTMLElement).focus(); (target as HTMLElement).click(); });
  await settle();
}
const sw = (scope: ParentNode) => scope.querySelector<HTMLButtonElement>('[role="switch"]')!;
const stateLine = (scope: ParentNode) => scope.querySelector<HTMLElement>('[data-remote="state"]')!;
const boundLine = (scope: ParentNode) => scope.querySelector<HTMLElement>('[data-remote="bound"]');
const buttons = (scope: ParentNode, name: string) => [...scope.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.textContent?.trim() === name);
const cards = (scope: ParentNode) => [...scope.querySelectorAll('[aria-label="Sign-in requests"] > li')];
const sent = (op: string) => server.calls.filter(c => c.op === op);
function setVisibility(value: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
  document.dispatchEvent(new Event("visibilitychange"));
}

await test("empty: off, no binding, no pending shows only the connector line", async () => {
  reset();
  const m = await mount();
  assert.equal(m.host.querySelector("h2")?.textContent, "Remote access");
  assert.equal(stateLine(m.host).textContent, "Remote access is off.");
  assert.equal(sw(m.host).getAttribute("aria-checked"), "false");
  const label = m.host.querySelector(`label[for="${sw(m.host).id}"]`);
  assert.equal(label?.textContent, "Turn on remote access for this Mac", "the Switch has its visible label");
  assert.equal(cards(m.host).length, 0);
  assert.equal(boundLine(m.host), null);
  assert.equal(m.host.querySelector('[role="alert"]'), null);
  await m.unmount();
});

await test("connector state copy renders from the server state", async () => {
  for (const [state, text] of [["starting", "Connecting to the website…"], ["cooldown", "Can't stay connected right now. It retries in a few minutes."],
    ["error", "Remote access hit a problem: relay closed."], ["unknown", "Remote access is on. Status isn't available on this LM yet."]] as const) {
    reset({ connector: { enabled: true, state, ...(state === "error" ? { detail: "relay closed" } : {}) } });
    const m = await mount();
    assert.equal(stateLine(m.host).textContent, text, state);
    assert.equal(sw(m.host).getAttribute("aria-checked"), "true");
    await m.unmount();
  }
});

await test("toggle on: in flight the Switch is disabled with a spinner, then connected; focus stays on the Switch", async () => {
  reset();
  let release!: () => void;
  server.gate = new Promise(r => { release = r; });
  const m = await mount(10_000);
  await click(sw(m.host));
  assert.deepEqual(sent("remote-connector-set").map(c => [c.enabled, c.project]), [[true, "alpha"]]);
  assert.ok(sw(m.host).disabled, "disabled while saving");
  assert.equal(sw(m.host).getAttribute("aria-checked"), "true", "shows the asked-for value while saving");
  assert.equal(m.host.querySelector('[role="status"]')?.textContent, "Turning on…");
  await act(async () => { release(); });
  await settle();
  assert.equal(sw(m.host).disabled, false);
  assert.equal(sw(m.host).getAttribute("aria-checked"), "true");
  assert.equal(stateLine(m.host).textContent, "Connected. Sign in on the website with Google, then approve the request here.");
  assert.equal(document.activeElement, sw(m.host), "focus stays on the Switch");
  // And off again.
  server.gate = null;
  await click(sw(m.host));
  assert.deepEqual(sent("remote-connector-set").map(c => c.enabled), [true, false]);
  assert.equal(stateLine(m.host).textContent, "Remote access is off.");
  assert.equal(document.activeElement, sw(m.host));
  await m.unmount();
});

await test("toggle failure: inline Alert with Retry, the Switch shows the server value; Retry succeeds", async () => {
  reset();
  server.fail["remote-connector-set"] = { status: 503, error: "Remote access settings couldn't be saved on this Mac." };
  const m = await mount(10_000);
  await click(sw(m.host));
  const alert = m.host.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /Remote access couldn't be turned on\. Remote access settings couldn't be saved on this Mac\./);
  assert.equal(sw(m.host).getAttribute("aria-checked"), "false", "back to the server value");
  assert.equal(document.querySelectorAll('[role="dialog"], [role="alertdialog"]').length, 0, "no popup");
  server.fail = {};
  await click(buttons(m.host, "Retry")[0]);
  assert.deepEqual(sent("remote-connector-set").map(c => c.enabled), [true, true]);
  assert.equal(m.host.querySelector('[role="alert"]'), null);
  assert.equal(sw(m.host).getAttribute("aria-checked"), "true");
  await m.unmount();
});

await test("one and two pending cards: email, workspace, age, code, expiry; expired items hidden", async () => {
  reset({ connector: { enabled: true, state: "connected" }, pending: [item(1, { check: "4821" })] });
  let m = await mount(10_000);
  assert.equal(cards(m.host).length, 1);
  const text = cards(m.host)[0].textContent ?? "";
  assert.match(text, /owner1@example\.test asked for owner access to Alpha workspace 2 minutes ago\./);
  assert.match(text, /Code 4821\. It should match the code on the website\./);
  assert.match(text, /Not you\? Ignore it\. It expires in 9 min\./);
  assert.equal(cards(m.host)[0].querySelector("strong")?.textContent, "owner1@example.test", "the email stands out");
  await m.unmount();

  reset({ connector: { enabled: true, state: "connected" }, pending: [item(1), item(2, { workspace: "beta" }), item(3, { expiresAt: NOW - 1000 })] });
  m = await mount(10_000);
  assert.equal(cards(m.host).length, 2, "the expired request is hidden");
  assert.doesNotMatch(cards(m.host)[0].textContent ?? "", /Code/, "no code line without check");
  assert.match(cards(m.host)[1].textContent ?? "", /owner2@example\.test asked for owner access to beta 4 minutes ago\./);
  const approve = buttons(m.host, "Approve");
  assert.equal(approve.length, 2);
  assert.ok(approve.every(b => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent?.includes("asked for owner access")),
    "each Approve is described by its own request");
  await m.unmount();
});

await test("Approve sends that card's {handle, email, workspace}; focus moves to the bound line", async () => {
  reset({ connector: { enabled: true, state: "connected" }, pending: [item(1), item(2)] });
  const m = await mount(10_000);
  await click(buttons(m.host, "Approve")[1]);
  assert.deepEqual(sent("remote-owner-approve"), [{ op: "remote-owner-approve", project: "alpha", handle: "h_2", email: "owner2@example.test", workspace: "alpha" }]);
  const bound = boundLine(m.host);
  assert.ok(bound);
  assert.equal(bound.textContent, "owner2@example.test can use this Mac's chats from the website until " + until(server.state.binding!.expiresAt) + ".");
  assert.equal(document.activeElement, bound, "focus on the bound line");
  assert.equal(cards(m.host).length, 1, "the approved request is gone");
  await m.unmount();
});

await test("409 and 410: re-read, then the changed-or-expired notice with focus on it", async () => {
  for (const [status, code] of [[409, "pending_changed"], [410, "pending_expired"]] as const) {
    reset({ connector: { enabled: true, state: "connected" }, pending: [item(1)] });
    const m = await mount(10_000);
    const reads = sent("remote-owner").length;
    server.fail["remote-owner-approve"] = { status, code, error: "The request changed." };
    server.state.pending = [item(4)];
    await click(buttons(m.host, "Approve")[0]);
    assert.ok(sent("remote-owner").length > reads, code + ": re-read");
    const notice = m.host.querySelector('[role="status"] p');
    assert.equal(notice?.textContent, changedText);
    assert.equal(document.activeElement, notice, "focus on the notice");
    assert.match(cards(m.host)[0].textContent ?? "", /owner4@example\.test/, "the new request is shown");
    assert.equal(boundLine(m.host), null);
    await m.unmount();
  }
});

await test("busy and other approve failures: inline Alert with Retry", async () => {
  reset({ connector: { enabled: true, state: "connected" }, pending: [item(1)] });
  const m = await mount(10_000);
  server.fail["remote-owner-approve"] = { status: 409, code: "busy", error: "Another approval is in progress. Try again." };
  await click(buttons(m.host, "Approve")[0]);
  assert.equal(m.host.querySelector('[role="alert"]')?.textContent?.replace("Retry", ""), "Another approval is in progress. Try again.");
  server.fail = {};
  await click(buttons(m.host, "Retry")[0]);
  assert.equal(sent("remote-owner-approve").length, 2);
  assert.ok(boundLine(m.host));
  await m.unmount();
});

await test("bound: Revoke asks first; Cancel sends nothing; confirming revokes and focus moves to the empty line", async () => {
  reset({ connector: { enabled: true, state: "connected" }, binding: { email: "owner@example.test", approvedAt: NOW, expiresAt: NOW + 86_400_000 } });
  const m = await mount(10_000);
  assert.ok(boundLine(m.host));
  await click(buttons(m.host, "Revoke")[0]);
  const dialog = document.querySelector('[role="alertdialog"]');
  assert.ok(dialog, "the confirm opens");
  assert.match(dialog.textContent ?? "", /The website loses owner access immediately, including open chats\./);
  assert.equal(sent("remote-owner-revoke").length, 0, "nothing sent before confirming");
  await click(buttons(dialog, "Cancel")[0]);
  assert.equal(sent("remote-owner-revoke").length, 0);
  assert.ok(boundLine(m.host));
  await click(buttons(m.host, "Revoke")[0]);
  await click(buttons(document.querySelector('[role="alertdialog"]')!, "Revoke")[0]);
  await settle();
  assert.equal(sent("remote-owner-revoke").length, 1);
  assert.equal(boundLine(m.host), null);
  assert.equal(document.activeElement, stateLine(m.host), "focus on the empty (connector) line");
  await m.unmount();
});

await test("an expired binding shows as not bound", async () => {
  reset({ connector: { enabled: true, state: "connected" }, binding: { email: "owner@example.test", approvedAt: NOW - 2000, expiresAt: NOW - 1000 } });
  const m = await mount(10_000);
  assert.equal(boundLine(m.host), null);
  assert.equal(buttons(m.host, "Revoke").length, 0);
  await m.unmount();
});

await test("load error: inline Alert with Retry; Retry re-reads and clears it", async () => {
  reset();
  server.fail["remote-owner"] = { status: 503, error: "Remote access settings couldn't be read on this Mac." };
  const m = await mount(10_000);
  assert.match(m.host.querySelector('[role="alert"]')?.textContent ?? "", /Remote access status couldn't be loaded\. Remote access settings couldn't be read on this Mac\./);
  server.fail = {};
  await click(buttons(m.host, "Retry")[0]);
  assert.equal(m.host.querySelector('[role="alert"]'), null);
  await m.unmount();
});

await test("polling: both reads repeat while visible, stop when hidden, resume when visible, stop on unmount", async () => {
  reset();
  const m = await mount(40);
  await settle(130);
  const running = sent("remote-owner").length;
  assert.ok(running >= 3, "polls while visible (" + running + ")");
  assert.equal(sent("remote-connector").length, running, "the connector is read with it");
  await act(async () => setVisibility("hidden"));
  const hidden = server.calls.length;
  await settle(150);
  assert.equal(server.calls.length, hidden, "no reads while hidden");
  await act(async () => setVisibility("visible"));
  await settle(20);
  assert.ok(server.calls.length > hidden, "resumes when visible");
  await m.unmount();
  const after = server.calls.length;
  await settle(150);
  assert.equal(server.calls.length, after, "no reads after unmount");
});

await test("first run: fresh config, turn on, connected, a request appears, approve, bound", async () => {
  reset();
  server.onSet = enabled => { server.state.connector = { enabled, state: enabled ? "starting" : "off" }; };
  const m = await mount(40);
  assert.equal(stateLine(m.host).textContent, "Remote access is off.");
  await click(sw(m.host));
  assert.equal(stateLine(m.host).textContent, "Connecting to the website…");
  server.state.connector = { enabled: true, state: "connected" };
  await settle(80);
  assert.equal(stateLine(m.host).textContent, "Connected. Sign in on the website with Google, then approve the request here.");
  server.state.pending = [item(0, { check: "7310", at: Date.now() })];
  await settle(80);
  assert.equal(cards(m.host).length, 1);
  assert.match(cards(m.host)[0].textContent ?? "", /owner0@example\.test asked for owner access to Alpha workspace less than a minute ago\..*Code 7310/);
  await click(buttons(m.host, "Approve")[0]);
  assert.ok(boundLine(m.host));
  assert.match(boundLine(m.host)!.textContent ?? "", /^owner0@example\.test can use this Mac's chats from the website until /);
  assert.equal(document.activeElement, boundLine(m.host));
  await m.unmount();
});

const relayPart = (scope: ParentNode) => scope.querySelector<HTMLElement>('[data-remote="relay"]')!;
const input = (scope: ParentNode, name: string) => scope.querySelector<HTMLInputElement>(`input[name="${name}"]`);
async function type(scope: ParentNode, name: string, value: string) {
  const el = input(scope, name)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(scope: ParentNode) {
  await act(async () => { scope.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
}

await test("relay on this Mac: the first turn-on opens the form, focus on the address; Start sends the owner's values; the port and Google origin show", async () => {
  reset();
  const m = await mount(10_000);
  const part = relayPart(m.host);
  assert.equal(sw(part).getAttribute("aria-checked"), "false");
  assert.equal(part.querySelector(`label[for="${sw(part).id}"]`)?.textContent, "Run the relay on this Mac");
  await click(sw(part));
  assert.equal(sent("remote-local-set").length, 0, "nothing is sent before there are settings");
  // Whoever tried the switch above first was told to come here. That is over once the relay runs (task 1572).
  server.fail["remote-connector-set"] = { status: 409, error: "This LM has no relay yet." };
  await click(sw(m.host));
  assert.match(m.host.querySelector('[role="alert"]')?.textContent ?? "", /no relay yet/);
  input(part, "publicUrl").focus();
  assert.equal(document.activeElement, input(part, "publicUrl"));
  await type(part, "publicUrl", "https://lm.example.test");
  await type(part, "googleClientId", "1234-x.apps.googleusercontent.com");
  assert.ok(input(part, "ownerEmail"), "without a domain it asks for the owner's account");
  await type(part, "ownerEmail", "owner@example.com");
  await submit(part);
  assert.deepEqual(sent("remote-local-set"), [{ op: "remote-local-set", project: "alpha", enabled: true, publicUrl: "https://lm.example.test",
    host: "127.0.0.1", port: 8787, googleClientId: "1234-x.apps.googleusercontent.com", workspaceDomain: "", ownerEmail: "owner@example.com" }]);
  assert.equal(part.querySelector("form"), null, "the form closes");
  assert.equal(m.host.querySelector('[role="alert"]'), null, "no old refusal beside a relay that runs");
  assert.equal(sw(part).getAttribute("aria-checked"), "true");
  const text = part.querySelector("[data-remote=relay-details]")?.textContent ?? "";
  for (const shown of ["https://lm.example.test", "http://127.0.0.1:8787", "Authorized JavaScript origins", "owner@example.com and your teammates"]) assert.ok(text.includes(shown), shown);
  // Off, then on again: the saved settings start it at once.
  await click(sw(part));
  assert.deepEqual(sent("remote-local-set")[1], { op: "remote-local-set", project: "alpha", enabled: false });
  assert.equal(part.querySelector("[data-remote=relay-details]"), null);
  await click(sw(part));
  assert.equal(sent("remote-local-set").length, 3);
  assert.equal(part.querySelector("form"), null);
  await m.unmount();
});

await test("relay on this Mac: a domain hides the owner's account; a refusal keeps the form and its input; Cancel closes it", async () => {
  reset();
  const m = await mount(10_000);
  const part = relayPart(m.host);
  await click(sw(part));
  await type(part, "publicUrl", "https://lm.example.test/app");
  await type(part, "googleClientId", "1234-x.apps.googleusercontent.com");
  await type(part, "workspaceDomain", "example.test");
  assert.equal(input(part, "ownerEmail"), null);
  server.fail["remote-local-set"] = { status: 503, error: "The public URL must be an https address without a path, such as https://lm.example.com" };
  await submit(part);
  assert.match(part.querySelector('[role="alert"]')?.textContent ?? "", /https address without a path/);
  assert.equal(input(part, "publicUrl")?.value, "https://lm.example.test/app", "the input is kept");
  await click(buttons(part, "Cancel")[0]);
  assert.equal(part.querySelector("form"), null);
  assert.equal(part.querySelector('[role="alert"]'), null);
  assert.equal(sw(part).getAttribute("aria-checked"), "false");
  await m.unmount();
});

await test("relay on this Mac: an LM without the op shows the rest as before", async () => {
  reset();
  server.fail["remote-local"] = { status: 400, error: "Unknown operation." };
  const m = await mount(10_000);
  assert.equal(relayPart(m.host), null);
  assert.equal(stateLine(m.host).textContent, "Remote access is off.");
  assert.equal(m.host.querySelector('[role="alert"]'), null);
  await m.unmount();
});

globalThis.fetch = realFetch;
await GlobalRegistrator.unregister();
