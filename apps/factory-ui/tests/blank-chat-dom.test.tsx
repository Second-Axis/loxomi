// #2281 (Aakash #1770 r70): "why are accounts ui and service engineer page blank? i see a subtext on top
// saying 2 queued, 13 queued… blank pages no chat working". The real Conversation (useLedger, usePoll,
// StreamView, Timeline, Composer) mounted with React in happy-dom (registered for this file only), against
// a fake host behind /api/factory. For each case it records what the transcript shows, whether the composer
// is there and enabled, and what the heading's status row says. Synthetic data only.
//   bun tests/blank-chat-dom.test.tsx [--report]   --report prints the per-case table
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
type Detail = import("../lib/protocol").Detail;
type Worker = import("../lib/protocol").Worker;
type Session = import("../lib/protocol").Session;

const report = process.argv.includes("--report");
let failures = 0, passes = 0;
let mounted: { unmount(): Promise<void> } | null = null;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await mounted?.unmount(); }
}
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

// Private Queue text: none of these may ever reach the DOM.
const SENTINEL = ["SENTINEL_QUEUE_WAKE_7f3", "SENTINEL_PEER_NOTE_2c9", "SENTINEL_INTERNAL_REPLY_d41", "SENTINEL_TOOL_INPUT_a88"];

let seq = 0;
const at = () => new Date(Date.UTC(2026, 11, 13, 10, 0, 0, ++seq)).toISOString();
const ev = (session: string, kind: string, payload: unknown, extra: Partial<Entry> = {}): Entry => ({
  sessionId:session, id:session + "_" + String(++seq).padStart(5, "0"), ts:at(), kind, payload,
  author:kind === "message.user" ? { kind:"user", id:"owner" } : { kind:"agent", id:"main" }, ...extra } as Entry);
// A Queue wake: the host writes its input internal (author queue) and marks the turn's events internal.
const wakeTurn = (session: string, n: number): Entry[] => [
  ev(session, "message.user", SENTINEL[0] + " task " + n, { author:{ kind:"queue", id:"factory" }, internal:true }),
  ev(session, "tool.call", { tool:"factory_task", input:{ note:SENTINEL[3] }, callId:"c" + n, intent:SENTINEL[3] }, { internal:true }),
  ev(session, "tool.result", { callId:"c" + n, output:SENTINEL[3] }, { internal:true }),
  ev(session, "message.agent", SENTINEL[2] + " " + n, { internal:true }),
  ev(session, "turn.completed", { stopReason:"end_turn" }, { internal:true }),
];
const peerNote = (session: string) => ev(session, "ext.queue.message", { text:SENTINEL[1] }, { author:{ kind:"agent", id:"peer" } });

// The fake host. detail and events per session; events replay history after the cursor, then "live",
// then stay open for pushed events. Failures are switched per session.
const enc = new TextEncoder();
const history: Record<string, Entry[]> = {};
const details: Record<string, Detail> = {};
const failDetail = new Set<string>(), failEvents = new Set<string>();
const sends: { session: string; text: string; requestKey: string }[] = [];
const open = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const firstByte: Record<string, number> = {};
const line = (o: unknown) => enc.encode(JSON.stringify(o) + "\n");
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const p = JSON.parse(String(init.body)) as { op: string; session: string; after?: string };
  if (p.op === "detail") {
    if (failDetail.has(p.session)) return new Response(JSON.stringify({ error:"Detail unavailable" }), { status:500 });
    return new Response(JSON.stringify(details[p.session] ?? detail()));
  }
  if (p.op === "events") {
    if (failEvents.has(p.session)) return new Response(JSON.stringify({ error:"Stream unavailable" }), { status:502 });
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        init.signal?.addEventListener("abort", () => { try { c.error(new Error("aborted")); } catch { /* closed */ } });
        await new Promise(r => setTimeout(r, firstByte[p.session] ?? 0));
        const all = history[p.session] ?? [];
        const from = p.after ? all.findIndex(e => e.id === p.after) + 1 : 0;
        try {
          for (const e of all.slice(from)) c.enqueue(line({ type:"event", event:e }));
          c.enqueue(line({ type:"live" }));
          open.set(p.session, c);
        } catch { /* the reader went away */ }
      },
    });
    return new Response(body);
  }
  if (p.op === "send") {
    // A send that waits behind the running turn: the host holds it under its key (keyed pickup).
    const { text, requestKey } = p as unknown as { text: string; requestKey: string };
    sends.push({ session:p.session, text, requestKey });
    return new Response(JSON.stringify({ queued:true, pickup:"keyed", requestKey }), { status:202 });
  }
  return new Response(JSON.stringify({}));
}) as typeof fetch;
const push = (session: string, e: Entry) => {
  (history[session] ??= []).push(e);
  try { open.get(session)?.enqueue(line({ type:"event", event:e })); } catch { /* closed */ }
};

