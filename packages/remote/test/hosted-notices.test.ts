// hosted-notices.ts (release audit #11): which packages a hosted build shipped, and their notices text.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cssImportedPackages, noticesText, packageDir, shippedInputs } from "../scripts/hosted-notices";
import { scratch } from "./tmp";

function pkg(root: string, name: string, json: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = join(root, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", ...json }));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}

describe("hosted notices", () => {
  test("packageDir: the package at the last node_modules, scoped or not", () => {
    expect(packageDir("/r/node_modules/react/cjs/react.js")).toBe("/r/node_modules/react");
    expect(packageDir("/r/node_modules/@mantine/core/esm/index.mjs")).toBe("/r/node_modules/@mantine/core");
    expect(packageDir("/r/node_modules/a/node_modules/@s/b/x.js")).toBe("/r/node_modules/a/node_modules/@s/b");
    expect(packageDir("/r/apps/factory-ui/app/ui.tsx")).toBeNull();
    expect(packageDir("/r/node_modules/@scope")).toBeNull();
  });
  test("shippedInputs: only inputs with bytes in an output, resolved against bun's cwd", () => {
    const meta = { outputs: {
      "./app.js": { inputs: { "node_modules/a/i.js": { bytesInOutput: 10 }, "node_modules/b/i.js": { bytesInOutput: 0 } } },
      "./app.css": { inputs: { "/abs/node_modules/c/c.css": { bytesInOutput: 3 } } },
    } };
    expect(shippedInputs(meta, "/base")).toEqual(["/abs/node_modules/c/c.css", "/base/node_modules/a/i.js"]);
  });
  test("cssImportedPackages: bare @import specifiers only", () => {
    const css = '@import "tailwindcss/theme.css" layer(theme);\n@import "tw-animate-css";\n@import "shadcn/tailwind.css";\n' +
      '@import "./local.css";\n@import url("https://x.example/y.css");\n@import "@scope/pkg/a.css";\n';
    expect(cssImportedPackages(css)).toEqual(["@scope/pkg", "shadcn", "tailwindcss", "tw-animate-css"]);
  });
  test("noticesText: every package once, sorted, with its license files in full; MIT or ISC without a file gets the standard text", () => {
    const root = scratch("notices-");
    const a = pkg(root, "zeta", { license: "ISC" }, { LICENSE: "ISC License\r\n\r\nCopyright (c) Zeta\r\n" });
    const b = pkg(root, "@s/alpha", { license: { type: "Apache-2.0" } }, { "LICENSE.txt": "Apache License\nVersion 2.0", NOTICE: "Alpha NOTICE" });
    const c = pkg(root, "nofile", { license: "MIT", author: "Ada Lovelace <ada@example.test> (https://ada.example.test)" });
    const d = pkg(root, "norepo", { license: "MIT", repository: { url: "git+https://github.com/x/norepo.git" } });
    const r = noticesText([a, b, c, d, a]);
    expect(r.packages).toBe(4);
    expect(r.licenses).toEqual({ ISC: 1, "Apache-2.0": 1, MIT: 2 });
    expect(r.text).toContain("include code from the 4 open source packages");
    expect(r.text.indexOf("\n@s/alpha 1.0.0\n")).toBeLessThan(r.text.indexOf("\nnofile 1.0.0\n"));
    expect(r.text.indexOf("\nnofile 1.0.0\n")).toBeLessThan(r.text.indexOf("\nzeta 1.0.0\n"));
    expect(r.text).toContain("LICENSE.txt:\n\nApache License\nVersion 2.0");
    expect(r.text).toContain("NOTICE:\n\nAlpha NOTICE");
    expect(r.text).toContain("ISC License\n\nCopyright (c) Zeta");
    expect(r.text).not.toContain("\r");
    expect(r.text).toContain("Copyright (c) Ada Lovelace\n");
    expect(r.text).not.toContain("ada@example.test");
    expect(r.text).toContain("Copyright (c) the norepo authors (https://github.com/x/norepo)");
    expect(r.text).not.toContain(root);
  });
  test("noticesText: a package with no license file and no standard text to fall back on fails the build", () => {
    const root = scratch("notices-");
    const e = pkg(root, "mystery", { license: "BSD-3-Clause" });
    expect(() => noticesText([e])).toThrow("no license or notice file in mystery@1.0.0");
  });
});
