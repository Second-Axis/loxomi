// Task 455, rule 3: a shared account gives the model and nothing else. The real Claude Code and Codex run one turn each
// against fake providers (fixtures/fakeProviders.ts) on an account that has a connector attached at the provider, from a
// home full of the holder's settings. The controls show that each thing would load without LM's launch. Skipped where a CLI
// isn't installed. No real login is used and no request leaves this Mac.
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hasLocalSandbox } from "@secondaxis/core";

type Ran = { outcome: string; refused: string; servers: string[]; events: { account: string; holder?: string; lent?: boolean }[]; uses: { person: string; agent: string }[];
  asked: number; signedIn: boolean; requests: string[]; connector: string[]; prompt: string[]; sent: string[]; renewed: string; calls: number; ran: string[] };
const claude = Bun.which("claude") ?? undefined, installed = join(homedir(), ".loxomi/runtime/node_modules/.bin/codex");
const codex = existsSync(installed) ? installed : Bun.which("codex") ?? undefined;

async function turn(engine: "claude" | "codex", mode: string, env: Record<string, string> = {}): Promise<Ran> {
  const home = mkdtempSync(join(tmpdir(), "lm-shared-account-"));
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/sharedAccountHost.ts"), engine, (engine === "claude" ? claude : codex)!, mode],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 70_000, env: { PATH: process.env.PATH!, HOME: home, TMPDIR: home, USER: "nobody", ...env } });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    try { return JSON.parse(out.trim().split("\n").at(-1)!) as Ran; } catch { throw new Error(engine + " " + mode + " printed no result: " + (out + err).slice(-2000)); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const used = [{ person: "user:teammate", agent: "builder", at: expect.any(String) }];

describe.skipIf(!claude)("Claude Code", () => {
  let r: Record<"login" | "loose" | "holder" | "teammate" | "managed" | "own", Ran>;
  beforeAll(async () => {
    const [login, loose, holder, teammate, managed, own] = await Promise.all([turn("claude", "login"), turn("claude", "loose", { ORG: "1" }), turn("claude", "holder"),
      turn("claude", "teammate"), turn("claude", "teammate", { ORG: "1" }), turn("claude", "own", { ORG: "1" })]);
    r = { login, loose, holder, teammate, managed, own };
  }, 90_000);
  test("controls: the account's connector, the holder's files and email, and the organization's server and hook all load without these measures", () => {
    expect(r.login.connector.some((x) => x.startsWith("POST mcp-proxy.anthropic.com"))).toBe(true);
    expect(r.login.prompt).toEqual(expect.arrayContaining(["rules", "skill"]));
    expect(r.login.servers).toEqual(expect.arrayContaining(["holdermcp", "claude.ai Holder Notes"]));
    expect(r.loose.servers).toEqual(expect.arrayContaining(["orgnotes"]));
    expect(r.loose.prompt).toEqual(expect.arrayContaining(["orgHook", "rules", "skill"]));
    expect(r.holder).toMatchObject({ outcome: "ran", asked: 1, prompt: ["email"], uses: [] });
  });
  test("a teammate's turn on it runs on the holder's login with none of that, and is recorded", () => {
    expect(r.teammate).toMatchObject({ outcome: "ran", refused: "", asked: 1, signedIn: true, connector: [], prompt: [], sent: [], uses: used,
      events: [expect.objectContaining({ account: "max", holder: "user:holder", lent: true })] });
  });
  test("an account whose organization manages Claude Code can't be shared, and runs nothing for a teammate", () => {
    expect(r.managed).toMatchObject({ refused: "This account's organization manages Claude Code, so it can't be shared", asked: 0, events: [], uses: [] });
  });
  test.skipIf(!hasLocalSandbox)("a teammate's own Claude never runs their organization's hook on this Mac, nor its servers", () => {
    expect(r.own).toMatchObject({ outcome: "ran", asked: 1, connector: [], prompt: [] });
    expect(r.own.requests).toContain("GET api.anthropic.com/api/claude_code/settings");
  });
});

describe.skipIf(!codex)("Codex", () => {
  let r: Record<"holder" | "teammate" | "team" | "managed" | "own" | "loose", Ran>;
  beforeAll(async () => {
    const org = { PLAN: "enterprise", ORG: "1" };
    const [holder, teammate, team, managed, own, loose] = await Promise.all([turn("codex", "holder"), turn("codex", "teammate"), turn("codex", "teammate", { PLAN: "team" }),
      turn("codex", "teammate", { PLAN: "enterprise" }), turn("codex", "own", org), turn("codex", "own", { ...org, LOOSE: "1" })]);
    r = { holder, teammate, team, managed, own, loose };
  }, 90_000);
  test("control: the holder's own turn loads the account's apps and their instructions", () => {
    expect(r.holder.connector.some((x) => /^POST chatgpt\.com\/backend-api\/.*mcp/.test(x))).toBe(true);
    expect(r.holder).toMatchObject({ outcome: "ran", asked: 1, prompt: ["rules"], uses: [] });
  });
  test("a teammate's turn on it runs on the holder's login with none of that, is recorded, and renews the login for the holder", () => {
    for (const ran of [r.teammate, r.team]) {
      expect(ran).toMatchObject({ outcome: "ran", refused: "", asked: 1, signedIn: true, connector: [], prompt: [], sent: [], uses: used, renewed: "fake-refresh-renewed",
        events: [expect.objectContaining({ account: "codex-local", holder: "user:holder", lent: true })] });
      expect(ran.requests.filter((x) => /bundle|plugins/.test(x))).toEqual([]);
    }
  });
  test("an account on an organization's plan can't be shared, and runs nothing for a teammate", () => {
    expect(r.managed).toMatchObject({ refused: "An organization manages this ChatGPT plan, so the account can't be shared", asked: 0, events: [], uses: [], requests: [] });
  });
  test.skipIf(!hasLocalSandbox)("a teammate's own Codex uses LM's tools and starts none of their organization's programs on this Mac", () => {
    for (const ran of [r.own, r.loose]) {
      expect(ran).toMatchObject({ outcome: "ran", calls: 1, asked: 2 });
      expect(ran.requests).toContain("GET chatgpt.com/backend-api/wham/config/bundle");
    }
    // Hooks are off for their work. Without the guard the others start, Codex itself included.
    expect(r.loose.ran).toEqual(["codex itself", "mcp", "notify"]);
    expect(r.own.ran).toEqual([]);
  });
});
