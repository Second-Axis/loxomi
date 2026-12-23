// Third-party notices for the hosted page (release audit #11). Lists every npm package whose code or CSS
// ships in app.js or app.css, with its version, its declared license and the full text of the license and
// notice files it ships, and writes them beside app.js as THIRD_PARTY_NOTICES.txt (so web.zip carries it).
// Packages come from Bun's metafile (only inputs that put bytes in an output count) plus the packages the
// board's Tailwind CSS imports, which PostCSS compiles outside Bun. Package names, versions and texts only:
// no paths from the build machine.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

export const NOTICES_FILE = "THIRD_PARTY_NOTICES.txt";

export interface BunMetafile { outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }> }

/** node_modules/<name> or node_modules/@scope/<name> holding file, at its last node_modules; null outside one. */
export function packageDir(file: string): string | null {
  const parts = file.split(sep);
  const i = parts.lastIndexOf("node_modules");
  const n = parts[i + 1]?.startsWith("@") ? 2 : 1;
  if (i < 0 || parts.length <= i + n) return null;
  return parts.slice(0, i + 1 + n).join(sep);
}

/** Absolute paths of the inputs that contribute bytes to any output. Metafile keys are relative to base (bun's cwd). */
export function shippedInputs(meta: BunMetafile, base: string): string[] {
  const files = new Set<string>();
  for (const output of Object.values(meta.outputs ?? {}))
    for (const [path, input] of Object.entries(output.inputs ?? {}))
      if (input.bytesInOutput > 0) files.add(isAbsolute(path) ? path : resolve(base, path));
  return [...files].sort();
}

