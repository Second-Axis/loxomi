"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { localTimes } from "../../lib/activity";
import { agentsWorking } from "../../lib/agent-settings";
import { usePoll } from "../../lib/client";
import {
  HISTORY_PAGE, boardCards, cardSteps, closedHistory, columns, conflictMessage, decodeBoard, effectiveCaps, handledMessage, historyPage, isFeed, pauseText,
  reasonText, selfStarted, selfStartedText, stalled, waitsForPerson, type TaskSummary,
} from "../../lib/tasks";
import type { Ask } from "../../lib/asks";
import { OwnerAnswer } from "../owner-asks";
import { updateTask, type Patch } from "./actions";
import CreateTask from "./create";
import Detail, { replyLine, stateIcon } from "./detail";
import { LinkedChats, LinkedText, NamesContext, useAgentName, type ChatWith, type Here } from "../chat-links";
import { Loading, QueueState } from "./tasks";
import { useChange, useClosed, when } from "./use-queue";

const urgencyText = (u:string) => u[0]!.toUpperCase() + u.slice(1);
// Titles are never rewritten. On a card an explicit title (#595: given at creation or by a
// rename) is clamped to two lines and a derived one, or any title from an older host, to one,
// so long titles keep the board's rhythm. The full title is in the title attribute and the
// detail, with the original request.
export const titleLines = (t:TaskSummary) => (t.titleSource === "explicit" ? "line-clamp-2" : "line-clamp-1");
export const cardLabel = (t:TaskSummary, assignee = t.assignee) => t.title + ", " + t.message.label + ", " + (assignee ?? "Nobody");

/** What the reader can do right on a card in "Needs you". Left out: they can't, or it has nothing to do with this task. */
export type Steps = { retry?:(() => void) | undefined; adopt?:(() => void) | undefined; reply?:(() => void) | undefined; busy?:boolean };

// One requested outcome. The whole card is one button; Enter or Space opens its ticket. It says what the ticket
// says: the same state, and the first sentence of the same message.
// needs: the card is in the "Needs you" group. It says whole what the reader has to do and why, and has a button for each step
// that it names, one that opens the waiting agent's chat, and one for each other chat that the message links to. answer: the control for the question open for them (tasks 394 and 874).
// trouble: parts of the job that don't move (stalled).
export function TaskCard({ task:t, trouble, needs, open }:{
  task:TaskSummary; trouble?:string;
  needs?:Steps & { agent?:string | undefined; chat?:((from:HTMLElement) => void) | undefined; answer?:ReactNode }; open:(id:number) => void;
}) {
  const m = t.message, sent = m.reply && replyLine(m.reply);
  const named = useAgentName(), assignee = t.assignee && named(t.assignee);
  return <Card size="sm" className="gap-0 py-0 transition-colors hover:bg-accent">
    <button type="button" data-task-card={t.id} aria-label={cardLabel(t, assignee)} aria-describedby={"task-card-line-" + t.id + " task-card-meta-" + t.id}
      onClick={() => open(t.id)}
      className="flex w-full min-w-0 flex-col gap-1.5 rounded-xl p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <span title={t.title} className={cn("font-medium break-words [overflow-wrap:anywhere]", titleLines(t))}>{t.title}</span>
      <span id={"task-card-line-" + t.id} className="flex flex-col gap-1.5 break-words [overflow-wrap:anywhere]">
        {needs ? <><span>{m.headline}</span><span className="text-muted-foreground"><LinkedText still text={m.text}/></span></>
          : <span className="text-muted-foreground"><LinkedText still text={localTimes(m.line, m.times, Date.now())}/></span>}
      </span>
      <span id={"task-card-meta-" + t.id} className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 text-foreground">{t.active && assignee && <Icon name="working" className="size-3"/>}{assignee ?? "Nobody"}</span>
        {t.askedBy && <span className="break-words [overflow-wrap:anywhere]">Asked by {t.askedBy}</span>}
        {t.urgency !== "normal" && <Badge variant={t.urgency === "urgent" ? "default" : "secondary"}>{t.urgency !== "low" && <Icon name={t.urgency === "urgent" ? "urgent" : "high"} plain={t.urgency === "urgent"}/>}{urgencyText(t.urgency)}</Badge>}
        {waitsForPerson(m) && <Badge variant="outline">{waitsForPerson(m)}</Badge>}
        {selfStarted(t) && <Badge variant="outline">{selfStartedText}</Badge>}
        {trouble && <Badge variant="outline"><Icon name="stalled"/>{trouble}</Badge>}
        {m.progress && <span>{m.progress}</span>}
        <span className="tabular-nums">#{t.id}</span>
      </span>
    </button>
    {needs?.answer && <div className="px-3 pb-3">{needs.answer}</div>}
    {sent && <p className="px-3 pb-3 text-xs text-muted-foreground">{sent}</p>}
    {needs && <div className="flex min-w-0 flex-wrap gap-2 px-3 pb-3 empty:hidden">
      {needs.retry && <Button variant="outline" size="sm" disabled={needs.busy} aria-label={"Retry: " + t.title} onClick={needs.retry}><Icon name="retry"/> Retry</Button>}
      {needs.adopt && <Button variant="outline" size="sm" disabled={needs.busy} aria-label={"Adopt: " + t.title} onClick={needs.adopt}>Adopt</Button>}
      {needs.reply && <Button variant="outline" size="sm" aria-label={"Reply: " + t.title} onClick={needs.reply}>Reply</Button>}
      {needs.chat && <Button variant="outline" size="sm" data-task-chat={t.id} data-lm={"card/" + t.id}
        aria-label={"Open chat with " + (needs.agent && named(needs.agent))} onClick={e => needs.chat!(e.currentTarget)}><Icon name="openChat"/> Open chat</Button>}
      <LinkedChats text={m.text} except={needs.chat && needs.agent}/>
    </div>}
  </Card>;
}

