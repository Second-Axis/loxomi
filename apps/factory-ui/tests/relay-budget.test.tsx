// #2700: hosted chats get the relay's real attachment budget. The relay takes at most MAX_BODY per request body
// (packages/remote/src/wire.ts, read here by path: app/ and lib/ never import packages/). A relayed request
// (x-loxomi-remote) is held to RELAY_FILE_BUDGET, the composer to its transport's ceiling, and the relay's own 413 is
// a refusal on its entry. Synthetic data and a fake host only.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import fixture from "./fixtures/file-attachments.json";
import PendingList from "../app/pending-list";
import { limitsFor, plan } from "../app/composer-files";
import { forRelay, RELAY_FILE_BUDGET } from "../lib/bridge";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { attachmentCeiling } from "../lib/transport";
import { failureState, PendingQueue, remoteTooLargeText } from "../lib/pending";
import type { AttachmentCapability } from "../lib/protocol";

let failures = 0;
async function test(name: string, check: () => Promise<void | "skip"> | void | "skip") {
  try { if (await check() !== "skip") console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 14).join("\n   ")); }
}
const MiB = 1024 * 1024;
const declared = fixture.capability as AttachmentCapability;   // the host's own: 10 files, 10 MiB each, 25 MiB per message

// The relayed body at the budget: every attachment byte as base64, the longest text (100,000 characters) at its
// worst JSON escaping (6 bytes for a control character), and the envelope (op, project, session, key, names, types).
const worstBody = (budget: number) => 4 * Math.ceil(budget / 3) + 600_000 + 65_536;
const WIRE = resolve(import.meta.dir, "../../../packages/remote/src/wire.ts");
await test("guard: the relayed budget's worst-case body fits the relay's MAX_BODY (read from packages/remote/src/wire.ts by path)", () => {
  if (!existsSync(WIRE)) { console.log("SKIP guard: packages/remote/src/wire.ts is absent from this checkout, so MAX_BODY can't be read"); return "skip"; }
  const m = /export const MAX_BODY\s*=\s*([0-9_*+ ()]+);/.exec(readFileSync(WIRE, "utf8"));
  assert.ok(m, "MAX_BODY is a plain numeric expression in wire.ts");
  const maxBody = Function("return (" + m[1].replaceAll("_", "") + ")")() as number;   // digits, * + ( ) only
  assert.equal(maxBody, 28 * MiB, "the relay's limit the budget was sized for");
  // The arithmetic itself: exact at the budget, and it rejects the next MiB.
  assert.equal(RELAY_FILE_BUDGET, 20 * MiB);
  assert.equal(worstBody(RELAY_FILE_BUDGET), 28_627_564);
  assert.ok(worstBody(RELAY_FILE_BUDGET) <= maxBody, worstBody(RELAY_FILE_BUDGET) + " > " + maxBody);
  assert.ok(worstBody(RELAY_FILE_BUDGET + MiB) > maxBody, "21 MiB would not fit");
  // And a real body at the budget, as the composer sends it, with the worst text.
  const half = Buffer.alloc(10 * MiB, 7).toString("base64");
  const body = JSON.stringify({ op: "send", project: "p".repeat(64), session: "s".repeat(64), requestKey: "k".repeat(128), text: "\u0001".repeat(100_000),
    files: [{ name: "n".repeat(255), mediaType: "m".repeat(255), data: half }, { name: "n".repeat(255), mediaType: "m".repeat(255), data: half }] });
  assert.ok(body.length <= worstBody(RELAY_FILE_BUDGET) && body.length <= maxBody, body.length + " characters");
});

