import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { benchmarkHostRunning, claudeUpdatePlan, keepClaudeCodeCurrent, nativeLauncher, settingsEnv, STALE_LOCK_MS, updateClaudeCode, updateLine, UPDATE_OPT_OUTS } from "../src/claudeUpdate";
import { claudeCodeVersion } from "../src/claude";

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "claude-update-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A home with the native installer's layout: ~/.local/bin/claude -> ~/.local/share/claude/versions/<v>. */
function nativeHome(script: string, version = "2.1.346") {
  const home = temp();
  const versions = join(home, ".local", "share", "claude", "versions");
  mkdirSync(versions, { recursive: true });
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(versions, version), "#!/bin/sh\n" + script + "\n");
  chmodSync(join(versions, version), 0o755);
  const launcher = join(home, ".local", "bin", "claude");
  symlinkSync(join(versions, version), launcher);
  return { home, versions, launcher };
}

test("native launcher: only a symlink into ~/.local/share/claude/versions/", () => {
  const { home, launcher } = nativeHome("true");
  expect(nativeLauncher(launcher, home)).toBe(true);
  const other = temp();
  writeFileSync(join(other, "claude"), "#!/bin/sh\n");
  expect(nativeLauncher(join(other, "claude"), home)).toBe(false); // a plain file (npm, custom launcher)
  symlinkSync(join(other, "claude"), join(other, "link"));
  expect(nativeLauncher(join(other, "link"), home)).toBe(false); // a symlink elsewhere (Homebrew)
  expect(nativeLauncher(join(other, "missing"), home)).toBe(false);
  expect(nativeLauncher("claude", home)).toBe(false); // a bare name on PATH
});

test("plan: benchmark hosts and every owner opt-out (environment or settings env) never update; non-native installs are left alone", () => {
  const base = { binary: "/b", benchmark: false, env: {}, settings: {}, native: () => true };
  expect(claudeUpdatePlan(base)).toEqual({ run: true });
  expect(claudeUpdatePlan({ ...base, benchmark: true })).toEqual({ run: false, reason: "benchmark" });
  for (const name of UPDATE_OPT_OUTS) {
    expect(claudeUpdatePlan({ ...base, env: { [name]: "1" } })).toEqual({ run: false, reason: "opted_out" });
    expect(claudeUpdatePlan({ ...base, settings: { [name]: "1" } })).toEqual({ run: false, reason: "opted_out" });
    expect(claudeUpdatePlan({ ...base, settings: { [name]: 1 } })).toEqual({ run: false, reason: "opted_out" });
    expect(claudeUpdatePlan({ ...base, env: { [name]: "0" } })).toEqual({ run: true });
  }
  expect(claudeUpdatePlan({ ...base, native: () => false })).toEqual({ run: false, reason: "not_native" });
});

test("settings env: read from ~/.claude/settings.json; missing or broken files are empty", () => {
  const home = temp();
  expect(settingsEnv(home)).toEqual({});
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), "{not json");
  expect(settingsEnv(home)).toEqual({});
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "x", env: { DISABLE_AUTOUPDATER: "1" } }));
  expect(settingsEnv(home)).toEqual({ DISABLE_AUTOUPDATER: "1" });
});

