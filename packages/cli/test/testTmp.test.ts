// scripts/test-tmp.ts: each test run has one temp folder and leaves nothing behind (task 1174).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../../.."), preload = join(repo, "scripts/test-tmp.ts");
const base = mkdtempSync(join(tmpdir(), "lm-test-tmp-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A project with its own empty temp folder, and one file that Bun runs in it. */
function project(name: string, bunfig: string, file: string, code: string) {
  const dir = join(base, name), temp = join(dir, "temp");
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  mkdirSync(temp);
  writeFileSync(join(dir, "bunfig.toml"), bunfig);
  writeFileSync(join(dir, file), code);
  const start = (...args: string[]) => Bun.spawn([process.execPath, ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: temp } });
  return { temp, start, async empty() {
    for (let i = 0; i < 200 && readdirSync(temp).length; i++) await Bun.sleep(25);
    return readdirSync(temp);
  } };
}
const TEST = `[test]\npreload = [${JSON.stringify(preload)}]\n`, PAGE = `preload = [${JSON.stringify(preload)}]\n`;
/** Makes a folder itself and through each way to start a program, then says how many folders lie in its own temp folder. */
const MAKE = `
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const make = ["-c", 'mktemp -d "$TMPDIR/child-XXXXXX"'];
mkdtempSync(join(tmpdir(), "own-"));
Bun.spawnSync(["/bin/sh", ...make]);
await Bun.spawn({ cmd: ["/bin/sh", ...make], stdout: "ignore" }).exited;
spawnSync("/bin/sh", make);
execFileSync("/bin/sh", make);
Bun.gc(true);
console.log("made " + readdirSync(tmpdir()).length + " in " + tmpdir());
`;

test("a run that passes and a run that fails leave nothing, also from the programs they start", async () => {
  for (const [name, expected] of [["passes", 1], ["fails", 2]] as const) {
    const p = project(name, TEST, "a.test.ts", `import { expect, test } from "bun:test";\n${MAKE}\ntest("x", () => { expect(1).toBe(${expected}); });`);
    const run = p.start("test"), out = await new Response(run.stdout).text();
    expect([await run.exited, /made (\d+) in .*\/temp\/lmt-\w{6}$/m.exec(out)?.[1]]).toEqual([expected - 1, "5"]);
    expect(await p.empty()).toEqual([]);
  }
});

test("a run that is killed leaves nothing either", async () => {
  const p = project("killed", TEST, "a.test.ts", `import { test } from "bun:test";\n${MAKE}\ntest("x", () => Bun.sleep(60_000), 60_000);`);
  const run = p.start("test"), reader = run.stdout.getReader();
  let out = "";
  while (!out.includes("made 5")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("ended early: " + out);
    out += new TextDecoder().decode(value);
  }
  expect(readdirSync(p.temp)).toHaveLength(1);
  run.kill("SIGKILL");
  await run.exited;
  expect(await p.empty()).toEqual([]);
});

test("a page test, which is a plain script, gets a folder, and the page's other scripts don't", async () => {
  const page = project("page", PAGE, "tests/a.test.ts", MAKE), other = project("other", PAGE, "lib/a.ts", MAKE);
  const run = page.start("tests/a.test.ts");
  expect(await new Response(run.stdout).text()).toContain("/temp/lmt-");
  expect(await page.empty()).toEqual([]);
  await other.start("lib/a.ts").exited;
  expect(readdirSync(other.temp)).toHaveLength(5);
});

test("every folder of this repository that has tests loads it", async () => {
  const roots = new Set<string>(["."]);
  for await (const file of new Bun.Glob("{packages,apps}/*/{test,tests}/**/*.test.{ts,tsx}").scan({ cwd: repo }))
    if (!file.includes("node_modules")) roots.add(file.split("/").slice(0, 2).join("/"));
  expect(roots.size).toBeGreaterThan(5);
  for (const dir of roots) {
    const file = join(repo, dir, "bunfig.toml");
    expect([dir, existsSync(file)]).toEqual([dir, true]);
    const config = Bun.TOML.parse(await Bun.file(file).text()) as { preload?: string[]; test?: { preload?: string[] } };
    // The page's tests are plain scripts, so there it is not under [test].
    const loads = dir === "apps/factory-ui" ? config.preload : config.test?.preload;
    expect([dir, loads?.map((path) => resolve(repo, dir, path))]).toEqual([dir, [preload]]);
  }
});
