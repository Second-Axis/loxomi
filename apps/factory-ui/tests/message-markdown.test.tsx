import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import MessageMarkdown from "../app/message-markdown";

const markup = (text:string) => renderToStaticMarkup(<MessageMarkdown text={text}/>);

const table = markup([
  "Current results",
  "",
  "| Project | Status | Total |",
  "| :--- | :---: | ---: |",
  "| **Alpha** | `ready` | 21 |",
  "| A \\| B | [details](https://example.com) | 7 |",
  "",
  "End of results",
].join("\n"));
assert.match(table, /<p>Current results<\/p>/);
assert.match(table, /<div class="tableScroll"[^>]*role="region"[^>]*tabindex="0"><table>/i);
assert.match(table, /<thead><tr><th scope="col" style="text-align:left">Project<\/th>/);
assert.match(table, /<th scope="col" style="text-align:center">Status<\/th>/);
assert.match(table, /<td style="text-align:right">21<\/td>/);
assert.equal(table.match(/<td\b/g)?.length, 6);
assert.match(table, /<strong>Alpha<\/strong>/);
assert.match(table, /<code>ready<\/code>/);
assert.match(table, /A \| B/);
assert.match(table, /href="https:\/\/example.com"/);
assert.match(table, /<\/tbody><\/table><\/div>\s*<p>End of results<\/p>/);
console.log("PASS Markdown tables preserve columns, alignment, escaped pipes, formatting and surrounding prose");

const wide = "A | B | C | D | E | F | G | H\n---|---|---|---|---|---|---|---\n1|2|3|4|5|6|7|8";
const multiple = markup(wide + "\n\n" + wide);
assert.equal(multiple.match(/class="tableScroll"/g)?.length, 2);
assert.equal(multiple.match(/<td>/g)?.length, 16);
assert.doesNotMatch(markup("```\n" + wide + "\n```"), /<table>/);
assert.doesNotMatch(markup("A | B\n1 | 2"), /<table>/);
console.log("PASS Wide tables scroll independently and fenced code and plain pipes stay literal");

const restricted = markup("| Input | Image | Link |\n|---|---|---|\n| <img src='x'> | ![alt](https://example.com/x) | [unsafe](javascript:alert) |");
assert.match(restricted, /<table>/);
assert.doesNotMatch(restricted, /<img|<a\b|javascript:/i);
assert.match(restricted, /<span>alt<\/span>/);
console.log("PASS Table cells retain the chat restrictions on raw HTML, images and unsafe links");

// Text that looks like HTML. React escapes "<" in text, so every "<" left in the markup is an element the page made.
const elements = (html:string) => html.match(/<[a-z][^>]*>/gi) ?? [];
const shown = (html:string) => html.replace(/<br\/>/g, "\n").replace(/<[^>]*>/g, "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").trim();

const asWritten:Record<string,string[]> = {
  generics: ["Use List<String> and Map<String, List<Int>> here", "List<Button> or Vec<u> or Box<T>", "Promise<void>"],
  "<summary>": ["the text inside a <summary> disappears", "<summary>More</summary>", "<details><summary>More</summary>Hidden words</details>"],
  "an unknown tag": ["an <unknown-thing> here", "<widget>hello</widget>", "<Button size=\"lg\">Save</Button>", "press <kbd>K</kbd> now"],
  "an unclosed tag": ["an <b>open tag", "<div>never closed", "ends in <div", "ends in <a href=\"x", "only </section> closes"],
  "a comparison": ["a < b > c", "a<b>c", "if a <b and c> d", "1 <2 and 3> 2", "x <= y && y >= z"],
  "a comment": ["before <!-- a note --> after", "<!-- a note -->"],
};
for (const [name, texts] of Object.entries(asWritten)) {
  for (const text of texts) {
    const html = markup(text);
    assert.equal(shown(html), text, `${name}: ${text}`);
    assert.deepEqual(elements(html), ['<div class="markdown">', "<p>"], `${name}: ${text}`);
  }
  console.log(`PASS Text with ${name} is shown as written`);
}

assert.equal(markup("<details>\n<summary>More</summary>\n\n**inside**\n\n</details>").replace(/\n/g, ""),
  '<div class="markdown"><p>&lt;details&gt;<br/>&lt;summary&gt;More&lt;/summary&gt;</p><p><strong>inside</strong></p><p>&lt;/details&gt;</p></div>');
