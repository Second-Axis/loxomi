// The MCP servers a session starts with. The owner's own servers are mounted apart from the project's committed
// ones, so a teammate's turn can be kept off exactly the owner's (teamChat.ownerOnlyTools).
import { mountMcpServers, type CapabilityBroker, type Principal, type ToolDef } from "@secondaxis/core";
import { GatewayClient, mountViaGateway } from "@secondaxis/gateway";
import { gatewayRef, mcpServerSpecs, personalMcpServers } from "./config";
import * as ui from "./ui";

/**
 * Mount the configured MCP servers and register each one's capability with
 * the broker, owned by the mounting user. That ownership is what makes a
 * shared session safe: a guest's call on a mounted tool routes an approval to
 * the person whose integration it is.
 */
export async function mountConfiguredMcp(
  workspaceDir: string,
  broker: CapabilityBroker,
  owner: Principal,
): Promise<ToolDef[] & { personal?: ReadonlySet<string> }> {
  const specs = mcpServerSpecs(workspaceDir);
  if (Object.keys(specs).length === 0) return [];
  // With a gateway configured, connections live there — warm, pooled, shared
  // across sessions — and this process holds only thin proxies.
  const gw = gatewayRef(workspaceDir);
  const mount = async (subset: typeof specs) => {
    if (Object.keys(subset).length === 0) return [];
    const mounted = gw
      ? await mountViaGateway(new GatewayClient(gw.url, gw.token), subset, owner.id)
      : await mountMcpServers(subset);
    for (const cap of mounted.capabilities) broker.registerCapability(cap, owner);
    for (const f of mounted.failures) {
      console.error(ui.metaLine(ui.symbols.error, `mcp '${f.server}' failed to mount: ${f.error}`, ui.c.yellow));
    }
    process.on("exit", () => mounted.close());
    return mounted.tools;
  };
  // The owner's own servers are mounted apart from the project's committed ones, so a teammate's turn can be
  // kept off exactly these tools (AgentLoop ownerOnlyTools).
  const personalNames = new Set(personalMcpServers(workspaceDir));
  const personal = await mount(Object.fromEntries(Object.entries(specs).filter(([name]) => personalNames.has(name))));
  const project = await mount(Object.fromEntries(Object.entries(specs).filter(([name]) => !personalNames.has(name))));
  return Object.assign([...personal, ...project], { personal: new Set(personal.map((t) => t.spec.name)) });
}
