import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { Thumbnails } from "../app/composer";
import { UIProvider } from "../app/ui";
import { addedText, admit, announceAgain, dropHandlers, encodeFile, imagesOnly, isFileDrag, limitsFor, plan, previews, sender, type DragEventLike, type Item } from "../app/composer-files";

// Synthetic bytes only: a 1x1 PNG and a minimal JPEG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const JPEG = Buffer.from("ffd8ffd9", "hex");
const png = (name: string, at = 1) => new File([PNG], name, { type: "image/png", lastModified: at });
const jpeg = (name: string) => new File([JPEG], name, { type: "image/jpeg", lastModified: 2 });
const big = (name: string) => new File([new Uint8Array(5 * 1024 * 1024 + 1)], name, { type: "image/png", lastModified: 3 });
const pdf = (name: string) => new File([new Uint8Array([37, 80, 68, 70])], name, { type: "application/pdf", lastModified: 4 });

function drag(types: string[], files: File[] = []) {
  const event = { prevented: 0, dataTransfer: { types, files, dropEffect: "" }, preventDefault() { event.prevented++; } };
  return event as typeof event & DragEventLike;
}

// The composer's attachment flow, wired exactly as composer.tsx wires it: admit, previews, sender.
function composer(opts: { accept?: () => boolean; fail?: () => boolean } = {}) {
  const urls = { made: [] as string[], revoked: [] as string[] };
  let n = 0;
  const store = previews({ create: () => { const u = "blob:test/" + ++n; urls.made.push(u); return u; }, revoke: u => urls.revoked.push(u) });
  const state = { draft: "", items: [] as Item[], warning: "", notice: "", announced: "", overlay: false, sent: [] as unknown[] };
  const add = (files: File[]) => {
    const { added, problems } = admit(state.items.map(i => i.file), files);
    state.items = [...state.items, ...added.map(store.make)];
    state.warning = problems.join(" ");
    state.notice = "";   // nothing visible (#1908): the thumbnails and chips show it
    state.announced = announceAgain(state.announced, addedText(added));
  };
  const remove = (id: string) => { store.drop(state.items.filter(i => i.id === id)); state.items = state.items.filter(i => i.id !== id); };
  const clear = () => { store.drop(state.items); state.items = []; };
  const handlers = dropHandlers({ accept: opts.accept ?? (() => true), add, over: v => { state.overlay = v; } });
  const submit = sender(async (text: string, files: File[]) => {
    const images = await Promise.all(files.map(encodeFile));
    if (opts.fail?.()) throw new Error("Host unavailable");
    state.sent.push({ op: "send", text, images });
    return { ok: true };
  });
  async function send() {
    try {
      const r = await submit(state.draft, state.items.map(i => i.file));
      if (r !== "busy") { state.draft = ""; clear(); }
      return r;
    } catch (e) { state.warning = (e as Error).message; return "failed"; }
  }
  const retarget = () => { clear(); state.draft = ""; state.warning = ""; state.notice = ""; state.announced = ""; };
  const unmount = () => { store.drop(state.items); handlers.reset(); };
  return { state, urls, handlers, add, remove, send, retarget, unmount };
}

{ // Drop of one file, then several; the overlay shows without flicker and clears on drop.
  const c = composer();
  c.state.draft = "look at these";
  const h = c.handlers;
  const enter = drag(["Files"]);
  h.dragenter(enter); h.dragenter(drag(["Files"])); h.dragleave(drag(["Files"]));
  assert.equal(c.state.overlay, true, "nested dragleave keeps the overlay");
  const over = drag(["Files"]);
  h.dragover(over);
  assert.equal(over.prevented, 1);
  assert.equal(over.dataTransfer.dropEffect, "copy");
  const one = drag(["Files"], [png("a.png")]);
  h.drop(one);
  assert.equal(one.prevented, 1);
  assert.equal(c.state.overlay, false);
  assert.deepEqual(c.state.items.map(i => i.file.name), ["a.png"]);
  assert.deepEqual([c.state.notice, c.state.announced], ["", "1 image attached"]);
  h.drop(drag(["Files"], [png("b.png"), jpeg("c.jpg")]));
  assert.deepEqual(c.state.items.map(i => i.file.name), ["a.png", "b.png", "c.jpg"]);
  assert.deepEqual([c.state.notice, c.state.announced], ["", "2 images attached"]);
  assert.equal(c.state.draft, "look at these", "a drop never touches the draft");
  assert.equal(new Set(c.state.items.map(i => i.id)).size, 3, "stable unique ids");
  console.log("PASS drop of one and several files keeps the draft and uses stable ids");
}

