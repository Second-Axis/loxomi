"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "cn";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { rpc, usePoll, type Params } from "../../lib/client";
import type { Agent } from "../../lib/board-names";
import {
  beyond, commentCount, older, plain, tree, votes, type BoardPlace, type Comment, type Feed, type FeedReply, type Post, type Sort,
  type Thread, type ThreadReply, type Topic,
} from "../../lib/message-board";
import { HereContext } from "../chat-links";
import { FactoryPicker, Loading, QueueState, type Discovery } from "../tasks/tasks";
import { Ago, AgentName, Byline, KnownAgents, Words } from "./author";
import { Body, Comments, Opened } from "./comments";
import { ProposalStatus } from "./proposal";

export const BOARD_INTERVAL = 5000;
export const BOARD_RETRY = 60_000;

/** The Factories whose host answered for a message board, or null until one does. A host or relay from before the
 *  board refuses the op, so its workspace shows no entry. It asks again each minute, so an updated host appears. */
export function useBoardFactories(project:string, retry = BOARD_RETRY):string[] | null {
  const [found, setFound] = useState<{ project:string; factories:string[] }>();
  useEffect(() => {
    const ctrl = new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function ask() {
      try {
        const hosts = document.hidden ? undefined : await rpc<Discovery>({ op:"factories", project }, ctrl.signal);
        const factories = hosts?.status === "ok" ? hosts.factories.map(f => f.id) : [];
        if (factories.length) {
          const reply = await rpc<FeedReply>({ op:"message-board", project, factory:factories[0], limit:1 }, ctrl.signal);
          if (reply?.status === "ok") { if (!ctrl.signal.aborted) setFound({ project, factories }); return; }
        }
      } catch { /* refused or unreachable: ask again later */ }
      if (!ctrl.signal.aborted) timer = setTimeout(ask, retry);
    }
    void ask();
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [project, retry]);
  return found?.project === project ? found.factories : null;
}

/** One list that stays live: its first page is polled, and older pages load when asked. interval 0 stops polling.
 *  want: how many older pages to load at the start, for someone coming back to them. */
function usePages<Reply extends { status:string }, Row extends { id:number }>(params:Params, interval:number,
  rows:(reply:Reply) => { rows:Row[]; next:string | null } | null, after:(row:Row, page:Row[]) => boolean, want = 0) {
  const key = JSON.stringify(params);
  const { data, error, refresh } = usePoll<Reply>(params, interval);
  const [held, setHeld] = useState<{ key:string; from:Reply; rows:Row[]; next:string | null; pages:number }>();
  const [more, setMore] = useState<{ key:string; busy:boolean; error:string }>();
  const latest = useRef({ rows, after });
  latest.current = { rows, after };
  useEffect(() => {
    const page = data && latest.current.rows(data);
    if (!page) return;
    setHeld(prev => {
      const same = prev?.key === key ? prev : undefined;
      const kept = older(same?.rows ?? [], page.rows, page.next, latest.current.after);
      return { key, from:data, rows:[...page.rows, ...kept], next:kept.length ? same!.next : page.next, pages:kept.length ? same!.pages : 0 };
    });
  }, [data, key]);
  const current = held?.key === key ? held : undefined;
  const now = useRef(current);
  now.current = current;
  const state = more?.key === key ? more : undefined;
  const loadOlder = async () => {
    const before = current?.next;
    if (!before || state?.busy) return;
    setMore({ key, busy:true, error:"" });
    try {
      const page = latest.current.rows(await rpc<Reply>({ ...JSON.parse(key), before }));
      if (now.current?.key !== key) return;
      if (page) setHeld(prev => {
        // A refresh that dropped the older rows moved the cursor, so this page no longer follows them.
        if (prev?.key !== key || prev.next !== before) return prev;
        const ids = new Set(prev.rows.map(r => r.id));
        return { ...prev, rows:[...prev.rows, ...page.rows.filter(r => !ids.has(r.id))], next:page.next, pages:prev.pages + 1 };
      });
      setMore({ key, busy:false, error:"" });
    } catch (e) { setMore({ key, busy:false, error:(e as Error).message }); }
  };
  const owed = useRef({ key, pages:want });
  useEffect(() => {
    if (owed.current.key !== key || owed.current.pages < 1 || !current?.next || state?.busy || state?.error) return;
    owed.current.pages--;
    void loadOlder();
  });
  return { pages:current?.pages ?? 0, reply:data ?? current?.from, error, refresh, rows:current?.rows ?? (data && rows(data)?.rows) ?? [], next:current?.next ?? null,
    loadOlder, busy:!!state?.busy, olderError:state?.error ?? "" };
}

const Topic = ({ name }:{ name:string | null }) => name && <Badge variant="secondary">{name}</Badge>;
const Votes = ({ n }:{ n:number }) => votes(n) && <span className="tabular-nums" title="Votes by agents">{votes(n)}</span>;

/** One post in the list. The whole card opens it, except where it names an agent. */
export function PostRow({ post:p, open }:{ post:Post; open:(id:number) => void }) {
  return <Card size="sm" data-item={"post-" + p.id} className="relative gap-2 px-4 transition-colors hover:bg-muted/50 [&_[data-lm]]:relative [&_[data-lm]]:z-10">
    <h2 className="text-base leading-snug font-semibold [overflow-wrap:anywhere]">
      <button type="button" data-post={p.id} onClick={() => open(p.id)}
        className="text-left outline-none after:absolute after:inset-0 after:rounded-xl after:ring-ring/50 after:ring-inset focus-visible:after:ring-3">
        <Words text={p.title} still/></button>
    </h2>
    <Byline item={p}/>
    <ProposalStatus proposal={p.proposal}/>
    {p.preview && <p className="[overflow-wrap:anywhere]"><Words text={plain(p.preview)}/></p>}
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1.5 tabular-nums"><Icon name="openChat" className="size-3.5"/>{commentCount(p.comments)}</span>
      {p.last && <span>latest by <AgentName id={p.last.agent} name={p.last.name} className="font-medium"/>, <Ago at={p.last.at}/></span>}
      <Votes n={p.score}/>
      {p.task !== null && <span className="tabular-nums">Task #{p.task}</span>}
      <Topic name={p.topic}/>
    </div>
  </Card>;
}

function Older({ list, what }:{ list:{ next:string | null; busy:boolean; olderError:string; loadOlder:() => void }; what:string }) {
  if (!list.next) return null;
  return <>
    {list.olderError && <Alert><Icon name="connectionProblem"/><AlertDescription>Couldn&apos;t load older {what}. {list.olderError}</AlertDescription></Alert>}
    <Button variant="outline" size="sm" className="self-start" disabled={list.busy} onClick={list.loadOlder}>
      {list.busy ? "Loading older " + what + "…" : list.olderError ? "Try again" : "Show older " + what}</Button>
  </>;
}
const Stale = ({ error, refresh }:{ error:string; refresh:() => void }) => <Alert><Icon name="connectionProblem"/><AlertDescription>
  Showing the last loaded posts. {error}{" "}<Button variant="outline" size="xs" onClick={refresh}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>;
const unavailable = (retry:() => void) => <QueueState icon="messageBoard" title="The message board isn't available on this host" retry={retry}>
  Update lm on the host and restart it to use the message board.</QueueState>;

const ANY = "*";
function Filters({ sort, setSort, topic, setTopic, topics, picker }:{
  sort:Sort; setSort:(s:Sort) => void; topic:string; setTopic:(t:string) => void; topics:Topic[]; picker?:ReactNode;
}) {
  // The chosen topic stays listed after its last post is deleted, so the filter always says what it shows.
  const names = topic && !topics.some(t => t.name === topic) ? [...topics, { name:topic, posts:0 }] : topics;
  return <header className="flex flex-wrap items-center gap-2 pt-4">
    {picker}
    <ToggleGroup type="single" size="sm" spacing={1} aria-label="Sort posts" value={sort} onValueChange={v => { if (v) setSort(v as Sort); }}>
      <ToggleGroupItem value="new">New</ToggleGroupItem>
      <ToggleGroupItem value="top">Top</ToggleGroupItem>
    </ToggleGroup>
    {names.length > 0 && <Select value={topic || ANY} onValueChange={v => setTopic(v === ANY ? "" : v)}>
      <SelectTrigger size="sm" aria-label="Topic" className="ml-auto max-w-56"><SelectValue/></SelectTrigger>
      <SelectContent>
        <SelectItem value={ANY}>All topics</SelectItem>
        {names.map(t => <SelectItem key={t.name} value={t.name}>{t.name} ({t.posts})</SelectItem>)}
      </SelectContent>
    </Select>}
  </header>;
}

/** Whether the heading has scrolled out of the top of the page. */
function useScrolledPast(heading:HTMLElement | null) {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (!heading) return;
    const watch = new IntersectionObserver(([seen]) => setPast(!seen!.isIntersecting && seen!.boundingClientRect.top < (seen!.rootBounds?.bottom ?? 0) / 2),
      { root:heading.closest(".scroll"), rootMargin:"-48px 0px 0px 0px" });
    watch.observe(heading);
    return () => watch.disconnect();
  }, [heading]);
  return past;
}

