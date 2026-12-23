// Third-party notices for the web app LM.app ships (apps/factory-ui as a Next standalone server).
//
// Next's file tracing copies only the files the server loads, so the packages in the standalone
// node_modules have lost their LICENSE files. Their texts come from the same packages in the full
// install the web app was built from. The notices cover three groups:
//   1. packages in the standalone server's node_modules;
//   2. packages Next.js vendors in next/dist/compiled whose folders ship there;
//   3. packages compiled into the web app's bundles (.next): the web app's runtime dependencies and
//      theirs, Next.js's own excepted.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export type Pkg = { name: string; version: string; license: string; author: string; source: string; texts: { file: string; text: string }[] };

/** Packages LM.app must never ship: sharp and its libvips builds (LGPL-3.0-or-later). */
export const FORBIDDEN = /^(sharp|@img\/.+)$/;
/** Not compiled into the web app: type declarations, and Next.js, whose own dependencies are in its
 *  standalone node_modules or vendored in next/dist/compiled when they ship at all. */
const NOT_BUNDLED = /^(@types\/.+|next)$/;
const LICENSE_FILE = /^((licen[cs]e|copying|notice|unlicense)([.-].*)?|third[-_]party[-_]notices(\..*)?)$/i;

const readJson = (file: string): Record<string, unknown> | undefined => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
};
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const str = (v: unknown) => typeof v === "string" ? v : "";

function person(v: unknown) {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "name" in v) return str((v as { name: unknown }).name);
  return "";
}

function declaredLicense(meta: Record<string, unknown>) {
  const l = meta.license ?? meta.licenses;
  if (typeof l === "string") return l;
  if (Array.isArray(l)) return l.map(x => typeof x === "string" ? x : str((x as { type?: unknown })?.type)).filter(Boolean).join(" OR ");
  if (l && typeof l === "object") return str((l as { type?: unknown }).type);
  return "";
}

function sourceUrl(meta: Record<string, unknown>) {
  const r = meta.repository;
  const url = typeof r === "string" ? r : r && typeof r === "object" ? str((r as { url?: unknown }).url) : "";
  return url || str(meta.homepage);
}