{ // Mixed types, over-size, over four, duplicates (#1611): every file joins the draft and plan() says
  // which can't go and why, on that file; nothing existing is lost; exact duplicates skip silently.
  const c = composer();
  c.add([png("keep.png")]);
  c.add([pdf("notes.pdf"), big("big.png"), png("ok.png"), png("keep.png")]);
  assert.deepEqual(c.state.items.map(i => i.file.name), ["keep.png", "notes.pdf", "big.png", "ok.png"]);
  assert.equal(c.state.warning, "");
  assert.deepEqual([c.state.notice, c.state.announced], ["", "3 files attached"]);
  const older = plan(c.state.items.map(i => i.file), imagesOnly);
  assert.deepEqual(older.items.map(i => i.error ?? ""), ["", "notes.pdf: this host accepts images only. Update LM on the host to attach other files.",
    "big.png: over the 5 MiB image limit.", ""]);
  const capable = plan(c.state.items.map(i => i.file), limitsFor({ files: true, maxFiles: 10, maxFileBytes: 10485760, maxTotalBytes: 26214400, images: { max: 4, maxBytes: 5242880 } }));
  assert.deepEqual(capable.items.map(i => [i.kind, i.error ?? ""]), [["image", ""], ["file", ""], ["file", ""], ["image", ""]]);
  c.add([png("3.png", 5), png("4.png", 6), png("5.png", 7), png("6.png", 8)]);
  assert.equal(c.state.items.length, 8);
  assert.equal(plan(c.state.items.map(i => i.file), imagesOnly).items[7].error, "6.png: attach up to 4 images.");
  c.add([png("keep.png")]);
  assert.equal(c.state.warning, "", "an exact duplicate is skipped silently");
  assert.equal(c.state.items.length, 8);
  assert.deepEqual(admit([], [new File([], "empty.png", { type: "image/png" })]).added.length, 1, "a 0-byte file joins; plan() names it");
  assert.equal(admit([png("same.png", 1)], [png("same.png", 2)]).added.length, 1, "different lastModified is not a duplicate");
  console.log("PASS mixed types, oversize, over-four and duplicate files join the draft; plan() says why on each");
}

{ // Removal and unmount revoke object URLs.
  const c = composer();
  c.add([png("a.png"), png("b.png", 2)]);
  const [a, b] = c.state.items;
  c.remove(a.id);
  assert.deepEqual(c.urls.revoked, [a.url]);
  assert.deepEqual(c.state.items.map(i => i.id), [b.id]);
  c.unmount();
  assert.deepEqual(c.urls.revoked, [a.url, b.url]);
  console.log("PASS removal and unmount revoke object URLs");
}

{ // Non-file drags keep native behaviour; file drags are prevented even when locked, and add nothing.
  const c = composer({ accept: () => false });
  for (const types of [["text/plain"], ["text/uri-list", "text/plain"], []]) {
    const events = [drag(types), drag(types), drag(types)];
    c.handlers.dragenter(events[0]); c.handlers.dragover(events[1]); c.handlers.drop(events[2]);
    assert.deepEqual(events.map(e => e.prevented), [0, 0, 0], "text and URL drags are not prevented");
    assert.equal(c.state.overlay, false);
  }
  assert.equal(isFileDrag({ dataTransfer: null, preventDefault() {} }), false);
  const over = drag(["Files"]), drop = drag(["Files"], [png("a.png")]);
  c.handlers.dragenter(drag(["Files"])); c.handlers.dragover(over); c.handlers.drop(drop);
  assert.equal(over.prevented, 1); assert.equal(drop.prevented, 1);
  assert.equal(over.dataTransfer.dropEffect, "none");
  assert.equal(c.state.items.length, 0, "a locked composer attaches nothing");
  // Esc and leaving the window clear the overlay.
  c.handlers.dragenter(drag(["Files"]));
  const esc = { key: "Escape", prevented: false, preventDefault() { esc.prevented = true; } };
  c.handlers.escape(esc);
  assert.equal(c.state.overlay, false); assert.equal(esc.prevented, true);
  const idle = { key: "Escape", prevented: false, preventDefault() { idle.prevented = true; } };
  c.handlers.escape(idle);
  assert.equal(idle.prevented, false, "Esc is untouched when no drag is showing");
  c.handlers.dragenter(drag(["Files"])); c.handlers.dragleave(drag(["Files"]));
  assert.equal(c.state.overlay, false);
  console.log("PASS only file drags are intercepted, always prevented, and the overlay clears");
}

