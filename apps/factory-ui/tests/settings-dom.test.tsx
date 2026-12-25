// #1496 (M2, for #772): the Settings family on shadcn parts, in happy-dom (#1321's test-only DOM). Every
// Select is driven from the keyboard in its real screen: it opens, arrows pick, Escape closes, focus
// returns, and a value changes once. The Role Select inside the Add teammate Dialog leaves the Dialog
// open; CopyButton announces Copied or Couldn't copy. Out of scope: appearance and layout. Registers
// happy-dom's globals for this file only. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
process.env.TZ = "UTC";

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Teammates } = await import("../app/teammates");
const { default: TeamJob } = await import("../app/team-job");
const { default: Settings } = await import("../app/settings");
const { team } = await import("../lib/settings");
type Team = ReturnType<typeof team>;

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  return {
    host,
    async render(next: React.ReactNode) { await act(async () => root.render(<UIProvider>{next}</UIProvider>)); },
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}
// Radix moves focus in effects and timers, and positions popper content asynchronously.
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function press(target: Element, key: string) {
  const code = key === " " ? "Space" : key;
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true })); });
  await settle();
}
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
const active = () => document.activeElement as HTMLElement | null;
const bySlot = (slot: string) => document.querySelector<HTMLElement>(`[data-slot="${slot}"]`);
const listbox = () => document.querySelector<HTMLElement>('[role="listbox"]');
const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll<HTMLElement>("button")].find(b => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
// A Select's trigger by its visible label (Label htmlFor → trigger id) or its aria-label.
function combobox(scope: ParentNode, name: string) {
  const label = [...scope.querySelectorAll("label")].find(l => l.textContent === name);
  const trigger = label ? document.getElementById(label.htmlFor) : scope.querySelector<HTMLElement>(`[role="combobox"][aria-label="${name}"]`);
  assert.ok(trigger && trigger.getAttribute("role") === "combobox", "combobox " + name);
  return trigger as HTMLElement;
}
const shown = (trigger: HTMLElement) => trigger.querySelector('[data-slot="select-value"]')?.textContent;

// Keyboard only: Enter opens it with focus on the current option (when there is one), the arrows move toward
// `option`, Enter picks and closes, and focus is back on the trigger.
async function pick(trigger: HTMLElement, option: string) {
  const empty = trigger.hasAttribute("data-placeholder");
  trigger.focus();
  await press(trigger, "Enter");
  assert.ok(listbox(), "Enter opens it");
  if (!empty) assert.equal(active()?.getAttribute("aria-selected"), "true", "focus starts on the current option");
  assert.ok(listbox()!.contains(active()), "focus is in the list");
  const options = [...listbox()!.querySelectorAll('[role="option"]')].map(o => o.textContent);
  const key = options.indexOf(option) < options.indexOf(active()?.textContent ?? "") ? "ArrowUp" : "ArrowDown";
  for (let n = 0; n < options.length && active()?.textContent !== option; n++) await press(active()!, key);
  assert.equal(active()?.textContent, option, key + " reaches " + option);
  await press(active()!, "Enter");
  assert.equal(listbox(), null, "Enter picks and closes");
  assert.equal(active(), trigger, "focus is back on the trigger");
}
// ArrowDown opens it too; Escape closes it without a change and returns focus.
async function escape(trigger: HTMLElement) {
  trigger.focus();
  await press(trigger, "ArrowDown");
  assert.ok(listbox(), "ArrowDown opens it");
  await press(active()!, "Escape");
  assert.equal(listbox(), null, "Escape closes it");
  assert.equal(active(), trigger, "focus is back on the trigger");
}

const view = (role: "owner" | "admin" | "user", extra: Record<string, unknown> = {}) => team({
  factory: "synthetic-factory", viewer: { principal: role === "user" ? "user:mira" : "user:owner", role },
  settings: { capacity: "team", revision: 7 },
  members: [{ principal: "user:owner", role: "owner", status: "active" }, { principal: "user:mira", role: "user", status: "active" }],
  subscriptions: [], credentials: [], models: [], accounts: [], canAdd: {},
  agents: [{ name: "planner", description: "Plans" }, { name: "reviewer", description: "Reviews" }],
  ...extra,
});
const PERSONAL = "Personal · each person's jobs use only their own sign-ins. Team jobs are off.";
const TEAM = "Team · team jobs run on the requester's own connected accounts, then on accounts shared with the team.";

await test("Capacity Select (owner): Escape changes nothing; picking Personal writes once; the current value writes nothing", async () => {
  const writes: Record<string, unknown>[] = [];
  const mutate = async (_key: string, params: Record<string, unknown>) => { writes.push(params); return undefined; };
  const page = await mount(<Teammates view={view("owner")} factory="synthetic-factory" pending={null} mutate={mutate as never} refresh={() => {}}/>);
  const trigger = combobox(page.host, "How team jobs get capacity");
  assert.equal(shown(trigger), TEAM);
  await escape(trigger);
  assert.deepEqual(writes, []);
  await pick(trigger, PERSONAL);
  assert.deepEqual(writes, [{ op: "capacity", capacity: "personal", revision: 7 }], "one write for one change");
  await pick(trigger, TEAM);
  assert.equal(writes.length, 1, "the current value again writes nothing");
  await page.unmount();
});

await test("Teammate role Select (admin row, aria-label): Escape changes nothing; Admin writes once", async () => {
  const writes: Record<string, unknown>[] = [];
  const mutate = async (_key: string, params: Record<string, unknown>) => { writes.push(params); return undefined; };
  const page = await mount(<Teammates view={view("admin")} factory="synthetic-factory" pending={null} mutate={mutate as never} refresh={() => {}}/>);
  const trigger = combobox(page.host, "Role for mira");
  assert.equal(shown(trigger), "Member");
  await escape(trigger);
  await pick(trigger, "Admin");
  assert.deepEqual(writes, [{ op: "member-set", member: "mira", role: "admin" }]);
  await pick(trigger, "Member");
  assert.equal(writes.length, 1, "the current role again writes nothing");
  await page.unmount();
});

await test("Add teammate Dialog: Escape in its Role Select and picking a role keep the Dialog open; a bad name marks the field; Escape then closes the Dialog", async () => {
  const writes: Record<string, unknown>[] = [];
  const mutate = async (_key: string, params: Record<string, unknown>) => { writes.push(params); return { enrollmentToken: "SYNTH-CODE-0001" }; };
  const page = await mount(<Teammates view={view("admin")} factory="synthetic-factory" pending={null} mutate={mutate as never} refresh={() => {}}/>);
  const opener = button(page.host, "Add teammate")!;
  opener.focus();
  await click(opener);
  const dialog = bySlot("dialog-content")!;
  assert.ok(dialog, "the Dialog is open");
  // Before anyone is added: what their agents' work can reach on this Mac.
  assert.match(dialog.textContent!, /read and change every file in it, also files Git ignores.*Code they change runs on that Mac.*read keys that other programs there keep.*only people you would trust/s);
  const role = combobox(dialog, "Role");
  await escape(role);
  assert.ok(bySlot("dialog-content"), "Escape in the open Select left the Dialog open");
  await pick(role, "Admin · also manage teammates");
  assert.ok(bySlot("dialog-content"), "picking a role left the Dialog open");
  assert.equal(shown(role), "Admin · also manage teammates");

  // A name that fails the check: the field is invalid and described by the alert.
  const input = dialog.querySelector<HTMLInputElement>('input[name="member"]')!;
  assert.equal(input.maxLength, 254);
  input.value = "not a name";
  await click(button(dialog, "Add teammate")!);
  const alert = dialog.querySelector('[role="alert"]')!;
  assert.match(alert.textContent ?? "", /Use a user name such as alex/);
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.ok(input.getAttribute("aria-describedby")!.split(" ").includes(alert.id), "the field points to the error");
  assert.deepEqual(writes, []);

  input.value = "riya";
  await click(button(dialog, "Add teammate")!);
  assert.deepEqual(writes, [{ op: "member-set", member: "riya", role: "admin" }], "the picked role is sent once");
  assert.match(bySlot("dialog-content")!.textContent ?? "", /Give this enrollment code to riya privately/);
  await press(active() ?? bySlot("dialog-content")!, "Escape");
  assert.equal(bySlot("dialog-content"), null, "Escape closes the Dialog");
  await page.unmount();
});

await test("CopyButton on the enrollment code: Copied when the clipboard takes it, Couldn't copy when it's missing or refuses; the code is never logged or put in the button", async () => {
  const token = "SYNTH-CODE-0002";
  const page = await mount(<Teammates view={view("admin")} factory="synthetic-factory" pending={null} refresh={() => {}}
    mutate={(async () => ({ enrollmentToken: token })) as never}/>);
  await click(button(page.host, "Add teammate")!);
  const dialog = bySlot("dialog-content")!;
  dialog.querySelector<HTMLInputElement>('input[name="member"]')!.value = "riya";
  await click(button(dialog, "Add teammate")!);
  const code = bySlot("dialog-content")!.querySelector('[aria-label="Enrollment code"]')!;
  assert.equal(code.textContent, token);
  const copy = button(bySlot("dialog-content")!, "Copy")!;
  const live = () => copy.querySelector('[aria-live="polite"]')!.textContent;

  const logged: string[] = [];
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of ["log", "info", "warn", "error"] as const) console[k] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => value });
  const copied: string[] = [];
  try {
    setClipboard({ writeText: async (text: string) => { copied.push(text); } });
    await click(copy);
    assert.equal(live(), "Copied");
    assert.deepEqual(copied, [token], "the clipboard got the code");
    setClipboard(undefined);
    await click(copy);
    assert.equal(live(), "Couldn't copy", "no clipboard API");
    setClipboard({ writeText: async () => { throw new Error("denied"); } });
    await click(copy);
    assert.equal(live(), "Couldn't copy", "the clipboard refused");
    assert.equal(code.textContent, token, "the code stays visible to select");
  } finally {
    Object.assign(console, original);
  }
  assert.ok(!logged.some(line => line.includes(token)), "the code is never logged");
  assert.ok(!copy.textContent!.includes(token), "the button never echoes the code");
  await page.unmount();
});

