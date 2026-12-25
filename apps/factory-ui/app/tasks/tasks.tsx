"use client";

import { useState, type ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { usePoll } from "../../lib/client";
import type { ChatWith, Here } from "../chat-links";
import Board from "./board";

export type Discovery = { status:"ok"; factories:{ id:string; role:string }[] } | { status:"unsupported"; message:string };

// A state the queue can't get past. Says what happened and offers the way back.
export function QueueState({ title, children, retry, alert, icon = alert ? "connectionProblem" : "queue" }:{
  title:string; children?:ReactNode; retry?:() => void; alert?:boolean; icon?:IconName;
}) {
  return <div className="taskBoard flex max-w-xl flex-col items-start gap-2.5 py-6" role={alert ? "alert" : "status"}>
    <h2 className="flex items-start gap-2 text-base font-semibold"><Icon name={icon} className="mt-0.5"/>{title}</h2>
    {children && <p className="text-muted-foreground">{children}</p>}
    {retry && <Button variant="outline" onClick={retry}><Icon name="retry"/> Try again</Button>}
  </div>;
}

export function Loading({ children }:{ children:ReactNode }) {
  return <p role="status" className="taskBoard flex items-center gap-2 py-6 text-sm text-muted-foreground">
    <Icon name="loading" className="size-4 animate-spin"/> {children}
  </p>;
}

// Shown in the board header only when there is more than one Factory to choose from.
export function FactoryPicker({ factories, value, choose }:{ factories:{ id:string }[]; value:string; choose:(id:string) => void }) {
  return <Select value={value} onValueChange={choose}>
    <SelectTrigger size="sm" aria-label="Factory" className="max-w-56"><SelectValue/></SelectTrigger>
    <SelectContent>{factories.map(f => <SelectItem key={f.id} value={f.id}>{f.id}</SelectItem>)}</SelectContent>
  </Select>;
}

// The shared queue for the selected Factory as a board of active work, with closed
// work in History. start: a task another page linked to, opened on arrival, and leave goes back to that
// page. chat opens an agent's chat from a card that waits for the owner. home: see Board.
export default function Tasks({ project, member = false, start, leave, chat, home }:{
  project:string; member?:boolean; start?:Here["task"] | undefined; leave?:(() => void) | undefined; chat?:ChatWith; home?:number;
}) {
  const { data, error, refresh } = usePoll<Discovery>({ op:"factories", project }, 0);
  const [chosen, setChosen] = useState(start?.factory ?? "");
  if (!data && error) return <QueueState alert title="Factory host offline" retry={refresh}>
    The queue can&apos;t be viewed until the host is reachable. {error}</QueueState>;
  if (!data) return <Loading>Loading the queue…</Loading>;
  if (data.status !== "ok") return <QueueState title="The queue isn't available on this host" retry={refresh}>
    {data.message || "This Factory's host is running an older lm. Update it to use the queue."}</QueueState>;
  if (!data.factories.length) return member
    ? <QueueState title="No Factory you can open" retry={refresh}>This host has no Factory where you&apos;re an active member. Ask a Factory admin to add you.</QueueState>
    : <QueueState title="No Factory yet" retry={refresh}>Create a Factory on this host to start a shared queue.</QueueState>;
  const factory = data.factories.find(f => f.id === chosen)?.id ?? data.factories[0]!.id;
  return <Queue project={project} factory={factory} member={member} chat={chat} leave={leave} home={home}
    start={start && (start.factory ?? factory) === factory ? start : undefined}
    picker={data.factories.length > 1 ? <FactoryPicker factories={data.factories} value={factory} choose={setChosen}/> : undefined}/>;
}

// One Factory's queue. Keyed by workspace and Factory: nothing survives a switch.
export function Queue({ project, factory, member = false, picker, start, leave, chat, home }:{
  project:string; factory:string; member?:boolean; picker?:ReactNode; start?:Here["task"] | undefined; leave?:(() => void) | undefined; chat?:ChatWith; home?:number;
}) {
  return <Board key={project + "/" + factory} project={project} factory={factory} member={member} picker={picker} start={start} leave={leave} chat={chat} home={home}/>;
}
