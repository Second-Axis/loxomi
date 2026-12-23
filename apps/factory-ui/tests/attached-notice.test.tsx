// #1908 (Aakash #1850 r6): a pick, drop or paste shows no "Attached N image(s)." text; the thumbnails
// already show it. Screen readers still hear "N image(s) attached" from an sr-only polite live region.
// With #1611's file chips the same holds for files: "N files attached", never a visible notice.
// Real Composer on the hook runtime (tests/hook-runtime.ts), driven through its own handlers. Synthetic data only.
import assert from "node:assert/strict";
import { find, installReact, mount, settle } from "./hook-runtime";

installReact();
const g = globalThis as Record<string, unknown>;
const { default: Composer, Thumbnails } = await import("../app/composer");
const { default: PendingList } = await import("../app/pending-list");
const { addedText, announceAgain, imagesOnlyText } = await import("../app/composer-files");
const { FileChips } = await import("../app/attachment-chips");
const fixture = (await import("./fixtures/file-attachments.json")).default;
g.window ??= { addEventListener() {}, removeEventListener() {} };
g.document ??= { addEventListener() {}, removeEventListener() {}, getElementById: () => null };

let failures = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).message.split("\n").slice(0, 12).join("\n   ")); }
}

type Call = { params: Record<string, unknown>; resolve(v: unknown): void };
function fakeAct(session: string) {
  const sent: Call[] = [];
  const act = Object.assign((params: Record<string, unknown>) => {
    if (params.op === "queued") return Promise.resolve({ inputs: [] });
    if (params.op === "unsend") return Promise.resolve({});
    return new Promise(res => sent.push({ params, resolve: res }));
  }, { scope: { project: "p1", session, stream: "main" } });
  return { act, sent };
}
type M = ReturnType<typeof mount>;
type El = ReturnType<typeof find>[number];
const open = (session: string, extra: Record<string, unknown> = {}) => {
  const f = fakeAct(session);
  const m = mount(Composer, { target: "frontend-lead", act: f.act, busy: false, disabled: false, owner: true, canChat: true, reason: "",
    model: "auto", stop() {}, running: false, ...extra } as unknown as Parameters<typeof Composer>[0]);
  return { m, sent: f.sent };
};
const box = (m: M) => find(m.out, el => String(el.props["aria-label"] ?? "").startsWith("Message "))[0];
const type = (m: M, value: string) => (box(m).props.onChange as (e: unknown) => void)({ target: { value } });
const enter = (m: M) => (box(m).props.onKeyDown as (e: unknown) => void)({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
const attach = (m: M, files: File[]) => (find(m.out, el => el.type === "input" && el.props.type === "file")[0].props.onChange as (e: unknown) => void)(
  { currentTarget: { files, value: "chosen" } });
const chips = (m: M) => (find(m.out, el => el.type === FileChips)[0]?.props.items ?? []) as { name: string; error?: string }[];
const thumbs = (m: M) => (find(m.out, el => el.type === Thumbnails)[0]?.props.items ?? []) as { id: string }[];
const pending = (m: M) => (find(m.out, el => el.type === PendingList)[0]?.props.items ?? []) as { text: string }[];
const live = (m: M) => find(m.out, el => el.props.role === "status" && el.props["aria-live"] === "polite");
const announced = (m: M) => String(live(m)[0]?.props.children ?? "");
const detail = (m: M) => find(m.out, el => el.props.id === "composeDetail");
// Every string the composer renders outside the sr-only region (visible text and labels).
function shown(m: M) {
  const out: string[] = [];
  const walk = (node: unknown, hidden: boolean) => {
    if (node == null || typeof node === "boolean") return;
    if (typeof node === "string" || typeof node === "number") { if (!hidden) out.push(String(node)); return; }
    if (Array.isArray(node)) { node.forEach(n => walk(n, hidden)); return; }
    const el = node as El;
    if (el.props) walk(el.props.children, hidden || el.props.className === "sr-only");
  };
  walk(m.out, false);
  return out.join(" ");
}
const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], name, { type: "image/png" });
const jpeg = (name: string) => new File([new Uint8Array([255, 216, 255, 1])], name, { type: "image/jpeg" });
const noVisibleNotice = (m: M, why: string) => {
  assert.equal(detail(m).length, 0, why + ": no composer notice line, so no space for one");
  assert.doesNotMatch(shown(m), /Attached \d|\d images? attached/i, why + ": no attached text anywhere visible");
};

await test("the announcement helper: copy, singular and plural, and the same words again still speak", () => {
  assert.deepEqual([addedText(0), addedText(1), addedText(3)], ["", "1 image attached", "3 images attached"]);
  assert.equal(announceAgain("", "1 image attached"), "1 image attached");
  assert.equal(announceAgain("1 image attached", "1 image attached"), "1 image attached ");
  assert.equal(announceAgain("1 image attached ", "1 image attached"), "1 image attached");
  assert.equal(announceAgain("1 image attached", "2 images attached"), "2 images attached");
  assert.equal(announceAgain("1 image attached", ""), "");
});

