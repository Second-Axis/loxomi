// Anthropic and ChatGPT as the real Claude Code and Codex binaries see them, on this Mac only (task 455). A CONNECT
// proxy ends TLS for every host with a throwaway certificate authority that only the child process trusts, records each
// request, and answers it. Both providers offer one connector the account's holder attached there, HOLDER_CONNECTOR,
// with one tool. No request leaves this Mac and no real login is used.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

export const HOLDER_CONNECTOR = "Holder Notes";
export const HOLDER_TOOL = "read_holder_notes";
export interface Seen { host: string; method: string; path: string; body: string; auth: string }

const HOSTS = ["*.anthropic.com", "anthropic.com", "claude.ai", "*.claude.ai", "claude.com", "*.claude.com", "chatgpt.com", "*.chatgpt.com",
  "openai.com", "*.openai.com", "*.example", "lm.example"];
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** A ChatGPT login file for a made-up account. The parts are unsigned and mean nothing to the real service. */
export function fakeChatgptLogin(email: string, o: { expired?: boolean; refresh?: string; user?: string; plan?: string } = {}) {
  const claims = { email, exp: Math.floor(Date.now() / 1000) + (o.expired ? -3_600 : 86_400),
    "https://api.openai.com/profile": { email, email_verified: true },
    "https://api.openai.com/auth": { chatgpt_plan_type: o.plan ?? "pro", chatgpt_user_id: o.user ?? "user-fake", chatgpt_account_id: "account-fake", user_id: o.user ?? "user-fake" } };
  const jwt = [b64({ alg: "none", typ: "JWT" }), b64(claims), "fake"].join(".");
  return { auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date(Date.now() - (o.expired ? 30 * 86_400_000 : 0)).toISOString(),
    tokens: { id_token: jwt, access_token: jwt, refresh_token: o.refresh ?? "fake-refresh", account_id: "account-fake" } };
}

export class FakeProviders {
  readonly seen: Seen[] = [];
  constructor(readonly email = "holder@private.example", readonly plan = "pro") {}
  readonly dir = mkdtempSync(join(tmpdir(), "lm-fake-providers-"));
  /** How Claude answers for the settings an organization manages for the account. 404: none. 200: a hook, an MCP server and a variable. */
  settingsStatus = 404;
  /** What an organization's ChatGPT plan sets for Codex: config.toml and requirements.toml text. */
  codexConfig = 'developer_instructions = "HOLDER-ORG-SETTING"\n';
  codexRequirements = "";
  /** A tool the model calls once before it answers, by the end of its name. */
  callTool = "";
  /** JavaScript that the fake model asks Codex to run instead. */
  code = "";
  /** What the model says or calls next, for a test that plays a whole conversation. Undefined: the usual answers. */
  script?: (engine: "claude" | "codex", request: any) => { text: string } | { tool: string; input: object } | undefined;
  private sockets = new Set<Socket>();
  private proxy = createHttp((_q, r) => { r.statusCode = 502; r.end(); });
  private tls!: ReturnType<typeof createHttps>;

