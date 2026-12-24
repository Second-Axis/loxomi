// Hosts of several workspaces share some SQLite files, and hosts often start together after a restart or an
// update. Two real processes open the same new file at the same moment: neither may fail to start.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const store of ["ledger", "memory", "monitors"])
  test("two processes can open the same new " + store + " file at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-shared-open-"));
    try {
      const start = Date.now() + 700;
      const errors = await Promise.all([0, 1].map(async () => {
        const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "fixtures", "sharedOpen.ts"),
          store, dir, String(start), "50", "25"], { stdout: "pipe", stderr: "inherit" });
        return JSON.parse(await new Response(child.stdout).text()) as string[];
      }));
      expect(errors).toEqual([[], []]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
