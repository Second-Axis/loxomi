// Worker approval relay helpers. Pure functions, so the host's authorization
// rules can be tested without a running agent host.
import { isAbsolute, join } from "node:path";
import { NATIVE_PREVIEW_LIMIT, type NativeAction } from "@secondaxis/core";

export type Decision = "approved" | "denied";

const approveWords = /\b(?:approve|approved|allow|allowed|yes|go ahead)\b/i;
const denyWords = /\b(?:deny|denied|reject|rejected|block|no|not|don't|dont|do not|never|stop)\b/i;

/**
 * The only owner chat text the host accepts as a decision for a worker
 * approval: the owner names this exact approval ID and says one thing about
 * it. Anything ambiguous, negated or unrelated returns null, and the owner
 * decides through the approval prompt instead.
 */
export function ownerDecision(text: string, approvalId: string): Decision | null {
  if (!approvalId || approvalId.length < 6) return null;
  const tokens = text.split(/[^A-Za-z0-9_-]+/);
  if (!tokens.includes(approvalId)) return null;
  // One approval per message: listing several IDs is not a scoped decision.
  if (tokens.filter(t => t.length >= 20 && /^[0-9A-Z]+$/.test(t) && t !== approvalId).length) return null;
  const approve = approveWords.test(text);
  const deny = denyWords.test(text);
  if (approve === deny) return null;
  return approve ? "approved" : "denied";
}

const secretKey = /^(?:token|password|passwd|pass|api[_-]?key|apikey|authorization|auth|secret|client[_-]?secret|private[_-]?key|cookie|session[_-]?token|access[_-]?token|refresh[_-]?token)$/i;
const secretText = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

/** Hide credential-looking values in free text. */
export function redact(text: string) {
  let out = text
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [hidden]")
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1[hidden]")
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, "$1[hidden]@");
  for (const pattern of secretText) out = out.replace(pattern, "[hidden]");
  return out;
}

/** A bounded, redacted, single-string description of the waiting action. */
export function actionPreview(tool: string, input: unknown, limit = 600) {
  const args = input as Record<string, unknown> | null;
  const text = tool === "bash" && typeof args?.command === "string"
    ? args.command
    : JSON.stringify(input ?? {}, (key, value) => secretKey.test(key) ? "[hidden]" : value) ?? "";
  // Strip terminal control sequences before any client renders the text.
  const clean = redact(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  return clean.length > limit ? clean.slice(0, limit) + "…" : clean;
}

// Control characters except tab and newline: a multi-line command stays readable.
const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const plural = (n: number, word: string) => n.toLocaleString("en-US") + " " + word + (n === 1 ? "" : "s");
const lineCount = (text: string) => text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
/** The first lines of a text, marked when cut, each line prefixed. */
function excerpt(text: string, prefix = "", lines = 12, chars = 1200) {
  const all = text.replace(/\n$/, "").split("\n");
  let out = all.slice(0, lines).map(line => prefix + line).join("\n");
  const cut = all.length > lines || out.length > chars;
  if (out.length > chars) out = out.slice(0, chars);
  return cut ? out + "\n" + prefix + "…" : out;
}

/**
 * The owner's view of a native CLI action, built by the host from the CLI's
 * own request: the full command and the directory it starts in, or the file
 * and a summary of the change. Every string is redacted, and the raw input is
 * never part of the result. `cwd` comes from the host or the CLI protocol,
 * never from the model's tool input.
 */
export function nativeAction(tool: string, input: unknown, cwd?: string, scrub: (text: string) => string = text => text): NativeAction {
  const clean = (text: string) => redact(scrub(text)).replace(controls, "");
  const bound = (text: string) => text.length > NATIVE_PREVIEW_LIMIT ? text.slice(0, NATIVE_PREVIEW_LIMIT - 1) + "…" : text;
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value : undefined;
  const name = tool.slice(tool.indexOf(".") + 1);
  const dir = cwd ? clean(cwd) : undefined;
  const said = text(args.description) ?? text(args.reason);
  const description = said?.trim() ? { description: clean(said).replace(/\s+/g, " ").trim().slice(0, 300) } : {};
  const done = (fields: Omit<NativeAction, "preview" | "description">, preview: string): NativeAction =>
    ({ ...description, ...fields, preview: bound(preview) });

  const command = text(args.command) ??
    (Array.isArray(args.command) && args.command.every(part => typeof part === "string") ? args.command.join(" ") : undefined);
  if (command !== undefined && (name === "Bash" || name === "commandExecution")) {
    const full = bound(clean(command));
    const flags = [args.run_in_background === true ? "runs in the background" : "",
      args.dangerouslyDisableSandbox === true ? "sandbox off" : ""].filter(Boolean).join(" · ");
    return done({ command: full, ...(dir ? { cwd: dir } : {}) },
      (dir ? "cwd: " + dir + "\n" : "") + (flags ? flags + "\n" : "") + "$ " + full);
  }

  const file = text(args.file_path) ?? text(args.notebook_path);
  if (file !== undefined && ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) {
    const path = clean(isAbsolute(file) || !cwd ? file : join(cwd, file));
    let change: string, body: string;
    if (name === "Write") {
      const content = text(args.content) ?? "";
      change = "Create or replace with " + plural(lineCount(content), "line") + " (" + plural(Buffer.byteLength(content), "byte") + ")";
      body = content ? excerpt(clean(content)) : "";
    } else if (name === "Edit") {
      const before = text(args.old_string) ?? "", after = text(args.new_string) ?? "";
      change = "Replace " + plural(lineCount(before), "line") + " with " + plural(lineCount(after), "line") +
        (args.replace_all === true ? " at every match" : "");
      body = excerpt(clean(before), "- ") + "\n" + excerpt(clean(after), "+ ");
    } else if (name === "MultiEdit") {
      const edits = (Array.isArray(args.edits) ? args.edits : []) as { old_string?: unknown; new_string?: unknown }[];
      change = plural(edits.length, "edit");
      body = edits.slice(0, 3).map(e => excerpt(clean(text(e?.old_string) ?? ""), "- ", 6, 500) + "\n" +
        excerpt(clean(text(e?.new_string) ?? ""), "+ ", 6, 500)).join("\n\n") + (edits.length > 3 ? "\n…" : "");
    } else {
      const mode = text(args.edit_mode) ?? "replace";
      change = mode[0]!.toUpperCase() + mode.slice(1) + " cell" + (text(args.cell_id) ? " " + clean(text(args.cell_id)!) : "");
      body = mode === "delete" ? "" : excerpt(clean(text(args.new_source) ?? ""), "+ ");
    }
    return done({ path, change }, name + " " + path + "\n" + change + (body ? ":\n" + body : ""));
  }

  if (name === "fileChange") {
    const root = text(args.grantRoot);
    return done({ change: "Apply file changes", ...(root ? { path: clean(root) } : {}), ...(dir ? { cwd: dir } : {}) },
      "Apply file changes" + (root ? "\nwrite access under: " + clean(root) : "") + (dir ? "\ncwd: " + dir : ""));
  }

  // Any other tool: its arguments, credential-named fields hidden.
  const json = JSON.stringify(input ?? {}, (key, value) => secretKey.test(key) ? "[hidden]" : value, 2) ?? "{}";
  return done(dir ? { cwd: dir } : {}, name + " " + clean(json));
}
