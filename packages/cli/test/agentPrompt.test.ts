import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activePrompt, effectivePlaybook, nextPrompt, promptText, storedPrompt, type OwnerPrompt } from "../src/agentPrompt";
import { describePrompt, promptRequest } from "../src/agentCommand";

const now = "2026-12-13T00:00:00.000Z";
const base = "# Orchestrator playbook\nCoordinate the work.";

test("set replaces, append adds, reset restores the original, and revisions never repeat", () => {
  const set = nextPrompt(null, "set", "Delegate implementation to workers.", undefined, now);
  expect(set).toMatchObject({ mode: "replace", revision: 1 });
  // A deliberate second set needs no extra confirmation.
  const again = nextPrompt(set, "set", "Delegate by default.", undefined, now);
  expect(again).toMatchObject({ mode: "replace", text: "Delegate by default.", revision: 2 });
  const more = nextPrompt(again, "append", "Report one owner ask at a time.", undefined, now);
  expect(more).toMatchObject({ mode: "replace", text: "Delegate by default.\n\nReport one owner ask at a time.", revision: 3 });
  const reset = nextPrompt(more, "reset", undefined, undefined, now);
  expect(reset).toMatchObject({ mode: "default", revision: 4 });
  expect(activePrompt(reset)).toBeNull();
  expect(effectivePlaybook(base, reset, "orchestrator")).toBe(base);
  // After reset, append starts a fresh addition and the count keeps rising.
  const added = nextPrompt(reset, "append", "Keep reports short.", undefined, now);
  expect(added).toMatchObject({ mode: "append", text: "Keep reports short.", revision: 5 });
});

test("an optional revision guard refuses stale edits, including across reset and re-create", () => {
  const first = nextPrompt(null, "set", "one", 0, now);
  expect(() => nextPrompt(first, "set", "two", 0, now)).toThrow("revision 1, not 0");
  const reset = nextPrompt(first, "reset", undefined, 1, now);
  const recreated = nextPrompt(reset, "set", "three", 2, now);
  expect(recreated.revision).toBe(3);
  // A stale guard from before the reset cannot clobber the new text.
  expect(() => nextPrompt(recreated, "set", "stale", 1, now)).toThrow("revision 3, not 1");
});

test("ordinary instructions are accepted; only specific credential formats are refused", () => {
  for (const text of ["Monitor token consumption.", "Follow the password policy.", "Use the API key from the owner's vault, never inline.", "Rotate secrets monthly."])
    expect(promptText(text)).toBe(text);
  expect(promptText("﻿  line one\r\nline two  ")).toBe("line one\nline two");
  for (const secret of ["sk-ant-" + "a".repeat(30), "ghp_" + "b".repeat(36), "AKIA" + "C".repeat(16), "-----BEGIN OPENSSH PRIVATE KEY-----"])
    expect(() => promptText("Use " + secret)).toThrow("looks like an API key");
  expect(() => promptText("   ")).toThrow("empty");
  expect(() => promptText("a".repeat(32001))).toThrow("longer than");
  expect(() => promptText("bell\u0007")).toThrow("control characters");
  expect(() => nextPrompt({ mode: "append", text: "a".repeat(31990), revision: 1, updatedAt: now }, "append", "b".repeat(20), undefined, now))
    .toThrow("combined prompt");
});

test("replace substitutes only the playbook section; append keeps the original first", () => {
  const replace: OwnerPrompt = { mode: "replace", text: "Delegate.", revision: 1, updatedAt: now };
  const append: OwnerPrompt = { mode: "append", text: "Delegate.", revision: 1, updatedAt: now };
  expect(effectivePlaybook(base, replace, "orchestrator")).toBe("Owner instructions for orchestrator in this workspace:\nDelegate.");
  expect(effectivePlaybook(base, append, "orchestrator")).toBe(base + "\n\nOwner instructions for orchestrator in this workspace:\nDelegate.");
  expect(effectivePlaybook("", append, "qa_bot")).toBe("Owner instructions for qa_bot in this workspace:\nDelegate.");
  expect(effectivePlaybook(base, null, "orchestrator")).toBe(base);
});

test("malformed stored records are ignored rather than half-applied", () => {
  expect(storedPrompt(null)).toBeNull();
  expect(storedPrompt("not json")).toBeNull();
  expect(storedPrompt(JSON.stringify({ mode: "root", text: "x", revision: 1, updatedAt: now }))).toBeNull();
  expect(storedPrompt(JSON.stringify({ mode: "replace", text: " ", revision: 1, updatedAt: now }))).toBeNull();
  expect(storedPrompt(JSON.stringify({ mode: "replace", text: "x", revision: 0, updatedAt: now }))).toBeNull();
  expect(storedPrompt(JSON.stringify({ mode: "default", text: "", revision: 4, updatedAt: now }))).toMatchObject({ mode: "default", revision: 4 });
});

test("the CLI reads multiline text from a file, an argument or standard input", () => {
  // A multiline file already in the package; the test writes nothing.
  const file = join(import.meta.dir, "../skills/manage-agents/SKILL.md");
  const stdin = () => "From\nstdin";
  expect(promptRequest("orchestrator", [], stdin, false)).toEqual({ action: "prompt_show", profile: { name: "orchestrator" }, json: false });
  expect(promptRequest("orchestrator", ["--json"], stdin, false).json).toBeTrue();
  expect(promptRequest("orchestrator", ["set", "--file", file], stdin, false).profile).toEqual({ name: "orchestrator", text: readFileSync(file, "utf8") });
  expect(promptRequest("build.bot", ["append", "--text", "Two\nlines", "--if-revision", "3"], stdin, false).profile)
    .toEqual({ name: "build.bot", text: "Two\nlines", ifRevision: 3 });
  expect(promptRequest("qa_bot", ["set", "-"], stdin, false).profile.text).toBe("From\nstdin");
  expect(promptRequest("qa_bot", ["append"], stdin, true).profile.text).toBe("From\nstdin");
  expect(promptRequest("qa_bot", ["reset", "--if-revision", "2"], stdin, false)).toMatchObject({ action: "prompt_reset", profile: { ifRevision: 2 } });
  expect(() => promptRequest("qa_bot", ["set"], stdin, false)).toThrow("--file FILE, --text TEXT or -");
  for (const bad of [["delete"], ["set", "--text"], ["reset", "--text", "x"], ["show", "--if-revision", "x"], ["set", "--text", "a", "--file", file]])
    expect(() => promptRequest("qa_bot", bad, stdin, false)).toThrow();
  expect(() => promptRequest(undefined, [], stdin, false)).toThrow();
});

test("show output names the source, revision and effective instructions, or the problem", () => {
  const shown = describePrompt({ name: "orchestrator", mode: "append", revision: 2, updatedAt: now, text: "Delegate.", base: "/p/SKILL.md", effective: "ALL RULES" });
  expect(shown).toContain("owner text is added to the playbook · revision 2");
  expect(shown).toContain("Owner text:\nDelegate.");
  expect(shown).toContain("Effective instructions (applied on the next turn):\nALL RULES");
  expect(describePrompt({ name: "x", mode: "default", revision: 0, base: null, effective: "", problem: "Agent skill missing for x" }))
    .toContain("Problem: Agent skill missing for x");
});
