#!/usr/bin/env bun
// Bundles the hosted UI: packages/remote/hosted/main.tsx plus the factory UI itself (the full
// app for the owner, MemberHome for members), read from a UI source root that is only read.
//   bun bundle-hosted.ts <uiRoot> <outDir>
// Rewrites four imports and refuses everything else that would pull in the loopback app:
//   .../lib/transport   -> packages/remote/hosted/transport.ts  (relay transport; lib/client is shared)
//   .../app/remote-access -> packages/remote/hosted/remote-access-null.tsx  (Mac-only screen)
//   .../app/bring/bring-agents, entry -> packages/remote/hosted/bring-null.tsx  (LM.app only)
//   next/image          -> packages/remote/hosted/next-image.tsx
//   @factory-ui/...     -> <uiRoot>/...
//   lib/bridge, lib/projects, lib/session, lib/events, lib/remote-local, next/* (other), node:* -> build error
// Writes THIRD_PARTY_NOTICES.txt beside app.js (hosted-notices.ts).
// Checks the built page (hosted-load.ts): it fails if a name is missing or the page doesn't start. Every page that ships is built here:
// the static site and the relay's page (build-web.mjs), LM.app and the npm package (apps/desktop/scripts/bundle-lm.ts).
// Configuration is passed as arguments, never read from the environment.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { BunPlugin } from "bun";
import { cssImportedPackages, NOTICES_FILE, writeNotices } from "./hosted-notices";

const [uiArg, outArg] = process.argv.slice(2);
if (!uiArg || !outArg) { console.error("usage: bundle-hosted.ts <uiRoot> <outDir>"); process.exit(1); }
const ui = resolve(uiArg);
const hosted = resolve(import.meta.dir, "..", "hosted");
for (const f of ["app/settings.tsx", "app/ui.tsx", "app/globals.css", "app/page.tsx", "lib/settings.ts", "lib/transport.ts", "node_modules/react/package.json"]) {
  if (!existsSync(join(ui, f))) {
    console.error(`bundle-hosted: ${join(ui, f)} is missing. The hosted UI needs factory-ui with Settings (frontend task 11) and its dependencies installed.`);
    process.exit(1);
  }
}

const inside = (p: string, root: string) => p === root || p.startsWith(root + sep);
const forbidden = /(?:^|\/)lib\/(?:bridge|projects|session|events|remote-local)(?:\.ts)?$/;
const transport = /(?:^|\/)lib\/transport(?:\.ts)?$/;
// Local-only screens: replaced by a null component (remote access is set up on the Mac only).
const localOnly = /(?:^|\/)app\/remote-access(?:\.tsx)?$/;
// The study of a teammate's past sessions: only in LM.app on their own computer.
const teammateOnly = /(?:^|\/)app\/bring\/(?:bring-agents|entry)(?:\.tsx)?$/;

