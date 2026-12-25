// Chat transcript (#1675, Aakash #1653): messages and failed turns only, live or reloaded.
// No approval, question, tool, thinking or other trace row, and no disclosure. #1851 (Aakash #1850): while
// a turn runs, one plain status line after the last row ("Thinking…" or the open tool's intent), never in
// finished history. Synthetic events only. Every trace payload carries the marker TRACE, so its absence
// is checkable; a call's intent is user-facing words (the line may show them), its input is TRACE.
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import Timeline, { Failure, Stopped } from "../app/timeline";
import Conversation from "../app/conversation";
import { UIProvider } from "../app/ui";
import { streamActivity } from "../lib/activity";
import { feedFor } from "../lib/chat-memory";
import type { Detail, Entry, Session } from "../lib/protocol";

let passes = 0;
function test(name: string, check: () => void) { check(); passes++; console.log("PASS", name); }

const ts = (day: number, s: number) => new Date(Date.UTC(2026, 11, day, 10, 0, s)).toISOString();
const agentAuthor = { kind:"agent", id:"main" };
const human = { kind:"user", id:"aakash" };
let seq = 0;
function ev(kind: string, payload: unknown, o: { author?: Entry["author"]; day?: number; id?: string } = {}): Entry {
  seq++;
  return { sessionId:"s", id:o.id ?? "ev" + seq, ts:ts(o.day ?? 13, seq % 60), kind, author:o.author ?? agentAuthor, payload };
}
const say = (text: string, day?: number) => ev("message.user", text, { author:human, day });
const reply = (text: string, day?: number) => ev("message.agent", text, { day });
const end = () => ev("turn.completed", { stopReason:"end", toolRounds:1 });
const call = (id: string, day?: number, intent = "Checking the build logs") =>
  ev("tool.call", { tool:"fixture_check", callId:id, intent, input:{ path:"TRACE-in" } }, { day });
const result = (id: string, extra: object = {}) => ev("tool.result", { callId:id, output:"TRACE-out", ...extra });
const thinking = (day?: number) => ev("message.thinking", null, { day });

type Kept = ["user" | "agent", string] | ["failure" | "stopped", string];
type Fixture = { name: string; delivery: Entry[]; reload?: Entry[]; kept: Kept[] };

