// Test fakes. A Google-shaped token issuer with a local RSA key, and a fake
// Factory host that follows backend v2 as of 7948bae:
// - authority comes from the member bearer
// - non-members get 404 factory_not_found
// - POST /auth returns principal {kind:"user", id}
// - enrollment codes are single-use, re-issued by PUT and revoked by removal
// - a restart forgets every bearer
// - the owner bearer is never accepted from the connector side
import type { Server } from "bun";

export const DOMAIN = "corp.example.com";
export const CLIENT_ID = "1234-test.apps.googleusercontent.com";

const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

export async function issuer() {
  const gen = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
  const pair = await gen(), other = await gen();
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  let jwksFetches = 0;
  async function sign(claims: Record<string, unknown>, o: { key?: CryptoKey; alg?: string; kid?: string } = {}) {
    const h = b64u(JSON.stringify({ alg: o.alg ?? "RS256", kid: o.kid ?? "k1", typ: "JWT" }));
    const p = b64u(JSON.stringify(claims));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", o.key ?? pair.privateKey, new TextEncoder().encode(h + "." + p)));
    return `${h}.${p}.${b64u(sig)}`;
  }
  const now = () => Math.floor(Date.now() / 1000);
  const token = (email: string, extra: Record<string, unknown> = {}) => sign({
    iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "sub-" + email, email, email_verified: true,
    hd: email.split("@")[1], iat: now(), exp: now() + 3600, ...extra,
  });
  return { jwks: async () => { jwksFetches++; return { keys: [jwk] }; }, sign, token, otherKey: other.privateKey, fetches: () => jwksFetches };
}

export const OWNER_TOKEN = "sah_OWNER-should-never-be-used-0123456789";
type Role = "admin" | "user";

/** A queue task in the fake host. Visibility is default-deny: requester, listed principals, or "team". */
export type FakeTask = { id: number; revision: number; title: string; request: string; status: string; assignee: string | null;
  requester: string; visibility: "private" | "team"; shared: string[]; activity: { id: number; actor: string; body: string }[] };

/** Fake v2 host. members: factory -> member key ("user:<id>") -> role.
 *  revokeOnRemove models backend c2981d8: removal ends that member's bearers (401 afterwards). */
