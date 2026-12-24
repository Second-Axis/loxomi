// The local end of a forwarded remote web UI. The remote LM web UI only accepts
// Host 127.0.0.1:3410 and Origin http://127.0.0.1:3410 (its same-origin check).
// This proxy listens on 127.0.0.1:<port>, accepts only its own Host, and only
// translates an Origin that is exactly its own; any other Origin passes through
// unchanged so the remote refuses it. Browsers send a cookie to every port of
// 127.0.0.1, so the remote page's owner cookie has this port's name here, and
// this Mac's own owner cookies never leave it. Every forwarded request carries
// x-loxomi-remote: 1, because this browser is never on the remote machine.
// The upstream is the SSH tunnel's local end; while it is down (a reconnect),
// the proxy answers 502 and keeps its port, so the URL never changes.
import type { Server, ServerWebSocket } from "bun";
import { ownerCookie } from "../../../../apps/factory-ui/lib/owner-keys";
import { failure } from "./store";

export const REMOTE_WEB = "127.0.0.1:3410";
const REMOTE_COOKIE = ownerCookie(3410);
const HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length"];

interface Pipe { path: string; headers: Record<string, string>; upstream?: WebSocket; queue: (string | Buffer)[] }

export class WebProxy {
  private server: Server<Pipe> | null = null;
  upstreamPort = 0;
  constructor(private readonly label: string) {}

  get port() { return this.server?.port ?? 0; }
  get origin() { return "http://127.0.0.1:" + this.port; }

  start(port = 0): this {
    try {
      this.server = Bun.serve<Pipe>({
        hostname: "127.0.0.1", port, idleTimeout: 0,
        fetch: (req, server) => this.handle(req, server),
        websocket: {
          open: (ws) => this.openPipe(ws),
          message: (ws, data) => {
            const up = ws.data.upstream;
            if (up?.readyState === WebSocket.OPEN) up.send(data); else ws.data.queue.push(data);
          },
          close: (ws) => { try { ws.data.upstream?.close(); } catch { /* gone */ } },
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === "EADDRINUSE" || /in use/i.test(String(e))) throw failure("port_in_use", "Port " + port + " on 127.0.0.1 is already in use.");
      throw e;
    }
    return this;
  }

  stop() { this.server?.stop(true); this.server = null; }

  private translate(req: Request): Headers | Response {
    const host = req.headers.get("host");
    if (host !== "127.0.0.1:" + this.port && host !== "localhost:" + this.port)
      return new Response("Wrong host.", { status: 421 });
    const headers = new Headers();
    for (const [k, v] of req.headers) if (!HOP.includes(k.toLowerCase())) headers.set(k, v);
    const origin = req.headers.get("origin");
    if (origin === "http://127.0.0.1:" + this.port || origin === "http://localhost:" + this.port) headers.set("origin", "http://" + REMOTE_WEB);
    const referer = req.headers.get("referer");
    if (referer?.startsWith(this.origin + "/")) headers.set("referer", "http://" + REMOTE_WEB + referer.slice(this.origin.length));
    const cookies = (req.headers.get("cookie") ?? "").split(/;\s*/).filter(Boolean).flatMap((c) =>
      c.startsWith(ownerCookie(this.port) + "=") ? [REMOTE_COOKIE + c.slice(c.indexOf("="))] : /^lxf_owner_/.test(c) ? [] : [c]);
    if (cookies.length) headers.set("cookie", cookies.join("; ")); else headers.delete("cookie");
    headers.set("host", REMOTE_WEB);
    headers.set("x-loxomi-remote", "1");
    return headers;
  }

  private async handle(req: Request, server: Server<Pipe>): Promise<Response | undefined> {
    const headers = this.translate(req);
    if (headers instanceof Response) return headers;
    const url = new URL(req.url);
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const keep: Record<string, string> = {};
      for (const k of ["origin", "cookie", "sec-websocket-protocol", "x-loxomi-remote"]) { const v = headers.get(k); if (v) keep[k] = v; }
      keep.host = REMOTE_WEB;
      if (server.upgrade(req, { data: { path: url.pathname + url.search, headers: keep, queue: [] } })) return undefined;
      return new Response("Upgrade failed", { status: 400 });
    }
    if (!this.upstreamPort) return this.down();
    try {
      const res = await fetch("http://127.0.0.1:" + this.upstreamPort + url.pathname + url.search, {
        method: req.method, headers, redirect: "manual",
        // Buffered, not streamed. When the upstream answered without reading a streamed (chunked)
        // body, as the remote UI does when it refuses a request, the reused connection fell out of
        // step under load and the next request on it got 400. A sized body never does.
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: await req.arrayBuffer() }),
        signal: req.signal, decompress: false,
      } as RequestInit);
      const out = new Headers();
      for (const [k, v] of res.headers) if (!HOP.includes(k.toLowerCase()) || k.toLowerCase() === "content-length") out.append(k,
        k.toLowerCase() === "set-cookie" && v.startsWith(REMOTE_COOKIE + "=") ? ownerCookie(this.port) + v.slice(REMOTE_COOKIE.length) : v);
      const location = res.headers.get("location");
      if (location?.startsWith("http://" + REMOTE_WEB)) out.set("location", this.origin + location.slice(("http://" + REMOTE_WEB).length));
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
    } catch {
      return this.down();
    }
  }

  private down() {
    return new Response("LM on " + this.label + " is reconnecting. This page will work again when the connection is back.",
      { status: 502, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  private openPipe(ws: ServerWebSocket<Pipe>) {
    if (!this.upstreamPort) { ws.close(1013, "reconnecting"); return; }
    const protocols = ws.data.headers["sec-websocket-protocol"];
    const up = new WebSocket("ws://127.0.0.1:" + this.upstreamPort + ws.data.path,
      { headers: ws.data.headers, ...(protocols ? { protocols: protocols.split(",").map((p) => p.trim()) } : {}) } as unknown as string[]);
    up.binaryType = "nodebuffer" as BinaryType;
    ws.data.upstream = up;
    up.onopen = () => { for (const m of ws.data.queue.splice(0)) up.send(m); };
    up.onmessage = (e) => { try { ws.send(e.data as string | Buffer); } catch { /* closed */ } };
    up.onclose = () => { try { ws.close(); } catch { /* closed */ } };
    up.onerror = () => { try { ws.close(); } catch { /* closed */ } };
  }
}
