// The owner's side of joining from LM.app: turns the one-time code that the host made into the text that LM.app takes.
import { readConnectorConfig, type ConnectorConfig } from "../remote-vendor/connectorConfig";
import { encodeInvite, type NoInvite } from "./invite";

export type Invited = { invite: string } | NoInvite;
/** dir: tests. */
export function invited(workspace: string, member: string, code: string, dir?: string): Invited {
  let c: ConnectorConfig | null = null;
  try { c = readConnectorConfig(dir); } catch { /* as if it were off */ }
  if (!member.includes("@")) return { inviteProblem: "no_email" };
  if (!c?.enabled) return { inviteProblem: "remote_off" };
  if (!c.workspaces.includes(workspace)) return { inviteProblem: "remote_off", elsewhere: true };
  const page = c.local?.publicUrl ?? c.pageUrl;
  const invite = page && c.nativeClientId ? encodeInvite({ page, workspace, code, email: member }) : undefined;
  return invite ? { invite } : { inviteProblem: "not_set_up", ...(page ? { page } : {}) };
}
