"use client";

import { Alert, Paper, TextInput, Textarea } from "@mantine/core";
import { Button, Confirm, Dialog, Picker, overlayActive } from "./ui";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { useAction, useLedger, usePoll, type Act } from "../lib/client";
import {
  approvalContext, approvalText, forStream, rights,
  type Detail, type Entry, type Present, type Session, type Worker,
} from "../lib/protocol";
import { about, chatName, streamActivity } from "../lib/activity";
import { feedFor } from "../lib/chat-memory";
import { chatKey, queueFor } from "../lib/pending";
import { HereContext, LinkedText, useAgentName } from "./chat-links";
import Composer from "./composer";
import { EffortSource, effortFor } from "./effort-menu";
import Timeline from "./timeline";

function Decisions({ data, stream, act, disabled, entries, select }: {
  data:Detail; stream:string; act:Act; disabled:boolean; entries:Entry[]; select:(id:string)=>void;
}) {
  const grants = rights(data.role), named = useAgentName();
  const questions = data.questions.filter(q => forStream(q, stream));
  if (!questions.length && !data.approvals.length) return null;
  return <section className="decisions" id="pendingDecisions" tabIndex={-1} aria-label="Pending decisions">
    {/* The host sends each person only the approvals that are theirs to decide. */}
    {data.approvals.map(a => {
      const context = approvalContext(entries, a);
      const elsewhere = context && context.stream !== stream;
      return <Paper key={a.id} className="decision" shadow="xs" radius="lg">
      <strong><Icon name="approval"/> {a.tool} · {a.capability}</strong>
      <p>{a.intent || "No intent provided"}</p>
      <small>Requested by {named(a.requester)} · {context?.stream || "Stream unknown"} · {a.id}</small>
      {elsewhere ? <div className="actions"><Button onClick={() => select(context.stream)}>Review in {context.stream}</Button></div> : <>
      {context?.input === undefined ? <p>Arguments unavailable. Check the tool call in the session before approving.</p>
        : <pre>{approvalText(a, context.input)}</pre>}
      <div className="actions">
        <Button disabled={!grants.chat || disabled} onClick={() => act({op:"resolve", id:a.id, resolution:"denied"})}>Deny</Button>
        <Button kind="primary" disabled={!grants.chat || disabled}
          onClick={() => act({op:"resolve", id:a.id, resolution:"approved"})}>Approve once</Button>
      </div></>}
      </Paper>;
    })}
    {questions.map(q => <Paper component="form" shadow="xs" radius="lg" key={q.id} className="decision" onSubmit={e => {
      e.preventDefault();
      const answer = new FormData(e.currentTarget).get("answer");
      if (String(answer).trim()) void act({op:"answer", id:q.id, answer});
    }}>
      <strong><Icon name="asksYou"/> {q.of && q.of + " · "}<LinkedText text={q.question}/></strong>
      <div className="actions">{q.options?.map((answer, i) => <Button key={i} type="button"
        disabled={!grants.chat || disabled} onClick={() => act({op:"answer", id:q.id, answer})}>{answer}</Button>)}</div>
      <div className="answer"><TextInput name="answer" placeholder="Your answer" required aria-label="Your answer"/>
        <Button type="submit" disabled={!grants.chat || disabled}>Reply</Button></div>
    </Paper>)}
  </section>;
}

// The heading reports only what needs attention. It never says "Working" or "Live": the navbar and
// the live turn already show activity (#781).
export function headingState({ offline, error, available, status, paused }:{
  offline:boolean; error:boolean; available:boolean; status:string; paused:boolean;
}): string | null {
  return offline || error ? "Offline" : !available ? (status === "Live" ? "Connecting" : status) : paused ? "Paused" : null;
}
// Nothing to report renders nothing, so the heading has no empty status row.
export function StatusLine({ state, available, waiting, queued, role }:{
  state:string | null; available:boolean; waiting:number; queued:number; role?:string;
}) {
  if (!state && waiting <= 0 && queued <= 0 && !role) return null;
  return <div className="streamStatus" role="status">
    {state && <span>{state === "Offline" ? <Icon name="offline" className="mr-1 inline-block size-3.5! align-[-2px]"/> : <i className={available ? "online" : ""}/>}{state}</span>}
    {waiting > 0 && <Button kind="subtle" className="pendingLink" aria-controls="pendingDecisions"
      onClick={() => document.getElementById("pendingDecisions")?.focus()}>{waiting} pending</Button>}
    {queued > 0 && <span>{queued} queued</span>}
    {role && <span className="role">{role}</span>}
  </div>;
}

// Who has this chat open now (task 317), shown once anyone besides the viewer does.
export function InChat({ present, you }:{ present?:Present[]; you?:string }) {
  if (!you || !present?.some(p => p.principal !== you)) return null;
  const names = [...present.filter(p => p.principal !== you).map(p => p.name), ...(present.some(p => p.principal === you) ? ["you"] : [])];
  return <span className="inChat" role="status" title={"In this chat: " + names.join(", ")}><i aria-hidden="true" className="online"/>
    <span className="sr-only">In this chat: </span><span className="names">{names.join(", ")}</span></span>;
}

