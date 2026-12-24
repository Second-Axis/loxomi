// Is this IP address on the public internet? Used before a request goes to an address that somebody else named:
// a teammate's MCP server (packages/cli/src/memberMcps.ts) and a sign-in program's own description (mcpClients.ts).
import { BlockList, isIP } from "node:net";

// Everything that is not the public internet (IANA special-purpose registries).
const inside = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3]] as const) inside.addSubnet(net, bits, "ipv4");
// Global unicast is 2000::/3. Inside it: special-purpose and documentation ranges, and 6to4, which can carry a private IPv4 address.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) inside.addSubnet(net, bits, "ipv6");
export const publicAddress = (ip: string) => isIP(ip) === 4 ? !inside.check(ip, "ipv4") : isIP(ip) === 6 && global6.check(ip, "ipv6") && !inside.check(ip, "ipv6");