// The board's active work: what needs the reader first, always, then the columns.
// Each is a labelled region with a list of cards.
export function Columns({ open, chat, answer, steps, openTask }:{
  open:TaskSummary[]; chat?:ChatWith; answer?:(ask:Ask) => ReactNode; steps?:(t:TaskSummary) => Steps; openTask:(id:number) => void;
}) {
  const by = boardCards(open);
  const card = (t:TaskSummary, more:Partial<Parameters<typeof TaskCard>[0]> = {}) => <li key={t.id}>
    <TaskCard task={t} open={openTask} trouble={stalled(t, open)} {...more}/>
  </li>;
  // The agent that gets the owner's words also has the chat to read more.
  const needs = (t:TaskSummary) => {
    const agent = t.ownerAsk?.worker ?? t.message.replyTo?.id ?? t.assignee ?? undefined;
    return { ...steps?.(t), agent, chat:agent ? chat?.(agent) : undefined, answer:t.ownerAsk && answer?.(t.ownerAsk) };
  };
  return <div className="grid items-start gap-3 min-[769px]:grid-cols-2">
    <section aria-labelledby="task-needs-you" className="flex min-w-0 flex-col gap-2 rounded-xl bg-muted p-2 min-[769px]:col-span-2">
      <h3 id="task-needs-you" className="flex items-center gap-2 px-1 pt-1 text-sm font-medium">
        <Icon name="needsYou" className="size-4"/> Needs you {by.needs.length > 0 && <span className="text-xs font-normal text-muted-foreground tabular-nums">{by.needs.length}</span>}
      </h3>
      {by.needs.length ? <ul className="grid items-start gap-2 min-[769px]:grid-cols-2" aria-labelledby="task-needs-you">
        {by.needs.map(t => card(t, { needs:needs(t) }))}</ul>
        : <p className="px-1 pb-1 text-xs text-muted-foreground">Nothing needs you.</p>}
    </section>
    {columns.map(c => <section key={c.id} aria-labelledby={"task-col-" + c.id} className="flex min-w-0 flex-col gap-2 rounded-xl bg-muted p-2">
      <h3 id={"task-col-" + c.id} className="flex items-center gap-2 px-1 pt-1 text-sm font-medium">
        <Icon name={stateIcon[c.id]} className="size-4"/> {c.label} <span className="ml-auto text-xs font-normal text-muted-foreground tabular-nums">{by[c.id].length}</span>
      </h3>
      {by[c.id].length ? <ul className="flex flex-col gap-2" aria-labelledby={"task-col-" + c.id}>{by[c.id].map(t => card(t))}</ul>
        : <p className="px-1 pb-1 text-xs text-muted-foreground">{c.empty}</p>}
    </section>)}
  </div>;
}