await test("the message for a new person has the download, the address to sign in with and the code (task 993)", async () => {
  const { encodeInvite, decodeInvite } = await import("../lib/team/invite");
  const invite = { page: "https://factory.acme.com", workspace: "a".repeat(64), code: "SYNTH-CODE-0003", email: "riya@example.com" };
  let answer: Record<string, unknown> = { enrollmentToken: invite.code, invite: encodeInvite(invite) };
  const page = await mount(<Teammates view={view("owner")} factory="atlas" pending={null} refresh={() => {}} mutate={(async () => answer) as never}/>);
  const add = async (who: string) => {
    await click(button(page.host, "Add teammate")!);
    bySlot("dialog-content")!.querySelector<HTMLInputElement>('input[name="member"]')!.value = who;
    await click(button(bySlot("dialog-content")!, "Add teammate")!);
    return bySlot("dialog-content")!;
  };
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, get: () => ({ writeText: async (text: string) => { copied.push(text); } }) });
  let dialog = await add("riya@example.com");
  const message = dialog.querySelector('[aria-label="Message for riya@example.com"]')!.textContent!;
  assert.match(message, /Join atlas in LM.*https:\/\/github\.com\/\S+\/releases\/latest.*Join a Team.*Google as riya@example\.com/s);
  assert.deepEqual(decodeInvite(message), invite, "LM.app reads the code out of the whole message");
  assert.equal(dialog.querySelector('[aria-label="Enrollment code"]'), null, "one code to send, not two");
  await click(button(dialog, "Copy")!);
  assert.deepEqual(copied, [message]);
  await click(button(dialog, "Done")!);

  await page.unmount();
});

