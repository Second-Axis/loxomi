// The integration gateway (DESIGN.md: the end-state MCP plane). A long-lived
// process that owns MCP connections so agents never pay for them:
//
//   - Mounts are registered with an OWNER principal — the person whose
//     integration this is. Ownership is data here, enforcement below.
//   - Connections are lazy and pooled: registering returns immediately;
//     the connect happens in the background; a call awaits readiness
//     (await-on-use). One warm connection serves every session and agent.
//   - Manifests (tools/list) are cached in memory and served at zero cost.
//   - Every call is audited: who called, on whose authority, what happened.
//
// Honest boundary, stated where it can't be missed: in this version the
// gateway TRUSTS its bearer-token clients (harness processes) to report the
// requesting principal and grant honestly — the ownership check enforces the
// SHAPE of authority (a non-owner call must carry an authorizedBy), and the
// audit records it, but grants are not yet independently verifiable here.
// Cryptographic grant verification is the planned second step; until then the
// boundary this plane adds is credential custody + pooling + audit, not
// model-proof authorization.

import { makeMcpClient, type McpConnection, type McpServerSpec, type McpToolInfo } from "@secondaxis/core";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { IdentityRegistry, type OrgRole } from "./identity";

export type MountStatus = "connecting" | "ready" | "failed";

export interface MountInfo {
  name: string;
  owner: string;
  status: MountStatus;
  error?: string;
  tools: number;
}

export interface AuditEntry {
  ts: string;
  kind: "mount" | "unmount" | "call" | "denied";
  mount: string;
  tool?: string;
  principal?: string;
  authorizedBy?: string;
  ok?: boolean;
  detail?: string;
}

interface Mount {
  name: string;
  spec: McpServerSpec;
  specHash: string;
  owner: string;
  client: McpConnection;
  status: MountStatus;
  error?: string;
  manifest: McpToolInfo[];
  /** Memoized background connect — await-on-use, never await-on-boot. */
  ensure: Promise<void>;
}

export interface GatewayOpts {
  port?: number;
  hostname?: string;
  /** Bearer token clients must present. Generated when absent. */
  token?: string;
  /** JSONL audit sink; absent → in-memory only. */
  auditPath?: string;
  connectTimeoutMs?: number;
  now?: () => number;
  /** Org this plane serves; identity routes enroll users into it. */
  org?: string;
  /** JSON snapshot for the identity registry; absent → in-memory only. */
  identityPersistPath?: string;
  /** JSON snapshot for org policy (contracts + patterns); absent → in-memory. */
  orgPolicyPath?: string;
  /** JSON snapshot of mount registrations {name, spec, owner}; on boot each
   *  is re-mounted (lazy connects, as always). Absent → in-memory. */
  mountsPersistPath?: string;
  /** Fired after PUT /policy — the org server merges the change into live sessions. */
  onPolicyChange?: (policy: OrgPolicy) => void;
}

/** What the org binds for everyone: contracts every hosted session carries,
 *  and pattern rules (allow/ask/deny) the sessions enforce at the tool
 *  boundary. Shapes are owned by core; the gateway just stores and serves. */
export interface OrgPolicy {
  contracts?: unknown[];
  patterns?: Record<string, Record<string, string>>;
}

const hash = (v: unknown): string => Bun.hash(JSON.stringify(v)).toString(16);

export class GatewayServer {
  readonly token: string;
  /** The org's user registry — pass it as a HarnessServer's identity verifier
   *  in-process, or reach it over the /identity routes. */
  readonly identity: IdentityRegistry;
  private mounts = new Map<string, Mount>();
  private audit: AuditEntry[] = [];
  private server: ReturnType<typeof Bun.serve> | null = null;
  private now: () => number;

  private orgPolicy: OrgPolicy = {};

  constructor(private opts: GatewayOpts = {}) {
    this.token = opts.token ?? `sgw_${Bun.randomUUIDv7("base64url")}`;
    this.now = opts.now ?? Date.now;
    this.identity = new IdentityRegistry({
      org: opts.org ?? "local",
      ...(opts.identityPersistPath !== undefined ? { persistPath: opts.identityPersistPath } : {}),
      now: this.now,
    });
    if (opts.orgPolicyPath) {
      try {
        this.orgPolicy = JSON.parse(readFileSync(opts.orgPolicyPath, "utf8")) as OrgPolicy;
      } catch {
        // first boot — nothing bound yet
      }
    }
    if (opts.mountsPersistPath) {
      try {
        const saved = JSON.parse(readFileSync(opts.mountsPersistPath, "utf8")) as Array<{
          name: string;
          spec: McpServerSpec;
          owner: string;
        }>;
        for (const m of saved) this.mount(m.name, m.spec, m.owner);
      } catch {
        // first boot — nothing mounted yet
      }
    }
  }

