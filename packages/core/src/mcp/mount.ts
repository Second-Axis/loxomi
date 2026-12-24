// Mounting: an MCP server's tools become ordinary ToolDefs. The loop, the
// broker, and the ledger never learn that a tool came from MCP — a mounted
// tool is gated, attributed, and recorded exactly like a built-in one.
//
// Every tool from server <name> exercises the capability `mcp:<name>`. The
// mounting user owns that capability, so in a shared session a guest's call
// routes an approval to the owner — which is the whole point of mounting an
// integration under your identity.

import type { ToolDef } from "../agent/tools";
import { makeMcpClient, type McpConnection, type McpServerSpec, type McpToolInfo } from "./client";

export interface MountedMcp {
  /** One ToolDef per server tool, named mcp__<server>__<tool>. */
  tools: ToolDef[];
  /** `mcp:<server>` for each server that mounted — register these with the broker. */
  capabilities: string[];
  /** Servers that failed to mount, with why. Mounting is best-effort: a dead
   *  server costs its own tools, never the session. */
  failures: { server: string; error: string }[];
  close(): void;
}

export function mcpCapability(server: string): string {
  return `mcp:${server}`;
}

/** One server tool as a ToolDef, exercising the server's capability. */
export function mcpToolDef(client: Pick<McpConnection, "callTool">, server: string, info: McpToolInfo, capability = mcpCapability(server)): ToolDef {
  return {
    spec: {
      name: `mcp__${server}__${info.name}`,
      description: info.description ?? `${info.name} (via ${server})`,
      inputSchema: info.inputSchema ?? { type: "object", properties: {} },
    },
    grounded: false, // MCP tools never lease a workspace; the server is its own world
    capability: () => capability,
    run: async (input, ctx) => {
      try {
        return await client.callTool(info.name, input, ctx?.signal);
      } catch (e) {
        return `error: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  };
}

/** Connect to every configured server concurrently and wrap their tools. */
export async function mountMcpServers(
  servers: Record<string, McpServerSpec>,
  opts: { timeoutMs?: number } = {},
): Promise<MountedMcp> {
  const clients: McpConnection[] = [];
  const tools: ToolDef[] = [];
  const capabilities: string[] = [];
  const failures: { server: string; error: string }[] = [];

  await Promise.all(
    Object.entries(servers).map(async ([name, spec]) => {
      const client = makeMcpClient(name, spec, opts);
      try {
        await client.connect();
        const infos = await client.listTools();
        clients.push(client);
        capabilities.push(mcpCapability(name));
        for (const info of infos) tools.push(mcpToolDef(client, name, info));
      } catch (e) {
        client.close();
        failures.push({ server: name, error: e instanceof Error ? e.message : String(e) });
      }
    }),
  );

  return {
    tools,
    capabilities,
    failures,
    close: () => {
      for (const c of clients) c.close();
    },
  };
}
