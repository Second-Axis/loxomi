// #1886 (r8/r10): the workspace and chat a tab had open come back after a reload (lib/remember.ts,
// page.tsx's two choices). The REAL Page in happy-dom, driven through its own controls (the Workspace
// picker, the session list), against a stub of the local /api/factory route. A "reload" unmounts the
// page and mounts a new one; this tab's sessionStorage is all that carries over. Cases: same account,
// a different account, a removed workspace, a stale chat, and what's kept. A page title or the
// "Session unavailable" state that shows even for one commit is recorded by a MutationObserver.
// Out of scope: appearance; the hosted reload in a fresh process is packages/remote hosted-remember.
// Registers happy-dom's globals for this file only. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { forgetChoices } = await import("../lib/remember");

type Body = Record<string, unknown>;
const worker = (agentId: string) => ({ name: "orchestrator", agentId, running: false, paused: false, description: "Fixture orchestrator",
  queued: 0, interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "builtin" });
const chat = (sessionId: string) => ({ sessionId, running: false, role: "owner", events: 1, members: 1, streams: 0 });
const OWNER = { mode: "owner" };
const MEMBER = { mode: "member", principal: "user:member@example.test", project: "p1" };
const host = {
  projects: [{ id: "p1", name: "Fixture one" }, { id: "p2", name: "Fixture two" }],
  session: OWNER as Body,
  directory: {
    p1: { workers: [worker("orch-p1")], sessions: [chat("orch-p1"), chat("sess-p1-alpha")] },
    p2: { workers: [worker("orch-p2")], sessions: [chat("orch-p2"), chat("sess-p2-bravo"), chat("sess-p2-delta")] },
  } as Record<string, { workers: unknown[]; sessions: { sessionId: string }[] }>,
};
const calls: Body[] = [];
const enc = new TextEncoder();
const line = (v: unknown) => enc.encode(JSON.stringify(v) + "\n");
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const body: Body = JSON.parse(init?.body ?? "{}");
  calls.push(body);
  switch (body.op) {
    case "projects": return reply(200, host.projects);
    case "session": return reply(200, host.session);
    case "directory": return host.directory[String(body.project)] ? reply(200, host.directory[String(body.project)]) : reply(404, { error: "Fixture: no such project." });
    case "detail": return reply(200, { role: "owner", streams: [{ streamId: "main", running: false, queued: 0, task: null }], questions: [], approvals: [], choice: null });
    case "events": {
      const session = String(body.session);
      const event = { id: "e-" + session, sessionId: session, ts: "2026-01-01T00:00:00.000Z", kind: "message.agent",
        author: { kind: "agent", id: "main" }, payload: session + " history." };
      return { ok: true, status: 200, body: new NativeStream<Uint8Array>({ start(c) {
        if (!body.after) c.enqueue(line({ type: "event", event }));
        c.enqueue(line({ type: "live" }));
      } }) } as unknown as Response;
    }
    default: return reply(404, { error: "Fixture: not answered." });
  }
}) as typeof fetch;

const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 60 && !check(); i++) await settle(50);
  assert.ok(check(), "timed out waiting for " + what);
}
let page: { host: HTMLElement; titles: string[]; unavailable: boolean; unmount(): Promise<void> } | undefined;
// One page load. Every <h1> shown, in order, and whether "Session unavailable" ever rendered.
async function load() {
  await page?.unmount();
  calls.length = 0;
  const el = document.createElement("div");
  document.body.append(el);
  const view = { host: el, titles: [] as string[], unavailable: false, async unmount() {} };
  const watch = new MutationObserver(() => {
    const h = el.querySelector("main h1")?.textContent?.trim();
    if (h && view.titles[view.titles.length - 1] !== h) view.titles.push(h);
    if (el.textContent?.includes("Session unavailable")) view.unavailable = true;
  });
  watch.observe(el, { subtree: true, childList: true, characterData: true });
  const root = createRoot(el);
  await act(async () => root.render(<UIProvider><Page/></UIProvider>));
  view.unmount = async () => { watch.disconnect(); await act(async () => root.unmount()); el.remove(); };
  page = view;
  await until(() => !!el.querySelector("main h1") && calls.some(c => c.op === "events"), "a chat to open");
  await settle();
  return view;
}
const opened = () => calls.filter(c => c.op === "events").map(c => String(c.session));
const title = () => page!.host.querySelector("main h1")?.textContent?.trim();
const kept = () => Object.fromEntries(Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!)
  .filter(k => k.startsWith("loxomi.remember.")).map(k => [k, sessionStorage.getItem(k)]));
