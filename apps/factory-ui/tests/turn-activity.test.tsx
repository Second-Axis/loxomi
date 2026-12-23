// The running turn's one line (#1851, Aakash #1850, orchestrator r4; frontend-lead #1903 r5). While a turn
// runs, ONE plain status sits in the transcript after the turn's last row: "Thinking…", replaced in place
// by the open tool as "<Readable name> · <stated intent>" (the name alone without one), back to
// "Thinking…" while the model works, and nothing while an approval or question is open. Never a list, a
// control or a payload, and never in finished history. SSR of the real Timeline, the turn derivation and
// timeline.css. The same element across updates, timers and announcements are in turn-activity-dom and
// transcript-live. Synthetic events only; SECRET and the thinking body must never appear.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import Timeline from "../app/timeline";
import { UIProvider } from "../app/ui";
import { activityLine, readableTool, streamActivity, THINKING, toolLabel } from "../lib/activity";
import type { Entry } from "../lib/protocol";

let passes = 0;
function test(name: string, check: () => void) { check(); passes++; console.log("PASS", name); }

const SECRET = "sk_fixture_secret_000111222333"; // gitleaks:allow (fake test fixture)
let seq = 0;
function ev(kind: string, payload: unknown, o: { stream?: string; author?: Entry["author"] } = {}): Entry {
  seq++;
  return { sessionId:"s", id:"t" + String(seq).padStart(4, "0"), ts:new Date(Date.UTC(2026, 11, 13, 10, 0, seq % 60)).toISOString(),
    kind, author:o.author ?? { kind:"agent", id:"main" }, payload, ...(o.stream ? { streamId:o.stream } : {}) } as Entry;
}
const say = (text: string, stream?: string) => ev("message.user", text, { author:{ kind:"user", id:"aakash" }, stream });
const reply = (text: string, stream?: string) => ev("message.agent", text, { stream });
const thinking = () => ev("message.thinking", "private reasoning " + SECRET);
const call = (id: string, over: Record<string, unknown> = {}, stream?: string) =>
  ev("tool.call", { tool:"fixture_read", callId:id, input:{ path:"/notes", token:SECRET }, ...over }, { stream });
const result = (id: string, over: Record<string, unknown> = {}) => ev("tool.result", { callId:id, output:"output " + SECRET, ...over });
const done = (over: Record<string, unknown> = {}) => ev("turn.completed", { stopReason:"end_turn", toolRounds:1, ...over });

const render = (entries: Entry[], { running = true, live = true, stream = "main", children = undefined as unknown } = {}) =>
  renderToStaticMarkup(<UIProvider><Timeline activity={streamActivity(entries, "s", stream)} running={running}
    act={async () => undefined} live={live} target="Loxomi" reason="">{children as never}</Timeline></UIProvider>);