await test("while something is missing, the owner reads that first, and the plain code says what it is good for (task 1572)", async () => {
  const token = "SYNTH-CODE-0004", riya = "riya@example.com";
  let answer: Record<string, unknown> = {};
  const sent: Record<string, unknown>[] = [];
  const page = await mount(<><Teammates view={view("owner")} factory="atlas" pending={null} refresh={() => {}}
    mutate={(async (_key: string, params: Record<string, unknown>) => { sent.push(params); return answer; }) as never}/><section id="remote-access"><button role="switch">Remote</button></section></>);
  const add = async (who: string, more: object) => {
    answer = { enrollmentToken: token, ...more };
    if (!bySlot("dialog-content")) await click(button(page.host, "Add teammate")!);
    bySlot("dialog-content")!.querySelector<HTMLInputElement>('input[name="member"]')!.value = who;
    await click(button(bySlot("dialog-content")!, "Add teammate")!);
    const dialog = bySlot("dialog-content")!, text = dialog.textContent!;
    assert.doesNotMatch(text, /Give this/, "nobody is told to pass on a code that doesn't work elsewhere");
    assert.doesNotMatch(dialog.querySelector('[data-missing]')!.className + dialog.querySelector('[data-missing]')!.innerHTML, /text-xs/, "in normal size");
    return dialog;
  };
  const code = (dialog: Element) => dialog.querySelector('[aria-label="Enrollment code"]')?.textContent;
  const inOrder = (dialog: Element, ...words: string[]) => {
    const text = dialog.textContent!, at = words.map(w => text.indexOf(w));
    assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1]!)), words.join(" < ") + " in: " + text);
  };

  // Remote access is off: the state of every new project.
  let dialog = await add(riya, { inviteProblem: "remote_off" });
  inOrder(dialog, "can't join from their own Mac yet", "Remote access is off", "Turn on Remote access", "how to set it up", "New sign-in code");
  assert.match(dialog.querySelector("a")!.href, /docs\/REMOTE-HOSTING\.md$/);
  assert.equal(code(dialog), undefined, "no code to send by mistake");
  await click(button(dialog, "Show a code for this Mac")!);
  assert.equal(code(bySlot("dialog-content")!), token, "whoever uses it on this Mac still gets it");
  inOrder(bySlot("dialog-content")!, "can't join from their own Mac yet", "only on this Mac", "Sign in as a member", token);
  await click(button(bySlot("dialog-content")!, "Go to Remote access")!);
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  assert.equal(bySlot("dialog-content"), null);
  assert.equal(document.activeElement, document.querySelector("#remote-access [role=switch]"), "the switch has the focus, not the button that opened the dialog");

  // On, but for another project: "turn it on" would be wrong, because the switch is on.
  dialog = await add(riya, { inviteProblem: "remote_off", elsewhere: true });
  inOrder(dialog, "can't join from their own Mac yet", "isn't on for this project", "off and on again", "New sign-in code");
  await click(button(dialog, "Done")!);

  // No Google sign-in for LM.app: a browser on their own Mac takes the code already.
  dialog = await add(riya, { inviteProblem: "not_set_up", page: "https://lm.example.com" });
  inOrder(dialog, "can't join in LM on their own Mac yet", "Google sign-in for LM.app", "New sign-in code", "https://lm.example.com", token);
  assert.match(dialog.querySelector("a")!.href, /docs\/REMOTE-HOSTING\.md#joining-from-lmapp$/);
  await click(button(dialog, "Done")!);
  dialog = await add(riya, { inviteProblem: "not_set_up" });
  inOrder(dialog, "Google sign-in for LM.app", "your team's page", token);
  await click(button(dialog, "Done")!);

  // A name instead of an address: back to the form.
  dialog = await add("riya", { inviteProblem: "no_email" });
  inOrder(dialog, "can't join from their own Mac", "Google email address", "Remove riya");
  assert.equal(code(dialog), undefined);
  await click(button(dialog, "Add their email address")!);
  assert.ok(bySlot("dialog-content")!.querySelector('input[name="member"]'), "the form again");
  sent.length = 0;
  answer = { enrollmentToken: token, inviteProblem: "remote_off" };
  await add(riya, { inviteProblem: "remote_off" });
  assert.deepEqual(sent, [{ op: "member-set", member: riya, role: "user" }]);
  await page.unmount();
});

