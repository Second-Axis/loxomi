// Builds LM.app (and with --package, the .app bundle plus a .dmg) from this checkout.
//
//   bun scripts/build.ts             app files in build/app (run them with `npx electron build/app`)
//   bun scripts/build.ts --package   also out/LM-darwin-<arch>/LM.app and out/LM-<version>-<arch>.dmg
//
// Options: --lm-root <dir>   the LM checkout the app's hosts run (default: this repository's main checkout)
//          --working-tree    build the web app from uncommitted files too (default: the committed HEAD)
//          --reuse-web       keep the web app from the last build (only the shell changed)
//
// The web app is built in a scratch copy under build/, never in apps/factory-ui, so a running
// `next dev` or `lm web start` there is untouched. Nothing is signed with a developer identity,
// notarized or uploaded: the bundle gets an ad-hoc signature so macOS runs it on this Mac.
// LM.app/Contents/Resources carries LICENSE, LICENSE.electron.txt, LICENSES.chromium.html and
// THIRD_PARTY_NOTICES.txt (scripts/notices.ts), so the .dmg has them too.
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { forbiddenIn, thirdPartyNotices } from "./notices";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const desktop = resolve(import.meta.dir, "..");
const repo = resolve(desktop, "../..");
const ui = join(repo, "apps", "factory-ui");
const buildDir = join(desktop, "build");
const appDir = join(buildDir, "app");
const uiCopy = join(buildDir, "factory-ui");
const outDir = join(desktop, "out");
const pkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
const electronVersion = JSON.parse(readFileSync(join(desktop, "node_modules", "electron", "package.json"), "utf8")).version;
const arch = process.arch === "arm64" ? "arm64" : "x64";

const step = (text: string) => console.log("\n▸ " + text);

// The checkout hosts run from: the main worktree of this repository, so an app built in a linked
// worktree still runs the owner's usual `lm` code.
const commonDir = (await $`git -C ${repo} rev-parse --path-format=absolute --git-common-dir`.text()).trim();
const lmRoot = resolve(value("--lm-root") ?? dirname(commonDir));
const commit = (await $`git -C ${repo} rev-parse HEAD`.text()).trim();
const dirty = (await $`git -C ${repo} status --porcelain -- apps/factory-ui apps/desktop`.text()).trim() !== "";

if (!existsSync(join(ui, "node_modules", "next", "package.json")))
  throw new Error(`The web app's dependencies are missing. Run: (cd ${ui} && npm ci --workspaces=false)`);
if (!existsSync(join(desktop, "node_modules", "electron", "dist")))
  await $`node ${join(desktop, "node_modules", "electron", "install.js")}`;

rmSync(appDir, { recursive: true, force: true });
mkdirSync(join(appDir, "dist", "home"), { recursive: true });

// ---------------------------------------------------------------- web app (Next standalone)
const webOut = join(buildDir, "web");
if (flag("--reuse-web") && existsSync(join(webOut, "server.js"))) step("Reusing the web app built before (--reuse-web)");
else await buildWeb();
// sharp's libvips is LGPL-3.0-or-later, which LM's license can't carry (next.config.mjs keeps it out).
const forbidden = forbiddenIn(webOut);
if (forbidden.length) throw new Error("The web app must not ship sharp or libvips. Found: " + forbidden.join(", "));
cpSync(webOut, join(appDir, "web"), { recursive: true });

