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
  assert.match(clean(document.getElementById(toggle().getAttribute("aria-describedby")!)!.textContent), /looks back at its last jobs .* This uses your accounts' limits\.$/);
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

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
