import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { NativeExact } from "../engines/session";

/** One hash for one exact action. Key order does not matter, every value does. */
export function actionDigest(tool: string, input: unknown): string {
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, sorted(v)])) : value;
  return createHash("sha256").update(JSON.stringify([tool, sorted(input ?? null)])).digest("hex");
}

/**
 * The same for a CLI's own action. It includes the folder itself and not only its path, because a path can become another
 * folder: a link that leads elsewhere by then, or a folder that was replaced (task 1505). A script of the same name does
 * something else there. Undefined when there is no such folder: then nothing recognizes the action again.
 */
export function nativeDigest(tool: string, exact: NativeExact): string | undefined {
  try {
    const { dev, ino } = statSync(exact.cwd, { bigint: true });
    return actionDigest("native:" + tool, { ...exact, folder: dev + ":" + ino });
  } catch { return undefined; }
}
