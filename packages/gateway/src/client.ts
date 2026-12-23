// The thin client agents use. Mount specs are pushed to the gateway (which
// answers instantly and connects in the background), manifests are fetched to
// build ToolDefs, and each call is proxied with the authority chain the
// harness resolved — requester and authorizedBy ride along so the gateway's
// audit sees who acted on whose grant. From the loop's perspective the result
// is indistinguishable from a local mount: same tool names, same capability,
// same MountedMcp shape.

import type { McpServerSpec, McpToolInfo, MountedMcp, ToolDef } from "@secondaxis/core";
import { mcpCapability } from "@secondaxis/core";

export class GatewayClient {
  constructor(
    readonly url: string,
    private token: string,
  ) {}

  private async req(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  async mount(name: string, spec: McpServerSpec, owner: string): Promise<void> {
    const res = await this.req("/mounts", { method: "POST", body: JSON.stringify({ name, spec, owner }) });
    if (!res.ok) throw new Error(`gateway mount '${name}' failed: HTTP ${res.status} ${await res.text().catch(() => "")}`);
  }

  async tools(name: string): Promise<McpToolInfo[]> {
    const res = await this.req(`/mounts/${encodeURIComponent(name)}/tools`);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `gateway tools '${name}': HTTP ${res.status}`);
    }
    return ((await res.json()) as { tools: McpToolInfo[] }).tools;
  }

  async call(name: string, tool: string, args: unknown, authority: { principal: string; authorizedBy?: string }): Promise<string> {
    const res = await this.req(`/mounts/${encodeURIComponent(name)}/call`, {
      method: "POST",
      body: JSON.stringify({
        tool,
        arguments: args ?? {},
        principal: authority.principal,
        ...(authority.authorizedBy !== undefined ? { authorizedBy: authority.authorizedBy } : {}),
      }),
    });
    const body = (await res.json().catch(() => null)) as { output?: string; error?: string } | null;
    if (!res.ok) return `error: ${body?.error ?? `gateway HTTP ${res.status}`}`;
    return body?.output ?? "(no output)";
  }
}

/** A mount key becomes a model-safe tool-name segment: "kabir/jira" →
 *  "kabir-jira". Routing always uses the real key; only the name is mangled. */
const toolSegment = (mountKey: string) => mountKey.replace(/[^a-zA-Z0-9_-]/g, "-");

function toolDefFor(gw: GatewayClient, server: string, owner: string, info: McpToolInfo): ToolDef {
  return {
    spec: {
      name: `mcp__${toolSegment(server)}__${info.name}`,
      description: info.description ?? `${info.name} (via ${server})`,
      inputSchema: info.inputSchema ?? { type: "object", properties: {} },
    },
    grounded: false,
    capability: () => mcpCapability(server),
    run: async (input, ctx) => {
      // The loop resolved the authority before this ran: executedAs is whose
      // power the call runs under, authorizedBy the grant that allowed it.
      // Self-use resolves to the owner with "self" — the gateway's owner
      // check and its audit line both want exactly these.
      const principal = ctx.executedAs?.id ?? ctx.author.id;
      const authorizedBy = ctx.authorizedBy && ctx.authorizedBy !== "self" ? ctx.authorizedBy : undefined;
      try {
        return await gw.call(server, info.name, input, {
          principal,
          ...(authorizedBy !== undefined ? { authorizedBy } : {}),
        });
      } catch (e) {
        return `error: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  };
}

/**
 * Mount every spec through the gateway and wrap the manifests as ToolDefs.
 * Same contract as core's mountMcpServers: best-effort per server, failures
 * reported, never thrown.
 */
export async function mountViaGateway(
  gw: GatewayClient,
  servers: Record<string, McpServerSpec>,
  owner: string,
): Promise<MountedMcp> {
  const tools: ToolDef[] = [];
  const capabilities: string[] = [];
  const failures: { server: string; error: string }[] = [];

  await Promise.all(
    Object.entries(servers).map(async ([name, spec]) => {
      try {
        await gw.mount(name, spec, owner);
        const infos = await gw.tools(name); // awaits gateway-side readiness
        capabilities.push(mcpCapability(name));
        for (const info of infos) tools.push(toolDefFor(gw, name, owner, info));
      } catch (e) {
        failures.push({ server: name, error: e instanceof Error ? e.message : String(e) });
      }
    }),
  );

  // Nothing to close client-side: the connections live at the gateway, warm,
  // shared with every other session — that is the point.
  return { tools, capabilities, failures, close: () => {} };
}

/**
 * Tool definitions for one already-registered mount — how a hosted session
 * pulls a roster member's integrations in after the fact. The mount was
 * pushed earlier (member mounts routes); this just fetches its manifest and
 * wraps it with the same names, capability, and authority forwarding a
 * boot-time mount would get.
 */
export async function mountToolDefs(gw: GatewayClient, mountKey: string, owner: string): Promise<ToolDef[]> {
  const infos = await gw.tools(mountKey);
  return infos.map((info) => toolDefFor(gw, mountKey, owner, info));
}
