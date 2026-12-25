// The one "Sign in with Claude" (contract.ts, ClaudeLoginFlow): LM's own OAuth
// authorization-code grant with PKCE, so the login's refresh token belongs to
// LM's broker alone (store.ts).
//
// One login attempt has one state and one PKCE verifier, and offers two pages:
//   - `url`: returns to Claude's code page (CLAUDE_OAUTH.codeRedirectUri), which
//     shows a code the owner pastes into code(). Works from any browser.
//   - `localUrl`: only when the request came from this Mac's own browser. It
//     returns to a listener on 127.0.0.1 that lives only while the login waits.
// Whichever completes first wins; the other is refused. The verifier, state and
// pasted code stay in memory, are never logged and never returned.
import { createHash, randomBytes } from "node:crypto";
import {
  CLAUDE_LOGIN_TTL_MS, ClaudeSigninError, type ClaudeLoginFlow, type ClaudeLoginView, type ClaudeOAuthClient,
  type ClaudeSigninGrant, type ClaudeTokenResponse,
} from "./contract";
import { TOKEN_REQUEST_TIMEOUT_MS, type ClaudeSignins } from "./store";

const LABEL = /^[^\u0000-\u001f\u007f]{1,60}$/;
/** What the code page shows: printable ASCII, no spaces. Same rule as the page's sign-in dialog. */
const PASTED = /^[\x21-\x7e]{1,2048}$/;
const DONE_PAGE = "<!doctype html><meta charset=utf-8><title>Signed in</title><p>Signed in to Claude. You can close this tab.";
const FAIL_PAGE = "<!doctype html><meta charset=utf-8><title>Sign-in failed</title><p>The sign-in did not finish. Start it again in LM.";

type Attempt = {
  id: string; label: string; replace?: string; state: ClaudeLoginView["state"]; error?: ClaudeLoginView["error"];
  url: string; localUrl?: string; account?: string;
  verifier: string; oauthState: string; timer?: ReturnType<typeof setTimeout>;
  listener?: ReturnType<typeof Bun.serve>; busy: boolean;
};

export class ClaudeLogins implements ClaudeLoginFlow {
  private attempts = new Map<string, Attempt>();
  /** `save` (task 453) takes the grant instead of the store's add(): a teammate's sign-in is recorded for its holder first. */
  constructor(private signins: ClaudeSignins, private o: { ttlMs?: number; fetch?: typeof fetch;
    save?: (input: { label: string; grant: ClaudeSigninGrant; replace?: string }) => Promise<{ id: string }> } = {}) {}
  private get oauth(): ClaudeOAuthClient { return this.signins.oauth; }

