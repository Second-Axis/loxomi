// Factory Settings and team jobs over the connector, against backend-lead's
// committed v2 host contract (2c956b7, packages/cli/src/teamCredentials.ts
// teamSettingsApi): /factories, /factories/:id/{team,settings,members/:m,
// credentials[/:id],subscriptions/logins[/:id],subscriptions/:id[/refresh],jobs}.
//
// Operation names and request fields match the factory UI's Settings
// components (frontend task 11) so the same components run in the hosted
// build. The connector forwards only these routes, only with the member's own
// bearer, and returns the host's JSON (credential-named keys hidden). The
// hosted client turns it into UI shapes with the UI's own parsers.

import { plainId } from "./memberid";

export interface MemberHost { base: string; token: string }
export type Reply = { status: number; kind: "json"; body: unknown };
export class LmError extends Error { constructor(public status: number, msg: string, public code?: string) { super(msg); } }

export function validLoopback(base: unknown): string {
  if (typeof base !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base) || Number(base.split(":")[2]) > 65535)
    throw new LmError(503, "Invalid local host.");
  return base;
}

type Body = Record<string, unknown>;
interface Route { method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; path: string; send?: Body }

export const SETTINGS_FIELDS: Record<string, string[]> = {
  factories: [], team: ["factory"],
  capacity: ["factory", "capacity", "revision"],
  "member-set": ["factory", "member", "role", "reissue"], "member-remove": ["factory", "member", "confirm"],
  "credential-add": ["factory", "provider", "kind", "label", "secret", "consent"],
  "credential-toggle": ["factory", "id", "enabled"], "credential-remove": ["factory", "id", "confirm"],
  "login-start": ["factory", "label"], "login-status": ["factory", "id"], "login-cancel": ["factory", "id"],
  "subscription-toggle": ["factory", "id", "enabled"], "subscription-remove": ["factory", "id", "confirm"],
  "subscription-refresh": ["factory", "id"],
  "account-share": ["factory", "id", "shared"], "account-uses": ["factory", "id"],
  job: ["factory", "agent", "text"],
  // The member's own remote MCP servers (task 317).
  "mcp-list": ["factory"], "mcp-add": ["factory", "name", "url", "token", "header"], "mcp-remove": ["factory", "id", "confirm"],
  // Task 886: a program that signs in to LM's MCP address as this member. The relay checked and filled in all but agent.
  "connect-choices": ["client"], "connect-approve": ["client", "agent", "redirectUri", "codeChallenge"],
  // Task 884: this person's own connections. A new key passes once, in the lines to paste that answer connection-add.
  "connections": ["factory"], "connection-add": ["factory", "name", "via", "agent"], "connection-change": ["factory", "id", "agent"], "connection-remove": ["factory", "id", "confirm"],
  // Member Queue (backend task 214, host contract: queue-runtime task 253, docs/factory-task-queue.md).
  // The host alone decides what a member sees and may change. These are shape checks only.
  "tasks": ["factory", "scope", "status", "tag", "assignee", "before", "limit"],
  "task": ["factory", "id"],
  "task-create": ["factory", "request", "title", "assignee", "urgency", "tags", "requestKey"],
  // parent and related stay off the relay (#595): links are owner-only on the host.
  "task-update": ["factory", "id", "revision", "status", "urgency", "tags", "assignee", "needsOwner", "result", "note", "visibility", "title"],
  "task-message": ["factory", "id", "text", "requestKey"],
  // The agents a teammate brings (task 981): state lists what became of them, send brings some, withdraw takes them back.
  "bring-agents": ["factory", "action", "contribution", "id"],
};
export const TASK_OPS = new Set(["tasks", "task", "task-create", "task-update", "task-message"]);
export const isSettingsOp = (op: unknown): op is string => typeof op === "string" && Object.hasOwn(SETTINGS_FIELDS, op);

const POOL_KINDS = [["claude", "anthropic-api-key"], ["codex", "openai-api-key"]];
// Member IDs follow backend-lead's contract (memberid.ts). A single "user:" prefix
// is removed, and the path segment is encodeURIComponent(id).
const memberPath = (v: unknown, confirm?: unknown) => {
  const raw = str(v, 259);
  const plain = plainId(raw);
  need(plain, "Use a member's username or lowercase workspace email.");
  if (confirm !== undefined) need(confirm === raw || confirm === plain || confirm === "user:" + plain, "Confirm the removal.");
  return encodeURIComponent(plain);
};
// Hidden from every response. enrollmentToken is NOT on this list: the host
// returns it only to the admin who added the member (member-set), and it is how
// that member binds their Google sign-in (see enrollment.ts).
const SECRET_KEY = /^(?:token|password|api[_-]?key|authorization|secret|access[_-]?token|refresh[_-]?token|ownerToken|identityToken|key|ciphertext|keyHash|path|home)$/i;

