import type { ApprovalRequest } from "../types";

/**
 * What a native CLI action (Claude Code or Codex running its own tools) will
 * do, built and redacted by the host before the owner is asked. It is the
 * approval's whole input: the raw CLI input is never stored.
 *
 * Stable fields: preview (always present, multi-line, at most
 * NATIVE_PREVIEW_LIMIT characters), command and cwd for a command, path and
 * change for a file. description is the agent's own words for the action.
 */
export interface NativeAction {
  preview: string;
  command?: string;
  cwd?: string;
  path?: string;
  change?: string;
  description?: string;
}

export const NATIVE_PREVIEW_LIMIT = 4000;

/** A host-built native confirmation: only the loop's native relay uses this label. */
export function isNativeApproval(a: Pick<ApprovalRequest, "capability" | "confirmation" | "toolCall">): boolean {
  return a.confirmation === true && a.capability === "native:" + a.toolCall.tool;
}

/** The preview the owner sees for a native confirmation, or undefined for any
 *  other approval. Agent-supplied tool input never reaches this path. */
export function nativePreview(a: Pick<ApprovalRequest, "capability" | "confirmation" | "toolCall">): string | undefined {
  if (!isNativeApproval(a)) return undefined;
  const preview = (a.toolCall.input as { preview?: unknown } | null)?.preview;
  return typeof preview === "string" && preview.length > 0 ? preview.slice(0, NATIVE_PREVIEW_LIMIT) : undefined;
}

/** The agent's own short description of a native action, used as the request's reason. */
export function nativeIntent(input: unknown): string | undefined {
  const description = (input as { description?: unknown } | null)?.description;
  return typeof description === "string" && description.trim() ? description.trim().slice(0, 300) : undefined;
}
