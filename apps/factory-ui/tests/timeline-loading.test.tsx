// Agent switch without the empty-welcome flash (#1738, Aakash #1730). Until a chat's history has loaded
// (live), an empty transcript shows a small docked "Loading conversation…" status, never .threadEmpty
// (the welcome and its centered composer). Cached rows show at once. The welcome is only for a chat
// that loaded and is empty. SSR of the real Timeline and Conversation; synthetic data only.
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import Timeline from "../app/timeline";
import Conversation from "../app/conversation";
import { UIProvider } from "../app/ui";
import { emptyTranscript, streamActivity } from "../lib/activity";
import { feedFor } from "../lib/chat-memory";
import type { Entry, Session } from "../lib/protocol";

let passes = 0;
function test(name: string, check: () => void) { check(); passes++; console.log("PASS", name); }

const at = (s: number) => new Date(Date.UTC(2026, 11, 13, 10, 0, s)).toISOString();
const msg = (session: string, n: number, kind = n % 2 ? "message.agent" : "message.user"): Entry => ({
  sessionId:session, id:session + "_" + n, ts:at(n), kind, payload:session + " says " + n,
  author:kind === "message.user" ? { kind:"user", id:"aakash" } : { kind:"agent", id:"main" } });
const render = (entries: Entry[], { live = false, running = false, children = undefined as unknown, reason = "", session = "s", direct = false } = {}) =>
  renderToStaticMarkup(<UIProvider><Timeline activity={streamActivity(entries, session, "main")} running={running}
    act={async () => undefined} live={live} target="builder" reason={reason} direct={direct}>{children as never}</Timeline></UIProvider>);

const LOADING = /<p class="m-0 flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground" role="status"><svg[^>]*class="lucide lucide-loader-circle animate-spin motion-reduce:animate-none"[^>]*aria-hidden="true"|<p class="m-0 flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground" role="status"><svg[^>]*aria-hidden="true"[^>]*class="lucide lucide-loader-circle animate-spin motion-reduce:animate-none"/;
const loading = (html: string) => {
  const shown = /Loading conversation…/.test(html);
  if (shown) {
    assert.match(html, LOADING, "the LoaderCircle pattern: aria-hidden icon, spin with reduced-motion off, status text");
    assert.match(html, /<\/svg> Loading conversation…<\/p>/);
    // One status in the transcript (Conversation's heading and composer have their own elsewhere).
    const start = html.indexOf('<div class="paper">');
    const paper = html.slice(start, start + html.slice(start).search(/<button[^>]*\blatest\b/));
    assert.equal((paper.match(/role="status"/g) ?? []).length, 1, "one status in the transcript");
  }
  return shown;
};
const welcome = (html: string) => /class="empty threadEmpty"/.test(html);
const articles = (html: string) => (html.match(/<article\b/g) ?? []).length;

test("emptyTranscript: loading until live, welcome only for a loaded empty chat, nothing over rows, a run or decisions", () => {
  const table: [number, boolean, boolean, boolean, ReturnType<typeof emptyTranscript>][] = [
    [0, false, false, false, "loading"], [0, false, true, false, "loading"], [0, false, false, true, "loading"],
    [0, true, false, false, "welcome"], [0, true, true, false, null], [0, true, false, true, null],
    [3, false, false, false, null], [3, true, false, false, null], [3, false, true, true, null],
  ];
  for (const [rows, live, running, children, want] of table)
    assert.equal(emptyTranscript(rows, live, running, children), want, JSON.stringify({ rows, live, running, children }));
});

test("emptyTranscript for an agent's chat (#2281): loading until live, then \"direct\" running or idle, nothing over rows or decisions", () => {
  const table: [number, boolean, boolean, boolean, ReturnType<typeof emptyTranscript>][] = [
    [0, false, false, false, "loading"], [0, false, true, false, "loading"], [0, false, false, true, "loading"],
    [0, true, false, false, "direct"], [0, true, true, false, "direct"], [0, true, false, true, null], [0, true, true, true, null],
    [3, false, false, false, null], [3, true, true, false, null], [3, true, false, false, null],
  ];
  for (const [rows, live, running, children, want] of table)
    assert.equal(emptyTranscript(rows, live, running, children, true), want, JSON.stringify({ rows, live, running, children }));
});

