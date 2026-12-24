// #1611 (UI for #1600, contract #1607): any file in the composer. Pure functions, the real bridge
// against a fake host, the pending queue with files, and the chips as static markup. Synthetic
// bytes only. The fixtures are the host's own (packages/core/test/fixtures/file-attachments.json and
// queue-awaiting-attachment.json), copied byte for byte; this file proves the copies and reads every case from them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import fixture from "./fixtures/file-attachments.json";
import awaitingFixture from "./fixtures/queue-awaiting-attachment.json";
import { AttachmentChips, FileChips } from "../app/attachment-chips";
import PendingList from "../app/pending-list";
import {
  addedText, admit, base64Size, checkingFilesText, encodeAny, encodeFile, formatBytes, HELD, imagesOnly, imagesOnlyText,
  limitsFor, pasted, plan, previews, sanitizeName,
} from "../app/composer-files";
import { attachedFiles, capability } from "../lib/bridge";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { fileList, imageList, imagesNeedText, type AttachmentCapability } from "../lib/protocol";
import { awaitingText, expiredText, failureState, filesUnsupportedText, PendingQueue, storageFullText, uncertainText, type Ack, type Listed, type Pending } from "../lib/pending";
import type { Entry } from "../lib/protocol";

let failures = 0;
async function test(name: string, check: () => void | Promise<void>) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 14).join("\n   ")); }
}
const sha = (path: string) => createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest("hex");
const cap = fixture.capability as AttachmentCapability;
const files = limitsFor(cap);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const file = (name: string, bytes: Uint8Array | number, type = "", at = 1) =>
  new File([typeof bytes === "number" ? new Uint8Array(bytes) : bytes], name, { type, lastModified: at });
const png = (name: string, at = 1) => file(name, PNG, "image/png", at);
const kinds = (r: ReturnType<typeof plan>) => r.items.map(i => [i.file.name, i.kind, i.error ?? ""]);

await test("fixtures: byte-for-byte copies of the host's packages/core/test/fixtures/file-attachments.json and queue-awaiting-attachment.json", () => {
  // Pinned to those producer files' bytes, so a checkout without packages/ still catches drift. file-attachments.json
  // gained "fileOnly": true with #2091 and "imageOnly": true with task 532; queue-awaiting-attachment.json is unchanged since #1602.
  assert.equal(sha("./fixtures/file-attachments.json"), "8856a3dc60d8af7af5ff123123c5f4cb5997f2783c056857a23f93f120898bc4");
  assert.equal(sha("./fixtures/queue-awaiting-attachment.json"), "515167612828f0c8bc202544e4818befae821e478cc89eb5e9da6e2945bf6e45");
  // Where this checkout also carries the host (dev), the copies equal it.
  for (const name of ["file-attachments.json", "queue-awaiting-attachment.json"]) {
    const producer = new URL("../../../packages/core/test/fixtures/" + name, import.meta.url);
    if (existsSync(producer)) assert.ok(readFileSync(producer).equals(readFileSync(new URL("./fixtures/" + name, import.meta.url))), name);
  }
});

await test("capability: the fixture's declaration is read as is; anything malformed means images only", () => {
  assert.deepEqual(capability(fixture.capability), fixture.capability);
  assert.equal(fixture.capability.fileOnly, true, "the host fixture declares fileOnly (#2091)");
  // An older host (dcd052a, 1d9125e) declares the same without fileOnly: built from the fixture with that key deleted.
  const older: Record<string, unknown> = { ...fixture.capability };
  delete older.fileOnly;
  assert.deepEqual(capability(older), older, "no fileOnly in, none out: the interim stays on");
  assert.equal("fileOnly" in capability(older)!, false);
  assert.equal("fileOnly" in capability({ ...fixture.capability, fileOnly: "yes" })!, false);
  assert.deepEqual(limitsFor(cap), { files: true, maxFiles: 10, maxFileBytes: 10485760, maxTotalBytes: 26214400, images: { max: 4, maxBytes: 5242880 } });
  for (const bad of [undefined, null, {}, { ...cap, files: false }, { ...cap, files: "true" }, { ...cap, maxFiles: 0 }, { ...cap, maxFileBytes: -1 },
    { ...cap, maxTotalBytes: 1.5 }, { ...cap, images: undefined }, { ...cap, images: { max: 4 } }])
    assert.equal(capability(bad), undefined, JSON.stringify(bad));
  assert.equal(limitsFor(undefined), imagesOnly);
  assert.equal(limitsFor(null).files, false);
});

await test("admit: any type, empty MIME, extensionless, 0-byte, binary and mixed all join the draft; exact duplicates skip; same name kept", () => {
  const batch = [
    file("settings.json", Buffer.from('{"retries":3}'), "application/json"), file("Makefile", 5), file("empty.txt", 0, "text/plain"),
    file("blob.bin", new Uint8Array([0, 1, 2, 255]), "application/octet-stream"), file("logo.svg", 6, "image/svg+xml"),
    file("archive.tar.gz", 9, "application/gzip"), file("notes.pdf", 4, "application/pdf"), png("shot.png"),
  ];
  const first = admit([], batch);
  assert.deepEqual(first.added.map(f => f.name), batch.map(f => f.name));
  assert.deepEqual(first.problems, []);
  const again = admit(first.added, [batch[0], file("settings.json", Buffer.from("{}"), "application/json", 2)]);
  assert.deepEqual(again.added.map(f => [f.name, f.size]), [["settings.json", 2]], "the exact same file skips; another with its name joins");
  const many = Array.from({ length: HELD + 3 }, (_, i) => file("f" + i, 1, "", i));
  const held = admit([], many);
  assert.equal(held.added.length, HELD);
  assert.deepEqual(held.problems, ["Attach up to " + HELD + " files at a time."]);
  assert.equal(addedText(batch), "8 files attached", "for screen readers only (#1908)");
  assert.equal(addedText([png("a.png")]), "1 image attached");
  assert.equal(addedText([]), "");
});

