// What the page's server does with a request for a team's project (lib/bridge.ts sends it here): it goes to the team's relay
// and comes back in the shapes that a local project's answers have.
import { Failure } from "../projects";
import type { Project } from "../protocol";
import { leave } from "./join";
import { memberAdapter } from "./member";
import { check, teamCall, teamNow } from "./relay";
import { record, records } from "./store";

export const teamProjects = (): Project[] => records().map(r => ({ id: r.joined.project.id, name: r.joined.project.name, team: r.joined }));

type Body = Record<string, unknown>;
const adapt = memberAdapter(async <T>(params: Body, signal?: AbortSignal) =>
  (await teamCall(params.project as string, params, signal ?? AbortSignal.timeout(60_000))).json() as Promise<T>,
  (status, message, code) => new Failure(status, message, code), id => record(id));

// Fields and names that only a local host knows. Settings sends them for every project.
const renamed: Record<string, string> = { "account-remove": "subscription-remove", "account-refresh": "subscription-refresh" };
function forHost({ open: _, passive: _p, ...b }: Body): Body {
  return typeof b.op === "string" && Object.hasOwn(renamed, b.op) ? { ...b, op: renamed[b.op] } : b;
}

const own: Record<string, string[]> = { "team-now": [], "team-check": [], "team-leave": ["confirm", "here"] };
/** chat: an op of an agent chat, which the owner's side answers as this bridge would. */
export async function teamRequest(b: Body, project: Project, signal: AbortSignal, chat: boolean): Promise<unknown> {
  const op = typeof b.op === "string" ? b.op : "";
  if (Object.hasOwn(own, op)) {
    if (!Object.keys(b).every(k => k === "op" || k === "project" || own[op]!.includes(k))) throw new Failure(400, "Unexpected field.");
    if (op === "team-now") return teamNow(project.id) ?? { state: "ok" };
    if (op === "team-check") return check(project.id);
    if (b.confirm !== project.id || (b.here !== undefined && b.here !== true)) throw new Failure(400, "Confirm that you want to leave.");
    return leave(project.id, b.here === true, r => adapt({ op: "member-remove", project: project.id, factory: r.joined.factory.id,
      member: r.joined.me.id, confirm: r.joined.me.id }, signal));
  }
  return chat ? teamCall(project.id, b, signal) : adapt(forHost(b), signal);
}