const DIRECT = /<p class="emptyDirect m-0 py-6 text-center text-sm text-muted-foreground">No direct messages yet<\/p>/;
test("an agent's chat (#2281): loaded with no rows says \"No direct messages yet\", docked, running or idle; never with loading, rows or decisions", () => {
  for (const running of [false, true]) {
    const html = render([], { live:true, running, direct:true });
    assert.match(html, DIRECT, "running=" + running);
    assert.ok(!welcome(html) && !loading(html), "no welcome (so the composer stays docked) and no loading status");
    assert.doesNotMatch(html, /What are we working on|Chat with/);
  }
  assert.match(render([], { live:true, running:true, direct:true }), /No direct messages yet<\/p>.*class="turnActivity /s,
    "a running turn's line shows below it, not instead of it");
  const first = render([], { direct:true });
  assert.ok(loading(first) && !DIRECT.test(first), "not live yet: Loading conversation…, not the empty state");
  assert.doesNotMatch(render([msg("s", 0)], { live:true, direct:true }), /No direct messages yet/);
  const decisions = render([], { live:true, direct:true, children:<section className="decisions">decide</section> });
  assert.doesNotMatch(decisions, /No direct messages yet/, "decisions show alone");
  // The Loxomi chat (not direct) keeps its welcome and, while running, shows only the turn's line.
  assert.ok(welcome(render([], { live:true })) && !DIRECT.test(render([], { live:true })));
  assert.doesNotMatch(render([], { live:true, running:true }), /No direct messages yet/);
});

test("EXISTING chat: first render (not live, no rows) is the docked status; then rows and live show messages only", () => {
  const first = render([]);
  assert.ok(loading(first), "Loading conversation… on the first render");
  assert.ok(!welcome(first), "no .threadEmpty, so the composer stays docked");
  assert.doesNotMatch(first, /Connecting to|What are we working on|Chat with/);
  // The replay can flush in batches before the live frame: rows while not live show at once, no status.
  const partial = render([msg("s", 0), msg("s", 1)]);
  assert.ok(!loading(partial) && !welcome(partial));
  assert.equal(articles(partial), 2);
  const loaded = render([msg("s", 0), msg("s", 1), msg("s", 2)], { live:true });
  assert.ok(!loading(loaded) && !welcome(loaded));
  assert.equal(articles(loaded), 3);
  assert.doesNotMatch(loaded, /role="status"/);
});

test("EMPTY chat: the status until live, then the welcome (the known docked → centered trade-off)", () => {
  const first = render([]);
  assert.ok(loading(first) && !welcome(first));
  const loaded = render([], { live:true });
  assert.ok(welcome(loaded) && !loading(loaded));
  assert.match(loaded, /<h2>What are we working on\?<\/h2>/);
  assert.match(render([], { live:true, reason:"Viewer · read only" }), /<h2>Chat with builder<\/h2>/);
});

test("CACHED chat: rows render immediately while it reconnects; no status, no welcome", () => {
  const cached = [msg("s", 0), msg("s", 1)];
  for (const live of [false, true]) {
    const html = render(cached, { live });
    assert.ok(!loading(html) && !welcome(html), "live=" + live);
    assert.equal(articles(html), 2);
  }
});

test("FAILED or offline load: never live, so the status stays and the welcome never shows", () => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const html = render([]);
    assert.ok(loading(html) && !welcome(html), "attempt " + attempt);
  }
  // With decisions below (children) the status still says the history isn't loaded.
  const withDecisions = render([], { children:<section className="decisions" id="pendingDecisions">decide</section> });
  assert.ok(loading(withDecisions) && !welcome(withDecisions));
  assert.match(withDecisions, /id="pendingDecisions"/);
});

test("a live chat with a running turn or decisions and no rows shows neither (unchanged from #1675)", () => {
  const running = render([], { live:true, running:true });
  assert.ok(!loading(running) && !welcome(running));
  const decisions = render([], { live:true, children:<section className="decisions">decide</section> });
  assert.ok(!loading(decisions) && !welcome(decisions));
});

// The real Conversation, as page.tsx mounts it on a switch (key=sessionId): its ledger status starts at
// "Loading history" for an uncached chat and "Connecting" for a cached one, so `live` is false at first.
const session = (id: string): Session => ({ sessionId:id, running:false, role:"owner", events:0, members:1, streams:0 });
const conversation = (id: string, offline = false) => renderToStaticMarkup(<UIProvider>
  <Conversation header={(controls, status) => <header>{controls}{status}</header>} project="p_load" session={session(id)}
    offline={offline} refresh={() => {}}/></UIProvider>);

test("Conversation on a switch to an uncached agent: the status, no welcome or centered layout, nothing from another chat", () => {
  feedFor("p_load\u0000sA").entries = [msg("sA", 0), msg("sA", 1)];   // the chat we came from, cached
  const html = conversation("sB");
  assert.ok(loading(html), "Loading conversation…");
  assert.ok(!welcome(html), "no .threadEmpty anywhere, so .dock isn't centered");
  assert.doesNotMatch(html, /sA says/, "nothing from the previous chat");
  assert.doesNotMatch(html, /Connecting to builder|What are we working on/);
});

test("Conversation on a switch back to a cached agent: its own rows at once, no status, no welcome", () => {
  const html = conversation("sA");
  assert.ok(!loading(html) && !welcome(html));
  assert.match(html, /sA says 0/);
  assert.match(html, /sA says 1/);
});

test("Conversation offline: the status (conversation's own error Alert sits above it), never the welcome", () => {
  const html = conversation("sOffline", true);
  assert.ok(loading(html) && !welcome(html));
});

console.log(`${passes} passed`);
