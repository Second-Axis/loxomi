"use client";

import { Badge, NavLink, Skeleton, TextInput, Tooltip } from "@mantine/core";
import { Button } from "./ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { MessageSquare, Pin, PinOff, Plus, Search, X } from "lucide-react";
import { filterDirectory, workerStatus } from "../lib/activity";
import type { Directory, Session, Worker } from "../lib/protocol";
import { usePins } from "../lib/pins";
import SessionStatus from "./session-status";
import "./navigation.css";

type Props = {
  data?:Directory;
  disabled:boolean;
  offline:boolean;
  current?:string;
  open:(id:string)=>void;
  createAgent:()=>void;
};

export default function Navigation({ data, disabled, offline, current, open, createAgent }:Props) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const found = filterDirectory(data ?? { workers:[], sessions:[] }, query);
  const noMatch = !!data && !!query.trim() && !found.workers.length && !found.sessions.length;
  // Pinned rows sit in their own section, in the order they were pinned, so they stay put while the lists
  // below reorder. The orchestrator is pinned until the viewer unpins it.
  const [pins, pin] = usePins();
  const agentPin = (w:Worker) => pins[w.agentId] ?? (w.name === "orchestrator" && !w.general ? 1 : 0);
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
  const clear = () => {
    setQuery("");
    input.current?.focus();
  };
  const row = (id:string, name:string, pinned:boolean, link:ReactNode) => <div className="navRow">
    {link}
    <Button kind="icon" className="pin" data-pin={id} aria-label={(pinned ? "Unpin " : "Pin ") + name}
      onClick={e => { if (!e.detail) follow.current = id; pin(id, !pinned); }}>{pinned ? <PinOff/> : <Pin/>}</Button>
  </div>;
  const agentRow = (w:Worker) => {
    const state = workerStatus(w, offline);
    return <Tooltip key={w.agentId} label={w.description || w.name} position="right" multiline w={240}>
      {row(w.agentId, w.name, !!agentPin(w),
        <NavLink component="button" className="navItem" active={current === w.agentId} aria-current={current === w.agentId}
          onClick={() => open(w.agentId)} noWrap label={w.name}
          rightSection={state === "Idle" || state === "Offline" ? <small>{state}</small> :
            <Badge variant="light" tt="none" size="sm">{state}</Badge>}/>)}
    </Tooltip>;
  };
  const sessionRow = (s:Session) => row(s.sessionId, "Session " + s.sessionId.slice(-8), !!sessionPin(s),
    <NavLink component="button" className="navItem" active={current === s.sessionId}
      aria-current={current === s.sessionId} noWrap onClick={() => open(s.sessionId)}
      label={"Session " + s.sessionId.slice(-8)} leftSection={<MessageSquare/>}
      rightSection={<SessionStatus session={s} offline={offline}/>}/>);
  const pinned = [
    ...found.workers.filter(agentPin).map(w => ({ at:agentPin(w), row:agentRow(w) })),
    ...found.sessions.filter(sessionPin).map(s => ({ at:sessionPin(s),
      row:<Tooltip key={s.sessionId} label={s.sessionId} position="right">{sessionRow(s)}</Tooltip> })),
  ].sort((a, b) => a.at - b.at);
  return <>
    <TextInput className="searchBox" ref={input} leftSection={<Search/>}
        rightSection={query && <Button kind="icon" aria-label="Clear filter" onClick={clear}><X/></Button>} aria-label="Filter agents and sessions" placeholder="Search agents and sessions"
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
          <Button title="Create agent" aria-label="Create agent" kind="icon" disabled={disabled}
            onClick={createAgent}><Plus/></Button>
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
      {!data && <div role="status">{offline ? <p>Host offline</p> : <Skeleton height={36} aria-label="Loading directory"/>}</div>}
    </nav>
  </>;
}