await test("plan: in-limit rasters are images; an over-size or empty PNG, an SVG and anything else are files", () => {
  const big = file("big.png", 5 * 1024 * 1024 + 1, "image/png");
  const r = plan([png("a.png"), big, file("logo.svg", 6, "image/svg+xml"), file("empty.png", 0, "image/png"), file("Makefile", 5),
    file("x.gif", PNG, "image/gif")], files);
  assert.deepEqual(kinds(r), [["a.png", "image", ""], ["big.png", "file", ""], ["logo.svg", "file", ""], ["empty.png", "file", ""],
    ["Makefile", "file", ""], ["x.gif", "image", ""]]);
  assert.equal(r.ok, true);
  const five = plan([1, 2, 3, 4, 5].map(n => png(n + ".png", n)), files);
  assert.deepEqual(five.items.map(i => i.kind), ["image", "image", "image", "image", "file"], "a fifth raster goes as a file");
});

await test("plan: each limit says why on its own file, in order, and removing it lets the rest through", () => {
  const eleven = Array.from({ length: 11 }, (_, i) => file("f" + i + ".txt", 1, "text/plain", i));
  const count = plan(eleven, files);
  assert.equal(count.ok, false);
  assert.deepEqual(count.items.flatMap(i => i.error ? [i.error] : []), ["f10.txt: over the limit of 10 files per message."]);
  assert.ok(plan(eleven.slice(1), files).ok);
  const huge = plan([file("huge.bin", files.maxFileBytes + 1), file("ok.bin", 3)], files);
  assert.deepEqual(kinds(huge), [["huge.bin", "file", "huge.bin: over the 10 MiB file limit."], ["ok.bin", "file", ""]]);
  const nine = 9 * 1024 * 1024;
  const total = plan([file("a.bin", nine, "", 1), file("b.bin", nine, "", 2), file("c.bin", nine, "", 3), file("d.bin", 1024, "", 4)], files);
  assert.deepEqual(kinds(total), [["a.bin", "file", ""], ["b.bin", "file", ""], ["c.bin", "file", "c.bin: over the 25 MiB limit per message."], ["d.bin", "file", ""]]);
  assert.ok(plan([file("a.bin", nine, "", 1), file("b.bin", nine, "", 2), file("d.bin", 1024, "", 4)], files).ok);
  const withImages = plan([...[1, 2, 3, 4].map(n => file(n + ".png", 5 * 1024 * 1024, "image/png", n)), file("e.bin", 6 * 1024 * 1024)], files);
  assert.deepEqual(withImages.items.map(i => i.error ?? ""), ["", "", "", "", "e.bin: over the 25 MiB limit per message."], "images count toward the total");
});

await test("plan: a host without the capability takes images only, with the exact copy on every other file", () => {
  const r = plan([png("ok.png"), file("settings.json", 13, "application/json"), file("Makefile", 5), file("big.png", 5 * 1024 * 1024 + 1, "image/png"),
    file("empty.png", 0, "image/png")], imagesOnly);
  assert.deepEqual(r.items.map(i => i.error ?? ""), ["",
    "settings.json: this host accepts images only. Update LM on the host to attach other files.",
    "Makefile: this host accepts images only. Update LM on the host to attach other files.",
    "big.png: over the 5 MiB image limit.", "empty.png is empty."]);
  assert.equal(imagesOnlyText("a"), "a: this host accepts images only. Update LM on the host to attach other files.");
  const five = plan([1, 2, 3, 4, 5].map(n => png(n + ".png", n)), imagesOnly);
  assert.equal(five.items[4].error, "5.png: attach up to 4 images.");
  const unknown = plan([png("ok.png"), file("a.json", 2)], imagesOnly, false);
  assert.deepEqual(unknown.items.map(i => i.error ?? ""), ["", checkingFilesText("a.json")], "before the detail loads nothing is refused for good");
});

