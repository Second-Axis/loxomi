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
