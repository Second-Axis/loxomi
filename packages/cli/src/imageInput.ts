import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { imageAttachment, MAX_IMAGE_BYTES, MAX_IMAGES, type ImageAttachment } from "@secondaxis/core";

const suffix = /\.(?:png|jpe?g|gif|webp)$/i;
const explicit = /^\/image(?:\s|$)/;
const pathStart = /^(?:\/|~\/|\.\/|\.\.\/|file:\/\/)/i;

// Terminal drops are literal paths, often shell-quoted or backslash-escaped.
// Decode the quoting here, without shell expansion or executing the input.
function takePath(input: string, allowRelative: boolean) {
  const token = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^ \t\r\n'"\\])+/.exec(input)?.[0];
  if (!token) return;
  let raw = token;
  let path = token.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/g,
    (_, double, single, escaped) => double !== undefined ? double.replace(/\\(.)/g, "$1") : single ?? escaped);
  if (!allowRelative && !pathStart.test(path)) return;
  if (!suffix.test(path)) {
    // Some terminals insert a raw, unquoted Finder path including spaces.
    const unquoted = /^(?:\/|~\/|\.\/|\.\.\/)[^\r\n]*?\.(?:png|jpe?g|gif|webp)(?=\s|$)/i.exec(input)?.[0];
    if (!unquoted || /\s(?:\/|~\/|file:\/\/)/.test(unquoted)) return;
    raw = path = unquoted;
  }
  if (path.startsWith("file://")) {
    const url = new URL(path);
    if (url.hostname || url.search || url.hash) throw new Error("Select a local image file.");
    path = fileURLToPath(url);
  }
  if (/[\x00-\x1f\x7f]/.test(path) || !suffix.test(path)) throw new Error("Invalid image path.");
  if (path.startsWith("~/")) path = resolve(homedir(), path.slice(2));
  return { path: resolve(path), rest: input.slice(raw.length).trimStart() };
}

export function parseImageLine(line: string) {
  const command = explicit.test(line);
  if (!command && /^\/[\w-]+(?:\s|$)/.test(line)) return { paths: [], caption: line };
  let rest = command ? line.slice(6).trimStart() : line;
  const paths: string[] = [];
  while (rest) {
    const item = takePath(rest, command);
    if (!item) break;
    paths.push(item.path);
    if (paths.length > MAX_IMAGES) throw new Error("Attach up to four images.");
    rest = item.rest;
  }
  if (command && !paths.length) throw new Error("Use /image followed by a PNG, JPEG, GIF or WebP file path.");
  return { paths, caption: rest };
}

// A drop can also arrive as a single paste after a typed question. Keep the
// selected paths in front of the caption so the user can inspect or edit them.
export function insertDrop(buffer: string, pasted: string): string | undefined {
  const drop = pasted.trim();
  if (!/\.(?:png|jpe?g|gif|webp)['"]?$/i.test(drop) || explicit.test(drop)) return;
  try {
    const { paths, caption } = parseImageLine(drop);
    if (!paths.length || caption) return;
    if (!buffer.trim()) return drop + " ";
    if (buffer.trim() === "/image") return "/image " + drop + " ";
    const previous = parseImageLine(buffer.trimStart());
    if (previous.paths.length) {
      const prefix = buffer.slice(0, buffer.length - previous.caption.length).trimEnd();
      return prefix + " " + drop + " " + previous.caption;
    }
    if (!buffer.trimStart().startsWith("/")) return drop + " " + buffer;
  } catch { /* Leave an invalid paste editable. */ }
}

export function readImage(path: string): ImageAttachment {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_IMAGE_BYTES)
      throw new Error("Select a regular image file up to 5 MiB.");
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) throw new Error("The selected file changed. Select it again.");
      offset += n;
    }
    return imageAttachment(bytes);
  } finally {
    closeSync(fd);
  }
}

/** Only interactive user input can import a file. Never interpret a skill,
 * a remote message, the ledger, a tool result or piped text as a local path. */
export function prepareInput(line: string, interactive: boolean, read = readImage) {
  if (!interactive) return { text: line, images: [] as ImageAttachment[] };
  const { paths, caption } = parseImageLine(line);
  if (!paths.length) return { text: line, images: [] as ImageAttachment[] };
  const images = paths.map((path) => read(path));
  const labels = paths.map((_, i) => "[Image " + (i + 1) + "]").join(" ");
  return { text: caption ? labels + " " + caption : labels, images };
}

/** Quote the displayed path using the same literal grammar as a terminal drop. */
export function pickerPrompt(path: string): string {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path))
    throw new Error("Select an image with a single-line local path.");
  return "/image " + JSON.stringify(path) + " ";
}

/** The picker only fills the next prompt. Enter is still required to send. */
export async function chooseImagePath(): Promise<string> {
  if (process.platform !== "darwin") throw new Error("Paste a local file path after /image.");
  const picker = Bun.spawn(["/usr/bin/osascript", "-e",
    'POSIX path of (choose file with prompt "Select an image for this turn" of type {"public.png","public.jpeg","com.compuserve.gif","org.webmproject.webp"})',
  ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(picker.stdout).text(), new Response(picker.stderr).text(), picker.exited,
  ]);
  if (code && err.includes("-128")) return "";
  const path = out.replace(/\r?\n$/, "");
  if (code || !path) throw new Error("Could not open the picker. Paste the path after /image.");
  return pickerPrompt(path);
}