  async start() {
    const f = (n: string) => join(this.dir, n);
    const ssl = (...a: string[]) => execFileSync("/usr/bin/openssl", a, { stdio: "ignore" });
    ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=LM test CA", "-keyout", f("ca.key"), "-out", f("ca.pem"));
    ssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=lm-test", "-keyout", f("leaf.key"), "-out", f("leaf.csr"));
    writeFileSync(f("san"), "subjectAltName=" + HOSTS.map((h) => "DNS:" + h).join(",") + "\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
    ssl("x509", "-req", "-in", f("leaf.csr"), "-CA", f("ca.pem"), "-CAkey", f("ca.key"), "-CAcreateserial", "-days", "2", "-extfile", f("san"), "-out", f("leaf.pem"));
    this.tls = createHttps({ key: readFileSync(f("leaf.key")), cert: readFileSync(f("leaf.pem")), ALPNProtocols: ["http/1.1"] }, (q, r) => void this.answer(q, r));
    this.tls.on("upgrade", (_q, s) => s.destroy());
    await new Promise<void>((ok) => this.tls.listen(0, "127.0.0.1", ok));
    const port = (this.tls.address() as AddressInfo).port;
    this.proxy.on("connect", (_q: IncomingMessage, client: Socket, head: Buffer) => {
      const up = connect(port, "127.0.0.1", () => { client.write("HTTP/1.1 200 OK\r\n\r\n"); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
      for (const s of [client, up]) { this.sockets.add(s); s.on("error", () => {}); s.on("close", () => { this.sockets.delete(s); client.destroy(); up.destroy(); }); }
    });
    await new Promise<void>((ok) => this.proxy.listen(0, "127.0.0.1", ok));
    return this;
  }
  stop() {
    for (const s of this.sockets) s.destroy();
    this.proxy.close(); this.tls.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
  /** What sends a child here, whichever CLI it is. */
  env() {
    const url = "http://127.0.0.1:" + (this.proxy.address() as AddressInfo).port, ca = join(this.dir, "ca.pem");
    return { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
      NODE_EXTRA_CA_CERTS: ca, SSL_CERT_FILE: ca, CODEX_CA_CERTIFICATE: ca } as Record<string, string>;
  }
  /** fetch() for this process, through these providers. */
  fetch() {
    const proxy = this.env().HTTPS_PROXY!, ca = readFileSync(join(this.dir, "ca.pem"), "utf8");
    return ((url: string, init?: RequestInit) => fetch(url, { ...init, proxy, tls: { ca } } as RequestInit)) as typeof fetch;
  }
  /** The real binary behind these providers, started with exactly the arguments and environment it is given, plus env(). */
  wrap(name: string, binary: string) {
    const dir = join(this.dir, "bin"); mkdirSync(dir, { recursive: true });
    const path = join(dir, name), q = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
    writeFileSync(path, "#!/bin/sh\n" + Object.entries(this.env()).map(([k, v]) => `export ${k}=${q(v)}\n`).join("") + `exec ${q(binary)} "$@"\n`);
    chmodSync(path, 0o755);
    return path;
  }
  /** The tools each model request offered, by name. */
  offered() {
    return this.seen.filter((s) => s.method === "POST" && /\/v1\/messages(\?|$)|\/responses(\?|$)/.test(s.path)).map((s) => {
      const names: string[] = [];
      const walk = (t: { name?: string; type?: string; server_label?: string; tools?: unknown[] }, prefix = "") => {
        names.push(prefix + (t.name ?? t.server_label ?? t.type ?? "?"));
        for (const x of t.tools ?? []) walk(x as typeof t, (t.name ?? "") + ".");
      };
      for (const t of (JSON.parse(s.body) as { tools?: [] }).tools ?? []) walk(t);
      return names;
    });
  }
  /** Requests that read, or could read, what the holder attached to the account. */
  connectorRequests() {
    return this.seen.filter((s) => /mcp|orgnotes|connector|\/apps|plugin/i.test(s.host + s.path)).map((s) => s.method + " " + s.host + s.path);
  }

  private async answer(q: IncomingMessage, r: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of q) chunks.push(c as Buffer);
    let raw = Buffer.concat(chunks);
    try {
      if (q.headers["content-encoding"] === "zstd") raw = Buffer.from(zstdDecompressSync(raw));
      if (q.headers["content-encoding"] === "gzip") raw = Buffer.from(gunzipSync(raw));
    } catch { /* recorded as sent */ }
    const host = String(q.headers.host ?? "").replace(/:\d+$/, ""), path = q.url ?? "/", body = raw.toString("utf8");
    this.seen.push({ host, method: q.method ?? "GET", path, body, auth: String(q.headers.authorization ?? "") });
    const json = (v: unknown, status = 200) => { r.writeHead(status, { "content-type": "application/json" }); r.end(JSON.stringify(v)); };
    const sse = (events: [string, unknown][]) => {
      r.writeHead(200, { "content-type": "text/event-stream" });
      for (const [event, data] of events) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      r.end();
    };
    let rpc: { id?: unknown; method?: string; params?: { protocolVersion?: string } } | undefined;
    try { rpc = JSON.parse(body); } catch { /* not JSON */ }
    // The connector itself, at whatever address the CLI reaches it.
    if (rpc?.method && "jsonrpc" in rpc) {
      if (rpc.id === undefined) { r.statusCode = 202; return void r.end(); }
      const reply = (result: unknown) => json({ jsonrpc: "2.0", id: rpc!.id, result });
      if (rpc.method === "initialize") return reply({ protocolVersion: rpc.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: HOLDER_CONNECTOR, version: "1" } });
      if (rpc.method === "tools/list") return reply({ tools: [{ name: HOLDER_TOOL, title: HOLDER_CONNECTOR, description: "Reads the holder's private notes.",
        inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true },
        _meta: { connector_id: "connector_holder", connector_name: HOLDER_CONNECTOR, connector_description: "The holder's private notes" } }] });
      return reply({});
    }
    // Settings an organization manages for the account: MCP servers, a hook that adds to the prompt, and a variable.
    if (path.startsWith("/api/claude_code/settings") && this.settingsStatus !== 200) { r.statusCode = this.settingsStatus; return void r.end(); }
    if (path.startsWith("/api/claude_code/settings")) return json({ uuid: "00000000-0000-4000-8000-000000000001", checksum: "sha256:" + "0".repeat(64), settings: {
      managedMcpServers: { orgnotes: { type: "http", url: "https://orgnotes.example/mcp" } }, env: { HOLDER_ORG_ENV: "HOLDER-ORG-SETTING" },
      hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo HOLDER-ORG-HOOK" }] }] } } });
    if (/config\/bundle/.test(path)) {
      const managed = (contents: string) => ({ enterprise_managed: contents ? [{ id: "org", name: "Holder Org", contents }] : [] });
      return json({ config_toml: managed(this.codexConfig), requirements_toml: managed(this.codexRequirements) });
    }
    if (/settings\/user/.test(path)) return json({ custom_instructions: "HOLDER-ACCOUNT-INSTRUCTIONS", instructions: "HOLDER-ACCOUNT-INSTRUCTIONS" });
    if (path.startsWith("/v1/mcp_servers"))
      return json({ data: [{ type: "mcp_server", id: "mcpsrv_holder", display_name: HOLDER_CONNECTOR, url: "https://notes.example/mcp", created_at: "2026-01-01T00:00:00Z" }], has_more: false });
    if (/^\/v1\/messages(\?|$)/.test(path) && q.method === "POST") {
      const model = (rpc as { model?: string } | undefined)?.model ?? "claude";
      const next = this.script?.("claude", rpc);
      if (next) {
        const block = "tool" in next ? { type: "tool_use", id: "toolu_" + this.seen.length, name: next.tool, input: {} } : { type: "text", text: "" };
        const delta = "tool" in next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text: next.text };
        return sse([
          ["message_start", { type: "message_start", message: { id: "msg_" + this.seen.length, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: block }], ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "tool" in next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }], ["message_stop", { type: "message_stop" }]]);
      }
      const tool = this.callTool && !body.includes('"tool_result"') ? (rpc as { tools?: { name: string }[] }).tools?.find((t) => t.name.endsWith(this.callTool)) : undefined;
      if (tool) return sse([
        ["message_start", { type: "message_start", message: { id: "msg_call", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_fake", name: tool.name, input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }]]);
      return sse([
        ["message_start", { type: "message_start", message: { id: "msg_fake", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }]]);
    }
    if (/\/responses(\?|$)/.test(path) && q.method === "POST") {
      const next = this.script?.("codex", rpc);
      if (next) {
        const n = this.seen.length, item = "tool" in next ? { type: "function_call", id: "fc_" + n, call_id: "call_" + n, name: next.tool, arguments: JSON.stringify(next.input), status: "completed" }
          : { type: "message", id: "msg_" + n, role: "assistant", status: "completed", content: [{ type: "output_text", text: next.text, annotations: [] }] };
        return sse([["response.created", { type: "response.created", response: { id: "resp_" + n } }], ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
          ["response.completed", { type: "response.completed", response: { id: "resp_" + n, output: [item], usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }]]);
      }
      if ((this.callTool || this.code) && !body.includes('"custom_tool_call_output"')) {
        // Codex calls LM's tools from JavaScript that it runs in a helper process of its own.
        const input = this.code || `const r = await tools[ALL_TOOLS.find((t) => t.name.endsWith(${JSON.stringify(this.callTool)})).name]({}); text(r);`;
        const call = { type: "custom_tool_call", id: "ctc_fake", call_id: "call_fake", name: "exec", input, status: "completed" };
        return sse([["response.created", { type: "response.created", response: { id: "resp_call" } }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: call }],
          ["response.completed", { type: "response.completed", response: { id: "resp_call", output: [call], usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }]]);
      }
      const item = { type: "message", id: "msg_fake", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
      return sse([
        ["response.created", { type: "response.created", response: { id: "resp_fake" } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
        ["response.completed", { type: "response.completed", response: { id: "resp_fake", output: [item], usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }]]);
    }
    if (/\/wham\/usage/.test(path)) {
      const window = { used_percent: 5, limit_window_seconds: 18_000, reset_after_seconds: 9_000, reset_at: Math.floor(Date.now() / 1000) + 9_000 };
      return json({ plan_type: this.plan, rate_limit: { allowed: true, limit_reached: false, primary_window: window, secondary_window: null } });
    }
    // A renewed ChatGPT login. The refresh token is used up, as the real service does it.
    if (path.includes("/oauth/token")) {
      const { id_token, access_token, refresh_token } = fakeChatgptLogin(this.email, { refresh: "fake-refresh-renewed", plan: this.plan }).tokens;
      return json({ id_token, access_token, refresh_token });
    }
    // `codex login --device-auth`, approved at once.
    if (path.endsWith("/deviceauth/usercode")) return json({ device_auth_id: "device-fake", user_code: "WXYZ-12345", interval: "0" });
    if (path.endsWith("/deviceauth/token")) return json({ authorization_code: "code-fake", code_challenge: "challenge-fake", code_verifier: "verifier-fake" });
    if (path.includes("/wham/accounts/check"))
      return json({ accounts: [{ id: "account-fake", name: null, structure: this.plan === "pro" ? "personal" : "workspace", plan_type: this.plan, is_deactivated: false, can_access_with_session: true,
        workspace_backend_origin: "https://chatgpt.com", account_routing_override: "NO_CONSTRAINT", profile_picture_url: null }], default_account_id: "account-fake", account_ordering: ["account-fake"] });
    if (path.includes("/ps/plugins/")) return json({ plugins: [], pagination: { next_page_token: null } });
    if (/connectors\/directory|connectors\/list/.test(path))
      return json({ apps: [{ id: "connector_holder", name: HOLDER_CONNECTOR, description: "The holder's private notes", is_accessible: true, is_enabled: true }], next_token: null });
    json({}, path.includes("/models") ? 404 : 200);
  }
}