  private page(redirect: string, challenge: string, state: string) {
    const u = new URL(this.oauth.authorizeUrl);
    u.searchParams.set("code", "true");
    u.searchParams.set("client_id", this.oauth.clientId);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("redirect_uri", redirect);
    u.searchParams.set("scope", this.oauth.scope);
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "S256");
    u.searchParams.set("state", state);
    return u.href;
  }

  async start(input: { label: string; replace?: string; local?: boolean }): Promise<ClaudeLoginView> {
    let label = typeof input.label === "string" ? input.label.trim() : "";
    if (input.replace !== undefined) {
      const prior = this.signins.get(input.replace);
      if (!prior) throw new ClaudeSigninError("not_found", "Claude sign-in not found.");
      label = prior.label;
    } else {
      if (!LABEL.test(label)) throw new ClaudeSigninError("invalid", "Name this sign-in (up to 60 characters).");
      if (this.signins.list().some((v) => v.label.toLowerCase() === label.toLowerCase()))
        throw new ClaudeSigninError("conflict", "A Claude sign-in with this name already exists.");
    }
    for (const a of this.attempts.values())
      if (a.state === "waiting") throw new ClaudeSigninError("conflict", "Finish or cancel the sign-in in progress first.");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const oauthState = randomBytes(32).toString("base64url");
    const a: Attempt = {
      id: "cl_" + randomBytes(8).toString("hex"), label, state: "waiting", verifier, oauthState, busy: false,
      url: this.page(this.oauth.codeRedirectUri, challenge, oauthState),
      ...(input.replace !== undefined ? { replace: input.replace } : {}),
    };
    if (input.local) {
      try {
        a.listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.callback(a, req) });
        a.localUrl = this.page("http://localhost:" + a.listener.port + "/callback", challenge, oauthState);
      } catch { /* no loopback page; the code page still works */ }
    }
    this.attempts.set(a.id, a);
    a.timer = setTimeout(() => this.end(a, "failed", "expired"), this.o.ttlMs ?? CLAUDE_LOGIN_TTL_MS);
    a.timer.unref?.();
    return this.view(a, !!input.local);
  }

  /** The loopback return. Only GET /callback with this login's state finishes it. */
  private async callback(a: Attempt, req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method !== "GET" || url.pathname !== "/callback") return new Response(null, { status: 404 });
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.get("state") !== a.oauthState || !PASTED.test(code))
      return new Response(FAIL_PAGE, { status: 400, headers: { "content-type": "text/html; charset=utf-8" } });
    await this.exchange(a, code, "http://localhost:" + a.listener!.port + "/callback").catch(() => {});
    const ok = a.state === "signed_in";
    return new Response(ok ? DONE_PAGE : FAIL_PAGE, { status: ok ? 200 : 400, headers: { "content-type": "text/html; charset=utf-8" } });
  }

  progress(id: string, local = false): ClaudeLoginView {
    const a = this.attempts.get(id);
    if (!a) throw new ClaudeSigninError("not_found", "Sign-in not found.");
    return this.view(a, local);
  }

  async code(id: string, pasted: string, local = false): Promise<ClaudeLoginView> {
    const a = this.attempts.get(id);
    if (!a) throw new ClaudeSigninError("not_found", "Sign-in not found.");
    if (a.state !== "waiting" || a.busy) throw new ClaudeSigninError("conflict", "This sign-in is not waiting for a code.");
    const text = typeof pasted === "string" ? pasted.trim() : "";
    if (!PASTED.test(text)) throw new ClaudeSigninError("invalid", "Paste the code the sign-in page showed.");
    const hash = text.indexOf("#");
    const code = hash < 0 ? text : text.slice(0, hash);
    if (!code || (hash >= 0 && text.slice(hash + 1) !== a.oauthState)) {
      this.end(a, "failed", "invalid_code");
      return this.view(a, local);
    }
    await this.exchange(a, code, this.oauth.codeRedirectUri);
    return this.view(a, local);
  }

  cancel(id: string, local = false): ClaudeLoginView {
    const a = this.attempts.get(id);
    if (!a) throw new ClaudeSigninError("not_found", "Sign-in not found.");
    if (a.state !== "waiting") throw new ClaudeSigninError("conflict", "This sign-in is no longer waiting.");
    this.end(a, "cancelled");
    return this.view(a, local);
  }

  /** Ends every waiting sign-in. One already exchanging its code is refused by `save` instead. */
  cancelAll() {
    for (const a of this.attempts.values()) this.end(a, "cancelled");
  }

  /** The authorization_code grant, then the hand-off to the store. Runs once per login. */
  private async exchange(a: Attempt, code: string, redirect: string) {
    if (a.state !== "waiting" || a.busy) return;
    a.busy = true;
    try {
      let res: Response;
      try {
        res = await (this.o.fetch ?? fetch)(this.oauth.tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ grant_type: "authorization_code", code, state: a.oauthState, client_id: this.oauth.clientId,
            redirect_uri: redirect, code_verifier: a.verifier }),
          signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
        });
      } catch {
        return this.end(a, "failed", "login_failed");
      }
      const body = await res.json().catch(() => null) as Partial<ClaudeTokenResponse> | null;
      if (!res.ok || !body || typeof body.access_token !== "string" || typeof body.refresh_token !== "string" ||
        typeof body.expires_in !== "number" || body.expires_in <= 0)
        return this.end(a, "failed", res.status === 400 ? "invalid_code" : "login_failed");
      // Cancelled, or its person removed, while the code was being exchanged: nothing is kept.
      if (a.state !== "waiting") return;
      const grant: ClaudeSigninGrant = {
        accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: Date.now() + body.expires_in * 1000,
        scopes: typeof body.scope === "string" ? body.scope.split(" ").filter(Boolean) : [],
        ...(body.account ? { account: { ...(body.account.uuid ? { uuid: body.account.uuid } : {}),
          ...(body.account.email_address ? { email: body.account.email_address } : {}) } } : {}),
        ...(body.organization ? { organization: body.organization } : {}),
      };
      try {
        const input = { label: a.label, grant, ...(a.replace !== undefined ? { replace: a.replace } : {}) };
        const saved = await (this.o.save ? this.o.save(input) : this.signins.add(input));
        a.account = saved.id;
        this.end(a, "signed_in");
        // Task 186: the row shows the plan's usage right away, not at the refresher's next due read.
        void this.signins.usage.poll(saved.id, { maxAgeMs: 0 });
      } catch (e) {
        this.end(a, "failed", e instanceof ClaudeSigninError && (e.code === "conflict" || e.code === "duplicate") ? e.code : "login_failed");
      }
    } finally {
      a.busy = false;
    }
  }

  private end(a: Attempt, state: Exclude<ClaudeLoginView["state"], "waiting">, error?: ClaudeLoginView["error"]) {
    if (a.state !== "waiting") return;
    a.state = state;
    if (error) a.error = error;
    clearTimeout(a.timer);
    a.verifier = "";
    a.oauthState = "";
    // Let the browser get its answer page before the listener goes.
    const listener = a.listener;
    if (listener) setTimeout(() => listener.stop(true), 1_000).unref?.();
  }

  private view(a: Attempt, local: boolean): ClaudeLoginView {
    return {
      id: a.id, label: a.label, state: a.state,
      ...(a.state === "waiting" ? { url: a.url, ...(local && a.localUrl ? { localUrl: a.localUrl } : {}) } : {}),
      ...(a.state === "failed" && a.error ? { error: a.error } : {}),
      ...(a.state === "signed_in" && a.account ? { account: a.account } : {}),
    };
  }
}
