"use client";

// A team's project in LM.app (task 993): joining it, what stands in its place when it can't be used, and leaving it.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { setChatScope } from "../lib/chat-memory";
import { rpc, usePoll } from "../lib/client";
import type { Project } from "../lib/protocol";
import type { JoinStep, Joined, TeamNow, TeamTrouble } from "../lib/team/types";
import { Dialog, LoxomiMark, Picker } from "./ui";

type Problem = Error & { code?: string };
const Spinner = () => <Icon name="loading" className="size-4 animate-spin motion-reduce:animate-none"/>;
export const Trouble = ({ id, children }: { id?: string; children: ReactNode }) =>
  <Alert id={id} role="alert" variant="destructive"><Icon name="warning"/><AlertDescription className="text-pretty text-foreground!">{children}</AlertDescription></Alert>;

// ---------------------------------------------------------------- signing in

/** One sign-in on this Mac's server: started, followed until it ends, tried again, dropped. */
export function useJoin() {
  const [step, setStep] = useState<JoinStep>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const id = step?.id, open = step?.state === "waiting" || step?.state === "joining";
  const send = async (params: Record<string, unknown>) => {
    setBusy(true); setProblem("");
    try { setStep(await rpc<JoinStep>(params)); } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  useEffect(() => {
    if (!id || !open) return;
    let over = false;
    const timer = setInterval(() => {
      rpc<JoinStep>({ op: "join-step", id }).then(next => { if (!over) setStep(next); },
        (e: Problem) => { if (!over && e.code === "join_over") { setStep(undefined); setProblem(e.message); } });
    }, 700);
    return () => { over = true; clearInterval(timer); };
  }, [id, open]);
  return { step, problem, busy, start: send, retry: () => send({ op: "join-retry", id }),
    cancel: () => { setStep(undefined); setProblem(""); if (id) void rpc({ op: "join-cancel", id }).catch(() => {}); } };
}
export type Join = ReturnType<typeof useJoin>;

/** From Google's page to the owner's answer. again: the words for a team that this Mac is in already. */
export function JoinProgress({ join, step, again }: { join: Join; step: JoinStep; again?: boolean }) {
  const [opened, setOpened] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  // Each state replaces the one before it, so focus goes along, and a screen reader says where the person is.
  useEffect(() => { heading.current?.focus(); }, [step.state]);
  const title = (text: string) => <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold text-balance outline-none">{text}</h1>;
  if (step.state === "failed") {
    // What only the owner can change isn't tried again with the same code.
    const over = ["enrollment_invalid", "enrollment_mismatch", "own_team", "not_invited", "team_ended"].includes(step.error!.code);
    return <>
      {title(again ? "You aren't signed in yet" : "You haven't joined yet")}
      <Trouble>{step.error!.message}</Trouble>
      {join.problem && <Trouble>{join.problem}</Trouble>}
      <div className="flex flex-wrap gap-2">
        {!over && <Button size="lg" className="cursor-pointer" disabled={join.busy} onClick={() => void join.retry()}><Icon name="retry"/> Try again</Button>}
        <Button size="lg" variant={over ? "default" : "outline"} className="cursor-pointer" onClick={join.cancel}>{again ? "Back" : "Use another code"}</Button>
      </div>
    </>;
  }
  if (step.state !== "waiting") return <>
    {title(again ? "Signing in…" : "Joining…")}
    <p role="status" className="flex items-center gap-2 text-muted-foreground"><Spinner/> Asking the team&apos;s Mac. This takes a few seconds.</p>
  </>;
  const waiting = opened === step.url;
  return <>
    {title("Sign in with Google")}
    <p className="text-pretty text-muted-foreground">{again ? "Sign in as " : "This code is for "}<strong className="font-medium break-words text-foreground">{step.email}</strong>
      {again ? "." : <>, from the team at <strong className="font-medium break-words text-foreground">{step.address}</strong>.</>} Google opens in your browser.</p>
    <div className="flex flex-wrap gap-2">
      <Button asChild size="lg" variant={waiting ? "outline" : "default"} className="cursor-pointer">
        <a href={step.url} target="_blank" rel="noreferrer" onClick={() => setOpened(step.url!)}><Icon name="browser"/> {waiting ? "Open Google again" : "Sign in with Google"}</a>
      </Button>
      <Button size="lg" variant="outline" className="cursor-pointer" onClick={join.cancel}>Cancel</Button>
    </div>
    <p role="status" className="flex min-h-6 items-center gap-2 text-muted-foreground">{waiting && <><Spinner/> Waiting for Google. LM goes on by itself when you&apos;re done there.</>}</p>
  </>;
}

// ---------------------------------------------------------------- the project's window

const titles: Record<TeamTrouble, (t: Joined) => string> = {
  team_ended: t => "You're no longer in " + t.project.name,
  signin_needed: () => "Sign in again",
  app_too_old: () => "Update LM",
  owner_offline: t => t.owner.name + "'s Mac can't be reached",
  offline: () => "You're offline",
};

/** Shows the project while it can be used. A connection that is away for a while isn't in the way: the project says so itself
 *  and goes on by itself. */
export function TeamGate({ project, projects, select, children }: {
  project: Project & { team: Joined }; projects: Project[]; select: (id: string) => void; children: ReactNode;
}) {
  const { team } = project;
  const { data, refresh } = usePoll<TeamNow>({ op: "team-now", project: project.id }, 2500);
  const join = useJoin();
  const [checking, setChecking] = useState(false);
  const [left, setLeft] = useState(false);
  const joined = join.step?.state === "joined";
  const { cancel } = join;
  useEffect(() => { if (joined) { cancel(); refresh(); } }, [joined]);
  if (!data) return <div className="empty workspaceEmpty"><LoxomiMark/><p role="status">Loading {project.name}…</p></div>;
  // Someone who is out keeps nothing of the project's chats in this window.
  if (data.state === "team_ended") setChatScope("left|" + project.id);
  if (data.state === "ok" || data.state === "owner_offline" || data.state === "offline") return children;
  const check = async () => { setChecking(true); try { await rpc({ op: "team-check", project: project.id }); } catch { /* the state says it */ } finally { setChecking(false); refresh(); } };
  return <main data-slot="team-page" className="min-h-dvh items-center justify-center px-5 py-10">
    <div className="grid w-full max-w-md gap-4">
      <LoxomiMark size={40}/>
      {left ? <>
        <h1 className="text-xl font-semibold">{project.name} is off this Mac</h1>
        <p className="text-muted-foreground">You can close this window.</p>
      </> : join.step && !joined ? <JoinProgress join={join} step={join.step} again/> : <>
        <h1 className="text-xl font-semibold text-balance">{titles[data.state](team)}</h1>
        <p role="alert" className="text-pretty text-muted-foreground">{data.message}</p>
        {join.problem && <Trouble>{join.problem}</Trouble>}
        <div className="flex flex-wrap gap-2">
          {data.state === "signin_needed" && <Button size="lg" className="cursor-pointer" disabled={join.busy}
            onClick={() => void join.start({ op: "join-again", team: project.id })}><Icon name="signIn"/> Sign in with Google</Button>}
          {data.state === "team_ended" && <Button asChild size="lg"><a href="/join">Enter a new code</a></Button>}
          <Button size="lg" variant="outline" className="cursor-pointer" disabled={checking} onClick={() => void check()}>{checking ? <Spinner/> : <Icon name="retry"/>} Check again</Button>
          {data.state === "team_ended" && <Button size="lg" variant="outline" className="cursor-pointer"
            onClick={() => void rpc({ op: "team-leave", project: project.id, confirm: project.id }).then(() => setLeft(true), () => refresh())}>Remove from this Mac</Button>}
        </div>
      </>}
      {projects.length > 1 && <div className="project mt-4"><Picker label="Workspace" value={project.id} onChange={select} icon={<Icon name="folder"/>} options={projectChoices(projects)}/></div>}
    </div>
  </main>;
}

/** The project list, where a team's project says whose it is. */
export const projectChoices = (projects: Project[]) => projects.map(p => ({ value: p.id, label: p.name,
  ...(p.team ? { description: "Team project on " + p.team.owner.name + "'s Mac" } : {}) }));

export const TeamLine = ({ team }: { team: Joined }) => <div className="-mt-2 mb-4 flex items-center gap-1.5 px-2.5 text-xs text-muted-foreground">
  <Icon name="teammates" className="size-3.5! shrink-0"/><span className="truncate" title={"Team project on " + team.owner.name + "'s Mac"}>Team project on {team.owner.name}&apos;s Mac</span></div>;

/** Whether the question to leave is on screen. LM.app's project list opens the project with it. */
export function useLeaving() {
  const leaving = useState(() => typeof location !== "undefined" && new URLSearchParams(location.search).get("leave") === "1");
  useEffect(() => {
    const at = new URL(location.href);
    if (at.searchParams.has("leave")) { at.searchParams.delete("leave"); history.replaceState(history.state, "", at); }
  }, []);
  return leaving;
}

/** Who this person is in the team, and the way out, where their own projects show the host's load. */
export function TeamFooter({ team, leave }: { team: Joined; leave: () => void }) {
  const name = team.me.id.replace(/^user:/, "");
  return <footer className="hostFooter memberFooter">
    <span title={name}>Signed in as {name}</span>
    <Button variant="ghost" size="icon" className="cursor-pointer text-muted-foreground" aria-label="Leave this team" title="Leave this team" onClick={leave}><Icon name="signOut"/></Button>
  </footer>;
}

/** Drawn by the page, since a narrow window has no sidebar to hold it. */
export function LeaveTeam({ project, close, done }: { project: Project & { team: Joined }; close: () => void; done: () => void }) {
  const { owner } = project.team;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const error = useId();
  // The owner's Mac couldn't take the person off its list, so this Mac can only forget the team.
  const away = !!problem && ["owner_offline", "offline", "signin_needed", "app_too_old"].includes(problem.code ?? "");
  const leave = async (here: boolean) => {
    setBusy(true); setProblem(undefined);
    try { await rpc({ op: "team-leave", project: project.id, confirm: project.id, ...(here ? { here: true } : {}) }); done(); }
    catch (e) { setProblem(e as Problem); setBusy(false); }
  };
  return <Dialog title={"Leave " + project.name + "?"} close={close}>
    <div className="stack">
      <p className="text-pretty">You can&apos;t open this project any more, and accounts and MCP servers that you connected here stop being used.
        Your chats stay with the project. To come back, you need a new code from {owner.name}. Your own projects don&apos;t change.</p>
      {problem && <Trouble id={error}>{problem.message}{away && <> You can take the project off this Mac now. {owner.name} still sees you as a teammate until they remove you.</>}</Trouble>}
      <div className="dialogActions">
        <Button size="lg" variant="outline" className="cursor-pointer" onClick={close}>Cancel</Button>
        <Button size="lg" variant="destructive" className="cursor-pointer" disabled={busy} aria-describedby={problem && error}
          onClick={() => void leave(away)}>{busy ? "Leaving…" : away ? "Remove from this Mac" : "Leave team"}</Button>
      </div>
    </div>
  </Dialog>;
}