const detail = (over: Partial<Detail> = {}): Detail => ({ role:"owner", streams:[], questions:[], approvals:[], choice:"auto", ...over });
const worker = (over: Partial<Worker> = {}): Worker => ({ name:"accounts-ui", agentId:"a_accounts", running:true, paused:false,
  description:"", queued:13, interrupted:0, failed:0, mode:"on-demand", intervalMinutes:null, access:"coding", ...over });
const session = (id: string, running = true): Session => ({ sessionId:id, running, role:"owner", events:0, members:1, streams:0 });

type Props = { id: string; worker?: Worker; running?: boolean; offline?: boolean };
function View({ id, worker, running = true, offline = false }: Props) {
  return <UIProvider>
    <Conversation key={id} header={(controls, status) => <header>{controls}<div data-status="">{status}</div></header>}
      project="p_blank" session={session(id, running)} worker={worker} offline={offline} refresh={() => {}}/>
  </UIProvider>;
}
async function mount(props: Props) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<View {...props}/>));
  await settle();
  let isOpen = true;
  const view = {
    host,
    async update(next: Props) { await act(async () => root.render(<View {...next}/>)); await settle(); },
    async unmount() {
      if (!isOpen) return;
      isOpen = false; mounted = null;
      await act(async () => root.unmount()); host.remove(); await settle();
    },
  };
  mounted = view;
  return view;
}

// What a person sees, read from the DOM.
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
function observe(host: Element) {
  const paper = host.querySelector(".paper");
  const articles = [...(paper?.querySelectorAll("article") ?? [])].map(a => clean(a.textContent));
  const statusRow = host.querySelector("[data-status]");
  const box = host.querySelector<HTMLTextAreaElement>("textarea");
  const send = host.querySelector<HTMLButtonElement>("button.send");
  const transcript = clean(paper?.textContent?.replace(/Latest/g, ""));
  return {
    transcript,
    blank:!transcript && !articles.length && !host.querySelector("#pendingDecisions"),
    articles,
    loading:/Loading conversation…/.test(transcript),
    empty:/No direct messages yet/.test(transcript),
    welcome:!!host.querySelector(".threadEmpty"),
    line:clean(host.querySelector("p.turnActivity .turnActivityText")?.textContent) || null,
    decisions:!!host.querySelector("#pendingDecisions"),
    alert:clean([...host.querySelectorAll(".notice.error")].map(n => n.textContent).join(" | ")) || null,
    // Each status item separately, joined, so adjacent items don't run together ("2 queued · owner").
    header:[...(statusRow?.querySelectorAll(".streamStatus > *") ?? [])].map(el => clean(el.textContent)).filter(Boolean).join(" · ")
      || clean(statusRow?.textContent) || "(none)",
    composer:box ? (box.disabled ? "visible, disabled" : "visible, enabled") : "missing",
    reason:clean(host.querySelector("#composeDetail")?.textContent) || null,
    sendExists:!!send,
  };
}
const rows: [string, ReturnType<typeof observe>][] = [];
const record = (name: string, host: Element) => { const o = observe(host); rows.push([name, o]); return o; };
const noSentinel = (host: Element) => {
  const html = host.innerHTML;
  for (const s of SENTINEL) assert.ok(!html.includes(s), "private Queue text reached the DOM: " + s);
};

setChatScope("owner||p_blank");

// 1. Only Queue-internal turns and peer notices, no owner messages; the agent is running with 13 deliveries.
history.s_internal = [...wakeTurn("s_internal", 1), peerNote("s_internal"), ...wakeTurn("s_internal", 2)];
// The same while idle between wakes.
history.s_idle = [...wakeTurn("s_idle", 1), peerNote("s_idle")];
// 1c. The host's own case-1 fixture (backend-lead #2246 r11 via frontend-lead r6): the stream reaches its
// live marker with no rows at all, while the directory says running, queued 13.
history.s_bare = [];
// 3. An owner message, then a delayed agent reply.
history.s_reply = [];
// 5. Errors and decisions.
history.s_detail_err = [...wakeTurn("s_detail_err", 1)];
history.s_events_err = [];
history.s_wait = [...wakeTurn("s_wait", 1)];
details.s_wait = detail({ approvals:[{ id:"ap_1", sessionId:"s_wait", requester:"accounts-ui", tool:"bash", capability:"shell" }] });
// Main stream for a branch count check.
history.s_branch = [];
details.s_branch = detail({ streams:[{ streamId:"br_1", running:true, queued:2, task:"Synthetic branch task" }] });