// Narrow filters only. A catch-all onResolve (even one that returns undefined) makes Bun 1.3 lose
// `export *` re-exports in packages such as @assistant-ui/react, so the full app would ship with
// undefined hooks (the chat timeline). Relative specs are intercepted only when they could name
// lib/transport or a loopback module.
const loopbackish = /(?:^|\/)(?:transport|bridge|projects|session|events|remote-local|remote-access|bring\/bring-agents|bring\/entry)(?:\.tsx?)?$/;
const plugin: BunPlugin = {
  name: "loxomi-hosted",
  setup(build) {
    build.onResolve({ filter: /^@factory-ui\// }, args => {
      const base = join(ui, args.path.slice("@factory-ui/".length));
      const hit = [base, base + ".tsx", base + ".ts"].find(p => existsSync(p) && !p.endsWith(sep));
      if (!hit) throw new Error(`hosted build: ${args.path} not found in the UI source root`);
      if (transport.test(hit)) return { path: join(hosted, "transport.ts") };
      if (localOnly.test(hit)) return { path: join(hosted, "remote-access-null.tsx") };
      if (teammateOnly.test(hit)) return { path: join(hosted, "bring-null.tsx") };
      if (forbidden.test(hit)) throw new Error(`hosted build refuses loopback module ${hit}`);
      return { path: hit };
    });
    build.onResolve({ filter: /^next(?:\/|$)/ }, args => {
      if (args.path === "next/image") return { path: join(hosted, "next-image.tsx") };
      throw new Error(`hosted build refuses ${args.path} (imported from ${args.importer})`);
    });
    build.onResolve({ filter: /^(?:node:|ws$)/ }, args => { throw new Error(`hosted build refuses ${args.path} (imported from ${args.importer})`); });
    build.onResolve({ filter: loopbackish }, args => {
      if (!args.path.startsWith(".")) return undefined;
      const target = resolve(args.importer ? dirname(args.importer) : hosted, args.path);
      if (inside(target, ui) && transport.test(target)) return { path: join(hosted, "transport.ts") };
      if (inside(target, ui) && localOnly.test(target)) return { path: join(hosted, "remote-access-null.tsx") };
      if (inside(target, ui) && teammateOnly.test(target)) return { path: join(hosted, "bring-null.tsx") };
      if (inside(target, ui) && forbidden.test(target)) throw new Error(`hosted build refuses loopback module ${target}`);
      return undefined;
    });
    // Bare packages always resolve from the UI root so React and Mantine have one copy. A package's
    // own "#..." subpath imports (vfile's #minpath) resolve from that package, with browser conditions.
    build.onResolve({ filter: /^[^./#]/ }, args => {
      const from = args.importer ? dirname(args.importer) : hosted;
      if (inside(from, hosted) || inside(from, ui)) return { path: Bun.resolveSync(args.path, ui) };
      return undefined;
    });
  },
};

const result = await Bun.build({
  entrypoints: [join(hosted, "main.tsx")],
  outdir: resolve(outArg),
  target: "browser",
  format: "esm",
  minify: true,
  splitting: false,
  naming: { entry: "app.[ext]", asset: "[name].[ext]" },
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [plugin],
  // Which inputs ship (bytesInOutput), for THIRD_PARTY_NOTICES.txt. It doesn't change the output.
  metafile: true,
  throw: false,
});
if (!result.success) {
  for (const m of result.logs) console.error("bundle-hosted: " + String(m.message ?? m));
  process.exit(1);
}
// The loopback transport and the Mac-only remote access screen must never ship.
const shipped = readFileSync(join(resolve(outArg), "app.js"), "utf8");
if (shipped.includes("/api/factory")) {
  console.error("bundle-hosted: app.js references the loopback route /api/factory; lib/transport was not replaced.");
  process.exit(1);
}
const leaked = ["remote-owner", "remote-connector", "Turn on remote access for this Mac", "remote-local", "study-look"].filter(m => shipped.includes(m));
if (leaked.length) {
  console.error("bundle-hosted: app.js contains code that belongs only on the Mac: " + leaked.join(", "));
  process.exit(1);
}
// The Queue board's Tailwind CSS (#584). The hosted entry doesn't go through layout.tsx
// and Bun doesn't run PostCSS, so compile app/tasks/board.css here with the UI root's own
// postcss and @tailwindcss/postcss (its lockfile), and append it to app.css. Theme and
// utilities only, never preflight (board.css decides that). Candidates come from the
// board (base = app/tasks) and its shadcn parts (components/ui). Offline and deterministic.
const board = join(ui, "app/tasks/board.css");
if (existsSync(board)) {
  const css = join(resolve(outArg), "app.css");
  try {
    const postcss = (await import(Bun.resolveSync("postcss", ui))).default;
    const tailwind = (await import(Bun.resolveSync("@tailwindcss/postcss", ui))).default;
    const source = readFileSync(board, "utf8") + '\n@source "../../components/ui";\n';
    const out = await postcss([tailwind({ base: join(ui, "app/tasks"), optimize: { minify: true } })])
      .process(source, { from: board, to: css, map: false });
    if (!existsSync(css)) throw new Error("app.css was not emitted");
    // The hosted CSP allows only same-origin and data: styles, fonts and images: anything
    // remote would silently degrade the page, so it fails the build instead.
    if (/@import|url\(\s*["']?(?:https?:)?\/\//i.test(out.css)) throw new Error("the compiled CSS references another file or a remote URL");
    appendFileSync(css, "\n" + out.css);
  } catch (error) {
    console.error("bundle-hosted: compiling the board's Tailwind CSS failed: " + String((error as Error)?.message ?? error));
    process.exit(1);
  }
}
// Release audit #11: the license notices of every package in app.js and app.css, beside app.js.
try {
  const notices = writeNotices({ meta: result.metafile, base: process.cwd(), ui, outDir: resolve(outArg),
    cssPackages: existsSync(board) ? cssImportedPackages(readFileSync(board, "utf8")) : [] });
  console.log(`bundle-hosted: ${NOTICES_FILE} covers ${notices.packages} packages`);
} catch (error) {
  console.error("bundle-hosted: writing " + NOTICES_FILE + " failed: " + String((error as Error)?.message ?? error));
  process.exit(1);
}
// In a process of its own: this one has the UI's build tools loaded, a browser doesn't.
const load = Bun.spawnSync([process.execPath, join(import.meta.dir, "hosted-load.ts"), ui, join(resolve(outArg), "app.js")],
  { stdout: "ignore", stderr: "pipe", timeout: 120_000 });
if (load.exitCode !== 0) {
  console.error("bundle-hosted: " + (load.stderr.toString().trim() || "checking the built page took more than 2 minutes"));
  console.error("bundle-hosted: if a name is missing, Bun may have dropped it by chance (hosted-load.ts). Build again; it must pass.");
  process.exit(1);
}
console.log("bundle-hosted: " + result.outputs.map(o => o.path.split(sep).pop()).sort().join(", "));
