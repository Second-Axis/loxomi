// #139 (owner, 2026-12-23: "I don't believe we are working on main, are we?"): the conversation header's
// branch pill shows the git branch the current chat's agent works on, as the host reports it, never the
// stream id "main", and the header has no Activity view menu. The real Conversation mounted with React in happy-dom (registered for this file only)
// against a fake host behind /api/factory. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Conversation } = await import("../app/conversation");
const { setChatScope } = await import("../lib/chat-memory");
type Detail = import("../lib/protocol").Detail;
type Session = import("../lib/protocol").Session;

let failures = 0, passes = 0;
let mounted: { unmount(): Promise<void> } | null = null;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await mounted?.unmount(); }
}
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

// The fake host: detail per session (changeable between polls), and an events stream that goes live at once.
const enc = new TextEncoder();
const details: Record<string, Detail> = {};
const merges: { session: string; stream?: string; confirm?: string }[] = [];
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const p = JSON.parse(String(init.body)) as { op: string; session: string; stream?: string; confirm?: string };
  if (p.op === "detail") return new Response(JSON.stringify(details[p.session]));
  if (p.op === "events") return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      init.signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
      c.enqueue(enc.encode(JSON.stringify({ type:"live" }) + "\n"));
    },
  }));
  if (p.op === "merge") { merges.push(p); return new Response(JSON.stringify({ mergeOk:false })); }
  return new Response(JSON.stringify({}));
}) as typeof fetch;

const detail = (over: Partial<Detail> = {}): Detail => ({ role:"owner", streams:[], questions:[], approvals:[], choice:"auto", ...over });
const session = (id: string): Session => ({ sessionId:id, running:false, role:"owner", events:0, members:1, streams:0 });
async function mount(id: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>
    <Conversation header={controls => <header>{controls}</header>} project="p_branch" session={session(id)} offline={false} refresh={() => {}}/>
  </UIProvider>));
  await settle();
  let isOpen = true;
  const view = {
    host,
    async unmount() {
      if (!isOpen) return;
      isOpen = false; mounted = null;
      await act(async () => root.unmount()); host.remove(); await settle();
    },
  };
  mounted = view;
  return view;
}

// What the closed pill shows, whether it carries the git-branch icon, and the open list.
const pill = (host: Element) => host.querySelector<HTMLButtonElement>('button[aria-label="Active stream"]')!;
const pillText = (host: Element) => clean(pill(host).textContent);
const pillIcon = (host: Element) => !!pill(host).querySelector("svg.lucide-git-branch");
async function openList(host: Element) {
  const trigger = pill(host);
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true })); });
  await settle();
  return [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
}
const closeList = () => act(async () => {
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape", bubbles:true }));
});

setChatScope("owner||p_branch");

await test("main chat on a branch: the pill shows the checked-out branch, not the stream id", async () => {
  details.s_dev = detail({ branch:"dev" });
  const v = await mount("s_dev");
  assert.equal(pillText(v.host), "dev");
  assert.ok(pillIcon(v.host), "a git branch carries the git-branch icon");
  assert.equal(pill(v.host).querySelector("span[title]")?.getAttribute("title"), "dev", "the full branch on hover");
  assert.doesNotMatch(pillText(v.host), /\bmain\b/);
  const plus = v.host.querySelector<HTMLButtonElement>('button[aria-label="Start branch"]')!;
  await act(async () => { plus.focus(); });
  await settle(450);
  const tips = [...document.querySelectorAll('[role="tooltip"]')].map(t => clean(t.textContent));
  assert.ok(tips.includes("Start a parallel task in its own worktree"), "the + tooltip: " + JSON.stringify(tips));
  await act(async () => { plus.blur(); });
  const items = await openList(v.host);
  assert.deepEqual(items.map(i => clean(i.textContent)), ["Main chatdev"], "the list names the main chat and its branch");
  await closeList();
});

await test("a side stream: the list labels each chat by task with its branch; selected, the pill shows sa/st_… and Merge names the target", async () => {
  details.s_side = detail({ branch:"dev", streams:[{ streamId:"st_abc123", running:false, queued:0, task:"Tidy the header", branch:"sa/st_abc123" }] });
  const v = await mount("s_side");
  assert.equal(pillText(v.host), "dev");
  const items = await openList(v.host);
  const rows = items.map(i => ({ label:clean(i.firstElementChild?.firstChild?.textContent), note:clean(i.querySelector(".text-xs")?.textContent) }));
  assert.deepEqual(rows, [{ label:"Main chat", note:"dev" }, { label:"Tidy the header", note:"sa/st_abc123" }]);
  await act(async () => { items[1]!.click(); });
  await settle(80);
  assert.equal(pillText(v.host), "sa/st_abc123");
  assert.ok(pillIcon(v.host));
  assert.equal(v.host.querySelector('button[aria-label="Start branch"]'), null, "the side stream offers Merge instead of +");
  const merge = [...v.host.querySelectorAll<HTMLButtonElement>("button")].find(b => clean(b.textContent) === "Merge")!;
  assert.ok(merge && !merge.disabled, "Merge is available on an idle side stream");
  await act(async () => { merge.click(); });
  await settle();
  const dialog = document.querySelector('[role="alertdialog"]')!;
  assert.ok(dialog, "the Merge confirmation opens");
  assert.match(clean(dialog.textContent), /Merge into dev\?/);
  assert.match(clean(dialog.textContent), /Merging sa\/st_abc123 into dev may commit and merge changes in this project\./);
  assert.doesNotMatch(clean(dialog.textContent), /into main/);
  await act(async () => { [...dialog.querySelectorAll("button")].find(b => clean(b.textContent) === "Cancel")!.click(); });
  await settle();
  assert.equal(merges.length, 0, "Cancel merges nothing");
});