assert.match(markup("## A List<String>"), /<h2>A List&lt;String&gt;<\/h2>/);
assert.match(markup("- **Vec<T>**\n- <summary>x</summary>"), /<li><strong>Vec&lt;T&gt;<\/strong><\/li>\s*<li>&lt;summary&gt;x&lt;\/summary&gt;<\/li>/);
assert.match(markup("> <section>quoted"), /<blockquote>\s*<p>&lt;section&gt;quoted<\/p>\s*<\/blockquote>/);
assert.match(markup("| Type |\n|---|\n| List<String> |"), /<td>List&lt;String&gt;<\/td>/);
assert.match(markup("[List<String>](https://example.com)"), /<a [^>]*>List&lt;String&gt;<\/a>/);
assert.match(markup("`List<String>`"), /<code>List&lt;String&gt;<\/code>/);
console.log("PASS Tags keep their place in blocks, headings, lists, quotes, tables, links and code");

assert.match(markup("one<br>two<br/>three<BR />four"), /<p>one<br\/>\s*two<br\/>\s*three<br\/>\s*four<\/p>/);
assert.match(markup("| a |\n|---|\n| 1<br>2 |"), /<td>1<br\/>\s*2<\/td>/);
assert.match(markup("<div>1<br>2</div>"), /<p>&lt;div&gt;1<br\/>\s*2&lt;\/div&gt;<\/p>/);
console.log("PASS <br> breaks the line");

const attacks = [
  "<script>window.hit = 1</script>", "text <script src=\"https://example.com/x.js\"></script>", "<SCRIPT>window.hit = 1</SCRIPT>",
  "<style>body { display:none }</style>", "<iframe src=\"https://example.com\"></iframe>", "<iframe srcdoc=\"<script>window.hit = 1</script>\">",
  "<img src=x onerror=\"window.hit = 1\">", "a <b onclick=\"window.hit = 1\">b</b>", "<svg onload=\"window.hit = 1\"><circle/></svg>",
  "<br onmouseover=\"window.hit = 1\">", "<a href=\"javascript:window.hit=1\">go</a>", "<form action=\"https://example.com\"><input autofocus onfocus=\"window.hit = 1\"></form>",
  "<meta http-equiv=\"refresh\" content=\"0;url=https://example.com\">", "<base href=\"https://example.com\">", "<!--><script>window.hit = 1</script>-->",
  "<![CDATA[<script>window.hit = 1</script>]]>", "<?php window.hit ?>", "&lt;script&gt;window.hit = 1&lt;/script&gt;",
  "[go](javascript:window.hit=1)", "[go](JaVaScRiPt:window.hit=1)", "[go](java&#x73;cript:window.hit=1)", "[go][1]\n\n[1]: javascript:window.hit=1",
  "<javascript:window.hit=1>", "[go](data:text/html,<script>window.hit=1</script>)", "![x](javascript:window.hit=1)",
  "| a |\n|---|\n| <img src=x onerror=\"window.hit = 1\"> |", "- <script>window.hit = 1</script>\n- b",
];
// Only elements Markdown itself makes, and only these attributes with these values.
const allowed = /^<(?:div class="(?:markdown|tableScroll)"(?: role="region" aria-label="Message table" tabindex="0")?|p|h[1-6]|br\/|ul|ol|li|span|strong|em|code|pre|table|thead|tbody|tr|td|th scope="col"|a target="_blank" rel="noreferrer noopener" href="https?:\/\/[^"]*")>$/i;
for (const attack of attacks) for (let end = 1; end <= attack.length; end++) for (const text of [attack.slice(0, end), "See " + attack.slice(0, end)]) {
  const bad = elements(markup(text)).filter(e => !allowed.test(e));
  assert.deepEqual(bad, [], text);
}
assert.equal(shown(markup(attacks[0])), attacks[0]);
assert.equal(shown(markup(attacks[6])), attacks[6]);
assert.equal(markup("[go](javascript:window.hit=1)"), '<div class="markdown"><p><span>go</span></p></div>');
console.log(`PASS ${attacks.length} unsafe inputs, cut at every character, make no element or attribute of their own`);

// Task 645: links to places in LM. Without the workspace around it a message knows no chats, so the agent's words stay.
const link = markup("Go to [Fix **it**](lm:chat/01ABC) and [Task #9](lm:task/9)");
assert.match(link, /Go to <a role="link" tabindex="0" data-lm="chat\/01ABC"[^>]*>Fix <strong>it<\/strong><\/a> and <a role="link"[^>]*data-lm="task\/9"/i);
assert.doesNotMatch(link, /href|target=/, "it has no address to open");
for (const bad of ["lm:chat/", "lm:chat/a/b", "lm:chat/a?x=1", "lm:task/x", "lm:task/0", "lm:run/1", "LM:chat/a", "javascript:alert(1)//lm:chat/a", "lm:chat/" + "a".repeat(81)])
  assert.doesNotMatch(markup("[words](" + bad + ")"), /<a\b|javascript/i, bad);
assert.match(markup("[words](lm:run/1)"), /<span>words<\/span>/);
assert.match(markup("`[x](lm:chat/a)`"), /<code>\[x\]\(lm:chat\/a\)<\/code>/);
console.log("PASS a link to a place in LM has no address, and any other lm: link is plain words");