  private saveMounts(): void {
    if (!this.opts.mountsPersistPath) return;
    try {
      mkdirSync(dirname(this.opts.mountsPersistPath), { recursive: true });
      writeFileSync(
        this.opts.mountsPersistPath,
        JSON.stringify([...this.mounts.values()].map((m) => ({ name: m.name, spec: m.spec, owner: m.owner })), null, 2),
        { mode: 0o600 },
      );
    } catch {
      // an unwritable snapshot must not down the data plane
    }
  }

  policyOf(): OrgPolicy {
    return this.orgPolicy;
  }

  start(): { url: string; port: number } {
    this.server = Bun.serve({
      port: this.opts.port ?? 7455,
      hostname: this.opts.hostname ?? "127.0.0.1",
      fetch: (req) => this.handle(req),
    });
    return { url: `http://${this.server.hostname}:${this.server.port}`, port: Number(this.server.port) };
  }

  stop(): void {
    for (const m of this.mounts.values()) m.client.close();
    this.server?.stop(true);
  }

  /** Mount keys owned by a principal — the org server asks this when a member
   *  enters a session, to bring their integrations along. */
  mountsOwnedBy(owner: string): MountInfo[] {
    return [...this.mounts.values()].filter((m) => m.owner === owner).map((m) => this.info(m));
  }

  /** Register a mount. Idempotent on (name, spec): re-registering the same
   *  config reuses the warm connection; a changed config replaces it. */
  mount(name: string, spec: McpServerSpec, owner: string): MountInfo {
    const specHash = hash(spec);
    const existing = this.mounts.get(name);
    if (existing && existing.specHash === specHash) return this.info(existing);
    existing?.client.close();

    const client = makeMcpClient(name, spec, { timeoutMs: this.opts.connectTimeoutMs ?? 15_000 });
    const mount: Mount = {
      name,
      spec,
      specHash,
      owner,
      client,
      status: "connecting",
      manifest: [],
      ensure: Promise.resolve(),
    };
    mount.ensure = (async () => {
      try {
        await client.connect();
        mount.manifest = await client.listTools();
        mount.status = "ready";
      } catch (e) {
        mount.status = "failed";
        mount.error = e instanceof Error ? e.message : String(e);
        throw e;
      }
    })();
    // A failed background connect must not be an unhandled rejection; the
    // failure lives in mount.status and resurfaces on use.
    mount.ensure.catch(() => {});
    this.mounts.set(name, mount);
    this.record({ ts: this.iso(), kind: "mount", mount: name, principal: owner });
    this.saveMounts();
    return this.info(mount);
  }