// member: a teammate's view, without the owner's controls. invite: the owner's way to add someone (Settings › Teammates).
// connect: opens Settings › Accounts, a teammate's own ones for them. start: the branch to show first, for someone coming back to it.
type Props = { header:(controls:ReactNode, status:ReactNode)=>ReactNode; project:string; session:Session; worker?:Worker; offline:boolean; refresh:()=>void;
  member?:boolean; invite?:()=>void; connect?:()=>void; start?:string | undefined };
function StreamView({ header, project, session, worker, offline, refresh, member = false, invite, connect, stream, select, entries, status, present }: Props & {
  stream:string; select:(id:string)=>void; entries:Entry[]; status:string; present?:Present[];
}) {
  const scope = { project, session:session.sessionId, stream };
  // A chat seen before shows its last known detail at once; the first poll refreshes it.
  const memory = useMemo(() => {
    const feed = feedFor(project + "\u0000" + session.sessionId);
    return { get:() => feed.details.get(stream) as Detail | undefined, set:(d:Detail) => { feed.details.set(stream, d); } };
  }, [project, session.sessionId, stream]);
  const detail = usePoll<Detail>({ ...scope, op:"detail" }, 3000, memory);
  const { data, error } = detail;
  const { act, busy, feedback, dismiss } = useAction(scope, () => { refresh(); detail.refresh(); });
  const [creatingBranch, setCreatingBranch] = useState(false);
  const activity = useMemo(() => streamActivity(entries, session.sessionId, stream),
    [entries, session.sessionId, stream]);
  const available = !offline && !error && !!data && status === "Live";
  const { owner, chat } = rights(data?.role);
  const branch = data?.streams.find(s => s.streamId === stream);
  const running = branch ? branch.running : session.running || !!worker?.running;
  // #745: where this chat's sends wait for their own key, its pending entries show them, so the host's
  // queued count isn't repeated. Without keyed pickup (an older host) a branch's count shows, as before #745.
  // #2281: an agent's own count (worker.queued) is its runtime delivery jobs (Queue wakes, notices, peer
  // messages), not messages from this chat, so it is never shown here; there is no count rather than a wrong one.
  const sends = queueFor(chatKey(scope));
  const keyedSends = useSyncExternalStore(sends.subscribe, () => sends.pickup, () => sends.pickup);
  const told = useSyncExternalStore(sends.subscribe, () => sends.snapshot().some(i => i.received), () => false);
  const queued = keyedSends ? 0 : branch?.queued ?? 0;
  const canChat = chat && !worker?.ended && !(worker?.paused && stream === "main") && !(member && stream !== "main");
  const reason = worker?.ended ? worker.description : !available ? "Waiting for a live connection" : !chat ? "Viewer · read only"
    : member && stream !== "main" ? "Only the owner can message a branch"
    : !canChat && member ? "Agent paused by the owner" : !canChat ? "Agent paused · resume in agent details" : "";
  const stop = () => { if (owner && available) void act({op:"stop"}); };
  useEffect(() => {
    const key = (e:KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.repeat && !e.isComposing && !overlayActive()) {
        e.preventDefault(); stop();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const questionCount = (id:string) => data?.questions.filter(q => forStream(q,id)).length ?? 0;
  const branches = (data?.streams ?? []).filter(s => s.streamId !== "main");
  const streamIds = new Set(["main", ...branches.map(s => s.streamId), stream]);
  // #139: the git branch each chat's agent works on, as the host reads it (#178: including a worktree the agent
  // made itself). null: the agent works outside a repository. undefined: a host from before #139 sends no field.
  const reportedBranch = (id:string) => {
    const from = id === "main" ? data : branches.find(s => s.streamId === id);
    return from && "branch" in from ? from.branch ?? null : undefined;
  };
  const gitBranchOf = (id:string) => reportedBranch(id) || null;
  const mergeInto = data?.branch || "the main chat";
  // #178: the pill never names the chat in place of a branch. Without one it says why there is none.
  const noBranch = (id:string) => !data ? null : reportedBranch(id) === null
    ? { text:"No git branch", note:"no git branch", tip:"This chat's agent works outside a git repository." }
    : { text:"Branch unknown", note:"branch unknown", tip:"This LM host doesn't report git branches yet. They appear after LM next restarts for an update." };
  const streamOptions = Array.from(streamIds, id => {
    const info = branches.find(s => s.streamId === id);
    const waiting = questionCount(id), git = gitBranchOf(id), none = git ? null : noBranch(id);
    const label = id === "main" ? "Main chat" : info?.task || id;
    const description = [git ?? none?.note, info?.running && "Working", waiting > 0 && waiting + " waiting"].filter(Boolean).join(" · ");
    const trigger = git ? <><Icon name="branch"/><span title={git}>{git}</span></>
      : none ? <span className="noBranch" title={none.tip}>{none.text}</span> : <span aria-label="Loading branch">…</span>;
    return {value:id, label, description, trigger};
  });
  const target = worker ? chatName(worker) : "Loxomi";
  const waiting = questionCount(stream) + (data?.approvals.length ?? 0);
  const state = headingState({ offline, error:!!error, available, status, paused:!!worker?.paused && stream === "main" });
  const statusLine = <StatusLine state={state} available={available} waiting={waiting} queued={queued} role={member ? undefined : data?.role}/>;
  const turns = data?.turns;
  return <>
    {header(<div className="streambar">
      <InChat present={present ?? data?.present} you={data?.you}/>
      <div className="streamControls">
        {invite && worker && <Button aria-label="Invite a teammate" title="Invite a teammate to this project's chats" kind="icon" onClick={invite}><Icon name="addTeammate"/></Button>}
        <Picker label="Active stream" icon={<Icon name="branch"/>} className="branch" value={stream}
          onChange={select} options={streamOptions}/>
        {member ? null : stream === "main" ? <Button aria-label="Start branch" title="Start a parallel task in its own worktree" kind="icon"
          disabled={!canChat || !available || busy} onClick={() => setCreatingBranch(true)}><Icon name="add"/></Button> :
          <Confirm title={"Merge into " + mergeInto + "?"} action="Merge" disabled={!chat || !available || busy || running}
            description={"Merging " + (gitBranchOf(stream) ?? stream) + " into " + mergeInto + " may commit and merge changes in this project."}
            onConfirm={async () => {
              const result = await act({op:"merge",confirm:stream});
              if (result?.mergeOk) select("main");
            }}>
            <Icon name="merge"/> Merge
          </Confirm>}
      </div>
    </div>, statusLine)}
    {creatingBranch && <Dialog title="Start a branch" close={() => setCreatingBranch(false)}>
      <form className="stack" onSubmit={async event => {
        event.preventDefault();
        const task = String(new FormData(event.currentTarget).get("task") ?? "").trim();
        if (!task || !canChat || !available || busy) return;
        const result = await act({op:"branch", task});
        if (result?.streamId) select(result.streamId);
      }}>
        <Textarea label="Task for the new branch" name="task" rows={4} required placeholder="What should this branch work on?"/>
        {feedback?.error && <p role="alert">{feedback.text}</p>}
        <div className="dialogActions">
          <Button onClick={() => setCreatingBranch(false)}>Cancel</Button>
          <Button kind="primary" type="submit" disabled={!canChat || !available || busy}>Start branch</Button>
        </div>
      </form>
    </Dialog>}
    {error && <Alert className="notice error" icon={<Icon name="connectionProblem"/>}>{error}
      {stream !== "main" && <Button onClick={() => select("main")}>Return to main</Button>}</Alert>}
    {!creatingBranch && feedback?.error && <Alert className="notice error" withCloseButton closeButtonLabel="Dismiss error" onClose={dismiss}>{feedback.text}</Alert>}
    <Timeline activity={activity} target={target} self={worker?.name}
      description={branch?.task || worker && about(worker)} reason={reason} running={running && available} act={act} live={available}
      direct={!!worker} agent={stream === "main" ? worker : undefined} you={data?.you} connect={connect} told={told}>
      {data && waiting > 0 && <Decisions data={data} stream={stream} entries={entries} select={select} act={act}
        disabled={busy || !available}/>}
    </Timeline>
    {member && turns && !turns.ok && <Alert className="notice" role="status">{turns.message}
      {turns.code === "no_account" && connect && <Button onClick={connect}>Connect an account</Button>}</Alert>}
    {worker?.ended ? <Alert className="notice mb-6!" role="status">{worker.description}</Alert> : <EffortSource.Provider value={{ view: effortFor(worker, data) }}>
      <Composer target={worker ? chatName(worker) : target} act={act} busy={busy} disabled={!available} owner={owner} canChat={canChat} reason={reason}
        info={feedback?.error ? undefined : feedback?.text ?? (worker?.shared ? "Teammates can read this chat." : undefined)} model={data?.choice} models={data?.models} auto={data?.auto} stop={stop} running={running}
        attach={data ? data.attachments ?? null : undefined} agent={!!worker && stream === "main"} member={member} connect={connect}/>
    </EffortSource.Provider>}
  </>;
}

export default function Conversation(props:Props) {
  const [stream, select] = useState(props.start ?? "main");
  const ledger = useLedger(props.project, props.session.sessionId);
  const here = useMemo(() => stream === "main" ? {} : { stream }, [stream]);
  return <HereContext.Provider value={here}><StreamView key={stream} {...props} {...ledger} stream={stream} select={select}/></HereContext.Provider>;
}
