// #2794: an agent's main chat takes at most 32,000 characters, the Factory queue's own cap (packages/core/src/factory/
// queue.ts, read here by path: app/ and lib/ never import packages/). The bridge refuses longer text on an agent's main
// chat with a 400 before the host sees it (an older host turns it into a code-less 503, "Delivery uncertain" with a
// Retry that can't succeed), plain chats and branch streams keep 100,000, and pending shows the host's own 400
// invalid_message as a refusal. The composer side is tests/agent-text-limit-dom.test.tsx. Synthetic text, a fake host.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import fixture from "./fixtures/file-attachments.json";
import PendingList from "../app/pending-list";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import { failureState, PendingQueue, uncertainText } from "../lib/pending";
import { agentTextLimit, agentTextLimitText } from "../lib/protocol";

let failures = 0;
async function test(name: string, check: () => Promise<void | "skip"> | void | "skip") {
  try { if (await check() !== "skip") console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 14).join("\n   ")); }
}
// Literal on purpose: a wrong constant fails these cases, not only the guard.
const AT = "a".repeat(32_000), OVER = "a".repeat(32_001);

const QUEUE = resolve(import.meta.dir, "../../../packages/core/src/factory/queue.ts");
await test("guard: agentTextLimit is the Factory queue's own cap (read from packages/core/src/factory/queue.ts by path); the copy says it", () => {
  if (!existsSync(QUEUE)) { console.log("SKIP guard: packages/core/src/factory/queue.ts is absent from this checkout, so the queue's cap can't be read"); return "skip"; }
  const source = readFileSync(QUEUE, "utf8");
  const text = /function text\(value: unknown, field: string, max = (\d[\d_]*)\)/.exec(source)?.[1];
  assert.ok(text, "queue.ts text() and its default max were found");
  assert.equal(Number(text!.replace(/_/g, "")), agentTextLimit, "text(): every task request and message text");
  // #2091's chatText (a delivery's own chat text) has the same cap; older hosts don't have it.
  const chat = /function chatText\([\s\S]*?value\.length > (\d[\d_]*)/.exec(source)?.[1];
  if (chat !== undefined) assert.equal(Number(chat.replace(/_/g, "")), agentTextLimit, "chatText()");
  assert.equal(agentTextLimit, 32_000);
  assert.equal(agentTextLimitText, "Agent messages can be up to 32,000 characters.");
});

// The real bridge against a fake host: "ag" is an agent's chat (its agentId is the session id) with a branch stream
// "b1"; "pl" is a plain chat.
const configured = () => projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const [project] = configured();
const hostCalls: { path: string; body?: Record<string, unknown> }[] = [];
let agents: () => Response = () => Response.json([{ name: "frontend-lead", agentId: "ag", running: false }]);
const host = async (url: string, init: RequestInit) => {
  const req = new Request(url, init);
  const path = new URL(req.url).pathname + new URL(req.url).search;
  const body = req.method === "POST" ? await req.json() as Record<string, unknown> : undefined;
  hostCalls.push({ path, body });
  if (path === "/agents") return agents();
  if (path === "/session/ag") return Response.json({ sessionId: "ag", role: "owner", streams: [{ streamId: "b1" }], attachments: fixture.capability });
  if (path === "/session/pl") return Response.json({ sessionId: "pl", role: "owner", streams: [], attachments: fixture.capability });
  return Response.json({ accepted: true, ...(typeof body?.requestKey === "string" ? { requestKey: body.requestKey } : {}) });
};
const call = (session: string, extra: Record<string, unknown>) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method: "POST", headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  body: JSON.stringify({ project: project.id, session, op: "send", ...extra }),
}), () => { throw new Error("no socket"); }, async () => ({ base: "http://127.0.0.1:1234", token: "sah_fixture_private" }), configured, host);
const sends = () => hostCalls.filter(c => /\/(message|images)$/.test(c.path));
const looked = () => hostCalls.filter(c => c.path === "/agents").length;
const file = { name: "settings.json", mediaType: "application/json", data: Buffer.from('{"retries":3}').toString("base64") };
const image = { mediaType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };

await test("bridge: an agent's main chat sends exactly 32,000 characters, without asking whose chat it is", async () => {
  hostCalls.length = 0;
  const r = await call("ag", { text: AT, requestKey: "k_at" });
  assert.equal(r.status, 200);
  assert.deepEqual(sends().map(c => [c.path, (c.body!.text as string).length]), [["/session/ag/message", 32_000]]);
  assert.equal(looked(), 0, "at or under the limit there's no extra read");
});