const fixtures: Fixture[] = [];
{ // The pictured row: approval.requested + approval.resolved inside a normal turn.
  const delivery = [say("Deploy the staging build"), ev("turn.started", null), thinking(), call("c1"),
    ev("approval.requested", { approvalId:"apr_TRACE", callId:"c1", tool:"TRACE_deploy", capability:"policy:TRACE" }),
    ev("approval.resolved", { approvalId:"apr_TRACE", resolution:"approved", by:"TRACE-owner" }),
    ev("ext.approval.applied", { approvalId:"apr_TRACE" }), result("c1"), reply("Staging is deployed."), end()];
  fixtures.push({ name:"approval requested and resolved inside a normal turn", delivery,
    kept:[["user", "Deploy the staging build"], ["agent", "Staging is deployed."]] });
}
{ // Tool-only turn: calls, results, thinking, no agent text.
  const delivery = [say("Check the logs"), ev("turn.started", null), thinking(), call("c1"), call("c2"),
    result("c1"), result("c2"), thinking(), end()];
  fixtures.push({ name:"tool-only turn", delivery, kept:[["user", "Check the logs"]] });
}
{ // Mixed turn: user message, thinking, tool calls with a failed result, agent reply.
  const delivery = [say("Fix the failing test"), thinking(), call("c1"), call("c2"), result("c1"),
    result("c2", { isError:true, output:"TRACE-boom" }), thinking(), reply("Fixed. One check failed first, so I retried it."), end()];
  fixtures.push({ name:"mixed turn with a failed tool result", delivery,
    kept:[["user", "Fix the failing test"], ["agent", "Fixed. One check failed first, so I retried it."]] });
}
{ // Resolved and replayed history: the same events delivered twice, then reloaded.
  const base = [say("Ship it"), ev("approval.requested", { approvalId:"apr_TRACE2", tool:"TRACE_ship" }),
    ev("ext.approval.relayed", { approvalId:"apr_TRACE2" }), ev("approval.resolved", { approvalId:"apr_TRACE2", resolution:"denied" }),
    ev("ext.approval.relay.resolved", { approvalId:"apr_TRACE2" }), reply("Not shipped: the release was denied."), end()];
  fixtures.push({ name:"resolved approval history delivered twice, then reloaded", delivery:[...base, ...base], reload:base,
    kept:[["user", "Ship it"], ["agent", "Not shipped: the release was denied."]] });
}
{ // A failed turn (the host's record of a turn that threw) and an older host's {reason:"failed"}.
  const error = "No account can run this turn: every account's quota is exhausted.\nTry again after 14:00.";
  const delivery = [say("Summarize the release"), call("c1"), result("c1"),
    ev("turn.completed", { stopReason:"error", error, code:"TRACE_code" }), say("Try once more"),
    ev("turn.completed", { reason:"failed" })];
  fixtures.push({ name:"failed turns, current and older hosts", delivery,
    kept:[["user", "Summarize the release"], ["failure", error], ["user", "Try once more"], ["failure", ""]] });
}
{ // Task 1445: a request that was stopped says so, after whatever the agent had said, and before anything it said.
  const stop = () => ev("turn.completed", { stopReason:"aborted", toolRounds:2, requestedBy:human });
  const delivery = [say("How are the open tasks?"), thinking(), reply("Checking every open task now. This takes a minute or so."),
    call("c1"), stop(), say("Only the first one"), stop(), say("Never mind"), reply("All right."), end()];
  fixtures.push({ name:"stopped turns", delivery, kept:[["user", "How are the open tasks?"],
    ["agent", "Checking every open task now. This takes a minute or so."], ["stopped", "Stopped"],
    ["user", "Only the first one"], ["stopped", "Stopped"], ["user", "Never mind"], ["agent", "All right."]] });
  // A turn that no message here started, such as a scheduled check that LM's shutdown cut off: its report isn't a stopped answer.
  fixtures.push({ name:"a stopped turn that nobody here asked for", delivery:[say("Tell me when it is done"), reply("I will."), end(),
    reply("Done: the page is live."), stop()], kept:[["user", "Tell me when it is done"], ["agent", "I will."], ["agent", "Done: the page is live."]] });
}
{ // A question asked and answered (and another cancelled).
  // The host's payloads: question.asked/answered/cancelled carry { id } (server.ts).
  const delivery = [say("Plan the migration"), ev("question.asked", { id:"q1", question:"TRACE which region?" }),
    ev("question.answered", { id:"q1", answer:"TRACE-eu" }), ev("question.asked", { id:"q2", question:"TRACE when?" }),
    ev("question.cancelled", { id:"q2" }), reply("Planned for the EU region."), end()];
  fixtures.push({ name:"question asked and answered, another cancelled", delivery,
    kept:[["user", "Plan the migration"], ["agent", "Planned for the EU region."]] });
}
{ // message.dropped in a turn: the author's pending entry shows it (#1261), the transcript shows nothing.
  const delivery = [say("Start the first job"), ev("message.dropped", { requestKey:"rk_TRACE", streamId:"main", reason:"failed" }),
    reply("Started the first job."), end()];
  fixtures.push({ name:"message.dropped in a turn", delivery,
    kept:[["user", "Start the first job"], ["agent", "Started the first job."]] });
}
{ // The harness's message.system notes and every other trace kind on both hosts.
  const delivery = [say("Go"),
    ev("message.system", "TRACE You ended your turn announcing work without making any tool call.", { author:{ kind:"system", id:"harness" } }),
    ev("message.system", "compaction failed: TRACE", { author:{ kind:"system", id:"harness" } }),
    ev("contract.violation", { tool:"TRACE_tool", reason:"TRACE" }), ev("contract.presented", { id:"TRACE" }),
    ev("memory.retrieval_failed", { error:"TRACE" }), ev("ext.engine.unavailable", { account:"TRACE", reason:"quota exhausted" }),
    ev("ext.engine.quota", { account:"TRACE", used:91 }), ev("ext.engine.started", { provider:"TRACE" }),
    ev("ext.permission.review", { tool:"TRACE" }), ev("grant.created", { tool:"TRACE" }), ev("session.compacted", { reason:"TRACE" }),
    ev("draft.updated", { queued:"TRACE", streamId:"main" }), reply("Gone."), end()];
  fixtures.push({ name:"system notes, contract, memory, engine and other trace events", delivery,
    kept:[["user", "Go"], ["agent", "Gone."]] });
}
{ // A day with only trace events gets no day label; the next day's messages get one.
  const delivery = [call("c1", 12), ev("approval.requested", { approvalId:"apr_TRACE3" }), thinking(12),
    say("Morning check", 13), reply("All green.", 13)];
  delivery[1]!.ts = ts(12, 30);
  fixtures.push({ name:"a trace-only day", delivery, kept:[["user", "Morning check"], ["agent", "All green."]] });
}

