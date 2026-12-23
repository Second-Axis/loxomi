// The Agent SDK is installed without its bundled Claude Code binaries.
//
// @anthropic-ai/claude-agent-sdk lists one optional package per platform, each
// carrying a full Claude Code binary (darwin-arm64 alone is 305 MB unpacked). LM
// never uses them: every read passes pathToClaudeCodeExecutable, the host's own
// installed claude. The root package.json `overrides` resolve each of those
// packages to one local, empty stub (packages/cli/stubs/no-claude-binary), so a
// normal `bun install` of any checkout downloads none of them. Without a path
// and with no bundled binary the SDK throws ("Native CLI binary … not found");
// it never falls back to a claude on PATH.
//
// These tests keep the three in step: the SDK's optional list in the lockfile,
// the overrides, and the stub. A version bump that adds a platform fails here
// before it can pull a binary into every install.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const SDK = "@anthropic-ai/claude-agent-sdk";
const STUB_DIR = "packages/cli/stubs/no-claude-binary";
const STUB_SPEC = `file:./${STUB_DIR}`;

const json = (path: string) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
/** bun.lock is JSON with trailing commas. */
const lockfile = () => JSON.parse(readFileSync(join(ROOT, "bun.lock"), "utf8").replace(/,(\s*[}\]])/g, "$1"));

describe("Agent SDK packaging", () => {
  test("every optional platform package of the pinned SDK is overridden to the empty stub, and nothing else is", () => {
    const lock = lockfile();
    const cliPin = json("packages/cli/package.json").dependencies[SDK];
    const entry = lock.packages[SDK];
    expect(entry[0]).toBe(`${SDK}@${cliPin}`);
    const platforms = Object.keys(entry[2].optionalDependencies ?? {}).sort();
    expect(platforms.length).toBeGreaterThan(0);
    expect(platforms.every((n) => n.startsWith(`${SDK}-`))).toBe(true);

    const overrides = json("package.json").overrides as Record<string, string>;
    expect(Object.keys(overrides).sort()).toEqual(platforms);
    for (const name of platforms) expect(overrides[name]).toBe(STUB_SPEC);
    // The lockfile records the same overrides.
    expect(lock.overrides).toEqual(overrides);
  });

  test("the lockfile resolves each platform package to the stub and holds no registry tarball for any of them", () => {
    const lock = lockfile();
    const platforms = Object.keys(lock.packages[SDK][2].optionalDependencies);
    for (const name of platforms) {
      expect(lock.packages[`${SDK}/${name}`]).toEqual([`${name}@${STUB_SPEC}`, {}]);
      expect(lock.packages[name]).toBeUndefined();
    }
    const registryPlatformEntries = Object.values(lock.packages as Record<string, unknown[]>)
      .map((e) => String(e[0]))
      .filter((id) => id.startsWith(`${SDK}-`) && !id.includes("@file:"));
    expect(registryPlatformEntries).toEqual([]);
  });

  test("the stub is one package.json with no binary, files, scripts, dependencies or platform limits", () => {
    expect(readdirSync(join(ROOT, STUB_DIR))).toEqual(["package.json"]);
    const stub = json(`${STUB_DIR}/package.json`);
    expect(Object.keys(stub).sort()).toEqual(["description", "license", "name", "private", "version"]);
    expect(stub.private).toBe(true);
    expect(existsSync(join(ROOT, STUB_DIR, "claude"))).toBe(false);
    expect(existsSync(join(ROOT, STUB_DIR, "claude.exe"))).toBe(false);
  });

  test("the installed tree matches: the SDK's own optional list is the overridden set and no platform package carries a binary", () => {
    const installed = join(ROOT, "packages/cli/node_modules", SDK, "package.json");
    const sdk = JSON.parse(readFileSync(installed, "utf8"));
    const overrides = json("package.json").overrides as Record<string, string>;
    expect(Object.keys(sdk.optionalDependencies).sort()).toEqual(Object.keys(overrides).sort());
    const store = join(ROOT, "node_modules/.bun");
    const platformDirs = readdirSync(store).filter((d) => d.startsWith("@anthropic-ai+claude-agent-sdk-"));
    expect(platformDirs.length).toBe(Object.keys(overrides).length);
    for (const d of platformDirs) {
      expect(d).toContain("@file+");
      const name = d.slice("@anthropic-ai+".length, d.indexOf("@file+"));
      const pkgDir = join(store, d, "node_modules", "@anthropic-ai", name);
      expect(readdirSync(pkgDir)).toEqual(["package.json"]);
    }
  });
});
