"use client";

import { History, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { rpc, usePoll } from "../../lib/client";
import {
  HISTORY_PAGE, blockerOf, boardCards, closedHistory, columns, decodeBoard, decodeDetail, historyPage, hostBlocker, isFeed,
  reasonText, statusBadge, statusLabel, steps, type TaskSummary,
} from "../../lib/tasks";
import CreateTask from "./create";
import Detail from "./detail";
import { Loading, QueueState } from "./tasks";
import { useClosed, when } from "./use-queue";

const urgencyText = (u:string) => u[0]!.toUpperCase() + u.slice(1);
// Titles are never rewritten. On a card an explicit title (#595: given at creation or by a
// rename) is clamped to two lines and a derived one, or any title from an older host, to one,
// so long titles keep the board's rhythm. The full title is in the title attribute and the
// detail, with the original request.
export const titleLines = (t:TaskSummary) => (t.titleSource === "explicit" ? "line-clamp-2" : "line-clamp-1");
export const cardLabel = (t:TaskSummary) => t.title + ", " + statusLabel(t.status) + ", " + (t.assignee ?? "Unassigned");

// One requested outcome. The whole card is one button; Enter or Space opens its detail.
export function TaskCard({ task:t, blocker, progress, open }:{
  task:TaskSummary; blocker?:string; progress?:string; open:(id:number) => void;
}) {
  const badge = statusBadge(t.status);
  return <Card size="sm" className="gap-0 py-0 transition-colors hover:bg-accent">
    <button type="button" data-task-card={t.id} aria-label={cardLabel(t)} aria-describedby={"task-card-meta-" + t.id}
      onClick={() => open(t.id)}
      className="flex w-full min-w-0 flex-col gap-1.5 rounded-xl p-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <span title={t.title} className={cn("font-medium break-words [overflow-wrap:anywhere]", titleLines(t))}>{t.title}</span>
      <span id={"task-card-meta-" + t.id} className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span className="text-foreground">{t.assignee ?? "Unassigned"}</span>
        {badge && <Badge variant="outline">{badge}</Badge>}
        {t.urgency !== "normal" && <Badge variant={t.urgency === "urgent" ? "default" : "secondary"}>{urgencyText(t.urgency)}</Badge>}
        {t.needsOwner && <Badge>Needs you</Badge>}
        {progress && <span>{progress}</span>}
      </span>
      {blocker && <span className="line-clamp-1 text-xs break-words text-muted-foreground [overflow-wrap:anywhere]" title={blocker}>{blocker}</span>}
      <span className="text-xs text-muted-foreground tabular-nums">#{t.id}</span>
    </button>
  </Card>;
}

// The board's columns of active work. Each column is a labelled region with a list of cards.
export function Columns({ open, known, blockers, openTask }:{
  open:TaskSummary[]; known:TaskSummary[]; blockers:Record<number, string>; openTask:(id:number) => void;
}) {
  const by = boardCards(open);
  return <div className="grid items-start gap-3 min-[769px]:grid-cols-3">
    {columns.map(c => {
      const cards = by[c.id];
      return <section key={c.id} aria-labelledby={"task-col-" + c.id} className="flex min-w-0 flex-col gap-2 rounded-xl bg-muted p-2">
        <h3 id={"task-col-" + c.id} className="flex items-baseline justify-between px-1 pt-1 text-sm font-medium">
          {c.label} <span className="text-xs font-normal text-muted-foreground tabular-nums">{cards.length}</span>
        </h3>
        {cards.length
          ? <ul className="flex flex-col gap-2" aria-labelledby={"task-col-" + c.id}>{cards.map(t => <li key={t.id}>
            <TaskCard task={t} open={openTask} progress={steps(t, known)}
              blocker={c.id === "blocked" ? hostBlocker(t) ?? blockers[t.id] : undefined}/>
          </li>)}</ul>
          : <p className="px-1 pb-1 text-xs text-muted-foreground">Nothing {c.label.toLowerCase()}.</p>}
      </section>;
    })}
  </div>;
}

function HistoryRows({ items, openTask }:{ items:TaskSummary[]; openTask:(id:number) => void }) {
  return items.length ? <ol className="flex flex-col divide-y divide-border rounded-xl ring-1 ring-foreground/10">
      {items.map(t => <li key={t.id}>
        <button type="button" data-task-card={t.id} aria-label={cardLabel(t)} onClick={() => openTask(t.id)}
          className="flex w-full min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50">
          <span title={t.title} className="line-clamp-1 min-w-0 flex-1 basis-60 break-words [overflow-wrap:anywhere]">{t.title}</span>
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">{statusLabel(t.status)}</Badge>
            <span>{t.assignee ?? "Unassigned"}</span>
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
    {error && <Alert><AlertDescription>Couldn&apos;t load older tasks. {error}</AlertDescription></Alert>}
    {!end && <Button variant="outline" size="sm" className="self-start" disabled={loading} onClick={older}>
      {loading ? "Loading older…" : error ? "Try again" : "Show older"}</Button>}
  </section>;
}

// The note behind each blocked card, read from that task's activity. Fetched once per
// task revision and never guessed; a failed read just shows no blocker line.
function useBlockers(project:string, factory:string, open:TaskSummary[], member:boolean) {
  const [found, setFound] = useState<Record<number, string>>({});
  const asked = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A host that sends Summary.blocker (#595) already said it; only older hosts are read here.
  const want = open.filter(t => (t.status === "blocked" || t.status === "paused") && t.blocker === undefined)
    .slice(0, 30).map(t => t.id + "@" + t.revision).join(",");
  useEffect(() => {
    for (const k of want ? want.split(",") : []) {
      if (asked.current.has(k)) continue;
      asked.current.add(k);
      const id = Number(k.split("@")[0]);
      rpc<unknown>({ op:"task", project, factory, id }).then(d => {
        const detail = decodeDetail(d);
        if (alive.current && detail) setFound(f => ({ ...f, [id]:blockerOf(detail.activity, member) }));
      }, () => { asked.current.delete(k); });
    }
  }, [want, project, factory, member]);
  return found;
}

// member: a member sign-in. Controls still come only from host caps; the flag removes the
// owner-only flows the member contract doesn't have (unassigned tasks, follow-up links).
export default function Board({ project, factory, member = false, picker }:{
  project:string; factory:string; member?:boolean; picker?:ReactNode;
}) {
  const [history, setHistory] = useState(false);
  const [shown, setShown] = useState(HISTORY_PAGE);
  // Detail navigation: the card that opened it first, then linked tasks opened from there.
  const [stack, setStack] = useState<number[]>([]);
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
  const blockers = useBlockers(project, factory, openBoard?.access === "ready" ? openBoard.tasks : [], member);
  const openTask = useCallback((id:number) => { setNotice(""); setStack(s => [...s, id]); }, []);
  const close = useCallback(() => setStack([]), []);
  const gone = useCallback((message:string) => { setStack([]); setNotice(message); }, []);

  if (!openBoard && openPoll.error) return <QueueState alert title="Couldn't load the queue" retry={openPoll.refresh}>{openPoll.error}</QueueState>;
  if (!openBoard) return <Loading>Loading tasks…</Loading>;
  if (openBoard.access !== "ready") return openBoard.access === "forbidden"
    ? <QueueState title="No access to this queue" retry={openPoll.refresh}>{openBoard.message} Ask a Factory admin to add you.</QueueState>
    : <QueueState title="The queue isn't available on this host" retry={openPoll.refresh}>{openBoard.message}</QueueState>;
  const all = closed.board;
  const closedTasks = all?.access === "ready" ? closed.tasks : [];
  // Known statuses for steps and links: open work is the fresher source for open tasks.
  const known = [...openBoard.tasks, ...closedTasks.filter(t => !openBoard.tasks.some(o => o.id === t.id))];
  const refreshAll = () => { openPoll.refresh(); closed.refresh(); };
  const opened = stack.at(-1);
  const empty = !openBoard.tasks.length;

  return <div className="taskBoard mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-3 pt-4 pb-8 text-sm">
    <header className="flex flex-wrap items-center gap-2">
      {picker}
      <div className="ml-auto flex items-center gap-2">
        <Button variant={history ? "secondary" : "ghost"} size="sm" aria-pressed={history} onClick={() => setHistory(h => !h)}>
          <History/> History</Button>
        {openBoard.canCreate && <Button size="sm" onClick={() => setCreating({})}><Plus/> New task</Button>}
      </div>
    </header>
    {!openBoard.canCreate && openBoard.reason && <p className="text-xs text-muted-foreground">{reasonText(openBoard.reason)}</p>}
    {openPoll.error && <Alert><AlertDescription>Showing the last loaded queue. {openPoll.error}{" "}
      <Button variant="outline" size="xs" onClick={openPoll.refresh}><RefreshCw/> Retry</Button></AlertDescription></Alert>}
    {notice && <Alert role="status"><AlertDescription className="flex flex-wrap items-center gap-2">{notice}
      <Button variant="ghost" size="xs" onClick={() => setNotice("")}>Dismiss</Button></AlertDescription></Alert>}
    {history
      ? (all?.access === "ready" ? (closed.paged
        ? <PagedHistory tasks={closed.tasks} open={openBoard.tasks} end={closed.end} loading={closed.loadingOlder} error={closed.olderError}
          older={closed.older} openTask={openTask}/>
        : <HistoryList tasks={closed.tasks} shown={shown} more={() => setShown(n => n + HISTORY_PAGE)} openTask={openTask}/>)
        : closed.error ? <QueueState alert title="Couldn't load history" retry={closed.refresh}>{closed.error}</QueueState>
          : all ? <QueueState title="History isn't available">{all.message}</QueueState>
            : <Loading>Loading history…</Loading>)
      : empty
        ? <div className="flex flex-col items-start gap-2 rounded-xl bg-muted p-4" role="status">
          <h3 className="text-sm font-medium">No active work</h3>
          <p className="text-muted-foreground">Finished and cancelled tasks are in History.</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setHistory(true)}><History/> Show history</Button>
            {openBoard.canCreate && <Button size="sm" onClick={() => setCreating({})}><Plus/> New task</Button>}
          </div>
        </div>
        : <Columns open={openBoard.tasks} known={known} blockers={blockers} openTask={openTask}/>}
    {opened !== undefined && <Detail key={opened} project={project} factory={factory} id={opened} known={known}
      workers={openBoard.workers} board={openBoard} depth={stack.length} origin={stack[0]!} open={openTask}
      back={() => setStack(s => s.slice(0, -1))} close={close} gone={gone} refreshBoard={refreshAll}
      owner={!member && openBoard.role === "owner"} member={member} principal={openBoard.principal} role={openBoard.role}
      followUp={!member && openBoard.canCreate ? parent => setCreating({ parent }) : undefined}/>}
    {creating && <CreateTask project={project} factory={factory} workers={openBoard.workers} parent={creating.parent} member={member}
      close={() => setCreating(null)} created={id => { setCreating(null); refreshAll(); setStack([id]); }}/>}
  </div>;
}