/** A package's metadata and the license, copying and notice files at its top level. */
export function readPkg(dir: string, fallbackName = ""): Pkg | undefined {
  const meta = readJson(join(dir, "package.json"));
  if (!meta) return undefined;
  const texts = readdirSync(dir).filter(f => LICENSE_FILE.test(f) && !isDir(join(dir, f))).sort()
    .map(file => ({ file, text: readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n").trimEnd() }));
  return { name: str(meta.name) || fallbackName, version: str(meta.version), license: declaredLicense(meta),
    author: person(meta.author), source: sourceUrl(meta), texts };
}

/** Package folders in a node_modules tree, nested node_modules included, keyed by path from the tree's parent. */
export function packageDirs(nodeModules: string, base = dirname(nodeModules)): Map<string, string> {
  const found = new Map<string, string>();
  if (!isDir(nodeModules)) return found;
  const add = (dir: string) => {
    if (!existsSync(join(dir, "package.json"))) return;
    found.set(relative(base, dir), dir);
    for (const [k, v] of packageDirs(join(dir, "node_modules"), base)) found.set(k, v);
  };
  for (const name of readdirSync(nodeModules)) {
    if (name.startsWith(".")) continue;
    const dir = join(nodeModules, name);
    if (name.startsWith("@")) { if (isDir(dir)) for (const sub of readdirSync(dir)) add(join(dir, sub)); }
    else add(dir);
  }
  return found;
}

/** Names of shipped packages that are forbidden, and any file whose name says libvips. */
export function forbiddenIn(webDir: string): string[] {
  const hits: string[] = [];
  for (const [rel, dir] of packageDirs(join(webDir, "node_modules"))) {
    const name = str(readJson(join(dir, "package.json"))?.name);
    if (FORBIDDEN.test(name) || /(^|\/)(sharp|@img)(\/|$)/.test(rel)) hits.push(rel);
  }
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (/libvips/i.test(name)) hits.push(relative(webDir, p));
      else if (isDir(p)) walk(p);
    }
  };
  walk(webDir);
  return [...new Set(hits)].sort();
}

/** Node's lookup of `name` from a package folder, stopping at the app's own node_modules. */
function resolveFrom(dir: string, name: string, root: string) {
  for (let d = dir; ; d = dirname(d)) {
    const candidate = join(d, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (d === root || dirname(d) === d) return undefined;
  }
}

/** The app's runtime packages: its dependencies and theirs (installed optional ones too), without
 *  forbidden packages and those that are never compiled into its bundles. */
export function runtimePackages(appDir: string): Map<string, string> {
  const meta = readJson(join(appDir, "package.json")) ?? {};
  const seen = new Map<string, string>();
  const visit = (from: string, name: string) => {
    if (FORBIDDEN.test(name) || NOT_BUNDLED.test(name)) return;
    const dir = resolveFrom(from, name, appDir);
    if (!dir) return;
    const rel = relative(appDir, dir);
    if (seen.has(rel)) return;
    seen.set(rel, dir);
    const m = readJson(join(dir, "package.json")) ?? {};
    for (const field of ["dependencies", "optionalDependencies"] as const)
      for (const dep of Object.keys((m[field] as Record<string, string>) ?? {})) visit(dir, dep);
  };
  for (const dep of Object.keys((meta.dependencies as Record<string, string>) ?? {})) visit(appDir, dep);
  return seen;
}

/** Next's vendored packages whose folders the standalone server ships. */
function vendoredDirs(webDir: string, sourceNext: string): Map<string, string> {
  const shipped = join(webDir, "node_modules", "next", "dist", "compiled");
  const found = new Map<string, string>();
  if (!isDir(shipped)) return found;
  const add = (rel: string) => { const dir = join(sourceNext, "dist", "compiled", rel); if (existsSync(join(dir, "package.json"))) found.set(rel, dir); };
  for (const name of readdirSync(shipped)) {
    if (!isDir(join(shipped, name))) continue;
    if (name.startsWith("@")) for (const sub of readdirSync(join(shipped, name))) add(name + "/" + sub);
    else add(name);
  }
  return found;
}

const key = (p: Pkg) => p.name + "@" + p.version;
const byName = (a: Pkg, b: Pkg) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version);

export type Notices = { text: string; shipped: Pkg[]; vendored: Pkg[]; bundled: Pkg[]; missingText: string[] };

/** The notices for a standalone web app in `webDir`, built from the full app install in `appDir`. */
export function thirdPartyNotices(webDir: string, appDir: string): Notices {
  const missing: string[] = [];
  const fromSource = (rel: string, shippedDir: string) => {
    const p = readPkg(join(appDir, rel)) ?? readPkg(shippedDir);
    if (!p) throw new Error("No package.json for " + rel);
    return p;
  };
  const shipped = [...packageDirs(join(webDir, "node_modules"))].map(([rel, dir]) => fromSource(rel, dir)).sort(byName);
  const sourceNext = join(appDir, "node_modules", "next");
  const vendored = [...vendoredDirs(webDir, sourceNext)].map(([rel, dir]) => readPkg(dir, rel)!)
    .sort(byName);
  const listed = new Set(shipped.map(key));
  const bundled = [...runtimePackages(appDir).values()].map(dir => readPkg(dir)!)
    .filter(p => !listed.has(key(p))).sort(byName)
    .filter((p, i, all) => i === 0 || key(all[i - 1]!) !== key(p));

  const entry = (p: Pkg, where: string) => {
    if (!p.texts.length) missing.push(where + ": " + key(p));
    const head = `---- ${p.name}${p.version ? " " + p.version : ""} (${p.license || "license not declared"})`;
    const lines = [head];
    if (p.author) lines.push("Author: " + p.author);
    if (p.source) lines.push("Source: " + p.source);
    lines.push("");
    if (p.texts.length) for (const t of p.texts) lines.push((p.texts.length > 1 ? `[${t.file}]\n` : "") + t.text, "");
    else lines.push(`The package has no license file. Its package.json declares the license as ${p.license || "(none)"}.`, "");
    return lines.join("\n");
  };
  const caniuse = shipped.find(p => p.name === "caniuse-lite") ?? bundled.find(p => p.name === "caniuse-lite");
  const section = (title: string, list: Pkg[], where: string) =>
    [`==== ${title} (${list.length})`, "", ...list.map(p => entry(p, where))].join("\n");

  const text = [
    "LM third-party notices",
    "",
    "LM.app includes the open source software listed below, with the license text each package ships.",
    "Electron's license is in LICENSE.electron.txt and Chromium's notices are in LICENSES.chromium.html,",
    "both in this folder. LM's own license is in LICENSE.",
    "",
    ...(caniuse ? [
      "==== Attribution: caniuse-lite",
      "",
      `This app includes caniuse-lite ${caniuse.version}, browser support data from Can I use (https://caniuse.com)`,
      "by Alexis Deveria, packaged by Ben Briggs and the Browserslist project",
      "(https://github.com/browserslist/caniuse-lite). It is licensed under the Creative Commons Attribution 4.0",
      "International License (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). The data is unmodified;",
      "only the files the web app's server loads are included. The full license text follows below.",
      "",
    ] : []),
    section("Packages in the web app's server (app/web/node_modules)", shipped, "server"),
    section("Packages Next.js includes in its own package (app/web/node_modules/next/dist/compiled)", vendored, "next/dist/compiled"),
    section("Packages compiled into the web app (app/web/.next)", bundled, "bundled"),
  ].join("\n");
  return { text: text.trimEnd() + "\n", shipped, vendored, bundled, missingText: missing };
}
