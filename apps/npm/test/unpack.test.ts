import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINKS, unpack } from "../unpack";

const ID = "a".repeat(12) + "-" + "b".repeat(12), OLD = "0".repeat(12) + "-" + "1".repeat(12), USED = "2".repeat(12) + "-" + "3".repeat(12);
/** A package's lm folder in small, and a stand-in for its Bun. */
function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lm npm unpack ")));
  const lm = join(base, "node_modules", "loxomi", "lm"), bun = join(base, "bun");
  mkdirSync(join(lm, "packages", "core"), { recursive: true });
  writeFileSync(join(lm, "packages", "core", "index.ts"), "export {};\n");
  writeFileSync(join(lm, "loxomi"), "#!/bin/zsh -f\nexec ${0:A:h}/bin/bun\n");
  chmodSync(join(lm, "loxomi"), 0o755);
  writeFileSync(join(lm, LINKS), JSON.stringify({ "node_modules/@secondaxis/core": "../../packages/core" }));
  writeFileSync(join(lm, "bundle.json"), JSON.stringify({ id: ID, commit: "c".repeat(40), bun: "1.3.14", version: "0.2.0" }));
  writeFileSync(bun, "#!/bin/sh\necho ran\n", { mode: 0o755 });
  return { base, lm, bun, versions: join(base, "home", ".loxomi", "npm") };
}

test("unpacks once: links made again, Bun in place, private folders", async () => {
  const { lm, bun, versions } = setup();
  expect(await unpack(lm, versions, bun)).toBe(join(versions, ID));
  expect(readdirSync(versions)).toEqual([ID]);
  expect(readlinkSync(join(versions, ID, "node_modules/@secondaxis/core"))).toBe("../../packages/core");
  expect(existsSync(join(versions, ID, "node_modules/@secondaxis/core/index.ts"))).toBe(true);
  expect(Bun.spawnSync([join(versions, ID, "loxomi")]).stdout.toString()).toBe("ran\n");
  expect(statSync(versions).mode & 0o777).toBe(0o700);
  const made = statSync(join(versions, ID, "bundle.json")).mtimeMs;
  await unpack(lm, versions, bun);
  expect(statSync(join(versions, ID, "bundle.json")).mtimeMs).toBe(made);
});

test("a copy cut short, by a crash or a folder in the way, is replaced; a live one is left alone", async () => {
  const { lm, bun, versions } = setup();
  mkdirSync(join(versions, ID, "packages"), { recursive: true }); // no bundle.json: not whole
  mkdirSync(join(versions, ".copy-999999"));
  mkdirSync(join(versions, ".copy-" + process.ppid));
  await unpack(lm, versions, bun);
  expect(readdirSync(versions).sort()).toEqual([".copy-" + process.ppid, ID].sort());
  expect(JSON.parse(readFileSync(join(versions, ID, "bundle.json"), "utf8")).id).toBe(ID);
});

test("several commands at once end with one whole copy", async () => {
  const { lm, bun, versions } = setup();
  const script = join(import.meta.dir, "..", "unpack.ts");
  const runs = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, script, lm, versions], { stderr: "pipe" }));
  for (const p of runs) expect(await p.exited, await new Response(p.stderr).text()).toBe(0);
  expect(readdirSync(versions)).toEqual([ID]);
  expect(existsSync(join(versions, ID, "bin", "bun"))).toBe(true);
  void bun;
});

test("an update removes versions nothing uses and keeps the one a host runs from", async () => {
  const { lm, bun, versions } = setup();
  for (const id of [OLD, USED]) {
    mkdirSync(join(versions, id), { recursive: true });
    writeFileSync(join(versions, id, "bundle.json"), JSON.stringify({ id, commit: "c".repeat(40), bun: "1.3.14" }));
  }
  const host = Bun.spawn(["/bin/sh", "-c", "sleep 30; :", join(versions, USED, "packages/cli/src/main.ts") + " serve --agents"]);
  try {
    await unpack(lm, versions, bun);
    expect(readdirSync(versions).sort()).toEqual([USED, ID].sort());
  } finally { host.kill(); }
});

test("a broken install says what to do and leaves nothing", async () => {
  const { base, versions } = setup();
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "unpack.ts"), join(base, "nothing"), versions]);
  expect(p.exitCode).toBe(1);
  expect(p.stderr.toString()).toContain("npm install -g loxomi");
  expect(existsSync(versions)).toBe(false);
});
