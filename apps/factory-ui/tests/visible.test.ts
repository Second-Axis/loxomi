// Task 394: a tool approval's arguments show what can't be seen. The set of characters is the host's own
// (packages/core/src/policy/visible.ts, loaded here by path: app/ and lib/ never import packages/).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { approvalText, type Approval } from "../lib/protocol";
import { visibleText } from "../lib/visible";

const approval = { id:"a", sessionId:"s", requester:"r", tool:"copy", capability:"policy:copy" } as Approval;
assert.equal(approvalText(approval, { from:"\u2067\u2066PROD\u2069 to \u2066STAGING\u2069\u2069", key:"ma\u200bin", say:"Größe 🚀" }),
  '{\n  "from": "[U+2067][U+2066]PROD[U+2069] to [U+2066]STAGING[U+2069][U+2069]",\n  "key": "ma[U+200B]in",\n  "say": "Größe 🚀"\n}');
console.log("PASS a tool's arguments show direction marks and zero-width characters by their code");

const host = resolve(import.meta.dirname, "../../../packages/core/src/policy/visible.ts");
if (existsSync(host)) {
  const core = (await import(host)).visibleText as (text:string) => string;
  for (let c = 0; c < 0xe1000; c++) {
    const text = "a" + String.fromCodePoint(c) + "b";
    if (visibleText(text) !== core(text)) assert.fail("differs from the host at U+" + c.toString(16));
  }
  assert.equal(visibleText("a\r\nb"), core("a\r\nb"));
  console.log("PASS the web UI and the host write out the same characters");
} else console.log("SKIP no host checkout beside the web UI");
