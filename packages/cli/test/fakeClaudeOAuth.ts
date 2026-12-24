// A FAKE Claude OAuth server for the Claude sign-in fixtures (task 38). No real
// sign-in, browser, credential or Anthropic endpoint is ever involved. It
// behaves the way Anthropic documents its logins (troubleshoot-install, "not
// logged in or token expired"): every refresh rotates the refresh token, and a
// refresh token that is used a second time revokes the whole login (its
// family), access tokens included. Access tokens expire after `lifetimeMs`.
//
//   POST /v1/oauth/token   authorization_code (PKCE S256) and refresh_token grants
//   GET  /check            "Bearer <access token>" → 200 while valid, else 401
//   GET  /api/oauth/usage  Claude Code's plan usage endpoint (task 186): "Bearer <access token>" and
//                          "anthropic-beta: oauth-2025-04-20" → 200 with the account's usage body, else 401
//   approve(url)           the "browser": approves an authorize URL, returns code#state
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeOAuthClient } from "../src/claudeSignin/contract";

export const FAKE_CLIENT_ID = "fake-client-0000";
/** A usage body in the endpoint's shape (Agent SDK sdk.d.ts, SDKControlGetUsageResponse.rate_limits and
 *  SDKUsageReport.rate_limits.limits): the top-level windows and the server's limits[] rows. */
export const FAKE_USAGE = {
  five_hour: { utilization: 23, resets_at: "2099-01-01T05:00:00.000000+00:00" },
  seven_day: { utilization: 41, resets_at: "2099-01-05T17:00:00.000000+00:00" },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 12, resets_at: "2099-01-05T17:00:00.000000+00:00" },
  extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  limits: [
    { kind: "session", group: "session", percent: 23, resets_at: "2099-01-01T05:00:00.000000+00:00", scope: null, severity: "normal", is_active: true },
    { kind: "weekly_all", group: "weekly", percent: 41, resets_at: "2099-01-05T17:00:00.000000+00:00", scope: null, severity: "normal", is_active: false },
    { kind: "weekly_scoped", group: "weekly", percent: 12, resets_at: "2099-01-05T17:00:00.000000+00:00",
      scope: { model: { display_name: "Sonnet" } }, severity: "normal", is_active: false },
  ],
};
type Family = { id: string; email: string; current: string; used: Set<string>; revoked: boolean };
type Access = { family: string; expiresAt: number };

