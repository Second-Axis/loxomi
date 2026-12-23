import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { headingState, StatusLine } from "../app/conversation";
import { UIProvider } from "../app/ui";

// #781: the conversation heading never says "Working"; with nothing to report there is no status row.
const base = { offline:false, error:false, available:true, status:"Live", paused:false };
const line = (p:Partial<Parameters<typeof StatusLine>[0]> = {}) => renderToStaticMarkup(<UIProvider>
  <StatusLine state={null} available waiting={0} queued={0} {...p}/></UIProvider>).replace(/<style[^]*?<\/style>/g, "");
const text = (html:string) => html.replace(/<[^>]+>/g, " ");

assert.equal(headingState(base), null, "a running or idle live worker has no heading state");
assert.equal(line({ state:headingState(base) }), "", "no empty .streamStatus");
assert.doesNotMatch(text(line({ state:headingState(base), waiting:0 })), /Working|Live/);
assert.equal(headingState({ ...base, paused:true }), "Paused");
assert.equal(headingState({ ...base, offline:true }), "Offline");
assert.equal(headingState({ ...base, error:true }), "Offline");
assert.equal(headingState({ ...base, available:false, status:"Live" }), "Connecting");
assert.equal(headingState({ ...base, available:false, status:"Reconnecting" }), "Reconnecting");
assert.match(text(line({ state:"Paused" })), /Paused/);
assert.match(text(line({ state:"Offline", available:false })), /Offline/);
const pending = line({ waiting:2 });
assert.match(text(pending), /2 pending/);
assert.doesNotMatch(text(pending), /Working/);
assert.match(line({ role:"owner" }), /class="role">owner</);
console.log("PASS the heading never shows Working, renders no empty status row, and keeps Paused, Offline and N pending");
