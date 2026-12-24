import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { location } from "../src/roles";

const MAIN = join(import.meta.dir, "../src/main.ts");
// More than 200 KB, and characters of more than one byte, which a partial write can cut in two.
const agents = Array.from({ length: 24 }, (_, i) => ({ name: "worker-" + i, running: false, note: "é→".repeat(2500) }));
let home: string, cwd: string, host: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "lm-piped-output-")));
  cwd = join(home, "project");
  mkdirSync(cwd);
  mkdirSync(join(home, ".loxomi/servers"), { recursive: true });
  host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(agents) });
  writeFileSync(location(cwd, join(home, ".loxomi")),
    JSON.stringify({ base: "http://127.0.0.1:" + host.port, token: "t", sessions: {}, owner: { kind: "user", id: "owner" } }));
});
afterAll(() => { host?.stop(true); if (home) rmSync(home, { recursive: true, force: true }); });

/** A real program in a real shell pipe. Bun.spawn's own "pipe" is a socket, which holds a different amount. */
async function piped(program: string[], reader: string, both = false) {
  const code = join(home, "code"), errors = join(home, "errors");
  writeFileSync(code, ""); writeFileSync(errors, "");
  const proc = Bun.spawn(["/bin/sh", "-c", `{ "$@" ${both ? "2>&1" : '2>"$ERRORS"'}; echo $? >"$CODE"; } | ${reader}`, "sh", process.execPath, "--no-env-file", ...program], {
    cwd, env: { HOME: home, PATH: "/usr/bin:/bin", CODE: code, ERRORS: errors }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { out, code: readFileSync(code, "utf8").trim(), errors: readFileSync(errors, "utf8") };
}

for (const args of [["agents", "list", "--json"], ["agents", "status"]])
  test("lm " + args.join(" ") + " gives a slow reader all of a long list", async () => {
    const got = await piped([MAIN, ...args], "(sleep 1; cat)");
    expect(Buffer.byteLength(got.out)).toBeGreaterThan(200_000);
    expect(JSON.parse(got.out)).toEqual(agents);
    expect(got).toMatchObject({ code: "0", errors: "" });
  }, 30_000);

test("a reader that closes early ends lm at once, with no error text and the same exit code", async () => {
  // One that never reads, and one that leaves while lm waits for room in the pipe.
  for (const reader of ["true", "(sleep 1; head -c 10)"])
    expect(await piped([MAIN, "agents", "list", "--json"], reader)).toMatchObject({ code: "0", errors: "" });
}, 30_000);

test("what a command prints right before process.exit arrives too, on both outputs, with its exit code", async () => {
  const script = join(home, "exits.ts");
  writeFileSync(script, `import { printWhole } from ${JSON.stringify(join(import.meta.dir, "../src/printWhole.ts"))};
process.stdout.isTTY; process.stderr.isTTY; printWhole();
console.log("o".repeat(150_000)); console.error("e".repeat(150_000)); console.log("100%% %s"); process.exit(7);`);
  const got = await piped([script], "(sleep 1; cat)", true);
  expect(got.out === "o".repeat(150_000) + "\n" + "e".repeat(150_000) + "\n100%% %s\n").toBe(true);
  expect(got.code).toBe("7");
  // An error keeps its text and its exit code.
  const failed = await piped([MAIN, "agents", "nonsense"], "cat", true);
  expect(failed.out).toStartWith("error: lm agents start");
  expect(failed.code).toBe("1");
}, 30_000);
