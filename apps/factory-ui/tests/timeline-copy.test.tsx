import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import Timeline from "../app/timeline";
import { UIProvider } from "../app/ui";
import { streamActivity } from "../lib/activity";

function test(name: string, check: () => void) { check(); console.log("PASS", name); }

// Synthetic rows: a human message, an agent reply and a tool call with output.
const at = (s: number) => new Date(Date.UTC(2026, 11, 13, 10, 0, s)).toISOString();
const rows = [
  { sessionId:"s", id:"1", ts:at(0), kind:"message.user", author:{ kind:"user", id:"aakash" }, payload:"hello" },
  { sessionId:"s", id:"2", ts:at(1), kind:"tool.call", author:{ kind:"agent", id:"main" }, payload:{ tool:"read", callId:"c1", input:{ path:"a" } } },
  { sessionId:"s", id:"3", ts:at(2), kind:"tool.result", author:{ kind:"agent", id:"main" }, payload:{ callId:"c1", output:"file text" } },
  { sessionId:"s", id:"4", ts:at(3), kind:"message.agent", author:{ kind:"agent", id:"main" }, payload:"hi there" },
];
const html = renderToStaticMarkup(<UIProvider><Timeline activity={streamActivity(rows, "s", "main")} running={false}
  act={async () => undefined} live target="Loxomi" reason=""/></UIProvider>);

// Each message <article> with its footer and the copy button inside it.
const articles = [...html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/g)].map(m => ({ attrs:m[1]!, body:m[2]! }));

test("each chat message renders its copy button inside article > footer.messageMeta, label unchanged", () => {
  assert.equal(articles.length, 2);
  for (const [i, kind] of ["human", "agent"].entries()) {
    const a = articles[i]!;
    assert.match(a.attrs, new RegExp('class="' + kind + '"'));
    // Tap target for touch: focusable by pointer, not in the tab order.
    assert.match(a.attrs, /tabindex="-1"/);
    const footer = /<footer class="messageMeta">([\s\S]*?)<\/footer>/.exec(a.body)?.[1];
    assert.ok(footer, kind + " footer");
    const buttons = footer!.match(/<button\b[^>]*>/g) ?? [];
    assert.equal(buttons.length, 1, kind + " one button");
    assert.match(buttons[0]!, /class="[^"]*\bcopy\b/);
    assert.match(buttons[0]!, /aria-label="Copy text"/);
    // At rest there is no feedback, so the CSS keeps it hidden until hover or focus.
    assert.doesNotMatch(buttons[0]!, /data-feedback/);
    // A real <button>: keyboard focusable, stays in the tab order.
    assert.doesNotMatch(buttons[0]!, /tabindex="-1"|\sdisabled(=""|[\s>])/);
  }
});

// #1675: tool calls and outputs are no longer rows, so the only copy buttons are the messages' own.
test("no copy button outside message articles: the tool call and its output leave no row", () => {
  const outside = html.replace(/<article\b[\s\S]*?<\/article>/g, "");
  assert.deepEqual(outside.match(/<button\b[^>]*\bcopy\b[^>]*>/g) ?? [], []);
  assert.doesNotMatch(html, /class="[^"]*\b(output|log)\b/);
  assert.doesNotMatch(html, /file text|"path"/);
});

// CSS regression: the rules target only message articles, never .output or .log.
const css = readFileSync(join(import.meta.dir, "../app/timeline.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const target = "article:is(.human,.agent)";
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector:m[1]!.trim(), body:m[2]!.trim() }));
const media = (query: string) => {
  const start = css.indexOf("@media " + query);
  assert.ok(start >= 0, "missing @media " + query);
  const open = css.indexOf("{", start);
  let depth = 0, i = open;
  for (; i < css.length; i++) { if (css[i] === "{") depth++; else if (css[i] === "}" && --depth === 0) break; }
  return { inner:css.slice(open + 1, i), whole:css.slice(start, i + 1) };
};

test("timeline.css hides message copy buttons at rest with opacity, and the hidden spot can't be clicked", () => {
  const rest = rules.find(r => r.selector === target + " > .messageMeta > button.copy" && /opacity:0/.test(r.body));
  assert.ok(rest, "rest rule");
  assert.match(rest!.body, /pointer-events:none/);
  assert.doesNotMatch(css, /visibility\s*:\s*hidden|display\s*:\s*none/, "would drop the button from the tab order or shift layout");
});

test("pointer devices: hover on content or footer and :has(:focus-visible) reveal; no unconditional :focus-within", () => {
  const { inner } = media("(hover:hover)");
  assert.match(inner, /article\.human:has\(> \.plain:hover, > \.messageMeta:hover\) > \.messageMeta > button\.copy/);
  assert.match(inner, /article\.agent:has\(> \.markdown :is\([^)]*\):hover, > \.messageMeta:hover\) > \.messageMeta > button\.copy/);
  assert.match(inner, /article:is\(\.human,\.agent\):has\(:focus-visible\) > \.messageMeta > button\.copy/);
  assert.doesNotMatch(inner, /:focus-within/);
  // The article-level :hover is only used to keep globals' name/time fade, never to reveal the button.
  for (const r of [...inner.matchAll(/([^{}]+)\{([^{}]*)\}/g)])
    if (/opacity:1/.test(r[2]!)) assert.doesNotMatch(r[1]!, /article(:is\(\.human,\.agent\)|\.agent|\.human):hover/);
});

