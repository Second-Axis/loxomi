import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { hasLocalSandbox } from "@secondaxis/core";

// Codex runs the hooks, the notify command and the MCP servers that an account's organization sets, outside LM's
// sandbox. LM starts Codex once, and after that it may start only its helper: it runs the model's tool calls there,
// LM's own tools included. It may not start itself again, because `codex exec-server` alone hands out files.
const profile = `(version 1)
(allow default)
(deny process-exec*)
(allow process-exec* (require-all (literal (param "CODEX")) (process-path "/usr/bin/sandbox-exec")))
(allow process-exec* (literal (param "HELPER")))
`;

/** The program that a `codex` command starts. npm installs a Node script that only looks it up. */
function program(binary: string) {
  const file = realpathSync(Bun.which(binary) ?? binary);
  if (!/\.[cm]?js$/.test(file)) return file;
  for (const [arch, triple] of [["arm64", "aarch64-apple-darwin"], ["x64", "x86_64-apple-darwin"]] as const) {
    let root;
    try { root = dirname(createRequire(file).resolve(`@openai/codex-darwin-${arch}/package.json`)); } catch { continue; }
    const native = join(root, "vendor", triple, "bin", "codex");
    if (existsSync(native)) return realpathSync(native);
  }
  throw new Error("LM can't find the Codex program on this Mac. Install Codex again: npm install -g @openai/codex");
}

/** The command that starts Codex on a teammate's login, or on a shared one. */
export function memberCodex(binary: string): string[] {
  if (!hasLocalSandbox) return [binary];
  const codex = program(binary);
  return ["/usr/bin/sandbox-exec", "-D", "CODEX=" + codex, "-D", "HELPER=" + join(dirname(codex), "codex-code-mode-host"), "-p", profile, codex];
}
