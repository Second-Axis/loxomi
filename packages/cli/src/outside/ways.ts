// What a person pastes into Claude Code, Codex or another client to use a connection (task 884). The host makes the
// lines, so LM's web page, the Mac app and the iPhone show the same ones.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Connection } from "./connections";
import { addressOf, starter } from "./stdio";

export type Way = { client: "Claude Code" | "Codex" | "Other clients"; paste: string; note?: string };
export type Place = {
  root: string;
  workspace: string;
  project: string;
  /** This host's address, http://127.0.0.1:<port>. */
  base: string;
};

/** The address on the internet, while remote access is on (task 886). A client that runs elsewhere needs only this to sign in. */
export function hosted(root: string): string | undefined {
  try {
    const { state, mcpUrl } = JSON.parse(readFileSync(join(root, "remote", "connector-status.json"), "utf8")) as { state?: string; mcpUrl?: unknown };
    return state === "connected" && typeof mcpUrl === "string" && /^https:\/\/[^\s"'\\]+$/.test(mcpUrl) ? mcpUrl : undefined;
  } catch { return undefined; }
}
export const place = (root: string, workspace: string, cwd: string, base: string): Place => ({ root, workspace, project: basename(cwd), base });

/** Clients keep their servers by name, so each project has its own. */
const serverName = (project: string) => ("lm-" + project.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")).slice(0, 40).replace(/-$/, "") || "lm";
const word = (s: string) => /^[\w@%+=:,./~-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";
const json = (name: string, server: object) => JSON.stringify({ mcpServers: { [name]: server } }, null, 2);

const allow = (name: string) => 'Claude Code asks before it first uses each of LM\'s tools. To allow them all, add "mcp__' + name + '" to permissions.allow in ~/.claude/settings.json.';

/** Undefined when there is nothing to paste: a key is shown only when it is made. */
export function waysFor(connection: Connection, key: string | undefined, at: Place): Way[] | undefined {
  const name = serverName(at.project);
  if (connection.via === "local") {
    const command = starter(at.root), address = addressOf(at.workspace, connection.id);
    return [
      { client: "Claude Code", paste: "claude mcp add --scope user " + name + " -- " + word(command) + " " + address, note: allow(name) },
      { client: "Codex", paste: "codex mcp add " + name + " -- " + word(command) + " " + address },
      { client: "Other clients", paste: json(name, { command, args: [address] }) },
    ];
  }
  if (!key) return;
  const url = hosted(at.root) ?? at.base + "/mcp";
  return [
    { client: "Claude Code", paste: "claude mcp add --scope user --transport http " + name + " " + url + ' --header "Authorization: Bearer ' + key + '"', note: allow(name) },
    { client: "Codex", paste: "export LM_MCP_KEY=" + key + "\ncodex mcp add " + name + " --url " + url + " --bearer-token-env-var LM_MCP_KEY",
      note: "Codex reads the key from LM_MCP_KEY each time it starts, so put the first line in your shell profile." },
    { client: "Other clients", paste: json(name, { type: "http", url, headers: { Authorization: "Bearer " + key } }) },
  ];
}