test("no hover or focus-within reveal outside the media guards; feedback reveal is time-limited", () => {
  const outside = css.replace(media("(hover:hover)").whole, "").replace(media("(hover:none)").whole, "")
    .replace(media("(prefers-reduced-motion:no-preference)").whole, "");
  assert.doesNotMatch(outside, /:hover|:focus-within/);
  assert.match(outside, /button\.copy\[data-feedback\]\s*\{\s*opacity:1/);
});

test("touch: tap-to-reveal via :focus-within sits under hover:none", () => {
  assert.match(media("(hover:none)").inner, /article:is\(\.human,\.agent\):focus-within > \.messageMeta > button\.copy\s*\{\s*opacity:1; pointer-events:auto/);
});

test("blank row space isn't a hover target: footers hug their controls, the article itself never reveals", () => {
  assert.ok(rules.some(r => r.selector === target + " > .messageMeta" && /width:fit-content/.test(r.body)));
  assert.ok(rules.some(r => r.selector === "article.human > .messageMeta" && /margin-left:auto/.test(r.body)));
  // SSR: the hover targets are the message's direct children, content then footer.
  for (const [i, content] of [/<div\b[^>]*class="[^"]*\bplain\b/, /<div\b[^>]*class="markdown"/].entries()) {
    const body = articles[i]!.body;
    assert.match(body, content);
    assert.ok(body.search(content) < body.indexOf('<footer class="messageMeta">'));
  }
});

test("globals.css focus-within fade is overridden so a click doesn't pin name/time", () => {
  const { inner } = media("(hover:hover)");
  assert.match(inner, /article\.human:not\(:hover\):not\(:has\(:focus-visible\)\) > \.messageMeta\s*\{\s*opacity:0/);
  assert.match(inner, /article\.agent:not\(:hover\):not\(:has\(:focus-visible\)\) > \.messageMeta > :is\(span,time\)\s*\{\s*opacity:0/);
});

test("every rule is scoped to message articles, never .output or .log, apart from the running turn's line", () => {
  // #1851: the turn line's shimmer (one rule under motion and colour queries, plus its keyframes) is the
  // only other thing in timeline.css, and it never touches messages, .output or .log.
  const keyframes = css.indexOf("@keyframes turnActivityShimmer");
  assert.ok(keyframes >= 0, "the line's keyframes");
  let depth = 0, end = css.indexOf("{", keyframes);
  for (; end < css.length; end++) { if (css[end] === "{") depth++; else if (css[end] === "}" && --depth === 0) break; }
  const copyCss = css.slice(0, keyframes) + css.slice(end + 1);
  const line = rules.filter(r => r.selector.startsWith(".turnActivity"));
  assert.deepEqual(line.map(r => r.selector), [".turnActivity > .turnActivityText"]);
  assert.doesNotMatch(copyCss, /@keyframes|\bfrom\s*\{/);
  for (const r of [...copyCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector:m[1]!.trim() })).filter(r => !r.selector.startsWith(".turnActivity"))) {
    for (const sel of r.selector.split(/,(?![^(]*\))/).map(s => s.trim()).filter(Boolean)) {
      assert.match(sel, /^article(:is\(\.human,\.agent\)|\.human|\.agent)/, "unscoped selector: " + sel);
      assert.doesNotMatch(sel, /\.output|\.log\b/);
    }
  }
});

test("transitions only run without reduced motion", () => {
  const motion = media("(prefers-reduced-motion:no-preference)");
  assert.match(motion.inner, /transition:opacity/);
  assert.doesNotMatch(css.replace(motion.whole, ""), /transition/);
});

test("timeline.tsx imports timeline.css", () => {
  assert.match(readFileSync(join(import.meta.dir, "../app/timeline.tsx"), "utf8"), /import "\.\/timeline\.css";/);
});

// #847: the blank side of a short agent line belongs to no hover target.
const list = (sel: string) => sel.split(",").map(s => s.trim()).filter(Boolean);
const fitRule = rules.find(r => r.selector.startsWith("article.agent > .markdown :is(") && /width:fit-content/.test(r.body));
const fit = list(/:is\(([^)]*)\)/.exec(fitRule?.selector ?? "")?.[1] ?? "");
const revealTargets = (block: string) => [...block.matchAll(/article\.agent:has\(> \.markdown :is\(([^)]*)\):hover, > \.messageMeta:hover\)/g)].map(m => list(m[1]!));
const hover = revealTargets(media("(hover:hover)").inner)[0] ?? [];
const headings = ["h1", "h2", "h3", "h4", "h5", "h6"];