await test("clamp: forRelay holds a relayed capability to the budget per file and per message, images unchanged; local requests keep the host's", () => {
  assert.deepEqual(forRelay(declared, true), { ...declared, maxTotalBytes: 20 * MiB });
  assert.deepEqual(forRelay(declared, false), declared);
  const big = { ...declared, maxFileBytes: 30 * MiB, maxTotalBytes: 40 * MiB };
  assert.deepEqual(forRelay(big, true), { ...big, maxFileBytes: 20 * MiB, maxTotalBytes: 20 * MiB });
  const small = { ...declared, maxFileBytes: MiB, maxTotalBytes: 2 * MiB };
  assert.deepEqual(forRelay(small, true), small, "never raised");
});

// The real bridge against a fake host that declares the fixture's capability on /session/s only.
const configured = () => projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const [project] = configured();
const hostCalls: string[] = [];
let declares: unknown = declared;
const host = async (url: string, init: RequestInit) => {
  const req = new Request(url, init);
  const path = new URL(req.url).pathname;
  hostCalls.push(path);
  if (path === "/session/s") return Response.json({ sessionId: "s", role: "owner", streams: [], ...(declares ? { attachments: declares } : {}) });
  if (path.startsWith("/questions/pending")) return Response.json({ questions: [] });
  if (path === "/approvals/pending") return Response.json({ approvals: [] });
  if (path.includes("/model")) return Response.json({ choice: "auto" });
  if (path.includes("/effort")) return Response.json({ code: "unsupported" }, { status: 404 });
  return Response.json(fixture.acks.normal);
};
const call = (op: string, extra: Record<string, unknown>, remote: boolean) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method: "POST", body: JSON.stringify({ project: project.id, session: "s", op, ...extra }),
  headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(remote ? { "x-loxomi-remote": "1" } : {}) },
}), () => { throw new Error("no socket"); }, async () => ({ base: "http://127.0.0.1:1234", token: "sah_fixture_private" }), configured, host);
const sends = () => hostCalls.filter(p => /\/(message|images)$/.test(p)).length;
const b64 = (n: number, fill = 1) => Buffer.alloc(n, fill).toString("base64");

await test("bridge: detail declares 20 MiB per message to a relayed request, the host's 25 MiB locally, and nothing for an older host either way", async () => {
  declares = declared;
  assert.deepEqual((await (await call("detail", {}, true)).json()).attachments, { ...declared, maxTotalBytes: 20 * MiB });
  assert.deepEqual((await (await call("detail", {}, false)).json()).attachments, declared);
  declares = { ...declared, maxFileBytes: 30 * MiB, maxTotalBytes: 40 * MiB };
  assert.deepEqual((await (await call("detail", {}, true)).json()).attachments, { ...declared, maxFileBytes: 20 * MiB, maxTotalBytes: 20 * MiB }, "per file too");
  declares = undefined;
  for (const remote of [true, false]) assert.equal("attachments" in await (await call("detail", {}, remote)).json(), false, "an older host stays images only");
  const refused = await (await call("send", { text: "x", files: [{ name: "a.json", mediaType: "application/json", data: b64(3) }] }, true)).json();
  assert.equal(refused.code, "files_unsupported", "with its existing explanation");
  declares = declared;
});

await test("bridge: a relayed send over the budget (images counted) gets the per-message 413 with the limit and never reaches the host; the same send locally does", async () => {
  declares = declared;
  const ten = { name: "a.bin", mediaType: "", data: b64(10 * MiB) };
  const before = sends();
  let r = await call("send", { text: "over", files: [ten, { ...ten, name: "b.bin" }, { name: "c.bin", mediaType: "", data: b64(1) }] }, true);
  assert.deepEqual([r.status, await r.json()], [413, { error: "These attachments are over the per-message limit.", code: "total_too_large", limit: 20 * MiB }]);
  r = await call("send", { text: "over", images: [{ mediaType: "image/png", data: "iVBORw0KGgoB" }], files: [ten, { ...ten, name: "b.bin" }] }, true);
  assert.deepEqual([r.status, (await r.json()).code], [413, "total_too_large"], "an image counts toward the budget");
  assert.equal(sends(), before, "no host call");
  r = await call("send", { text: "at the budget", files: [ten, { ...ten, name: "b.bin" }] }, true);
  assert.equal(r.status, 200, "exactly 20 MiB goes through");
  r = await call("send", { text: "local", files: [ten, { ...ten, name: "b.bin" }, { name: "c.bin", mediaType: "", data: b64(1) }] }, false);
  assert.equal(r.status, 200, "locally the host's 25 MiB applies");
  assert.equal(sends(), before + 2);
});