await test("encode: exact bytes for any file, 0-byte as \"\", MIME kept as the browser gave it, names as the host stores them", async () => {
  const all = new Uint8Array(256).map((_, i) => i);
  assert.deepEqual(await encodeAny(file("blob.bin", all, "application/octet-stream")), { name: "blob.bin", mediaType: "application/octet-stream", data: Buffer.from(all).toString("base64") });
  const empty = file("empty.txt", 0, "text/plain");   // Bun reports "text/plain;charset=utf-8"; browsers "text/plain"
  assert.deepEqual(await encodeAny(empty), { name: "empty.txt", mediaType: empty.type, data: "" });
  assert.deepEqual(await encodeAny(file("Makefile", Buffer.from("all:\n"))), fixture.requests.difficult.files[0]);
  const json = file("settings.json", Buffer.from('{"retries":3}'), "application/json");
  assert.deepEqual(await encodeAny(json), { ...fixture.requests.normal.files[0], mediaType: json.type }, "the fixture's bytes; MIME as given");
  // Across the 3 x 32 KiB chunk boundary the pieces join into one standard base64.
  const odd = new Uint8Array(3 * 0x8000 * 2 + 7).map((_, i) => (i * 31) % 256);
  const encoded = await encodeAny(file("odd.bin", odd));
  assert.equal(encoded.data, Buffer.from(odd).toString("base64"));
  assert.equal(base64Size(encoded.data), odd.length);
  assert.equal(base64Size(""), 0);
  assert.equal(base64Size("AAEC/w=="), 4);
  assert.deepEqual(await encodeFile(png("a.png")), { mediaType: "image/png", data: PNG.toString("base64") });
  class Broken extends File { override async arrayBuffer(): Promise<ArrayBuffer> { throw new Error("gone"); } }
  await assert.rejects(encodeAny(new Broken([new Uint8Array(3)], "lost.log")), /^Error: lost\.log: couldn't be read\. Remove it and attach it again\.$/);
});

await test("names: basename, no control characters, at most 255 UTF-8 bytes, never empty (the host's sanitizeName rules)", () => {
  assert.equal(sanitizeName("C:\\Users\\x\\report.pdf"), "report.pdf");
  assert.equal(sanitizeName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeName(" a\u0000b\u001fc\u007fd\u0085.txt "), "abcd.txt");
  assert.equal(sanitizeName(""), "file");
  assert.equal(sanitizeName("dir/"), "file");
  const long = "é".repeat(200) + ".txt";
  const cut = sanitizeName(long);
  assert.ok(Buffer.byteLength(cut) <= 255 && Buffer.byteLength(cut) >= 253);
  assert.equal(cut, "é".repeat(127));
  assert.equal(sanitizeName("<img src=x onerror=alert(1)>.html"), "<img src=x onerror=alert(1)>.html", "names stay text; rendering escapes them");
});

await test("paste matrix: files attach; text pastes; only-the-names text is suppressed", () => {
  const a = file("a.json", 2), b = file("b.log", 3);
  const clip = (list: File[], text: string | (() => string)) => ({ files: list, getData: (t: string) => t === "text/plain" ? (typeof text === "string" ? text : text()) : "" });
  assert.deepEqual(pasted(clip([], "hello")), { files: [], suppress: false }, "a text paste is untouched");
  assert.deepEqual(pasted(null), { files: [], suppress: false });
  assert.deepEqual(pasted(clip([a], "")), { files: [a], suppress: true }, "files only");
  assert.deepEqual(pasted(clip([a, b], "a.json\rb.log")), { files: [a, b], suppress: true }, "Finder's names, CR separated");
  assert.deepEqual(pasted(clip([a, b], "a.json\nb.log\n")), { files: [a, b], suppress: true });
  assert.deepEqual(pasted(clip([a, b], "a.json b.log")), { files: [a, b], suppress: true });
  assert.deepEqual(pasted(clip([a], "a.json")), { files: [a], suppress: true });
  assert.deepEqual(pasted(clip([a], "see a.json for the config")), { files: [a], suppress: false }, "real text with files pastes too");
  assert.deepEqual(pasted(clip([a], "a.json\nand more")), { files: [a], suppress: false });
  assert.deepEqual(pasted(clip([a], () => { throw new Error("denied"); })), { files: [a], suppress: true });
});

await test("previews: only rasters get an object URL; SVG, HTML and every other file never do", () => {
  const made: string[] = [], revoked: string[] = [];
  const p = previews({ create: f => { made.push(f.name); return "blob:" + f.name; }, revoke: u => revoked.push(u) });
  const items = [png("a.png"), file("logo.svg", 6, "image/svg+xml"), file("page.html", 6, "text/html"), file("x.json", 2, "application/json")].map(p.make);
  assert.deepEqual(made, ["a.png"]);
  assert.deepEqual(items.map(i => i.url), ["blob:a.png", "", "", ""]);
  p.drop(items);
  assert.deepEqual(revoked, ["blob:a.png"]);
  assert.equal(formatBytes(0), "0 B"); assert.equal(formatBytes(13), "13 B"); assert.equal(formatBytes(1536), "1.5 KiB");
  assert.equal(formatBytes(10485760), "10 MiB"); assert.equal(formatBytes(26214400), "25 MiB"); assert.equal(formatBytes(123456789), "118 MiB");
});

// The real bridge against a fake host. The fake declares the capability on /session/s only.
const configured = () => projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const [project] = configured();
const hostCalls: { path: string; body?: Record<string, unknown> }[] = [];
let hostAnswer: (path: string, body?: Record<string, unknown>) => Response | undefined = () => undefined;
const host = async (url: string, init: RequestInit) => {
  const req = new Request(url, init);
  const path = new URL(req.url).pathname + new URL(req.url).search;
  const body = req.method === "POST" ? await req.json() as Record<string, unknown> : undefined;
  hostCalls.push({ path, body });
  const custom = hostAnswer(path, body);
  if (custom) return custom;
  if (path === "/session/s") return Response.json({ sessionId: "s", role: "owner", streams: [], attachments: fixture.capability });
  if (path === "/session/old") return Response.json({ sessionId: "old", role: "owner", streams: [] });
  if (path.startsWith("/questions/pending")) return Response.json({ questions: [] });
  if (path === "/approvals/pending") return Response.json({ approvals: [] });
  if (path.includes("/model")) return Response.json({ choice: "auto" });
  if (path.includes("/effort")) return Response.json({ code: "unsupported" }, { status: 404 });
  if (path.startsWith("/session/s/queue")) return Response.json({ inputs: [
    { requestKey: "pk_f", text: "", files: [{ id: "att_AAAAAAAAAAAAAAAAAAAAAAAA", name: "settings.json", mediaType: "application/json", size: 13, path: "/private/x" }],
      position: 1, queuedAt: "2026-12-14T00:00:00Z", streamId: "main" },
  ] });
  return Response.json(fixture.acks.normal);
};
const call = (op: string, extra: Record<string, unknown> = {}) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method: "POST", headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  body: JSON.stringify({ project: project.id, session: "s", op, ...extra }),
}), () => { throw new Error("no socket"); }, async () => ({ base: "http://127.0.0.1:1234", token: "sah_fixture_private" }), configured, host);
const sends = () => hostCalls.filter(c => /\/(message|images)$/.test(c.path));