const render = (entries: Entry[], { running = false, live = true } = {}) =>
  renderToStaticMarkup(<UIProvider><Timeline activity={streamActivity(entries, "s", "main")} running={running}
    act={async () => undefined} live={live} target="Loxomi" reason=""/></UIProvider>);
const paper = (html: string) => /<div class="paper">([\s\S]*)<\/div><\/div><button/.exec(html)?.[1] ?? "";
const entries = (html: string) => paper(html).split('<div class="entry">').slice(1);
const unescape = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
// What each kept row says, in order: a message's own text, or a failure's message.
function sequence(html: string): Kept[] {
  return entries(html).map(chunk => {
    if (chunk.includes('data-slot="alert"')) {
      return ["failure", unescape(/data-slot="alert-description"[^>]*>([\s\S]*?)<\/div>/.exec(chunk)?.[1] ?? "")] as Kept;
    }
    const stopped = /<p class="[^"]*text-muted-foreground"><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>([^<]*)<\/p>/.exec(chunk);
    if (stopped) return ["stopped", stopped[1]!.trim()] as Kept;
    const user = /<article class="human"/.test(chunk);
    const text = user ? /class="plain[^"]*">([\s\S]*?)<\/div>/.exec(chunk)?.[1] : /class="markdown[^"]*">([\s\S]*?)<\/div>/.exec(chunk)?.[1];
    return [user ? "user" : "agent", unescape((text ?? "").replace(/<[^>]+>/g, "").trim())] as Kept;
  });
}
// The running turn's line (#1851): its visible text, and the markup without it, so the transcript checks
// below run on the rows alone. At most one, plain text: no control, focus target, disclosure or icon.
const LINE = /<p class="turnActivity[^"]*" role="status" aria-live="polite" aria-atomic="true">([\s\S]*?)<\/p>/g;
function line(html: string) {
  const found = [...html.matchAll(LINE)];
  assert.ok(found.length <= 1, "one line at most, got " + found.length);
  const inner = found[0]?.[1];
  if (inner === undefined) return null;
  assert.doesNotMatch(inner, /<button|<a\b|tabindex|aria-expanded|aria-controls|<details|<summary|<svg|<input/, "plain text only");
  return unescape(/<span class="turnActivityText[^"]*" aria-hidden="true" title="[^"]*">([^<]*)<\/span>/.exec(inner)?.[1] ?? "?");
}
// Whether there should be a line, from the events alone: a turn is under way unless its completion came
// last, and nothing shows while an approval or question it opened is still open. An event delivered twice
// counts once, as everywhere in the store.
const turnKinds = new Set(["turn.completed", "tool.call", "tool.result", "message.user", "message.agent", "message.thinking",
  "approval.requested", "approval.resolved", "question.asked", "question.answered", "question.cancelled"]);
