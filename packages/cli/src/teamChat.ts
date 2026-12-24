// Teammates in agent chats (docs/factory-team.md). A turn a teammate starts, and every agent turn delegated
// from it, runs on the teammate's own account and never gets the owner's own integrations.

/** Tools a turn gets only when the owner initiated it: the owner's own MCP servers (mounted apart from the
 *  project's, see mcpMounts.ts), web search on the owner's key, and the owner's controls (the
 *  local web service, worker approvals, effort, and whatever changes agents, their instructions, schedules, skills or
 *  contracts). Project-scoped MCP servers committed to the repository are
 *  shared by design and stay available. AgentLoop withholds these entirely: not listed, not deferred, refused. */
/** The owner's controls that change what later runs for the owner. No work that a teammate started gets them, not even
 *  on a turn of the owner's about it (task 551). */
export const LASTING: ReadonlySet<string> = new Set(["factory_spawn", "factory_retire", "factory_prompt", "factory_revise", "monitors",
  "skill_save", "contract_bind", "contract_unbind"]);

export function ownerOnlyTools(personal: ReadonlySet<string> = new Set()): (name: string) => boolean {
  const controls = new Set(["web_search", "factory_web", "pending_approvals", "resolve_approval", "effort", "factory_team", "past_sessions", ...LASTING]);
  return (name) => personal.has(name) || controls.has(name);
}
