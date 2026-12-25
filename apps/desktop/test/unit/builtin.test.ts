import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuiltinLm, hostPort } from "../../src/builtin";
import { builtinPath, run, type Run } from "../../src/lm";
import { contentHash, NOT_SHIPPED, redistributable } from "../../scripts/bundle-lm";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "lm desktop builtin ")));
const commit = "a".repeat(40);
function shipped(id: string) {
  const dir = join(temp(), "lm");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "packages"));
  writeFileSync(join(dir, "loxomi"), "#!/bin/sh\necho " + id + "\n");
  chmodSync(join(dir, "loxomi"), 0o755);
  symlinkSync("../packages", join(dir, "bin", "link"));
  writeFileSync(join(dir, "bundle.json"), JSON.stringify({ id, commit, bun: "1.3.14" }));
  return dir;
}
const OLD = "0".repeat(12) + "-" + "1".repeat(12), NEW = "2".repeat(12) + "-" + "3".repeat(12);
/** The real tools, but with a made-up process list. */
const withProcesses = (lines: () => string[]): Run => (file, args, o) =>
  file === "/bin/ps" ? Promise.resolve({ code: 0, stdout: lines().join("\n") + "\n", stderr: "" }) : run(file, args, o);

test("the shipped LM is copied out of the app once, whole, runnable, with its links and without the download mark", async () => {
  const from = shipped(NEW), dir = join(temp(), "runtime");
  const mark = await run("/usr/bin/xattr", ["-w", "com.apple.quarantine", "0081;0;Test;", join(from, "loxomi")], { cwd: "/", env: {}, timeout: 5000 });
  expect(mark.code).toBe(0);
  let copies = 0;
  const exec: Run = (file, args, o) => { if (file.endsWith("ditto")) copies++; return run(file, args, o); };
  const lm = new BuiltinLm(from, dir, exec, temp());
  expect(lm.isReady).toBe(false);
  mkdirSync(join(dir, ".copy-1"), { recursive: true }); // left by an interrupted start
  expect(await Promise.all([lm.ready(), lm.ready()])).toEqual([join(dir, NEW), join(dir, NEW)]);
  await lm.ready();
  expect(copies).toBe(1);
  expect(readdirSync(dir)).toEqual([NEW]);
  expect((await run(join(lm.root!, "loxomi"), [], { cwd: "/", env: {}, timeout: 5000 })).stdout).toBe(NEW + "\n");
  expect(existsSync(join(lm.root!, "bin", "link"))).toBe(true);
  expect((await run("/usr/bin/xattr", ["-l", join(lm.root!, "loxomi")], { cwd: "/", env: {}, timeout: 5000 })).stdout).not.toContain("quarantine");
});

test("a failed copy leaves nothing behind and says why; an app without LM says so", async () => {
  const dir = join(temp(), "runtime");
  const full = new BuiltinLm(shipped(NEW), dir, async () => ({ code: 1, stdout: "", stderr: "ditto: /x: No space left on device" }), temp());
  await expect(full.ready()).rejects.toThrow("disk is full");
  expect(readdirSync(dir)).toEqual([]);
  const none = new BuiltinLm(join(temp(), "nothing"), dir, run, temp());
  expect(none.bundle).toBeUndefined();
  await expect(none.ready()).rejects.toThrow("no built-in LM");
});

test("an update runs beside the old version, which goes once no host and no login service uses it", async () => {
  const dir = join(temp(), "runtime"), home = temp();
  await new BuiltinLm(shipped(OLD), dir, withProcesses(() => []), home).ready();
  let lines = [`${dir}/${OLD}/bin/bun --no-env-file ${dir}/${OLD}/packages/cli/src/main.ts serve --agents --local-only --port 23456`,
    "/Users/me/.bun/bin/bun --no-env-file /Users/me/LM/packages/cli/src/main.ts serve --agents --port 23457"];
  const lm = new BuiltinLm(shipped(NEW), dir, withProcesses(() => lines), home);
  expect(await lm.prune()).toEqual([]); // the new version isn't there yet
  await lm.ready();
  expect([...await lm.olderHosts()]).toEqual([[23456, OLD]]);
  // A host from a checkout counts only when the person just left that checkout for the built-in LM.
  const before = lines;
  lines = [...before, "/Users/me/.bun/bin/bun /Users/me/lm/packages/cli/src/main.ts serve --agents --port 24000"];
  expect([...await lm.olderHosts()]).toEqual([[23456, OLD]]);
  expect([...await lm.olderHosts("/Users/me/other")]).toEqual([[23456, OLD]]);
  expect([...await lm.olderHosts("/Users/me/lm")]).toEqual([[23456, OLD], [24000, "/Users/me/lm"]]);
  lines = before;
  expect(await lm.prune()).toEqual([]);
  lines = [];
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const plist = join(agents, "dev.loxomi.agents.x.plist");
  writeFileSync(plist, `<string>${dir}/${OLD}/bin/bun</string>`);
  expect(await lm.prune()).toEqual([]);
  writeFileSync(plist, `<string>${dir}/${NEW}/bin/bun</string>`);
  expect(await lm.prune()).toEqual([OLD]);
  expect(readdirSync(dir)).toEqual([NEW]);
});

test("the host port matches the CLI's own formula, and the built-in LM's PATH has no Bun of this Mac", () => {
  const source = readFileSync(join(import.meta.dir, "../../../../packages/cli/src/agentService.ts"), "utf8");
  expect(source).toContain("20000 + (parseInt(workspace.slice(0, 8), 16) % 25000)");
  expect(source).toContain("hostPort(workspaceId(cwd))");
  expect(hostPort("ffffffff" + "0".repeat(56))).toBe(20000 + (0xffffffff % 25000));
  const path = builtinPath("/usr/bin:/bin", "/Users/me", ["/n/bin"]).split(":");
  expect(path).toContain("/Users/me/.local/bin");
  expect(path.at(-1)).toBe("/n/bin");
  expect(path.some(d => d.includes(".bun"))).toBe(false);
});

test("only packages whose license allows a copy may ship", () => {
  for (const ok of ["MIT", "Apache-2.0", "(MIT OR CC0-1.0)", "MIT OR GPL-3.0", "BSD-3-Clause AND MIT"]) expect(redistributable(ok)).toBe(true);
  for (const no of ["", "SEE LICENSE IN README.md", "UNLICENSED", "LGPL-3.0-or-later", "MIT AND GPL-3.0"]) expect(redistributable(no)).toBe(false);
  expect(NOT_SHIPPED.test("@anthropic-ai/claude-agent-sdk")).toBe(true);
  expect(NOT_SHIPPED.test("@anthropic-ai/claude-agent-sdk-darwin-arm64")).toBe(true);
  expect(NOT_SHIPPED.test("@anthropic-ai/sdk")).toBe(false);
});

test("the bundle id follows the content, not the build", () => {
  const a = shipped(NEW), b = shipped(NEW);
  expect(contentHash(a)).toBe(contentHash(b));
  chmodSync(join(b, "loxomi"), 0o644);
  expect(contentHash(a)).not.toBe(contentHash(b));
});