await test("bridge: 32,001 on an agent's main chat is a 400 text_too_long with the limit; no send reaches the host (text, files, images, steer)", async () => {
  for (const extra of [{ text: OVER }, { text: OVER, files: [file] }, { text: OVER, images: [image] }, { text: OVER, files: [file], images: [image] },
    { text: OVER, steer: true }]) {
    hostCalls.length = 0;
    const r = await call("ag", { ...extra, requestKey: "k_over" });
    assert.equal(r.status, 400, Object.keys(extra).join("+"));
    assert.deepEqual(await r.json(), { error: "Agent messages can be up to 32,000 characters.", code: "text_too_long", limit: 32_000 });
    assert.deepEqual(sends(), [], "the host never sees it: " + Object.keys(extra).join("+"));
    assert.equal(looked(), 1, "one read of /agents to know it's an agent's chat");
  }
});

await test("bridge: plain chats and an agent's branch stream keep 100,000; plain over 100,000 is refused as before", async () => {
  hostCalls.length = 0;
  for (const [session, extra, path] of [
    ["pl", { text: OVER }, "/session/pl/message"],
    ["pl", { text: "p".repeat(100_000) }, "/session/pl/message"],
    ["pl", { text: OVER, files: [file] }, "/session/pl/message"],
    ["ag", { text: OVER, stream: "b1" }, "/session/ag/stream/b1/message"],
  ] as const) assert.equal((await call(session, extra)).status, 200, path + " " + (extra.text as string).length);
  assert.deepEqual(sends().map(c => [c.path, (c.body!.text as string).length]), [
    ["/session/pl/message", 32_001], ["/session/pl/message", 100_000], ["/session/pl/message", 32_001], ["/session/ag/stream/b1/message", 32_001]]);
  hostCalls.length = 0;
  const r = await call("pl", { text: "p".repeat(100_001) });
  assert.deepEqual([r.status, (await r.json()).error, sends().length], [400, "Invalid request.", 0]);
});

await test("bridge: if /agents can't be read, a long send goes on to the host as before (no new failure mode); a list without this chat is plain", async () => {
  try {
    for (const answer of [() => Response.json({ error: "Host stopping" }, { status: 503 }), () => Response.json({ unexpected: true }),
      () => Response.json([{ name: "other", agentId: "someone-else" }])]) {
      agents = answer;
      hostCalls.length = 0;
      assert.equal((await call("ag", { text: OVER })).status, 200);
      assert.deepEqual(sends().map(c => c.path), ["/session/ag/message"]);
    }
  } finally { agents = () => Response.json([{ name: "frontend-lead", agentId: "ag", running: false }]); }
});

await test("pending: the host's 400 invalid_message and the bridge's text_too_long are refusals with their own words: never uncertain, Remove only, the text still shown, sent once", async () => {
  const host400 = Object.assign(new Error("request too long"), { status: 400, code: "invalid_message" });
  for (const replays of [undefined, false, true])
    assert.deepEqual(failureState(host400, replays), { state: "dropped", error: "request too long", refused: true });
  // The bridge's own refusal reads the same way, with its copy.
  const own = Object.assign(new Error(agentTextLimitText), { status: 400, code: "text_too_long", limit: 32_000 });
  assert.deepEqual(failureState(own, true), { state: "dropped", error: "Agent messages can be up to 32,000 characters.", refused: true });
  // Other 4xx keep #1261's drop with Resend.
  assert.deepEqual(failureState(Object.assign(new Error("Invalid request."), { status: 400 }), true), { state: "dropped", error: "Invalid request." });
  // What an older host's code-less 503 did (the defect): uncertain, with a Retry that can't succeed.
  assert.deepEqual(failureState(Object.assign(new Error("Agent inbox unavailable"), { status: 503 }), true), { state: "failed", error: uncertainText });
  for (const failure of [host400, own]) {
    const q = new PendingQueue();
    q.replays = true;
    let posts = 0;
    q.send = async () => { posts++; throw failure; };
    q.add(OVER);
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    assert.deepEqual([q.items[0].state, q.items[0].error, q.items[0].refused, posts], ["dropped", failure.message, true, 1]);
    const html = renderToStaticMarkup(<PendingList items={q.items} target="agent" retry={() => {}} resend={() => {}} remove={() => {}}/>);
    assert.ok(html.includes(failure.message), "the entry shows the refusal's own words");
    assert.ok(html.includes('<div class="plain">' + OVER + "</div>"), "the whole text is still shown, to copy");
    assert.doesNotMatch(html, /Delivery uncertain|>\s*(Retry|Resend)/, "Remove only");
    assert.match(html, />\s*Remove/);
    q.retry(q.items[0].key); q.resend(q.items[0].key);
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    assert.equal(posts, 1, "neither Retry nor Resend sends it again");
    let unsent = 0;
    q.unsend = async () => { unsent++; };
    q.remove(q.items[0].key);
    assert.deepEqual([q.items.length, unsent, posts], [0, 0, 1], "Remove takes it away and asks the host nothing");
  }
});

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
