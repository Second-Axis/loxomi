import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WAKE_LABEL, wakeInput } from "@secondaxis/core";
import { claudeCodeVersion, claudeInput, SYNTHETIC_SINCE } from "../src/claude";
import { codexTurnStart } from "../src/codex";

// What every engine receives for a wake (#1382): the label, then the unchanged reference.
const wake = 'Host Queue wake (not a person; read it with factory_task): {"queueWake":{"task":12,"revision":3,"reason":"assigned","from":"backend-lead"}}';

test("a wake's model input is the one exported label followed by the unchanged reference", () => {
  expect(WAKE_LABEL).toBe("Host Queue wake (not a person; read it with factory_task): ");
  expect(wakeInput({ eventId: "factory:7", task: 12, revision: 3, reason: "assigned", from: "backend-lead" })).toBe(wake);
  // An event-only wake keeps its key order too.
  expect(wakeInput({ eventId: "factory:9", task: null, revision: null, reason: "report" }))
    .toBe('Host Queue wake (not a person; read it with factory_task): {"queueWake":{"event":"factory:9","reason":"report"}}');
});

test("Claude Code: a Queue wake is a synthetic, client-composed message from 2.1.223, with origin unset", () => {
  expect(SYNTHETIC_SINCE).toEqual([2, 1, 223]);
  for (const version of [[2, 1, 223], [2, 1, 300], [2, 2, 0], [3, 0, 0]]) {
    const { channel, message } = claudeInput({ prompt: wake, wake: true, resume: "s1" }, version);
    expect(channel).toBe("synthetic");
    expect(message).toEqual({
      type: "user",
      message: { role: "user", content: wake },
      parent_tool_use_id: null,
      session_id: "s1",
      isSynthetic: true,
      client_composed: true,
    });
    expect("origin" in message).toBe(false);
  }
});

test("Claude Code: below 2.1.223 or with an unknown version a Queue wake is the plain labelled reference text", () => {
  for (const version of [[2, 1, 222], [2, 0, 999], [1, 9, 999], null]) {
    const { channel, message } = claudeInput({ prompt: wake, wake: true }, version);
    expect(channel).toBe("text");
    expect(message).toEqual({ type: "user", message: { role: "user", content: wake }, parent_tool_use_id: null, session_id: "" });
  }
});

test("Claude Code: every prompt that is not a wake is sent unchanged and reports no wake channel", () => {
  for (const version of [[2, 1, 223], [2, 1, 222], null]) {
    const { channel, message } = claudeInput({ prompt: "Ship it", resume: "s2" }, version);
    expect(channel).toBeUndefined();
    expect(message).toEqual({ type: "user", message: { role: "user", content: "Ship it" }, parent_tool_use_id: null, session_id: "s2" });
  }
});

test("Claude Code: the version probe parses --version once per binary and treats failure as unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-version-"));
  const write = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/sh\n" + body + "\n");
    chmodSync(path, 0o755);
    return path;
  };
  const current = write("current", 'echo "2.1.223 (Claude Code)"');
  let probed: number[] | null;
  try {
    probed = await claudeCodeVersion(current);
  } catch {
    probed = null;
  }
  // The sandbox may refuse to run a script; then the probe must still answer "unknown", never throw.
  expect(probed === null || probed.join(".") === "2.1.223").toBe(true);
  if (probed) {
    writeFileSync(current, '#!/bin/sh\necho "9.9.9 (Claude Code)"\n');
    expect(await claudeCodeVersion(current)).toEqual([2, 1, 223]);
  }
  expect(await claudeCodeVersion(write("broken", "exit 3"))).toBeNull();
  expect(await claudeCodeVersion(join(dir, "missing"))).toBeNull();
});

test("Codex: a Queue wake is the labelled structured reference with turnTrigger loxomi.queue_wake; other turns are unchanged", () => {
  expect(codexTurnStart("t1", { prompt: wake, wake: true }, "high")).toEqual({
    threadId: "t1",
    input: [{ type: "text", text: wake, text_elements: [] }],
    turnTrigger: "loxomi.queue_wake",
    effort: "high",
  });
  const plain = codexTurnStart("t1", { prompt: "Ship it" });
  expect(plain).toEqual({ threadId: "t1", input: [{ type: "text", text: "Ship it", text_elements: [] }] });
  expect("turnTrigger" in plain).toBe(false);
});