test("update: runs `<binary> update` with the child allowlist only (no credential, no privacy switch) and reads the version line", async () => {
  const lockDir = temp();
  const out = temp();
  const { launcher } = nativeHome(`echo "$@" > ${out}/args; env | cut -d= -f1 | sort > ${out}/env; echo "Current version: 2.1.346"; echo "Successfully updated from 2.1.346 to version 2.1.357"`);
  const saved = { t: process.env.CLAUDE_CODE_OAUTH_TOKEN, p: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC };
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "synthetic-not-a-token";
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  try {
    expect(await updateClaudeCode({ binary: launcher, lockDir })).toEqual({ state: "updated", from: "2.1.346", to: "2.1.357" });
  } finally {
    if (saved.t === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = saved.t;
    if (saved.p === undefined) delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC; else process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = saved.p;
  }
  expect(readFileSync(join(out, "args"), "utf8").trim()).toBe("update");
  const names = readFileSync(join(out, "env"), "utf8").split("\n").filter(Boolean);
  expect(names).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(names).not.toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
  expect(names).toContain("HOME");
  expect(existsSync(join(lockDir, "claude-update.lock"))).toBe(false);
});

test("update: up to date, failure and the lines the host prints", async () => {
  const lockDir = temp();
  const current = nativeHome(`echo "Claude Code is up to date (2.1.357)"`);
  const r = await updateClaudeCode({ binary: current.launcher, lockDir });
  expect(r).toEqual({ state: "current", version: "2.1.357" });
  expect(updateLine(r)).toBeUndefined();
  const failing = nativeHome(`echo "boom" >&2; exit 3`);
  const f = await updateClaudeCode({ binary: failing.launcher, lockDir });
  expect(f).toEqual({ state: "failed", exitCode: 3 });
  expect(updateLine(f)).toBe("Claude Code · update failed (exit 3) · run claude update to see why");
  expect(updateLine({ state: "updated", from: "2.1.346", to: "2.1.357" })).toBe("Claude Code · updated 2.1.346 → 2.1.357 · new turns use it");
  expect(existsSync(join(lockDir, "claude-update.lock"))).toBe(false);
});

test("lock: one update at a time across hosts; a stale lock from a dead host is reclaimed", async () => {
  const lockDir = temp();
  let calls = 0;
  const spawn = async () => { calls++; return { exitCode: 0, output: "Claude Code is up to date (2.1.357)" }; };
  const lock = join(lockDir, "claude-update.lock");
  writeFileSync(lock, "");
  expect(await updateClaudeCode({ binary: "/b", lockDir, spawn })).toEqual({ state: "busy" });
  expect(calls).toBe(0);
  expect(updateLine({ state: "busy" })).toBeUndefined();
  const old = (Date.now() - STALE_LOCK_MS - 60_000) / 1000;
  utimesSync(lock, old, old);
  expect(await updateClaudeCode({ binary: "/b", lockDir, spawn })).toEqual({ state: "current", version: "2.1.357" });
  expect(calls).toBe(1);
  expect(existsSync(lock)).toBe(false);
});

test("schedule: runs after the first delay and then on the interval, logs only changes, and stop() ends it", async () => {
  const { home, launcher } = nativeHome("true");
  const results = [{ state: "current" as const }, { state: "updated" as const, from: "2.1.346", to: "2.1.357" }];
  let calls = 0;
  const lines: string[] = [];
  const k = keepClaudeCodeCurrent({
    binary: launcher, benchmark: false, lockDir: temp(), env: {}, home, log: (l) => lines.push(l), benchmarkRunning: () => false,
    update: async () => results[Math.min(calls++, 1)]!, firstMs: 5, everyMs: 10,
  });
  expect(k.plan).toEqual({ run: true });
  for (let i = 0; i < 100 && calls < 2; i++) await Bun.sleep(10);
  k.stop();
  const seen = calls;
  expect(seen).toBeGreaterThanOrEqual(2);
  expect(lines[0]).toBe("Claude Code · updated 2.1.346 → 2.1.357 · new turns use it");
  await Bun.sleep(30);
  expect(calls).toBe(seen);
});

test("schedule: a benchmark host or an opted-out owner starts nothing", async () => {
  const { home, launcher } = nativeHome("true");
  let calls = 0;
  const update = async () => { calls++; return { state: "current" as const }; };
  const bench = keepClaudeCodeCurrent({ binary: launcher, benchmark: true, lockDir: temp(), env: {}, home, update, firstMs: 1 });
  const off = keepClaudeCodeCurrent({ binary: launcher, benchmark: false, lockDir: temp(), env: { DISABLE_AUTOUPDATER: "1" }, home, update, firstMs: 1 });
  await Bun.sleep(20);
  expect(bench.plan).toEqual({ run: false, reason: "benchmark" });
  expect(off.plan).toEqual({ run: false, reason: "opted_out" });
  expect(calls).toBe(0);
});

test("claudeCodeVersion follows the launcher's target, so a host sees an update without a restart", async () => {
  const { versions, launcher } = nativeHome(`echo "2.1.346 (Claude Code)"`);
  expect(await claudeCodeVersion(launcher)).toEqual([2, 1, 346]);
  writeFileSync(join(versions, "2.1.357"), `#!/bin/sh\necho "2.1.357 (Claude Code)"\n`);
  chmodSync(join(versions, "2.1.357"), 0o755);
  unlinkSync(launcher);
  symlinkSync(join(versions, "2.1.357"), launcher);
  expect(await claudeCodeVersion(launcher)).toEqual([2, 1, 357]);
});

test("schedule: an opt-out the owner adds to settings later stops further updates without a restart", async () => {
  const { home, launcher } = nativeHome("true");
  let calls = 0;
  const k = keepClaudeCodeCurrent({
    binary: launcher, benchmark: false, lockDir: temp(), env: {}, home, log: () => {}, benchmarkRunning: () => false,
    update: async () => { calls++; return { state: "current" as const }; }, firstMs: 1, everyMs: 5,
  });
  for (let i = 0; i < 100 && calls < 1; i++) await Bun.sleep(10);
  expect(calls).toBeGreaterThanOrEqual(1);
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }));
  await Bun.sleep(10);
  const seen = calls;
  await Bun.sleep(30);
  k.stop();
  expect(calls).toBe(seen);
});

test("schedule: no update while an LM benchmark host runs on this Mac; it resumes after the run", async () => {
  const { home, launcher } = nativeHome("true");
  let calls = 0;
  let counted = true;
  const k = keepClaudeCodeCurrent({
    binary: launcher, benchmark: false, lockDir: temp(), env: {}, home, log: () => {}, benchmarkRunning: () => counted,
    update: async () => { calls++; return { state: "current" as const }; }, firstMs: 1, everyMs: 5,
  });
  await Bun.sleep(40);
  expect(calls).toBe(0);
  counted = false;
  for (let i = 0; i < 100 && calls < 1; i++) await Bun.sleep(10);
  k.stop();
  expect(calls).toBeGreaterThanOrEqual(1);
});

test("benchmark host probe: answers without throwing", () => {
  expect(typeof benchmarkHostRunning()).toBe("boolean");
});