export class FakeClaudeOAuth {
  readonly server: ReturnType<typeof Bun.serve>;
  lifetimeMs: number;
  /** Milliseconds of delay before answering a refresh (to widen races). */
  refreshDelayMs = 0;
  /** Holds a refresh's answer after the token is used up: the moment a host must not lose. */
  holdAnswer: Promise<void> | undefined;
  /** Refresh requests received, answered or not. */
  refreshRequests = 0;
  /** Queued answers for the next refresh grants: an HTTP status to fail with, or "drop" to close without answering. */
  failNext: (number | "drop")[] = [];
  families = new Map<string, Family>();
  private access = new Map<string, Access>();
  private codes = new Map<string, { challenge: string; redirect: string; state: string; email: string }>();
  stats = { grants: 0, refreshes: 0, reuseRevokes: 0, rejected: 0, checksOk: 0, checksRejected: 0, usage: 0 };
  /** The usage body each account's endpoint answers, by email; FAKE_USAGE otherwise. */
  usage = new Map<string, unknown>();
  /** Queued answers for the next usage reads: an HTTP status to fail with (429 adds Retry-After: 60). */
  usageFailNext: number[] = [];
  /** Milliseconds before a usage answer. */
  usageDelayMs = 0;
  /** Every usage request's headers, minus the bearer's value. */
  usageRequests: { authorization: boolean; beta: string | null; userAgent: string | null; email: string | null }[] = [];
  /** Per refresh: how long the family's latest access token still had (ms, negative = already expired). */
  refreshLeads: number[] = [];
  private latest = new Map<string, string>();
  private n = 0;
  private now: () => number;
  /** `now` is the clock tokens expire on, for a test that moves time itself. */
  constructor(o: { lifetimeMs?: number; now?: () => number } = {}) {
    this.lifetimeMs = o.lifetimeMs ?? 2_000;
    this.now = o.now ?? Date.now;
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.route(req) });
  }
  get base() { return "http://127.0.0.1:" + this.server.port; }
  client(): ClaudeOAuthClient {
    return {
      authorizeUrl: this.base + "/oauth/authorize", tokenUrl: this.base + "/v1/oauth/token",
      codeRedirectUri: this.base + "/oauth/code/callback", clientId: FAKE_CLIENT_ID, scope: "user:profile user:inference",
      usageUrl: this.base + "/api/oauth/usage",
    };
  }
  stop() { this.server.stop(true); }
  /** Every refresh token this endpoint ever issued, used or current. */
  refreshTokens() { return [...this.families.values()].flatMap((f) => [...f.used, f.current]); }
  /** Every access token this endpoint ever issued. */
  accessTokens() { return [...this.access.keys()]; }

  private issue(family: Family) {
    const at = "fake-at-" + ++this.n + "-" + randomBytes(6).toString("hex");
    this.access.set(at, { family: family.id, expiresAt: this.now() + this.lifetimeMs });
    this.latest.set(family.id, at);
    return at;
  }
  private answer(family: Family, at: string) {
    return Response.json({
      token_type: "Bearer", access_token: at, refresh_token: family.current, expires_in: this.lifetimeMs / 1000,
      scope: "user:profile user:inference", account: { uuid: "uuid-" + family.email, email_address: family.email },
    });
  }
  /** Revoke a login as the owner would from claude.ai, or as reuse detection does. */
  revoke(familyId: string) {
    const f = this.families.get(familyId);
    if (f) f.revoked = true;
  }
  /** The account's current login: the newest one not revoked, else its newest. */
  familyOf(email: string) {
    const all = [...this.families.values()].filter((f) => f.email === email).reverse();
    return all.find((f) => !f.revoked) ?? all[0];
  }
  valid(accessToken: string) {
    const a = this.access.get(accessToken);
    return !!a && a.expiresAt > this.now() && !this.families.get(a.family)?.revoked;
  }

  /** The browser: the owner signs in as `email` and approves. Returns what the code page shows. */
  approve(authorizeUrl: string, email = "owner@example.com"): { code: string; state: string; redirect: string; pasted: string } {
    const u = new URL(authorizeUrl);
    const challenge = u.searchParams.get("code_challenge")!, state = u.searchParams.get("state")!, redirect = u.searchParams.get("redirect_uri")!;
    if (u.searchParams.get("client_id") !== FAKE_CLIENT_ID || u.searchParams.get("code_challenge_method") !== "S256" ||
      u.searchParams.get("response_type") !== "code" || !challenge || !state || !redirect) throw new Error("bad authorize URL");
    const code = "fake-code-" + randomBytes(8).toString("hex");
    this.codes.set(code, { challenge, redirect, state, email });
    return { code, state, redirect, pasted: code + "#" + state };
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/check") {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const ok = this.valid(token);
      ok ? this.stats.checksOk++ : this.stats.checksRejected++;
      const family = this.families.get(this.access.get(token)?.family ?? "");
      return ok ? Response.json({ email: family?.email }) : new Response(null, { status: 401 });
    }
    if (url.pathname === "/api/oauth/usage" && req.method === "GET") {
      if (this.usageDelayMs) await Bun.sleep(this.usageDelayMs);
      this.stats.usage++;
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.replace(/^Bearer /, "");
      const family = this.valid(token) ? this.families.get(this.access.get(token)!.family) : undefined;
      this.usageRequests.push({ authorization: auth.startsWith("Bearer "), beta: req.headers.get("anthropic-beta"),
        userAgent: req.headers.get("user-agent"), email: family?.email ?? null });
      const fail = this.usageFailNext.shift();
      if (fail === 429) return Response.json({ error: { type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "60" } });
      if (fail) return Response.json({ error: { type: "api_error" } }, { status: fail });
      if (!family) return Response.json({ error: { type: "authentication_error" } }, { status: 401 });
      if (req.headers.get("anthropic-beta") !== "oauth-2025-04-20") return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
      return Response.json(this.usage.get(family.email) ?? FAKE_USAGE);
    }
    if (url.pathname !== "/v1/oauth/token" || req.method !== "POST") return new Response(null, { status: 404 });
    const body = await req.json().catch(() => ({})) as Record<string, string>;
    if (body.client_id !== FAKE_CLIENT_ID) return Response.json({ error: "invalid_client" }, { status: 401 });
    if (body.grant_type === "authorization_code") {
      const c = this.codes.get(body.code ?? "");
      this.codes.delete(body.code ?? "");
      const verifier = createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
      if (!c || c.challenge !== verifier || c.redirect !== body.redirect_uri || (body.state !== undefined && body.state !== c.state))
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      this.stats.grants++;
      const family: Family = { id: "fam-" + ++this.n, email: c.email, current: "fake-rt-" + randomBytes(8).toString("hex"), used: new Set(), revoked: false };
      this.families.set(family.id, family);
      return this.answer(family, this.issue(family));
    }
    if (body.grant_type === "refresh_token") {
      this.refreshRequests++;
      if (this.refreshDelayMs) await Bun.sleep(this.refreshDelayMs);
      const token = body.refresh_token ?? "";
      const family = [...this.families.values()].find((f) => f.current === token || f.used.has(token));
      if (!family || family.revoked) { this.stats.rejected++; return Response.json({ error: "invalid_grant" }, { status: 400 }); }
      if (family.used.has(token)) {
        // A refresh token used twice: the login is revoked, as Anthropic does.
        family.revoked = true;
        this.stats.reuseRevokes++;
        return Response.json({ error: "invalid_grant", error_description: "refresh token reused" }, { status: 400 });
      }
      const fail = this.failNext.shift();
      if (fail === "drop") {
        // The server rotated, but the answer is lost: the classic way to lose a login.
        family.used.add(token);
        family.current = "fake-rt-" + randomBytes(8).toString("hex");
        return new Response("", { status: 502 });
      }
      if (typeof fail === "number") return Response.json({ error: "server_error" }, { status: fail });
      this.stats.refreshes++;
      this.refreshLeads.push((this.access.get(this.latest.get(family.id) ?? "")?.expiresAt ?? 0) - this.now());
      family.used.add(token);
      family.current = "fake-rt-" + randomBytes(8).toString("hex");
      const answer = this.answer(family, this.issue(family));
      await this.holdAnswer;
      return answer;
    }
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }
}