function need(ok: unknown, msg = "Invalid request.", status = 400): asserts ok { if (!ok) throw new LmError(status, msg); }
const id = (v: unknown) => { need(typeof v === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(v)); return v as string; };
const str = (v: unknown, limit: number) => { need(typeof v === "string" && v.trim() !== "" && v.length <= limit); return v as string; };
// Same rules as the host's queue text(): a non-blank string without NUL, up to max characters.
const hostText = (v: unknown, max: number) => { need(typeof v === "string" && v.trim() !== "" && !v.includes("\0") && v.length <= max); return v as string; };
const taskId = (v: unknown) => { const s = typeof v === "number" ? String(v) : v; need(typeof s === "string" && /^[1-9]\d{0,15}$/.test(s), "Invalid task."); return s as string; };
const word = (v: unknown, max = 32) => { need(typeof v === "string" && /^[a-z_]+$/.test(v) && v.length <= max); return v as string; };
const agentRef = (v: unknown) => { need(typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(v)); return v as string; };
const TAG = /^[a-z0-9][a-z0-9._:-]{0,39}$/;
const tagList = (v: unknown) => { need(Array.isArray(v) && v.length <= 20 && v.every(t => typeof t === "string" && TAG.test(t)), "Up to 20 tags."); return v as string[]; };
const requestKey = (v: unknown) => hostText(v, 200);
/** Copies only the present fields, each through its shape check. */
const pick = (b: Body, checks: Record<string, (v: unknown) => unknown>): Body => {
  const out: Body = {};
  for (const [k, check] of Object.entries(checks)) if (b[k] !== undefined) out[k] = check(b[k]);
  return out;
};
const label = (v: unknown) => { const s = str(v, 40); need(/^[a-z0-9][a-z0-9._-]{0,39}$/.test(s) && !/^sk-/.test(s), "Use a short label."); return s; };

