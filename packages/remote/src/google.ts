// Google Sign-In ID token verification without dependencies (WebCrypto RS256).
// Accepts a token only when every check passes:
//   - RS256 signature by a key in Google's JWKS (kid match)
//   - iss is accounts.google.com, aud is our OAuth client id, or the deployment's second one for LM.app if it set one
//   - exp in the future, iat not in the future (60 s skew)
//   - email_verified === true
//   - hd claim equals the configured Workspace domain AND the email's domain
//     equals it too (hd alone is absent for consumer accounts; email alone
//     could be an alias on another tenant)
// With no Workspace domain (domain: "") the last check is skipped: any verified
// Google account passes here, and invited.ts then admits only the owner and teammates.

export const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);

/** exp: the verified token's own expiry, in epoch seconds. Custom verifiers may omit it; owner streams then end at the first check. */
export interface Identity { email: string; sub: string; hd: string; exp?: number }
export class AuthError extends Error {}
/** A real Google account that nobody invited (invited.ts). Answered with 403, so the page can say why. */
export class NotInvited extends AuthError {}

type Jwk = JsonWebKey & { kid?: string };
export type FetchJwks = () => Promise<{ keys: Jwk[] }>;

const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), c => c.charCodeAt(0));
const json = (s: string) => JSON.parse(new TextDecoder().decode(b64(s)));

export interface VerifierOpts {
  clientId: string;
  /** The deployment's Google client for LM.app (type "Desktop app"). Unset: only clientId's tokens pass. Every other check is the same for both. */
  nativeClientId?: string | undefined;
  /** The Google Workspace domain, or "" for none. */
  domain: string;
  fetchJwks?: FetchJwks;
  now?: () => number;
}

export function googleVerifier(o: VerifierOpts) {
  if (!o.clientId || typeof o.domain !== "string") throw new Error("google: clientId and domain are required");
  const domain = o.domain.toLowerCase();
  const accepted: unknown[] = [o.clientId, ...(o.nativeClientId ? [o.nativeClientId] : [])];
  const now = o.now ?? Date.now;
  const fetchJwks: FetchJwks = o.fetchJwks ?? (async () => {
    const r = await fetch(GOOGLE_JWKS, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error("jwks " + r.status);
    return r.json() as Promise<{ keys: Jwk[] }>;
  });
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = 0;

  async function key(kid: string): Promise<CryptoKey> {
    const stale = now() - fetchedAt > 3_600_000;
    // Unknown kid: refresh at most once a minute (key rotation without a hammer).
    if (stale || (!keys.has(kid) && now() - fetchedAt > 60_000)) {
      const { keys: list } = await fetchJwks();
      const next = new Map<string, CryptoKey>();
      for (const k of list) {
        if (!k.kid || k.kty !== "RSA") continue;
        next.set(k.kid, await crypto.subtle.importKey("jwk", { kty: k.kty, n: k.n, e: k.e } as JsonWebKey, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      }
      keys = next;
      fetchedAt = now();
    }
    const k = keys.get(kid);
    if (!k) throw new AuthError("unknown signing key");
    return k;
  }

  return async function verify(token: string): Promise<Identity> {
    if (typeof token !== "string" || token.length > 8192) throw new AuthError("malformed token");
    const parts = token.split(".");
    if (parts.length !== 3) throw new AuthError("malformed token");
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string }, claims: Record<string, unknown>;
    try { header = json(h); claims = json(p); } catch { throw new AuthError("malformed token"); }
    if (header.alg !== "RS256" || typeof header.kid !== "string") throw new AuthError("unsupported algorithm");
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", await key(header.kid), b64(s), new TextEncoder().encode(h + "." + p));
    if (!ok) throw new AuthError("bad signature");
    const t = Math.floor(now() / 1000);
    if (!ISSUERS.has(String(claims.iss))) throw new AuthError("wrong issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.some(a => accepted.includes(a))) throw new AuthError("wrong audience");
    if (typeof claims.exp !== "number" || claims.exp <= t - 60) throw new AuthError("expired");
    if (typeof claims.iat === "number" && claims.iat > t + 60) throw new AuthError("issued in the future");
    if (claims.email_verified !== true) throw new AuthError("email not verified");
    const email = String(claims.email ?? "").toLowerCase();
    const hd = typeof claims.hd === "string" ? claims.hd.toLowerCase() : "";
    if (domain && hd !== domain) throw new AuthError("outside the workspace");
    const [name, at, ...more] = email.split("@");
    if (!name || !at || more.length || (domain && at !== domain)) throw new AuthError(domain ? "outside the workspace" : "no email");
    if (typeof claims.sub !== "string" || !claims.sub) throw new AuthError("no subject");
    return { email, sub: claims.sub, hd, exp: claims.exp };
  };
}
