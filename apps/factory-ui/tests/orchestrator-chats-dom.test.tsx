// Task 865: every teammate has an Orchestrator chat of their own. The REAL Page in happy-dom, against a stub of the
// local /api/factory route: where the owner and a teammate land, which chat is pinned, the chat of someone who left,
// and who asked for a task on its card. Task 1336: only the owner opens the owner's Orchestrator, and a worker's chat
// says to the owner that teammates read it. Registers happy-dom's globals for this file only. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { TaskCard } = await import("../app/tasks/board");
const { decodeTask } = await import("../lib/tasks");

type Body = Record<string, unknown>;
const LEFT = "Riya left the project. This chat is kept to read.";
const worker = (name: string, label: string, extra: object = {}) => ({ name, label, agentId: "id-" + name, running: false, paused: false, description: "Coordinates",
  queued: 0, interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "builtin", ...extra });
const chat = (sessionId: string, role = "owner") => ({ sessionId, running: false, role, events: 1, members: 1, streams: 0 });
const directory = (you: string | null, rows: ReturnType<typeof worker>[]) => ({
  workers: rows.map((w) => w.name === you ? { ...w, you: true } : w), sessions: rows.map((w) => chat(w.agentId, you === "orchestrator" || !you ? "owner" : "driver")) });
const LEAD = worker("backend-lead", "Backend lead"), OWNERS = worker("orchestrator", "Orchestrator"), KABIRS = worker("orchestrator-kabir", "Orchestrator · Kabir");
const RIYAS = worker("orchestrator-riya", "Orchestrator · Riya", { description: LEFT, ended: true });
const host = { session: { mode: "owner" } as Body, directory: directory("orchestrator", [LEAD, OWNERS, KABIRS, RIYAS]) };
/** What the host answers for a chat it doesn't open to this person: packages/server OWNERS_CHAT. */
const CLOSED = "This is the owner's own chat with the Orchestrator. Only the owner can open it.";
let closed = "";
const calls: Body[] = [];
const enc = new TextEncoder(), line = (v: unknown) => enc.encode(JSON.stringify(v) + "\n");
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const body: Body = JSON.parse(init?.body ?? "{}");
  calls.push(body);
  if (closed && body.session === closed) return reply(403, { error: CLOSED, code: "owner_chat" });
  switch (body.op) {
    case "projects": return reply(200, [{ id: "p1", name: "Fixture" }]);
    case "session": return reply(200, host.session);
    case "directory": return reply(200, host.directory);
    case "detail": return reply(200, { role: host.session.mode === "owner" ? "owner" : "driver", streams: [{ streamId: "main", running: false, queued: 0, task: null }], questions: [], approvals: [], choice: null });
    case "events": return { ok: true, status: 200, body: new NativeStream<Uint8Array>({ start(c) {
      c.enqueue(line({ type: "event", event: { id: "e1", ts: "2026-12-24T10:00:00Z", kind: "message.agent", streamId: "main", sessionId: body.session, author: { kind: "agent", id: "a" }, payload: { text: "Said in " + body.session } } }));
      c.enqueue(line({ type: "live" }));
      if (body.session === "id-orchestrator") drop = () => c.close();
    } }) } as unknown as Response;
    default: return reply(404, { error: "Fixture: not answered." });
  }
}) as typeof fetch;

const settle = (ms = 40) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
let drop = () => {};
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200 && !check(); i++) await settle();
  assert.ok(check(), "timed out waiting for " + what);
}
let unmount: (() => Promise<void>) | undefined;
/** A new tab: nothing chosen yet. */
async function load(session: Body, rows: typeof host.directory) {
  await unmount?.();
  sessionStorage.clear(); localStorage.clear(); calls.length = 0;
  Object.assign(host, { session, directory: rows });
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el);
  await act(async () => root.render(<UIProvider><Page/></UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); el.remove(); };
  await until(() => calls.some((c) => c.op === "events"), "a chat to open");
  await settle();
}
const title = () => document.querySelector("main h1")?.textContent?.trim();
const opened = () => calls.filter((c) => c.op === "events").map((c) => c.session);
function lists() {
  const out: Record<string, string[]> = {};
  let at = "";
  for (const el of document.querySelectorAll("nav h2, nav .navItem .mantine-NavLink-label")) {
    if (el.tagName === "H2") out[at = el.firstChild!.textContent!.trim()] = [];
    else out[at]!.push(el.textContent!);
  }
  return out;
}
const row = (name: string) => [...document.querySelectorAll<HTMLElement>("nav button.navItem")].find((b) => b.querySelector(".mantine-NavLink-label")?.textContent === name)!;
async function test(name: string, check: () => Promise<void> | void) {
  await check();
  console.log("PASS", name);
}