/** Bare packages a CSS file @imports (board.css: tailwindcss, tw-animate-css, shadcn). */
export function cssImportedPackages(css: string): string[] {
  const names = new Set<string>();
  for (const m of css.matchAll(/@import\s+(?:url\()?\s*["']([^"']+)["']/g)) {
    const spec = m[1]!;
    if (/^(?:\.|\/|[a-z]+:)/i.test(spec)) continue;
    const segs = spec.split("/");
    names.add(spec.startsWith("@") ? segs.slice(0, 2).join("/") : segs[0]!);
  }
  return [...names].sort();
}

const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;

interface Entry { name: string; version: string; license: string; texts: { file: string; text: string }[] }

function declared(pkg: Record<string, unknown>): string {
  const l = pkg.license as unknown;
  if (typeof l === "string" && l.trim()) return l.trim();
  if (l && typeof l === "object" && typeof (l as { type?: unknown }).type === "string") return (l as { type: string }).type;
  const ls = pkg.licenses;
  if (Array.isArray(ls) && ls.length) return ls.map(x => typeof x === "string" ? x : (x as { type?: string })?.type ?? "?").join(" OR ");
  return "UNKNOWN";
}

// The standard texts, for a package that declares MIT or ISC but ships no license file (use-composed-ref).
const MIT = (holder: string) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
const ISC = (holder: string) => `ISC License

Copyright (c) ${holder}

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;
const STANDARD: Record<string, (holder: string) => string> = { MIT, ISC };

function holder(pkg: Record<string, unknown>, name: string): string {
  const a = pkg.author as unknown;
  const author = typeof a === "string" ? a : a && typeof a === "object" ? (a as { name?: unknown }).name : undefined;
  // Names only: an author string's <email> and (url) parts are left out.
  if (typeof author === "string" && author.replace(/<[^>]*>|\([^)]*\)/g, "").trim()) return author.replace(/<[^>]*>|\([^)]*\)/g, "").trim();
  const r = pkg.repository as unknown;
  const repo = typeof r === "string" ? r : r && typeof r === "object" ? (r as { url?: unknown }).url : undefined;
  const where = typeof repo === "string" ? repo.replace(/^git\+/, "").replace(/\.git$/, "") : "";
  return `the ${name} authors` + (where ? ` (${where})` : "");
}

function entry(dir: string): Entry {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
  const name = String(pkg.name), license = declared(pkg);
  const texts = readdirSync(dir).filter(f => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile()).sort()
    .map(file => ({ file, text: readFileSync(join(dir, file), "utf8").replace(/\r\n?/g, "\n").trim() }));
  if (texts.length === 0 && STANDARD[license])
    texts.push({ file: `(no license file ships with this package; its package.json declares ${license}, whose standard text follows)`,
      text: STANDARD[license]!(holder(pkg, name)) });
  return { name, version: String(pkg.version), license, texts };
}

/**
 * The notices text for the given package directories. A package with no license or notice file gets the
 * standard MIT or ISC text when it declares one of those; any other throws, so a new dependency like that
 * is looked at instead of shipping without its notice.
 */
export function noticesText(dirs: string[], extra: string[] = []): { text: string; packages: number; licenses: Record<string, number> } {
  const byId = new Map<string, Entry>();
  for (const dir of dirs) {
    const e = entry(dir);
    byId.set(e.name + "@" + e.version, e);
  }
  const entries = [...byId.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1);
  const missing = entries.filter(e => e.texts.length === 0).map(e => e.name + "@" + e.version);
  if (missing.length) throw new Error("no license or notice file in " + missing.join(", ") + "; add its license text to hosted-notices.ts before shipping it");
  const licenses: Record<string, number> = {};
  for (const e of entries) licenses[e.license] = (licenses[e.license] ?? 0) + 1;
  const rule = "=".repeat(78), thin = "-".repeat(78);
  const head = [
    "Third-party software notices for the Loxomi hosted Factory page",
    "",
    `app.js and app.css on this page include code from the ${entries.length} open source packages listed below.`,
    "Each entry gives the package, its version and declared license, then the license and notice files",
    "it ships, reproduced in full.",
    ...extra,
    "",
    "Licenses: " + Object.entries(licenses).sort(([a], [b]) => a < b ? -1 : 1).map(([l, n]) => `${l} (${n})`).join(", "),
    "",
    "Packages:",
    ...entries.map(e => `  ${e.name} ${e.version} (${e.license})`),
  ];
  const body = entries.flatMap(e => [
    "", rule, `${e.name} ${e.version}`, `License: ${e.license}`,
    ...e.texts.flatMap(t => [thin, t.file + ":", "", t.text]),
  ]);
  return { text: [...head, ...body, ""].join("\n"), packages: entries.length, licenses };
}

/** Writes THIRD_PARTY_NOTICES.txt into outDir for what this build shipped. */
export function writeNotices(opts: { meta: unknown; base: string; ui: string; outDir: string; cssPackages?: string[] }) {
  // Bun's types disagree on whether metafile is the object or its JSON; accept both.
  const meta = (typeof opts.meta === "string" ? JSON.parse(opts.meta) : opts.meta) as BunMetafile | undefined;
  if (!meta?.outputs) throw new Error("Bun.build returned no metafile");
  const inputs = shippedInputs(meta, opts.base);
  const dirs = new Set(inputs.map(packageDir).filter((d): d is string => d !== null));
  for (const name of opts.cssPackages ?? []) {
    const dir = join(opts.ui, "node_modules", name);
    if (!existsSync(join(dir, "package.json"))) throw new Error(`the board CSS imports ${name}, which is not installed in the UI root`);
    dirs.add(dir);
  }
  const ui = resolve(opts.ui) + sep;
  const shadcn = inputs.some(f => f.startsWith(ui + join("components", "ui") + sep)) && [...dirs].some(d => d.endsWith(sep + "shadcn"));
  const extra = shadcn ? ["The page's components/ui parts are adapted from shadcn/ui; its MIT license is the shadcn entry."] : [];
  const result = noticesText([...dirs], extra);
  writeFileSync(join(opts.outDir, NOTICES_FILE), result.text);
  return result;
}
