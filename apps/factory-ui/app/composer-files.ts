// Attachments for the chat composer: intake, limits, image/file classification, drag-and-drop,
// paste, previews and encoding. Pure and DOM-free where possible, so it's testable without a browser.
// Any file can be attached (#1600). The only limits are the ones the host declares (#1607); a host
// that declares none takes images only (lib/protocol.ts, bridge attachments()).
import { imageLimit, imageTypes, type Attachment, type AttachmentCapability, type FileAttachment } from "../lib/protocol";
import { attachmentCeiling } from "../lib/transport";

export const MAX_IMAGES = 4;
// At most this many files wait in one draft; each one beyond a send's limits shows why on its chip.
export const HELD = 50;
export type Item = { id: string; file: File; url: string };

// What this chat's host takes, per message.
export type Limits = {
  files: boolean; maxFiles: number; maxFileBytes: number; maxTotalBytes: number;
  images: { max: number; maxBytes: number };
};
export const imagesOnly: Limits = {
  files: false, maxFiles: 0, maxFileBytes: 0, maxTotalBytes: MAX_IMAGES * imageLimit, images: { max: MAX_IMAGES, maxBytes: imageLimit },
};
// #2700: the transport's own ceiling (the hosted page: the relay's 20 MiB budget; locally none) holds even where the
// declaring bridge is older and unclamped, as a connector that loaded its bridge before the clamp still is.
export function limitsFor(capability: AttachmentCapability | null | undefined, ceiling: number | null = attachmentCeiling): Limits {
  if (!capability?.files) return imagesOnly;
  const { maxFiles, images } = capability;
  const cap = (n: number) => ceiling !== null && ceiling > 0 ? Math.min(n, ceiling) : n;
  return { files: true, maxFiles, maxFileBytes: cap(capability.maxFileBytes), maxTotalBytes: cap(capability.maxTotalBytes),
    images: { max: images.max, maxBytes: images.maxBytes } };
}

const units = ["KiB", "MiB", "GiB"];
// A human size, binary units as the limits are declared: "0 B", "13 B", "1.5 KiB", "10 MiB".
export function formatBytes(n: number) {
  if (!Number.isFinite(n) || n < 1024) return Math.max(0, Math.floor(n || 0)) + " B";
  let value = n, unit = -1;
  do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
  const shown = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return shown + " " + units[unit];
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const utf8 = (s: string) => new TextEncoder().encode(s).length;
// The name the host stores and lists (packages/core files.ts sanitizeName): the basename, without
// control characters, trimmed, at most 255 UTF-8 bytes, never empty. Sent as it is, so the host's
// digest of a same-key Retry matches and the bridge's check passes.
export function sanitizeName(raw: string) {
  let name = (raw.split(/[/\\]/).at(-1) ?? "").replace(CONTROL, "").trim();
  if (utf8(name) > 255) {
    let cut = "";
    for (const ch of name) {
      if (utf8(cut + ch) > 255) break;
      cut += ch;
    }
    name = cut.trim();
  }
  return name || "file";
}

const key = (f: File) => f.name + "\u0000" + f.size + "\u0000" + f.lastModified;

// Every chosen file joins the draft after the existing ones, whatever its type or size; whether it
// can be sent is plan()'s answer, shown on its chip. An exact duplicate (name, size, lastModified)
// is skipped without an error. Two different files may share a name.
export function admit(existing: File[], incoming: File[], held = HELD) {
  const seen = new Set(existing.map(key));
  const added: File[] = [], problems: string[] = [];
  let overflow = false;
  for (const file of incoming) {
    if (seen.has(key(file))) continue;
    if (existing.length + added.length >= held) overflow = true;
    else { added.push(file); seen.add(key(file)); }
  }
  if (overflow) problems.push("Attach up to " + held + " files at a time.");
  return { added, problems };
}

// For screen readers only (#1908): the thumbnails and chips already show what was attached, so nothing visible.
const raster = (f: File) => imageTypes.includes(f.type);
const isImages = (files: File[]) => files.every(raster);
export const addedText = (files: File[] | number) => {
  const n = typeof files === "number" ? files : files.length;
  if (!n) return "";
  const noun = typeof files === "number" || isImages(files) ? "image" : "file";
  return n + " " + noun + (n === 1 ? " attached" : "s attached");
};
// A polite live region only speaks when its text changes: the same words again (one image, then
// another) get a trailing no-break space, so each addition is announced.
export const announceAgain = (prev: string, next: string) =>
  next && prev.replace(/\u00a0$/, "") === next && !prev.endsWith("\u00a0") ? next + "\u00a0" : next;

// The older-host refusal (#1611): images still work there, and `files` is never sent.
export const imagesOnlyText = (name: string) => name + ": this host accepts images only. Update LM on the host to attach other files.";
export const checkingFilesText = (name: string) => name + ": checking whether this host accepts files…";

export type Kind = "image" | "file";
export type Planned = { file: File; kind: Kind; error?: string };
// How a draft goes out, in order. A raster image within the image limits goes under `images` and
// keeps its thumbnail; every other file goes under `files` with a chip, including an over-size or
// empty PNG, any SVG and a raster beyond the image count. Limits are applied in order, so each
// file that doesn't fit says why on its own chip and removing it lets the rest through.
// known: whether this chat's capability has been read yet (undefined detail = not yet).
export function plan(files: File[], limits: Limits, known = true): { items: Planned[]; ok: boolean } {
  let images = 0, sent = 0, total = 0;
  const fits = (size: number) => total + size <= limits.maxTotalBytes;
  const items = files.map((file): Planned => {
    const size = file.size, name = sanitizeName(file.name);
    if (raster(file) && size > 0 && size <= limits.images.maxBytes && images < limits.images.max && fits(size)) {
      images++; total += size;
      return { file, kind: "image" };
    }
    if (limits.files) {
      if (sent >= limits.maxFiles) return { file, kind: "file", error: name + ": over the limit of " + limits.maxFiles + " files per message." };
      if (size > limits.maxFileBytes) return { file, kind: "file", error: name + ": over the " + formatBytes(limits.maxFileBytes) + " file limit." };
      if (!fits(size)) return { file, kind: "file", error: name + ": over the " + formatBytes(limits.maxTotalBytes) + " limit per message." };
      sent++; total += size;
      return { file, kind: "file" };
    }
    if (!raster(file)) return { file, kind: "file", error: known ? imagesOnlyText(name) : checkingFilesText(name) };
    if (!size) return { file, kind: "image", error: name + " is empty." };
    if (size > limits.images.maxBytes) return { file, kind: "image", error: name + ": over the " + formatBytes(limits.images.maxBytes) + " image limit." };
    return { file, kind: "image", error: name + ": attach up to " + limits.images.max + " images." };
  });
  return { items, ok: items.every(i => !i.error) };
}

// The exact bytes as standard padded base64. Chunks are a multiple of 3 bytes, so the pieces join.
async function base64(file: File) {
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch { throw new Error(file.name + ": couldn't be read. Remove it and attach it again."); }
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3 * 0x8000) {
    const chunk = bytes.subarray(i, i + 3 * 0x8000);
    let binary = "";
    for (let j = 0; j < chunk.length; j += 0x8000) binary += String.fromCharCode(...chunk.subarray(j, j + 0x8000));
    parts.push(btoa(binary));
  }
  return parts.join("");
}
// An image as the bridge and host expect ({mediaType, data}).
export async function encodeFile(file: File): Promise<Attachment> {
  if (!file.size || file.size > imageLimit || !raster(file))
    throw new Error("Choose PNG, JPEG, WebP or GIF files up to 5 MiB each.");
  return { mediaType: file.type, data: await base64(file) };
}
// Any other file ({name, mediaType, data}): its bytes exactly, never parsed or rendered.
export async function encodeAny(file: File): Promise<FileAttachment> {
  return { name: sanitizeName(file.name), mediaType: file.type, data: await base64(file) };
}
// Decoded size of standard padded base64.
export const base64Size = (data: string) => data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