await test("pending: the relay's 413 too_large is a refusal with the relay's own words, never uncertain, no Retry or Resend and no automatic retry", async () => {
  const relay = Object.assign(new Error("This is over the 28 MB remote limit."), { status: 413, code: "too_large" });
  for (const replays of [undefined, false, true])
    assert.deepEqual(failureState(relay, replays), { state: "dropped", error: "This is over the 28 MB remote limit.", refused: true });
  // A code-less 413 keeps #1261's handling (dropped with its message and Resend); only the relay's code is a refusal here.
  assert.deepEqual(failureState(Object.assign(new Error("Too large."), { status: 413 }), true), { state: "dropped", error: "Too large." });
  assert.deepEqual(failureState(Object.assign(new Error(""), { status: 413, code: "too_large" }), true).error, remoteTooLargeText);
  const q = new PendingQueue();
  q.replays = true;
  let posts = 0;
  q.send = async () => { posts++; throw relay; };
  q.add("too big for the relay", [], undefined, false, [{ name: "big.bin", mediaType: "", data: "AA==" }]);
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
  assert.deepEqual([q.items[0].state, q.items[0].error, q.items[0].refused, posts], ["dropped", "This is over the 28 MB remote limit.", true, 1]);
  const html = renderToStaticMarkup(<PendingList items={q.items} target="agent" retry={() => {}} resend={() => {}} remove={() => {}}/>);
  assert.match(html, /This is over the 28 MB remote limit\./);
  assert.doesNotMatch(html, />\s*(Retry|Resend)|Delivery uncertain/);
  q.retry(q.items[0].key); q.resend(q.items[0].key);
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
  assert.equal(posts, 1, "nothing sent again");
  // The bridge's own relayed refusal reads as the per-message limit.
  const own = Object.assign(new Error("These attachments are over the per-message limit."), { status: 413, code: "total_too_large", limit: 20 * MiB });
  assert.deepEqual(failureState(own, true), { state: "dropped", error: "These attachments are over the limit of 20 MiB per message.", refused: true });
});

await test("composer ceiling: limitsFor holds the declared limits to the transport's ceiling; locally there is none", () => {
  assert.equal(attachmentCeiling, null, "lib/transport.ts: no ceiling locally");
  assert.deepEqual(limitsFor(declared), { files: true, maxFiles: 10, maxFileBytes: 10 * MiB, maxTotalBytes: 25 * MiB, images: declared.images });
  assert.deepEqual(limitsFor(declared, 20 * MiB), { files: true, maxFiles: 10, maxFileBytes: 10 * MiB, maxTotalBytes: 20 * MiB, images: declared.images });
  assert.deepEqual(limitsFor({ ...declared, maxFileBytes: 30 * MiB }, 20 * MiB).maxFileBytes, 20 * MiB, "per file too");
  assert.equal(limitsFor(null, 20 * MiB).files, false, "an older host stays images only");
  const parts = [new File([new Uint8Array(10 * MiB)], "a.bin"), new File([new Uint8Array(10 * MiB)], "b.bin"), new File([new Uint8Array(1)], "c.bin")];
  assert.deepEqual(plan(parts, limitsFor(declared, 20 * MiB)).items.map(i => i.error ?? ""), ["", "", "c.bin: over the 20 MiB limit per message."]);
  assert.deepEqual(plan(parts, limitsFor(declared)).items.map(i => i.error ?? ""), ["", "", ""], "locally 20 MiB + 1 fits the host's 25 MiB");
});

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