  private info(m: Mount): MountInfo {
    return {
      name: m.name,
      owner: m.owner,
      status: m.status,
      ...(m.error !== undefined ? { error: m.error } : {}),
      tools: m.manifest.length,
    };
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private record(entry: AuditEntry): void {
    this.audit.push(entry);
    if (this.audit.length > 10_000) this.audit.splice(0, this.audit.length - 10_000);
    if (this.opts.auditPath) {
      try {
        mkdirSync(dirname(this.opts.auditPath), { recursive: true });
        appendFileSync(this.opts.auditPath, `${JSON.stringify(entry)}\n`);
      } catch {
        // an unwritable audit file must not down the data plane
      }
    }
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (path === "/health") return json(200, { ok: true, mounts: this.mounts.size });

    const auth = req.headers.get("authorization");

    // Who am I? — answers to a bare identity token, so a CLI can learn its
    // own principal (and org role) before pushing a profile.
    if (path === "/identity/me" && req.method === "GET") {
      const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
      if (!bearer) return json(401, { error: "bearer required" });
      const who = this.identity.verify(bearer);
      return who ? json(200, who) : json(401, { error: "token not recognized" });
    }

    // Profile routes authenticate differently from the rest of the plane: a
    // user's own identity token authorizes their own profile — pushing your
    // personal contracts must not require the org-admin bearer.
    const profileMatch = path.match(/^\/identity\/users\/([^/]+)\/profile$/);
    if (profileMatch && (req.method === "GET" || req.method === "PUT")) {
      const id = profileMatch[1]!;
      const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
      if (!bearer) return json(401, { error: "bearer required" });
      if (bearer !== this.token) {
        const who = this.identity.verify(bearer);
        if (!who) return json(401, { error: "token not recognized" });
        if (who.principal.id !== id) return json(403, { error: "a profile is writable and readable by its owner (or the org admin)" });
      }
      try {
        if (req.method === "GET") return json(200, { id, profile: this.identity.profileOf(id) ?? {} });
        const raw = await req.text();
        if (raw.length > 512_000) return json(413, { error: "profile too large (512KB cap)" });
        const profile = JSON.parse(raw) as Record<string, unknown>;
        if (profile === null || typeof profile !== "object" || Array.isArray(profile)) {
          return json(400, { error: "profile must be a JSON object" });
        }
        this.identity.setProfile(id, profile);
        return json(200, { id, ok: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return json(msg.startsWith("identity: no user") ? 404 : 400, { error: msg });
      }
    }

    // Member mounts: a user's own identity token manages the mounts that live
    // under their principal. Keys are owner-scoped ("kabir/jira"), so two
    // members' same-named integrations never collide, and the capability the
    // org server registers for each carries the owner in its name.
    const memberMounts = path.match(/^\/identity\/users\/([^/]+)\/mounts(?:\/([^/]+))?$/);
    if (memberMounts) {
      const id = memberMounts[1]!;
      const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
      if (!bearer) return json(401, { error: "bearer required" });
      if (bearer !== this.token) {
        const who = this.identity.verify(bearer);
        if (!who) return json(401, { error: "token not recognized" });
        if (who.principal.id !== id) return json(403, { error: "mounts are managed by their owner (or the org admin)" });
      }
      if (req.method === "GET" && !memberMounts[2]) {
        return json(200, { owner: id, mounts: this.mountsOwnedBy(id) });
      }
      if (req.method === "POST" && !memberMounts[2]) {
        const body = (await req.json().catch(() => null)) as { name?: string; spec?: McpServerSpec } | null;
        if (!body?.name || !body?.spec) return json(400, { error: "name and spec required" });
        if (!/^[a-zA-Z0-9._-]+$/.test(body.name)) return json(400, { error: `invalid mount name '${body.name}'` });
        return json(200, this.mount(`${id}/${body.name}`, body.spec, id));
      }
      if (req.method === "DELETE" && memberMounts[2]) {
        const key = `${id}/${decodeURIComponent(memberMounts[2])}`;
        const mount = this.mounts.get(key);
        if (!mount) return json(404, { error: `no mount named ${key}` });
        mount.client.close();
        this.mounts.delete(key);
        this.record({ ts: this.iso(), kind: "unmount", mount: key });
        this.saveMounts();
        return json(200, { unmounted: key });
      }
      return json(405, { error: "method not allowed" });
    }

    // Org policy: readable by any enrolled member (their sessions apply it),
    // writable only by the org admin bearer.
    if (path === "/policy") {
      const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
      if (!bearer) return json(401, { error: "bearer required" });
      const isAdmin = bearer === this.token;
      if (!isAdmin && !this.identity.verify(bearer)) return json(401, { error: "token not recognized" });
      if (req.method === "GET") return json(200, { org: this.identity.org, policy: this.orgPolicy });
      if (req.method === "PUT") {
        if (!isAdmin) return json(403, { error: "only the org admin binds policy" });
        const body = (await req.json().catch(() => null)) as OrgPolicy | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return json(400, { error: "policy must be a JSON object with contracts and/or patterns" });
        }
        this.orgPolicy = body;
        if (this.opts.orgPolicyPath) {
          try {
            mkdirSync(dirname(this.opts.orgPolicyPath), { recursive: true });
            writeFileSync(this.opts.orgPolicyPath, JSON.stringify(body, null, 2), { mode: 0o600 });
          } catch {
            // an unwritable policy file must not down the plane; memory holds it
          }
        }
        this.opts.onPolicyChange?.(body);
        return json(200, { ok: true });
      }
      return json(405, { error: "method not allowed" });
    }

    if (auth !== `Bearer ${this.token}`) return json(401, { error: "bad or missing gateway token" });

    try {
      // ---- identity plane: enroll, list, rotate, revoke, verify ----------
      if (path === "/identity/users" && req.method === "POST") {
        const body = (await req.json()) as { id?: string; name?: string; role?: OrgRole };
        if (!body?.id) return json(400, { error: "id required" });
        try {
          const minted = this.identity.addUser(body.id, {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.role !== undefined ? { role: body.role } : {}),
          });
          return json(200, minted); // the raw token appears here and never again
        } catch (e) {
          return json(409, { error: e instanceof Error ? e.message : String(e) });
        }
      }

      if (path === "/identity/users" && req.method === "GET") {
        return json(200, { org: this.identity.org, users: this.identity.listUsers() });
      }

      const reissueMatch = path.match(/^\/identity\/users\/([^/]+)\/token$/);
      if (reissueMatch && req.method === "POST") {
        try {
          return json(200, this.identity.reissueToken(reissueMatch[1]!));
        } catch (e) {
          return json(404, { error: e instanceof Error ? e.message : String(e) });
        }
      }

      const revokeMatch = path.match(/^\/identity\/users\/([^/]+)\/revoke$/);
      if (revokeMatch && req.method === "POST") {
        try {
          this.identity.revoke(revokeMatch[1]!);
          return json(200, { revoked: revokeMatch[1] });
        } catch (e) {
          return json(404, { error: e instanceof Error ? e.message : String(e) });
        }
      }

      if (path === "/identity/verify" && req.method === "POST") {
        const body = (await req.json()) as { token?: string };
        if (!body?.token) return json(400, { error: "token required" });
        const verified = this.identity.verify(body.token);
        return verified ? json(200, verified) : json(401, { error: "token not recognized" });
      }

      if (path === "/mounts" && req.method === "POST") {
        const body = (await req.json()) as { name: string; spec: McpServerSpec; owner: string };
        if (!body?.name || !body?.spec || !body?.owner) return json(400, { error: "name, spec, owner required" });
        return json(200, this.mount(body.name, body.spec, body.owner));
      }

      if (path === "/mounts" && req.method === "GET") {
        return json(200, { mounts: [...this.mounts.values()].map((m) => this.info(m)) });
      }

      const toolsMatch = path.match(/^\/mounts\/([^/]+)\/tools$/);
      if (toolsMatch && req.method === "GET") {
        const mount = this.mounts.get(decodeURIComponent(toolsMatch[1]!));
        if (!mount) return json(404, { error: `no mount named ${decodeURIComponent(toolsMatch[1]!)}` });
        // Await-on-use: the manifest request is the first thing a booting
        // client needs, so it waits for readiness rather than racing it.
        await mount.ensure.catch(() => {});
        if (mount.status === "failed") return json(502, { error: `mount failed: ${mount.error}` });
        return json(200, { owner: mount.owner, tools: mount.manifest });
      }

      const callMatch = path.match(/^\/mounts\/([^/]+)\/call$/);
      if (callMatch && req.method === "POST") {
        const mount = this.mounts.get(decodeURIComponent(callMatch[1]!));
        if (!mount) return json(404, { error: `no mount named ${decodeURIComponent(callMatch[1]!)}` });
        const body = (await req.json()) as {
          tool: string;
          arguments?: unknown;
          principal?: string;
          authorizedBy?: string;
        };
        if (!body?.tool) return json(400, { error: "tool required" });

        // Ownership: the owner calls freely; anyone else must arrive with the
        // authority chain the harness resolved (a grant id). One structural
        // exception: a mount owned by the org itself ("org:<name>") is every
        // enrolled member's to use — that is what org-level means — and the
        // audit still records exactly who used it. Shape-enforced and audited;
        // see the header comment for what this does NOT yet prove.
        const principal = body.principal ?? "unknown";
        const orgOwned = mount.owner === `org:${this.identity.org}` && this.identity.isActiveUser(principal);
        if (principal !== mount.owner && !orgOwned && !body.authorizedBy) {
          this.record({
            ts: this.iso(), kind: "denied", mount: mount.name, tool: body.tool,
            principal, detail: `owner is ${mount.owner}, no authorizedBy presented`,
          });
          return json(403, { error: `mount '${mount.name}' is owned by ${mount.owner}; a non-owner call needs authorizedBy` });
        }

        await mount.ensure.catch(() => {});
        if (mount.status === "failed") return json(502, { error: `mount failed: ${mount.error}` });

        try {
          const output = await mount.client.callTool(body.tool, body.arguments ?? {});
          this.record({
            ts: this.iso(), kind: "call", mount: mount.name, tool: body.tool,
            principal, ...(body.authorizedBy ? { authorizedBy: body.authorizedBy } : {}), ok: true,
          });
          return json(200, { output });
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          this.record({
            ts: this.iso(), kind: "call", mount: mount.name, tool: body.tool,
            principal, ok: false, detail,
          });
          return json(502, { error: detail });
        }
      }

      const delMatch = path.match(/^\/mounts\/([^/]+)$/);
      if (delMatch && req.method === "DELETE") {
        const mount = this.mounts.get(decodeURIComponent(delMatch[1]!));
        if (!mount) return json(404, { error: `no mount named ${decodeURIComponent(delMatch[1]!)}` });
        mount.client.close();
        this.mounts.delete(mount.name);
        this.record({ ts: this.iso(), kind: "unmount", mount: mount.name });
        this.saveMounts();
        return json(200, { unmounted: mount.name });
      }

      if (path === "/audit" && req.method === "GET") {
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 1000);
        // Queryable: ?kind=&principal=&mount= narrow before the limit applies,
        // so "the last 50 denials for kabir" is one request.
        const kind = url.searchParams.get("kind");
        const principal = url.searchParams.get("principal");
        const mountName = url.searchParams.get("mount");
        const filtered = this.audit.filter(
          (e) =>
            (kind === null || e.kind === kind) &&
            (principal === null || e.principal === principal) &&
            (mountName === null || e.mount === mountName),
        );
        return json(200, { entries: filtered.slice(-limit) });
      }

      return json(404, { error: "not found" });
    } catch (e) {
      return json(500, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}
