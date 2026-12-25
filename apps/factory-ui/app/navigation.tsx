"use client";

import { Badge, NavLink, Skeleton, TextInput, Tooltip } from "@mantine/core";
import { Button } from "./ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { about, chatName, filterDirectory, jobLine, ownChat, workerStatus } from "../lib/activity";
import type { Directory, Session, Worker } from "../lib/protocol";
import { byMouse } from "./chat-links";
import { usePins } from "../lib/pins";
import SessionStatus from "./session-status";
import "./navigation.css";

type Props = {
  data?:Directory;
  disabled:boolean;
  offline:boolean;
  current?:string;
  reveal?:{ id:string } | undefined;   // a chat to scroll to, a new object each time
  open:(id:string, typing:boolean)=>void;   // typing: put the cursor in the chat's message box
  createAgent?:()=>void;   // absent for a teammate: creating agents is the owner's
};

export default function Navigation({ data, disabled, offline, current, reveal, open, createAgent }:Props) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const found = filterDirectory(data ?? { workers:[], sessions:[] }, query);
  const noMatch = !!data && !!query.trim() && !found.workers.length && !found.sessions.length;
  // Pinned rows sit in their own section, in the order they were pinned, so they stay put while the lists
  // below reorder. The viewer's own Orchestrator is pinned until they unpin it.
  const [pins, pin] = usePins();
  const own = ownChat(data?.workers ?? [])?.agentId;
  const agentPin = (w:Worker) => pins[w.agentId] ?? (w.agentId === own ? 1 : 0);
  const sessionPin = (s:Session) => pins[s.sessionId] ?? 0;
  const workers = found.workers.filter(w => !agentPin(w));
  const sessions = found.sessions.filter(s => !sessionPin(s));
  // A row moves when it is pinned. A keyboard press keeps its place: focus follows the row's button.
  const list = useRef<HTMLElement>(null);
  const follow = useRef("");
  useEffect(() => {
    if (!follow.current) return;
    list.current?.querySelector<HTMLElement>('[data-pin="' + CSS.escape(follow.current) + '"]')?.focus();
    follow.current = "";
  }, [pins]);
  // A chat opened by a link may be far down the list, hidden by a search or not listed yet.
  const revealed = useRef<object>(undefined);
  useEffect(() => {
    if (!reveal || revealed.current === reveal) return;
    const row = list.current?.querySelector('[data-pin="' + CSS.escape(reveal.id) + '"]')?.closest(".navRow");
    if (!row && query) setQuery("");
    if (!row || row.closest("[hidden]")) return;
    revealed.current = reveal;
    row.scrollIntoView({ block:"nearest" });
  });
  const clear = () => {
    setQuery("");
    input.current?.focus();
  };
  const row = (id:string, name:string, pinned:boolean, link:ReactNode) => <div className="navRow">
    {link}
    <Button kind="icon" className="pin" data-pin={id} aria-label={(pinned ? "Unpin " : "Pin ") + name} title={pinned ? "Unpin" : "Pin"}
      onClick={e => { if (!e.detail) follow.current = id; pin(id, !pinned); }}><Icon name={pinned ? "unpin" : "pin"}/></Button>
  </div>;
  const agentRow = (w:Worker) => {
    const state = workerStatus(w, offline);
    const name = chatName(w), job = jobLine(w);
    return <Tooltip key={w.agentId} label={about(w)} position="right" multiline w={240}>
      {row(w.agentId, name, !!agentPin(w),
        <NavLink component="button" className="navItem" active={current === w.agentId} aria-current={current === w.agentId}
          onClick={e => open(w.agentId, byMouse(e))} noWrap
          label={job ? <>{name}<span className="block truncate text-xs font-normal text-muted-foreground">{job}</span></> : name}
          rightSection={state === "Idle" || state === "Offline" || state === "Ended" ? <small>{state}</small> :
            <Badge variant="light" tt="none" size="sm">{state}</Badge>}/>)}
    </Tooltip>;
  };
  const sessionRow = (s:Session) => row(s.sessionId, "Session " + s.sessionId.slice(-8), !!sessionPin(s),
    <NavLink component="button" className="navItem" active={current === s.sessionId}
      aria-current={current === s.sessionId} noWrap onClick={e => open(s.sessionId, byMouse(e))}
      label={"Session " + s.sessionId.slice(-8)} leftSection={<Icon name="session"/>}
      rightSection={<SessionStatus session={s} offline={offline}/>}/>);
  const pinned = [
    ...found.workers.filter(agentPin).map(w => ({ at:agentPin(w), row:agentRow(w) })),
    ...found.sessions.filter(sessionPin).map(s => ({ at:sessionPin(s),
      row:<Tooltip key={s.sessionId} label={s.sessionId} position="right">{sessionRow(s)}</Tooltip> })),
  ].sort((a, b) => a.at - b.at);
  return <>
    <TextInput className="searchBox" ref={input} leftSection={<Icon name="search"/>}
        rightSection={query && <Button kind="icon" aria-label="Clear filter" title="Clear filter" onClick={clear}><Icon name="close"/></Button>} aria-label="Filter agents and sessions" placeholder="Search agents and sessions"
        value={query} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (query) clear();
          else e.currentTarget.blur();
        }}/>
    <nav aria-label="Project sessions" ref={list}>
      {noMatch && <p role="status">No matches in this workspace.</p>}
      {!!pinned.length && <>
        <div className="sectionHeading"><h2>Pinned</h2></div>
        {pinned.map(p => p.row)}
      </>}
      {data && (!query.trim() || !!workers.length) && <>
        <div className="sectionHeading">
          <h2>Agents <span>{workers.length}</span></h2>
          {createAgent && <Button title="Create agent" aria-label="Create agent" kind="icon" disabled={disabled}
            onClick={createAgent}><Icon name="add"/></Button>}
        </div>
        {workers.map(agentRow)}
        {!workers.length && <p>{found.workers.length ? "No other agents" : "No agents configured"}</p>}
      </>}
      {data && (!query.trim() || !!sessions.length) && <>
        <div className="sectionHeading"><h2>Sessions <span>{sessions.length}</span></h2></div>
        {sessions.map(s => <Tooltip key={s.sessionId} label={s.sessionId} position="right">
          {sessionRow(s)}
        </Tooltip>)}
        {!sessions.length && <p>No other sessions</p>}
      </>}
      {!data && <div role="status">{offline ? <p className="flex items-center gap-1.5"><Icon name="connectionProblem"/>Host offline</p> : <Skeleton height={36} aria-label="Loading directory"/>}</div>}
    </nav>
  </>;
}