/** A fake `claude` for agent turns. It checks the login it was handed against the
 *  fake server (after `workMs`), records which environment names it got, and ends
 *  the turn as Claude Code would: success, or an authentication failure. */
export function fakeClaudeAgent(check: string, o: { workMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lm-fake-claude-agent-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, fakeClaudeAgentScript(check, join(dir, "calls"), o.workMs ?? 0));
  chmodSync(bin, 0o755);
  return { dir, bin, calls: join(dir, "calls") };
}
/** The fake agent's program text, for this Mac or for a remote machine (paths are the target's). */
export function fakeClaudeAgentScript(check: string, calls: string, workMs = 0, bun = "/usr/bin/env bun") {
  return `#!${bun}
const fs = require("fs");
const log = (v) => fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(v) + "\\n");
const send = (x) => console.log(JSON.stringify(x));
if (process.argv[2] === "--version") { console.log("2.1.346 (Claude Code)"); process.exit(0); }
for await (const line of console) {
  const fd = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, token = fd ? fs.readFileSync(Number(fd), "utf8") : "";
  send({ type: "system", subtype: "init", session_id: "s-" + process.pid, model: "fake" });
  await Bun.sleep(${workMs});
  const res = token ? await fetch(${JSON.stringify(check)}, { headers: { authorization: "Bearer " + token } }).catch(() => null) : null;
  const ok = res?.status === 200;
  const email = ok ? (await res.json()).email : null;
  log({ ok, email, env: Object.keys(process.env).filter((k) => /CLAUDE|ANTHROPIC/.test(k)).sort(),
    refreshTokenInEnv: Object.values(process.env).some((v) => String(v).includes("fake-rt-")), loginInEnv: !!token && Object.values(process.env).some((v) => String(v).includes(token)), configDir: process.env.CLAUDE_CONFIG_DIR ?? null, at: Date.now() });
  if (ok) {
    send({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } });
    send({ type: "result", subtype: "success", session_id: "s-" + process.pid, result: "done" });
  } else send({ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid authentication credentials (OAuth token expired)" });
  break;
}
`;
}

/** An in-memory key store for one process. */
export function memoryKeys() {
  const map = new Map<string, string>();
  return {
    async get(o: { name: string }) { return map.get(o.name) ?? null; },
    async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); },
  } as unknown as typeof Bun.secrets;
}
/** A key store several test processes share: one 0600 file per key in `dir`. Tests only. */
export function fileKeys(dir: string) {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = (name: string) => join(dir, name + ".key");
  return {
    async get(o: { name: string }) { try { return fs.readFileSync(path(o.name), "utf8"); } catch { return null; } },
    async set(o: { name: string; value: string }) { fs.writeFileSync(path(o.name), o.value, { mode: 0o600 }); },
    async delete(o: { name: string }) { fs.rmSync(path(o.name), { force: true }); return true; },
  } as unknown as typeof Bun.secrets;
}
