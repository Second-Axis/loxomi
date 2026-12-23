// Phase 2: the user profile — the personal layer synced to the org. A user's
// own identity token authorizes their profile; anyone else's is off-limits
// except to the org admin bearer.
import { afterEach, describe, expect, test } from "bun:test";
import { GatewayServer } from "../src/server";

let gws: GatewayServer[] = [];
afterEach(() => {
  for (const g of gws) g.stop();
  gws = [];
});

function startGateway(): { url: string; admin: string; gw: GatewayServer } {
  const gw = new GatewayServer({ port: 0, org: "acme" });
  gws.push(gw);
  const { url } = gw.start();
  return { url, admin: gw.token, gw };
}

const req = (url: string, bearer: string | null, path: string, method: string, body?: unknown) =>
  fetch(`${url}${path}`, {
    method,
    headers: {
      ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}),
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("gateway /identity profile + me", () => {
  test("a user pushes and reads their own profile with their identity token", async () => {
    const { url, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir", { name: "Kabir" });

    const contracts = [{ id: "human-voice", tools: "mcp__gmail__*", mode: "sign", terms: "write like a person" }];
    const put = await req(url, kabir.token, "/identity/users/kabir/profile", "PUT", { contracts });
    expect(put.status).toBe(200);

    const got = await req(url, kabir.token, "/identity/users/kabir/profile", "GET");
    expect(got.status).toBe(200);
    const body = (await got.json()) as { profile: { contracts: unknown[] } };
    expect(body.profile.contracts).toEqual(contracts);

    // The registry view the org server reads agrees with the HTTP view.
    expect((gw.identity.profileOf("kabir") as { contracts: unknown[] }).contracts).toEqual(contracts);
  });

  test("one member cannot read or write another member's profile", async () => {
    const { url, gw } = startGateway();
    gw.identity.addUser("kabir");
    const aakash = gw.identity.addUser("aakash");

    expect((await req(url, aakash.token, "/identity/users/kabir/profile", "PUT", { contracts: [] })).status).toBe(403);
    expect((await req(url, aakash.token, "/identity/users/kabir/profile", "GET")).status).toBe(403);
  });

  test("the org admin bearer can touch any profile; strangers cannot", async () => {
    const { url, admin, gw } = startGateway();
    gw.identity.addUser("kabir");

    expect((await req(url, admin, "/identity/users/kabir/profile", "PUT", { note: "set by admin" })).status).toBe(200);
    expect((await req(url, null, "/identity/users/kabir/profile", "GET")).status).toBe(401);
    expect((await req(url, "sau_forged", "/identity/users/kabir/profile", "GET")).status).toBe(401);
  });

  test("profiles must be JSON objects and under the size cap", async () => {
    const { url, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir");

    expect((await req(url, kabir.token, "/identity/users/kabir/profile", "PUT", ["not", "an", "object"])).status).toBe(400);
    const huge = { blob: "x".repeat(600_000) };
    expect((await req(url, kabir.token, "/identity/users/kabir/profile", "PUT", huge)).status).toBe(413);
  });

  test("a profile pushed for an unknown user 404s (admin path)", async () => {
    const { url, admin } = startGateway();
    expect((await req(url, admin, "/identity/users/ghost/profile", "PUT", {})).status).toBe(404);
  });

  test("/identity/me answers to a bare identity token", async () => {
    const { url, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir", { name: "Kabir", role: "admin" });

    const me = await req(url, kabir.token, "/identity/me", "GET");
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      principal: { kind: "user", id: "kabir", name: "Kabir" },
      org: "acme",
      role: "admin",
    });
    expect((await req(url, "sau_forged", "/identity/me", "GET")).status).toBe(401);
  });

  test("profiles survive a registry restart", async () => {
    const { GatewayServer: GS } = await import("../src/server");
    const dir = await import("node:fs/promises").then((fs) => fs.mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/sax-prof-`));
    const path = `${dir}/identity.json`;
    const g1 = new GS({ port: 0, org: "acme", identityPersistPath: path });
    gws.push(g1);
    g1.start();
    const kabir = g1.identity.addUser("kabir");
    g1.identity.setProfile("kabir", { contracts: [{ id: "x", mode: "sign", terms: "t" }] });

    const g2 = new GS({ port: 0, org: "acme", identityPersistPath: path });
    gws.push(g2);
    g2.start();
    expect((g2.identity.profileOf("kabir") as { contracts: unknown[] }).contracts).toHaveLength(1);
    expect(g2.identity.verify(kabir.token)?.principal.id).toBe("kabir");
  });
});