await test("Agent Select (team job): Escape changes nothing; a chosen agent that leaves empties the field with a note and blocks Run job, never retargets; it comes back restored; another pick sends once", async () => {
  const writes: Record<string, unknown>[] = [];
  const mutate = async (_key: string, params: Record<string, unknown>) => { writes.push(params); return { accepted: true }; };
  const element = (v: Team) => <TeamJob view={v} factory="synthetic-factory" pending={null} mutate={mutate as never} refresh={() => {}}/>;
  const both = view("user"), plannerOnly = view("user", { agents: [{ name: "planner", description: "Plans" }] });
  const page = await mount(element(both));
  const agent = () => combobox(page.host, "Agent");
  const task = () => page.host.querySelector("textarea")!;
  const run = () => button(page.host, "Run job") as HTMLButtonElement;
  const note = () => document.getElementById(agent().id + "-error")!;
  assert.equal(shown(agent()), "planner · Plans", "the first agent is the default");
  await escape(agent());
  await pick(agent(), "reviewer · Reviews");
  assert.equal(task().required, true);
  assert.equal(task().getAttribute("aria-describedby"), page.host.querySelector("label[for='" + task().id + "'] + p")!.id, "the Task field is described by its hint");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(task(), "Check the release notes");
    task().dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(run().disabled, false);
  assert.equal(agent().hasAttribute("aria-invalid"), false);
  assert.equal(note().textContent, "", "no note while the choice is listed");

  // The next team read no longer lists reviewer: empty field with its placeholder, an inline note it points to,
  // Run job off, the task kept. Never planner.
  await page.render(element(plannerOnly));
  assert.ok(agent().hasAttribute("data-placeholder"));
  assert.equal(shown(agent()), "Choose an agent");
  assert.equal(note().textContent, "reviewer is no longer available. Choose another agent.");
  assert.equal(note().getAttribute("aria-live"), "polite");
  assert.equal(agent().getAttribute("aria-invalid"), "true");
  assert.ok(agent().getAttribute("aria-describedby")!.split(" ").includes(note().id), "the field points to the note");
  assert.equal(run().disabled, true, "Run job waits for a listed agent");
  assert.equal(task().value, "Check the release notes", "the typed task stays");
  await act(async () => { page.host.querySelector("form")!.requestSubmit(); });
  await settle();
  assert.deepEqual(writes, [], "nothing is sent, not even by submitting the form");

  // reviewer comes back before another pick: restored, note gone.
  await page.render(element(both));
  assert.equal(shown(agent()), "reviewer · Reviews", "the same agent coming back is restored");
  assert.equal(note().textContent, "");
  assert.equal(agent().hasAttribute("aria-invalid"), false);
  assert.equal(run().disabled, false);

  // Gone again; this time the person picks planner: Run job sends once, to planner.
  await page.render(element(plannerOnly));
  assert.equal(run().disabled, true);
  await pick(agent(), "planner · Plans");
  assert.equal(note().textContent, "", "a listed pick clears the note");
  assert.equal(run().disabled, false);
  await click(run());
  assert.deepEqual(writes, [{ op: "job", agent: "planner", text: "Check the release notes" }], "one send, to the agent picked");
  await page.unmount();
});

