import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { hasLocalSandbox } from "@secondaxis/core";

/** What Claude Code may read in the folders that hold people's files. */
export interface ClaudeReads { config: string; mcp: string; cwd: string; root: string }

const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
const under = (kind: "subpath" | "literal", path: string) => `(${kind} ${JSON.stringify(real(path))})`;

/** The program itself: one file, an app, or a script with the folder and the interpreter it needs. */
function program(binary: string): string[] {
  const file = real(Bun.which(binary) ?? binary), app = /^.*?\.app(?=\/)/.exec(file)?.[0];
  if (app) return [under("subpath", app)];
  let head = "";
  try { head = readFileSync(file).subarray(0, 300).toString("latin1"); } catch { /* It won't start, and the turn says so. */ }
  if (!head.startsWith("#!")) return [under("literal", file)];
  const [command, argument] = head.slice(2).split("\n")[0]!.trim().split(/\s+/);
  const interpreter = basename(command!) === "env" ? Bun.which(argument ?? "") : command;
  return [under("subpath", dirname(file)), ...(interpreter ? [under("literal", interpreter)] : [])];
}

/** The command that starts Claude Code on a login that isn't the owner's, or for work that isn't theirs. It starts no other
 *  program: it has none of its own tools there, but it runs the hooks an account's organization sets, whatever its flags
 *  say. With `reads`, it can open none of the files on this Mac either, because Claude Code puts a file that a message names
 *  with @ into its request, without a tool and without a question. */
export function memberClaude(binary: string, reads?: ClaudeReads): string[] {
  if (!hasLocalSandbox) return [binary];
  const people = ["/Users", homedir(), "/Volumes", "/private/tmp", "/private/var/folders", "/private/var/tmp", ...(reads ? [reads.root, reads.cwd] : [])];
  const profile = "(version 1)(allow default)(deny process-fork)" + (!reads ? "" :
    `(deny file-read-data ${people.map((path) => under("subpath", path)).join(" ")})` +
    // Claude Code lists its working folder at start. The names in it are all it gets.
    `(allow file-read-data ${under("subpath", reads.config)} ${under("literal", reads.mcp)} ${under("literal", reads.cwd)} ${program(binary).join(" ")})`);
  return ["/usr/bin/sandbox-exec", "-p", profile, binary];
}
