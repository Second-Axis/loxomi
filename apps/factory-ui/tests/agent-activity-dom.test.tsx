// #2653: the running turn's line for a turn this chat's events don't show (a Queue-started turn), from the
// agent's #2320 activity. The real Conversation (useLedger, usePoll, Timeline) mounted with React in happy-dom
// (registered for this file only) against a fake /api/factory; each re-render with a new worker row is a
// directory poll. Checked: each tool category's fixed phrase, Thinking… with no tool, no line while waiting,
// idle or offline, the turn's end, a chat switch, a turn the events show keeping its own line, an older poll
// ignored, and private text in any other row field never rendering. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Conversation } = await import("../app/conversation");
const { setChatScope } = await import("../lib/chat-memory");
type Entry = import("../lib/protocol").Entry;
type Worker = import("../lib/protocol").Worker;
type AgentActivity = import("../lib/protocol").AgentActivity;
type Session = import("../lib/protocol").Session;

let failures = 0, passes = 0;
let mounted: { unmount(): Promise<void> } | null = null;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await mounted?.unmount(); }
}
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

const SENTINEL = ["SENTINEL_WAKE_INPUT_71a", "SENTINEL_ROW_TASK_2b8", "SENTINEL_ROW_INTENT_93c", "SENTINEL_ROW_PATH_e05"];
let seq = 0;
const ev = (session: string, kind: string, payload: unknown, extra: Partial<Entry> = {}): Entry => ({
  sessionId:session, id:session + "_" + String(++seq).padStart(5, "0"), ts:new Date(Date.UTC(2026, 11, 14, 19, 0, 0, seq)).toISOString(), kind, payload,
  author:kind === "message.user" ? { kind:"user", id:"owner" } : { kind:"agent", id:"main" }, ...extra } as Entry);
// A Queue wake's turn: the host marks it internal, and admit() drops all of it.
const wake = (session: string): Entry[] => [
  ev(session, "message.user", SENTINEL[0], { author:{ kind:"queue", id:"factory" }, internal:true }),
  ev(session, "tool.call", { tool:"bash", input:{ cmd:SENTINEL[3] }, callId:"w1", intent:SENTINEL[2] }, { internal:true }),
];

// The fake host: detail and events per session; events replay history, then "live", then stay open.
const enc = new TextEncoder();
const history: Record<string, Entry[]> = {};
const open = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const line = (o: unknown) => enc.encode(JSON.stringify(o) + "\n");
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const p = JSON.parse(String(init.body)) as { op: string; session: string; after?: string };
  if (p.op === "detail") return new Response(JSON.stringify({ role:"owner", streams:[], questions:[], approvals:[], choice:"auto" }));
  if (p.op === "queued") return new Response(JSON.stringify({ inputs:[] }));
  if (p.op === "events") return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      init.signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
      const all = history[p.session] ?? [];
      const from = p.after ? all.findIndex(e => e.id === p.after) + 1 : 0;
      for (const e of all.slice(from)) c.enqueue(line({ type:"event", event:e }));
      c.enqueue(line({ type:"live" }));
      open.set(p.session, c);
    },
  }));
  return new Response(JSON.stringify({}));
}) as typeof fetch;
const push = (session: string, e: Entry) => {
  (history[session] ??= []).push(e);
  try { open.get(session)?.enqueue(line({ type:"event", event:e })); } catch { /* closed */ }
};

let clock = 0;
const activity = (state: AgentActivity["state"], tool?: AgentActivity["tool"], at = ++clock): AgentActivity => ({ state, ...(tool ? { tool } : {}),
  since:"2026-12-14T19:00:00.000Z", at:new Date(Date.UTC(2026, 11, 14, 19, 0, 0) + at * 1000).toISOString() });
const worker = (id: string, a?: AgentActivity, over: Record<string, unknown> = {}): Worker => ({ name:"agent-" + id, agentId:id, running:true, paused:false,
  description:"Fixture agent", queued:13, interrupted:0, failed:0, mode:"on-demand", intervalMinutes:null, access:"coding",
  ...(a ? { activity:a } : {}), ...over } as Worker);
// The directory reports a session and its worker row from the same poll, so they agree on running.
const session = (id: string, running: boolean): Session => ({ sessionId:id, running, role:"owner", events:0, members:1, streams:0 });