/** Maps one Settings operation to exactly one host route. Anything else throws 400. */
export function settingsRoute(b: Body): Route {
  const op = b.op as string;
  need(isSettingsOp(op), "Unknown operation.");
  need(Object.keys(b).every(k => k === "op" || k === "project" || SETTINGS_FIELDS[op]!.includes(k)), "Unexpected field.");
  if (op === "factories") return { method: "GET", path: "/factories" };
  if (op === "connect-choices") return { method: "GET", path: "/mcp/sign-in" };
  if (op === "connect-approve") return { method: "POST", path: "/mcp/sign-in", send: { client: b.client, agent: b.agent, redirectUri: b.redirectUri, codeChallenge: b.codeChallenge } };
  if (op === "connections") return { method: "GET", path: "/mcp/connections" };
  if (op === "connection-add") {
    need(b.via === "key", "Choose how the client connects.");
    return { method: "POST", path: "/mcp/connections", send: { name: str(b.name, 60), agent: str(b.agent, 128), via: "key" } };
  }
  if (op === "connection-change") return { method: "PATCH", path: "/mcp/connections/" + id(b.id), send: { agent: str(b.agent, 128) } };
  if (op === "connection-remove") {
    need(b.confirm === b.id, "Confirm the removal.");
    return { method: "DELETE", path: "/mcp/connections/" + id(b.id) };
  }
  const f = "/factories/" + encodeURIComponent(id(b.factory));
  switch (op) {
    case "tasks": {
      const q = new URLSearchParams();
      if (b.scope !== undefined) { need(b.scope === "open" || b.scope === "all" || b.scope === "closed"); q.set("scope", b.scope as string); }
      if (b.status !== undefined) q.set("status", word(b.status));
      if (b.tag !== undefined) { need(typeof b.tag === "string" && TAG.test(b.tag)); q.set("tag", b.tag as string); }
      if (b.assignee !== undefined) q.set("assignee", agentRef(b.assignee));
      // Closed history pages (#595): the cursor is opaque base64url from the host's `next`; never decoded here.
      if (b.before !== undefined || b.limit !== undefined) need(b.scope === "closed", "before and limit need scope closed.");
      if (b.before !== undefined) { need(typeof b.before === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(b.before)); q.set("before", b.before as string); }
      if (b.limit !== undefined) { need(Number.isInteger(b.limit) && (b.limit as number) >= 1 && (b.limit as number) <= 100, "limit must be 1–100"); q.set("limit", String(b.limit)); }
      const qs = q.toString();
      return { method: "GET", path: f + "/tasks" + (qs ? "?" + qs : "") };
    }
    case "task": return { method: "GET", path: f + "/tasks/" + taskId(b.id) };
    case "task-create":
      // Members must name a worker (backend-lead decision for t253): null or absent is 400.
      need(typeof b.assignee === "string", "Choose an assignee.");
      return { method: "POST", path: f + "/tasks", send: {
        request: hostText(b.request, 32000), requestKey: requestKey(b.requestKey),
        assignee: agentRef(b.assignee),
        ...pick(b, { title: v => hostText(v, 200), urgency: v => word(v, 16), tags: tagList }),
      } };
    case "task-update":
      need(Number.isSafeInteger(b.revision) && (b.revision as number) >= 0, "revision is required");
      return { method: "PATCH", path: f + "/tasks/" + taskId(b.id), send: {
        revision: b.revision,
        ...pick(b, {
          status: v => word(v), urgency: v => word(v, 16), tags: tagList,
          assignee: v => (v === null ? null : agentRef(v)),
          needsOwner: v => { need(typeof v === "boolean"); return v; },
          result: v => hostText(v, 32000), note: v => hostText(v, 32000),
          visibility: v => word(v),
          // The host collapses whitespace, enforces 5–120 and allows a member only their own requests.
          title: v => hostText(v, 200),
        }),
      } };
    case "task-message":
      return { method: "POST", path: f + "/tasks/" + taskId(b.id) + "/messages", send: { text: hostText(b.text, 32000), requestKey: requestKey(b.requestKey) } };
    case "team": return { method: "GET", path: f + "/team" };
    case "capacity":
      need(["personal", "team", "pooled"].includes(b.capacity as string));
      need(b.revision === undefined || Number.isSafeInteger(b.revision));
      return { method: "PATCH", path: f + "/settings", send: { capacity: b.capacity, ...(b.revision === undefined ? {} : { revision: b.revision }) } };
    case "member-set":
      need(b.role === "admin" || b.role === "user", "Choose admin or user.");
      // An admin's "New sign-in code" (task 1338). The host makes one for nobody but the owner and admins.
      need(b.reissue === undefined || b.reissue === true);
      return { method: "PUT", path: f + "/members/" + memberPath(b.member), send: { role: b.role, ...(b.reissue ? { reissue: true } : {}) } };
    case "member-remove":
      return { method: "DELETE", path: f + "/members/" + memberPath(b.member, b.confirm ?? null) };
    case "credential-add":
      need(b.consent === true, "Confirm the sharing terms first.");
      need(typeof b.secret === "string" && /^[\x21-\x7e]{8,4096}$/.test(b.secret), "Enter a valid key.");
      need(POOL_KINDS.some(([p, k]) => p === b.provider && k === b.kind), "That kind of key can't be shared.");
      return { method: "POST", path: f + "/credentials", send: { provider: b.provider, kind: b.kind, label: label(b.label), secret: b.secret } };
    case "credential-toggle":
      need(typeof b.enabled === "boolean");
      return { method: "PATCH", path: f + "/credentials/" + id(b.id), send: { enabled: b.enabled } };
    case "credential-remove":
      need(b.confirm === id(b.id), "Confirm the removal.");
      return { method: "DELETE", path: f + "/credentials/" + id(b.id) };
    case "login-start": return { method: "POST", path: f + "/subscriptions/logins", send: { provider: "codex", label: label(b.label) } };
    case "login-status": return { method: "GET", path: f + "/subscriptions/logins/" + id(b.id) };
    case "login-cancel": return { method: "DELETE", path: f + "/subscriptions/logins/" + id(b.id) };
    case "subscription-toggle":
      need(typeof b.enabled === "boolean");
      return { method: "PATCH", path: f + "/subscriptions/" + id(b.id), send: { enabled: b.enabled } };
    case "subscription-remove":
      need(b.confirm === id(b.id), "Confirm the removal.");
      return { method: "DELETE", path: f + "/subscriptions/" + id(b.id) };
    case "subscription-refresh": return { method: "POST", path: f + "/subscriptions/" + id(b.id) + "/refresh", send: {} };
    case "account-share":
      need(typeof b.shared === "boolean");
      return { method: "PATCH", path: f + "/accounts/" + id(b.id), send: { shared: b.shared } };
    case "account-uses": return { method: "GET", path: f + "/accounts/" + id(b.id) + "/uses" };
    case "mcp-list": return { method: "GET", path: f + "/mcp" };
    case "mcp-add":
      return { method: "POST", path: f + "/mcp", send: { name: str(b.name, 40), url: str(b.url, 2048),
        ...pick(b, { token: v => str(v, 8192), header: v => str(v, 64) }) } };
    case "mcp-remove":
      need(b.confirm === id(b.id), "Confirm the removal.");
      return { method: "DELETE", path: f + "/mcp/" + id(b.id) };
    case "bring-agents": {
      const only = (...fields: string[]) => need(["contribution", "id"].every(k => fields.includes(k) === (b[k] !== undefined)), "Unexpected field.");
      if (b.action === "state") { only(); return { method: "GET", path: f + "/contributions" }; }
      if (b.action === "withdraw") {
        only("id");
        need(Number.isSafeInteger(b.id) && (b.id as number) > 0);
        return { method: "DELETE", path: f + "/contributions/" + b.id };
      }
      need(b.action === "send", "Unknown action.");
      only("contribution");
      // The host reads every field. This only keeps an oversized request from it.
      need(!!b.contribution && typeof b.contribution === "object" && JSON.stringify(b.contribution).length <= 320_000, "These agents are too large together.");
      return { method: "POST", path: f + "/contributions", send: { contribution: b.contribution } };
    }
    case "job": {
      const agent = str(b.agent, 40);
      need(/^[a-z][a-z0-9-]*$/.test(agent), "Choose an agent.");
      return { method: "POST", path: f + "/jobs", send: { agent, text: str(b.text, 32000) } };
    }
  }
  throw new LmError(400, "Unknown operation.");
}