await test("bridge: detail forwards the declared capability; a host without one has none", async () => {
  const detail = await (await call("detail")).json();
  assert.deepEqual(detail.attachments, fixture.capability);
  const old = await (await call("detail", { session: "old" })).json();
  assert.equal("attachments" in old, false);
});

await test("bridge: the fixture's normal and difficult requests reach the host exactly; file-only text \"\"; images and files together", async () => {
  hostCalls.length = 0;
  for (const request of [fixture.requests.normal, fixture.requests.difficult]) {
    const r = await call("send", request);
    assert.equal(r.status, 200);
  }
  assert.deepEqual(sends().map(c => [c.path, c.body]), [
    ["/session/s/message", fixture.requests.normal], ["/session/s/message", fixture.requests.difficult]]);
  hostCalls.length = 0;
  const images = [{ mediaType: "image/png", data: PNG.toString("base64") }];
  assert.equal((await call("send", { text: "both", images, files: fixture.requests.normal.files, requestKey: "k_m" })).status, 200);
  assert.deepEqual(sends().map(c => [c.path, c.body]), [["/session/s/images", { text: "both", images, files: fixture.requests.normal.files, requestKey: "k_m" }]]);
});

await test("task 532: images alone go only to a host that takes them; a stored image is read through detail, and only an image", async () => {
  const image = { mediaType: "image/png", data: PNG.toString("base64") }, id = "att_" + "A".repeat(24);
  hostCalls.length = 0;
  assert.equal((await call("send", { text: "", images: [image], requestKey: "io" })).status, 200);
  assert.deepEqual(hostCalls.at(-1), { path: "/session/s/images", body: { text: "", images: [image], requestKey: "io" } });
  const refused = await call("send", { session: "old", text: "", images: [image] });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: imagesNeedText, code: "text_required" });
  hostAnswer = path => path === "/session/s/image/" + id ? Response.json({ ...image, path: "/private/x" }) : undefined;
  assert.deepEqual(await (await call("detail", { image: id })).json(), image, "the type and bytes, nothing else");
  assert.equal((await call("detail", { image: "../approvals/pending" })).status, 400);
  hostAnswer = path => path.includes("/image/") ? Response.json({ mediaType: "text/html", data: "PGI+" }) : undefined;
  assert.equal((await call("detail", { image: id })).status, 502);
  hostAnswer = path => path.includes("/image/") ? Response.json({ error: "gone", code: "image_expired" }, { status: 410 }) : undefined;
  assert.equal((await call("detail", { image: id })).status, 410);
  hostAnswer = () => undefined;
  assert.deepEqual(imageList([{ id, mediaType: "image/png", size: 3, path: "/x" }, { id: "../x", mediaType: "image/jpeg", size: 4 }, { mediaType: "text/html", size: 1 }]),
    [{ id, mediaType: "image/png", size: 3 }, { mediaType: "image/jpeg", size: 4 }]);
});

