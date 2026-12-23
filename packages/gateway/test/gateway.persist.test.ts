// Phase 5: the gateway's standing state survives restarts — mount
// registrations re-mount on boot (lazy connects, as ever) — and the audit is
// queryable, because "show me kabir's denials" is the question compliance
// actually asks.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayServer } from "../src/server";
import { GatewayClient } from "../src/client";

const JIRA = join(import.meta.dir, "../../mcp-mocks/src/jira.ts");

let gws: GatewayServer[] = [];
afterEach(() => {
  for (const g of gws) g.stop();
  gws = [];
});

describe("mount persistence", () => {
  test("member and org mounts re-mount after a restart and stay callable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-gwp-"));
    const mountsPath = join(dir, "mounts.json");
    const idPath = join(dir, "identity.json");

    const g1 = new GatewayServer({ port: 0, org: "acme", mountsPersistPath: mountsPath, identityPersistPath: idPath });
    gws.push(g1);
    g1.start();
    g1.identity.addUser("kabir");
    g1.mount("kabir/jira", { command: "bun", args: [JIRA] }, "kabir");
    g1.mount("org/jira", { command: "bun", args: [JIRA] }, "org:acme");
    g1.stop();
    gws.pop();

    const g2 = new GatewayServer({ port: 0, org: "acme", mountsPersistPath: mountsPath, identityPersistPath: idPath });
    gws.push(g2);
    const { url } = g2.start();
    expect(g2.mountsOwnedBy("kabir").map((m) => m.name)).toEqual(["kabir/jira"]);
    expect(g2.mountsOwnedBy("org:acme").map((m) => m.name)).toEqual(["org/jira"]);

    // Await-on-use still holds: first call after boot waits for readiness.
    const client = new GatewayClient(url, g2.token);
    const out = await client.call("kabir/jira", "list_issues", {}, { principal: "kabir" });
    expect(out).toContain("LOX-");
  });

  test("an unmount is durable too", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-gwp2-"));
    const mountsPath = join(dir, "mounts.json");
    const g1 = new GatewayServer({ port: 0, org: "acme", mountsPersistPath: mountsPath });
    gws.push(g1);
    const { url } = g1.start();
    const kabir = g1.identity.addUser("kabir");
    await fetch(`${url}/identity/users/kabir/mounts`, {
      method: "POST",
      headers: { authorization: `Bearer ${kabir.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "jira", spec: { command: "bun", args: [JIRA] } }),
    });
    await fetch(`${url}/identity/users/kabir/mounts/jira`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${kabir.token}` },
    });
    g1.stop();
    gws.pop();

    const g2 = new GatewayServer({ port: 0, org: "acme", mountsPersistPath: mountsPath });
    gws.push(g2);
    g2.start();
    expect(g2.mountsOwnedBy("kabir")).toEqual([]);
  });
});

describe("queryable audit", () => {
  test("kind, principal, and mount filters narrow before the limit", async () => {
    const gw = new GatewayServer({ port: 0, org: "acme" });
    gws.push(gw);
    const { url } = gw.start();
    gw.identity.addUser("kabir");
    gw.mount("kabir/jira", { command: "bun", args: [JIRA] }, "kabir");

    const client = new GatewayClient(url, gw.token);
    await client.call("kabir/jira", "list_issues", {}, { principal: "kabir" });
    await client.call("kabir/jira", "list_issues", {}, { principal: "aakash" }); // denied: no grant

    const q = async (qs: string) => {
      const res = await fetch(`${url}/audit?${qs}`, { headers: { authorization: `Bearer ${gw.token}` } });
      return ((await res.json()) as { entries: Array<{ kind: string; principal?: string }> }).entries;
    };

    const denials = await q("kind=denied");
    expect(denials).toHaveLength(1);
    expect(denials[0]!.principal).toBe("aakash");

    expect((await q("principal=kabir&kind=call")).every((e) => e.principal === "kabir" && e.kind === "call")).toBe(true);
    expect(await q("mount=kabir/jira&kind=denied&principal=kabir")).toHaveLength(0);
  });
});
