#!/usr/bin/env bun
// Builds what a remote access host runs, into one directory:
//   relay.js   the relay as one file; runs with Bun on any machine
//   page/      the web page as static files, built for your public values (build-web.mjs)
//   bun packages/remote/scripts/build-relay.ts [output directory]     (default packages/remote/dist-relay)
// The values come from the REMOTE_* variables or packages/remote/remote.local.json, as build-web.mjs
// describes. The output holds public values only. Serve page/ from the relay (REMOTE_WEB_DIR) or
// from any static host. packages/remote/Dockerfile packs the directory into a container, and LM's
// local mode (packages/cli/src/remoteRelayChild.ts) runs the same two parts on this machine.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const pkg = join(import.meta.dir, "..");
const out = resolve(process.argv[2] ?? join(pkg, "dist-relay"));
const fail = (message: string): never => { console.error("build-relay: " + message); process.exit(1); };

mkdirSync(out, { recursive: true });
const page = join(out, "page");
const web = spawnSync(process.execPath, [join(pkg, "scripts", "build-web.mjs")], { encoding: "utf8", env: { ...process.env, BUN_BIN: process.execPath, REMOTE_WEB_OUT: page } });
if (web.status !== 0) fail("the page didn't build: " + (web.stderr || web.error?.message || "").trim());
if (!readFileSync(join(page, "config.js"), "utf8").includes("LOXOMI_REMOTE")) fail("no public values. Set the REMOTE_* variables or write packages/remote/remote.local.json (docs/REMOTE-HOSTING.md)");

const built = await Bun.build({ entrypoints: [join(pkg, "src", "relay-main.ts")], outdir: out, naming: "relay.js", target: "bun" })
  .catch((e: AggregateError) => fail("the relay didn't build: " + (e.errors?.map(String).join("; ") || e.message)));
if (!built.success) fail("the relay didn't build: " + built.logs.map(String).join("; "));
console.log(`build-relay: wrote relay.js and page/ to ${out}`);
