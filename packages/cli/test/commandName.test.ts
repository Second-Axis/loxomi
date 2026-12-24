import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveCommandName } from "../src/commandName";
import { help } from "../src/dashboard";

// Task 306: a README install puts only `lm` on PATH, so help, usage and error
// text must name the command the user ran (or `lm`), never another alias.
const ROOT = resolve(import.meta.dir, "../../..");
const LAUNCHER = join(ROOT, "loxomi");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("resolveCommandName: the launcher's name, else a bin link the shell ran, else lm", () => {
  expect(resolveCommandName({})).toBe("lm");
  expect(resolveCommandName({ LOXOMI_COMMAND: "lm" })).toBe("lm");
  expect(resolveCommandName({ LOXOMI_COMMAND: "./loxomi" })).toBe("./loxomi");
  expect(resolveCommandName({ _: "/home/u/.bun/bin/secondaxis" })).toBe("secondaxis");
  expect(resolveCommandName({ _: "/home/u/.bun/bin/bun" })).toBe("lm");
  // Never print a name that would not paste back into a shell.
  expect(resolveCommandName({ LOXOMI_COMMAND: "/My Projects/loxomi" })).toBe("lm");
  expect(resolveCommandName({ LOXOMI_COMMAND: "lm; rm -rf ~" })).toBe("lm");
});

test("help names the command it is given, with every row on that name", () => {
  for (const cli of ["lm", "secondaxis", "./loxomi"]) {
    const lines = plain(help(cli)).split("\n").map((l) => l.trim());
    // All 17 command rows, and none left on `lm` when the user ran something else.
    expect(lines.filter((l) => l.startsWith(cli + " ")).length).toBe(17);
    if (cli !== "lm") expect(lines.filter((l) => l.startsWith("lm "))).toEqual([]);
    // The description column still has a gap after the longest command.
    expect(plain(help(cli))).toMatch(new RegExp(cli.replace(/[./]/g, "\\$&") + " agents reset --all +Back up"));
  }
});

test("the CLI drops LOXOMI_COMMAND after reading it, and lines for teammates never carry a local path", async () => {
  const proc = Bun.spawn([process.execPath, "-e",
    'const m = await import("./src/commandName.ts"); console.log([m.CLI, m.SHARED_CLI, process.env.LOXOMI_COMMAND ?? "unset"].join(" "))'], {
    cwd: join(ROOT, "packages/cli"), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LOXOMI_COMMAND: "./loxomi" },
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited, err).toBe(0);
  expect(out.trim()).toBe("./loxomi lm unset");
});

// The real launcher, reached the three ways a user reaches it: the README's `lm`
// link on PATH, the `secondaxis` alias, and `./loxomi` from the checkout.
test.skipIf(!existsSync("/bin/zsh"))("help and usage text name the invoked command (lm, secondaxis, ./loxomi)", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-name-"));
  const bin = join(home, "bin");
  try {
    Bun.spawnSync(["mkdir", bin]);
    symlinkSync(LAUNCHER, join(bin, "lm"));
    symlinkSync(LAUNCHER, join(bin, "secondaxis"));
    const run = async (argv: string[], cwd: string) => {
      const proc = Bun.spawn(argv, {
        cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { HOME: home, TMPDIR: home, PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":") },
      });
      const timer = setTimeout(() => proc.kill(), 20_000);
      try {
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        return { code, text: plain(out + err) };
      } finally { clearTimeout(timer); }
    };
    const cases: [string, string[], string][] = [
      ["lm", ["/bin/zsh", "-fc", "lm \"$@\"", "zsh"], home],
      ["secondaxis", ["/bin/zsh", "-fc", "secondaxis \"$@\"", "zsh"], home],
      ["./loxomi", ["./loxomi"], ROOT],
    ];
    for (const [name, prefix, cwd] of cases) {
      const helpText = await run([...prefix, "--help"], cwd);
      expect(helpText.code, helpText.text).toBe(0);
      expect(helpText.text).toContain(`${name} agents start`);
      expect(helpText.text).toContain(`${name} accounts list`);

      const usage = await run([...prefix, "no-such-command"], cwd);
      expect(usage.code).toBe(1);
      expect(usage.text).toContain("usage:");
      expect(usage.text).toContain(`${name} config [show]`);
      expect(usage.text).toContain(`${name} memory list|search <query>`);
      expect(usage.text).toContain(`(${name} agents help for details)`);

      const org = await run([...prefix, "org"], cwd);
      expect(org.code).toBe(1);
      expect(org.text).toContain(`usage: ${name} org <serve|add-user|users|push-profile|push-mounts|mount|policy push>`);

      // No usage line tells the user to type a command they did not run.
      for (const text of [helpText.text, usage.text, org.text]) {
        const others = ["lm", "loxomi", "./loxomi", "secondaxis", "sah"].filter((n) => n !== name);
        for (const line of text.split("\n")) {
          const first = line.replace(/^usage:/, "").trim().split(/\s+/)[0];
          expect(others.includes(first ?? ""), line).toBe(false);
        }
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);