async function press(target: Element, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })); });
  await settle();
}
async function pickWorkspace(name: string) {
  const trigger = page!.host.querySelector<HTMLElement>('button.picker[aria-label="Workspace"]')!;
  trigger.focus();
  await press(trigger, "Enter");
  for (let i = 0; i < 4 && document.activeElement?.textContent?.trim() !== name; i++) await press(document.activeElement!, "ArrowDown");
  assert.equal(document.activeElement?.textContent?.trim(), name);
  await press(document.activeElement!, "Enter");
  await until(() => title() === "orchestrator" && opened().includes("orch-p2"), "the workspace to open");
}
async function openChat(label: string) {
  // A session-list entry's text also has its event count, so match the entry's own label.
  const button = [...page!.host.querySelectorAll("nav button")].find(b => b.querySelector(".mantine-NavLink-label")?.textContent?.trim() === label);
  assert.ok(button, "no " + label + " in the session list");
  await act(async () => { button.click(); });
  await until(() => title() === label, label + " to open");
}
async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}

await test("first visit: the defaults (first workspace, Orchestrator), and nothing is kept before a choice", async () => {
  sessionStorage.clear();
  const view = await load();
  assert.equal(title(), "orchestrator");
  assert.deepEqual(opened(), ["orch-p1"]);
  assert.deepEqual(kept(), {});
  assert.equal(view.unavailable, false);
});

await test("same account: the workspace and chat chosen before a reload open again, without opening the defaults first", async () => {
  await pickWorkspace("Fixture two");
  await openChat("Session p2-bravo");
  const saved = Object.entries(kept());
  assert.equal(saved.length, 2, "one workspace id and one chat id");
  assert.deepEqual(saved.map(([, v]) => v).sort(), ["p2", "sess-p2-bravo"], "ids only");
  for (const [k] of saved) assert.match(k, /^loxomi\.remember\.[a-z0-9]+\.[a-z0-9]+\.(workspace|chat\.p2)$/, "no identity in the key name");
  const view = await load();
  assert.equal(title(), "Session p2-bravo");
  assert.deepEqual(opened(), ["sess-p2-bravo"], "only the restored chat's history was requested");
  // The workspace's own name while its directory loads, then the chat: nothing else, not for one commit.
  assert.deepEqual(view.titles, ["Fixture two", "Session p2-bravo"], "no other chat or workspace was shown first");
  assert.ok(calls.filter(c => c.op === "directory").every(c => c.project === "p2"), "the first workspace was never loaded");
  assert.ok(view.host.textContent?.includes("sess-p2-bravo history."));
});

await test("a choice made after the reload is kept too, and Orchestrator chosen again is what comes back", async () => {
  await openChat("Session p2-delta");
  await load();
  assert.equal(title(), "Session p2-delta");
  await openChat("orchestrator");
  const view = await load();
  assert.equal(title(), "orchestrator");
  assert.deepEqual(view.titles, ["Fixture two", "orchestrator"]);
});

await test("stale chat: a saved id the directory no longer lists opens the default, never \"Session unavailable\"", async () => {
  await openChat("Session p2-bravo");
  host.directory.p2.sessions = host.directory.p2.sessions.filter(s => s.sessionId !== "sess-p2-bravo");
  const view = await load();
  assert.equal(title(), "orchestrator");
  assert.deepEqual(opened(), ["orch-p2"], "the workspace is still Fixture two; its default chat opens");
  assert.equal(view.unavailable, false);
  assert.deepEqual(view.titles, ["Fixture two", "orchestrator"]);
});

await test("removed workspace: a saved workspace no longer in projects opens the first one, and nothing of it is requested", async () => {
  host.directory.p2.sessions.push(chat("sess-p2-bravo"));
  await load();
  assert.equal(title(), "Session p2-bravo", "listed again, the saved chat is offered again");
  host.projects = host.projects.filter(p => p.id !== "p2");
  const view = await load();
  assert.equal(title(), "orchestrator");
  assert.deepEqual(opened(), ["orch-p1"]);
  assert.ok(calls.every(c => c.project !== "p2"), "no request names the removed workspace");
  assert.deepEqual(view.titles, ["Fixture one", "orchestrator"]);
  host.projects = [{ id: "p1", name: "Fixture one" }, { id: "p2", name: "Fixture two" }];
});