test("no reveal keys on .markdown:hover or on a list/quote container", () => {
  assert.doesNotMatch(css, /\.markdown:hover/);
  assert.doesNotMatch(css, /> \.markdown:hover/);
  for (const block of [media("(hover:hover)").inner, media("(prefers-reduced-motion:no-preference)").inner]) {
    const found = revealTargets(block);
    assert.equal(found.length, 1, "one agent reveal rule");
    assert.deepEqual(found[0], ["p", ...headings, "li", "pre", ".tableScroll"]);
  }
  for (const container of ["ul", "ol", "blockquote", ".markdown", "table"]) assert.ok(!hover.includes(container), container);
});

test("agent text blocks are fit-content with max-width:100%; pre and tables are not narrowed", () => {
  assert.ok(fitRule, "fit-content rule");
  assert.match(fitRule!.body, /max-width:100%/);
  assert.deepEqual(fit, ["p", ...headings, "blockquote", "ul", "ol", "li"]);
  for (const wide of ["pre", "table", ".tableScroll", "code", "div"]) assert.ok(!fit.includes(wide), wide);
  for (const r of rules) if (/fit-content|max-width/.test(r.body))
    assert.doesNotMatch(r.selector, /\bpre\b|\btable\b|tableScroll/);
});

test("human messages keep the bubble and footer as their only hover targets", () => {
  assert.match(css, /article\.human:has\(> \.plain:hover, > \.messageMeta:hover\)/);
  assert.ok(!rules.some(r => /article\.human[^,{]*\.markdown/.test(r.selector)));
});

// SSR: walk real agent-reply markup. Every block is either a hover target that hugs its text (or is
// wide content: pre, table), or a non-target container. Every piece of text sits in some hover target.
const replies = [
  "hi there",
  "- a\n- a much longer list item than the first one\n  - nested",
  "> short\n>\n> a longer second paragraph inside the quote",
  "# Title\n\nshort\n\n```\ncode line\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |",
];
const agentRows = replies.map((payload, i) => ({ sessionId:"s", id:"r" + i, ts:at(10 + i), kind:"message.agent",
  author:{ kind:"agent", id:"main" }, payload }));
const agentHtml = renderToStaticMarkup(<UIProvider><Timeline activity={streamActivity(agentRows, "s", "main")} running={false}
  act={async () => undefined} live target="Loxomi" reason=""/></UIProvider>);
type Node = { tag: string; cls: string[]; parent?: Node };
const voids = new Set(["br", "hr", "img", "input", "col", "wbr"]);
function texts(html: string) {
  const out: { text: string; path: Node[] }[] = [];
  let top: Node | undefined;
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/g)) {
    if (m[4] !== undefined) {
      if (!m[4].trim()) continue;
      const path: Node[] = [];
      for (let n = top; n; n = n.parent) path.unshift(n);
      out.push({ text: m[4], path });
    } else if (m[1]) top = top?.parent;
    else if (!voids.has(m[2]!) && !m[3]!.endsWith("/")) {
      top = { tag: m[2]!, cls: /class="([^"]*)"/.exec(m[3]!)?.[1]?.split(/\s+/) ?? [], parent: top };
    }
  }
  return out;
}
const matches = (n: Node, sel: string) => sel.startsWith(".") ? n.cls.includes(sel.slice(1)) : n.tag === sel;
const blocks = new Set(["p", ...headings, "blockquote", "ul", "ol", "li", "pre", "div", "table"]);

test("SSR: a short agent reply's text sits in a fit-content hover target, so its blank side is in none", () => {
  const all = texts(agentHtml).filter(t => t.path.some(n => n.cls.includes("markdown")));
  assert.ok(all.length >= 10, "agent markdown text found");
  for (const { text, path } of all) {
    const md = path.findIndex(n => n.cls.includes("markdown"));
    assert.equal(path[md - 1]?.tag, "article", "markdown is a direct child of the article");
    assert.ok(path[md - 1]!.cls.includes("agent"));
    const inside = path.slice(md + 1).filter(n => blocks.has(n.tag));
    assert.ok(inside.length, "text in a block: " + text);
    // Text reveals: some enclosing block is a hover target.
    assert.ok(inside.some(n => hover.some(sel => matches(n, sel))), "text outside every hover target: " + text);
    for (const n of inside) {
      const target = hover.some(sel => matches(n, sel));
      const wide = n.tag === "pre" || n.cls.includes("tableScroll") || n.tag === "table";
      // A hover target hugs its text unless it is wide content; a non-target container hugs too.
      if (!wide) assert.ok(fit.some(sel => matches(n, sel)), n.tag + " isn't fit-content (" + text + ")");
      if (["ul", "ol", "blockquote"].includes(n.tag)) assert.ok(!target, n.tag + " container is a hover target");
    }
  }
  const short = all.find(t => t.text === "hi there")!;
  assert.deepEqual(short.path.slice(-3).map(n => n.tag), ["article", "div", "p"]);
});
