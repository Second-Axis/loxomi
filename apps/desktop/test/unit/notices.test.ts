import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forbiddenIn, packageDirs, thirdPartyNotices } from "../../scripts/notices";

function tree(files: Record<string, string | object>) {
  const root = mkdtempSync(join(tmpdir(), "lm-notices-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof body === "string" ? body : JSON.stringify(body));
  }
  return root;
}

// The full install the web app is built from, and the standalone copy Next traces out of it
// (package.json files and code only: tracing drops license files).
function fixture() {
  const app = tree({
    "package.json": { name: "web", dependencies: { a: "1", d: "1", next: "16", sharp: "0" } },
    "node_modules/.bin/next": "#!/bin/sh\n",
    "node_modules/a/package.json": { name: "a", version: "1.0.0", license: "MIT", author: { name: "Ann" } },
    "node_modules/a/LICENSE": "MIT License\r\nCopyright (c) Ann\r\n",
    "node_modules/a/node_modules/c/package.json": { name: "c", version: "2.0.0", license: "ISC", repository: { url: "https://example.test/c" } },
    "node_modules/a/node_modules/c/license.md": "ISC License, Copyright (c) Cee",
    "node_modules/@s/b/package.json": { name: "@s/b", version: "3.0.0", license: "Apache-2.0" },
    "node_modules/@s/b/LICENSE.txt": "Apache License 2.0 text",
    "node_modules/@s/b/NOTICE": "b NOTICE text",
    "node_modules/caniuse-lite/package.json": { name: "caniuse-lite", version: "1.0.3", license: "CC-BY-4.0" },
    "node_modules/caniuse-lite/LICENSE": "Attribution 4.0 International",
    "node_modules/d/package.json": { name: "d", version: "4.0.0", license: "MIT",
      dependencies: { e: "1", "@types/x": "1" }, optionalDependencies: { f: "1" } },
    "node_modules/d/LICENSE": "d license",
    "node_modules/e/package.json": { name: "e", version: "5.0.0", license: "BSD-3-Clause", dependencies: { a: "1" } },
    "node_modules/@types/x/package.json": { name: "@types/x", version: "1.0.0", license: "MIT" },
    "node_modules/next/package.json": { name: "next", version: "16.0.0", license: "MIT", dependencies: { "next-only": "1" } },
    "node_modules/next/license.md": "next license",
    "node_modules/next/dist/compiled/zod/package.json": { name: "zod", license: "MIT", author: "Colin" },
    "node_modules/next/dist/compiled/zod/LICENSE": "zod license",
    "node_modules/next/dist/compiled/@scope/v/package.json": { name: "@scope/v", license: "MIT" },
    "node_modules/next/dist/compiled/@scope/v/LICENSE": "v license",
    "node_modules/next/dist/compiled/unused/package.json": { name: "unused", license: "MIT" },
    "node_modules/next-only/package.json": { name: "next-only", version: "1.0.0", license: "MIT" },
    "node_modules/sharp/package.json": { name: "sharp", version: "0.35.0", license: "Apache-2.0" },
  });
  const web = tree({
    "server.js": "",
    "node_modules/a/package.json": { name: "a", version: "1.0.0" },
    "node_modules/a/node_modules/c/package.json": { name: "c", version: "2.0.0" },
    "node_modules/@s/b/package.json": { name: "@s/b", version: "3.0.0" },
    "node_modules/caniuse-lite/package.json": { name: "caniuse-lite", version: "1.0.3" },
    "node_modules/next/package.json": { name: "next", version: "16.0.0" },
    "node_modules/next/dist/compiled/zod/index.cjs": "",
    "node_modules/next/dist/compiled/@scope/v/index.js": "",
    "node_modules/next/dist/compiled/next-server/server.js": "",
    "node_modules/next/dist/server/image-optimizer/sharp.js": "",
  });
  return { app, web };
}

test("finds packages in a node_modules tree, scoped and nested, keyed by their path", () => {
  const { web } = fixture();
  expect([...packageDirs(join(web, "node_modules")).keys()].sort()).toEqual([
    "node_modules/@s/b", "node_modules/a", "node_modules/a/node_modules/c", "node_modules/caniuse-lite", "node_modules/next",
  ]);
});

test("lists the server's packages with license texts from the full install", () => {
  const { app, web } = fixture();
  const n = thirdPartyNotices(web, app);
  expect(n.shipped.map(p => `${p.name}@${p.version} ${p.license}`)).toEqual([
    "@s/b@3.0.0 Apache-2.0", "a@1.0.0 MIT", "c@2.0.0 ISC", "caniuse-lite@1.0.3 CC-BY-4.0", "next@16.0.0 MIT",
  ]);
  expect(n.text).toContain("---- a 1.0.0 (MIT)\nAuthor: Ann\n\nMIT License\nCopyright (c) Ann\n");
  expect(n.text).toContain("---- c 2.0.0 (ISC)\nSource: https://example.test/c\n\nISC License, Copyright (c) Cee");
  // Apache-2.0 needs its NOTICE too.
  expect(n.text).toContain("[LICENSE.txt]\nApache License 2.0 text\n\n[NOTICE]\nb NOTICE text");
  expect(n.missingText.filter(m => m.startsWith("server:"))).toEqual([]);
});

test("adds Next's vendored packages that ship, and the packages compiled into the web app", () => {
  const { app, web } = fixture();
  const n = thirdPartyNotices(web, app);
  // next-server has no package.json: it is Next's own code, under Next's license.
  expect(n.vendored.map(p => p.name)).toEqual(["@scope/v", "zod"]);
  expect(n.text).toContain("---- zod (MIT)\nAuthor: Colin\n\nzod license");
  // Runtime dependencies not already listed: no types, nothing only Next depends on, no sharp,
  // and the optional f that is not installed is skipped.
  expect(n.bundled.map(p => `${p.name}@${p.version}`)).toEqual(["d@4.0.0", "e@5.0.0"]);
  expect(n.missingText).toEqual(["bundled: e@5.0.0"]);
  expect(n.text).toContain("The package has no license file. Its package.json declares the license as BSD-3-Clause.");
  expect(n.text).not.toContain("sharp");
});

test("credits caniuse-lite under CC BY 4.0 when it ships", () => {
  const { app, web } = fixture();
  const { text } = thirdPartyNotices(web, app);
  expect(text).toContain("==== Attribution: caniuse-lite");
  expect(text).toContain("caniuse-lite 1.0.3, browser support data from Can I use (https://caniuse.com)");
  expect(text).toContain("https://creativecommons.org/licenses/by/4.0/");
  expect(text.indexOf("==== Attribution")).toBeLessThan(text.indexOf("==== Packages in the web app's server"));
});

test("flags sharp, its libvips builds and libvips files, and nothing else", () => {
  const { web } = fixture();
  expect(forbiddenIn(web)).toEqual([]);
  const bad = tree({
    "node_modules/sharp/package.json": { name: "sharp" },
    "node_modules/@img/sharp-libvips-darwin-arm64/package.json": { name: "@img/sharp-libvips-darwin-arm64" },
    "node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.17.dylib": "",
    "node_modules/next/package.json": { name: "next" },
    "node_modules/next/vendor/libvips-cpp.8.17.dylib": "",
    "node_modules/next/dist/server/image-optimizer/sharp.js": "",
  });
  expect(forbiddenIn(bad)).toEqual([
    "node_modules/@img/sharp-libvips-darwin-arm64",
    "node_modules/next/vendor/libvips-cpp.8.17.dylib",
    "node_modules/sharp",
  ]);
});