function View({ w }: { w: Worker }) {
  return <UIProvider>
    <Conversation key={w.agentId} header={(controls, status) => <header>{controls}<div data-status="">{status}</div></header>}
      project="p_activity" session={session(w.agentId, w.running)} worker={w} offline={false} refresh={() => {}}/>
  </UIProvider>;
}
async function mount(w: Worker) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<View w={w}/>));
  await settle(80);
  let isOpen = true;
  const view = {
    host,
    async poll(next: Worker) { await act(async () => root.render(<View w={next}/>)); await settle(); },
    async unmount() {
      if (!isOpen) return;
      isOpen = false; mounted = null;
      await act(async () => root.unmount()); host.remove(); await settle();
    },
  };
  mounted = view;
  return view;
}
const lines = (host: Element) => [...host.querySelectorAll<HTMLElement>("p.turnActivity")];
const said = (host: Element) => lines(host).map(l => l.querySelector(".turnActivityText")?.textContent ?? "");
const noSentinel = (host: Element) => { for (const s of SENTINEL) assert.ok(!host.innerHTML.includes(s), "private text rendered: " + s); };
const plain = (host: Element) => {
  for (const l of lines(host)) {
    assert.equal(l.tagName, "P");
    assert.equal(l.querySelectorAll("button, a, summary, details, svg, [role=button], [tabindex], [aria-expanded]").length, 0, "no disclosure");
    assert.ok(l.closest(".paper"), "in the transcript's flow");
  }
};

setChatScope("owner||p_activity");
const PHRASES: [AgentActivity["tool"] | undefined, string][] = [[undefined, "Thinking…"], ["read", "Reading files"], ["edit", "Editing files"],
  ["shell", "Running a command"], ["web", "Searching the web"], ["git", "Working with Git"], ["queue", "Updating the Queue"], ["other", "Working…"]];

await test("a Queue-started turn: one line with each tool category's fixed phrase, Thinking… with no tool", async () => {
  history.a_cat = wake("a_cat");
  const v = await mount(worker("a_cat", activity("working")));
  for (const [tool, phrase] of PHRASES) {
    await v.poll(worker("a_cat", activity("working", tool)));
    assert.deepEqual(said(v.host), [phrase], String(tool));
    plain(v.host);
  }
  assert.match(v.host.textContent ?? "", /No direct messages yet/);
  noSentinel(v.host);
});

await test("the agent's job: its title and latest steps, updated by each poll and gone when the job ends", async () => {
  history.a_job = wake("a_job");
  const step = (text: string, s: number) => ({ at:"2026-12-14T19:00:0" + s + ".000Z", text });
  const job = (...steps: object[]) => ({ job:{ task:7, title:"Fix the login page", steps } });
  const v = await mount(worker("a_job", activity("working", "shell"), job(step("Reading the logs", 1))));
  const card = () => v.host.querySelector<HTMLElement>("section.currentJob");
  const steps = () => [...card()!.querySelectorAll("li span:last-child")].map(e => e.textContent);
  assert.equal(card()!.getAttribute("aria-label"), "Current job");
  assert.match(card()!.textContent ?? "", /Working on\s*Fix the login page/);
  assert.deepEqual(steps(), ["Reading the logs"]);
  assert.ok(!(v.host.textContent ?? "").includes("No direct messages yet"), "the job says what the page shows");
  assert.deepEqual(said(v.host), ["Running a command"]);
  await v.poll(worker("a_job", activity("working", "edit"), job(step("Reading the logs", 1), step("Edit page.tsx", 2))));
  assert.deepEqual(steps(), ["Reading the logs", "Edit page.tsx"]);
  await v.poll(worker("a_job", activity("idle"), { running:false }));
  assert.equal(card(), null);
  assert.match(v.host.textContent ?? "", /No direct messages yet/);
  noSentinel(v.host);
});

await test("waiting on approval or an answer, idle or offline: no line, though running still says true", async () => {
  history.a_wait = wake("a_wait");
  const v = await mount(worker("a_wait", activity("working", "shell")));
  assert.deepEqual(said(v.host), ["Running a command"]);
  for (const state of ["waiting_approval", "waiting_answer", "idle", "offline"] as const) {
    await v.poll(worker("a_wait", activity(state), { running:true }));
    assert.deepEqual(said(v.host), [], state);
  }
  noSentinel(v.host);
});