await test("case 1: only Queue-internal turns, agent running with 13 queued deliveries", async () => {
  const v = await mount({ id:"s_internal", worker:worker() });
  const o = record("1 internal-only, running, queued:13", v.host);
  noSentinel(v.host);
  assert.equal(o.articles.length, 0, "no private turn renders as a message");
  assert.ok(!o.blank, "the transcript is never blank: " + JSON.stringify(o));
  assert.equal(o.line, "Thinking…", "the single #1851 line shows the agent is working (fixed label)");
  assert.ok(o.empty, "and the empty state says there are no direct messages");
  assert.ok(!o.loading && !o.welcome);
  assert.doesNotMatch(o.header, /queued|waiting/i, "no raw delivery count in a worker chat's heading: " + o.header);
  assert.equal(o.composer, "visible, enabled");
});

await test("case 1c: an events stream with only the live marker, running, queued 13", async () => {
  const v = await mount({ id:"s_bare", worker:worker() });
  const o = record("1c live marker only, running, queued:13", v.host);
  assert.ok(o.empty && o.line === "Thinking…" && !o.blank && !o.loading && !o.welcome, JSON.stringify(o));
  assert.doesNotMatch(o.header, /queued|waiting|13/i);
  assert.equal(o.composer, "visible, enabled");
  assert.equal(o.reason, null, "no reason under the composer: it is usable");
});

await test("case 1b: the same agent idle between wakes", async () => {
  const v = await mount({ id:"s_idle", worker:worker({ running:false, queued:2 }), running:false });
  const o = record("1b internal-only, idle, queued:2", v.host);
  noSentinel(v.host);
  assert.ok(o.empty && !o.loading && !o.welcome && !o.line, JSON.stringify(o));
  assert.doesNotMatch(o.header, /queued|waiting/i);
  assert.equal(o.composer, "visible, enabled");
});

await test("case 2: active with queued deliveries, then a wake arrives live", async () => {
  history.s_live = [];
  const v = await mount({ id:"s_live", worker:worker({ queued:4 }) });
  const before = record("2 active, queued:4, no events", v.host);
  for (const e of wakeTurn("s_live", 9)) push("s_live", e);
  push("s_live", peerNote("s_live"));
  await settle(120);
  const o = record("2 after a live wake", v.host);
  noSentinel(v.host);
  assert.ok(before.empty && o.empty, "empty state stays: private events never count as messages");
  assert.equal(o.articles.length, 0);
  assert.doesNotMatch(o.header, /queued/i);
});

await test("case 3: an owner message, then a delayed agent reply", async () => {
  const v = await mount({ id:"s_reply", worker:worker({ running:false, queued:0 }), running:false });
  const empty = record("3 before the message", v.host);
  assert.ok(empty.empty);
  push("s_reply", ev("s_reply", "message.user", "Synthetic owner question"));
  await settle(120);
  await v.update({ id:"s_reply", worker:worker({ running:true, queued:0 }), running:true });
  const waiting = record("3 owner message, reply pending", v.host);
  assert.ok(!waiting.empty, "the empty state goes once a direct message shows");
  assert.equal(waiting.articles.length, 1);
  assert.equal(waiting.line, "Thinking…");
  push("s_reply", ev("s_reply", "message.agent", "Synthetic agent answer"));
  push("s_reply", ev("s_reply", "turn.completed", { stopReason:"end_turn" }));
  await settle(120);
  await v.update({ id:"s_reply", worker:worker({ running:false, queued:0 }), running:false });
  const done = record("3 after the reply", v.host);
  assert.equal(done.articles.length, 2);
  assert.ok(!done.empty && !done.line);
});

await test("case 4: switch away and back (cached), and reload (fresh cache)", async () => {
  const a = await mount({ id:"s_internal", worker:worker() });
  await a.update({ id:"s_reply", worker:worker({ running:false, queued:0 }), running:false });
  const away = record("4 switched to s_reply", a.host);
  assert.equal(away.articles.length, 2);
  await a.update({ id:"s_internal", worker:worker() });
  const back = record("4 back to s_internal (cached)", a.host);
  noSentinel(a.host);
  assert.ok(back.empty && !back.blank);
  await a.unmount();
  setChatScope("owner||p_blank-reload");   // a reload starts with no cached feeds
  firstByte.s_internal = 150;
  const r = await mount({ id:"s_internal", worker:worker() });
  const reloading = record("4 reload, before history", r.host);
  assert.ok(reloading.loading && !reloading.empty, "while history loads: Loading conversation…, not the empty state");
  await settle(250);
  const reloaded = record("4 reload, after history", r.host);
  noSentinel(r.host);
  assert.ok(reloaded.empty && !reloaded.loading);
  firstByte.s_internal = 0;
});

