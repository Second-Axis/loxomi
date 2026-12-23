// #1890: next dev (Turbopack, turbopack.root = apps/factory-ui) cannot resolve a module outside the app, so a
// relative import that leaves apps/factory-ui returns 500 for every page and /api/factory op, although bun,
// tsc and `next build --webpack` all accept it. This guard fails when:
// 1. any file under app/, lib/ or components/ imports a relative path that resolves outside apps/factory-ui;
// 2. a file in lib/remote-vendor/ is no longer byte-identical to its source in packages/remote.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const appRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(appRoot, "..", "..");

// import … from, export … from, side-effect import, import() and require(); relative specifiers only.
const relativeImport = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']*)["']/g;
const scanned = /\.(?:[cm]?[jt]sx?)$/;

export function outside(files: Map<string, string>, root: string) {
  const found: string[] = [];
  for (const [path, text] of files) {
    for (const match of text.matchAll(relativeImport)) {
      const target = resolve(dirname(join(root, path)), match[1]);
      if (target !== root && !target.startsWith(root + sep)) found.push(path + " → " + match[1]);
    }
  }
  return found.sort();
}

function tree(root: string) {
  const files = new Map<string, string>();
  for (const dir of ["app", "lib", "components"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !scanned.test(entry.name)) continue;
      const full = join(entry.parentPath, entry.name);
      files.set(relative(root, full).split(sep).join("/"), readFileSync(full, "utf8"));
    }
  }
  return files;
}

// The scanner itself: it flags what broke :3410 on f1d37ad and accepts in-app and package imports.
const probe = new Map([
  ["lib/remote-local.ts", 'import publicValues from "../../../packages/remote/remote.public.json";\nimport { x } from "./remote-vendor/owner";'],
  ["app/page.tsx", 'import RemoteAccess from "./remote-access";\nimport "../lib/client";\nconst m = await import("../../packages/x");\nimport { useState } from "react";'],
]);
assert.deepEqual(outside(probe, appRoot), [
  "app/page.tsx → ../../packages/x",
  "lib/remote-local.ts → ../../../packages/remote/remote.public.json",
]);

const leaks = outside(tree(appRoot), appRoot);
assert.deepEqual(leaks, [], "apps/factory-ui source imports outside the app; next dev (Turbopack) cannot resolve these:\n" + leaks.join("\n"));

const vendored: [string, string][] = [
  ["owner.ts", "packages/remote/src/owner.ts"],
  ["connectorConfig.ts", "packages/remote/src/connectorConfig.ts"],
  ["host.ts", "packages/remote/src/host.ts"],
  ["settings.ts", "packages/remote/src/settings.ts"],
  ["memberid.ts", "packages/remote/src/memberid.ts"],
  ["google.ts", "packages/remote/src/google.ts"],
  ["remote.public.json", "packages/remote/remote.public.json"],
];
const vendorDir = join(appRoot, "lib", "remote-vendor");
assert.deepEqual(readdirSync(vendorDir).sort(), vendored.map(([name]) => name).sort(), "lib/remote-vendor holds exactly the listed copies");
for (const [name, source] of vendored) {
  assert.ok(readFileSync(join(vendorDir, name)).equals(readFileSync(join(repoRoot, source))),
    "lib/remote-vendor/" + name + " differs from " + source + "; copy it again byte for byte");
}

console.log("PASS remote-vendor: no app import leaves apps/factory-ui; " + vendored.length + " vendored files identical to packages/remote");