await test("the owner opens LM in the owner's Orchestrator, which alone is pinned", async () => {
  await load({ mode: "owner" }, directory("orchestrator", [LEAD, KABIRS, OWNERS, RIYAS]));
  assert.equal(title(), "Orchestrator");
  assert.deepEqual(opened(), ["id-orchestrator"]);
  assert.deepEqual(lists(), { Pinned: ["Orchestrator"], Agents: ["Backend lead", "Orchestrator · Kabir", "Orchestrator · Riya"], Sessions: [] });
});
await test("the owner opens a teammate's chat and can write there", async () => {
  await act(async () => row("Orchestrator · Kabir").click());
  await until(() => title() === "Orchestrator · Kabir", "Kabir's chat");
  await until(() => document.querySelector("textarea")?.disabled === false, "a place to write");
});
await test("the chat of someone who left says so, and has no place to write, no agent to configure or pause", async () => {
  assert.match(row("Orchestrator · Riya").textContent!, /Ended$/);
  await act(async () => row("Orchestrator · Riya").click());
  await until(() => title() === "Orchestrator · Riya", "Riya's chat");
  await settle();
  assert.equal(document.querySelector("main textarea"), null);
  assert.ok([...document.querySelectorAll('main [role="status"]')].some((x) => x.textContent === LEFT));
  await act(async () => document.querySelector<HTMLElement>('button[aria-label="Agent details"]')!.click());
  await settle();
  assert.match(document.querySelector('[aria-label="Details"]')!.textContent!, /Orchestrator · Riya/);
  assert.doesNotMatch(document.querySelector('[aria-label="Details"]')!.textContent!, /Configure agent|Pause agent/);
});
await test("a teammate opens LM in their own Orchestrator, which alone is pinned", async () => {
  await load({ mode: "member", principal: "user:kabir", project: "p1" }, directory("orchestrator-kabir", [LEAD, KABIRS]));
  assert.equal(title(), "Orchestrator · Kabir");
  assert.deepEqual(opened(), ["id-orchestrator-kabir"]);
  assert.deepEqual(lists(), { Pinned: ["Orchestrator · Kabir"], Agents: ["Backend lead"], Sessions: [] });
});
await test("a teammate who has the owner's chat open when the host closes it is told so, and gets back to their own", async () => {
  // The host from before lists the owner's chat, and the teammate opens it.
  await load({ mode: "member", principal: "user:kabir", project: "p1" }, directory("orchestrator-kabir", [LEAD, OWNERS, KABIRS]));
  await act(async () => row("Orchestrator").click());
  await until(() => document.body.textContent!.includes("Said in id-orchestrator") && title() === "Orchestrator", "the owner's chat");
  // It closes: first the chat's own answers, then the list.
  closed = "id-orchestrator";
  await act(async () => drop());
  await until(() => [...document.querySelectorAll('main [role="alert"], main .notice')].some((x) => x.textContent!.includes(CLOSED)), "the host's sentence");
  assert.equal(document.querySelector<HTMLButtonElement>("main button.send")!.disabled, true, "nothing can be sent there");
  host.directory = directory("orchestrator-kabir", [LEAD, KABIRS]);
  await until(() => document.querySelector("main h2")?.textContent === "Session unavailable", "the empty view");
  assert.ok(!document.body.textContent!.includes("Said in id-orchestrator"), "nothing of the chat is left on the screen");
  await act(async () => [...document.querySelectorAll<HTMLElement>("main button")].find((b) => b.textContent === "Return to workspace")!.click());
  await until(() => title() === "Orchestrator · Kabir", "their own chat");
  assert.deepEqual(lists().Agents, ["Backend lead"]);
  closed = "";
});
await test("the owner reads in a worker's chat that teammates read it too, and nowhere without teammates", async () => {
  const NOTE = "Teammates can read this chat.", note = () => document.body.textContent!.includes(NOTE);
  const shared = { ...LEAD, shared: true };
  await load({ mode: "owner" }, directory("orchestrator", [shared, OWNERS, { ...KABIRS, shared: true } as typeof KABIRS]));
  assert.equal(note(), false, "the owner's own chat is theirs alone");
  await act(async () => row("Backend lead").click());
  await until(() => title() === "Backend lead" && note(), "the line under the message field");
  await load({ mode: "owner" }, directory("orchestrator", [LEAD, OWNERS]));
  await act(async () => row("Backend lead").click());
  await until(() => title() === "Backend lead" && document.querySelector("textarea")?.disabled === false, "the worker's chat");
  assert.equal(note(), false);
});
await test("on a host from before, everyone still opens the one Orchestrator", async () => {
  await load({ mode: "member", principal: "user:kabir", project: "p1" }, directory(null, [LEAD, OWNERS]));
  assert.deepEqual([title(), lists().Pinned], ["Orchestrator", ["Orchestrator"]]);
});
await test("a card says who asked, unless that is the viewer", async () => {
  await unmount?.(); unmount = undefined;
  const base = { id: 7, revision: 1, title: "Fix the page", assignee: "backend-lead", status: "queued", requester: { kind: "agent", id: "orchestrator-kabir" } };
  for (const [askedBy, shown] of [["Kabir", true], [undefined, false], ["  ", false]] as const) {
    const el = document.body.appendChild(document.createElement("div")), root = createRoot(el);
    await act(async () => root.render(<UIProvider><TaskCard task={decodeTask({ ...base, askedBy })!} open={() => {}}/></UIProvider>));
    assert.equal(el.textContent!.includes("Asked by Kabir"), shown);
    assert.equal(el.textContent!.includes("Asked by"), shown);
    await act(async () => root.unmount()); el.remove();
  }
});
await unmount?.();
await GlobalRegistrator.unregister();
process.exit(0);
