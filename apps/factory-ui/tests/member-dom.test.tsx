// #1462 (M4, for #772): member sign-in and member home in happy-dom. Typing and show/hide, Enter,
// the announced refusal, the Settings | Queue keyboard path and the sign-out status. The host is a
// stub for fetch, so every rpc stays local and pending until a test answers it. Out of scope:
// appearance and what a screen reader actually says. Registers happy-dom's globals for this file
// only. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// A synthetic origin: next/image (the header mark in MemberApp) resolves its src against the page URL.
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: MemberApp, MemberHome, MemberHomeView, SignIn } = await import("../app/member");
const { rpc } = await import("../lib/client");

type Call = { body: Record<string, unknown>; headers?: Record<string, string>; answer(status: number, body: unknown): Promise<void> };
const calls: Call[] = [];
globalThis.fetch = ((_url: unknown, init?: { body?: string; headers?: Record<string, string> }) => new Promise(resolve => {
  calls.push({
    body: JSON.parse(init?.body ?? "{}"), headers: init?.headers,
    async answer(status, body) {
      await act(async () => { resolve({ ok: status < 400, status, json: async () => body } as Response); });
      await settle();
    },
  });
})) as typeof fetch;
const ops = (op: string) => calls.filter(call => call.body.op === op);

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  await settle();
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
// Radix moves roving focus in a timeout; React commits state in act.
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function press(target: Element, key: string) {
  const code = key === " " ? "Space" : key;
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true })); });
  await settle();
}
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
async function type(input: HTMLInputElement, text: string) {
  input.focus();
  await act(async () => { input.value = text; input.dispatchEvent(new Event("input", { bubbles: true })); });
}
// happy-dom has no implicit submission. This applies the HTML rule: an Enter keydown in a field that
// nothing prevented clicks the form's default button (its first submit button) unless it is disabled.
async function enter(input: HTMLInputElement) {
  const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(event); });
  const button = input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!event.defaultPrevented && button && !button.disabled) await click(button);
  else await settle();
}
const active = () => document.activeElement;
const alerts = (host: Element) => [...host.querySelectorAll<HTMLElement>('[role="alert"]')];
const project = { id: "w1", name: "Alpha" };

function signIn(host: HTMLElement) {
  const input = host.querySelector<HTMLInputElement>('input[name="code"]')!;
  return {
    input,
    toggle: host.querySelector<HTMLButtonElement>(`button[aria-controls="${input.id}"]`)!,
    submit: host.querySelector<HTMLButtonElement>('button[type="submit"]')!,
  };
}

// The toggle's icon, by lucide's class: eye while hidden, eye-off while shown. Always aria-hidden.
const icon = (toggle: Element) => {
  const svg = toggle.querySelector("svg");
  assert.equal(svg?.getAttribute("aria-hidden"), "true");
  return (svg?.getAttribute("class") ?? "").match(/lucide-(eye-off|eye)\b/)?.[1];
};

await test("Code field: typing then show/hide keeps the value; the name stays Show password while aria-pressed and the icon change; a pointer press keeps focus in the field, a keyboard press keeps it on the toggle", async () => {
  const view = await mount(<SignIn project={project} done={() => {}}/>);
  const { input, toggle } = signIn(view.host);
  assert.ok(input.id && toggle, "the toggle controls the field by id");
  assert.equal(view.host.querySelector(`label[for="${input.id}"]`)?.textContent, "Enrollment code *");
  assert.equal(toggle.tabIndex, 0, "the toggle is reachable with Tab");
  await type(input, "AB12-CD34");
  assert.equal(input.type, "password");
  assert.equal(icon(toggle), "eye");

  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => { toggle.dispatchEvent(down); });
  assert.equal(down.defaultPrevented, true, "a pointer press doesn't take focus from the field");
  await click(toggle);
  assert.equal(input.type, "text");
  assert.equal(input.value, "AB12-CD34");
  assert.equal(active(), input);
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(toggle.getAttribute("aria-label"), "Show password", "the name never changes; aria-pressed carries the state");
  assert.equal(icon(toggle), "eye-off");

  toggle.focus();
  await click(toggle); // Enter or Space on a focused button activates it with a click
  assert.equal(input.type, "password");
  assert.equal(input.value, "AB12-CD34");
  assert.equal(active(), toggle);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.equal(toggle.getAttribute("aria-label"), "Show password");
  assert.equal(icon(toggle), "eye");
  assert.equal(calls.length, 0, "show/hide never submits");
  await view.unmount();
});

