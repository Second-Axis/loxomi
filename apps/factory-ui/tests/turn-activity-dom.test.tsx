// The running turn's line in a DOM (#1851; frontend-lead #1903 r5): the real Timeline mounted with React in
// happy-dom (registered for this file only). The line is ONE element, replaced in place: the same DOM node
// shows "Thinking…", a call, "Thinking…" and the next call, while the reply renders as its own message.
// It goes on completion, and a chat or stream switch (a remount, as conversation.tsx keys it) starts from
// the new chat's own events. Out of scope: appearance. Synthetic events only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Timeline } = await import("../app/timeline");
const { streamActivity, MIN_CALL_MS } = await import("../lib/activity");
type Entry = import("../lib/protocol").Entry;

let failures = 0, passes = 0;
let mounted: { unmount(): Promise<void> } | null = null;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await mounted?.unmount(); }
}
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

let seq = 0;
const ev = (session: string, kind: string, payload: unknown, stream?: string): Entry => ({ sessionId:session, id:session + "_" + String(++seq).padStart(4, "0"),
  ts:new Date(Date.UTC(2026, 11, 13, 10, 0, seq % 60)).toISOString(), kind, payload,
  author:kind === "message.user" ? { kind:"user", id:"aakash" } : { kind:"agent", id:"main" }, ...(stream ? { streamId:stream } : {}) } as Entry);

type Props = { session: string; stream?: string; entries: Entry[]; running: boolean; live?: boolean };
function View({ session, stream = "main", entries, running, live = true }: Props) {
  return <UIProvider>
    <Timeline key={session + "/" + stream} activity={streamActivity(entries, session, stream)} running={running}
      act={async () => undefined} live={live} target="Loxomi" reason=""/>
  </UIProvider>;
}
async function mount(props: Props) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<View {...props}/>));
  await settle();
  let open = true;
  const view = {
    host,
    async update(next: Props) { await act(async () => root.render(<View {...next}/>)); await settle(); },
    async unmount() {
      if (!open) return;
      open = false; mounted = null;
      await act(async () => root.unmount()); host.remove(); await settle();
    },
  };
  mounted = view;
  return view;
}
const lines = (host: Element) => [...host.querySelectorAll<HTMLElement>("p.turnActivity")];
const visible = (el: HTMLElement) => el.querySelector(".turnActivityText")!.textContent;
const spoken = (el: HTMLElement) => el.querySelector(".sr-only")!.textContent;

await test("the same element: Thinking… → A's call → Thinking… → B's name, the reply separate, gone after turn.completed", async () => {
  const s = "sA";
  const entries: Entry[] = [ev(s, "message.user", "Check the release")];
  const view = await mount({ session:s, entries, running:true });
  const [line] = lines(view.host);
  assert.ok(line, "a line from the first render");
  assert.equal(visible(line!), "Thinking…");
  assert.equal(line!.getAttribute("role"), "status");
  assert.equal(line!.getAttribute("aria-live"), "polite");
  assert.equal(spoken(line!), "Thinking…", "announced once mounted");
  const step = async (event: Entry, want: string, wait = 0) => {
    entries.push(event);
    await view.update({ session:s, entries:[...entries], running:true });
    if (wait) await settle(wait);
    assert.equal(lines(view.host).length, 1, want + ": one line");
    assert.ok(lines(view.host)[0] === line, want + ": the same DOM node, replaced in place");
    assert.equal(visible(line!), want);
  };
  await step(ev(s, "message.thinking", null), "Thinking…");
  await step(ev(s, "tool.call", { tool:"read", callId:"a", intent:"Checking configuration", input:{ path:"/etc/app" } }), "Read · Checking configuration");
  assert.equal(spoken(line!), "Read · Checking configuration", "each call is announced, without a debounce");
  await step(ev(s, "tool.result", { callId:"a", output:"config ok" }), "Read · Checking configuration");
  await settle(MIN_CALL_MS + 50);
  assert.equal(visible(line!), "Thinking…", "after the call's minimum display, back to Thinking…");
  assert.equal(spoken(line!), "Read · Checking configuration", "a return to Thinking… isn't read again");
  await step(ev(s, "tool.call", { tool:"mcp__github__get_pr", callId:"b", input:{ number:7 } }), "Get pr");
  await step(ev(s, "message.agent", "The release is ready."), "Get pr");
  const reply = [...view.host.querySelectorAll("article.agent")].find(a => a.textContent?.includes("The release is ready."));
  assert.ok(reply, "the reply is its own message");
  assert.ok(!line!.contains(reply!) && !reply!.contains(line!));
  assert.ok(reply!.compareDocumentPosition(line!) & Node.DOCUMENT_POSITION_FOLLOWING, "the line follows the turn's last row");
  assert.doesNotMatch(view.host.innerHTML, /\/etc\/app|config ok|"number"/, "no input or output anywhere");
  entries.push(ev(s, "turn.completed", { stopReason:"end_turn" }));
  await view.update({ session:s, entries:[...entries], running:true });
  assert.equal(lines(view.host).length, 0, "gone at once after turn.completed, though running is still true");
  assert.ok(!line!.isConnected);
});