await (async () => { // Send carries exact bytes in order; failure keeps everything; retry sends once.
  let failing = true;
  const c = composer({ fail: () => failing });
  c.state.draft = "caption";
  c.add([png("one.png"), jpeg("two.jpg")]);
  const kept = c.state.items.map(i => i.id);
  assert.equal(await c.send(), "failed");
  assert.equal(c.state.warning, "Host unavailable");
  assert.equal(c.state.draft, "caption");
  assert.deepEqual(c.state.items.map(i => i.id), kept);
  assert.equal(c.urls.revoked.length, 0);
  failing = false;
  const first = c.send(), second = c.send();
  assert.equal(await second, "busy", "a second Send during encoding is ignored");
  await first;
  assert.deepEqual(c.state.sent, [{ op: "send", text: "caption", images: [
    { mediaType: "image/png", data: PNG.toString("base64") },
    { mediaType: "image/jpeg", data: JPEG.toString("base64") },
  ] }]);
  assert.equal(c.state.draft, ""); assert.equal(c.state.items.length, 0);
  assert.equal(c.urls.revoked.length, 2, "send revokes every preview");
  await assert.rejects(encodeFile(pdf("x.pdf")), /Choose PNG, JPEG, WebP or GIF files up to 5 MiB each/);
  console.log("PASS send carries exact bytes in order, failure keeps draft and images, retry sends once");
})();

await (async () => { // Removing a preview before Send drops exactly that image from the turn.
  const c = composer();
  c.state.draft = "only b";
  c.add([png("a.png"), jpeg("b.jpg")]);
  const [a, b] = c.state.items;
  c.remove(a.id);
  assert.deepEqual(c.urls.revoked, [a.url], "a's preview is revoked on removal");
  await c.send();
  assert.deepEqual(c.state.sent, [{ op: "send", text: "only b", images: [{ mediaType: "image/jpeg", data: JPEG.toString("base64") }] }]);
  assert.deepEqual(c.urls.revoked, [a.url, b.url]);
  console.log("PASS removing a preview before Send drops that image from the turn");
})();

{ // A target change clears attachments, the draft and messages, and revokes the previews.
  const c = composer();
  c.state.draft = "for agent one";
  c.add([png("a.png"), pdf("b.pdf")]);
  c.retarget();
  assert.deepEqual([c.state.draft, c.state.items.length, c.state.warning, c.state.notice], ["", 0, "", ""]);
  assert.deepEqual(c.urls.revoked, c.urls.made);
  console.log("PASS a target change clears attachments and the draft");
}

{ // Thumbnails render blob previews with a named remove button, keyed by id.
  const items: Item[] = [
    { id: "img_1", file: png("first shot.png"), url: "blob:test/1" },
    { id: "img_2", file: jpeg("second.jpg"), url: "blob:test/2" },
  ];
  const html = renderToStaticMarkup(<UIProvider><Thumbnails items={items} remove={() => {}} disabled={false}/></UIProvider>);
  assert.match(html, /<ul[^>]*aria-label="Attached images"/);
  assert.match(html, /<img src="blob:test\/1" alt=""/);
  assert.match(html, /<img src="blob:test\/2" alt=""/);
  assert.match(html, /aria-label="Remove first shot.png"/);
  assert.match(html, /aria-label="Remove second.jpg"/);
  const empty = renderToStaticMarkup(<UIProvider><Thumbnails items={[]} remove={() => {}} disabled={false}/></UIProvider>);
  assert.equal(empty.replace(/<style[\s\S]*?<\/style>/g, ""), "", "no empty list when nothing is attached");
  console.log("PASS thumbnails render previews with named remove buttons");
}
