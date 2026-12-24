"use client";

import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "cn";
import { every, isScript, plural, type Check, type Skill } from "../../lib/bring";

// The full text of an agent that a teammate brings: on their own screen before it leaves their computer, and on the owner's
// task before the yes. Everything is shown as plain text, exactly as it is.

export const Text = ({ children, className }:{ children:string; className?:string }) =>
  <div className={cn("max-h-96 overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]", className)}>{children}</div>;

export function Fold({ title, open = false, children }:{ title:ReactNode; open?:boolean; children:ReactNode }) {
  return <Collapsible defaultOpen={open} className="min-w-0">
    <CollapsibleTrigger className="group/fold flex w-full items-center gap-1.5 rounded-md py-1 text-left font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <Icon name="open" className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/fold:rotate-90 motion-reduce:transition-none"/>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]">{title}</span>
    </CollapsibleTrigger>
    <CollapsibleContent className="flex flex-col gap-2 py-1 pl-5.5">{children}</CollapsibleContent>
  </Collapsible>;
}

export function SkillText({ skill:s }:{ skill:Skill }) {
  const scripts = s.files.filter(isScript).length;
  return <Fold title={<>{s.id}{scripts > 0 && <Badge variant="outline">{plural(scripts, "script")}</Badge>}</>}>
    <p className="text-muted-foreground [overflow-wrap:anywhere]">{s.description}</p>
    <Text>{s.text}</Text>
    {s.files.map(f => <Fold key={f.path} title={<><span className="font-mono text-xs">{f.path}</span>{isScript(f) && <Badge variant="outline">Script, can be run</Badge>}</>}>
      {f.text ? <Text>{f.text}</Text> : <p className="text-muted-foreground">An empty file.</p>}
    </Fold>)}
  </Fold>;
}

export const Checks = ({ checks }:{ checks:Check[] }) => <ul className="flex flex-col gap-1">
  {checks.map((c, i) => <li key={i} className="[overflow-wrap:anywhere]"><span className="font-medium">{every(c.every)}:</span> {c.check}</li>)}</ul>;

export function Part({ label, children }:{ label:string; children:ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-1"><h4 className="text-xs text-muted-foreground">{label}</h4>{children}</div>;
}