async function buildWeb() {
step("Building the web app (" + (flag("--working-tree") ? "working tree" : "commit " + commit.slice(0, 10)) + ")");
rmSync(uiCopy, { recursive: true, force: true });
mkdirSync(uiCopy, { recursive: true });
if (flag("--working-tree")) {
  for (const name of readdirSync(ui)) {
    if ([".next", "node_modules", "tests", "next-env.d.ts"].includes(name) || name.startsWith(".env") || name.endsWith(".tsbuildinfo")) continue;
    cpSync(join(ui, name), join(uiCopy, name), { recursive: true });
  }
} else {
  await $`git -C ${repo} archive --format=tar HEAD apps/factory-ui | tar -x -C ${uiCopy} --strip-components=2 --exclude=apps/factory-ui/tests`;
}
// APFS clone: instant and takes no extra space. The copy's own dependencies, so file tracing stays inside it.
await $`cp -cR ${join(ui, "node_modules")} ${join(uiCopy, "node_modules")}`;
await $`./node_modules/.bin/next build --webpack`.cwd(uiCopy).env({
  PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NEXT_TELEMETRY_DISABLED: "1", FACTORY_STANDALONE: "1",
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
});
const standalone = join(uiCopy, ".next", "standalone");
if (!existsSync(join(standalone, "server.js"))) throw new Error("next build gave no standalone server.js");
rmSync(webOut, { recursive: true, force: true });
cpSync(standalone, webOut, { recursive: true, verbatimSymlinks: false, dereference: true });
cpSync(join(uiCopy, ".next", "static"), join(webOut, ".next", "static"), { recursive: true });
cpSync(join(uiCopy, "public"), join(webOut, "public"), { recursive: true });
// Never ship env files or a project list from the build machine.
for (const name of readdirSync(webOut)) if (name.startsWith(".env")) rmSync(join(webOut, name));
}

// ---------------------------------------------------------------- the shell
step("Bundling the desktop shell");
const bundle = async (entry: string, out: string, target: "node" | "browser", format: "cjs" | "iife") => {
  const r = await Bun.build({ entrypoints: [join(desktop, entry)], target, format, external: ["electron"], minify: false,
    sourcemap: "none", define: { "process.env.NODE_ENV": '"production"' } });
  if (!r.success) throw new AggregateError(r.logs, "bundle failed: " + entry);
  writeFileSync(join(appDir, out), await r.outputs[0]!.text());
};
await bundle("src/main.ts", "dist/main.js", "node", "cjs");
await bundle("src/preload.ts", "dist/preload.js", "node", "cjs");
await bundle("src/home/home.ts", "dist/home/home.js", "browser", "iife");
for (const f of ["index.html", "home.css"]) cpSync(join(desktop, "src", "home", f), join(appDir, "dist", "home", f));
cpSync(join(ui, "public", "loxomi-l-black.png"), join(appDir, "dist", "home", "mark.png"));
cpSync(join(desktop, "assets", "icon.png"), join(appDir, "dist", "icon.png"));
writeFileSync(join(appDir, "package.json"), JSON.stringify({
  name: pkg.name, productName: pkg.productName, version: pkg.version, description: pkg.description,
  license: pkg.license, author: pkg.author, main: "dist/main.js",
}, null, 2) + "\n");
// The license requires its notice in every copy, and package.json points at this file.
cpSync(join(repo, "LICENSE"), join(appDir, "LICENSE"));

// Notices for LM.app/Contents/Resources: LM's license, Electron's, Chromium's, and the web app's
// packages (texts from the full install the web app was built from; tracing drops license files).
const noticesDir = join(buildDir, "notices");
rmSync(noticesDir, { recursive: true, force: true });
mkdirSync(noticesDir);
if (!existsSync(join(uiCopy, "node_modules"))) throw new Error("No web app install at " + uiCopy + " to read licenses from. Build without --reuse-web.");
const notices = thirdPartyNotices(webOut, uiCopy);
writeFileSync(join(noticesDir, "THIRD_PARTY_NOTICES.txt"), notices.text);
cpSync(join(repo, "LICENSE"), join(noticesDir, "LICENSE"));
const electronDist = join(desktop, "node_modules", "electron", "dist");
cpSync(join(electronDist, "LICENSE"), join(noticesDir, "LICENSE.electron.txt"));
cpSync(join(electronDist, "LICENSES.chromium.html"), join(noticesDir, "LICENSES.chromium.html"));
const noticeFiles = readdirSync(noticesDir).sort().map(name => join(noticesDir, name));
console.log(`  notices: ${notices.shipped.length} server packages, ${notices.vendored.length} vendored by Next, ` +
  `${notices.bundled.length} compiled into the web app`);
