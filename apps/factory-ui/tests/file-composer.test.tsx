// #1611: the real Composer with files, on the hook runtime (tests/hook-runtime.ts), driven through
// its own handlers: the native picker's change event, paste, Enter and the chips' Remove. The act
// stub records every request, so "no request carries files" is checked on the requests themselves.
// Synthetic bytes only.
import assert from "node:assert/strict";
import { find, installReact, mount, settle } from "./hook-runtime";
import fixture from "./fixtures/file-attachments.json";

installReact();
const g = globalThis as Record<string, unknown>;
const { default: Composer, Thumbnails } = await import("../app/composer");
const { FileChips } = await import("../app/attachment-chips");
const { default: PendingList } = await import("../app/pending-list");
const { setChatScope } = await import("../lib/chat-memory");
g.window ??= { addEventListener() {}, removeEventListener() {} };
g.document ??= { addEventListener() {}, removeEventListener() {}, getElementById: () => null };

let failures = 0;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 14).join("\n   ")); }
}

type Call = { params: Record<string, unknown>; resolve(v: unknown): void; reject(e: Error): void };
function fakeAct(session: string) {
  const sent: Call[] = [];
  const act = Object.assign((params: Record<string, unknown>) => {
    if (params.op === "queued") return Promise.resolve({ inputs: [] });   // a host with keyed sends
    if (params.op === "unsend") return Promise.resolve({});
    return new Promise((resolve, reject) => sent.push({ params, resolve, reject }));
  }, { scope: { project: "p1", session, stream: "main" } });
  return { act, sent };
}
type M = ReturnType<typeof mount>;
const open = (target: string, act: unknown, attach?: unknown, agent?: boolean) => mount(Composer, {
  target, act, busy: false, disabled: false, owner: true, canChat: true, reason: "", model: "auto", stop() {}, running: false, attach, agent,
} as Parameters<typeof Composer>[0]);
const box = (m: M) => find(m.out, el => typeof el.props["aria-label"] === "string" && (el.props["aria-label"] as string).startsWith("Message "))[0];
const type = (m: M, value: string) => (box(m).props.onChange as (e: unknown) => void)({ target: { value } });
const enter = (m: M) => (box(m).props.onKeyDown as (e: unknown) => void)({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
const input = (m: M) => find(m.out, el => el.type === "input" && el.props.type === "file")[0];
const pick = (m: M, files: File[]) => (input(m).props.onChange as (e: unknown) => void)({ currentTarget: { files, value: "chosen" } });
const chips = (m: M) => (find(m.out, el => el.type === FileChips)[0]?.props.items ?? []) as { id: string; name: string; size: number; error?: string }[];
const thumbs = (m: M) => (find(m.out, el => el.type === Thumbnails)[0]?.props.items ?? []) as { id: string; file: File }[];
const pending = (m: M) => (find(m.out, el => el.type === PendingList)[0]?.props ?? {}) as { items: { key: string; state: string; files?: unknown[] }[]; retry(k: string): void };
const removeChip = (m: M, id: string) => (find(m.out, el => el.type === FileChips)[0].props.remove as (id: string) => void)(id);
const warning = (m: M) => find(m.out, el => el.props.id === "composeDetail").map(el => el.props.children).join("");
const button = (m: M, label: string) => find(m.out, el => el.props["aria-label"] === label)[0];
const sends = (c: Call[]) => c.filter(x => x.params.op === "send").map(x => x.params);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const png = (name: string) => new File([PNG], name, { type: "image/png", lastModified: 1 });
const json = () => new File([Buffer.from('{"retries":3}')], "settings.json", { type: "application/json", lastModified: 2 });
const blob = () => new File([new Uint8Array([0, 1, 2, 255])], "blob.bin", { type: "", lastModified: 3 });
const svg = () => new File([Buffer.from("<svg/>")], "logo.svg", { type: "image/svg+xml", lastModified: 4 });
const b64 = async (f: File) => Buffer.from(await f.arrayBuffer()).toString("base64");

await test("older host (no capability): non-images are refused on their chips with the update copy, and no request carries files", async () => {
  setChatScope("owner||p1|older");
  const A = fakeAct("o1");
  const m = open("A", A.act, null); await settle();
  assert.equal(button(m, "Attach images")?.props.title, "Attach images");
  assert.equal(input(m).props.accept, undefined, "the picker takes any file");
  pick(m, [json(), png("a.png")]); type(m, "cfg"); await settle();
  assert.deepEqual(thumbs(m).map(t => t.file.name), ["a.png"]);
  assert.deepEqual(chips(m).map(c => [c.name, c.error]), [["settings.json", "settings.json: this host accepts images only. Update LM on the host to attach other files."]]);
  enter(m); await settle();
  assert.equal(sends(A.sent).length, 0, "nothing is sent while a file can't go");
  assert.equal(warning(m), "Remove the attachments marked above, then send.");
  removeChip(m, chips(m)[0].id); await settle();
  enter(m); await settle();
  assert.deepEqual(sends(A.sent).map(p => [p.text, (p.images as unknown[]).length, "files" in p]), [["cfg", 1, false]], "images still work");
  assert.ok(A.sent.every(c => !("files" in c.params)), "no request carries files");
  m.unmount();
});

await test("capable host: a mixed batch sends rasters under images and everything else under files, exact bytes, in order", async () => {
  setChatScope("owner||p1|capable");
  const B = fakeAct("c1");
  const m = open("B", B.act, fixture.capability); await settle();
  assert.ok(button(m, "Attach files"));
  const files = [json(), png("a.png"), svg(), blob()];
  pick(m, files); type(m, "mixed"); await settle();
  assert.deepEqual(thumbs(m).map(t => t.file.name), ["a.png"]);
  assert.deepEqual(chips(m).map(c => [c.name, c.size, c.error ?? ""]), [["settings.json", 13, ""], ["logo.svg", 6, ""], ["blob.bin", 4, ""]]);
  enter(m); await settle();
  const [sent] = sends(B.sent);
  assert.deepEqual(sent.images, [{ mediaType: "image/png", data: PNG.toString("base64") }]);
  assert.deepEqual(sent.files, [
    { name: "settings.json", mediaType: files[0].type, data: "eyJyZXRyaWVzIjozfQ==" },
    { name: "logo.svg", mediaType: "image/svg+xml", data: await b64(files[2]) },
    { name: "blob.bin", mediaType: "", data: "AAEC/w==" },
  ]);
  assert.equal(sent.text, "mixed");
  assert.deepEqual([chips(m).length, thumbs(m).length], [0, 0], "the draft emptied into the pending entry");
  assert.deepEqual(pending(m).items.map(i => [i.state, (i.files ?? []).length]), [["sending", 3]]);
  m.unmount();
});

await test("file-only: no text sends text \"\" with its files; /steer stays text only", async () => {
  setChatScope("owner||p1|fileonly");
  const C = fakeAct("f1");
  const m = open("C", C.act, fixture.capability); await settle();
  pick(m, [blob()]); await settle();
  assert.equal(button(m, "Send message").props.disabled, false, "Send is enabled for files alone");
  enter(m); await settle();
  assert.deepEqual(sends(C.sent).map(p => [p.text, p.files]), [["", [{ name: "blob.bin", mediaType: "", data: "AAEC/w==" }]]]);
  type(m, "/steer fix it"); pick(m, [json()]); await settle();
  enter(m); await settle();
  assert.equal(warning(m), "Explicit steering accepts text only.");
  assert.equal(sends(C.sent).length, 1);
  m.unmount();
});

await test("task 532: images alone go with text \"\"", async () => {
  setChatScope("owner||p1|imagealone");
  const C = fakeAct("i0");
  const m = open("C", C.act, fixture.capability, true); await settle();
  pick(m, [png("only.png")]); await settle();
  assert.equal(button(m, "Send message").props.disabled, false);
  enter(m); await settle();
  assert.deepEqual(sends(C.sent).map(p => [p.text, (p.images as unknown[]).length, "files" in p]), [["", 1, false]]);
  m.unmount();
});

await test("task 532: a host from before image-only messages says a few words are needed, and the image stays", async () => {
  setChatScope("owner||p1|imageonly");
  const older = { ...fixture.capability } as Partial<typeof fixture.capability>;
  delete older.imageOnly;
  const C = fakeAct("i1");
  const m = open("C", C.act, older as typeof fixture.capability); await settle();
  pick(m, [png("only.png")]); await settle();
  assert.equal(button(m, "Send message").props.disabled, true);
  enter(m); await settle();
  assert.equal(sends(C.sent).length, 0);
  assert.match(warning(m), /^Add a few words to send with the images\./, "it says why");
  assert.deepEqual(thumbs(m).map(t => t.file.name), ["only.png"]);
  type(m, "look"); await settle(); enter(m); await settle();
  assert.deepEqual(sends(C.sent).map(p => [p.text, (p.images as unknown[]).length]), [["look", 1]]);
  m.unmount();
});

await test("drafts per chat: a file stays with its chat across a switch, never moves, and B's send never carries A's files", async () => {
  setChatScope("owner||p1|drafts");
  const A = fakeAct("dA"), B = fakeAct("dB");
  const mine = json();
  let a = open("A", A.act, fixture.capability); await settle();
  pick(a, [mine]); type(a, "for A"); await settle();
  a.unmount();
  const b = open("B", B.act, fixture.capability); await settle();
  assert.deepEqual(chips(b), [], "B never shows A's file");
  type(b, "for B"); await settle(); enter(b); await settle();
  assert.deepEqual(sends(B.sent).map(p => [p.text, "files" in p]), [["for B", false]]);
  b.unmount();
  a = open("A", A.act, fixture.capability); await settle();
  assert.deepEqual(chips(a).map(c => c.name), ["settings.json"], "the same file comes back");
  enter(a); await settle();
  assert.deepEqual(sends(A.sent).map(p => [p.text, (p.files as { name: string }[]).map(f => f.name)]), [["for A", ["settings.json"]]]);
  a.unmount();
});

await test("before the capability is known a file waits (checking); an unreadable file says so on its chip and nothing is sent", async () => {
  setChatScope("owner||p1|unknown");
  const D = fakeAct("u1");
  let m = open("D", D.act, undefined); await settle();
  pick(m, [json()]); type(m, "x"); await settle();
  assert.equal(chips(m)[0].error, "settings.json: checking whether this host accepts files…");
  enter(m); await settle();
  assert.equal(sends(D.sent).length, 0);
  m.update({ target: "D", act: D.act, busy: false, disabled: false, owner: true, canChat: true, reason: "",
    model: "auto", stop() {}, running: false, attach: fixture.capability } as Parameters<typeof Composer>[0]);
  await settle();
  assert.equal(chips(m)[0].error, undefined, "the declared capability clears it");
  m.unmount();
  class Broken extends File { override async arrayBuffer(): Promise<ArrayBuffer> { throw new Error("gone"); } }
  m = open("D", D.act, fixture.capability); await settle();
  for (const c of chips(m)) removeChip(m, c.id);
  await settle();
  pick(m, [new Broken([new Uint8Array(3)], "lost.log", { type: "text/plain" })]); type(m, "read me"); await settle();
  enter(m); await settle();
  assert.equal(sends(D.sent).length, 0);
  assert.equal(chips(m)[0].error, "lost.log: couldn't be read. Remove it and attach it again.");
  assert.equal(box(m).props.value, "read me", "the draft is kept");
  m.unmount();
});

await test("paste: clipboard files attach; Finder's names are suppressed; real text pastes", async () => {
  setChatScope("owner||p1|paste");
  const E = fakeAct("p1");
  const m = open("E", E.act, fixture.capability); await settle();
  const paste = (files: File[], text: string) => {
    const e = { prevented: false, clipboardData: { files, getData: (t: string) => t === "text/plain" ? text : "" }, preventDefault() { e.prevented = true; } };
    (box(m).props.onPaste as (e: unknown) => void)(e);
    return e.prevented;
  };
  assert.equal(paste([], "plain text"), false, "a text paste is untouched");
  assert.equal(paste([json(), blob()], "settings.json\rblob.bin"), true, "only the names: suppressed");
  await settle();
  assert.deepEqual(chips(m).map(c => c.name), ["settings.json", "blob.bin"]);
  assert.equal(paste([svg()], "here is the logo"), false, "real text with a file still pastes");
  await settle();
  assert.deepEqual(chips(m).map(c => c.name), ["settings.json", "blob.bin", "logo.svg"]);
  m.unmount();
});

await test("pending: an uncertain send with files keeps them; Retry sends the same key and the same files once more", async () => {
  setChatScope("owner||p1|retry");
  const F = fakeAct("r1");
  const m = open("F", F.act, fixture.capability); await settle();
  pick(m, [json()]); type(m, "retry me"); await settle(); enter(m); await settle();
  const first = F.sent.find(c => c.params.op === "send")!;
  first.reject(Object.assign(new Error("Host unavailable"), { status: 503 }));
  await settle();
  const [entry] = pending(m).items;
  assert.deepEqual([entry.state, (entry.files ?? []).length], ["failed", 1]);
  pending(m).retry(entry.key); await settle();
  const all = sends(F.sent);
  assert.equal(all.length, 2);
  assert.deepEqual([all[1].requestKey, all[1].files, all[1].text], [all[0].requestKey, all[0].files, "retry me"]);
  m.unmount();
});

await test("interim (#1611 r24): on an agent chat a file-only draft keeps Send disabled with a muted note; text enables it; a host flag retires it", async () => {
  setChatScope("owner||p1|agentfileonly");
  // An older host (dcd052a, 1d9125e): the fixture's capability with fileOnly deleted, so the shared fixture
  // (which declares it since #2091) can't silently retire this path.
  const older: Record<string, unknown> = { ...fixture.capability };
  delete older.fileOnly;
  assert.equal(fixture.capability.fileOnly, true);
  const G = fakeAct("g1");
  let m = open("agent", G.act, older, true); await settle();
  pick(m, [blob()]); await settle();
  assert.equal(button(m, "Send message").props.disabled, true);
  const note = find(m.out, el => el.props.id === "composeDetail")[0];
  assert.deepEqual([note.props.children, note.props.role, note.props.className], ["Add a message to send files to an agent.", "status", "reason"], "a muted status note, not an alert");
  enter(m); await settle();
  assert.equal(sends(G.sent).length, 0, "Enter sends nothing either");
  assert.deepEqual(chips(m).map(c => c.name), ["blob.bin"], "the file stays attached");
  type(m, "   "); await settle();
  assert.equal(button(m, "Send message").props.disabled, true, "whitespace isn't text");
  type(m, "here it is"); await settle();
  assert.equal(button(m, "Send message").props.disabled, false);
  assert.doesNotMatch(warning(m), /Add a message/, "the note goes with the text");
  enter(m); await settle();
  assert.deepEqual(sends(G.sent).map(p => [p.text, (p.files as unknown[]).length]), [["here it is", 1]]);
  m.unmount();
  // A #2091 host (the fixture as is) declares it takes file-only sends on agent chats: the interim switches itself off.
  const H = fakeAct("g2");   // its own chat: G's send is still in flight, and a queue sends one at a time
  m = open("agent", H.act, fixture.capability, true); await settle();
  pick(m, [blob()]); await settle();
  assert.equal(button(m, "Send message").props.disabled, false);
  assert.equal(find(m.out, el => el.props.id === "composeDetail").length, 0, "no note");
  enter(m); await settle();
  assert.deepEqual(sends(H.sent).map(p => [p.text, (p.files as unknown[]).length]), [["", 1]]);
  m.unmount();
  // A plain chat (agent unset) keeps file-only sends: the "file-only" case above.
});

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
