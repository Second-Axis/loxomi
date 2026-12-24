import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasLocalSandbox, type Attempt } from "@secondaxis/core";
import type { Accounts } from "../src/accounts";
import { Codex } from "../src/codex";
import { memberCodex } from "../src/memberCodex";
import { codexClient } from "../src/teamCredentials";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "loxomi-member-codex-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Laid out as npm installs Codex: a Node script, the program for this Mac in a package of its own, and its helper.
const packages = join(dir, "node_modules", "@openai"), launcher = join(packages, "codex", "bin", "codex.js"), command = join(dir, "codex");
const native = join(packages, "codex-darwin-arm64", "vendor", "aarch64-apple-darwin", "bin"), codex = join(native, "codex"), helper = join(native, "codex-code-mode-host");
beforeAll(() => {
  for (const d of [join(packages, "codex", "bin"), native]) mkdirSync(d, { recursive: true });
  writeFileSync(launcher, "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(packages, "codex-darwin-arm64", "package.json"), '{"name":"@openai/codex-darwin-arm64"}');
  symlinkSync(launcher, command);
  // Bun stands in for both programs, so the test can say what each one starts.
  for (const file of [codex, helper]) { copyFileSync(process.execPath, file, constants.COPYFILE_FICLONE); chmodSync(file, 0o755); }
});

/** What a program can start, and what those programs can start in turn. */
const starts = (argv: string[], from: string[]) => {
  const script = `const run = (argv) => { try { return Bun.spawnSync(argv).stdout.toString().trim(); } catch { return "refused"; } };
    console.log(JSON.stringify({ touch: run(["/usr/bin/touch", ${JSON.stringify(join(dir, "touched"))}]), shell: run(["/bin/sh", "-c", "echo ran"]),
      sandbox: run(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/bin/echo", "ran"]),
      codex: run([${JSON.stringify(codex)}, "-e", "console.log('ran')"]), helper: run([${JSON.stringify(helper)}, "-e", "console.log('ran')"]) }));`;
  const inner = from.reduceRight((code, program) => `console.log(Bun.spawnSync([${JSON.stringify(program)}, "-e", ${JSON.stringify(code)}]).stdout.toString().trim())`, script);
  const out = Bun.spawnSync([...argv, "-e", inner], { cwd: dir, env: { HOME: dir, PATH: process.env.PATH! } });
  return JSON.parse(out.stdout.toString());
};

test.skipIf(!hasLocalSandbox)("Codex on a teammate's login starts its helper and nothing else, not even itself (task 455)", () => {
  // Without the guard, each of them starts.
  expect(starts([codex], [])).toEqual({ touch: "", shell: "ran", sandbox: "ran", codex: "ran", helper: "ran" });
  expect(existsSync(join(dir, "touched"))).toBe(true);
  rmSync(join(dir, "touched"));
  const only = { touch: "refused", shell: "refused", sandbox: "refused", codex: "refused", helper: "ran" };
  expect(starts(memberCodex(command), [])).toEqual(only);
  // npm's script and the program itself start the same way.
  for (const binary of [launcher, codex]) expect(memberCodex(binary)).toEqual(memberCodex(command));
  // The helper gets no more than Codex does.
  expect(starts(memberCodex(command), [helper])).toEqual(only);
  expect(existsSync(join(dir, "touched"))).toBe(false);
}, 30_000);

test.skipIf(!hasLocalSandbox)("a Codex install without its program is refused in plain words (task 455)", () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "loxomi-no-codex-"));
  try {
    writeFileSync(join(elsewhere, "codex.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    expect(() => memberCodex(join(elsewhere, "codex.js"))).toThrow("LM can't find the Codex program on this Mac.");
  } finally { rmSync(elsewhere, { recursive: true, force: true }); }
});

test("a turn on a teammate's Codex login starts guarded, and the owner's as before (task 455)", async () => {
  const bin = join(dir, "fake-codex"), store = { codexBinary: bin, has: () => true, root: dir } as unknown as Accounts;
  writeFileSync(bin, `#!${process.execPath}
const send = (x) => console.log(JSON.stringify(x));
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: {} });
  else if (m.method === "account/read") send({ id: m.id, result: { account: { type: "chatgpt" } } });
  else if (m.method === "account/rateLimits/read") send({ id: m.id, result: { rateLimits: {} } });
  else if (m.method === "model/list") send({ id: m.id, result: { data: [{ model: "m1", isDefault: true }] } });
  else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "t" } } });
  else if (m.method === "turn/start") { send({ id: m.id, result: { turn: { id: "u" } } }); send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } }); }
  else if (m.id !== undefined) send({ id: m.id, result: { data: [] } });
}`, { mode: 0o755 });
  const guarded: string[] = [], home = join(dir, "home"); mkdirSync(home);
  const team = { subscriptionHome: () => home } as never;
  const adapter = new Codex(store, bin, undefined, [], team, (b) => (guarded.push(b), [b]));
  const turn = (name: string, local?: boolean) => ({ account: { provider: "codex", name, tags: [], ...(local ? { local } : {}) }, cwd: dir, prompt: "hi", instructions: "", tools: [],
    signal: AbortSignal.timeout(10_000), call: async () => "", text() {}, usage() {}, quota() {} }) as unknown as Attempt;
  expect((await adapter.run(turn("codex-local", true))).outcome).toBe("end");
  expect(guarded).toEqual([]);
  expect((await adapter.run(turn("sub-0000000000000001"))).outcome).toBe("end");
  expect(guarded).toEqual([bin]);
});

test.skipIf(!hasLocalSandbox)("a teammate's Codex sign-in and usage check are guarded unless the caller says otherwise (task 455)", async () => {
  // A script can't be the program that the guard lets through, so it never starts here.
  const bin = join(dir, "script-codex"), home = join(dir, "login");
  mkdirSync(home); writeFileSync(bin, `#!/bin/sh\n/usr/bin/touch "$CODEX_HOME/ran-$1"\necho https://auth.openai.com/codex/device WXYZ-12345\n`, { mode: 0o755 });
  const ran = () => ["login", "app-server"].filter((k) => existsSync(join(home, "ran-" + k)));
  await expect(codexClient(bin).start(home, new AbortController().signal)).rejects.toThrow("Device login did not start");
  await codexClient(bin).probe(home).catch(() => {});
  expect(ran()).toEqual([]);
  const plain = codexClient(bin, (b) => [b]);
  await (await plain.start(home, new AbortController().signal)).done;
  await plain.probe(home).catch(() => {});
  expect(ran()).toEqual(["login", "app-server"]);
});
