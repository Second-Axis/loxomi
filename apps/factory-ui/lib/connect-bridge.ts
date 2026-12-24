// Task 886: the owner's two steps for an outside program that signs in to LM's MCP address, on the hosted page only.
// The relay checked the program's request and filled in `client`, `redirectUri` and `codeChallenge`
// (packages/remote/src/mcpEntry.ts). A teammate's steps go through packages/remote/src/settings.ts to the same routes.
export const connectOps: Record<string, string[]> = { "connect-choices": ["client"], "connect-approve": ["client", "agent", "redirectUri", "codeChallenge"] };
type Api = <T>(path: string, body?: unknown) => Promise<T>;

export function connectProgram(b: Record<string, unknown>, api: Api) {
  if (b.op === "connect-choices") return api("/mcp/sign-in");
  return api("/mcp/sign-in", Object.fromEntries(connectOps["connect-approve"]!.map(k => [k, b[k]])));
}
