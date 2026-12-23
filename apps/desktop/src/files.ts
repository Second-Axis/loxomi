// Small file helpers shared by the desktop stores. Everything the app keeps is owner-private:
// directories 0700, files 0600, written whole through a rename so a crash never leaves half a file.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The id LM uses for a project: SHA-256 of its resolved path (cli agentStore.workspaceId, web lib/projects). */
export function projectId(path: string) {
  return createHash("sha256").update(resolve(path)).digest("hex");
}

export function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export function writePrivate(path: string, data: unknown) {
  privateDir(dirname(path));
  const tmp = path + "." + process.pid + "." + Date.now() + ".tmp";
  writeFileSync(tmp, typeof data === "string" ? data : JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

export function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}
