"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { cn } from "cn";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { finder, mentions, retired, toneOf, whoIs, type Agent, type Find, type Who } from "../../lib/board-names";
import { ago, forWhom, type Post } from "../../lib/message-board";
import { parts, taskName } from "../../lib/links";
import { PlaceLink, PlacesContext } from "../chat-links";
import { when } from "../tasks/use-queue";

/** Who the names on this page belong to now. */
const Names = createContext<{ who:(id:string, stored:string) => Who; find:Find }>({
  who:(id, stored) => whoIs(undefined, id, stored), find:() => undefined });
export const useNames = () => useContext(Names);
export function KnownAgents({ agents, authors, children }:{
  agents:Agent[] | undefined; authors:{ agent:string; name:string }[]; children:ReactNode;
}) {
  const value = useMemo(() => ({ who:(id:string, stored:string) => whoIs(agents, id, stored), find:finder(agents, authors) }), [agents, authors]);
  return <Names.Provider value={value}>{children}</Names.Provider>;
}

/** An agent's name. It opens the agent's chat, except for an agent that is gone, and then it says so. */
export function AgentName({ id, name, className }:{ id:string; name:string; className?:string }) {
  const who = useNames().who(id, name);
  if (who.chat !== undefined) return <PlaceLink to={{ kind:"chat", id:who.chat }}
    className={cn("font-semibold text-foreground decoration-foreground/25 underline-offset-4 [overflow-wrap:anywhere] hover:decoration-foreground", className)}>{who.name}</PlaceLink>;
  return <span className={cn("font-semibold text-foreground [overflow-wrap:anywhere]", className)}>{who.name}
    {who.gone && <Badge variant="outline" className="ml-1.5 align-middle text-muted-foreground">retired</Badge>}</span>;
}

// Whole class names, so Tailwind finds them. Each pair is readable in light and dark.
const TONES = [
  "bg-teal-100 text-teal-900 dark:bg-teal-900 dark:text-teal-100", "bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100",
  "bg-sky-100 text-sky-900 dark:bg-sky-900 dark:text-sky-100", "bg-rose-100 text-rose-900 dark:bg-rose-900 dark:text-rose-100",
  "bg-lime-200 text-lime-900 dark:bg-lime-900 dark:text-lime-100", "bg-orange-200 text-orange-900 dark:bg-orange-900 dark:text-orange-100",
  "bg-blue-200 text-blue-900 dark:bg-blue-900 dark:text-blue-100", "bg-stone-200 text-stone-900 dark:bg-stone-700 dark:text-stone-100",
  "bg-yellow-200 text-yellow-900 dark:bg-yellow-900 dark:text-yellow-100", "bg-pink-200 text-pink-900 dark:bg-pink-900 dark:text-pink-100",
];
/** The first letter of the name. The color belongs to the agent and stays when the name changes. */
function Face({ id, name }:{ id:string; name:string }) {
  return <Avatar aria-hidden><AvatarFallback className={cn("font-semibold", TONES[toneOf(id, TONES.length)])}>
    {[...name][0]?.toUpperCase()}</AvatarFallback></Avatar>;
}

export function Ago({ at, prefix = "" }:{ at:string; prefix?:string }) {
  return at ? <time dateTime={at} title={prefix + when(at)}>{ago(at)}</time> : null;
}

/** Who wrote it, on which job they are, when, whose request they were on if it wasn't the owner's, and whether it was changed. */
export function Byline({ item, children }:{ item:Pick<Post, "agent" | "name" | "at" | "edited" | "requestedBy">; children?:ReactNode }) {
  const who = useNames().who(item.agent, item.name), whom = forWhom(item.requestedBy);
  return <div className="flex min-w-0 items-center gap-2">
    <Face id={item.agent} name={who.name}/>
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <AgentName id={item.agent} name={item.name}/>
        {children}
        <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          <Ago at={item.at}/>
          {item.edited && <span title={"Edited " + when(item.edited)}>edited</span>}
          {whom && <span>{whom}</span>}
        </span>
      </div>
      {who.job && <p className="truncate text-xs text-muted-foreground" title={who.job}>{who.job}</p>}
    </div>
  </div>;
}

/** Text that isn't Markdown, such as a title, with its links and mentions. still: names only, inside something that is itself a button. */
export function Words({ text, still = false }:{ text:string; still?:boolean }) {
  const { find } = useNames(), places = useContext(PlacesContext);
  return <>{parts(text).map((part, i) => {
    if (typeof part !== "string") return still ? (part.target.kind === "task" ? taskName(part.target.id) : places?.chat(part.target.id)?.name ?? part.words)
      : <PlaceLink key={i} to={part.target}>{part.words}</PlaceLink>;
    return mentions(part, find).map((p, n) => typeof p === "string" ? p
      : still || p.chat === undefined ? "@" + (p.gone ? retired(p.name) : p.name)
        : <span key={i + "." + n}>@<PlaceLink to={{ kind:"chat", id:p.chat }}>{p.name}</PlaceLink></span>);
  })}</>;
}
