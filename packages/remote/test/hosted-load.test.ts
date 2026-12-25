// Every built page is loaded once before it can ship (scripts/hosted-load.ts, run by bundle-hosted.ts; task 1509).
// The real page is built here, then broken in the way that was seen on December 24, 2026: a minified name that
// is used and never defined, in a build that reported success.
// UI root as in hosted-boot.test.ts; skipped without real node_modules.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./tmp";

const pkg = join(import.meta.dir, ".."), root = join(pkg, "..", "..");
const uiFile = join(pkg, ".test-ui-root");
const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : join(root, "apps/factory-ui");
const modules = join(UI, "node_modules");
const REAL = existsSync(modules) && !lstatSync(modules).isSymbolicLink() && existsSync(join(modules, "@happy-dom/global-registrator"));
if (!REAL) console.log("SKIP hosted load: " + modules + " is missing, symlinked or has no happy-dom");

const run = (script: string, ...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, join(pkg, "scripts", script), ...args], { cwd: root });
  return { code: p.exitCode, stderr: p.stderr.toString() };
};
let dir = "", good = "";
/** Loads this app.js. A refused one must be kept, byte for byte; the test removes its own copy again. */
function load(js: string, ...patience: string[]) {
  const app = join(dir, "app-" + Bun.hash(js).toString(16) + ".js");
  writeFileSync(app, js);
  const r = run("hosted-load.ts", UI, app, ...patience);
  return { ...r, kept: takeKept(r.stderr) };
}
function takeKept(stderr: string) {
  const path = / kept in (.+)$/m.exec(stderr)?.[1];
  if (!path) return;
  const text = readFileSync(path, "utf8");
  rmSync(path);
  return text;
}

setDefaultTimeout(60_000);
describe.skipIf(!REAL)("a built page is loaded once before it ships", () => {
  beforeAll(() => {
    dir = scratch("load-");
    const r = run("bundle-hosted.ts", UI, join(dir, "out"));
    if (r.code !== 0) throw new Error("hosted build failed: " + r.stderr);
    good = readFileSync(join(dir, "out", "app.js"), "utf8");
  });
  test("the page as built loads, and nothing is kept", () => {
    expect(load(good)).toEqual({ code: 0, stderr: "", kept: undefined });
  });
  test("a wrapped module that is used and never defined is refused, named and kept", () => {
    // var k20=G2(()=>{…}) in a good build; the broken one had k20() and no k20.
    const wrapper = /\bvar ([\w$]+)=[\w$]+\(\(\)=>\{/.exec(good)!;
    const broken = good.slice(0, wrapper.index) + good.slice(wrapper.index).replace(`var ${wrapper[1]}=`, "var neverUsedName=");
    const r = load(broken);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`${wrapper[1]} is used and never defined`);
    expect(r.stderr).toContain(`${wrapper[1]} is not defined`);
    expect(r.kept).toBe(broken);
  });
  test("a missing name in code that runs only later is refused too, though the page starts", () => {
    const r = load(good + "\nexport function later() { return k20zz(typeof guarded0 === 'undefined' ? 0 : guarded0); }\n");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the built page is broken: k20zz is used and never defined\n");
  });
  test("a page that stays blank, or never asks Google, is refused", () => {
    expect(load("export {};", "500").stderr).toContain("the page stayed blank");
    expect(load('document.getElementById("root").innerHTML = "<style>a{}</style>";', "500").stderr).toContain("the page stayed blank");
    expect(load('document.getElementById("root").textContent = "Hello";', "500").stderr).toContain("never asked for the Google sign-in");
  });
  test("the build itself fails when its page doesn't load", () => {
    // A copy of the UI sources whose sign-in throws. Everything in it bundles.
    const ui = join(dir, "ui");
    mkdirSync(ui);
    for (const name of readdirSync(UI)) {
      if (name === "node_modules") symlinkSync(modules, join(ui, name));
      else if (!name.startsWith(".") && name !== "tests") cpSync(join(UI, name), join(ui, name), { recursive: true });
    }
    const member = join(ui, "app", "member.tsx");
    writeFileSync(member, readFileSync(member, "utf8") + '\nthrow new ReferenceError("fixture0 is not defined");\n');
    const r = run("bundle-hosted.ts", ui, join(dir, "broken"));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("bundle-hosted: the built page is broken");
    expect(takeKept(r.stderr)).toBe(readFileSync(join(dir, "broken", "app.js"), "utf8"));
  });
});
