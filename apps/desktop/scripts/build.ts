// Builds LM.app (and with --package, the .app bundle plus a .dmg) from this checkout.
//
//   bun scripts/build.ts             app files in build/app (run them with `npx electron build/app`)
//   bun scripts/build.ts --package   also out/LM-darwin-<arch>/LM.app and out/LM-<version>-<arch>.dmg
//   bun scripts/build.ts --release   the same, for other people's Macs: it knows no checkout
//
// Every LM.app has LM built in (bundle-lm.ts): the host code of this commit, its packages and Bun.
// An app from --package still runs its hosts from this repository's main checkout, as `lm` does in a
// terminal, until Settings says otherwise. An app from --release runs the built-in LM.
//
// Options: --lm-root <dir>   the LM checkout a --package app's hosts run (default: this repository's main checkout)
//          --working-tree    build the web app from uncommitted files too (default: the committed HEAD)
//          --reuse-web       keep the web app from the last build (only the shell changed)
//
// The web app is built in a scratch copy under build/, never in apps/factory-ui, so a running
// `next dev` or `lm web start` there is untouched. Nothing is signed with a developer identity,
// notarized or uploaded: the bundle gets an ad-hoc signature so macOS runs it on this Mac.
// LM.app/Contents/Resources carries LICENSE, LICENSE.electron.txt, LICENSES.chromium.html, LICENSES.bun.txt
// and THIRD_PARTY_NOTICES.txt (scripts/notices.ts), so the .dmg has them too.
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BUN, bundleLm } from "./bundle-lm";
import { thirdPartyNotices } from "./notices";
import { buildWeb, noForbidden } from "./web";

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
const release = flag("--release");
/** Electron 44 and later need macOS 13 (electron docs/breaking-changes.md), and so does Bun (its installation docs). */
const MIN_MACOS = "13.0";

const step = (text: string) => console.log("\n▸ " + text);

// The checkout a --package app's hosts run from: the main worktree of this repository, so an app built in
// a linked worktree still runs the owner's usual `lm` code. A release app has none, and no path of this Mac.
const commonDir = (await $`git -C ${repo} rev-parse --path-format=absolute --git-common-dir`.text()).trim();
if (release && value("--lm-root")) throw new Error("A --release app runs its built-in LM. Leave out --lm-root.");
const lmRoot = release ? undefined : resolve(value("--lm-root") ?? dirname(commonDir));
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
else {
  step("Building the web app (" + (flag("--working-tree") ? "working tree" : "commit " + commit.slice(0, 10)) + ")");
  await buildWeb({ repo, copy: uiCopy, out: webOut, workingTree: flag("--working-tree") });
}
noForbidden(webOut);
cpSync(webOut, join(appDir, "web"), { recursive: true });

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

// ---------------------------------------------------------------- the built-in LM
step("Bundling LM " + commit.slice(0, 10) + " and Bun " + BUN.version);
const lm = await bundleLm({ repo, commit, out: join(buildDir, "lm"), cache: join(buildDir, "cache"), arch, ui: uiCopy });
console.log(`  ${lm.id}: ${lm.packages.length} packages`);

// Notices for LM.app/Contents/Resources: LM's license, Electron's, Chromium's, Bun's, and the packages of
// the built-in LM and the web app (texts from the full install it was built from; tracing drops license files).
const noticesDir = join(buildDir, "notices");
rmSync(noticesDir, { recursive: true, force: true });
mkdirSync(noticesDir);
if (!existsSync(join(uiCopy, "node_modules"))) throw new Error("No web app install at " + uiCopy + " to read licenses from. Build without --reuse-web.");
const notices = thirdPartyNotices(webOut, uiCopy, lm.packages);
writeFileSync(join(noticesDir, "THIRD_PARTY_NOTICES.txt"), notices.text);
cpSync(join(repo, "LICENSE"), join(noticesDir, "LICENSE"));
const electronDist = join(desktop, "node_modules", "electron", "dist");
cpSync(join(electronDist, "LICENSE"), join(noticesDir, "LICENSE.electron.txt"));
cpSync(join(electronDist, "LICENSES.chromium.html"), join(noticesDir, "LICENSES.chromium.html"));
cpSync(join(desktop, "licenses", `bun-${BUN.version}.txt`), join(noticesDir, "LICENSES.bun.txt"));
const noticeFiles = readdirSync(noticesDir).sort().map(name => join(noticesDir, name));
console.log(`  notices: ${notices.shipped.length} server packages, ${notices.vendored.length} vendored by Next, ` +
  `${notices.bundled.length} compiled into the web app, ${lm.packages.length} in the built-in LM`);
writeFileSync(join(appDir, "build-info.json"), JSON.stringify({
  ...(lmRoot ? { lmRoot } : {}), commit: commit + (dirty ? "-dirty" : ""), builtAt: new Date().toISOString(), version: pkg.version,
}, null, 2) + "\n");
console.log("  app files: " + appDir);
console.log("  hosts run " + (lmRoot ? "the LM checkout at " + lmRoot : "the built-in LM"));

if (!flag("--package") && !release) process.exit(0);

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
    LSMinimumSystemVersion: MIN_MACOS,
    NSHumanReadableCopyright: "Copyright © 2026 Aakash Bhatnagar",
    // Folders dropped on the Dock icon open as projects (app "open-file").
    CFBundleDocumentTypes: [{ CFBundleTypeName: "Folder", CFBundleTypeRole: "Viewer", LSHandlerRank: "Alternate",
      LSItemContentTypes: ["public.folder"] }],
  },
} as Parameters<typeof packager>[0]);
const appPath = join(bundleDir!, "LM.app");
for (const file of noticeFiles)
  if (!existsSync(join(appPath, "Contents", "Resources", basename(file)))) throw new Error("LM.app is missing " + basename(file));
// Copied after packaging, so its links stay links.
const shipped = join(appPath, "Contents", "Resources", "lm");
await $`ditto ${lm.dir} ${shipped}`;
step("Ad-hoc signing (this Mac only; not notarized)");
await $`codesign --force --deep --sign - ${appPath}`;
await $`codesign --verify --deep --strict ${appPath}`;
// Bun keeps the signature of its own release: macOS ties the Keychain items LM's host makes to it.
await $`codesign --verify --strict -R ${'=anchor apple generic and certificate leaf[subject.OU] = "7FRXF46ZSN"'} ${join(shipped, "bin", "bun")}`;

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
