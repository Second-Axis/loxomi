// Joining a team's project, from the owner's code to the project in the list. The code comes first and Google after it, so
// the person sees who the code is for, and a sign-in with another Google account doesn't use the code up.
import { randomBytes } from "node:crypto";
import { principal } from "../settings";
import { Failure } from "../projects";
import { GoogleError, startSignin, type Signin } from "./google";
import { bareCode, decodeInvite, type Invite } from "./invite";
import { dropLive, greet, pageConfig, relayRequest, signedIn, teamKeys, tooOld, type PageConfig } from "./relay";
import { canJoin, forget, markReturned, record, save, teamId, type TeamRecord } from "./store";
import type { Joined, JoinStep } from "./types";

type Attempt = { step: JoinStep; invite: Invite; team: PageConfig & { client: NonNullable<PageConfig["client"]> };
  /** Signing in again to a team that this Mac is in. Its code is long used. */
  again?: true; signin?: Signin; cancel?: () => void; at: number };
const attempts = new Map<string, Attempt>();
const KEEP_MS = 30 * 60_000, MOST = 20;

const problem = (code: string, message: string, retry = false) => Object.assign(new Failure(400, message, code), { retry });
/** What the owner's side says about a code, for a person who has only the owner to ask. */
const answers: Record<string, (i: Invite) => string> = {
  enrollment_invalid: () => "This code was used already, or the owner made a newer one. Ask the owner for a new code.",
  enrollment_mismatch: i => "This code was made for another person, and it is used up now. Ask the owner for a new code for " + i.email + ".",
  enrollment_rate_limited: () => "Too many tries. Wait ten minutes, then try again.",
};

function open(id: unknown) {
  for (const [key, a] of attempts) if (Date.now() - a.at > KEEP_MS) { a.cancel?.(); attempts.delete(key); }
  const a = typeof id === "string" ? attempts.get(id) : undefined;
  if (!a) throw new Failure(404, "That sign-in is over. Start again with the code.", "join_over");
  return a;
}

async function begin(invite: Invite, again?: true): Promise<JoinStep> {
  const team = await pageConfig(invite.page), { client } = team;
  if (!client) throw problem("not_set_up", "This team can't be joined from LM on the Mac yet. Ask the owner to update LM and to set up sign-in for the Mac app.");
  const id = randomBytes(16).toString("hex");
  const a: Attempt = { invite, team: { ...team, client }, again, at: Date.now(),
    step: { id, state: "waiting", email: invite.email, address: new URL(invite.page).host } };
  while (attempts.size >= MOST) { const [first, old] = [...attempts][0]!; old.cancel?.(); attempts.delete(first); }
  attempts.set(id, a);
  await ask(a);
  return a.step;
}

/** Sends the person to Google and goes on by itself when they come back. */
async function ask(a: Attempt) {
  const google = await startSignin(a.team.client, a.invite.email, markReturned);
  a.cancel = google.cancel;
  a.step = { id: a.step.id, email: a.step.email, address: a.step.address, state: "waiting", url: google.url };
  void google.done.then(signin => { a.signin = signin; return finish(a); }, e => failed(a, e));
}
function failed(a: Attempt, e: unknown) {
  const known = e instanceof Failure || e instanceof GoogleError;
  const code = known ? e.code ?? "refused" : "refused";
  const message = e instanceof Failure ? answers[code]?.(a.invite) ?? e.message : known ? e.message : "Something went wrong on this Mac. Try again.";
  a.step = { id: a.step.id, email: a.step.email, address: a.step.address, state: "failed",
    error: { code, message, ...(a.signin && (["owner_offline", "offline", "enrollment_rate_limited"].includes(code) || !known) ? { retry: true as const } : {}) } };
}

async function finish(a: Attempt) {
  a.step = { id: a.step.id, email: a.step.email, address: a.step.address, state: "joining" };
  try { a.step = { ...a.step, state: "joined", joined: await enter(a) }; }
  catch (e) { failed(a, e); }
}

async function enter({ invite, team, signin, again }: Attempt): Promise<Joined> {
  if (!signin) throw problem("refused", "Sign in with Google first.");
  if (signin.email !== invite.email) throw problem("wrong_account",
    "You signed in as " + signin.email + ", and " + (again ? "you joined as " : "the code is for ") + invite.email + ". Try again and choose " + invite.email + ". " +
    (again ? "" : "Your code still works."));
  const id = teamId(invite.page, invite.workspace), before = record(id);
  const to = { page: invite.page, relay: team.relay, owner: before?.joined.owner.name };
  const signal = AbortSignal.timeout(90_000);
  const send = async (body?: Record<string, unknown>) =>
    (await relayRequest(to, signin.idToken, body && { ...body, project: invite.workspace }, signal)).json() as Promise<Record<string, unknown>>;
  let who;
  try { who = await greet(to, signin.idToken, invite.workspace, signal); }
  catch (e) {
    if (e instanceof Failure && e.code === "app_too_old") throw problem("app_too_old", tooOld.replace("open the project", "use the code") + " Your code still works.");
    if (e instanceof Failure && e.code === "signin_needed") throw problem("wrong_account", "The team doesn't take " + signin.email + ". Ask the owner which Google account to use.");
    if (e instanceof Failure && e.code === "team_ended") throw problem("not_invited", "The owner hasn't added " + signin.email + " to this team, or removed it. Ask the owner for a new code.");
    throw e;
  }
  if (who.mode === "owner") throw problem("own_team", "This is your own team's project. Open its folder in LM on the Mac that runs it.");
  // Someone who is a member already, such as on a second Mac, gets in without using the code. The owner's side finds out that
  // someone was removed only when it is asked for more, so "member" may be out of date.
  let joined = who.mode === "member" ? await describe(id, invite.workspace, send).catch(e => {
    if (e instanceof Failure && e.code === "team_ended") return undefined;
    throw e;
  }) : undefined;
  if (!joined) {
    if (again) throw new Failure(403, "You aren't in this team any more. Ask the owner for a new code.", "team_ended");
    await send({ op: "enroll", enrollmentToken: invite.code });
    joined = await describe(id, invite.workspace, send);
  }
  const now: TeamRecord = { version: 1, page: invite.page, relay: team.relay, client: team.client, workspace: invite.workspace,
    email: signin.email, sub: signin.sub, joined: { ...joined, ...(before?.joined.folder ? { folder: before.joined.folder } : {}) },
    joinedAt: before?.joinedAt ?? new Date().toISOString() };
  dropLive(id);
  save(now);
  await signedIn(id, signin);
  return now.joined;
}