await test("a different account on the same tab (a teammate): the owner's saved chat is neither restored nor requested", async () => {
  const before = kept();
  host.session = MEMBER;
  await page?.unmount();
  calls.length = 0;
  const el = document.createElement("div");
  document.body.append(el);
  const titles: string[] = [];
  const watch = new MutationObserver(() => { const h = el.querySelector("h1")?.textContent?.trim(); if (h) titles.push(h); });
  watch.observe(el, { subtree: true, childList: true, characterData: true });
  const root = createRoot(el);
  await act(async () => root.render(<UIProvider><Page/></UIProvider>));
  await settle(400);
  assert.ok(calls.some(c => c.op === "session"));
  // They start on their own workspace's default chat (task 317), not on the one the owner left open in this tab.
  assert.ok(calls.filter(c => c.op !== "session" && c.op !== "projects").every(c => c.project === "p1"), "only their own workspace is asked for");
  assert.ok(!titles.some(t => /Session p/.test(t)), "the owner's saved chat never shows");
  assert.deepEqual(kept(), before, "the member wrote nothing and read nothing");
  watch.disconnect();
  await act(async () => root.unmount());
  el.remove();
  page = undefined;
  host.session = OWNER;
});

await test("forgetChoices (hosted sign-in ended) drops only this tab's saved choices; the next load starts from the defaults", async () => {
  sessionStorage.setItem("unrelated.key", "stays");
  forgetChoices();
  assert.deepEqual(kept(), {});
  assert.equal(sessionStorage.getItem("unrelated.key"), "stays");
  const view = await load();
  assert.equal(title(), "orchestrator");
  assert.deepEqual(opened(), ["orch-p1"]);
  assert.deepEqual(view.titles, ["Fixture one", "orchestrator"]);
  await page?.unmount();
  sessionStorage.clear();
});

await test("desktop window address: ?project= opens that workspace first, ahead of the saved one, and follows a new choice", async () => {
  sessionStorage.clear();
  history.replaceState(null, "", "/?project=p2");
  let view = await load();
  assert.equal(title(), "orchestrator");
  assert.deepEqual(opened(), ["orch-p2"]);
  assert.ok(calls.filter(c => c.op === "directory").every(c => c.project === "p2"), "the first workspace was never loaded");
  assert.deepEqual(view.titles, ["Fixture two", "orchestrator"]);
  // A saved choice for p1 doesn't override the address; picking p1 in the page moves the address to p1.
  history.replaceState(null, "", "/");
  view = await load();
  assert.deepEqual(opened(), ["orch-p1"], "a plain address keeps the old default");
  history.replaceState(null, "", "/?project=p2&x=1");
  await load();
  assert.deepEqual(opened(), ["orch-p2"]);
  const trigger = page!.host.querySelector<HTMLElement>('button.picker[aria-label="Workspace"]')!;
  trigger.focus();
  await press(trigger, "Enter");
  for (let i = 0; i < 4 && document.activeElement?.textContent?.trim() !== "Fixture one"; i++) await press(document.activeElement!, "ArrowUp");
  await press(document.activeElement!, "Enter");
  await until(() => opened().includes("orch-p1"), "Fixture one to open");
  assert.equal(location.search, "?project=p1&x=1", "only the project parameter changed");
  await load();
  assert.deepEqual(opened(), ["orch-p1"], "a reload stays on the new choice");
  // An unknown id in the address falls back to the first workspace, as a stale saved id does.
  history.replaceState(null, "", "/?project=gone");
  sessionStorage.clear();
  await load();
  assert.deepEqual(opened(), ["orch-p1"]);
  await page?.unmount();
  history.replaceState(null, "", "/");
  sessionStorage.clear();
});

await test("a plain tab's address never gains a project parameter", async () => {
  history.replaceState(null, "", "/");
  await load();
  await pickWorkspace("Fixture two");
  assert.equal(location.search, "");
  await page?.unmount();
  sessionStorage.clear();
});

await GlobalRegistrator.unregister();
process.exit(0);
