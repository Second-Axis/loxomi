// Task 256: every Claude Code agent LM starts runs the owner's Playwright MCP server headless and
// isolated. Claude Code passes its own environment to the stdio MCP servers it starts, so the two
// variables must be in the agent's environment. The fake CLI's /bin/sh wrapper records it with
// /usr/bin/env, because a Bun child here sees an empty process.env.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attempt } from "@secondaxis/core";
import { Accounts, hostSettings } from "../src/accounts";
import { service } from "../src/agentService";
import { Claude, playwrightEnv } from "../src/claude";
import { fakeClaude } from "./fakeClaudeCli";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);

const saved = process.env.LOXOMI_PLAYWRIGHT_HEADED;
afterEach(() => {
  if (saved === undefined) delete process.env.LOXOMI_PLAYWRIGHT_HEADED;
  else process.env.LOXOMI_PLAYWRIGHT_HEADED = saved;
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "loxomi-playwright-"));
  const claude = fakeClaude(root);
  const store = new Accounts(join(root, "lm-root"));
  store.token = async () => "fake-oauth";
  const attempt = (native: boolean): Attempt => ({
    account: { name: "agent", provider: "claude", tags: [] }, cwd: root, prompt: "go", instructions: "", tools: [],
    signal: AbortSignal.timeout(5000), call: async () => "", text() {}, usage() {}, quota() {},
    ...(native ? { nativeTools: { confirm: async () => true, trace() {} } } : {}),
  });
  // Each run's whole environment as the spawned process saw it.
  const envs = () => claude.agentEnvs().map((e) => Object.fromEntries(JSON.parse(e) as [string, string][]));
  return { root, claude, store, attempt, envs };
}

test("a spawned Claude agent gets PLAYWRIGHT_MCP_HEADLESS=1 and PLAYWRIGHT_MCP_ISOLATED=1, native or not", async () => {
  delete process.env.LOXOMI_PLAYWRIGHT_HEADED;
  const w = world();
  expect((await new Claude(w.store, w.claude.bin).run(w.attempt(true))).outcome).toBe("end");
  expect((await new Claude(w.store, w.claude.bin).run(w.attempt(false))).outcome).toBe("end");
  const envs = w.envs();
  expect(envs).toHaveLength(2);
  for (const env of envs) {
    expect(env.PLAYWRIGHT_MCP_HEADLESS).toBe("1");
    expect(env.PLAYWRIGHT_MCP_ISOLATED).toBe("1");
    expect(env.LOXOMI_PLAYWRIGHT_HEADED).toBeUndefined();
    // The rest of the agent environment is unchanged.
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe("3");
    expect(Object.values(env)).not.toContain("fake-oauth");
  }
});

test("LOXOMI_PLAYWRIGHT_HEADED=1 on the host drops headless only; the profile stays isolated", async () => {
  process.env.LOXOMI_PLAYWRIGHT_HEADED = "1";
  const w = world();
  expect((await new Claude(w.store, w.claude.bin).run(w.attempt(true))).outcome).toBe("end");
  const [env] = w.envs();
  expect(env!.PLAYWRIGHT_MCP_HEADLESS).toBeUndefined();
  expect(env!.PLAYWRIGHT_MCP_ISOLATED).toBe("1");
  // Any other value keeps the default.
  expect(playwrightEnv({ LOXOMI_PLAYWRIGHT_HEADED: "true" })).toEqual({ PLAYWRIGHT_MCP_HEADLESS: "1", PLAYWRIGHT_MCP_ISOLATED: "1" });
  expect(playwrightEnv({})).toEqual({ PLAYWRIGHT_MCP_HEADLESS: "1", PLAYWRIGHT_MCP_ISOLATED: "1" });
});

test("lm agents start and the login service pass the opt-out on to the host", () => {
  expect(hostSettings({})).toEqual({});
  expect(hostSettings({ LOXOMI_PLAYWRIGHT_HEADED: "0" })).toEqual({});
  expect(hostSettings({ LOXOMI_PLAYWRIGHT_HEADED: "1" })).toEqual({ LOXOMI_PLAYWRIGHT_HEADED: "1" });
  const cwd = mkdtempSync(join(tmpdir(), "loxomi-playwright-svc-"));
  delete process.env.LOXOMI_PLAYWRIGHT_HEADED;
  const plain = service(cwd, [], "/Users/someone").text;
  expect(plain).not.toContain("LOXOMI_PLAYWRIGHT_HEADED");
  expect(plain).toContain("<key>HOME</key><string>/Users/someone</string>\n</dict></dict></plist>");
  process.env.LOXOMI_PLAYWRIGHT_HEADED = "1";
  expect(service(cwd, [], "/Users/someone").text).toContain(
    "<key>HOME</key><string>/Users/someone</string>\n<key>LOXOMI_PLAYWRIGHT_HEADED</key><string>1</string>\n</dict></dict></plist>");
});
