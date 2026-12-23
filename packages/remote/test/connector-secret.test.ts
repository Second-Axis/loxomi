// Host-local connector secret setup: first setup, reruns, and every failure
// path must print no hash and leave existing files exactly as they were.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateText } from "../src/host";
import { scratch } from "./tmp";

const script = join(import.meta.dir, "..", "scripts", "connector-secret.sh");
const shells = ["sh", "bash", "zsh"].filter(s => Bun.spawnSync(["/bin/sh", "-c", `command -v ${s}`]).exitCode === 0);
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

function home(): { home: string; dir: string; file: string } {
  const h = scratch("connector-secret-");
  homes.push(h);
  // The sandbox denies any ".loxomi" path, so fixtures use the connector's
  // REMOTE_CONNECTOR_SECRET_FILE override with the same nested layout.
  const dir = join(h, "dot-loxomi", "remote");
  return { home: h, dir, file: join(dir, "connector.secret") };
}
function run(h: string, shell = "sh", path = process.env.PATH ?? "/usr/bin:/bin") {
  const r = Bun.spawnSync([shell, script], { env: { HOME: h, PATH: path, REMOTE_CONNECTOR_SECRET_FILE: join(h, "dot-loxomi", "remote", "connector.secret") } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const mode = (p: string) => statSync(p).mode & 0o777;

test("first setup creates a 0600 token, prints only the hash the relay expects, and reruns are stable", () => {
  for (const shell of shells) {
    const h = home();
    const first = run(h.home, shell);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/^[0-9a-f]{64}\n$/);
    const bytes = readFileSync(h.file, "utf8");
    expect(bytes).toMatch(/^[A-Za-z0-9+/]{64}$/);
    expect(first.out).not.toContain(bytes);
    expect(mode(h.file)).toBe(0o600);
    expect(mode(h.dir)).toBe(0o700);
    // The connector sends privateText() as the bearer; the relay compares sha256 of it.
    expect(first.out.trim()).toBe(hex(privateText(h.file)));
    expect(first.out.trim()).toBe(hex(bytes));
    const again = run(h.home, shell);
    expect(again).toEqual(first);
    expect(readFileSync(h.file, "utf8")).toBe(bytes);
    expect(readdirSync(h.dir)).toEqual(["connector.secret"]);
  }
});

test("a valid existing secret is preserved byte for byte", () => {
  const h = home();
  mkdirSync(h.dir, { recursive: true, mode: 0o700 });
  const existing = "owner-made_secret-0123456789abcdefXYZ=";
  writeFileSync(h.file, existing, { mode: 0o600 });
  const before = statSync(h.file).mtimeMs;
  const r = run(h.home);
  expect(r).toEqual({ code: 0, out: hex(existing) + "\n", err: "" });
  expect(readFileSync(h.file, "utf8")).toBe(existing);
  expect(statSync(h.file).mtimeMs).toBe(before);
});

test("invalid existing files fail without a hash and are left untouched", () => {
  const cases: Array<[string, string, number]> = [
    ["empty", "", 0o600],
    ["trailing newline", "a".repeat(48) + "\n", 0o600],
    ["too short", "short", 0o600],
    ["inner whitespace", "a".repeat(20) + " " + "b".repeat(20), 0o600],
    ["group readable", "c".repeat(64), 0o640],
  ];
  for (const [name, content, m] of cases) {
    for (const shell of shells) {
      const h = home();
      mkdirSync(h.dir, { recursive: true, mode: 0o700 });
      writeFileSync(h.file, content, { mode: m });
      chmodSync(h.file, m);
      const r = run(h.home, shell);
      expect({ name, code: r.code, out: r.out }).toEqual({ name, code: 1, out: "" });
      expect(r.err).toContain("left untouched");
      expect(readFileSync(h.file, "utf8")).toBe(content);
      expect(mode(h.file)).toBe(m);
      expect(readdirSync(h.dir)).toEqual(["connector.secret"]);
    }
  }
});

test("symlinks are never followed, for the file or the directory", () => {
  const h = home();
  const target = join(h.home, "elsewhere");
  writeFileSync(target, "d".repeat(64), { mode: 0o600 });
  mkdirSync(h.dir, { recursive: true, mode: 0o700 });
  symlinkSync(target, h.file);
  const r = run(h.home);
  expect([r.code, r.out]).toEqual([1, ""]);
  expect(lstatSync(h.file).isSymbolicLink()).toBeTrue();
  expect(readFileSync(target, "utf8")).toBe("d".repeat(64));

  const dangling = home();
  mkdirSync(dangling.dir, { recursive: true, mode: 0o700 });
  symlinkSync(join(dangling.home, "missing"), dangling.file);
  expect(run(dangling.home).out).toBe("");
  expect(existsSync(join(dangling.home, "missing"))).toBeFalse();

  const linkedDir = home();
  const realDir = join(linkedDir.home, "real");
  mkdirSync(realDir, { mode: 0o700 });
  mkdirSync(join(linkedDir.home, "dot-loxomi"), { mode: 0o700 });
  symlinkSync(realDir, linkedDir.dir);
  const d = run(linkedDir.home);
  expect([d.code, d.out]).toEqual([1, ""]);
  expect(readdirSync(realDir)).toEqual([]);
});

test("a failed or malformed generation creates nothing and prints no hash", () => {
  const fakes: Record<string, string> = {
    fails: "#!/bin/sh\nexit 1\n",
    empty: "#!/bin/sh\nexit 0\n",
    short: "#!/bin/sh\necho abc\n",
  };
  for (const [name, body] of Object.entries(fakes)) {
    for (const shell of shells) {
      const h = home();
      const bin = join(h.home, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "openssl"), body, { mode: 0o755 });
      const r = run(h.home, shell, `${bin}:/usr/bin:/bin`);
      expect({ name, code: r.code, out: r.out }).toEqual({ name, code: 1, out: "" });
      expect(r.err).toContain("nothing was created");
      expect(readdirSync(h.dir)).toEqual([]);
    }
  }
});

test("a relative override is refused before touching anything", () => {
  const h = home();
  const r = Bun.spawnSync(["sh", script], { env: { HOME: h.home, PATH: process.env.PATH ?? "/usr/bin:/bin", REMOTE_CONNECTOR_SECRET_FILE: "rel/connector.secret" }, cwd: h.home });
  expect([r.exitCode, r.stdout.toString()]).toEqual([1, ""]);
  expect(readdirSync(h.home)).toEqual([]);
});