await test("Enter submits the trimmed code once and clears the field at once; Signing in… is disabled until the host answers; success calls done", async () => {
  calls.length = 0;
  let done = 0;
  const view = await mount(<SignIn project={project} done={() => done++}/>);
  const { input, submit } = signIn(view.host);
  await type(input, "   ");
  await enter(input);
  assert.equal(ops("sign-in").length, 0, "a blank code is never sent");

  await type(input, "  AB12-CD34 ");
  await enter(input);
  assert.equal(ops("sign-in").length, 1);
  assert.deepEqual(ops("sign-in")[0].body, { op: "sign-in", project: "w1", enrollmentToken: "AB12-CD34" });
  assert.equal(input.value, "", "the code leaves the field on submit");
  assert.equal(submit.disabled, true);
  assert.equal(submit.textContent, "Signing in…");
  assert.equal(input.disabled, false);
  assert.equal(active(), input);

  await ops("sign-in")[0].answer(200, { mode: "member", key: "page-half" });
  assert.equal(done, 1);
  // The page keeps its half of the sign-in and sends it with everything after (task 551).
  assert.equal(localStorage.getItem("lxf_key"), "page-half");
  void rpc({ op: "directory" });
  await settle();
  assert.deepEqual([ops("sign-in")[0].headers!["X-Factory-Key"], ops("directory")[0].headers!["X-Factory-Key"]], [undefined, "page-half"]);
  localStorage.removeItem("lxf_key");
  assert.equal(submit.disabled, false);
  assert.equal(submit.textContent, "Sign in");
  assert.equal(alerts(view.host).length, 0);
  await view.unmount();
});

