import { createHash } from "node:crypto";

/** One hash for one exact action. Key order does not matter, every value does. */
export function actionDigest(tool: string, input: unknown): string {
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, sorted(v)])) : value;
  return createHash("sha256").update(JSON.stringify([tool, sorted(input ?? null)])).digest("hex");
}