const paper = (html: string) => /<div class="paper">([\s\S]*)<\/div><\/div><button/.exec(html)?.[1] ?? "";
const unescape = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const LINE = /<p class="turnActivity my-3 min-w-0 text-sm text-muted-foreground" role="status" aria-live="polite" aria-atomic="true"><span class="turnActivityText block truncate" aria-hidden="true" title="([^"]*)">([^<]*)<\/span><span class="sr-only">([^<]*)<\/span><\/p>/g;
// Every line in the markup: its title, visible text and spoken text. The whole <p> must match LINE, so
// anything extra inside it (a button, icon, tabindex, disclosure) fails here.
function lines(html: string) {
  const all = (html.match(/<p class="turnActivity/g) ?? []).length;
  const found = [...html.matchAll(LINE)].map(m => ({ title:unescape(m[1]!), text:unescape(m[2]!), said:m[3]!, at:m.index! }));
  assert.equal(found.length, all, "every line is exactly the plain-text shape");
  return found;
}
const one = (html: string) => {
  const found = lines(html);
  assert.equal(found.length, 1, "exactly one line");
  return found[0]!;
};
const textOf = (html: string) => lines(html)[0]?.text ?? null;

test("a running turn with no events yet: one status element saying Thinking…, and no welcome or loading", () => {
  const html = render([]);
  const line = one(html);
  assert.equal(line.text, "Thinking…");
  assert.equal(line.title, "Thinking…");
  assert.equal(line.said, "", "spoken only once the text has held (useAnnounced)");
  assert.equal((paper(html).match(/role="status"/g) ?? []).length, 1, "the only status in the transcript");
  assert.doesNotMatch(html, /threadEmpty|Loading conversation|What are we working on/);
  assert.equal(THINKING, "Thinking…");
});

test("thinking → call A (intent) → result → call B (name only) → reply: Thinking…, A's intent, Thinking…, B's name; gone after turn.completed", () => {
  const steps = [say("Check the release"), thinking(), call("a", { intent:"Reading the release notes" }), result("a"),
    call("b", { tool:"mcp__github__get_pr" }), reply("The release is ready."), done()];
  const want = ["Thinking…", "Thinking…", "Fixture read · Reading the release notes", "Thinking…", "Get pr", "Get pr", null];
  for (let i = 1; i <= steps.length; i++) {
    const html = render(steps.slice(0, i));
    assert.equal(textOf(html), want[i - 1], "step " + i);
    if (want[i - 1]) {
      one(html);
      // In the flow after the turn's last row.
      const body = paper(html);
      assert.ok(body.lastIndexOf('<div class="entry">') < body.indexOf('<p class="turnActivity'), "step " + i + ": after the last row");
    }
  }
  // The reply is its own message, intact and separate from the line.
  const replied = render(steps.slice(0, 6));
  assert.match(replied, /<article class="agent"[^>]*>[\s\S]*The release is ready\.[\s\S]*<\/article>/);
  assert.doesNotMatch(/<p class="turnActivity[\s\S]*?<\/p>/.exec(replied)![0], /release is ready/);
  // Finished (the directory may still say running for a moment): no line, and the rows are untouched.
  const finished = render(steps);
  assert.equal(lines(finished).length, 0);
  assert.equal((finished.match(/<article\b/g) ?? []).length, 2);
});

test("overlapping calls: still one line, showing the latest open call", () => {
  const base = [say("Run everything"), call("a", { intent:"Running unit tests" }), call("b", { intent:"Running lint" }),
    call("c", { intent:"Building the app" })];
  assert.equal(one(render(base)).text, "Fixture read · Building the app");
  assert.equal(one(render([...base, result("b")])).text, "Fixture read · Building the app");
  assert.equal(one(render([...base, result("c")])).text, "Fixture read · Running lint", "the latest one still running");
  assert.equal(one(render([...base, result("c"), result("b"), result("a")])).text, "Thinking…");
  // A call id seen again moves to the end (a re-sent call is the latest activity).
  assert.equal(one(render([...base, call("a", { intent:"Running unit tests again" })])).text, "Fixture read · Running unit tests again");
  // Every call is kept in order for the line's minimum display (useActivityLine), never shown as a list.
  assert.deepEqual(streamActivity(base, "s", "main").turn.calls.map(c => c.label),
    ["Fixture read · Running unit tests", "Fixture read · Running lint", "Fixture read · Building the app"]);
});

test("stop or cancel, failure and an ended run: the line clears; a failed turn keeps its Alert", () => {
  const turn = [say("Deploy"), call("d", { intent:"Deploying staging" })];
  for (const stopReason of ["aborted", "interrupted", "cancelled"])
    assert.equal(lines(render([...turn, done({ stopReason })])).length, 0, stopReason + ": gone even while the directory says running");
  const failed = render([...turn, done({ stopReason:"error", error:"No account can run this turn." })]);
  assert.equal(lines(failed).length, 0, "failure: no line");
  assert.match(failed, /data-slot="alert"[\s\S]*Turn failed[\s\S]*No account can run this turn\./, "the #1654 Alert stays");
  assert.equal(lines(render(turn, { running:false })).length, 0, "the directory says idle: no line");
  // A new turn after the failure brings it back, from that turn's events only.
  assert.equal(one(render([...turn, done({ stopReason:"error", error:"x" }), say("Try again")])).text, "Thinking…");
});

test("a finished turn replayed, reloaded or reconnected: no line, no activity rows, the same markup as live-then-finished", () => {
  const turn = [say("Summarize"), thinking(), call("s", { intent:"Reading the changelog" }), result("s"), reply("Here it is."), done()];
  const liveThenFinished = render(turn, { running:false });
  for (const [name, html] of [
    ["reload", render(turn, { running:false })],
    ["replayed twice", render([...turn, ...turn], { running:false })],
    ["reconnecting", render(turn, { running:false, live:false })],
    ["directory still running", render(turn)],
  ] as const) {
    assert.equal(lines(html).length, 0, name);
    assert.doesNotMatch(html, /turnActivity|Thinking…|Reading the changelog|activityLine|progressLine/, name);
    assert.ok(paper(html) === paper(liveThenFinished), name + ": the same transcript");
  }
  assert.ok(render(turn, { running:false }) === liveThenFinished);
});

test("safety: no input, output, thinking body or secret; intents are cleaned and clipped to one line", () => {
  const html = render([say("Go"), thinking(), call("x", { intent:"Reading\tthe\n\nnotes\u0007  now", input:{ token:SECRET } }),
    result("x", { isError:true }), call("y", { tool:"fixture_write" })]);
  assert.doesNotMatch(html, new RegExp(SECRET + "|private reasoning|/notes\"|output "));
  assert.equal(one(html).text, "Fixture write");
  assert.equal(toolLabel({ intent:"Reading\tthe\n\nnotes\u0007  now", tool:"read" }), "Read · Reading the notes now");
  assert.equal(toolLabel({ intent:"Checking configuration", tool:"read" }), "Read · Checking configuration", "the r5 example");
  assert.equal(toolLabel({ reason:" Update  UI ", tool:"edit" }), "Edit · Update UI", "an older host's reason");
  assert.equal(toolLabel({ intent:"  ", tool:"mcp__loxomi__factory_task" }), "Factory task", "no intent: the name alone");
  assert.equal(toolLabel({ intent:"Planning" }), "Planning", "no name: the intent alone");
  assert.equal(toolLabel({ input:{ token:SECRET } }), "Working…", "no intent and no name");
  assert.equal(toolLabel(null), "Working…");
  assert.deepEqual(["bash", "mcp__github__get_pr", "fixture-deploy_now", "__", ""].map(readableTool), ["Bash", "Get pr", "Fixture deploy now", "", ""]);
  const long = "Reviewing " + "the very long plan ".repeat(40);
  const label = toolLabel({ intent:long, tool:"fixture_read" });
  assert.ok(label.startsWith("Fixture read · Reviewing the very long plan"));
  assert.ok(label.length <= 300 && label.length > 290, "clipped to at most 300 characters: " + label.length);
  assert.ok(label.endsWith("…"));
  const shown = one(render([say("Go"), call("l", { intent:long })]));
  assert.equal(shown.text, label);
  assert.equal(shown.title, label, "the clipped text is also the title");
  assert.match(render([say("Go"), call("l", { intent:long })]), /class="turnActivityText block truncate"/, "one line with an ellipsis (truncate)");
});

test("no disclosure or control: no aria-expanded, chevron, button, tabindex, details or icon in or around the line", () => {
  const html = render([say("Go"), call("a", { intent:"Reading files" })]);
  one(html); // the exact plain shape
  const body = paper(html);
  assert.doesNotMatch(body, /\saria-expanded=|\saria-controls=|lucide-chevron|<details|<summary/);
  // The only buttons are the message's Copy; the only focus targets are the article and that Copy.
  assert.equal((body.match(/<button\b/g) ?? []).length, 1);
  assert.equal((body.match(/tabindex="/g) ?? []).length, 1);
});

test("placement: inside the transcript's paper, after the last row and before pending Decisions; never fixed, sticky or bottom-anchored", () => {
  const html = render([say("Deploy"), reply("Starting."), call("d", { intent:"Preparing the deploy" })]);
  const body = paper(html);
  const at = body.indexOf('<p class="turnActivity');
  assert.ok(at > body.lastIndexOf('<div class="entry">'), "after the last row");
  assert.ok(at > body.lastIndexOf("</article>"), "after the last message");
  assert.equal(body.slice(at).replace(LINE, ""), "", "the last thing in the transcript");
  assert.doesNotMatch(/<p class="turnActivity[\s\S]*?<\/p>/.exec(html)![0], /style=|fixed|sticky|bottom-|absolute/);
  const css = readFileSync(join(import.meta.dir, "../app/timeline.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const ruleBodies = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => /turnActivity/.test(m[1]!)).map(m => m[2]!);
  assert.equal(ruleBodies.length, 1);
  for (const body of ruleBodies) assert.doesNotMatch(body, /position|bottom|inset|top:/);
  const globals = readFileSync(join(import.meta.dir, "../app/globals.css"), "utf8");
  assert.doesNotMatch(globals, /turnActivity/, "globals.css (owner-dirty) is untouched");
});

test("motion: the shimmer runs only without reduced motion and with normal colours; otherwise static readable text", () => {
  const css = readFileSync(join(import.meta.dir, "../app/timeline.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const start = css.indexOf("@media (prefers-reduced-motion:no-preference) and (forced-colors:none)");
  assert.ok(start >= 0);
  let depth = 0, end = css.indexOf("{", start);
  for (; end < css.length; end++) { if (css[end] === "{") depth++; else if (css[end] === "}" && --depth === 0) break; }
  const motion = css.slice(start, end + 1);
  assert.match(motion, /\.turnActivity > \.turnActivityText\s*\{[^}]*animation:turnActivityShimmer[^}]*color:transparent|\.turnActivity > \.turnActivityText\s*\{[^}]*color:transparent[^}]*animation:turnActivityShimmer/);
  const outside = css.slice(0, start) + css.slice(end + 1);
  assert.doesNotMatch(outside, /animation|color:transparent|background-clip/, "reduced motion and forced colours: plain text");
  assert.match(outside, /@keyframes turnActivityShimmer/);
  // The markup never carries an animation class, so nothing moves under prefers-reduced-motion.
  assert.doesNotMatch(/<p class="turnActivity[\s\S]*?<\/p>/.exec(render([]))![0], /animate-/);
});

test("waiting on a decision: nothing shows, Decisions speaks; the line returns once it's resolved or answered", () => {
  const asked = [say("Deploy"), call("d", { tool:"fixture_deploy", intent:"Deploying staging" }),
    ev("approval.requested", { approvalId:"apr_1", callId:"d", tool:"fixture_deploy", input:{ token:SECRET } })];
  assert.equal(lines(render(asked)).length, 0, "an open approval: no Thinking…, no tool line");
  assert.equal(streamActivity(asked, "s", "main").turn.waiting, true);
  const resolved = [...asked, ev("approval.resolved", { approvalId:"apr_1", resolution:"approved" })];
  assert.equal(one(render(resolved)).text, "Fixture deploy · Deploying staging", "resolved: the call still running");
  assert.equal(one(render([...resolved, result("d")])).text, "Thinking…");
  // Questions carry { id } on the host.
  const question = [say("Plan it"), ev("question.asked", { id:"q1", question:"Which region?" })];
  assert.equal(lines(render(question)).length, 0, "an open question: nothing");
  assert.equal(one(render([...question, ev("question.answered", { id:"q1", answer:"EU" })])).text, "Thinking…");
  assert.equal(one(render([...question, ev("question.cancelled", { id:"q1" })])).text, "Thinking…");
  // Decisions showing below the transcript (conversation.tsx's children) hide it too, whatever the events say.
  const decisions = render([say("Deploy"), call("d", { intent:"Deploying" })], { children:<section className="decisions" id="pendingDecisions">decide here</section> });
  assert.equal(lines(decisions).length, 0);
  assert.match(decisions, /<section class="decisions" id="pendingDecisions">decide here<\/section>/, "Decisions stays as it is");
  // A decision left open when its turn ended doesn't hold back the next turn.
  assert.equal(one(render([...asked, done({ stopReason:"aborted" }), say("Again")])).text, "Thinking…");
});

test("streams are separate: a branch's open call never shows on main, and main's never on the branch", () => {
  const entries = [say("Main work"), call("m", { intent:"Main tool" }), say("Branch work", "fix"), call("b", { intent:"Branch tool" }, "fix")];
  assert.equal(one(render(entries)).text, "Fixture read · Main tool");
  assert.equal(one(render(entries, { stream:"fix" })).text, "Fixture read · Branch tool");
  // Main's turn completes: main's line goes, the branch's stays.
  assert.equal(lines(render([...entries, done()])).length, 0, "main ended");
  assert.equal(one(render([...entries, done()], { stream:"fix" })).text, "Fixture read · Branch tool");
});

test("activityLine: only while running, and never while this turn's completion is the last event", () => {
  const open = { label:"Reading", calls:[], waiting:false, ended:null };
  const ended = { label:"Thinking…", calls:[], waiting:false, ended:"c1" };
  assert.equal(activityLine(open, true), "Reading");
  assert.equal(activityLine(open, false), null);
  assert.equal(activityLine(ended, true), null, "just completed, directory not caught up");
  assert.equal(activityLine(ended, true, "c1"), "Thinking…", "the completion was already last when running switched on");
  assert.equal(activityLine(ended, true, null, "c1"), "Thinking…", "the directory kept saying running past it");
  assert.equal(activityLine(ended, true, "c0", "c0"), null, "an older completion doesn't count");
  assert.equal(activityLine({ ...open, waiting:true }, true), null, "an open decision");
  assert.equal(activityLine(open, true, undefined, undefined, true), null, "Decisions showing");
});

console.log(`${passes} passed`);
