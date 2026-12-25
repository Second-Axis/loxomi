// One temp folder for each test run, deleted when the run ends. The bunfig.toml of the root and of every package loads this
// before the tests: for `bun test`, and in apps/factory-ui also for `bun tests/<file>`.
// What the tests and the programs they start make under os.tmpdir() lands in it.
// KEEP_TEST_TMP=1 keeps it for debugging.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// The page's bunfig.toml applies to every script that Bun runs in that folder, so only tests count. Its tests are scripts.
const testing = process.env.NODE_ENV === "test" || /[\\/]tests?[\\/]/.test(Bun.main);
// A test that starts Bun again already has a folder, and so has a command in LM's own shell, which deletes it afterwards.
// Another one inside would make the paths of Unix sockets too long.
const inside = /^(lmt|loxomi-shell)-\w{6}$/.test(basename(tmpdir()));

if (testing && !inside) {
  let run: string | undefined;
  try {
    // Short: macOS takes at most 103 bytes for a Unix socket's path, and its own temp folder already has 49.
    run = mkdtempSync(join(tmpdir(), "lmt-"));
    if (process.env.KEEP_TEST_TMP) console.log("Test folders stay in " + run);
    else {
      // `bun test` fires no "exit" event, and afterAll here would run before a test file stops its servers. So a shell waits
      // for its stdin to close, which happens however this process ends: after a failure, Ctrl-C or a kill too.
      // The second try is for a server that still wrote while it stopped, and for folders that a test made unreadable.
      const watcher = Bun.spawn(["/bin/sh", "-c",
        'trap "" INT TERM HUP; cat >/dev/null; rm -rf -- "$1" 2>/dev/null || { sleep 2; chmod -R u+rwx "$1"; rm -rf -- "$1"; }', "sh", run],
        { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      watcher.unref();
      (globalThis as Record<symbol, unknown>)[Symbol.for("lm.test-tmp")] = watcher; // keeps its stdin open
    }
  } catch {
    // Some sandboxes allow no temp folder. The tests that need none still run.
    if (run) rmSync(run, { recursive: true, force: true });
    run = undefined;
  }
  if (run) {
    // Bun gives a program without an env of its own the environment from the start of this process, not process.env.
    const start = { ...process.env, TMPDIR: run };
    process.env.TMPDIR = run;
    for (const name of ["spawn", "spawnSync"] as const) {
      const real = Bun[name] as (...args: unknown[]) => unknown;
      const withTmp = (o?: { env?: unknown }) => ({ ...o, env: o?.env ?? start });
      (Bun as unknown as Record<string, unknown>)[name] = (first: unknown, options?: object) =>
        Array.isArray(first) ? real(first, withTmp(options)) : real(withTmp(first as object));
    }
  }
}
