// `lm --version` prints the version, and a mistyped option never opens a chat (task 1307). Runs the real launcher in an
// empty home, with a message waiting on stdin: a chat that opens by mistake would take it as a prompt.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { unknownChatOption } from "../src/chatOptions";
import { ownerOnly } from "../src/ownerCommands";

const ROOT = resolve(import.meta.dir, "../../.."), MAIN = join(ROOT, "packages/cli/src/main.ts");
const VERSION = JSON.parse(readFileSync(join(ROOT, "apps/desktop/package.json"), "utf8")).version as string;
const zsh = existsSync("/bin/zsh");
let dir = "", count = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "lm-version-"));
  mkdirSync(join(dir, "bin"));
  symlinkSync(join(ROOT, "loxomi"), join(dir, "bin", "lm"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv: string[], extra: Record<string, string> = {}) {
  const home = join(dir, "home-" + count++);
  mkdirSync(home);
  const proc = Bun.spawn(argv, {
    cwd: home, stdin: new Blob(["say hello\n"]), stdout: "pipe", stderr: "pipe",
    env: { HOME: home, TMPDIR: home, USER: "dev", PATH: [join(dir, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), ...extra },
  });
  const timer = setTimeout(() => proc.kill(), 15_000);
  try {
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err, files: readdirSync(home, { recursive: true }) as string[] };
  } finally { clearTimeout(timer); }
}
/** Bun keeps its own cache of large source files. Everything else in the home folder is LM's. */
const own = (files: string[]) => files.filter(f => !/^Library(\/Caches(\/bun(\/@t@(\/.*)?)?)?)?$|^\.cache(\/bun.*)?$/.test(f));

test.skipIf(!zsh)("lm --version and lm -v print the version, end with 0 and write no file", async () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  for (const flag of ["--version", "-v"])
    expect({ flag, ...await run(["lm", flag]) }).toEqual({ flag, code: 0, out: VERSION + "\n", err: "", files: [] });
}, 60_000);

test("the version also comes without the launcher, and after another option", async () => {
  for (const args of [["--version"], ["-v"], ["-c", "--version"]]) {
    const r = await run([process.execPath, "--no-env-file", MAIN, ...args]);
    expect({ args, code: r.code, out: r.out, err: r.err, files: own(r.files) }).toEqual({ args, code: 0, out: VERSION + "\n", err: "", files: [] });
  }
}, 60_000);

test.skipIf(!zsh)("an unknown option prints one line with the way to the help, and opens no chat", async () => {
  for (const [args, option] of [[["--verison"], "--verison"], [["-c", "--foo"], "--foo"], [["--mode=claude"], "--mode=claude"], [["-p", "say hello"], "-p"]] as const) {
    const r = await run(["lm", ...args]);
    expect({ args, code: r.code, out: r.out, err: r.err, files: own(r.files) })
      .toEqual({ args, code: 1, out: "", err: `error: Unknown option ${option}. Run lm --help to see the commands.\n`, files: [] });
  }
}, 60_000);

test("every option that a chat takes still opens one", () => {
  for (const args of [[], ["-c"], ["-c", "01MANTFCA4"], ["--continue"], ["--session", "01MANTFCA4"], ["--workspace", "/p", "--user", "sam"], ["--effort", "high"],
    ["--mode", "legacy", "-c"], ["--prefer", "codex", "--tags", "work,home", "--account", "one"], ["--claude-model", "opus", "--codex-model", "gpt"]])
    expect([args, unknownChatOption(args)]).toEqual([args, undefined]);
  expect(unknownChatOption(["--user", "--foo"])).toBe("--foo");
  expect(unknownChatOption(["--mode", "claude", "-x"])).toBe("-x");
  expect(unknownChatOption(["-"])).toBe("-");
});

test("the list of chat options is what the chat's code reads", () => {
  const source = (file: string) => readFileSync(join(ROOT, "packages/cli/src", file), "utf8");
  const main = source("main.ts"), engines = source("engines.ts");
  const chat = main.slice(main.indexOf("async function cmdChat("), main.indexOf("\nasync function ", main.indexOf("async function cmdChat(") + 1));
  const selection = engines.slice(engines.indexOf("export function selection("), engines.indexOf("export async function legacyConfig("));
  const read = [...chat.matchAll(/(?:argValue|ArgValue|argv\.includes)\("(-[\w-]+)"\)/g), ...selection.matchAll(/flag\("(-[\w-]+)"\)/g)].map(m => m[1]!);
  expect(new Set(read).size).toBeGreaterThan(10);
  for (const option of read) expect([option, unknownChatOption([option])]).toEqual([option, undefined]);
});

test("an agent may ask for the version, but opens no chat with it", () => {
  for (const args of [["--version"], ["-v"]]) expect(ownerOnly(args)).toBeUndefined();
  expect(ownerOnly(["-c"])).toContain("An agent can't start a chat");
});