export function fakeHost(members: Record<string, Record<string, Role>>, o: { revokeOnRemove?: boolean } = {}) {
  const removed = new Set<string>(); // "factory|key"
  const seen: string[] = [];
  const calls: string[] = [];
  const requests: { method: string; path: string; body: unknown }[] = [];
  const tasks = new Map<string, FakeTask[]>(); // factory -> tasks
  let taskSerial = 0;
  const canSee = (t: FakeTask, k: string, r: Role) => t.requester === k || t.shared.includes(k) || t.visibility === "team" || (r === "admin" && t.visibility !== "private");
  const view = (t: FakeTask) => ({ id: t.id, revision: t.revision, title: t.title, status: t.status, assignee: t.assignee, requester: t.requester });
  let bearers = new Map<string, string>(); // bearer -> key (issued by /auth; forgotten on restart)
  const codes = new Map<string, string>();  // code -> key (single-use)
  const current = new Map<string, string>(); // key -> current code
  let serial = 0;
  const issue = (key: string) => {
    const old = current.get(key);
    if (old) codes.delete(old);
    const code = "sau_" + Buffer.from(key + ":" + ++serial).toString("hex").slice(-40);
    codes.set(code, key); current.set(key, code);
    return code;
  };
  for (const f of Object.values(members)) for (const k of Object.keys(f)) issue(k);
  const role = (f: string, k: string): Role | null => (removed.has(f + "|" + k) ? null : members[f]?.[k] ?? null);
  const err = (status: number, error: string, code: string) => Response.json({ error, code }, { status });

  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      seen.push(auth);
      calls.push(req.method + " " + url.pathname);
      if (url.pathname === "/auth" && req.method === "POST") {
        if (auth) return err(400, "no bearer on /auth", "bad_request");
        const { identityToken } = await req.json().catch(() => ({})) as { identityToken?: string };
        const k = identityToken ? codes.get(identityToken) : undefined;
        if (!k) return err(401, "identity token not recognized", "unauthenticated");
        codes.delete(identityToken!); // single-use
        const bearer = "sah_" + Buffer.from(k + ":" + ++serial).toString("hex").slice(-40);
        bearers.set(bearer, k);
        return Response.json({ token: bearer, principal: { kind: "user", id: k.slice(5) }, org: "local", orgRole: "member" });
      }
      const k = bearers.get(auth.replace(/^Bearer /, ""));
      if (!k) return err(401, "missing or unknown bearer token", "unauthenticated");
      if (url.pathname === "/factories" && req.method === "GET")
        return Response.json({ factories: Object.keys(members).flatMap(f => (role(f, k) ? [{ id: f, role: role(f, k),
          owner: { name: "Olivia" }, you: { id: k, name: k.slice(5, 6).toUpperCase() + k.slice(6).split("@")[0] }, remotes: ["github.com/acme/atlas"] }] : [])) });
      const tm = url.pathname.match(/^\/factories\/([^/]+)\/tasks(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (tm) {
        const f = decodeURIComponent(tm[1]!), item = tm[2], sub = tm[3];
        const body = req.method === "GET" ? null : await req.json().catch(() => null) as Record<string, unknown> | null;
        requests.push({ method: req.method, path: url.pathname + url.search, body });
        const r = role(f, k);
        if (!r) return err(404, "Factory not found.", "factory_not_found");
        const list = tasks.get(f) ?? [];
        if (!item && req.method === "GET") {
          const visible = list.filter(t => canSee(t, k, r)).filter(t => !url.searchParams.get("status") || t.status === url.searchParams.get("status"));
          return Response.json({ version: 1, viewer: { canCreate: true, canEdit: true }, workers: [], tasks: visible.map(view) });
        }
        if (!item && req.method === "POST") {
          const t: FakeTask = { id: ++taskSerial, revision: 1, title: String(body!.title ?? body!.request).slice(0, 80), request: String(body!.request),
            status: "queued", assignee: (body!.assignee as string | null) ?? null, requester: k, visibility: "private", shared: [], activity: [] };
          tasks.set(f, [...list, t]);
          return Response.json({ task: view(t) }, { status: 201 });
        }
        const t = list.find(x => String(x.id) === item);
        if (!t || !canSee(t, k, r)) return err(404, "Task not found", "task_not_found");
        if (!sub && req.method === "GET") return Response.json({ task: view(t), request: t.request, activity: t.activity });
        if (!sub && req.method === "PATCH") {
          if (t.requester !== k && r !== "admin") return err(403, "You can't change this task", "forbidden");
          if (body!.revision !== t.revision) return Response.json({ error: "Task changed", code: "conflict", task: view(t) }, { status: 409 });
          if (typeof body!.status === "string") t.status = body!.status;
          if (typeof body!.result === "string") t.activity.push({ id: t.activity.length + 1, actor: k, body: body!.result });
          t.revision++;
          return Response.json({ task: view(t) });
        }
        if (sub === "messages" && req.method === "POST") {
          const a = { id: t.activity.length + 1, actor: k, body: String(body!.text) };
          t.activity.push(a); t.revision++;
          return Response.json({ activity: a, task: view(t) }, { status: 201 });
        }
        return err(405, "Method not allowed", "invalid");
      }
      const m = url.pathname.match(/^\/factories\/([^/]+)\/(team|settings|credentials|members|subscriptions|jobs)(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (!m) return err(404, "not found", "not_found");
      const [, f, area, item] = m as unknown as [string, string, string, string | undefined];
      const r = role(f, k);
      if (!r) return err(404, "Factory not found.", "factory_not_found");
      const body = req.method === "GET" || req.method === "DELETE" ? {} : await req.json().catch(() => ({}));
      if (area === "team") return Response.json({
        factory: f, viewer: { principal: k, role: r }, settings: { capacity: "team", revision: 3 },
        members: Object.keys(members[f]!).map(x => ({ principal: x, role: members[f]![x], status: removed.has(f + "|" + x) ? "removed" : "active" })),
        credentials: [{ id: "c1", provider: "claude", kind: "anthropic-api-key", label: "team", contributor: Object.keys(members[f]!)[0],
          enabled: true, status: "active", usable: true, canManage: r === "admin", keyHash: "deadbeefdeadbeef", secret: "should-not-leave" }],
        subscriptions: [], models: [{ provider: "claude", id: "opus", default: true, available: true, sources: ["c1"] }],
        agents: [{ name: "builder", description: "Builds" }],
      });
      if (area === "settings") return err(403, "Only the owner changes capacity.", "forbidden");
      if (area === "members") {
        let id = decodeURIComponent(item!);
        if (id.startsWith("user:")) id = id.slice(5);
        // A teammate may leave; anything else takes an admin.
        if (r !== "admin" && !(req.method === "DELETE" && k === "user:" + id)) return err(403, "Admins only.", "forbidden");
        if (id.includes(":")) return err(400, "Invalid member ID", "invalid");
        const who = "user:" + id;
        if (req.method === "PUT") { members[f]![who] = body.role; removed.delete(f + "|" + who);
          return Response.json({ member: { principal: who, role: body.role, status: "active" }, enrollmentToken: issue(who) }); }
        if (req.method === "DELETE") { removed.add(f + "|" + who); const c = current.get(who); if (c) codes.delete(c);
          if (o.revokeOnRemove) for (const [b, key] of bearers) if (key === who) bearers.delete(b);
          return Response.json({ member: { principal: who, role: members[f]![who], status: "removed" } }); }
      }
      if (area === "credentials" && req.method === "POST")
        return Response.json({ credential: { id: "c2", provider: body.provider, kind: body.kind, label: body.label + " echoed " + body.secret,
          contributor: k, enabled: true, status: "active", usable: true, canManage: true } }, { status: 201 });
      if (area === "jobs") return Response.json({ accepted: true, queued: true, position: 2 });
      return err(404, "not found", "not_found");
    },
  });
  return {
    server, base: `http://127.0.0.1:${server.port}`, seen, calls, requests,
    /** Seed a task directly in host state (as an agent or the owner would). */
    seedTask: (factory: string, t: Partial<FakeTask> & { requester: string; request: string }) => {
      const task: FakeTask = { id: ++taskSerial, revision: 1, title: t.request.slice(0, 80), status: "queued", assignee: null,
        visibility: "private", shared: [], activity: [], ...t };
      tasks.set(factory, [...(tasks.get(factory) ?? []), task]);
      return task;
    },
    /** Current unused code for a member (what an admin would hand over). */
    codeOf: (key: string) => current.get(key)!,
    /** Owner re-issues a code. */
    reissue: (key: string) => issue(key),
    /** Host restart: every bearer is forgotten. */
    restart: () => { bearers = new Map(); },
    bearers: () => [...bearers.keys()],
  };
}
