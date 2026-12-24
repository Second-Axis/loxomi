import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../../src/lm";
import { INSTALLERS, Tools, type ToolsOptions } from "../../src/tools";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "lm-desktop-tools-")));
function program(file: string, body = "exit 0") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  chmodSync(file, 0o755);
  return file;
}
/** A Mac where only the given commands answer; nothing really runs. */
function mac(answers: Record<string, string> = {}, o: Partial<ToolsOptions> = {}) {
  const home = temp(), calls: string[] = [];
  const exec: Run = async (file, args) => { calls.push([file, ...args].join(" ")); const a = answers[file];
    return a === undefined ? { code: 2, stdout: "", stderr: "" } : { code: 0, stdout: a, stderr: "" }; };
  let changes = 0;
  const tools = new Tools({ home, path: () => join(home, "bin") + ":/usr/bin:/bin", logDir: join(home, "logs"), onChange: () => { changes++; }, exec, shell: "/shell", env: {}, pollMs: 10, ...o });
  const states = () => Object.fromEntries(tools.list().map(t => [t.id, t.state]));
  return { home, tools, states, calls, changes: () => changes };
}

test("a clean Mac: all three are missing, and Git's stand-in in /usr/bin is never run", async () => {
  const m = mac();
  expect(m.states()).toEqual({ claude: "checking", codex: "checking", git: "checking" });
  await m.tools.refresh();
  expect(m.states()).toEqual({ claude: "missing", codex: "missing", git: "missing" });
  expect(m.tools.hasEngine).toBe(false);
  expect(m.calls.some(c => /\bgit\b/.test(c))).toBe(false);
});

test("finds each tool where LM's hosts look for it", async () => {
  const m = mac();
  program(join(m.home, ".local/bin/claude"));
  program(join(m.home, ".loxomi/runtime/node_modules/.bin/codex"));
  program(join(m.home, "bin/git"));
  await m.tools.refresh();
  expect(m.states()).toEqual({ claude: "found", codex: "found", git: "found" });
  expect(m.calls).toEqual([]); // nothing had to be asked
  const dev = temp();
  program(join(dev, "usr/bin/git"));
  const apple = mac({ "/usr/bin/xcode-select": dev + "\n" });
  await apple.tools.refresh();
  expect(apple.states().git).toBe("found");
});

test("a CLI only a login shell can find (nvm) counts, and its folder joins the hosts' PATH", async () => {
  const nvm = join(temp(), "node/bin");
  program(join(nvm, "codex"));
  const m = mac({ "/shell": "hello from .zshrc\n__LM_PATH__/usr/bin:" + nvm + "\n" });
  await m.tools.refresh();
  expect(m.states()).toMatchObject({ claude: "missing", codex: "found" });
  expect(m.tools.extraDirs).toEqual([nvm]);
});

test("a click runs the installer, shows its progress, keeps its log and finds the tool", async () => {
  const stubs = temp(), m = mac({}, { stubs });
  writeFileSync(join(stubs, "claude.sh"), 'echo "Setting up Claude Code..."\nmkdir -p "$HOME/.local/bin"\nprintf "#!/bin/sh\\n" > "$HOME/.local/bin/claude"\nchmod +x "$HOME/.local/bin/claude"\n');
  await m.tools.refresh();
  const done = m.tools.install("claude");
  expect(m.states().claude).toBe("installing");
  expect(await m.tools.install("claude")).toBe(false); // a second click does nothing
  expect(await done).toBe(true);
  expect(m.states()).toMatchObject({ claude: "found", codex: "missing" });
  expect(readFileSync(m.tools.log("claude"), "utf8")).toContain("Setting up Claude Code...");
});

test("a failed install says what the installer said, and a try again clears it", async () => {
  const stubs = temp(), m = mac({}, { stubs });
  writeFileSync(join(stubs, "codex.sh"), 'echo "curl: (6) Could not resolve host" >&2\nexit 6\n');
  await m.tools.refresh();
  expect(await m.tools.install("codex")).toBe(false);
  expect(m.tools.list().find(t => t.id === "codex")).toMatchObject({ state: "failed", detail: "The installer stopped (exit 6). curl: (6) Could not resolve host", hasLog: true });
  writeFileSync(join(stubs, "codex.sh"), "exit 0\n");
  await m.tools.install("codex");
  expect(m.tools.list().find(t => t.id === "codex")!.detail).toBe("The installer finished, but LM can't find Codex.");
});

test("Git waits for Apple's own installer to finish; Cancel stops waiting and stops a running script", async () => {
  const stubs = temp(), m = mac({}, { stubs });
  writeFileSync(join(stubs, "git.sh"), "exit 0\n");
  await m.tools.refresh();
  const done = m.tools.install("git");
  await Bun.sleep(1_200);
  expect(m.tools.list().find(t => t.id === "git")!.detail).toContain("Finish the install in Apple's window");
  program(join(m.home, "bin/git"));
  expect(await done).toBe(true);
  const c = mac({}, { stubs });
  writeFileSync(join(stubs, "claude.sh"), 'echo started\nsleep 30\ntouch "$HOME/finished"\n');
  await c.tools.refresh();
  const cancelled = c.tools.install("claude");
  while (c.tools.list()[0]!.detail !== "started") await Bun.sleep(20);
  c.tools.cancel("claude");
  expect(await cancelled).toBe(false);
  expect(c.states().claude).toBe("missing");
  expect(existsSync(join(c.home, "finished"))).toBe(false);
});

test("the installers are the vendors' own, over https", () => {
  expect(INSTALLERS).toEqual({ claude: { url: "https://claude.ai/install.sh", shell: "/bin/bash" }, codex: { url: "https://chatgpt.com/codex/install.sh", shell: "/bin/sh" } });
});
