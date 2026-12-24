// The built page, served by the relay itself (REMOTE_WEB_DIR). Files are read once at start and
// only those exact names are served, so no request path ever reaches the file system.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2",
};
/** The headers any static host should send with the page. Its full Content-Security-Policy is a <meta> tag from the build. */
export const PAGE_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-cache",
  // Google's sign-in window reports back to the page that opened it.
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
};

interface PageFile { type: string; etag: string; body: Uint8Array<ArrayBuffer>; gzip?: Uint8Array<ArrayBuffer> }
export type PageServer = (req: Request, path: string) => Response | null;

/** Loads a build-web output directory. Throws when it isn't one. */
export function loadPage(dir: string): PageServer {
  const files = new Map<string, PageFile>();
  let names: string[];
  try { names = readdirSync(dir); } catch { throw new Error("REMOTE_WEB_DIR " + dir + " can't be read"); }
  for (const name of names) {
    const type = TYPES[extname(name)];
    if (!type || name.startsWith(".") || !statSync(join(dir, name)).isFile()) continue;
    const body = new Uint8Array(readFileSync(join(dir, name)));
    const text = /^(?:text|image\/svg)/.test(type);
    files.set("/" + name, { type, body, etag: '"' + createHash("sha256").update(body).digest("hex").slice(0, 32) + '"',
      ...(text && body.length > 1024 ? { gzip: Bun.gzipSync(body) } : {}) });
  }
  for (const needed of ["/index.html", "/app.js", "/config.js"])
    if (!files.has(needed)) throw new Error("REMOTE_WEB_DIR " + dir + " has no " + needed.slice(1) + "; build the page first");
  files.set("/", files.get("/index.html")!);

  return (req, path) => {
    const f = files.get(path);
    if (!f || (req.method !== "GET" && req.method !== "HEAD")) return null;
    const headers: Record<string, string> = { ...PAGE_HEADERS, "Content-Type": f.type, ETag: f.etag, Vary: "Accept-Encoding" };
    if (req.headers.get("if-none-match")?.includes(f.etag)) return new Response(null, { status: 304, headers });
    const zip = f.gzip && /\bgzip\b/.test(req.headers.get("accept-encoding") ?? "");
    return new Response(req.method === "HEAD" ? null : zip ? f.gzip! : f.body, { headers: { ...headers, ...(zip ? { "Content-Encoding": "gzip" } : {}) } });
  };
}
