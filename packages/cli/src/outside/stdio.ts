// `lm mcp <connection>`: LM's MCP server for a client on this computer that starts its servers itself (task 884).
//
// It holds no secret. It proves itself to the project's host with the host's registration in LM's private folder, which
// only the owner's programs can read, and names the connection. The registration is read for each call, so a host that
// restarts or moves to another port costs the client nothing.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Accounts } from "../accounts";
import { CLI } from "../commandName";
import { mcpServer, type Call } from "./mcp";

/** What a client passes: the beginning of the project's id and the connection's id. */
export const addressOf = (workspace: string, connection: string) => workspace.slice(0, 8) + connection;
const ADDRESS = /^([0-9a-f]{8})([0-9a-f]{16})$/;

/** Clients start LM through this file. LM's own place changes with each version of the app, so every host writes it anew. */
export const starter = (root: string) => join(root, "lm-mcp");
const quoted = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export function writeStarter(root: string, bun = process.execPath, main = resolve(import.meta.dir, "..", "main.ts")) {
  const text = "#!/bin/sh\n# LM's MCP server for other agents on this computer. LM writes this file when a project starts.\n" +
    "exec " + quoted(bun) + " --no-env-file " + quoted(main) + ' mcp "$@"\n';
  const path = starter(root);
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = path + "." + crypto.randomUUID();
  writeFileSync(tmp, text, { mode: 0o700, flag: "wx" });
  chmodSync(tmp, 0o700);
  renameSync(tmp, path);
}

const OFF = "LM is not running for this project. Ask the person to open the project in LM, then try again. What LM already has goes on by itself.";

/** Sends each tool call to the project's host. */
export function toHost(address: string, root: string): Call {
  const m = ADDRESS.exec(address);
  if (!m) throw new Error("This is no connection to LM. Copy the line from LM's Settings, under Connections.");
  const host = () => {
    const dir = join(root, "servers");
    const file = existsSync(dir) && readdirSync(dir).find((f) => f.startsWith(m[1]!) && /^[0-9a-f]{64}\.json$/.test(f));
    if (!file) throw new Error(OFF);
    const { base, token } = JSON.parse(readFileSync(join(dir, file), "utf8")) as { base: string; token: string };
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)) throw new Error(OFF);
    return { base, token };
  };
  return async (tool, input, signal) => {
    for (let last = false; ; last = true) {
      const { base, token } = host();
      let res: Response;
      try {
        res = await fetch(base + "/mcp/local", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ connection: m[2], tool, input }), signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60_000)]) });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(OFF);
      }
      const body = await res.json().catch(() => ({})) as { answer?: Record<string, unknown>; problem?: string; error?: string };
      if (res.ok && body.answer) return body.answer;
      // The host started anew between reading its registration and asking it.
      if (!last && res.status === 403 && host().token !== token) continue;
      throw new Error(body.problem ?? body.error ?? OFF);
    }
  };
}

export async function mcpCommand(args: string[]) {
  if (args.length !== 1 || ["help", "--help", "-h"].includes(args[0]!)) {
    console.error("Usage: " + CLI + " mcp <connection>\n\nLM's MCP server for an agent on this computer, such as Claude Code or Codex.\n" +
      "Add a connection in LM's Settings, under Connections. It shows the exact line for each client.");
    process.exitCode = args.length === 1 ? 0 : 1;
    return;
  }
  const call = toHost(args[0]!, new Accounts().root);
  serveStdio(() => mcpServer(call));
}