await test("inside the transcript, in normal flow: not fixed, sticky or anchored to the composer", async () => {
  const s = "sF";
  const view = await mount({ session:s, entries:[ev(s, "message.user", "Go"), ev(s, "tool.call", { tool:"bash", callId:"x", intent:"Running tests" })], running:true });
  const [line] = lines(view.host);
  const paper = view.host.querySelector(".timeline .scroll .paper");
  assert.ok(paper?.contains(line!), "inside the transcript's paper, in the scrolling viewport");
  assert.equal(paper!.lastElementChild, line, "the last thing in the transcript");
  for (const el of [line!, ...line!.querySelectorAll("*")]) {
    assert.equal(el.getAttribute("style"), null);
    assert.equal(el.getAttribute("tabindex"), null);
    assert.equal(el.querySelector("button,a,details,summary,svg,[aria-expanded]"), null);
  }
  assert.equal(line!.querySelector(".turnActivityText")!.getAttribute("title"), "Bash · Running tests", "the full text in a title");
  assert.ok(line!.querySelector(".turnActivityText")!.classList.contains("truncate"), "one line with an ellipsis");
});

await test("a chat switch mid-turn clears it; the new chat shows only its own state", async () => {
  const a = [ev("sX", "message.user", "Deploy"), ev("sX", "tool.call", { tool:"deploy", callId:"d", intent:"Deploying staging" })];
  const view = await mount({ session:"sX", entries:a, running:true });
  const first = lines(view.host)[0]!;
  assert.equal(visible(first), "Deploy · Deploying staging");
  // B: idle and finished. The same store holds both chats' events; only B's are read.
  const b = [ev("sY", "message.user", "Hi"), ev("sY", "message.agent", "Hello"), ev("sY", "turn.completed", { stopReason:"end_turn" })];
  await view.update({ session:"sY", entries:[...a, ...b], running:false });
  assert.equal(lines(view.host).length, 0, "B is idle: no line");
  assert.ok(!first.isConnected, "A's line is gone with A's view");
  assert.doesNotMatch(view.host.textContent ?? "", /Deploying staging/);
  // C: running with no events yet.
  await view.update({ session:"sZ", entries:[...a, ...b], running:true });
  assert.deepEqual(lines(view.host).map(visible), ["Thinking…"]);
  // A stream switch in the same chat: the branch's own call, never main's.
  const branch = [ev("sX", "message.user", "Fix it", "fix"), ev("sX", "tool.call", { tool:"edit", callId:"e", intent:"Editing the test" }, "fix")];
  await view.update({ session:"sX", stream:"fix", entries:[...a, ...branch], running:true });
  assert.deepEqual(lines(view.host).map(visible), ["Edit · Editing the test"]);
});

await test("a failed turn keeps its Alert and the line goes; a reload of the finished turn has no line", async () => {
  const s = "sE";
  const turn = [ev(s, "message.user", "Summarize"), ev(s, "tool.call", { tool:"read", callId:"r", intent:"Reading the changelog" })];
  const view = await mount({ session:s, entries:turn, running:true });
  assert.equal(lines(view.host).length, 1);
  const failed = [...turn, ev(s, "turn.completed", { stopReason:"error", error:"No account can run this turn." })];
  await view.update({ session:s, entries:failed, running:true });
  assert.equal(lines(view.host).length, 0);
  assert.match(view.host.querySelector('[data-slot="alert"]')?.textContent ?? "", /Turn failed\s*No account can run this turn\./);
  await view.unmount();
  const reload = await mount({ session:s, entries:failed, running:false });
  assert.equal(lines(reload.host).length, 0);
  assert.equal(reload.host.querySelectorAll('[data-slot="alert"]').length, 1);
});

await GlobalRegistrator.unregister();
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
console.log("PASS happy-dom globals registered only for this file and removed at the end");
