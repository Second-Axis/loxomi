// Test scratch under the package (git-ignored). Some sandboxes deny /tmp.
// Each test run has one folder. It is deleted when the run ends, also after a failure, Ctrl-C or a kill.
// KEEP_TEST_TMP=1 keeps it for debugging.
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

let run = "";
let watcher: Bun.Subprocess<"pipe"> | undefined; // referenced, so its stdin stays open until this process ends

export function scratch(prefix: string): string {
  if (!run) {
    const base = join(import.meta.dir, "..", ".test-tmp");
    mkdirSync(base, { recursive: true });
    run = mkdtempSync(join(base, "run-"));
    if (process.env.KEEP_TEST_TMP) console.log("Test folders stay in " + run);
    else {
      // `bun test` fires no process "exit" event, and afterAll here would run before a test file stops its servers.
      // So a shell waits for its stdin to close, which happens however this process ends.
      watcher = Bun.spawn(["/bin/sh", "-c", 'trap "" INT TERM HUP; cat >/dev/null; rm -rf -- "$1"', "sh", run],
        { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      watcher.unref();
    }
  }
  return mkdtempSync(join(run, prefix));
}
