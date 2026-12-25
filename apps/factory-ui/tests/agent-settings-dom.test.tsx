// Task 702: the owner's "Maximum agents" in Settings, and the Queue's count and reasons, as the real components show them.
// happy-dom, registered for this file only, against a stub of /api/factory. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: AgentSettings } = await import("../app/agent-settings");
const { default: Board } = await import("../app/tasks/board");
const { pauseText } = await import("../lib/tasks");

let failures = 0, passes = 0;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await view?.unmount(); }
}
type Body = Record<string, unknown>;
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const calls: Body[] = [];
let settings: (b: Body) => Response, board: unknown;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const body: Body = JSON.parse(init?.body ?? "{}");
  calls.push(body);
  if (body.op === "agent-settings") return settings(body);
  if (body.op === "tasks") return reply(200, body.scope === "open" ? board : { tasks: [], next: null });
  return reply(404, { error: "Fixture: not answered." });
}) as typeof fetch;
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
let view: { host: HTMLElement; unmount(): Promise<void> } | undefined;
async function mount(node: React.ReactNode) {
  calls.length = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  await settle();
  view = { host, async unmount() { view = undefined; await act(async () => root.unmount()); host.remove(); } };
  return host;
}
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
async function type(input: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const ok = (over = {}) => ({ status: "ok", maxAgents: 999, defaultMaxAgents: 999, fixed: false, working: 9, ...over });

await test("the owner sees 999, types 3, saves, and the field shows what the host answered", async () => {
  let max = 999;
  settings = b => { if (b.maxAgents !== undefined) max = b.maxAgents as number; return reply(200, ok({ maxAgents: max })); };
  const host = await mount(<AgentSettings project="p1"/>);
  const input = host.querySelector("input")!, save = host.querySelector<HTMLButtonElement>("button[type=submit]")!;
  assert.equal(document.querySelector<HTMLLabelElement>("label")!.htmlFor, input.id);
  assert.deepEqual([clean(host.querySelector("label")!.textContent), input.value, save.disabled], ["Maximum agents", "999", true]);
  assert.match(clean(host.querySelector("h2")!.textContent), /9 agents working/);
  for (const bad of ["", "0", "2.5"]) {
    await type(input, bad);
    assert.equal(input.getAttribute("aria-invalid"), "true", bad);
    assert.match(clean(host.textContent), /Enter a whole number from 1 up\./);
    assert.equal(save.disabled, true);
  }
  await type(input, "3");
  assert.equal(input.getAttribute("aria-invalid"), null);
  await act(async () => save.click());
  await settle();
  assert.deepEqual(calls, [{ op: "agent-settings", project: "p1" }, { op: "agent-settings", project: "p1", maxAgents: 3 }]);
  assert.equal(host.querySelector("input")!.value, "3");
  assert.match(clean(host.querySelector("[role=status]")!.textContent), /^Saved\./);
});

await test("a refused save keeps what was typed and says that nothing was saved", async () => {
  settings = b => b.maxAgents === undefined ? reply(200, ok()) : reply(503, { error: "Agent host stopping." });
  const host = await mount(<AgentSettings project="p1"/>);
  await type(host.querySelector("input")!, "5");
  await act(async () => host.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
  await settle();
  assert.match(clean(host.querySelector("[role=alert]")!.textContent), /^Not saved\. Agent host stopping\./);
  assert.equal(host.querySelector("input")!.value, "5");
});

await test("a host with a fixed number, and a page that can't offer the setting yet, both say so", async () => {
  settings = () => reply(200, ok({ maxAgents: 4, fixed: true }));
  let host = await mount(<AgentSettings project="p1"/>);
  assert.equal(host.querySelector("input")!.disabled, true);
  assert.match(clean(host.textContent), /Fixed at 4 by --parallel-workers/);
  await view!.unmount();
  settings = () => reply(403, { error: "Not offered remotely." });
  host = await mount(<AgentSettings project="p1"/>);
  assert.equal(host.querySelector("input"), null);
  assert.match(clean(host.textContent), /can't be changed here yet/);
});

await test("Dreaming is a switch that saves at once, and says what it costs, why it waits and what went wrong", async () => {
  const none = await (async () => { settings = () => reply(200, ok()); return mount(<AgentSettings project="p1"/>); })();
  assert.equal(none.querySelector("[role=switch]"), null, "an older host can't do it");
  await view!.unmount();
  let dreaming: object = { on: false, today: 0, most: 12 };
  settings = b => {
    if (b.dreaming === false) return reply(503, { error: "Agent host stopping." });
    if (b.dreaming) dreaming = { on: true, today: 3, most: 12 };
    return reply(200, ok({ dreaming }));
  };
  let host = await mount(<AgentSettings project="p1"/>);
  const toggle = () => host.querySelector<HTMLButtonElement>("[role=switch]")!;
  assert.equal(clean(host.querySelector(`label[for="${toggle().id}"]`)!.textContent), "Dreaming");
  assert.match(clean(document.getElementById(toggle().getAttribute("aria-describedby")!)!.textContent), /^Idle agents get a short turn when something waits for them: .* At most one an hour, .* This uses your accounts' limits, but only while plenty is left\.$/);
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  assert.doesNotMatch(clean(host.textContent), /in the last 24 hours/);
  await act(async () => toggle().click());
  await settle();
  assert.deepEqual(calls.at(-1), { op: "agent-settings", project: "p1", dreaming: true });
  assert.equal(toggle().getAttribute("aria-checked"), "true");
  assert.match(clean(host.textContent), /3 of at most 12 in the last 24 hours, in all projects on this computer together\./);
  // Switching it off fails: it stays on, and the page says so.
  await act(async () => toggle().click());
  await settle();
  assert.equal(toggle().getAttribute("aria-checked"), "true");
  assert.match(clean(host.querySelector("[role=alert]")!.textContent), /^Not saved\. Agent host stopping\./);
  await view!.unmount();
  dreaming = { on: true, today: 0, most: 12, waits: "The account is 72% used. LM waits until it is below 50%." };
  host = await mount(<AgentSettings project="p1"/>);
  assert.match(clean(host.textContent), /Waiting\. The account is 72% used\. LM waits until it is below 50%\./);
  await view!.unmount();
  dreaming = { on: true, today: 1, most: 6, less: "LM can't see how much of the account is used, so agents stop at 6 dreams in 24 hours and don't dream while a limit is near." };
  host = await mount(<AgentSettings project="p1"/>);
  assert.match(clean(host.textContent), /1 of at most 6 in the last 24 hours, in all projects on this computer together\. LM can't see how much of the account is used, so agents stop at 6 dreams/);
});

await test("the owner keeps the Mac awake, and the page says what that can't do", async () => {
  await view?.unmount();
  let awake: object | undefined = { on: false, battery: false, holding: false };
  settings = b => {
    if (b.keepAwakeOnBattery) return reply(503, { error: "Agent host stopping." });
    if (b.keepAwake !== undefined) awake = { on: b.keepAwake, battery: false, holding: false, waits: "This Mac runs on battery now, so it may go to sleep." };
    return reply(200, ok({ awake }));
  };
  let host = await mount(<AgentSettings project="p1"/>);
  const switches = () => [...host.querySelectorAll<HTMLButtonElement>("[role=switch]")];
  const label = (s: HTMLElement) => clean(host.querySelector(`label[for="${s.id}"]`)!.textContent);
  assert.deepEqual(switches().map(s => [label(s), s.getAttribute("aria-checked")]), [["Keep this Mac awake while agents work", "false"]]);
  assert.match(clean(document.getElementById(switches()[0]!.getAttribute("aria-describedby")!)!.textContent), /all projects on the Mac .* Closing the lid still puts the Mac to sleep, unless it has power and an external display\./);
  await act(async () => switches()[0]!.click());
  await settle();
  assert.deepEqual(calls.at(-1), { op: "agent-settings", project: "p1", keepAwake: true });
  assert.deepEqual(switches().map(s => [label(s), s.getAttribute("aria-checked")]), [["Keep this Mac awake while agents work", "true"], ["Also on battery", "false"]]);
  assert.match(clean(host.textContent), /This Mac runs on battery now, so it may go to sleep\./);
  // The second choice fails: it stays off, and the page says so.
  await act(async () => switches()[1]!.click());
  await settle();
  assert.deepEqual(calls.at(-1), { op: "agent-settings", project: "p1", keepAwakeOnBattery: true });
  assert.equal(switches()[1]!.getAttribute("aria-checked"), "false");
  assert.match(clean(host.querySelector("[role=alert]")!.textContent), /^Not saved\. Agent host stopping\./);
  await view!.unmount();
  awake = { on: true, battery: true, holding: true };
  host = await mount(<AgentSettings project="p1"/>);
  assert.match(clean(host.textContent), /This project keeps the Mac awake now\./);
  await view!.unmount();
  awake = undefined;   // An older host, or not a Mac.
  host = await mount(<AgentSettings project="p1"/>);
  assert.equal(switches().length, 0);
  await view!.unmount();
});

await test("Dreaming says when the next turn is or why there is none, and has a switch for all projects", async () => {
  const at = Date.parse("2026-12-28T17:00:00Z"), time = (n: number) => clean(new Date(n).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
  let dreaming: Record<string, unknown> = { on: false, own: null, all: false, today: 1, most: 48, each: 12, next: at, jobs: { started: 3, finished: 2 } };
  settings = b => {
    if (b.dreamingAll !== undefined) dreaming = { ...dreaming, all: b.dreamingAll };
    if (b.dreaming !== undefined) dreaming = { ...dreaming, own: b.dreaming };
    dreaming = { ...dreaming, on: dreaming.own ?? dreaming.all };
    return reply(200, ok({ dreaming }));
  };
  const host = await mount(<AgentSettings project="p1"/>);
  const toggles = () => [...host.querySelectorAll<HTMLButtonElement>("[role=switch]")], shown = () => toggles().map(t => t.getAttribute("aria-checked"));
  const follow = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => clean(b.textContent) === "Follow all projects here");
  const press = async (button: HTMLButtonElement) => { await act(async () => button.click()); await settle(); };
  assert.deepEqual(toggles().map(t => clean(host.querySelector(`label[for="${t.id}"]`)!.textContent)), ["Dreaming", "Dreaming in all projects"]);
  assert.match(clean(host.textContent), /new ones too\. This project follows it\./);
  assert.equal(follow(), undefined);
  // Switched on for all, this project follows.
  await press(toggles()[1]!);
  assert.deepEqual([calls.at(-1), shown()], [{ op: "agent-settings", project: "p1", dreamingAll: true }, ["true", "true"]]);
  assert.ok(clean(host.textContent).includes("Next turn: " + time(at) + ", or earlier if something new waits for an agent."));
  assert.match(clean(host.textContent), /1 turn in the last 24 hours, at most 12 for each agent\./);
  assert.match(clean(host.textContent), /Jobs that agents started by themselves in the last 24 hours: 3\. Finished: 2\./);
  // Its own choice counts before that, until it follows again.
  await press(toggles()[0]!);
  assert.deepEqual([calls.at(-1), shown()], [{ op: "agent-settings", project: "p1", dreaming: false }, ["false", "true"]]);
  assert.match(clean(host.textContent), /This project has its own choice\./);
  dreaming = { ...dreaming, next: undefined, waits: "What is left on your account “Work” is for real work: it is 63% used, after 40% of its week.", since: at - 3600_000, until: at };
  await press(follow()!);
  assert.deepEqual([calls.at(-1), shown(), follow()], [{ op: "agent-settings", project: "p1", dreaming: null }, ["true", "true"], undefined]);
  assert.ok(clean(host.textContent).includes("No turns now, since " + time(at - 3600_000) + ". What is left on your account “Work” is for real work: it is 63% used, after 40% of its week. That ends around " + time(at) + "."));
});

const task = (id: number, more: object = {}) => ({ id, revision: 1, title: "Job " + id, status: "queued", assignee: null,
  requester: { kind: "agent", id: "orchestrator" }, urgency: "normal", tags: [], parent: null, children: [], related: [],
  createdAt: "2026-12-23T00:00:00.000Z", updatedAt: "2026-12-23T00:00:00.000Z", titleSource: "explicit", ...more });
await test("the Queue says how many agents work, how many jobs wait, and on each card why", async () => {
  const why = "Waiting for room on this Mac: memory 93% used.";
  board = { viewer: { role: "owner", canCreate: true, canEdit: true }, workers: [], agents: { working: 12, max: 999 },
    tasks: [task(1, { waiting: why }), task(2, { waiting: why }), task(3, { status: "in_progress", assignee: "worker-1", active: true })] };
  const host = await mount(<Board project="p1" factory="f"/>);
  assert.equal(clean(host.querySelector("[data-agents-working]")!.textContent), "12 agents working · 2 jobs wait to start");
  const card = host.querySelector<HTMLElement>('[data-task-card="1"]')!;
  assert.match(clean(card.textContent), /Waiting for room on this Mac: memory 93% used\./);
  // Screen readers get it too, although the card has its own label.
  assert.ok(card.getAttribute("aria-describedby")!.split(" ").some(id => clean(document.getElementById(id)?.textContent) === why));
  assert.doesNotMatch(clean(host.querySelector('[data-task-card="3"]')!.textContent), /Waiting/);
});

await test("a failed measurement is said above the board, and an older host shows neither count nor reason", async () => {
  const problem = "LM can't measure this Mac's memory, so a job starts only while fewer than 2 agents work.";
  board = { viewer: { role: "owner", canCreate: true }, workers: [], agents: { working: 1, max: 999, problem }, tasks: [task(1)] };
  let host = await mount(<Board project="p1" factory="f"/>);
  assert.ok([...host.querySelectorAll('[data-slot="alert"]')].some(a => clean(a.textContent) === problem));
  assert.equal(clean(host.querySelector("[data-agents-working]")!.textContent), "1 agent working");
  await view!.unmount();
  board = { viewer: { role: "owner", canCreate: true }, workers: [], tasks: [task(1)] };
  host = await mount(<Board project="p1" factory="f"/>);
  assert.equal(host.querySelector("[data-agents-working]"), null);
});

await test("the Queue says in one line per pause when the Mac slept", async () => {
  await view?.unmount();
  const at = (h: number, m: number, days = 0) => { const d = new Date(); d.setDate(d.getDate() - days); d.setHours(h, m, 0, 0); return d.getTime(); };
  const now = at(23, 0), time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  assert.equal(pauseText({ from: at(12, 31), to: at(13, 26) }, now), `The Mac was asleep from ${time(at(12, 31))} to ${time(at(13, 26))}. Agents were paused in that time.`);
  const night = pauseText({ from: at(22, 0, 1), to: at(7, 30) }, now), weekday = (ms: number) => new Date(ms).toLocaleDateString([], { weekday: "short" });
  assert.ok(night.includes("from " + weekday(at(22, 0, 1))) && night.includes("to " + weekday(at(7, 30))), night);
  const paused = [{ from: at(12, 31), to: at(13, 26) }, { from: "x", to: 5 }, { from: at(14, 0), to: at(14, 20) }];
  board = { viewer: { role: "owner", canCreate: true }, workers: [], agents: { working: 0, max: 999, paused }, tasks: [task(1)] };
  let host = await mount(<Board project="p1" factory="f"/>);
  assert.equal(host.querySelectorAll("[data-paused]").length, 2);
  assert.match(clean(host.querySelector("[data-paused]")!.textContent), /The Mac was asleep from .* Agents were paused in that time\./);
  await view!.unmount();
  board = { viewer: { role: "owner", canCreate: true }, workers: [], agents: { working: 0, max: 999, paused: [] }, tasks: [task(1)] };
  host = await mount(<Board project="p1" factory="f"/>);
  assert.equal(host.querySelector("[data-paused]"), null);
});

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
