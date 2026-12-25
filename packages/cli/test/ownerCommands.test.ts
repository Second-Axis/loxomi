// Which lm commands an LM agent may run (task 504). The refusal itself, in LM's sandbox and in the native shells, is
// proven by owner-key-run.ts.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isCommand, ownerOnly, refuseAgent } from "../src/ownerCommands";
import { AGENT_MARK, parents, underAgent } from "../src/underAgent";

const words = (line: string) => line.split(" ").filter(Boolean).slice(1);

test("an agent may read, and may start, stop or update a host or the page", () => {
  for (const line of ["lm help", "lm --help", "lm send --help", "lm accounts list", "lm agents", "lm agents --json", "lm agents list --json", "lm agents status --summary",
    "lm agents start --port 20001", "lm agents stop", "lm agents install", "lm agents uninstall", "lm agents prompt backend-lead", "lm agents prompt backend-lead show --json",
    "lm agents prompt backend-lead --json", "lm factory inspect", "lm factory upgrade --dry-run", "lm factory upgrade", "lm web", "lm web status --json", "lm web start", "lm web stop", "lm web restart",
    "lm web open", "lm remote local", "lm remote local status --json", "lm machines list", "lm machines up /p", "lm machines down /p", "lm machines daemon", "lm machines connect box", "lm serve --agents",
    "lm monitor --json", "lm memory search x", "lm org users", "lm config show", "lm no-such-command"])
    expect([line, ownerOnly(words(line))]).toEqual([line, undefined]);
});

test("every command that acts as the owner is refused in one sentence that names the owner's way", () => {
  for (const line of ["lm", "lm -c", "lm --mode claude", "lm chat", "lm run -p hi", "lm send orchestrator approved", "lm attach orchestrator", "lm attach http://127.0.0.1:1/join/x",
    "lm accounts", "lm accounts model claude opus", "lm accounts add codex", "lm accounts setup", "lm accounts enroll a", "lm accounts tag a b", "lm accounts prefer claude",
    "lm agents create x", "lm agents configure x --access coding", "lm agents pause x", "lm agents resume x", "lm agents reset --all --yes",
    "lm agents prompt x set --text y", "lm agents prompt x append -", "lm agents prompt x -", "lm agents prompt x reset",
    "lm factory init", "lm web sign-out", "lm remote local start --url https://x", "lm remote local stop",
    "lm machines add box", "lm machines edit box", "lm machines remove box", "lm machines token /p", "lm machines trust box", "lm machines replace-host-key box", "lm machines key-create", "lm machines key-install box",
    "lm org add-user x", "lm org policy push", "lm config", "lm mcp 0123456789abcdef01234567"]) {
    const refusal = ownerOnly(words(line));
    expect([line, typeof refusal]).toEqual([line, "string"]);
    expect(refusal).toMatch(/^An agent can't [^\n]*: the owner [^\n]*\.$/);
    expect(refusal!.match(/\.(?:\s|$)/g)).toHaveLength(1);
  }
});

test("an agent may read every command's help, and each of these lines only prints", async () => {
  const lines = ["lm attach --help", "lm attach -h", "lm -c --help", "lm -c -h", "lm remote local help", "lm remote local --help", "lm factory init --help", "lm factory init -h",
    ...["", "send ", "run ", "accounts ", "agents ", "factory ", "web ", "remote ", "machines ", "bring ", "org ", "mcp "].flatMap(cmd => ["help", "--help", "-h"].map(help => "lm " + cmd + help))];
  for (const line of lines) expect([line, ownerOnly(words(line))]).toEqual([line, undefined]);
  // The real command, in an empty home folder of its own, with a message waiting on stdin.
  const dir = mkdtempSync(join(tmpdir(), "lm-help-")), left = [...lines.entries()];
  const one = async () => {
    for (let next = left.pop(); next; next = left.pop()) {
      const [n, line] = next, home = join(dir, String(n));
      mkdirSync(home);
      const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), ...words(line)],
        { cwd: home, stdin: new Blob(["say hello\n"]), stdout: "pipe", stderr: "pipe", env: { HOME: home, TMPDIR: home, USER: "dev", PATH: "/usr/bin:/bin" } });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect([line, /usage|\blm (agents|accounts|bring|factory|machines|web|remote) /i.test(out + err), existsSync(join(home, ".loxomi"))]).toEqual([line, true, false]);
    }
  };
  try { await Promise.all([one(), one(), one(), one()]); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("every command that lm has is in one of the two groups", () => {
  const main = readFileSync(join(import.meta.dir, "../src/main.ts"), "utf8");
  const commands = [...main.matchAll(/^else if \(cmd === "([a-z]+)"\)/gm)].map(m => m[1]!);
  expect(commands.length).toBeGreaterThan(14);
  expect(commands.filter(cmd => !isCommand(cmd))).toEqual([]);
});

test("only an agent is refused, and only on the owner's own LM", () => {
  const owners = join(homedir(), ".loxomi"), own = mkdtempSync(join(tmpdir(), "lm-own-"));
  try {
    const send = ["send", "orchestrator", "approved"];
    expect(refuseAgent(send, owners, () => true)).toContain("An agent can't write in a chat as the owner");
    expect(refuseAgent(send, owners, () => false)).toBeUndefined();
    expect(refuseAgent(send, own, () => true)).toBeUndefined();
    expect(refuseAgent(send, "/private/var/folders/x/T/loxomi-shell-RFeoEF/.loxomi", () => true)).toContain("An agent can't");
    // A job in a home folder of its own runs its own LM. $HOME alone doesn't make a folder the owner's.
    const at = (home: string) => Bun.spawnSync([process.execPath, "-e", `import { ownersFolder } from ${JSON.stringify(join(import.meta.dir, "../src/ownerCommands.ts"))};
      console.log(ownersFolder(${JSON.stringify(join(own, ".loxomi"))}), ownersFolder(${JSON.stringify(owners)}))`], { env: { PATH: process.env.PATH!, HOME: home } }).stdout.toString().trim();
    expect([at(own), at(homedir())]).toEqual(["false true", "false true"]);
    expect(refuseAgent(["agents", "list"], owners, () => true)).toBeUndefined();
  } finally { rmSync(own, { recursive: true, force: true }); }
});

test("an agent is known by the mark, or by an LM host or chat above it", () => {
  expect(underAgent({ [AGENT_MARK]: "1" }, () => [])).toBe(true);
  expect(underAgent({}, () => ["/bin/zsh", "claude", "/Users/me/.bun/bin/bun --no-env-file /Users/me/lm/packages/cli/src/main.ts serve --agents"])).toBe(true);
  expect(underAgent({}, () => ["-zsh", "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"])).toBe(false);
  // Without a process list nobody is ruled out.
  expect(underAgent({}, () => { throw new Error("no list"); })).toBe(true);
  expect(parents().some(command => command.includes("bun"))).toBe(true);
});