writeFileSync(join(appDir, "build-info.json"), JSON.stringify({
  lmRoot, commit: commit + (dirty ? "-dirty" : ""), builtAt: new Date().toISOString(), version: pkg.version,
}, null, 2) + "\n");
console.log("  app files: " + appDir);
console.log("  hosts run the LM checkout at " + lmRoot);

if (!flag("--package")) process.exit(0);

// ---------------------------------------------------------------- LM.app and the .dmg
step("Making the icon");
const iconset = join(buildDir, "icon.iconset");
rmSync(iconset, { recursive: true, force: true });
mkdirSync(iconset);
for (const size of [16, 32, 128, 256, 512]) {
  await $`sips -z ${size} ${size} ${join(desktop, "assets", "icon.png")} --out ${join(iconset, `icon_${size}x${size}.png`)}`.quiet();
  await $`sips -z ${size * 2} ${size * 2} ${join(desktop, "assets", "icon.png")} --out ${join(iconset, `icon_${size}x${size}@2x.png`)}`.quiet();
}
const icns = join(buildDir, "icon.icns");
await $`iconutil -c icns ${iconset} -o ${icns}`;

step("Packaging LM.app (Electron " + electronVersion + ", " + arch + ")");
const { packager } = await import("@electron/packager");
const [bundleDir] = await packager({
  dir: appDir, out: outDir, overwrite: true, platform: "darwin", arch, electronVersion, name: "LM", executableName: "LM",
  appBundleId: "ai.secondaxis.lm", appCategoryType: "public.app-category.developer-tools", appVersion: pkg.version,
  buildVersion: commit.slice(0, 12), icon: icns, asar: false, prune: false, derefSymlinks: true, quiet: true,
  extraResource: noticeFiles,
  appCopyright: "Copyright © 2026 Aakash Bhatnagar",
  extendInfo: {
    LSMinimumSystemVersion: "12.0",
    NSHumanReadableCopyright: "Copyright © 2026 Aakash Bhatnagar",
    // Folders dropped on the Dock icon open as projects (app "open-file").
    CFBundleDocumentTypes: [{ CFBundleTypeName: "Folder", CFBundleTypeRole: "Viewer", LSHandlerRank: "Alternate",
      LSItemContentTypes: ["public.folder"] }],
  },
} as Parameters<typeof packager>[0]);
const appPath = join(bundleDir!, "LM.app");
for (const file of noticeFiles)
  if (!existsSync(join(appPath, "Contents", "Resources", basename(file)))) throw new Error("LM.app is missing " + basename(file));
step("Ad-hoc signing (this Mac only; not notarized)");
await $`codesign --force --deep --sign - ${appPath}`;
await $`codesign --verify --deep --strict ${appPath}`;

step("Making the disk image");
const dmgStage = join(buildDir, "dmg");
rmSync(dmgStage, { recursive: true, force: true });
mkdirSync(dmgStage);
await $`ditto ${appPath} ${join(dmgStage, "LM.app")}`;
symlinkSync("/Applications", join(dmgStage, "Applications"));
const dmg = join(outDir, `LM-${pkg.version}-${arch}.dmg`);
rmSync(dmg, { force: true });
await $`hdiutil create -volname LM -srcfolder ${dmgStage} -ov -format UDZO -fs HFS+ ${dmg}`.quiet();
rmSync(dmgStage, { recursive: true, force: true });
console.log("\n✓ " + appPath + "\n✓ " + dmg);
console.log("  " + basename(dmg) + ": open it and drag LM to Applications, or run LM.app from " + bundleDir);
