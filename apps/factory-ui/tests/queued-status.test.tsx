// #745/#1261: the heading's "N queued" count. Where this chat's sends wait for their own key (keyed
// pickup), the pending entries in the composer show them, so the heading doesn't repeat the host's count.
// Without keyed pickup (an older host, #1261 rev 19) each entry leaves on its ack, so a branch's count
// shows, as before #745. #2281: an agent's own count (worker.queued) is its runtime delivery jobs, not
// messages from this chat, so an agent's chat never shows it, keyed or not. conversation.tsx keeps StatusLine's `queued` prop as on dev, so an uncommitted
// status block that reads `queued` still merges and compiles.
//   bun tests/queued-status.test.tsx [--file=<another conversation.tsx>]   render that copy instead
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import type { Session, Worker } from "../lib/protocol";

const file = process.argv.find(a => a.startsWith("--file="))?.slice(7);
const { default: Conversation, StatusLine } = await import(file ? resolve(file) : "../app/conversation");
const text = (html:string) => html.replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const { queueFor, chatKey } = await import("../lib/pending");
const worker:Worker = { name:"builder", agentId:"a_builder", running:true, paused:false, description:"", queued:2,
  interrupted:0, failed:0, mode:"on-demand", intervalMinutes:null, access:"coding" };
const render = (sessionId:string) => {
  const session:Session = { sessionId, running:true, role:"owner", events:0, members:1, streams:1 };
  const html = renderToStaticMarkup(<UIProvider>
    <Conversation header={(controls, status) => <header>{controls}<div data-status="">{status}</div></header>}
      project="p_queued" session={session} worker={worker} offline={false} refresh={() => {}}/>
  </UIProvider>);
  return { html, status: html.match(/<div data-status="">([^]*?)<\/header>/)?.[1] ?? "" };
};

// Keyed pickup: the host listed one of this chat's keyed inputs, so its entries settle by key.
queueFor(chatKey({ project:"p_queued", session:"s_keyed", stream:"main" })).restore([{ requestKey:"pk_held", text:"held" }]);
const keyed = render("s_keyed");
assert.ok(keyed.status.includes("streamStatus"), "the status row renders (the check below is not vacuous)");
assert.doesNotMatch(text(keyed.status), /queued/i, "a keyed chat shows no queued count, even when the host reports queued:2");
assert.doesNotMatch(text(keyed.html), /\b2 queued\b/i, "nowhere in the conversation either");
console.log("PASS keyed pickup: a host reporting queued:2 renders no \"queued\" text" + (file ? " (" + file + ")" : ""));

// No keyed pickup (nothing declared it): still no count from worker.queued, which counts the agent's
// delivery jobs (#2281).
const older = render("s_older");
assert.ok(older.status.includes("streamStatus"), "the status row renders (the check below is not vacuous)");
assert.doesNotMatch(text(older.status), /queued|waiting/i, "an agent's delivery-job count is never shown as queued messages");
assert.doesNotMatch(text(older.html), /\b2 queued\b/i, "nowhere in the conversation either");
console.log("PASS no keyed pickup: an agent reporting queued:2 renders no count (#2281)" + (file ? " (" + file + ")" : ""));

// StatusLine itself is unchanged from dev: it still shows a count when one is passed.
if (StatusLine) {
  const line = renderToStaticMarkup(<UIProvider><StatusLine state={null} available waiting={0} queued={2}/></UIProvider>);
  assert.match(text(line), /2 queued/);
  console.log("PASS StatusLine still renders a queued count it is given (prop kept as on dev)");
}