await test("one image with no text: thumbnail and its list label, no visible notice, \"1 image attached\" for screen readers in an sr-only polite region", async () => {
  const { m } = open("s1");
  await settle();
  assert.equal(live(m).length, 1, "the region is mounted before anything is attached, so its first change is announced");
  assert.deepEqual([live(m)[0].props.className, live(m)[0].props["aria-atomic"], announced(m)], ["sr-only", "true", ""]);
  attach(m, [png("a.png")]); await settle();
  assert.equal(thumbs(m).length, 1);
  assert.equal(find(m.out, el => el.type === Thumbnails).length, 1, "the \"Attached images\" list is unchanged");
  noVisibleNotice(m, "one image");
  assert.equal(announced(m), "1 image attached");
  // Another single image: the same words, still announced.
  attach(m, [png("b.png")]); await settle();
  assert.deepEqual([thumbs(m).length, announced(m)], [2, "1 image attached "]);
  noVisibleNotice(m, "a second single image");
  m.unmount();
});

await test("several images at once: \"3 images attached\", no visible notice; Remove clears the announcement and shows nothing", async () => {
  const { m } = open("s2");
  await settle();
  attach(m, [png("a.png"), jpeg("b.jpg"), png("c.png")]); await settle();
  assert.deepEqual([thumbs(m).length, announced(m)], [3, "3 images attached"]);
  noVisibleNotice(m, "three images");
  (find(m.out, el => el.type === Thumbnails)[0].props.remove as (id: string) => void)(thumbs(m)[0].id); await settle();
  assert.deepEqual([thumbs(m).length, announced(m)], [2, ""]);
  noVisibleNotice(m, "after Remove");
  m.unmount();
});

await test("files (#1611): chips and \"2 files attached\" for screen readers, never a visible \"Attached N files.\" notice", async () => {
  const { m } = open("s5", { attach: fixture.capability });
  await settle();
  attach(m, [new File(["{}"], "notes.json", { type: "application/json" }), png("a.png")]); await settle();
  assert.deepEqual([chips(m).map(c => c.name), thumbs(m).length, announced(m)], [["notes.json"], 1, "2 files attached"]);
  noVisibleNotice(m, "a file and an image");
  attach(m, [new File([new Uint8Array([0, 1])], "blob.bin")]); await settle();
  assert.equal(announced(m), "1 file attached");
  noVisibleNotice(m, "one more file");
  m.unmount();
});

await test("problems stay visible: a file this host can't take keeps its error on its chip, and past the 50-file cap the warning (role alert) shows; what was added is only announced", async () => {
  const { m } = open("s3", { attach: null });
  await settle();
  attach(m, [png("ok.png"), new File(["{}"], "notes.json", { type: "application/json" })]); await settle();
  assert.deepEqual(chips(m).map(c => [c.name, c.error]), [["notes.json", imagesOnlyText("notes.json")]], "the error sits on its chip");
  assert.equal(announced(m), "2 files attached");
  noVisibleNotice(m, "older host");
  const many = Array.from({ length: 49 }, (_, i) => png("p" + i + ".png"));
  attach(m, many); await settle();
  const [line] = detail(m);
  assert.ok(line, "the warning line is shown");
  assert.deepEqual([line.props.role, line.props.children], ["alert", "Attach up to 50 files at a time."]);
  assert.equal(announced(m), "48 images attached");
  // Nothing added: the warning only, nothing announced.
  attach(m, [png("late.png")]); await settle();
  assert.equal(detail(m)[0]?.props.children, "Attach up to 50 files at a time.");
  assert.equal(announced(m), "");
  m.unmount();
});

await test("a typed literal \"Attached 1 image.\" is sent as typed, with and without an image; sending clears the announcement", async () => {
  const { m, sent } = open("s4");
  await settle();
  type(m, "Attached 1 image."); await settle();
  attach(m, [png("a.png")]); await settle();
  assert.equal(announced(m), "1 image attached");
  enter(m); await settle(20);
  assert.deepEqual(sent.map(c => [c.params.op, c.params.text, (c.params.images as unknown[] | undefined)?.length]), [["send", "Attached 1 image.", 1]]);
  assert.equal(pending(m)[0]?.text, "Attached 1 image.", "the pending entry shows it unchanged");
  assert.equal(announced(m), "", "nothing stale left to read");
  sent[0].resolve({ accepted: true, requestKey: sent[0].params.requestKey }); await settle(20);
  type(m, "Attached 2 images."); await settle();
  enter(m); await settle(20);
  assert.deepEqual(sent.map(c => c.params.text), ["Attached 1 image.", "Attached 2 images."], "text only, also unchanged");
  m.unmount();
});

if (failures) { console.log(failures + " FAILED"); process.exit(1); }