await test("bridge: limits, base64 integrity and clean names are checked before the host; no type check; nothing echoed", async () => {
  hostCalls.length = 0;
  const one = (f: Record<string, unknown>) => call("send", { text: "", files: [f] });
  const ok = { name: "x.weird-ext", mediaType: "", data: "AAEC/w==" };
  assert.equal((await one(ok)).status, 200, "no type check");
  assert.equal((await one({ ...ok, mediaType: "made/up; q=1" })).status, 200);
  const refusals: [Record<string, unknown>, number, string][] = [
    [{ ...ok, data: "AAEC/w=" }, 400, "invalid_file"], [{ ...ok, data: "AAEC_w==" }, 400, "invalid_file"], [{ ...ok, data: "AAE C/w==" }, 400, "invalid_file"],
    [{ ...ok, name: "a\u0000b" }, 400, "invalid_file"], [{ ...ok, name: "a/b" }, 400, "invalid_file"], [{ ...ok, name: "" }, 400, "invalid_file"],
    [{ ...ok, name: " padded" }, 400, "invalid_file"], [{ ...ok, name: "é".repeat(128) }, 400, "invalid_file"], [{ ...ok, mediaType: undefined }, 400, "invalid_file"],
    [{ ...ok, data: Buffer.alloc(cap.maxFileBytes + 1).toString("base64") }, 413, "file_too_large"],
  ];
  for (const [f, status, code] of refusals) {
    const r = await one(f);
    const body = await r.json();
    assert.deepEqual([r.status, body.code, body.index], [status, code, 0], JSON.stringify(f).slice(0, 80));
    assert.ok(!JSON.stringify(body).includes(String(f.name ?? "\u0001")) || f.name === "", "the name is never echoed");
  }
  const second = await call("send", { text: "", files: [ok, { ...ok, data: "%%%%" }] });
  assert.deepEqual([second.status, (await second.json()).index], [400, 1], "the index names the second file");
  const eleven = await call("send", { text: "x", files: Array.from({ length: 11 }, () => ok) });
  assert.deepEqual([eleven.status, (await eleven.json()).code], [413, "too_many_files"]);
  // 25 MiB + 1 byte decoded: over the host's total, still inside the bridge's request cap.
  const nine = Buffer.alloc(9 * 1024 * 1024).toString("base64"), seven = Buffer.alloc(7 * 1024 * 1024 + 1).toString("base64");
  const total = await call("send", { text: "x", files: [{ ...ok, data: nine }, { ...ok, data: nine }, { ...ok, data: seven }] });
  const totalBody = await total.json();
  assert.deepEqual([total.status, totalBody.code, totalBody.limit], [413, "total_too_large", cap.maxTotalBytes]);
  assert.equal((await call("send", { text: "", files: [] })).status, 400, "an empty files list is no file-only send");
  assert.equal((await call("send", { text: "" })).status, 400, "text is still required without files");
  assert.equal((await call("send", { text: "x", steer: true, files: [ok] })).status, 400, "steering is text only");
  assert.equal(sends().length, 2, "only the two valid sends reached the host");
});

await test("bridge: an older host gets no `files`; its refusal is files_unsupported with the update copy", async () => {
  hostCalls.length = 0;
  const r = await call("send", { session: "old", text: "", files: fixture.requests.normal.files });
  assert.deepEqual([r.status, await r.json()], [400, { code: "files_unsupported", error: "This host accepts images only. Update LM on the host to attach other files." }]);
  assert.equal(sends().length, 0);
  assert.equal((await call("send", { session: "old", text: "img", images: [{ mediaType: "image/png", data: PNG.toString("base64") }] })).status, 200, "images unchanged");
  assert.ok(sends().every(c => !("files" in (c.body ?? {}))), "no request carries files");
});

await test("bridge: host refusals relay code, index and limit (the fixture's errors); the listing carries file metadata only", async () => {
  for (const [name, { status, body }] of Object.entries(fixture.errors)) {
    hostAnswer = path => /\/message$/.test(path) ? Response.json(body, { status }) : undefined;
    const r = await call("send", fixture.requests.normal);
    const relayed = await r.json();
    const b = body as Record<string, unknown>;
    assert.deepEqual([r.status, relayed.code, relayed.index, relayed.limit], [status, b.code, b.index, b.limit], name);
    assert.equal("name" in relayed, false, name + ": the page maps by index, never by name");
  }
  hostAnswer = () => undefined;
  const listing = await (await call("queued")).json();
  assert.deepEqual(listing.inputs, [{ requestKey: "pk_f", text: "", files: [{ name: "settings.json", mediaType: "application/json", size: 13 }],
    position: 1, queuedAt: "2026-12-14T00:00:00Z", streamId: "main" }]);
  assert.deepEqual(fileList(fixture.messageUser.difficult.files), fixture.messageUser.difficult.files.map(({ name, mediaType, size }) => ({ name, mediaType, size })));
  assert.equal(fileList([{ name: 1, size: 1 }, { name: "x", size: -1 }, { name: "y", size: 1.5 }, null]), undefined);
  assert.equal(attachedFiles(fixture.requests.difficult.files, cap, 0).length, 4);
});

// The pending queue with files: the same key and the same files on Retry, never text alone.
function queue(answers: (Ack | Error)[]) {
  const q = new PendingQueue();
  const sent: Pending[] = [];
  q.send = async item => { sent.push(item); const a = answers.shift(); if (a instanceof Error) throw a; return a ?? { accepted: true, requestKey: item.key, pickup: "keyed" }; };
  q.unsend = async () => ({});
  return { q, sent };
}
const fail = (status: number, code?: string, extra: Record<string, unknown> = {}) => Object.assign(new Error("host says no"), { status, ...(code ? { code } : {}), ...extra });
const settle = () => new Promise(r => setTimeout(r, 0));
const normalFiles = fixture.requests.normal.files, difficultFiles = fixture.requests.difficult.files;