/** Calls the host. Host errors come back as {error, code, hostStatus} with the
 *  host's status, so the hosted client can tell unauthorized/unsupported apart. */
export async function settingsDispatch(b: Body, host: MemberHost, signal: AbortSignal, transport: typeof fetch = fetch): Promise<Reply> {
  const route = settingsRoute(b);
  const base = validLoopback(host.base);
  const secrets = [host.token, ...[b.secret, b.token].flatMap(s => typeof s === "string" && s.length >= 4 ? [s] : [])];
  const r = await transport(base + route.path, {
    method: route.method,
    headers: { authorization: "Bearer " + host.token, "content-type": "application/json" },
    ...(route.send ? { body: JSON.stringify(route.send) } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error",
  });
  let raw = await r.text();
  for (const s of secrets) if (s) raw = raw.split(s).join("[redacted]");
  let data: unknown = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { throw new LmError(502, "The host returned an unexpected result."); }
  const clean = JSON.parse(JSON.stringify(data, (k, v) => (SECRET_KEY.test(k) ? undefined : v)) ?? "null");
  if (!r.ok) {
    const e = (clean ?? {}) as { error?: unknown; code?: unknown; task?: unknown };
    return { status: r.status, kind: "json", body: {
      error: r.status < 500 && typeof e.error === "string" ? e.error.slice(0, 400) : `The host rejected the request (${r.status}).`,
      ...(typeof e.code === "string" && /^[a-z_]{1,64}$/.test(e.code) ? { code: e.code } : {}),
      // A queue 409 conflict carries the member's current view of the task, so the UI can retry on the new revision.
      ...(TASK_OPS.has(b.op as string) && r.status === 409 && e.task && typeof e.task === "object" ? { task: e.task } : {}),
    } };
  }
  // Usage sign-ins (#2137) and LM's own Claude sign-ins (task 38) are the local owner's alone. Defence in
  // depth: the host sends none to a member or a relayed request, and their rows (with the account each is
  // signed in to) and the canAdd.usageSignin offer never leave through the relay even if a host did.
  // Task 453: a teammate's own Claude sign-in is one of their subscriptions (ms_…) and passes, without an account.
  if (b.op === "team" && clean && typeof clean === "object") {
    const t = clean as { accounts?: unknown; canAdd?: unknown };
    const member = (a: { id?: unknown }) => typeof a.id === "string" && /^ms_[0-9a-f]{16}$/.test(a.id);
    if (Array.isArray(t.accounts)) t.accounts = t.accounts.filter((a) => !(a && typeof a === "object" &&
      ((a as { source?: unknown }).source === "usage-signin" || ((a as { source?: unknown }).source === "claude-signin" && !member(a)) ||
        (a as { kind?: unknown }).kind === "usage_signin")))
      .map((a) => { if (a && typeof a === "object" && (a as { source?: unknown }).source === "claude-signin") { const { account: _, ...row } = a; return row; } return a; });
    if (t.canAdd && typeof t.canAdd === "object") delete (t.canAdd as { usageSignin?: unknown }).usageSignin;
  }
  // 201 (created) vs 200 (idempotent replay of the same requestKey) is the host's to say.
  return { status: r.status === 201 && TASK_OPS.has(b.op as string) ? 201 : 200, kind: "json", body: clean };
}