await test("detached HEAD: the pill shows the short SHA", async () => {
  details.s_detached = detail({ branch:"5aea3d5" });
  const v = await mount("s_detached");
  assert.equal(pillText(v.host), "5aea3d5");
  assert.ok(pillIcon(v.host));
});

// #178 (owner, 2026-12-23: "always shows main chat. no matter what chat"): without a branch the pill says why,
// in secondary ink, and never shows the chat's name ("Main chat" or a task) as if it were the branch.
const tip = (host: Element) => pill(host).querySelector(".noBranch")?.getAttribute("title");
await test("a workspace that is not a repository: the pill says No git branch, never the chat's name", async () => {
  details.s_plain = detail({ branch:null, streams:[{ streamId:"st_plain", running:true, queued:0, task:"Draft notes", branch:null }] });
  const v = await mount("s_plain");
  assert.equal(pillText(v.host), "No git branch");
  assert.equal(tip(v.host), "This chat's agent works outside a git repository.");
  assert.ok(!pillIcon(v.host), "no git-branch icon without a branch");
  const items = await openList(v.host);
  const rows = items.map(i => ({ label:clean(i.firstElementChild?.firstChild?.textContent), note:clean(i.querySelector(".text-xs")?.textContent) }));
  assert.deepEqual(rows, [{ label:"Main chat", note:"no git branch" }, { label:"Draft notes", note:"no git branch · Working" }]);
  await act(async () => { items[1]!.click(); });
  await settle(80);
  assert.equal(pillText(v.host), "No git branch");
  assert.ok(!pillIcon(v.host));
});

await test("an older host that reports no branch: the pill says Branch unknown and that a restart brings it, never Main chat", async () => {
  details.s_old = detail({ streams:[{ streamId:"st_old", running:false, queued:0, task:"Old side task" }] });
  const v = await mount("s_old");
  assert.equal(pillText(v.host), "Branch unknown");
  assert.doesNotMatch(pillText(v.host), /Main chat/);
  assert.equal(tip(v.host), "This LM host doesn't report git branches yet. They appear after LM next restarts for an update.");
  assert.ok(!pillIcon(v.host));
  const items = await openList(v.host);
  const rows = items.map(i => ({ label:clean(i.firstElementChild?.firstChild?.textContent), note:clean(i.querySelector(".text-xs")?.textContent) }));
  assert.deepEqual(rows, [{ label:"Main chat", note:"branch unknown" }, { label:"Old side task", note:"branch unknown" }],
    "the list still switches chats and says the branch is unknown for each");
  await act(async () => { items[1]!.click(); });
  await settle(80);
  assert.equal(pillText(v.host), "Branch unknown");
});

await test("a worker chat whose agent moved into its own worktree: the pill shows that agent/* branch", async () => {
  details.s_worker = detail({ branch:"agent/worker-af43-task168" });
  const v = await mount("s_worker");
  assert.equal(pillText(v.host), "agent/worker-af43-task168");
  assert.ok(pillIcon(v.host));
  const items = await openList(v.host);
  assert.deepEqual(items.map(i => clean(i.querySelector(".text-xs")?.textContent)), ["agent/worker-af43-task168"]);
  await closeList();
});

await test("a branch change while the page is open shows on the next poll, within a few seconds", async () => {
  details.s_live = detail({ branch:"dev" });
  const v = await mount("s_live");
  assert.equal(pillText(v.host), "dev");
  details.s_live = detail({ branch:"feature/pill" });
  const t0 = Date.now();
  while (pillText(v.host) !== "feature/pill" && Date.now() - t0 < 5000) await settle(100);
  assert.equal(pillText(v.host), "feature/pill", "picked up within " + (Date.now() - t0) + "ms");
  assert.ok(Date.now() - t0 <= 4000, "within one 3 s poll: " + (Date.now() - t0) + "ms");
});

// #139 (owner, 2026-12-23): the Activity view menu (Compact / Messages / All events) is gone with its state. Every
// mode had given the same transcript since #1675; the header keeps the stream picker and its + or Merge only.
await test("the conversation header has no Activity view menu, only the stream picker and +", async () => {
  details.s_menu = detail({ branch:"dev" });
  const v = await mount("s_menu");
  const header = v.host.querySelector("header")!;
  assert.equal(header.querySelector('[aria-label="Activity view"]'), null, "no Activity view control");
  assert.doesNotMatch(clean(header.textContent), /Activity|Compact|All events|Messages/);
  const controls = [...header.querySelectorAll("button")].map(b => b.getAttribute("aria-label") ?? clean(b.textContent));
  assert.deepEqual(controls, ["Active stream", "Start branch"], "header controls: " + JSON.stringify(controls));
  // Opening the only picker lists conversations, never view modes.
  const items = await openList(v.host);
  assert.deepEqual(items.map(i => clean(i.firstElementChild?.firstChild?.textContent)), ["Main chat"]);
  await closeList();
});

await GlobalRegistrator.unregister();
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
