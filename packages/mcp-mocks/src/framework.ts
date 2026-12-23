// The 80 lines every mock shares: an MCP server over stdio. Newline-delimited
// JSON-RPC in on stdin, out on stdout — which means console.log is forbidden
// here; anything a mock wants to say goes to stderr.

export interface MockTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): string;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

export async function serveMcp(server: { name: string; version?: string; tools: MockTool[] }): Promise<void> {
  const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const reply = (id: number, result: unknown) => write({ jsonrpc: "2.0", id, result });
  const fail = (id: number, code: number, message: string) => write({ jsonrpc: "2.0", id, error: { code, message } });

  const handle = (req: JsonRpcRequest): void => {
    if (req.id === undefined) return; // notifications need no reply
    switch (req.method) {
      case "initialize":
        reply(req.id, {
          protocolVersion: (req.params?.protocolVersion as string) ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: server.name, version: server.version ?? "0.0.1" },
        });
        return;
      case "tools/list":
        reply(req.id, {
          tools: server.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
        return;
      case "tools/call": {
        const name = req.params?.name as string;
        const tool = server.tools.find((t) => t.name === name);
        if (!tool) {
          fail(req.id, -32602, `unknown tool ${name}`);
          return;
        }
        try {
          const text = tool.run((req.params?.arguments as Record<string, unknown>) ?? {});
          reply(req.id, { content: [{ type: "text", text }], isError: false });
        } catch (e) {
          reply(req.id, {
            content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
            isError: true,
          });
        }
        return;
      }
      default:
        fail(req.id, -32601, `method not found: ${req.method}`);
    }
  };

  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        handle(JSON.parse(line) as JsonRpcRequest);
      } catch (e) {
        process.stderr.write(`${server.name}: bad message: ${e}\n`);
      }
    }
  }
}
