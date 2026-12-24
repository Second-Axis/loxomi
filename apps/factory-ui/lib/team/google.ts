// Sign in with Google in the person's own browser, for an installed app: authorization code with PKCE and state, back to a
// random port on this Mac that listens for this one answer. LM.app never sees a password, and the page never sees a token.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type GoogleClient = { id: string; secret?: string };
export type Signin = { idToken: string; email: string; sub: string; expiresAt: number; refreshToken?: string };
type Endpoints = { auth: string; token: string };
const GOOGLE: Endpoints = { auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" };
/** Tests put a stand-in on this Mac here. LM.app passes it on only in a test run, and nothing but this Mac is accepted. */
function endpoints(): Endpoints {
  try {
    const e = JSON.parse(process.env.LM_TEAMS_GOOGLE ?? "") as Endpoints;
    if ([e.auth, e.token].every(u => /^http:\/\/127\.0\.0\.1:\d+\//.test(u))) return e;
  } catch { /* the usual case */ }
  return GOOGLE;
}

/** ended: Google no longer honors this sign-in, so the person has to sign in again. Otherwise it may work later. */
export class GoogleError extends Error {
  constructor(message: string, public code: "cancelled" | "expired" | "ended" | "unreachable" | "refused") { super(message); }
}

export const WAIT_MS = 10 * 60_000;
const b64 = (bytes: Buffer) => bytes.toString("base64url");

function read(idToken: unknown, client: GoogleClient): Omit<Signin, "refreshToken"> {
  // It came from Google's own address over TLS, so its signature isn't checked here. The relay and the connector check it.
  let c: Record<string, unknown> = {};
  try { c = JSON.parse(Buffer.from(String(idToken).split(".")[1]!, "base64url").toString("utf8")); } catch { /* refused below */ }
  if (typeof idToken !== "string" || c.aud !== client.id || typeof c.email !== "string" || c.email_verified !== true
    || typeof c.sub !== "string" || typeof c.exp !== "number") throw new GoogleError("Google's answer wasn't a sign-in LM can use.", "refused");
  return { idToken, email: c.email.toLowerCase(), sub: c.sub, expiresAt: c.exp * 1000 };
}

async function token(client: GoogleClient, more: Record<string, string>): Promise<Signin> {
  let res: Response, answer: { id_token?: unknown; refresh_token?: unknown; error?: unknown } | null;
  try {
    res = await fetch(endpoints().token, { method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), ...more }) });
    answer = await res.json().catch(() => null) as typeof answer;
  } catch { throw new GoogleError("Google can't be reached. Check this Mac's internet connection, then try again.", "unreachable"); }
  if (!res.ok) {
    if (answer?.error === "invalid_grant") throw new GoogleError("Your Google sign-in ended. Sign in with Google again.", "ended");
    if (res.status >= 500 || res.status === 429) throw new GoogleError("Google can't be reached right now. Try again in a moment.", "unreachable");
    throw new GoogleError("Google didn't accept the sign-in. Try again. If it keeps happening, tell the team's owner.", "refused");
  }
  return { ...read(answer?.id_token, client), ...(typeof answer?.refresh_token === "string" ? { refreshToken: answer.refresh_token } : {}) };
}
export const refresh = (client: GoogleClient, refreshToken: string) => token(client, { grant_type: "refresh_token", refresh_token: refreshToken });

const page = (title: string, text: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>:root{color-scheme:light dark}body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:26rem;margin:20vh auto 0;padding:0 1.5rem}
h1{font-size:1.375rem;margin:0 0 .5rem}p{margin:0}</style><h1>${title}</h1><p>${text}</p></html>`;

/** Starts listening, then gives Google's address to open. done settles once: with the sign-in, or with a GoogleError. */
export async function startSignin(client: GoogleClient, email: string, returned: () => void = () => {}) {
  const verifier = b64(randomBytes(32)), state = b64(randomBytes(24));
  let answer!: (code: string) => void, stop!: (e: GoogleError) => void;
  const code = new Promise<string>((yes, no) => { answer = yes; stop = no; });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, title: string, text: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
      res.end(page(title, text));
    };
    // Only this sign-in's own answer counts. Anything else on this Mac can ask too, and changes nothing.
    if (req.method !== "GET" || url.pathname !== "/" || url.searchParams.get("state") !== state) return send(404, "Nothing here", "This page belongs to a sign-in in LM.");
    const got = url.searchParams.get("code");
    if (got) { send(200, "Go back to LM", "Google is done. LM finishes signing you in. You can close this tab."); answer(got); }
    else {
      send(200, "You aren't signed in", "Go back to LM to try again. You can close this tab.");
      stop(url.searchParams.get("error") === "access_denied" ? new GoogleError("The Google sign-in was cancelled.", "cancelled")
        : new GoogleError("Google didn't accept the sign-in. Try again. If it keeps happening, tell the team's owner.", "refused"));
    }
    returned();
  });
  await new Promise<void>((yes, no) => { server.once("error", no); server.listen(0, "127.0.0.1", yes); });
  const redirect = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const timer = setTimeout(() => stop(new GoogleError("The Google sign-in took too long. Try again.", "expired")), WAIT_MS);
  const url = endpoints().auth + "?" + new URLSearchParams({ client_id: client.id, redirect_uri: redirect, response_type: "code", scope: "openid email",
    code_challenge: b64(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state,
    // consent: Google gives the token that keeps the person signed in only with it.
    access_type: "offline", prompt: "consent", login_hint: email });
  const done = code.finally(() => { clearTimeout(timer); server.close(); })
    .then(got => token(client, { grant_type: "authorization_code", code: got, code_verifier: verifier, redirect_uri: redirect }));
  done.catch(() => {}); // whoever asks for the step hears it
  return { url, done, cancel: () => stop(new GoogleError("The Google sign-in was cancelled.", "cancelled")) };
}