/** What the list and the page say about the team: names from the relay and the owner's host (cli teamCredentials.ts factories). */
async function describe(id: string, workspace: string, send: (body?: Record<string, unknown>) => Promise<Record<string, unknown>>): Promise<Joined> {
  const [session, list] = await Promise.all([send(), send({ op: "factories" })]);
  const text = (v: unknown, or: string) => typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : or;
  const at = (Array.isArray(session.workspaces) ? session.workspaces as Record<string, unknown>[] : []).find(w => w?.id === workspace);
  const f = (Array.isArray(list.factories) ? list.factories as Record<string, unknown>[] : [])[0] as
    { id?: unknown; remotes?: unknown; owner?: { name?: unknown }; you?: { id?: unknown; name?: unknown } } | undefined;
  const me = principal(f?.you?.id) ?? principal("user:" + text(session.email, ""));
  if (typeof f?.id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(f.id) || !me) throw new Failure(503, "The owner's LM gave an unexpected answer. Try again.", "owner_offline");
  const name = text(at?.name, "Team project");
  return { project: { id, name, remotes: (Array.isArray(f.remotes) ? f.remotes : []).filter((r): r is string => typeof r === "string" && r.length <= 300).slice(0, 20) },
    factory: { id: f.id, name }, owner: { name: text(f.owner?.name, "The owner") }, me: { id: me, name: text(f.you?.name, me.replace(/^user:/, "")) } };
}

/** The ops of the join screen, from the owner of this Mac's page only. */
export const joinOps: Record<string, string[]> = {
  "join-start": ["code"], "join-again": ["team"], "join-step": ["id"], "join-retry": ["id"], "join-cancel": ["id"],
};
export async function join(b: Record<string, unknown>): Promise<JoinStep | { ok: true }> {
  if (!Object.keys(b).every(k => k === "op" || joinOps[b.op as string]!.includes(k))) throw new Failure(400, "Unexpected field.");
  if (!canJoin()) throw new Failure(400, "Teams are joined in the LM app for Mac.", "not_the_app");
  switch (b.op) {
    case "join-start": {
      const text = typeof b.code === "string" ? b.code : "", invite = decodeInvite(text);
      if (!invite) throw problem("bad_code", bareCode(text)
        ? "This code doesn't work in LM on your Mac. Ask the owner to turn on Remote access in LM's Settings, then to choose New sign-in code for you, and to send you the new message. " +
          "If Remote access is on already, their LM says what else is missing, or it needs an update."
        : "This isn't a whole code. Copy all of it from the owner's message. It starts with lm1_.");
      return begin(invite);
    }
    case "join-again": {
      const r = typeof b.team === "string" ? record(b.team) : undefined;
      if (!r) throw new Failure(404, "Unknown project.");
      return begin({ page: r.page, workspace: r.workspace, code: "", email: r.email }, true);
    }
    case "join-step": return open(b.id).step;
    case "join-retry": {
      const a = open(b.id);
      if (a.step.state !== "failed") return a.step;
      a.at = Date.now();
      // The same Google sign-in is used while the only trouble was the owner's Mac or the network.
      if (a.step.error?.retry && a.signin && a.signin.expiresAt - Date.now() > 60_000) { const done = finish(a); void done; return a.step; }
      delete a.signin;
      await ask(a);
      return a.step;
    }
    case "join-cancel": { const a = open(b.id); a.cancel?.(); attempts.delete(a.step.id); return { ok: true }; }
  }
  throw new Failure(400, "Unknown operation.");
}

/** Leaves the team. The owner's Mac takes the person off its list first. here: only this Mac forgets it, for when that Mac is
 *  away; the person then stays on the list there. */
export async function leave(id: string, here: boolean, remove: (r: TeamRecord) => Promise<unknown>) {
  const r = record(id);
  if (!r) throw new Failure(404, "Unknown project.");
  if (!r.ended && !here) {
    try { await remove(r); }
    // Someone else removed them first.
    catch (e) { if (!(e instanceof Failure && e.code === "team_ended")) throw e; }
  }
  forget(id);
  dropLive(id);
  await teamKeys().delete(id);
  return { left: true };
}