function underway(events: Entry[]) {
  const unique = events.filter((e, i) => turnKinds.has(e.kind) && events.findIndex(x => x.id === e.id) === i);
  if (unique.at(-1)?.kind === "turn.completed") return false;
  const since = unique.slice(unique.findLastIndex(e => e.kind === "turn.completed") + 1);
  const open = new Set<string>();
  for (const e of since) {
    const p = e.payload as { approvalId?: string; id?: string } | null;
    if (e.kind === "approval.requested") open.add(p!.approvalId!);
    if (e.kind === "approval.resolved") open.delete(p!.approvalId!);
    if (e.kind === "question.asked") open.add(p!.id!);
    if (e.kind === "question.answered" || e.kind === "question.cancelled") open.delete(p!.id!);
  }
  return open.size === 0;
}

function clean(full: string, label: string) {
  line(full);
  const html = full.replace(LINE, "");
  assert.doesNotMatch(html, /TRACE/, label + ": no trace payload");
  assert.doesNotMatch(full, /TRACE/, label + ": no trace payload in the line either");
  // Disclosure attributes, not class text: shadcn buttons carry utilities such as aria-expanded:bg-muted.
  assert.doesNotMatch(html, /\saria-expanded=|\saria-controls=|lucide-chevron|mantine-Accordion|mantine-Collapse/, label + ": no disclosure");
  assert.doesNotMatch(html, /\d+ tool calls?|Failed calls|Thinking…|Working…|Load earlier calls|Load earlier activity/, label + ": no count or status");
  assert.doesNotMatch(html, /role="status"|activityLine|progressLine|class="log|class="output/, label + ": no activity line");
  assert.doesNotMatch(html, /approval|question|tool\.|thinking/i, label + ": no lifecycle words");
  for (const [, attrs, body] of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    assert.ok(/aria-label="Copy text"/.test(attrs!) || /> Latest(<|$)/.test(body!) || /Load earlier messages/.test(body!),
      label + ": only Copy, Latest or Load earlier messages, got " + attrs);
  }
  // Focusable targets: message articles (tabindex -1) and their Copy buttons. Nothing else.
  const articles = (html.match(/<article\b/g) ?? []).length;
  assert.equal((html.match(/tabindex="/g) ?? []).length, articles, label + ": no extra focusable target");
  assert.equal((html.match(/aria-label="Copy text"/g) ?? []).length, articles, label + ": one Copy per message");
}

for (const f of fixtures) {
  test(f.name + ": streaming and reload give the same messages-only transcript, with no flash", () => {
    const reload = render(f.reload ?? f.delivery);
    clean(reload, "reload");
    assert.deepEqual(sequence(reload), f.kept, "kept rows intact and in order");
    assert.equal(entries(reload).length, f.kept.length, "no wrapper for a removed row");
    let shown: Kept[] = [];
    for (let i = 0; i <= f.delivery.length; i++) {
      const running = i < f.delivery.length;
      const html = render(f.delivery.slice(0, i), { running });
      clean(html, "step " + i);
      const expected = running && underway(f.delivery.slice(0, i));
      assert.equal(line(html) !== null, expected, "step " + i + ": a line only while a turn is under way");
      // In the flow after the last row, never before a message.
      if (expected) assert.ok(paper(html).lastIndexOf('<div class="entry">') < paper(html).search(LINE), "step " + i + ": after the rows");
      const now = sequence(html);
      assert.deepEqual(now.slice(0, shown.length), shown, "step " + i + ": nothing shown earlier vanishes or changes");
      shown = now;
    }
    // Plain comparisons: assert.equal's diff of two large markup strings is very slow when it fails.
    assert.equal(line(reload), null, "finished history has no line");
    assert.ok(render(f.delivery) === reload, "the streamed transcript equals the reload");
    const labels = paper(reload).match(/<div class="day">/g) ?? [];
    const days = new Set(f.kept.length ? streamActivity(f.reload ?? f.delivery, "s", "main").rows.map(r => r.ts.slice(0, 10)) : []);
    assert.equal(labels.length, days.size, "a day label only for a day with kept rows");
  });
}

test("a trace-only day gets no day label", () => {
  const html = render(fixtures.find(f => f.name === "a trace-only day")!.delivery);
  assert.equal((html.match(/<div class="day">/g) ?? []).length, 1);
  assert.match(html, /<div class="day">[^<]*Dec 13/);
  assert.doesNotMatch(html, /Dec 12/);
});

test("a RUNNING tool-only turn: one line and no activity row, wrapper or focusable target at any step", () => {
  const delivery = [say("Run the checks"), ev("turn.started", null), thinking(), call("r1", 13, "Running the unit tests"), thinking(),
    call("r2", 13, "Running the lint checks"), thinking(), result("r2"), result("r1")];
  const unit = "Fixture check · Running the unit tests", lint = "Fixture check · Running the lint checks";
  const lines = ["Thinking…", "Thinking…", "Thinking…", "Thinking…", unit, unit, lint, lint, unit, "Thinking…"];
  for (let i = 0; i <= delivery.length; i++) {
    const html = render(delivery.slice(0, i), { running:true });
    clean(html, "running step " + i);
    assert.equal(line(html), lines[i], "step " + i);
    const rows = entries(html);
    assert.equal(rows.length, i ? 1 : 0, "step " + i + ": only the user's message");
    if (!i) assert.equal(paper(html).replace(LINE, ""), "", "before any message, the running transcript holds only the line (no empty-state heading)");
    else assert.deepEqual(sequence(html), [["user", "Run the checks"]]);
  }
});

test("message text is never filtered by its words", () => {
  const words = ["Ran 3 tool calls and they passed.", "approval resolved, moving on", "Thinking… about the plan",
    "Working… on it now", "question answered: yes", "approval.requested is just text here", "Load earlier calls"];
  const delivery = words.flatMap((w, i) => [i % 2 ? reply(w) : say(w), call("k" + i)]);
  const kept = sequence(render(delivery)).map(([, text]) => text);
  assert.deepEqual(kept, words);
});

test("Load earlier messages counts messages only; trace volume never pages the transcript", () => {
  const noisy = [...Array.from({ length:400 }, (_, i) => call("n" + i)), say("hello"), reply("hi"), say("thanks")];
  const few = render(noisy);
  assert.doesNotMatch(few, /Load earlier/);
  assert.equal(entries(few).length, 3);
  const many = Array.from({ length:160 }, (_, i) => [i % 2 ? reply("reply " + i) : say("message " + i), call("m" + i)]).flat();
  const html = render(many);
  assert.match(html, />Load earlier messages</);
  assert.doesNotMatch(html, /Load earlier activity/);
  assert.equal(entries(html).length, 150, "the last 150 messages");
  assert.deepEqual(sequence(html).at(-1), ["agent", "reply 159"]);
});

test("a failed turn renders as a shadcn Alert: short title, its own words wrapped, no expander or dump", () => {
  const error = "Effort Max isn't available for this engine.\nChoose High and send again.";
  const row = ev("turn.completed", { stopReason:"error", error, code:"effort_unsupported", requestedBy:{ kind:"user", id:"aakash" } });
  const html = renderToStaticMarkup(<Failure row={row} announce={false}/>);
  assert.match(html, /^<div data-slot="alert" class="[^"]*\btext-destructive\b[^"]*\bmy-5\b[^"]*">/);
  assert.match(html, /<svg[^>]*lucide-lm-warning[^>]*aria-hidden="true"/);
  assert.match(html, /data-slot="alert-title"[^>]*>Turn failed<\/div>/);
  assert.match(html, /data-slot="alert-description" class="[^"]*whitespace-pre-wrap [^"]*\[overflow-wrap:anywhere\][^"]*">Effort Max isn&#x27;t available for this engine.\nChoose High and send again.<\/div>/);
  assert.doesNotMatch(html, /<button|<pre|effort_unsupported|requestedBy|\{/);
  // An older host's failure has no message: the title alone.
  const legacy = renderToStaticMarkup(<Failure row={ev("turn.completed", { reason:"failed" })} announce={false}/>);
  assert.match(legacy, />Turn failed<\/div><\/div>$/);
  assert.doesNotMatch(legacy, /data-slot="alert-description"/);
});

test("no account could run it: the reason in the reader's own time, and a button that leads to Settings › Accounts (task 1494)", () => {
  const at = Date.parse("2026-12-26T21:54:00Z"), local = new Date(at).toLocaleString([], { weekday:"short", month:"short", day:"numeric", hour:"numeric", minute:"2-digit" });
  const row = (noAccount?:unknown) => ({ ...ev("turn.completed", { stopReason:"error", code:"no_account", error:"Your Codex plan is used up until HOST TIME. Send your message again then.", noAccount }), ts:"2026-12-24T12:00:00Z" });
  const show = (e:ReturnType<typeof row>, connect?:() => void) => renderToStaticMarkup(<Failure row={e} announce={false} connect={connect}/>).replaceAll("\u202f", " ");
  const used = show(row({ connect:"another", until:at, times:[{ text:"HOST TIME", at }] }), () => {});
  assert.ok(used.includes("Your Codex plan is used up until " + local.replaceAll("\u202f", " ") + ". Send your message again then."), used);
  assert.match(used, /<button[^>]*>Open Settings › Accounts<\/button>/);
  assert.match(show(row({ connect:"first" }), () => {}), /<button[^>]*>Connect an account<\/button>/);
  // Somebody else's: the host sends no reason, so there is nothing to connect. Nor without a way to Settings.
  assert.doesNotMatch(show(row(), () => {}), /<button/);
  assert.doesNotMatch(show(row({ connect:"first" })), /<button/);
  // Odd times never break the row.
  assert.match(show(row({ connect:"another", times:[null, { text:"", at }, { text:"HOST TIME", at:"never" }] })), /HOST TIME/);
});

test("a turn that waits for an account reads as waiting, only while nothing came after it, and never twice (task 1494)", () => {
  const text = "Your Codex plan is used up until 2:05 PM. The work goes on by itself then.";
  const waits = (noAccount:object = { connect:"another", waits:true }) => ev("turn.completed", { stopReason:"error", code:"no_account", error:text, noAccount });
  const mine = { ...say("Fix the page"), requestKey:"k1" } as Entry, end1 = waits();
  const show = (rows:Entry[], more:object = {}) => renderToStaticMarkup(<UIProvider><Timeline activity={streamActivity(rows, "s", "main")} running={false}
    act={async () => undefined} live target="Loxomi" reason="" connect={() => {}} {...more}/></UIProvider>);
  const now = show([mine, end1]);
  assert.ok(now.includes(text));
  assert.doesNotMatch(now, /Turn failed|text-destructive|role="alert"/);
  assert.match(now, /<button[^>]*>Open Settings › Accounts<\/button>/);
  // Somebody else's plan: no reason and no button, and still no failure.
  const theirs = show([mine, { ...waits({ waits:true }), payload:{ stopReason:"error", code:"no_account", error:"This waits and goes on by itself. Only Ana can see why.", noAccount:{ waits:true } } }]);
  assert.ok(theirs.includes("Only Ana can see why."));
  assert.doesNotMatch(theirs, /Turn failed|Settings › Accounts/);
  // The list above the composer says it already.
  assert.ok(!show([mine, end1], { told:true }).includes(text));
  // It went on: a second try that found no room replaces the first line, and the answer replaces both.
  assert.equal(show([mine, end1, thinking(), waits()]).split(text).length, 2);
  assert.ok(!show([mine, end1, reply("Fixed."), end()]).includes(text));
  // Taken back after it stood in the chat.
  const back = [mine, end1, ev("message.dropped", { requestKey:"k1", streamId:"main", reason:"removed" })];
  assert.match(show(back), /Taken back/);
  assert.doesNotMatch(show([mine, end1, ev("message.dropped", { requestKey:"other", streamId:"main", reason:"removed" })]), /Taken back/);
});

test("only a new live failure is role=alert; history (reload, reopen, not yet live) never announces", () => {
  const row = ev("turn.completed", { stopReason:"error", error:"Login unavailable." });
  assert.match(renderToStaticMarkup(<Failure row={row} announce/>), /^<div data-slot="alert" role="alert"/);
  assert.doesNotMatch(renderToStaticMarkup(<Failure row={row} announce={false}/>), /role=/);
  // A Timeline mount: failures present when the chat is (or becomes) live are history.
  const failed = fixtures.find(f => f.name.startsWith("failed turns"))!.delivery;
  for (const live of [true, false]) {
    const html = render(failed, { live });
    assert.equal((html.match(/data-slot="alert"/g) ?? []).length, 2, "both failures render");
    assert.doesNotMatch(html, /role="alert"/, "live=" + live + ": no announcement on load");
  }
});

test("only a new stop is read out, politely; history never is", () => {
  assert.match(renderToStaticMarkup(<Stopped announce/>), /^<p [^>]*role="status"/);
  assert.doesNotMatch(renderToStaticMarkup(<Stopped announce={false}/>), /role=/);
  assert.doesNotMatch(render(fixtures.find(f => f.name === "stopped turns")!.delivery), /role="status"/);
});

// Pending decisions stay in conversation.tsx's Decisions, unchanged; the transcript never has a row for them.
test("a pending approval shows in Decisions; after approval.resolved it's gone and the transcript has no row for it", () => {
  const session: Session = { sessionId:"s_dec", running:false, role:"owner", events:0, members:1, streams:0 };
  const at = (e: Entry) => ({ ...e, sessionId:"s_dec" });
  const feed = feedFor("p_dec\u0000s_dec");
  const asked = [at(say("Deploy staging")), at(call("d1")),
    at(ev("approval.requested", { approvalId:"apr_dec", callId:"d1", tool:"fixture_deploy", input:{ target:"staging" } }))];
  const detail = (approvals: Detail["approvals"]): Detail => ({ role:"owner", streams:[], questions:[], approvals, choice:null });
  const view = () => renderToStaticMarkup(<UIProvider>
    <Conversation header={(controls, status) => <header>{controls}{status}</header>} project="p_dec" session={session}
      offline={false} refresh={() => {}}/></UIProvider>);
  // The transcript alone: from the timeline's paper to its Latest button, without the Decisions section.
  const transcript = (html: string) => {
    const start = html.indexOf('<div class="paper">');
    const end = html.slice(start).search(/<button[^>]*\blatest\b/);
    return html.slice(start, start + end).replace(/<section class="decisions"[\s\S]*?<\/section>/, "");
  };
  feed.entries = asked;
  feed.details.set("main", detail([{ id:"apr_dec", sessionId:"s_dec", requester:"main", tool:"fixture_deploy",
    capability:"policy:fixture_deploy", intent:"Deploy the staging build" }]));
  const pending = view();
  assert.match(pending, /<section class="decisions" id="pendingDecisions"/);
  assert.match(pending, /fixture_deploy · policy:fixture_deploy/);
  assert.match(pending, />Approve once</);
  assert.doesNotMatch(transcript(pending), /apr_dec|fixture_deploy|approval/i, "no transcript row while pending");
  assert.match(transcript(pending), /Deploy staging/);
  feed.entries = [...asked, at(ev("approval.resolved", { approvalId:"apr_dec", resolution:"approved" })),
    at(result("d1")), at(reply("Staging deployed."))];
  feed.details.set("main", detail([]));
  const resolved = view();
  assert.doesNotMatch(resolved, /pendingDecisions|Approve once/, "Decisions is gone after resolution");
  assert.doesNotMatch(transcript(resolved), /apr_dec|fixture_deploy|approval|TRACE/i, "no transcript row after resolution");
  assert.ok(transcript(resolved).indexOf("Deploy staging") < transcript(resolved).indexOf("Staging deployed."), "messages intact, in order");
});

console.log(`${passes} passed`);
