// Phase 3: member mounts. A user's identity token manages the mounts under
// their principal; keys are owner-scoped so two members' same-named
// integrations coexist; tool defs carry the owner in name and capability so
// approvals route to the right person.
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ToolCtx } from "@secondaxis/core";
import { GatewayServer } from "../src/server";
import { GatewayClient, mountToolDefs } from "../src/client";

const JIRA = join(import.meta.dir, "../../mcp-mocks/src/jira.ts");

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

const jiraSpec = { command: "bun", args: [JIRA] };

describe("member mounts", () => {
  test("a member pushes a mount under their own principal; keys are owner-scoped", async () => {
    const { url, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir");
    const aakash = gw.identity.addUser("aakash");

    const pushed = await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "jira", spec: jiraSpec });
    expect(pushed.status).toBe(200);
    expect(((await pushed.json()) as { name: string; owner: string }).name).toBe("kabir/jira");

    // Same integration name, different owner — no collision.
    const pushed2 = await req(url, aakash.token, "/identity/users/aakash/mounts", "POST", { name: "jira", spec: jiraSpec });
    expect(pushed2.status).toBe(200);

    expect(gw.mountsOwnedBy("kabir").map((m) => m.name)).toEqual(["kabir/jira"]);
    expect(gw.mountsOwnedBy("aakash").map((m) => m.name)).toEqual(["aakash/jira"]);

    const listed = await req(url, kabir.token, "/identity/users/kabir/mounts", "GET");
    expect(((await listed.json()) as { mounts: Array<{ owner: string }> }).mounts[0]!.owner).toBe("kabir");
  });

  test("nobody manages another member's mounts; strangers get 401", async () => {
    const { url, gw } = startGateway();
    gw.identity.addUser("kabir");
    const aakash = gw.identity.addUser("aakash");

    expect((await req(url, aakash.token, "/identity/users/kabir/mounts", "POST", { name: "jira", spec: jiraSpec })).status).toBe(403);
    expect((await req(url, null, "/identity/users/kabir/mounts", "GET")).status).toBe(401);
    expect((await req(url, "sau_forged", "/identity/users/kabir/mounts", "GET")).status).toBe(401);
  });

  test("mount names that would break the key or the tool name are refused", async () => {
    const { url, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir");
    expect((await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "ji/ra", spec: jiraSpec })).status).toBe(400);
    expect((await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "", spec: jiraSpec })).status).toBe(400);
    expect((await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "jira" })).status).toBe(400);
  });

  test("tool defs carry the owner in name and capability, and route through the real key", async () => {
    const { url, admin, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir");
    await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "jira", spec: jiraSpec });

    const client = new GatewayClient(url, admin);
    const defs = await mountToolDefs(client, "kabir/jira", "kabir");
    expect(defs.length).toBeGreaterThan(0);
    const names = defs.map((d) => d.spec.name);
    for (const n of names) expect(n.startsWith("mcp__kabir-jira__")).toBe(true);
    // Model-safe charset throughout.
    for (const n of names) expect(/^[a-zA-Z0-9_-]+$/.test(n)).toBe(true);
    expect(defs[0]!.capability(undefined)).toBe("mcp:kabir/jira");

    // The owner's own call executes against the real mount key.
    const list = defs.find((d) => d.spec.name === "mcp__kabir-jira__list_issues")!;
    const asKabir = { author: { kind: "user", id: "kabir" }, executedAs: { kind: "user", id: "kabir" }, authorizedBy: "self" };
    const output = await list.run({}, asKabir as unknown as ToolCtx);
    expect(output).toContain("LOX-");
  });

  test("a non-owner call without an authority chain is refused at the gateway and audited", async () => {
    const { url, admin, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir");
    await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "jira", spec: jiraSpec });

    const client = new GatewayClient(url, admin);
    const defs = await mountToolDefs(client, "kabir/jira", "kabir");
    const list = defs.find((d) => d.spec.name === "mcp__kabir-jira__list_issues")!;
    const asAakash = { author: { kind: "user", id: "aakash" } };
    const output = await list.run({}, asAakash as unknown as ToolCtx);
    expect(output).toContain("owned by kabir");

    const audit = await req(url, admin, "/audit?limit=10", "GET");
    const entries = ((await audit.json()) as { entries: Array<{ kind: string; principal?: string }> }).entries;
    expect(entries.some((e) => e.kind === "denied" && e.principal === "aakash")).toBe(true);
  });

  test("a member deletes their own mount; the slash key round-trips the wire", async () => {
    const { url, gw } = startGateway();
    const kabir = gw.identity.addUser("kabir");
    await req(url, kabir.token, "/identity/users/kabir/mounts", "POST", { name: "jira", spec: jiraSpec });

    const gone = await req(url, kabir.token, "/identity/users/kabir/mounts/jira", "DELETE");
    expect(gone.status).toBe(200);
    expect(gw.mountsOwnedBy("kabir")).toEqual([]);
  });
});