await test("case 5a: detail load error", async () => {
  failDetail.add("s_detail_err");
  const v = await mount({ id:"s_detail_err", worker:worker() });
  const o = record("5a detail error", v.host);
  assert.ok(o.alert && /Detail unavailable/.test(o.alert), "the existing error notice");
  assert.ok(o.loading && !o.empty, "not available: the loading status, never the empty state");
  // As now: the composer stays in place; with no detail there is no role yet, so it says why it's locked.
  assert.equal(o.composer, "visible, disabled");
  assert.equal(o.reason, "Waiting for a live connection");
  assert.match(o.header, /Offline/);
  assert.doesNotMatch(o.header, /queued/i);
  failDetail.delete("s_detail_err");
});

await test("case 5b: event stream error (reconnecting)", async () => {
  failEvents.add("s_events_err");
  const v = await mount({ id:"s_events_err", worker:worker() });
  await settle(80);
  const o = record("5b stream error", v.host);
  assert.ok(o.loading && !o.empty, "not live: loading status, never the empty state");
  assert.match(o.header, /Reconnecting/);
  failEvents.delete("s_events_err");
});

await test("case 5c: waiting on an approval", async () => {
  const v = await mount({ id:"s_wait", worker:worker() });
  const o = record("5c approval waiting", v.host);
  noSentinel(v.host);
  assert.ok(o.decisions, "Decisions show");
  assert.ok(!o.empty && !o.line, "decisions replace both the empty state and the active line");
  assert.match(o.header, /1 pending/);
});

await test("case 6: a send from the empty, busy agent chat waits in the existing pending entry, with no new notice", async () => {
  history.s_send = [];
  const v = await mount({ id:"s_send", worker:worker() });
  const box = v.host.querySelector<HTMLTextAreaElement>("textarea")!;
  const notices = () => v.host.querySelectorAll(".notice, [role=alert]").length;
  const before = notices();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Synthetic owner request");
    box.dispatchEvent(new Event("input", { bubbles:true }));
  });
  await settle();
  const send = v.host.querySelector<HTMLButtonElement>("button.send")!;
  assert.ok(!send.disabled, "Send is enabled in the empty agent chat");
  await act(async () => { send.click(); });
  await settle(80);
  assert.equal(sends.length, 1, "the send reached the host once");
  const entry = () => v.host.querySelector<HTMLElement>("li.entry.pending");
  assert.ok(entry(), "the existing pending entry shows the waiting send");
  assert.match(clean(entry()!.textContent), /Synthetic owner request/);
  assert.equal(entry()!.getAttribute("aria-busy"), "true");
  assert.equal(notices(), before, "no new notice or alert");
  assert.doesNotMatch(clean(v.host.textContent), /queued|position/i, "no queued count or position text anywhere");
  const o = record("6 send waiting behind the turn", v.host);
  assert.ok(o.empty, "the transcript still has no direct messages until the host delivers it");
  // The host delivers it into the chat under the same key: the entry leaves and the message shows.
  push("s_send", { ...ev("s_send", "message.user", "Synthetic owner request"), requestKey:sends[0].requestKey } as Entry);
  await settle(120);
  const after = record("6 after the host delivers it", v.host);
  assert.ok(!entry(), "the pending entry leaves on its own key");
  assert.equal(after.articles.length, 1);
  assert.ok(!after.empty, "a direct message now shows, so the empty state goes");
});

await test("branch streams keep their own count (branch.queued); main shows no agent count", async () => {
  const v = await mount({ id:"s_branch", worker:worker() });
  const main = record("main stream with a branch, worker queued:13", v.host);
  assert.doesNotMatch(main.header, /queued|13/, "main: no worker.queued");
  // Pick the branch in the real stream Picker (Radix DropdownMenu: Enter opens it, a click selects).
  const trigger = v.host.querySelector<HTMLButtonElement>('button[aria-label="Active stream"]')!;
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true })); });
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(el => /Synthetic branch task/.test(el.textContent ?? ""));
  assert.ok(item, "the branch is offered in the stream picker");
  await act(async () => { item!.click(); });
  await settle(80);
  const branch = record("branch br_1 selected (branch.queued 2)", v.host);
  assert.match(branch.header, /\b2 queued\b/, "a branch's own count shows, unchanged: " + branch.header);
  assert.doesNotMatch(branch.header, /13/);
});

if (report) for (const [name, o] of rows) console.log("CASE", name, JSON.stringify({
  transcript:o.transcript.slice(0, 80), blank:o.blank, line:o.line, empty:o.empty, loading:o.loading, welcome:o.welcome,
  decisions:o.decisions, alert:o.alert, header:o.header, composer:o.composer, reason:o.reason }));

await GlobalRegistrator.unregister();
assert.equal(typeof (globalThis as { document?: unknown }).document, "undefined", "happy-dom globals removed");
passes++;
console.log("PASS happy-dom globals registered only for this file and removed at the end");
console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
