// Test scratch under the package (git-ignored). Some sandboxes deny /tmp.
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

export function scratch(prefix: string): string {
  const base = join(import.meta.dir, "..", ".test-tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}