function HistoryRows({ items, openTask }:{ items:TaskSummary[]; openTask:(id:number) => void }) {
  const named = useAgentName();
  return items.length ? <ol className="flex flex-col divide-y divide-border rounded-xl ring-1 ring-foreground/10">
      {items.map(t => <li key={t.id}>
        <button type="button" data-task-card={t.id} aria-label={cardLabel(t, t.assignee && named(t.assignee))} onClick={() => openTask(t.id)}
          className="flex w-full min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50">
          <span title={t.title} className="line-clamp-1 min-w-0 flex-1 basis-60 break-words [overflow-wrap:anywhere]">{t.title}</span>
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {selfStarted(t) && <Badge variant="outline">{selfStartedText}</Badge>}
            <Badge variant="outline"><Icon name={stateIcon[t.message.state]} plain/>{t.message.label}</Badge>
            <span>{t.assignee ? named(t.assignee) : "Nobody"}</span>
            {t.updatedAt && <time dateTime={t.updatedAt}>{when(t.updatedAt)}</time>}
            <span className="tabular-nums">#{t.id}</span>
          </span>
        </button>
      </li>)}
    </ol> : <p className="text-sm text-muted-foreground">No finished or cancelled tasks yet.</p>;
}

// Closed work only, newest first, a page at a time. An older host: the whole list is here.
export function HistoryList({ tasks, shown, more, openTask }:{
  tasks:TaskSummary[]; shown:number; more:() => void; openTask:(id:number) => void;
}) {
  const page = historyPage(tasks, shown);
  return <section aria-labelledby="task-history" className="flex flex-col gap-2">
    <h3 id="task-history" className="text-sm font-medium">History</h3>
    <HistoryRows items={page.items} openTask={openTask}/>
    <p className="text-xs text-muted-foreground" role="status">Showing {page.items.length} of {page.total} closed tasks.</p>
    {page.more && <Button variant="outline" size="sm" className="self-start" onClick={more}>Show more</Button>}
  </section>;
}

// Host-paged history (#595): the pages loaded so far, joined by id, and "Show older" while
// the host's cursor has more. The total isn't known until the end, so it isn't claimed.
export function PagedHistory({ tasks, open = [], end, loading, error, older, openTask }:{
  tasks:TaskSummary[]; open?:TaskSummary[]; end:boolean; loading:boolean; error:string; older:() => void;
  openTask:(id:number) => void;
}) {
  const items = closedHistory([tasks], open);
  return <section aria-labelledby="task-history" className="flex flex-col gap-2" aria-busy={loading || undefined}>
    <h3 id="task-history" className="text-sm font-medium">History</h3>
    <HistoryRows items={items} openTask={openTask}/>
    <p className="text-xs text-muted-foreground" role="status">
      {end ? "Showing all " + items.length + " closed " + (items.length === 1 ? "task" : "tasks") + "."
        : "Showing the latest " + items.length + " closed tasks."}</p>
    {error && <Alert><Icon name="connectionProblem"/><AlertDescription>Couldn&apos;t load older tasks. {error}</AlertDescription></Alert>}
    {!end && <Button variant="outline" size="sm" className="self-start" disabled={loading} onClick={older}>
      {loading ? "Loading older…" : error ? "Try again" : "Show older"}</Button>}
  </section>;
}