await test("transport: request() (lib/transport.ts, where dev moved it) carries status, code, index and limit; malformed index or limit is dropped", async () => {
  const { request } = await import("../lib/transport");
  const real = globalThis.fetch;
  const answer = (status: number, body: unknown) => { globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch; };
  const thrown = async () => { try { await request({ op: "send" }); } catch (e) { return e as Error & Record<string, unknown>; } throw new Error("no refusal"); };
  try {
    answer(413, { error: "big.bin: over the file limit.", code: "file_too_large", index: 1, limit: fixture.capability.maxFileBytes });
    let e = await thrown();
    assert.deepEqual([e.message, e.status, e.code, e.index, e.limit], ["big.bin: over the file limit.", 413, "file_too_large", 1, fixture.capability.maxFileBytes]);
    answer(413, { error: "x", code: "too_many_files", index: "1", limit: 1.5 });
    e = await thrown();
    assert.deepEqual([e.code, "index" in e, "limit" in e], ["too_many_files", false, false]);
    answer(403, { error: "Owner only." });
    e = await thrown();
    assert.deepEqual([e.status, "code" in e, "index" in e], [403, false, false], "other refusals unchanged");
    // The pending queue reads them from that error: the named file is marked.
    answer(413, { error: "big.bin: over the file limit.", code: "file_too_large", index: 1, limit: fixture.capability.maxFileBytes });
    const q = new PendingQueue();
    q.send = item => request({ op: "send", text: item.text, requestKey: item.key }).then(() => ({ accepted: true }) as Ack);
    q.add("two files", [], undefined, false, [{ name: "a.txt", mediaType: "text/plain", data: "YQ==" }, { name: "big.bin", mediaType: "", data: "AA==" }]);
    for (let i = 0; i < 20 && q.items[0]?.state !== "dropped"; i++) await new Promise(r => setTimeout(r, 0));
    assert.deepEqual([q.items[0].state, q.items[0].fileError, q.items[0].refused], ["dropped", 1, true]);
  } finally { globalThis.fetch = real; }
});

await test("pending: an uncertain send keeps its files; Retry sends the same key with the same files; a 429 retries the same key", async () => {
  const { q, sent } = queue([fail(503), fail(429)]);
  q.replays = true;
  const key = q.add("cfg", [], undefined, false, normalFiles);
  await settle();
  assert.deepEqual([q.items[0].state, q.items[0].files], ["failed", normalFiles]);
  q.retry(key); await settle();
  assert.deepEqual([q.items[0].state, q.items[0].error], ["failed", "Too many images are waiting. Retry in a moment."]);
  q.retry(key); await settle();
  assert.deepEqual(sent.map(s => [s.key, s.text, s.files]), [[key, "cfg", normalFiles], [key, "cfg", normalFiles], [key, "cfg", normalFiles]]);
  assert.equal(q.items[0].state, "waiting");
});

await test("pending: 409 for different files is the client error with Resend under a new key that keeps the files", async () => {
  const { q, sent } = queue([fail(409, "request_key_conflict")]);
  const key = q.add("", [], undefined, false, difficultFiles);
  await settle();
  assert.deepEqual([q.items[0].state, q.items[0].error, !!q.items[0].refused], ["dropped", "Couldn't send this message. Resend it as a new message.", false]);
  const next = q.resend(key)!; await settle();
  assert.notEqual(next, key);
  assert.deepEqual(sent.map(s => [s.key, s.files]), [[key, difficultFiles], [next, difficultFiles]]);
});

await test("pending: per-file refusals name the file by index; 507, files_unsupported and the limits are definite with no Resend", async () => {
  const two = [normalFiles[0], { name: "huge.bin", mediaType: "", data: "AAAA" }];
  const cases: [Error, string, number | undefined][] = [
    [fail(413, "file_too_large", { index: 1, limit: 10485760 }), "huge.bin: over the file limit of 10 MiB.", 1],
    [fail(400, "invalid_file", { index: 0 }), "settings.json: couldn't be sent as it is. Remove the message and attach the file again.", 0],
    [fail(413, "file_too_large", { index: 7 }), "A file: over the file limit.", undefined],
    [fail(413, "too_many_files", { limit: 10 }), "Too many files for one message: attach up to 10.", undefined],
    [fail(413, "total_too_large", { limit: 26214400 }), "These attachments are over the limit of 25 MiB per message.", undefined],
    [fail(400, "files_unsupported"), filesUnsupportedText, undefined],
    [fail(507, "storage_full"), storageFullText, undefined],
  ];
  for (const [error, copy, at] of cases) {
    const { q, sent } = queue([error]);
    q.replays = true;
    const key = q.add("x", [], undefined, false, two);
    await settle();
    const item = q.items[0];
    assert.deepEqual([item.state, item.error, item.fileError, item.refused], ["dropped", copy, at, true], copy);
    q.resend(key); q.retry(key); await settle();
    assert.equal(sent.length, 1, "nothing is sent again");
  }
  assert.equal(storageFullText, "This chat's attachment storage is full. Files are removed 30 days after upload.");
  assert.deepEqual(failureState(fail(507, "storage_full"), true).state, "dropped", "a 507 is never uncertain");
  assert.deepEqual(failureState(fail(507), true).state, "failed", "a 5xx without the code stays uncertain");
});