await test("the turn's end clears the line; the next working poll brings it back", async () => {
  history.a_end = wake("a_end");
  const v = await mount(worker("a_end", activity("working", "edit")));
  assert.deepEqual(said(v.host), ["Editing files"]);
  await v.poll(worker("a_end", activity("idle"), { running:false }));
  assert.deepEqual(said(v.host), []);
  await v.poll(worker("a_end", activity("working", "git")));
  assert.deepEqual(said(v.host), ["Working with Git"]);
});

await test("an older poll never replaces a newer one in the chat either", async () => {
  history.a_order = wake("a_order");
  const newer = activity("working", "web", 500), older = activity("idle", undefined, 400);
  const v = await mount(worker("a_order", newer));
  assert.deepEqual(said(v.host), ["Searching the web"]);
  await v.poll(worker("a_order", older, { running:false }));
  assert.deepEqual(said(v.host), ["Searching the web"], "the older idle is ignored");
  await v.poll(worker("a_order", activity("idle", undefined, 600), { running:false }));
  assert.deepEqual(said(v.host), []);
});

await test("switching chats: each chat shows only its own agent's activity", async () => {
  history.a_one = wake("a_one");
  history.a_two = wake("a_two");
  const v = await mount(worker("a_one", activity("working", "shell")));
  assert.deepEqual(said(v.host), ["Running a command"]);
  await v.poll(worker("a_two", activity("idle")));
  assert.deepEqual(said(v.host), [], "a_two is idle");
  assert.ok(!(v.host.textContent ?? "").includes("Running a command"));
  await v.poll(worker("a_two", activity("working", "read")));
  assert.deepEqual(said(v.host), ["Reading files"]);
  await v.poll(worker("a_one", activity("working", "shell")));
  assert.deepEqual(said(v.host), ["Running a command"]);
  noSentinel(v.host);
});

await test("a turn the owner started keeps its public tool line from events, whatever activity says", async () => {
  history.a_pub = [];
  const v = await mount(worker("a_pub", activity("working", "web")));
  push("a_pub", ev("a_pub", "message.user", "Synthetic owner question"));
  push("a_pub", ev("a_pub", "tool.call", { tool:"mcp__files__read_file", callId:"p1", intent:"Reading the fixture notes" }));
  await settle(120);
  assert.deepEqual(said(v.host), ["Read file · Reading the fixture notes"]);
  push("a_pub", ev("a_pub", "tool.result", { callId:"p1", output:"ok" }));
  push("a_pub", ev("a_pub", "message.agent", "Synthetic answer"));
  push("a_pub", ev("a_pub", "turn.completed", { stopReason:"end_turn" }));
  await settle(120);
  await v.poll(worker("a_pub", activity("idle"), { running:false }));
  assert.deepEqual(said(v.host), [], "the public turn ended and the agent is idle");
});

await test("an agent row without activity (an older host) keeps today's line from running", async () => {
  history.a_old = wake("a_old");
  const v = await mount(worker("a_old"));
  assert.deepEqual(said(v.host), ["Thinking…"]);
  await v.poll(worker("a_old", undefined, { running:false }));
  assert.deepEqual(said(v.host), []);
});

await test("private text in any other row field never renders", async () => {
  history.a_priv = wake("a_priv");
  // As if a row reached the UI with fields the contract doesn't have (the bridge drops them; this is the UI's own guard).
  const leaky = { ...activity("working", "shell"), task:SENTINEL[1], intent:SENTINEL[2], path:SENTINEL[3], title:SENTINEL[1] } as AgentActivity;
  const v = await mount(worker("a_priv", leaky, { currentTask:SENTINEL[1], prompt:SENTINEL[2], lastTool:SENTINEL[3] }));
  assert.deepEqual(said(v.host), ["Running a command"]);
  await v.poll(worker("a_priv", { ...activity("working"), tool:SENTINEL[3] as never }));
  assert.deepEqual(said(v.host), ["Working…"], "an unexpected tool value reads as the generic phrase");
  noSentinel(v.host);
});

await GlobalRegistrator.unregister();
assert.equal(typeof (globalThis as { document?: unknown }).document, "undefined", "happy-dom globals removed");
passes++;
console.log("PASS happy-dom globals registered only for this file and removed at the end");
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