await test("Factory Select (Settings shell): Escape changes nothing; picking another Factory loads it once", async () => {
  // #1867: each Factory visit is one explicit open (open: true, from Accounts) plus passive reads (?passive=1). "Loads"
  // counts opens; `reads` is every team read, so "nothing" means no read of any kind.
  const reads: string[] = [], opens: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const p = JSON.parse(String(init.body)) as { op: string; factory?: string; open?: true; passive?: true };
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (p.op === "factories") return reply({ status: "ok", factories: [{ id: "alpha-factory", role: "owner" }, { id: "beta-factory", role: "owner" }] });
    if (p.op === "team") { reads.push(p.factory!); if (p.open === true) opens.push(p.factory!); return reply({ ...view("owner"), factory: p.factory }); }
    return reply({ error: "Unexpected request." });
  }) as typeof fetch;
  try {
    const page = await mount(<Settings project="synthetic-project" workspace="Synthetic"/>);
    await settle(80);
    const trigger = combobox(page.host, "Factory");
    assert.equal(shown(trigger), "alpha-factory");
    assert.deepEqual(opens, ["alpha-factory"]);
    assert.deepEqual([...new Set(reads)], ["alpha-factory"]);
    let count = reads.length;
    await escape(trigger);
    assert.equal(reads.length, count, "Escape loads nothing");
    await pick(trigger, "beta-factory");
    await settle(80);
    assert.equal(shown(combobox(page.host, "Factory")), "beta-factory");
    assert.deepEqual(opens, ["alpha-factory", "beta-factory"], "one load for one change");
    assert.ok(reads.slice(count).every(f => f === "beta-factory"), "only the new Factory is read");
    count = reads.length;
    await pick(combobox(page.host, "Factory"), "beta-factory");
    await settle(80);
    assert.equal(reads.length, count, "the current Factory again loads nothing");
    await page.unmount();
  } finally {
    globalThis.fetch = realFetch;
  }
});

await GlobalRegistrator.unregister();