await test("pending: after a reload listed files are names only, never sent again, and the entry offers Remove", async () => {
  const { q, sent } = queue([]);
  q.restore([{ requestKey: "pk_f", text: "", files: [{ name: "settings.json", mediaType: "application/json", size: 13 }], streamId: "main" }]);
  assert.deepEqual(q.items.map(i => [i.key, i.state, i.listedFiles, i.files]), [["pk_f", "waiting", [{ name: "settings.json", mediaType: "application/json", size: 13 }], undefined]]);
  q.items[0] = { ...q.items[0], state: "failed" };
  q.retry("pk_f"); q.resend("pk_f"); await q.pump();
  assert.equal(sent.length, 0);
  const html = renderToStaticMarkup(<PendingList items={q.items} target="agent" retry={() => {}} resend={() => {}} remove={() => {}}/>);
  assert.match(html, /settings\.json/);
  assert.match(html, /Its files weren(&#x27;|')t kept after the reload, so it can(&#x27;|')t be retried\./);
  assert.doesNotMatch(html, />\s*Retry|>\s*Resend/);
  assert.match(html, /Remove/);
});

await test("chips: names as text with the full name in title, a human size, Remove <name>, the named file marked; no links or HTML", () => {
  const evil = "<img src=x onerror=alert(1)>.html";
  const read = renderToStaticMarkup(<AttachmentChips files={[{ name: "settings.json", size: 13 }, { name: evil, size: 1536 }]} error={1}/>);
  assert.match(read, /<ul[^>]*aria-label="Attached files"/);
  assert.match(read, /title="settings\.json">settings\.json<\/span>/);
  assert.match(read, />13 B</); assert.match(read, />1\.5 KiB</);
  assert.doesNotMatch(read, /<img|<a\b|href=/);
  assert.match(read, /&lt;img src=x onerror=alert\(1\)&gt;\.html/);
  assert.match(read, /data-variant="destructive"/, "the file a host error named is marked");
  assert.equal(renderToStaticMarkup(<AttachmentChips files={[]}/>), "");
  const edit = renderToStaticMarkup(<FileChips disabled={false} remove={() => {}} items={[
    { id: "att_1", name: "notes.pdf", size: 4 }, { id: "att_2", name: "a.json", size: 2, error: imagesOnlyText("a.json") }]}/>);
  assert.match(edit, /aria-label="Remove notes\.pdf"/);
  assert.match(edit, /data-remove="att_1"/);
  assert.match(edit, /aria-describedby="chipError_att_2"[^>]*data-remove="att_2"|data-remove="att_2"[^>]*aria-describedby="chipError_att_2"/);
  assert.match(edit, /id="chipError_att_2"[^>]*>a\.json: this host accepts images only\. Update LM on the host to attach other files\.</);
  assert.doesNotMatch(edit, /<img|blob:|href=/, "never a preview or a link for a file");
});

// #1631 awaiting_attachment rows, from the host's fixture with its shape placeholders filled in.
const at = "2026-12-14T06:10:00.000Z", until = "2026-12-14T06:20:00.000Z";
const real = <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll('"<iso>"', JSON.stringify(at)).replace(/"expiresAt":"[^"]*"/g, '"expiresAt":"' + until + '"')
  .replaceAll('"<task>"', "7").replaceAll("att_<id>", "att_" + "A".repeat(24)));
const rows = real(awaitingFixture.listing.inputs);
const legacy = real(awaitingFixture.legacyRow);
const clock = new Date(until).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const listingView = (items: Pending[], cancel?: (k: string) => void) => renderToStaticMarkup(<PendingList items={items} target="agent" retry={() => {}} resend={() => {}} remove={() => {}} cancel={cancel}/>);

await test("bridge: awaiting rows keep state and expiresAt (and imagesUnknown), never task, a null position or a file id", async () => {
  hostAnswer = path => path.startsWith("/session/s/queue") ? Response.json({ inputs: [...rows, { ...legacy, requestKey: "k_aw3" }] }) : undefined;
  const listing = await (await call("queued")).json();
  hostAnswer = () => undefined;
  assert.deepEqual(listing.inputs.map((l: Record<string, unknown>) => Object.keys(l).sort()), [
    ["expiresAt", "images", "queuedAt", "requestKey", "state", "streamId", "text"],
    ["expiresAt", "files", "images", "queuedAt", "requestKey", "state", "streamId", "text"],
    ["expiresAt", "imagesUnknown", "queuedAt", "requestKey", "state", "streamId", "text"]]);
  assert.deepEqual(listing.inputs[1].files, [{ name: "settings.json", mediaType: "application/json", size: 13 }]);
  assert.deepEqual([listing.inputs[0].state, listing.inputs[0].expiresAt], ["awaiting_attachment", until]);
});

await test("reload: an awaiting row says what happened, when the host cancels it, and offers Remove only; Remove is the host DELETE", async () => {
  const { q, sent } = queue([]);
  const removed: string[] = [];
  q.unsend = async key => { removed.push(key); return { removed: true }; };
  q.restore(rows as Listed[]);
  assert.deepEqual(q.items.map(i => [i.key, i.state, i.awaiting, i.expiresAt, i.placeholders, i.listedFiles?.map(f => f.name)]), [
    ["k_aw1", "waiting", true, until, 1, undefined], ["k_aw2", "waiting", true, until, 1, ["settings.json"]]]);
  const html = listingView(q.items, k => void q.cancel(k));
  assert.equal(html.split(awaitingText.replace("'", "&#x27;")).length - 1, 2, "the copy on each");
  assert.equal(html.split("Cancelled automatically at " + clock + ".").length - 1, 2, "the host's own deadline, local time");
  assert.equal(html.match(/aria-label="Remove message"/g)?.length, 2);
  assert.doesNotMatch(html, />\s*(Retry|Resend|Attach again)/);
  assert.match(html, /settings\.json/, "its stored file by name");
  for (const k of ["k_aw1", "k_aw2"]) { q.retry(k); q.resend(k); }
  await q.pump();
  assert.equal(sent.length, 0, "never sent again from here");
  await q.cancel("k_aw1");
  assert.deepEqual([removed, q.items.map(i => i.key)], [["k_aw1"], ["k_aw2"]]);
  const noDeadline = listingView([{ ...q.items[0], expiresAt: "not a time" }]);
  assert.doesNotMatch(noDeadline, /Cancelled automatically/);
});

await test("legacy row (imagesUnknown): \"its images\" with no count or placeholder; after any drop there is still no Resend", async () => {
  const { q, sent } = queue([]);
  q.restore([legacy as Listed]);
  const [item] = q.items;
  assert.deepEqual([item.awaiting, item.imagesUnknown, item.placeholders], [true, true, undefined]);
  const html = listingView(q.items, () => {});
  assert.match(html, /this page lost its images after a reload/);
  assert.doesNotMatch(html, /Image attachment/, "no count, no placeholder");
  q.seen([{ id: "e1", ts: at, sessionId: "s", kind: "message.dropped", author: { kind: "system", id: "queue" },
    payload: { requestKey: "k_aw1", streamId: "main", reason: "failed" } } as Entry], "main");
  assert.deepEqual([q.items[0].state, q.items[0].error], ["dropped", "Not delivered: the agent couldn't take it."]);
  q.resend("k_aw1"); await q.pump();
  assert.equal(sent.length, 0, "never a text-only Resend");
  const dropped = listingView(q.items);
  assert.doesNotMatch(dropped, />\s*Resend/);
  assert.match(dropped, /Its images weren(&#x27;|')t kept after the reload\./);
});

await test("expiry: the host's attachment_expired cause has its own copy; a failed drop without a cause keeps the generic one", async () => {
  for (const [payload, copy] of [[awaitingFixture.expiryDrop.payload, expiredText], [{ requestKey: "k_aw1", streamId: "main", reason: "failed" }, "Not delivered: the agent couldn't take it."]] as const) {
    const { q } = queue([fail(503)]);
    q.replays = true;
    q.add("Check the screenshot", [{ mediaType: "image/png", data: "iVBORw0KGgoB" }], "k_aw1");
    await settle();
    q.seen([{ id: "e2", ts: at, sessionId: "s", kind: "message.dropped", author: { kind: "system", id: "queue" }, payload } as Entry], "main");
    assert.deepEqual([q.items[0].state, q.items[0].error], ["dropped", copy]);
    assert.match(listingView(q.items), />\s*Resend/, "the sending page still has the bytes: its explicit Resend");
  }
  assert.equal(expiredText, "Not delivered: its images weren't attached again in time.");
});

await test("race (#682 r274): an uncertain send that still has its bytes keeps its same-key Retry when the first listing shows it awaiting", async () => {
  const request = awaitingFixture.requests.mixed;
  const { q, sent } = queue([fail(503, "inbox_unknown")]);
  let answer!: (rows: Listed[]) => void;
  const listed = q.load(() => new Promise<Listed[]>(r => (answer = r)));
  q.add(request.text, request.images, request.requestKey, false, request.files);
  await settle();
  assert.equal(q.items[0].state, "checking", "uncertain while the listing is out");
  answer(rows as Listed[]);
  await listed;
  const raced = () => q.items.find(i => i.key === "k_aw2")!;
  assert.deepEqual([q.items.length, raced().state, raced().error, raced().images.length, raced().files?.length], [2, "failed", uncertainText, 1, 1], "its own row didn't turn it into a waiting entry");
  assert.deepEqual([q.items.find(i => i.key === "k_aw1")?.state, q.items.find(i => i.key === "k_aw1")?.awaiting], ["waiting", true], "another tab's row still shows as awaiting");
  assert.match(listingView(q.items.filter(i => i.key === "k_aw2")), />\s*Retry/);
  q.retry("k_aw2"); await settle();
  assert.deepEqual(sent.map(s => [s.key, s.images.length, s.files?.length]), [["k_aw2", 1, 1], ["k_aw2", 1, 1]], "the same key with the same images and files");
  // A row without state still means the host has the whole message.
  const plain = queue([fail(503)]);
  let answer2!: (rows: Listed[]) => void;
  const listed2 = plain.q.load(() => new Promise<Listed[]>(r => (answer2 = r)));
  plain.q.add("held", [{ mediaType: "image/png", data: "iVBORw0KGgoB" }], "k_h");
  await settle();
  answer2([{ requestKey: "k_h", text: "held", images: [{ mediaType: "image/png", size: 9 }] }]);
  await listed2;
  assert.deepEqual([plain.q.items[0].state, plain.q.items[0].images.length], ["waiting", 1]);
});

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
