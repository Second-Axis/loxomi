// Relay configuration from the environment. Everything security-relevant is
// required: a missing or malformed value stops the relay at boot instead of
// letting it run open. No raw secret is accepted here; connectors are configured
// by the SHA-256 of their secret. Membership is NOT configured here: the host
// is the only membership store (backend v2).

export interface Workspace { id: string; name: string }
export interface ConnectorSpec { id: string; secretSha256: string; workspaces: Workspace[] }
export interface RelayConfig {
  /** The Google Workspace domain, or "" when sign-in is by invitation (REMOTE_SIGN_IN=invited). */
  domain: string;
  clientId: string;
  /** LM.app's own Google client, when the deployment has one. Its tokens pass the same checks as clientId's. */
  nativeClientId?: string;
  /** The page's origin. Browser requests from any other origin are refused. */
  allowedOrigin: string;
  /** More origins that serve the page (REMOTE_ALLOWED_ORIGIN may list several). Exact matches only. */
  moreOrigins?: string[];
  connectors: ConnectorSpec[];
  host: string;
  port: number;
  /** More addresses to listen on, same port (REMOTE_HOST may list several). */
  moreHosts?: string[];
  /** The built page's directory. When set, the relay serves the page itself, so page and relay are one origin. */
  webDir?: string;
  /** This deployment's public address, a bare origin. Outside agents connect to <publicUrl>/mcp. Unset: no MCP address. */
  publicUrl?: string;
}

export class ConfigError extends Error {}

export function relayConfig(env: Record<string, string | undefined>, o: { allowInsecureOrigin?: boolean } = {}): RelayConfig {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new ConfigError(`${k} is required`);
    return v;
  };
  const invited = env.REMOTE_SIGN_IN?.trim() || "";
  if (invited && invited !== "invited") throw new ConfigError('REMOTE_SIGN_IN must be "invited" or unset');
  // No domain is a choice, never an omission: without REMOTE_SIGN_IN=invited a missing domain refuses to start.
  if (!invited && !env.REMOTE_WORKSPACE_DOMAIN?.trim()) throw new ConfigError("REMOTE_WORKSPACE_DOMAIN is required (or REMOTE_SIGN_IN=invited, for sign-in without a Google Workspace domain)");
  if (invited && env.REMOTE_WORKSPACE_DOMAIN?.trim()) throw new ConfigError("set REMOTE_WORKSPACE_DOMAIN or REMOTE_SIGN_IN=invited, not both");
  const domain = invited ? "" : need("REMOTE_WORKSPACE_DOMAIN").toLowerCase();
  if (domain && !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) throw new ConfigError("REMOTE_WORKSPACE_DOMAIN must be a bare domain");
  const clientId = need("REMOTE_GOOGLE_CLIENT_ID");
  if (!/^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new ConfigError("REMOTE_GOOGLE_CLIENT_ID must be a Google OAuth web client id");
  const nativeClientId = env.REMOTE_GOOGLE_NATIVE_CLIENT_ID?.trim();
  if (nativeClientId && (!/^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/.test(nativeClientId) || nativeClientId === clientId))
    throw new ConfigError("REMOTE_GOOGLE_NATIVE_CLIENT_ID must be a Google OAuth client id other than REMOTE_GOOGLE_CLIENT_ID");
  const [allowedOrigin = "", ...moreOrigins] = need("REMOTE_ALLOWED_ORIGIN").split(",").map(entry => entry.trim());
  for (const entry of [allowedOrigin, ...moreOrigins]) {
    let origin: URL;
    try { origin = new URL(entry); } catch { throw new ConfigError("REMOTE_ALLOWED_ORIGIN must be an origin, or several separated by commas"); }
    if (origin.origin !== entry || entry.includes("*")) throw new ConfigError("REMOTE_ALLOWED_ORIGIN must be a bare origin (no path)");
    if (origin.protocol !== "https:" && !o.allowInsecureOrigin) throw new ConfigError("REMOTE_ALLOWED_ORIGIN must be https");
  }
  const webDir = env.REMOTE_WEB_DIR?.trim();
  // A relay that serves the page itself has the page's address. Any other has to be told its own.
  const publicUrl = env.REMOTE_PUBLIC_URL?.trim() || (webDir ? allowedOrigin : "");
  if (publicUrl) {
    let own: URL;
    try { own = new URL(publicUrl); } catch { throw new ConfigError("REMOTE_PUBLIC_URL must be this relay's own address, such as https://relay.example.com"); }
    if (own.origin !== publicUrl || (own.protocol !== "https:" && !o.allowInsecureOrigin)) throw new ConfigError("REMOTE_PUBLIC_URL must be a bare https origin (no path)");
  }
  let connectors: ConnectorSpec[];
  try { connectors = JSON.parse(need("REMOTE_CONNECTORS")); } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError("REMOTE_CONNECTORS must be JSON");
  }
  if (!Array.isArray(connectors) || connectors.length === 0) throw new ConfigError("REMOTE_CONNECTORS must list at least one connector");
  const ids = new Set<string>(), spaces = new Set<string>();
  for (const c of connectors) {
    if (!c || typeof c.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(c.id) || ids.has(c.id)) throw new ConfigError("connector id invalid or duplicated");
    if (typeof c.secretSha256 !== "string" || !/^[0-9a-f]{64}$/.test(c.secretSha256)) throw new ConfigError(`connector ${c.id}: secretSha256 must be exactly 64 lowercase hex chars (never the raw secret)`);
    if (!Array.isArray(c.workspaces) || c.workspaces.length === 0) throw new ConfigError(`connector ${c.id}: workspaces required`);
    for (const w of c.workspaces) {
      if (!w || typeof w.id !== "string" || !/^[0-9a-f]{64}$/.test(w.id) || spaces.has(w.id)) throw new ConfigError(`connector ${c.id}: workspace id must be a unique 64-hex workspace id`);
      if (typeof w.name !== "string" || !w.name.trim() || w.name.length > 80) throw new ConfigError(`connector ${c.id}: workspace name required`);
      spaces.add(w.id);
    }
    ids.add(c.id);
  }
  const port = Number(env.PORT ?? "8787");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT invalid");
  const [host = "127.0.0.1", ...moreHosts] = (env.REMOTE_HOST ?? "").split(",").map(h => h.trim()).filter(Boolean);
  if (moreHosts.length && port === 0) throw new ConfigError("PORT must be fixed when REMOTE_HOST lists several addresses");
  return { domain, clientId, ...(nativeClientId ? { nativeClientId } : {}), allowedOrigin, connectors, host, port, ...(moreOrigins.length ? { moreOrigins } : {}), ...(moreHosts.length ? { moreHosts } : {}), ...(webDir ? { webDir } : {}), ...(publicUrl ? { publicUrl } : {}) };
}
