// Owner prompt overlays for one agent in one workspace. The original
// playbook stays where it is. An overlay either replaces its text or adds to
// it, and the harness rules around the playbook are always kept.
export type PromptMode = "replace" | "append" | "default";
/** A stored overlay. "default" records a reset, so revisions never repeat. */
export type OwnerPrompt = { mode: PromptMode; text: string; revision: number; updatedAt: string };
export type PromptOp = "set" | "append" | "reset";

export const MAX_PROMPT = 32000;

// Specific credential formats only. Ordinary words such as "token" or
// "password policy" are normal instructions.
const credentials = [
  /\b(?:sk|rk)-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/** Validate owner-written text. Credentials never belong in a prompt. */
export function promptText(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("Prompt text must be a string");
  const text = raw.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("Prompt text is empty");
  if (text.length > MAX_PROMPT) throw new Error("Prompt text is longer than " + MAX_PROMPT + " characters");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw new Error("Prompt text contains control characters");
  if (credentials.some(pattern => pattern.test(text)))
    throw new Error("Prompt text contains what looks like an API key, access token or private key. Remove it and try again");
  return text;
}

/** The overlay that applies, ignoring a reset record. */
export const activePrompt = (stored: OwnerPrompt | null) => stored && stored.mode !== "default" ? stored : null;

/**
 * The next stored record for a deliberate owner operation. Revisions only
 * increase, including across reset. `ifRevision` optionally refuses to apply
 * when the stored revision differs, for scripted or concurrent edits.
 */
export function nextPrompt(
  current: OwnerPrompt | null, op: PromptOp, raw: unknown, ifRevision: number | undefined, now: string,
): OwnerPrompt {
  const revision = current?.revision ?? 0;
  if (ifRevision !== undefined && ifRevision !== revision)
    throw new Error("The prompt is at revision " + revision + ", not " + ifRevision + ". Run show and retry");
  if (op === "reset") return { mode: "default", text: "", revision: revision + 1, updatedAt: now };
  const text = promptText(raw);
  if (op === "set") return { mode: "replace", text, revision: revision + 1, updatedAt: now };
  if (op !== "append") throw new Error("Unknown prompt operation");
  const active = activePrompt(current);
  const combined = active ? active.text + "\n\n" + text : text;
  if (combined.length > MAX_PROMPT) throw new Error("The combined prompt would exceed " + MAX_PROMPT + " characters");
  return { mode: active?.mode ?? "append", text: combined, revision: revision + 1, updatedAt: now };
}

/** Parse a stored overlay. Anything malformed is ignored, never half-applied. */
export function storedPrompt(raw: string | null): OwnerPrompt | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<OwnerPrompt>;
    if (!["replace", "append", "default"].includes(p.mode as string) || typeof p.text !== "string" ||
        (p.mode !== "default" && !p.text.trim()) ||
        !Number.isInteger(p.revision) || (p.revision as number) < 1 || typeof p.updatedAt !== "string") return null;
    return { mode: p.mode as PromptMode, text: p.text, revision: p.revision as number, updatedAt: p.updatedAt };
  } catch {
    return null;
  }
}

/** The playbook section an agent receives. */
export function effectivePlaybook(base: string, stored: OwnerPrompt | null, name: string): string {
  const overlay = activePrompt(stored);
  if (!overlay) return base;
  const owner = "Owner instructions for " + name + " in this workspace:\n" + overlay.text;
  if (overlay.mode === "replace") return owner;
  return base.trim() ? base.replace(/\s+$/, "") + "\n\n" + owner : owner;
}
