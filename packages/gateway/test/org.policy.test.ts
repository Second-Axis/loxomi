// Phase 4: org scope at the gateway. Policy is bound by the admin and read by
// every member; a mount owned by the org itself is every enrolled member's to
// use — with the audit still naming exactly who used it.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayServer, type OrgPolicy } from "../src/server";

const JIRA = join(import.meta.dir, "../../mcp-mocks/src/jira.ts");

let gws: GatewayServer[] = [];
afterEach(() => {
  for (const g of gws) g.stop();
  gws = [];
});

const req = (url: string, bearer: string | null, path: string, method: string, body?: unknown) =>
  fetch(`${url}${path}`, {
    method,
    headers: {
      ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}),
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("org policy routes", () => {
  test("admin binds policy; members read it; members cannot write it", async () => {
    const gw = new GatewayServer({ port: 0, org: "acme" });
    gws.push(gw);
    const { url } = gw.start();
    const kabir = gw.identity.addUser("kabir");

    const policy: OrgPolicy = {
      contracts: [{ id: "data-handling", tools: "mcp__org-snowflake__*", mode: "sign", terms: "no exports without review" }],
      patterns: { bash: { "rm *": "deny" } },
    };
    expect((await req(url, gw.token, "/policy", "PUT", policy)).status).toBe(200);
    expect((await req(url, kabir.token, "/policy", "PUT", policy)).status).toBe(403);
    expect((await req(url, "sgw_wrong", "/policy", "GET")).status).toBe(401);

    const read = await req(url, kabir.token, "/policy", "GET");
    expect(read.status).toBe(200);
    expect(((await read.json()) as { policy: OrgPolicy }).policy).toEqual(policy);
  });

  test("a policy push fires the change hook and survives a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-orgpol-"));
    const path = join(dir, "org-policy.json");
    const seen: OrgPolicy[] = [];
    const g1 = new GatewayServer({ port: 0, org: "acme", orgPolicyPath: path, onPolicyChange: (p) => seen.push(p) });
    gws.push(g1);
    const { url } = g1.start();

    const policy: OrgPolicy = { patterns: { bash: { "curl *": "ask" } } };
    await req(url, g1.token, "/policy", "PUT", policy);
    expect(seen).toEqual([policy]);

    const g2 = new GatewayServer({ port: 0, org: "acme", orgPolicyPath: path });
    gws.push(g2);
    g2.start();
    expect(g2.policyOf()).toEqual(policy);
  });

  test("malformed policy bodies are refused", async () => {
    const gw = new GatewayServer({ port: 0, org: "acme" });
    gws.push(gw);
    const { url } = gw.start();
    expect((await req(url, gw.token, "/policy", "PUT", ["not", "an", "object"])).status).toBe(400);
  });
});

describe("org-owned mounts", () => {
  test("an enrolled member calls an org mount with no grant; outsiders and the revoked cannot", async () => {
    const gw = new GatewayServer({ port: 0, org: "acme" });
    gws.push(gw);
    const { url } = gw.start();
    gw.identity.addUser("kabir");
    gw.identity.addUser("mallory-was-here"); // enrolled, then revoked below
    gw.identity.revoke("mallory-was-here");

    gw.mount("org/jira", { command: "bun", args: [JIRA] }, "org:acme");

    const call = (principal: string) =>
      req(url, gw.token, `/mounts/${encodeURIComponent("org/jira")}/call`, "POST", {
        tool: "list_issues",
        arguments: {},
        principal,
      });

    const kabirCall = await call("kabir");
    expect(kabirCall.status).toBe(200);
    expect(((await kabirCall.json()) as { output: string }).output).toContain("LOX-");

    expect((await call("stranger")).status).toBe(403);
    expect((await call("mallory-was-here")).status).toBe(403);

    // The audit names who used the org's integration.
    const audit = await req(url, gw.token, "/audit?limit=10", "GET");
    const entries = ((await audit.json()) as { entries: Array<{ kind: string; principal?: string; mount?: string }> }).entries;
    expect(entries.some((e) => e.kind === "call" && e.principal === "kabir" && e.mount === "org/jira")).toBe(true);
    expect(entries.some((e) => e.kind === "denied" && e.principal === "stranger")).toBe(true);
  });

  test("org allowance is scoped to THIS org's owner string, not any org:* label", async () => {
    const gw = new GatewayServer({ port: 0, org: "acme" });
    gws.push(gw);
    const { url } = gw.start();
    gw.identity.addUser("kabir");
    gw.mount("other/jira", { command: "bun", args: [JIRA] }, "org:globex");

    const res = await req(url, gw.token, `/mounts/${encodeURIComponent("other/jira")}/call`, "POST", {
      tool: "list_issues",
      arguments: {},
      principal: "kabir",
    });
    expect(res.status).toBe(403);
  });
});
