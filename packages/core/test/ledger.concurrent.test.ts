import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";

// Use a separate process so the writer can release its lock while the main
// thread is inside the synchronous SQLite append.
test("a second LM host can append while another workspace briefly holds the ledger writer lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "lm-contention-"));
  const path = join(root, "ledger.db");
  const ready = join(root, "ready");
  const ledger = new Ledger(path);
  const session = ledger.createSession();
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(${JSON.stringify(path)});
    db.exec("BEGIN IMMEDIATE");
    await Bun.write(${JSON.stringify(ready)}, "ready");
    await Bun.sleep(250);
    db.exec("COMMIT");
    db.close();
  `], { stdout: "ignore", stderr: "pipe" });
  try {
    for (let i = 0; i < 200 && !existsSync(ready) && child.exitCode === null; i++) await Bun.sleep(10);
    expect(existsSync(ready)).toBeTrue();
    ledger.append(session, { author: { kind: "user", id: "owner" }, kind: "message.user", payload: "once" });
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
    expect(ledger.events(session).map(e => e.payload)).toEqual(["once"]);
  } finally {
    await child.exited;
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
