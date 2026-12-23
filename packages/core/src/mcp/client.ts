// A minimal MCP client (DESIGN.md §7: "MCP supported but lazily connected").
// Two transports: stdio (spawn a local process, newline-delimited JSON-RPC)
// and streamable HTTP (POST JSON-RPC to a remote URL — Fireflies, Linear,
// anything hosted). Hand-rolled rather than the official SDK for the same
// reason the rest of core carries zero runtime dependencies: the surface we
// need — initialize, tools/list, tools/call — is three JSON-RPC methods, and
// owning it keeps the single-binary story intact.

export type McpServerSpec =
  | { type?: "stdio"; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: "http"; url: string; headers?: Record<string, string> };

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpConnection {
  readonly name: string;
  serverInfo: { name?: string; version?: string };
  connect(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<string>;
  close(): void;
}

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

const PROTOCOL_VERSION = "2025-06-18";

/** `${VAR}` in a config value becomes the environment variable — so a token
 *  can live in the env while the config file is committed with the repo. */
export function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? "");
}

function contentText(res: { content?: Array<{ type: string; text?: string }>; isError?: boolean }): string {
  const text = (res?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
  if (res?.isError) return `error: ${text || "tool call failed"}`;
  return text || "(no output)";
}

export function makeMcpClient(
  name: string,
  spec: McpServerSpec,
  opts: { timeoutMs?: number } = {},
): McpConnection {
  return spec.type === "http" ? new HttpMcpClient(name, spec, opts) : new McpClient(name, spec, opts);
}

// ---------------------------------------------------------------------------
// stdio

export class McpClient implements McpConnection {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private waiters = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private stdin!: { write(s: string): void };
  private exited = false;
  serverInfo: { name?: string; version?: string } = {};

  constructor(
    readonly name: string,
    private spec: Extract<McpServerSpec, { command: string }>,
    private opts: { timeoutMs?: number } = {},
  ) {}

  async connect(): Promise<void> {
    this.proc = Bun.spawn([this.spec.command, ...(this.spec.args ?? [])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      ...(this.spec.cwd !== undefined ? { cwd: this.spec.cwd } : {}),
      env: { ...process.env, ...(this.spec.env ?? {}) },
    });
    this.stdin = this.proc.stdin as unknown as { write(s: string): void };
    this.proc.exited.then(() => {
      this.exited = true;
      const err = new Error(`mcp server '${this.name}' exited`);
      for (const w of this.waiters.values()) w.reject(err);
      this.waiters.clear();
    });
    this.readLoop(this.proc.stdout as ReadableStream<Uint8Array>);

    const init = (await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "secondaxis", version: "0.0.1" },
    })) as { serverInfo?: { name?: string; version?: string } };
    this.serverInfo = init?.serverInfo ?? {};
    this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolInfo[]> {
    const res = (await this.request("tools/list", {})) as { tools?: McpToolInfo[] };
    return res?.tools ?? [];
  }

  /** A tool-level failure (isError) is returned as readable text so the model
   *  can adapt — same convention as web_search. Protocol failures throw. */
  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<string> {
    const res = await this.request("tools/call", { name, arguments: args ?? {} }, signal);
    return contentText(res as Parameters<typeof contentText>[0]);
  }

  close(): void {
    this.proc?.kill();
  }

  private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.exited) return Promise.reject(new Error(`mcp server '${this.name}' exited`));
    const id = this.nextId++;
    const timeoutMs = this.opts.timeoutMs ?? 10_000;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(id);
        signal?.removeEventListener("abort", cancel);
      };
      const cancel = () => {
        cleanup();
        reject(signal?.reason);
        // Other turns may be using this same server process.
        try { this.notify("notifications/cancelled", { requestId: id }); } catch { /* disconnected */ }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`mcp server '${this.name}': ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      this.waiters.set(id, {
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
      });
      try {
        this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  private notify(method: string, params: unknown): void {
    this.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private async readLoop(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          continue; // a server that logs to stdout anyway must not kill the session
        }
        if (typeof msg.id !== "number") continue; // server-initiated requests/notifications: none supported yet
        const waiter = this.waiters.get(msg.id);
        if (!waiter) continue;
        this.waiters.delete(msg.id);
        if (msg.error) waiter.reject(new Error(`mcp server '${this.name}': ${msg.error.message}`));
        else waiter.resolve(msg.result);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// streamable HTTP

export class HttpMcpClient implements McpConnection {
  private nextId = 1;
  private sessionId: string | null = null;
  private initialized = false;
  serverInfo: { name?: string; version?: string } = {};

  constructor(
    readonly name: string,
    private spec: Extract<McpServerSpec, { url: string }>,
    private opts: { timeoutMs?: number } = {},
  ) {}

  async connect(): Promise<void> {
    const init = (await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "secondaxis", version: "0.0.1" },
    })) as { serverInfo?: { name?: string; version?: string } };
    this.serverInfo = init?.serverInfo ?? {};
    this.initialized = true;
    await this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolInfo[]> {
    const res = (await this.request("tools/list", {})) as { tools?: McpToolInfo[] };
    return res?.tools ?? [];
  }

  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<string> {
    const res = await this.request("tools/call", { name, arguments: args ?? {} }, signal);
    return contentText(res as Parameters<typeof contentText>[0]);
  }

  /** Best-effort session teardown; a remote that doesn't support DELETE just 405s. */
  close(): void {
    if (!this.sessionId) return;
    fetch(expandEnv(this.spec.url), { method: "DELETE", headers: this.headers() }).catch(() => {});
  }

  private headers(): Record<string, string> {
    const custom: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.spec.headers ?? {})) custom[k] = expandEnv(v);
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.sessionId !== null ? { "mcp-session-id": this.sessionId } : {}),
      ...(this.initialized ? { "mcp-protocol-version": PROTOCOL_VERSION } : {}),
      ...custom,
    };
  }

  private async post(body: unknown, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 30_000);
    let res: Response;
    try {
      res = await fetch(expandEnv(this.spec.url), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (e) {
      throw new Error(
        `mcp server '${this.name}': unreachable (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    return res;
  }

  private async notify(method: string, params: unknown): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params }).catch(() => {});
  }

  private async request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params }, signal);
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`mcp server '${this.name}': HTTP ${res.status}${detail ? ` — ${detail}` : ""}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const msg = contentType.includes("text/event-stream")
      ? this.responseFromSse(await res.text(), id)
      : ((await res.json().catch(() => null)) as JsonRpcResponse | null);
    if (!msg) throw new Error(`mcp server '${this.name}': no JSON-RPC response to ${method}`);
    if (msg.error) throw new Error(`mcp server '${this.name}': ${msg.error.message}`);
    return msg.result;
  }

  /** A streamable-HTTP server may answer as an SSE stream; the response to our
   *  request is the event whose id matches. Everything else (progress
   *  notifications, server requests) is ignored. */
  private responseFromSse(body: string, id: number): JsonRpcResponse | null {
    for (const chunk of body.split(/\n\n/)) {
      const data = chunk
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      if (!data) continue;
      try {
        const msg = JSON.parse(data) as JsonRpcResponse;
        if (msg.id === id) return msg;
      } catch {
        // non-JSON SSE comment/heartbeat — skip
      }
    }
    return null;
  }
}