// member: a member sign-in. Controls still come only from host caps; the flag removes the
// owner-only flows the member contract doesn't have (unassigned tasks, follow-up links).
// leave: back to the page whose link opened the start task.
// home: a new number each time the person asks for the Queue itself, which leaves History for the open work.
export default function Board({ project, factory, member = false, picker, start, leave, chat, home }:{
  project:string; factory:string; member?:boolean; picker?:ReactNode; start?:Here["task"] | undefined; leave?:(() => void) | undefined; chat?:ChatWith; home?:number;
}) {
  const [history, setHistory] = useState(false);
  useEffect(() => setHistory(false), [home]);
  const [shown, setShown] = useState(HISTORY_PAGE);
  // Detail navigation: the card that opened it first, then linked tasks opened from there.
  const [stack, setStack] = useState<number[]>(start ? [start.id] : []);
  const [creating, setCreating] = useState<{ parent?:number } | null>(null);
  const [notice, setNotice] = useState("");
  // Open work and closed work load independently, so completions can never push open cards out.
  const openPoll = usePoll<unknown>({ op:"tasks", project, factory, scope:"open" }, 5000);
  const openBoard = openPoll.data === undefined ? null : decodeBoard(openPoll.data);
  // The #595 contract, decided by field presence (titleSource) and kept for this view once seen.
  // Unknown until the open list answers, so history waits for it. An empty open list can't
  // say; then today's scope=all list is read, and titleSource there switches to host paging.
  const [feedSeen, setFeedSeen] = useState(false);
  const openTasks = openBoard?.access === "ready" ? openBoard.tasks : null;
  const closed = useClosed(project, factory, feedSeen || (openTasks ? isFeed(openTasks) : undefined), history ? 5000 : 15000);
  const sawFeed = (!!openTasks && isFeed(openTasks)) || (!closed.paged && isFeed(closed.tasks));
  useEffect(() => { if (sawFeed) setFeedSeen(true); }, [sawFeed]);
  const { change, notice:problem, pending, dismiss } = useChange(project, factory, () => { openPoll.refresh(); closed.refresh(); });
  // The task that a card's Reply opened: the cursor starts in its reply field.
  const [replying, setReplying] = useState<number | null>(null);
  const openTask = useCallback((id:number, reply = false) => { setNotice(""); setReplying(reply ? id : null); setStack(s => [...s, id]); }, []);
  const close = useCallback(() => setStack([]), []);
  const gone = useCallback((message:string) => { setStack([]); setNotice(message); }, []);

  if (!openBoard && openPoll.error) return <QueueState alert title="Couldn't load the queue" retry={openPoll.refresh}>{openPoll.error}</QueueState>;
  if (!openBoard) return <Loading>Loading tasks…</Loading>;
  if (openBoard.access !== "ready") return openBoard.access === "forbidden"
    ? <QueueState icon="noAccess" title="No access to this queue" retry={openPoll.refresh}>{openBoard.message} Ask a Factory admin to add you.</QueueState>
    : <QueueState title="The queue isn't available on this host" retry={openPoll.refresh}>{openBoard.message}</QueueState>;
  const all = closed.board;
  const closedTasks = all?.access === "ready" ? closed.tasks : [];
  // Known statuses for steps and links: open work is the fresher source for open tasks.
  const known = [...openBoard.tasks, ...closedTasks.filter(t => !openBoard.tasks.some(o => o.id === t.id))];
  const refreshAll = () => { openPoll.refresh(); closed.refresh(); };
  const opened = stack.at(-1);
  const empty = !openBoard.tasks.length;
  const arrived = leave && start && stack.length === 1 && opened === start.id;
  const owner = !member && openBoard.role === "owner";
  // A card's own step, at the version on screen, like the same button in the ticket.
  const step = async (t:TaskSummary, patch:Patch, done:string, changed:string) => {
    setNotice("");
    const r = await updateTask(change, t.id, t.revision, patch);
    if (r.kind !== "failed") setNotice(r.kind === "ok" ? done : r.kind === "gone" ? r.message : changed);
  };
  const steps = (t:TaskSummary):Steps => {
    const can = cardSteps(t, effectiveCaps(t, openBoard), owner);
    return { busy:pending, retry:can.retry ? () => void step(t, { status:"queued" }, "Retrying “" + t.title + "”.", conflictMessage) : undefined,
      adopt:can.adopt ? () => void step(t, { adopt:true }, "Adopted “" + t.title + "”. It runs once for you.", handledMessage + ".") : undefined,
      reply:can.reply ? () => openTask(t.id, true) : undefined };
  };
  const waiting = openBoard.tasks.filter(t => t.waiting).length;

  return <NamesContext.Provider value={openBoard.names}><div className="taskBoard mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-3 pt-4 pb-8 text-sm">
    <header className="flex flex-wrap items-center gap-2">
      {picker}
      {openBoard.agents && <p data-agents-working className="text-muted-foreground tabular-nums">{agentsWorking(openBoard.agents.working)}
        {waiting > 0 && " \u00b7 " + waiting + (waiting === 1 ? " job waits" : " jobs wait") + " to start"}</p>}
      <div className="ml-auto flex items-center gap-2">
        <Button variant={history ? "secondary" : "ghost"} size="sm" aria-pressed={history} onClick={() => setHistory(h => !h)}>
          <Icon name="history"/> History</Button>
        {openBoard.canCreate && <Button size="sm" onClick={() => setCreating({})}><Icon name="add"/> New task</Button>}
      </div>
    </header>
    {!openBoard.canCreate && openBoard.reason && <p className="text-xs text-muted-foreground">{reasonText(openBoard.reason)}</p>}
    {openBoard.agents?.problem && <Alert><Icon name="problem"/><AlertDescription>{openBoard.agents.problem}</AlertDescription></Alert>}
    {openBoard.agents?.paused?.map(p => <p key={p.from} data-paused className="text-xs text-muted-foreground"><Icon name="info" className="mr-1 inline-block size-3.5 align-[-2px]"/>{pauseText(p)}</p>)}
    {openPoll.error && <Alert><Icon name="connectionProblem"/><AlertDescription>Showing the last loaded queue. {openPoll.error}{" "}
      <Button variant="outline" size="xs" onClick={openPoll.refresh}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>}
    {problem && <Alert role="alert"><Icon name="problem"/><AlertDescription className="flex flex-wrap items-center gap-2">{problem.text}
      <Button variant="ghost" size="xs" onClick={dismiss}>Dismiss</Button></AlertDescription></Alert>}
    {notice && <Alert role="status"><AlertDescription className="flex flex-wrap items-center gap-2">{notice}
      <Button variant="ghost" size="xs" onClick={() => setNotice("")}>Dismiss</Button></AlertDescription></Alert>}
    {history
      ? (all?.access === "ready" ? (closed.paged
        ? <PagedHistory tasks={closed.tasks} open={openBoard.tasks} end={closed.end} loading={closed.loadingOlder} error={closed.olderError}
          older={closed.older} openTask={openTask}/>
        : <HistoryList tasks={closed.tasks} shown={shown} more={() => setShown(n => n + HISTORY_PAGE)} openTask={openTask}/>)
        : closed.error ? <QueueState alert title="Couldn't load history" retry={closed.refresh}>{closed.error}</QueueState>
          : all ? <QueueState icon="history" title="History isn't available">{all.message}</QueueState>
            : <Loading>Loading history…</Loading>)
      : empty
        ? <div className="flex flex-col gap-3">
          <p className="px-1 text-xs text-muted-foreground">Nothing needs you.</p>
          <div className="flex flex-col items-start gap-2 rounded-xl bg-muted p-4" role="status">
          <h3 className="text-sm font-medium">No active work</h3>
          <p className="text-muted-foreground">Finished and cancelled tasks are in History.</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setHistory(true)}><Icon name="history"/> Show history</Button>
            {openBoard.canCreate && <Button size="sm" onClick={() => setCreating({})}><Icon name="add"/> New task</Button>}
          </div>
          </div>
        </div>
        : <Columns open={openBoard.tasks} chat={chat} steps={steps}
          openTask={openTask} answer={ask => <OwnerAnswer key={ask.id} project={project} factory={factory} ask={ask}
            onDone={message => { setNotice(message ?? ""); refreshAll(); }}/>}/>}
    {opened !== undefined && <Detail key={opened} project={project} factory={factory} id={opened} known={known}
      workers={openBoard.workers} board={openBoard} depth={arrived ? 2 : stack.length} origin={stack[0]!} open={openTask}
      start={opened === start?.id ? start?.parts : undefined} typing={opened === replying}
      back={arrived ? leave : () => setStack(s => s.slice(0, -1))} close={close} gone={gone} refreshBoard={refreshAll}
      owner={owner} member={member} principal={openBoard.principal} role={openBoard.role}
      followUp={!member && openBoard.canCreate ? parent => setCreating({ parent }) : undefined}/>}
    {creating && <CreateTask project={project} factory={factory} workers={openBoard.workers} parent={creating.parent} member={member}
      close={() => setCreating(null)} created={id => { setCreating(null); refreshAll(); setStack([id]); }}/>}
  </div></NamesContext.Provider>;
}
