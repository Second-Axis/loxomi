// Phase 1 of the org plane: identity. The registry is the root of trust for
// every later phase, so these tests pin its whole contract — minting, verify,
// rotation, revocation, persistence, and the HTTP surface on the gateway.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayServer } from "../src/server";
import { IdentityRegistry } from "../src/identity";

describe("IdentityRegistry", () => {
  test("mints a token that verifies back to the enrolled principal", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    const { user, token } = reg.addUser("kabir", { name: "Kabir", role: "member" });
    expect(user).toEqual({ id: "kabir", name: "Kabir", role: "member", createdAt: user.createdAt, revoked: false });
    expect(token.startsWith("sau_")).toBe(true);

    const verified = reg.verify(token);
    expect(verified).toEqual({
      principal: { kind: "user", id: "kabir", name: "Kabir" },
      org: "acme",
      role: "member",
    });
  });

  test("an unknown or garbage token verifies to null", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    reg.addUser("kabir");
    expect(reg.verify("sau_not-a-real-token")).toBeNull();
    expect(reg.verify("")).toBeNull();
  });

  test("role defaults to member; admin must be explicit", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    const member = reg.addUser("kabir");
    const admin = reg.addUser("aakash", { role: "admin" });
    expect(reg.verify(member.token)?.role).toBe("member");
    expect(reg.verify(admin.token)?.role).toBe("admin");
  });

  test("double enrollment is refused while the user is active", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    reg.addUser("kabir");
    expect(() => reg.addUser("kabir")).toThrow(/already enrolled/);
  });

  test("ids that could smuggle structure are refused", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    expect(() => reg.addUser("")).toThrow(/invalid user id/);
    expect(() => reg.addUser("user:kabir")).toThrow(/invalid user id/);
    expect(() => reg.addUser("ka bir")).toThrow(/invalid user id/);
  });

  test("revoke kills the token; reissue mints a fresh one and revives the user", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    const { token } = reg.addUser("kabir");
    reg.revoke("kabir");
    expect(reg.verify(token)).toBeNull();

    const reissued = reg.reissueToken("kabir");
    expect(reg.verify(token)).toBeNull(); // the old token stays dead
    expect(reg.verify(reissued.token)?.principal.id).toBe("kabir");
    expect(reissued.user.revoked).toBe(false);
  });

  test("reissue invalidates the previous token even without a revoke", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    const first = reg.addUser("kabir");
    const second = reg.reissueToken("kabir");
    expect(reg.verify(first.token)).toBeNull();
    expect(reg.verify(second.token)?.principal.id).toBe("kabir");
  });

  test("listUsers exposes no token material", () => {
    const reg = new IdentityRegistry({ org: "acme" });
    reg.addUser("kabir");
    const listed = reg.listUsers()[0] as unknown as Record<string, unknown>;
    expect(listed.tokenHash).toBeUndefined();
    expect(Object.keys(listed).sort()).toEqual(["createdAt", "id", "revoked", "role"]);
  });

  test("persistence: a restarted registry still verifies tokens minted before", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-id-"));
    const path = join(dir, "identity.json");
    const reg1 = new IdentityRegistry({ org: "acme", persistPath: path });
    const { token } = reg1.addUser("kabir", { name: "Kabir" });
    reg1.addUser("aakash", { role: "admin" });

    const reg2 = new IdentityRegistry({ org: "acme", persistPath: path });
    expect(reg2.verify(token)?.principal).toEqual({ kind: "user", id: "kabir", name: "Kabir" });
    expect(reg2.listUsers().map((u) => u.id).sort()).toEqual(["aakash", "kabir"]);
  });

  test("the snapshot on disk stores hashes, never raw tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-id-"));
    const path = join(dir, "identity.json");
    const reg = new IdentityRegistry({ org: "acme", persistPath: path });
    const { token } = reg.addUser("kabir");
    expect(readFileSync(path, "utf8")).not.toContain(token);
  });

  test("a snapshot from a different org is refused, not silently merged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-id-"));
    const path = join(dir, "identity.json");
    new IdentityRegistry({ org: "acme", persistPath: path }).addUser("kabir");
    expect(() => new IdentityRegistry({ org: "globex", persistPath: path })).toThrow(/belongs to org 'acme'/);
  });
});

describe("gateway /identity routes", () => {
  let gws: GatewayServer[] = [];
  afterEach(() => {
    for (const g of gws) g.stop();
    gws = [];
  });

  function startGateway(): { url: string; token: string; gw: GatewayServer } {
    const gw = new GatewayServer({ port: 0, org: "acme" });
    gws.push(gw);
    const { url } = gw.start();
    return { url, token: gw.token, gw };
  }

  const call = (url: string, token: string | null, path: string, method: string, body?: unknown) =>
    fetch(`${url}${path}`, {
      method,
      headers: {
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  test("enroll → verify → revoke over HTTP, with the raw token appearing exactly once", async () => {
    const { url, token } = startGateway();

    const enrolled = await call(url, token, "/identity/users", "POST", { id: "kabir", name: "Kabir" });
    expect(enrolled.status).toBe(200);
    const minted = (await enrolled.json()) as { user: { id: string }; token: string };
    expect(minted.user.id).toBe("kabir");
    expect(minted.token.startsWith("sau_")).toBe(true);

    const verified = await call(url, token, "/identity/verify", "POST", { token: minted.token });
    expect(verified.status).toBe(200);
    expect(((await verified.json()) as { principal: { id: string } }).principal.id).toBe("kabir");

    const listed = await call(url, token, "/identity/users", "GET");
    const users = (await listed.json()) as { org: string; users: Array<Record<string, unknown>> };
    expect(users.org).toBe("acme");
    expect(users.users[0]!.tokenHash).toBeUndefined();

    const revoked = await call(url, token, "/identity/users/kabir/revoke", "POST");
    expect(revoked.status).toBe(200);
    const dead = await call(url, token, "/identity/verify", "POST", { token: minted.token });
    expect(dead.status).toBe(401);
  });

  test("identity routes are behind the gateway bearer", async () => {
    const { url } = startGateway();
    const noAuth = await call(url, null, "/identity/users", "POST", { id: "mallory" });
    expect(noAuth.status).toBe(401);
    const badAuth = await call(url, "sgw_wrong", "/identity/users", "GET");
    expect(badAuth.status).toBe(401);
  });

  test("duplicate enrollment is a 409; reissue rotates over HTTP", async () => {
    const { url, token } = startGateway();
    await call(url, token, "/identity/users", "POST", { id: "kabir" });
    const dup = await call(url, token, "/identity/users", "POST", { id: "kabir" });
    expect(dup.status).toBe(409);

    const rotated = await call(url, token, "/identity/users/kabir/token", "POST");
    expect(rotated.status).toBe(200);
    const fresh = (await rotated.json()) as { token: string };
    const verified = await call(url, token, "/identity/verify", "POST", { token: fresh.token });
    expect(verified.status).toBe(200);
  });

  test("mount/audit behavior is untouched by identity (fundamentals intact)", async () => {
    const { url, token } = startGateway();
    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    const mounts = await call(url, token, "/mounts", "GET");
    expect(mounts.status).toBe(200);
    expect(((await mounts.json()) as { mounts: unknown[] }).mounts).toEqual([]);
  });
});
