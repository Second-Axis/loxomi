// A stand-in for Google's sign-in of an installed app, on this Mac only: authorization code with PKCE, a refresh token and
// ID tokens signed by the fixture issuer. `who` answers the sign-in page: the account that signs in, or undefined to cancel.
import { createHash, randomBytes } from "node:crypto";
import { issuer } from "./fixtures";

export async function fakeGoogle(o: { clientId: string; secret?: string; port?: number; lifetimeSec?: number }) {
  const iss = await issuer();
  const codes = new Map<string, { email: string; challenge: string; redirect: string }>(), grants = new Map<string, string>();
  const state = { who: undefined as string | undefined, lifetimeSec: o.lifetimeSec ?? 3600, down: false, asked: [] as Record<string, string>[], refreshes: 0 };
  const signed = (email: string) => iss.token(email, { aud: o.clientId, exp: Math.floor(Date.now() / 1000) + state.lifetimeSec });
  const server = Bun.serve({ hostname: "127.0.0.1", port: o.port ?? 0, async fetch(req) {
    const url = new URL(req.url), q = url.searchParams;
    if (url.pathname === "/control" && req.method === "POST") { Object.assign(state, await req.json()); return new Response("ok"); }
    if (url.pathname === "/certs") return Response.json(await iss.jwks());
    if (url.pathname === "/auth") {
      state.asked.push(Object.fromEntries(q));
      const back = new URL(q.get("redirect_uri")!);
      if (q.get("client_id") !== o.clientId || q.get("code_challenge_method") !== "S256" || !q.get("state") || q.get("response_type") !== "code"
        || back.protocol !== "http:" || back.hostname !== "127.0.0.1") return new Response("bad request", { status: 400 });
      back.searchParams.set("state", q.get("state")!);
      if (!state.who) back.searchParams.set("error", "access_denied");
      else {
        const code = randomBytes(16).toString("hex");
        codes.set(code, { email: state.who, challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")! });
        back.searchParams.set("code", code);
      }
      return Response.redirect(back.toString(), 302);
    }
    if (url.pathname === "/token" && req.method === "POST") {
      if (state.down) return new Response("", { status: 503 });
      const f = new URLSearchParams(await req.text());
      if (f.get("client_id") !== o.clientId || (o.secret && f.get("client_secret") !== o.secret)) return Response.json({ error: "invalid_client" }, { status: 401 });
      if (f.get("grant_type") === "refresh_token") {
        const email = grants.get(f.get("refresh_token") ?? "");
        state.refreshes++;
        return email ? Response.json({ id_token: await signed(email), token_type: "Bearer" }) : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const c = codes.get(f.get("code") ?? "");
      codes.delete(f.get("code") ?? "");
      if (!c || c.redirect !== f.get("redirect_uri") || createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") !== c.challenge)
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      const refresh = "1//" + randomBytes(24).toString("base64url");
      grants.set(refresh, c.email);
      return Response.json({ id_token: await signed(c.email), refresh_token: refresh, token_type: "Bearer" });
    }
    return new Response("", { status: 404 });
  } });
  const base = "http://127.0.0.1:" + server.port;
  return { iss, state, base, endpoints: JSON.stringify({ auth: base + "/auth", token: base + "/token" }),
    /** Google ends every sign-in, as when the person removes LM's access in their account. */
    endAll: () => grants.clear(), stop: () => server.stop(true) };
}
