// Task 317: runs teammates-run.ts, the end-to-end check of Factory teammates in agent chats, in its own process with an
// empty HOME, so nothing it does can reach this computer's LM, accounts or secret store.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasLocalSandbox } from "@secondaxis/core";

test("teammates join, chat on their own or a shared account, never reach the owner's integrations, survive restarts and leave at once", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-teammates-"));
  try {
    const { LOXOMI_NATIVE: _, ...env } = process.env;
    // No source cache: Bun would write this large script, with its fake tokens, into HOME, where the run looks for leaks.
    const run = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "teammates-run.ts")],
      { env: { ...env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } as Record<string, string>, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(out.split("\n").filter((l) => l.startsWith("FAIL")).join("\n") + (code ? "\n" + out.slice(-3000) + err.slice(-3000) : "")).toBe("");
    // Six steps need the macOS sandbox.
    expect(out.match(/^PASS /gm)?.length).toBe(hasLocalSandbox ? 38 : 32);
    expect(out).toContain("ALL PASS");
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 300_000); // 6 seconds alone, and up to 217 on a very busy Mac (task 1472).
