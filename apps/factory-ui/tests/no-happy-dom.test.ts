// #1321: happy-dom is a test-only DOM. No app code (app/, lib/, components/) may import it, so it can't
// reach the Next or hosted bundles. A test that uses it must register the globals and remove them again;
// npm test (scripts/test.ts) runs each file as its own `bun` step.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

// import … from, export … from, side-effect import, import() and require().
const domImport = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](?:happy-dom|@happy-dom\/)/;
const source = /\.(?:[cm]?[jt]sx?|css)$/;

export function check(files: Map<string, string>) {
  const runtime: string[] = [];
  const unbalanced: string[] = [];
  for (const [path, text] of files) {
    if (!domImport.test(text)) continue;
    if (!path.startsWith("tests/")) runtime.push(path);
    else if (!/GlobalRegistrator\.register\(/.test(text) || !/GlobalRegistrator\.unregister\(/.test(text)) unbalanced.push(path);
  }
  return { runtime: runtime.sort(), unbalanced: unbalanced.sort() };
}

function tree(root: string) {
  const files = new Map<string, string>();
  for (const dir of ["app", "lib", "components", "tests"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !source.test(entry.name)) continue;
      const full = join(entry.parentPath, entry.name);
      files.set(relative(root, full).split(sep).join("/"), readFileSync(full, "utf8"));
    }
  }
  return files;
}

{
  // Mutation proof on synthetic files.
  for (const text of [
    'import { Window } from "happy-dom";',
    "import { GlobalRegistrator } from '@happy-dom/global-registrator';",
    'export { Window } from "happy-dom";',
    'const { Window } = await import("happy-dom");',
    'const dom = require("happy-dom");',
  ]) assert.deepEqual(check(new Map([["lib/probe.ts", text]])), { runtime: ["lib/probe.ts"], unbalanced: [] }, text);
  const half = 'import { GlobalRegistrator } from "@happy-dom/global-registrator";\nGlobalRegistrator.register();';
  assert.deepEqual(check(new Map([["tests/leaky.test.tsx", half]])), { runtime: [], unbalanced: ["tests/leaky.test.tsx"] });
  assert.deepEqual(check(new Map([["app/notes.tsx", "// Tests run in happy-dom; the app never does."]])), { runtime: [], unbalanced: [] });
  console.log("PASS happy-dom guard catches every import form in app code and a DOM test that never unregisters");
}

{
  const files = tree(join(import.meta.dir, ".."));
  files.delete("tests/no-happy-dom.test.ts"); // this guard's own synthetic import strings
  const { runtime, unbalanced } = check(files);
  assert.deepEqual(runtime, [], "happy-dom is test-only; remove it from: " + runtime.join(", "));
  assert.deepEqual(unbalanced, [], "register and unregister happy-dom's globals in: " + unbalanced.join(", "));
  const users = [...files].filter(([path, text]) => path.startsWith("tests/") && domImport.test(text)).map(([path]) => path).sort();
  const script = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")).scripts.test as string;
  for (const path of users) assert.ok(script.split(" ").includes(path), path + " runs as its own npm test step");
  console.log(`PASS happy-dom stays test-only: no import under app/, lib/ or components/; ${users.length} DOM test file(s), each its own step`);
}