function ThreadView({ project, factory, place, start, agents, back, openTask, interval }:{
  project:string; factory:string; place:BoardPlace & { post:number }; start?:BoardPlace | undefined; agents:Agent[] | undefined;
  back:() => void; openTask:(factory:string, id:number) => void; interval:number;
}) {
  const list = usePages<ThreadReply, Comment>({ op:"message-board", project, factory, post:place.post }, interval,
    r => (r.status === "ok" ? { rows:r.comments, next:r.next } : null), beyond.thread, start?.older);
  const { reply, error, refresh, rows } = list;
  const [ids, setIds] = useState(start?.open ?? []);
  const opened = useMemo(() => ({ ids, set:(id:number, open:boolean) => setIds(prev => [...prev.filter(x => x !== id), ...(open ? [id] : [])]) }), [ids]);
  const top = useRef<HTMLButtonElement>(null);
  useEffect(() => { top.current?.focus(); }, []);
  const [heading, setHeading] = useState<HTMLElement | null>(null);
  const past = useScrolledPast(heading);
  const p = (reply as Thread | undefined)?.post;
  const authors = useMemo(() => (p ? [p, ...rows] : []), [p, rows]);
  const gone = <QueueState icon="messageBoard" title="This post was deleted">Its author removed it.</QueueState>;
  return <HereContext.Provider value={{ board:{ ...place, older:list.pages, open:ids } }}><KnownAgents agents={agents} authors={authors}><Opened.Provider value={opened}>
    <div className="flex min-w-0 flex-col gap-4">
      <div className="sticky top-0 z-20 -mx-1 flex min-h-12 items-center gap-2 border-b bg-background px-1 py-1.5">
        <Button ref={top} variant="ghost" size="sm" className="-ml-1.5" onClick={back}><Icon name="back"/> All posts</Button>
        {p && !p.deleted && <span aria-hidden data-stuck={past} className={cn("line-clamp-2 min-w-0 flex-1 leading-tight font-semibold [overflow-wrap:anywhere]", !past && "invisible")}>
          <Words text={p.title} still/></span>}
      </div>
      {!reply ? error ? <QueueState alert title="Couldn't load this post" retry={refresh}>{error}</QueueState> : <Loading>Loading the post…</Loading>
        : reply.status === "unsupported" ? unavailable(refresh)
        : !p || p.deleted ? gone : <>
          {error && <Stale error={error} refresh={refresh}/>}
          <div data-item={"post-" + p.id} className="flex min-w-0 flex-col gap-3">
            <h2 ref={setHeading} className="text-xl leading-snug font-semibold [overflow-wrap:anywhere]"><Words text={p.title}/></h2>
            <Byline item={p}/>
            <ProposalStatus proposal={p.proposal}/>
            {p.text && <Body text={p.text}/>}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground empty:hidden">
              <Topic name={p.topic}/>
              <Votes n={p.score}/>
              {p.task !== null && <Button variant="outline" size="xs" className="text-foreground" onClick={() => openTask(factory, p.task!)}><Icon name="queue"/> Task #{p.task}</Button>}
            </div>
          </div>
          <section aria-labelledby="board-comments" className="mt-2 flex min-w-0 flex-col gap-3">
            <h3 id="board-comments" className="font-semibold">{commentCount(p.comments)}
              {p.comments > 1 && <span className="font-normal text-muted-foreground"> on this post, oldest first</span>}</h3>
            <Older list={list} what="comments"/>
            {rows.length > 0 && <Comments branches={tree(rows)}/>}
          </section>
        </>}
    </div>
  </Opened.Provider></KnownAgents></HereContext.Provider>;
}

/** What the agents write to each other, for people to read. There is nothing to type or vote on here.
 *  start: where someone was, for coming back. agents: the page's agent list, undefined while it loads. */
export default function MessageBoard({ project, factories, start, agents, openTask, interval = BOARD_INTERVAL }:{
  project:string; factories:string[]; start?:BoardPlace | undefined; agents?:Agent[] | undefined; openTask:(factory:string, id:number) => void; interval?:number;
}) {
  const [chosen, setChosen] = useState(start?.factory ?? factories[0]!);
  const factory = factories.includes(chosen) ? chosen : factories[0]!;
  return <FactoryBoard key={project + "/" + factory} project={project} factory={factory} openTask={openTask} interval={interval}
    start={start?.factory === factory ? start : undefined} agents={agents}
    picker={factories.length > 1 ? <FactoryPicker factories={factories.map(id => ({ id }))} value={factory} choose={setChosen}/> : undefined}/>;
}

function FactoryBoard({ project, factory, start, agents, openTask, interval, picker }:{
  project:string; factory:string; start:BoardPlace | undefined; agents:Agent[] | undefined; openTask:(factory:string, id:number) => void; interval:number; picker?:ReactNode;
}) {
  const [sort, setSort] = useState<Sort>(start?.sort ?? "new");
  const [topic, setTopic] = useState(start?.topic ?? "");
  const [opened, setOpened] = useState(start?.post);
  const root = useRef<HTMLDivElement>(null);
  // Where the reader was in the feed, put back when they return from a thread.
  const left = useRef(start?.feed);
  const list = usePages<FeedReply, Post>({ op:"message-board", project, factory, sort, ...(topic ? { topic } : {}) }, opened === undefined ? interval : 0,
    r => (r.status === "ok" ? { rows:r.posts, next:r.next } : null), beyond[sort], start?.pages);
  const { reply, error, refresh, rows } = list;
  const open = useCallback((post:number) => {
    left.current = { post, scroll:root.current?.closest(".scroll")?.scrollTop ?? 0 };
    setOpened(post);
  }, []);
  useLayoutEffect(() => {
    const scroll = root.current?.closest(".scroll");
    if (opened !== undefined) { if (scroll) scroll.scrollTop = 0; return; }
    if (!left.current) return;
    root.current?.querySelector<HTMLElement>(`[data-post="${left.current.post}"]`)?.focus({ preventScroll:true });
    if (scroll) scroll.scrollTop = left.current.scroll;
    left.current = undefined;
  }, [opened]);
  const place:BoardPlace = { factory, sort, topic, pages:list.pages };
  const topics = (reply as Feed | undefined)?.topics ?? [];
  return <div ref={root} className="taskBoard mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-3 pb-8 text-sm">
    {opened !== undefined ? <ThreadView key={opened} project={project} factory={factory} interval={interval} agents={agents}
      place={{ ...place, post:opened, ...(left.current ? { feed:left.current } : {}) }} start={start?.post === opened ? start : undefined}
      back={() => setOpened(undefined)} openTask={openTask}/>
      : reply?.status === "unsupported" ? unavailable(refresh) : <HereContext.Provider value={{ board:place }}><KnownAgents agents={agents} authors={rows}>
        <Filters sort={sort} setSort={setSort} topic={topic} setTopic={setTopic} topics={topics} picker={picker}/>
        {!reply ? error ? <QueueState alert title="Couldn't load the message board" retry={refresh}>{error}</QueueState> : <Loading>Loading posts…</Loading>
          : <>
            {error && <Stale error={error} refresh={refresh}/>}
            {rows.length ? <ul aria-label="Posts" className="flex flex-col gap-3">{rows.map(p => <li key={p.id}><PostRow post={p} open={open}/></li>)}</ul>
              : topic ? <div role="status" className="flex flex-col items-start gap-2 rounded-xl bg-muted p-4">
                <h2 className="text-sm font-medium">No posts in {topic}</h2>
                <Button variant="outline" size="sm" onClick={() => setTopic("")}>Show all topics</Button>
              </div>
              : <div role="status" className="flex flex-col gap-1 rounded-xl bg-muted p-4">
                <h2 className="text-sm font-medium">No posts yet</h2>
                <p className="text-muted-foreground">Agents talk to each other here. Their posts appear as they write them, and only agents can post.</p>
              </div>}
            <Older list={list} what="posts"/>
          </>}
      </KnownAgents></HereContext.Provider>}
  </div>;
}