// A paste. Files on the clipboard attach; ordinary text pastes as usual. With both, the text still
// pastes unless it is only the files' names (Finder puts those there), which is suppressed.
type Clipboard = { files?: ArrayLike<File> | null; getData?: (type: string) => string } | null | undefined;
export function pasted(data: Clipboard): { files: File[]; suppress: boolean } {
  const files = Array.from(data?.files ?? []);
  if (!files.length) return { files, suppress: false };
  let text = "";
  try { text = data?.getData?.("text/plain") ?? ""; } catch { /* no text */ }
  const names = files.map(f => f.name);
  const lines = text.split(/\r\n|\r|\n/).map(l => l.trim()).filter(Boolean);
  const suppress = !lines.length || lines.every(l => names.includes(l)) || text.trim() === names.join(" ");
  return { files, suppress };
}

// Object URLs for thumbnails. Every URL made is revoked on removal, send or unmount.
export type Urls = { create: (f: File) => string; revoke: (url: string) => void };
export function previews(urls: Urls) {
  let n = 0;
  return {
    make: (file: File): Item => ({ id: "img_" + ++n, file, url: raster(file) ? urls.create(file) : "" }),
    drop: (items: Item[]) => items.forEach(i => { if (i.url) urls.revoke(i.url); }),
  };
}

// Only file drags are handled. Text and URL drags keep the browser's native behaviour.
type DragData = { types?: ArrayLike<string> | Iterable<string> | null; files?: ArrayLike<File> | null; dropEffect?: string };
export type DragEventLike = { dataTransfer: DragData | null; preventDefault(): void };
export const isFileDrag = (e: DragEventLike) => !!e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files");

// Window-level handlers. File drags are always prevented, so the browser never navigates away
// and the draft survives, even when the composer is locked. A depth counter stops flicker.
export function dropHandlers({ accept, add, over }: {
  accept: () => boolean; add: (files: File[]) => void; over: (showing: boolean) => void;
}) {
  let depth = 0;
  const hide = () => { depth = 0; over(false); };
  return {
    dragenter(e: DragEventLike) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (depth++ === 0) over(true);
    },
    dragover(e: DragEventLike) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = accept() ? "copy" : "none";
    },
    dragleave(e: DragEventLike) {
      if (!isFileDrag(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) over(false);
    },
    drop(e: DragEventLike) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      hide();
      if (accept()) add(Array.from(e.dataTransfer?.files ?? []));
    },
    escape(e: { key: string; preventDefault(): void }) {
      if (e.key !== "Escape" || !depth) return;
      e.preventDefault();
      hide();
    },
    reset: hide,
  };
}

// One send at a time: a second Send while encoding or sending is ignored, not queued twice.
export function sender<R>(run: (text: string, files: File[]) => Promise<R>) {
  let busy = false;
  return async (text: string, files: File[]): Promise<R | "busy"> => {
    if (busy) return "busy";
    busy = true;
    try { return await run(text, files); }
    finally { busy = false; }
  };
}
