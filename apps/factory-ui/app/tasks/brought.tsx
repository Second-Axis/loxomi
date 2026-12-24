"use client";

import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/icons";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "cn";
import { isScript, lineDiff, plural, type BroughtCard, type BroughtPart } from "../../lib/bring";
import { Checks, Fold, Part, SkillText, Text } from "../bring/agent-text";

// What a teammate brings, on the owner's task (task 981): every text that takes effect with the yes, before the yes.

/** The lines that go and come. Long stretches that stay are left out. */
function Changes({ before, after }:{ before:string; after:string }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 2), i + 3).some(l => l.kind !== "same"));
  return <div className="max-h-96 overflow-auto rounded-md bg-muted py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
    {lines.map((l, i) => near[i] ? <span key={i} data-line={l.kind} className={cn("block px-3", l.kind === "in" && "bg-foreground/10 font-semibold", l.kind === "out" && "text-muted-foreground line-through")}>
      <span aria-hidden="true">{l.kind === "in" ? "+ " : l.kind === "out" ? "- " : "  "}</span><span className="sr-only">{l.kind === "in" ? "New: " : l.kind === "out" ? "Goes: " : ""}</span>{l.text || " "}</span>
      : i === 0 || near[i - 1] ? <span key={i} className="block px-3 text-muted-foreground">⋯</span> : null)}
  </div>;
}

function Instructions({ part:p }:{ part:BroughtPart }) {
  if (p.instructions === null) return <p className="text-muted-foreground">Its instructions stay as they are.</p>;
  if (p.before === null) return <Text>{p.instructions}</Text>;
  return <Tabs defaultValue="changes" className="gap-2">
    <TabsList><TabsTrigger value="changes">What changes</TabsTrigger><TabsTrigger value="new">New text</TabsTrigger><TabsTrigger value="before">Text now</TabsTrigger></TabsList>
    <TabsContent value="changes"><Changes before={p.before} after={p.instructions}/></TabsContent>
    <TabsContent value="new"><Text>{p.instructions}</Text></TabsContent>
    <TabsContent value="before"><Text>{p.before}</Text></TabsContent>
  </Tabs>;
}

const names = (p:BroughtPart) => p.brought.map(b => b.name).join(" and ");
function One({ part:p, from }:{ part:BroughtPart; from:string }) {
  const scripts = p.skills.flatMap(s => s.files).filter(isScript).length;
  if (p.action === "leave") return <Fold title={<>{names(p)} <Badge variant="outline">Left out</Badge></>}>
    <p className="[overflow-wrap:anywhere]">{p.agent ? p.agent.name + " does this already. " : ""}{p.why}</p></Fold>;
  const add = p.action === "add";
  return <Fold open title={<>{p.agent?.name ?? names(p)} <Badge variant={add ? "default" : "secondary"}>{add ? "New agent" : "Changes"}</Badge>
    {scripts > 0 && <Badge variant="outline">{plural(scripts, "script")}</Badge>}</>}>
    {!add && p.summary && <Part label="What gets different"><p className="[overflow-wrap:anywhere]">{p.summary}</p></Part>}
    {p.brought.some(b => b.name !== p.agent?.name) && <p className="text-xs text-muted-foreground">Brought by {from} as {names(p)}.</p>}
    {p.changed && <p className="flex items-start gap-1.5 [overflow-wrap:anywhere]"><Icon name="info" className="mt-0.5 size-4 shrink-0"/><span>The setup agent changed what it does: {p.changed}</span></p>}
    {!p.changed && p.rewritten && <p className="text-muted-foreground">The setup agent rewrote the text. What the agent does is the same.</p>}
    <Part label="What it does"><p className="[overflow-wrap:anywhere]">{p.does}</p></Part>
    <Part label="When it gets a job"><p className="[overflow-wrap:anywhere]">{p.jobs}</p></Part>
    {add && p.watches && <p className="text-muted-foreground">It only looks and changes nothing.</p>}
    {p.why && <Part label="Why"><p className="[overflow-wrap:anywhere]">{p.why}</p></Part>}
    <Part label="Its instructions"><Instructions part={p}/></Part>
    {p.checks && <Part label="Checks it makes on its own, from your yes on">{p.checks.length ? <Checks checks={p.checks}/> : <p>None any more.</p>}</Part>}
    {p.skills.length > 0 && <Part label="Skills that come along">{p.skills.map(s => <SkillText key={s.id} skill={s}/>)}</Part>}
    {p.removed.length > 0 && <Part label="Skills that go"><p>{p.removed.join(", ")}</p></Part>}
    {p.dropped.length > 0 && <Part label="Skills that don't come along"><p>{p.dropped.join(", ")}</p></Part>}
  </Fold>;
}

export function Brought({ card }:{ card:BroughtCard }) {
  if (!card.parts.length) return null;
  const order = { add:0, change:1, leave:2 } as const;
  return <section aria-label={"What " + card.from + " brings"} className="flex flex-col gap-2 border-t border-border pt-4">
    <h3 className="text-base font-semibold">What {card.from} brings</h3>
    <p className="text-muted-foreground">{card.state === "waiting" ? "This is all that takes effect with your yes, word for word." : card.state === "merging" ? "The setup agent works on this. It asks you again." : "This is what you decided about."}</p>
    {[...card.parts].sort((a, b) => order[a.action] - order[b.action]).map((p, i) => <One key={i} part={p} from={card.from}/>)}
  </section>;
}