await test("A refused code is announced in one role=alert; focus stays in the field, which takes the next code; the next attempt replaces the message", async () => {
  calls.length = 0;
  let done = 0;
  const view = await mount(<SignIn project={project} done={() => done++}/>);
  const { input, submit } = signIn(view.host);
  assert.equal(alerts(view.host).length, 0);
  await type(input, "OLD-CODE");
  await enter(input);
  await ops("sign-in")[0].answer(401, { error: "Enrollment refused", code: "enrollment_invalid" });
  const [refused] = alerts(view.host);
  assert.equal(alerts(view.host).length, 1);
  assert.match(refused.textContent ?? "", /^That code wasn't accepted\. It may have been used or replaced by a newer one\./);
  assert.equal(refused.getAttribute("data-slot"), "alert");
  assert.equal(active(), input, "focus stays in the field");
  assert.equal(input.disabled, false);
  assert.equal(submit.disabled, false);
  assert.equal(done, 0);

  await type(input, "NEXT-CODE");
  await enter(input);
  assert.equal(alerts(view.host).length, 0, "a new attempt clears the old message");
  assert.equal(ops("sign-in")[1].body.enrollmentToken, "NEXT-CODE");
  await ops("sign-in")[1].answer(429, { error: "slow down" });
  assert.equal(alerts(view.host).length, 1);
  assert.equal(alerts(view.host)[0].textContent, "Too many attempts. Wait a minute, then try again.");
  assert.equal(active(), input);
  await view.unmount();
});

function memberView(host: HTMLElement) {
  const group = host.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Member view"]')!;
  const [settings, queue] = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  return { group, settings, queue, checked: () => [settings, queue].map(item => item.getAttribute("aria-checked")) };
}
// Radix roving focus: the group is the one tab stop until an item has focus, and focusing it
// (Tab) moves focus to the checked item.
async function tabInto(group: HTMLElement) {
  assert.equal(group.tabIndex, 0, "Tab reaches the group");
  await act(async () => { group.focus(); });
  await settle();
}

await test("Member view: Tab lands on the checked item without changing it; arrow keys select the item they move to and wrap; a press selects; pressing the active item keeps it", async () => {
  calls.length = 0;
  const view = await mount(<MemberHome project="alpha" workspace="Alpha"/>);
  const { group, settings, queue, checked } = memberView(view.host);
  const showing = () => /Loading the queue/.test(view.host.textContent ?? "") ? "queue"
    : /Loading Factory/.test(view.host.textContent ?? "") ? "settings" : "none";
  assert.deepEqual([settings.textContent, queue.textContent], ["Settings", "Queue"]);
  assert.deepEqual(checked(), ["true", "false"]);
  assert.deepEqual([settings.tabIndex, queue.tabIndex], [-1, -1], "the items wait for the group to hand over focus");
  assert.equal(showing(), "settings");

  await tabInto(group);
  assert.equal(active(), settings, "Tab lands on the checked item");
  assert.deepEqual(checked(), ["true", "false"]);
  assert.equal(settings.tabIndex, 0);

  await press(settings, "ArrowRight");
  assert.equal(active(), queue);
  assert.deepEqual(checked(), ["false", "true"], "ArrowRight selects Queue");
  assert.equal(showing(), "queue", "and switches the view");
  assert.deepEqual([settings.tabIndex, queue.tabIndex], [-1, 0]);
  await press(queue, "ArrowRight");
  assert.equal(active(), settings, "ArrowRight wraps");
  assert.deepEqual(checked(), ["true", "false"]);
  assert.equal(showing(), "settings");
  await press(settings, "ArrowLeft");
  assert.equal(active(), queue, "ArrowLeft wraps");
  assert.deepEqual(checked(), ["false", "true"]);
  assert.equal(showing(), "queue");
  await press(queue, "ArrowLeft");
  assert.equal(active(), settings, "ArrowLeft goes back to Settings");
  assert.deepEqual(checked(), ["true", "false"]);
  assert.equal(showing(), "settings");

  await click(settings); // Enter or Space on the focused item activates it with a click
  assert.deepEqual(checked(), ["true", "false"], "pressing the active item never clears it");
  assert.equal(showing(), "settings");
  await act(async () => { queue.focus(); }); // a pointer press in Chrome: focus first (selects), then the click
  await click(queue);
  assert.deepEqual(checked(), ["false", "true"], "the click after the focus doesn't clear the choice");
  assert.equal(showing(), "queue");
  await click(settings); // a pointer press without focus (Safari doesn't focus buttons on click)
  assert.deepEqual(checked(), ["true", "false"]);
  assert.equal(showing(), "settings");
  await view.unmount();

  const chosen: string[] = [];
  const onQueue = await mount(<MemberHomeView project="alpha" workspace="Alpha" view="queue" onView={next => chosen.push(next)}/>);
  const fresh = memberView(onQueue.host);
  await tabInto(fresh.group);
  assert.equal(active(), fresh.queue, "with Queue checked, Tab lands on Queue");
  assert.ok(chosen.every(next => next === "queue"), "landing there never picks the other view");
  await onQueue.unmount();
});

await test("Sign out shows a Signing out… status while the host answers, then refreshes once", async () => {
  calls.length = 0;
  let refreshed = 0;
  const view = await mount(<MemberApp session={{ mode: "member", principal: "user:riya@example.com", project: "w1" }}
    projects={[{ id: "w1", name: "Alpha" } as never]} refresh={() => refreshed++}/>);
  const out = [...view.host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Sign out")!;
  const status = () => [...view.host.querySelectorAll('[role="status"]')].find(node => node.textContent === "Signing out…");
  assert.equal(status(), undefined);
  await click(out);
  assert.equal(ops("sign-out").length, 1);
  assert.ok(status(), "a live status names what is happening");
  assert.equal(status()!.querySelector("svg")?.getAttribute("aria-hidden"), "true");
  assert.equal(out.disabled, true);
  await ops("sign-out")[0].answer(200, {});
  assert.equal(status(), undefined);
  assert.equal(refreshed, 1);
  await view.unmount();
});

await GlobalRegistrator.unregister();
assert.equal(typeof (globalThis as { document?: unknown }).document, "undefined");
console.log("PASS happy-dom globals registered only for this file and removed at the end");
