"use client";

import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/icons";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "cn";
import { every, isScript, pastText, plural, type Draft, type Said, type Study } from "../../lib/bring";
import type { Joined } from "../../lib/team/types";
import { AgentSheet } from "./agent-sheet";
import { Heading, Trouble, Working } from "./parts";
import { SendDialog } from "./send";
import type { useStudy } from "./use-study";

const kinds = { sessions:"", agent:"Your agent", skill:"Your skill", instructions:"Your instructions" } as const;
export const kindOf = (d:Draft) => kinds[d.from];

/** What comes along besides the instructions, in a few words. */
export const extras = (d:Draft) => [
  d.skills.length ? plural(d.skills.length, "skill") : "",
  ...(n => n ? [plural(n, "script")] : [])(d.skills.flatMap(s => s.files).filter(isScript).length),
  ...d.schedule.map(c => "Checks " + every(c.every).toLowerCase()),
].filter(Boolean);

/** The talk with the setup agent about one agent, or about all of them. */
function Talk({ said, className }:{ said:Said[]; className?:string }) {
  return said.length ? <ul className={cn("flex flex-col gap-2", className)}>{said.map(s => <li key={s.at + s.who} className="[overflow-wrap:anywhere]">
    <span className="font-medium">{s.who === "you" ? "You" : "Setup agent"}:</span> <span className="whitespace-pre-wrap text-muted-foreground">{s.text}</span></li>)}</ul> : null;
}

export function Ask({ label, hint, disabled, send, cancel }:{ label:string; hint:string; disabled:boolean; send:(text:string) => void; cancel?:() => void }) {
  const [text, setText] = useState(""), id = useId();
  return <form className="flex flex-col gap-2" onSubmit={e => { e.preventDefault(); if (text.trim() && !disabled) { send(text.trim()); setText(""); } }}>
    <Label htmlFor={id}>{label}</Label>
    <Textarea id={id} value={text} rows={2} maxLength={2000} className="max-h-60 bg-background" placeholder={hint} onChange={e => setText(e.target.value)} autoFocus={!!cancel}/>
    <div className="flex flex-wrap gap-2"><Button type="submit" size="sm" variant="outline" disabled={disabled || !text.trim()}>Send to the setup agent</Button>
      {cancel && <Button size="sm" type="button" variant="ghost" onClick={cancel}>Cancel</Button>}</div>
  </form>;
}

function AgentCard({ draft:d, study, locked, select, open, write }:{
  draft:Draft; study:Study; locked:boolean; select:(on:boolean) => void; open:() => void; write:(text:string) => void }) {
  const [asking, setAsking] = useState(false), id = useId(), kind = kindOf(d), more = extras(d);
  const changing = study.running && (!study.running.about || study.running.about === d.id);
  return <li><Card size="sm" className={cn("bg-background", !d.selected && "bg-muted/40")} aria-busy={changing || undefined}>
    <CardHeader>
      <CardTitle className="flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]"><h3 id={id}>{d.name}</h3>{kind && <Badge variant="secondary">{kind}</Badge>}</CardTitle>
      <CardAction className="flex items-center gap-2">
        <Label htmlFor={id + "on"} className="font-normal text-muted-foreground">{d.selected ? "Selected" : "Not selected"}</Label>
        <Switch id={id + "on"} checked={d.selected} disabled={locked} onCheckedChange={select} aria-label={"Bring " + d.name}/>
      </CardAction>
    </CardHeader>
    <CardContent className="flex flex-col gap-2 [overflow-wrap:anywhere]">
      <p>{d.does}</p>
      <p><span className="text-muted-foreground">When it gets a job:</span> {d.jobs}</p>
      {d.basedOn && <p><span className="text-muted-foreground">{kind ? "From:" : "Based on:"}</span> {d.basedOn}</p>}
      {more.length > 0 && <p className="text-muted-foreground">{more.join(" · ")}</p>}
      {d.notes.length > 0 && <ul className="flex flex-col gap-1">{d.notes.map(n => <li key={n} className="flex items-start gap-1.5 text-muted-foreground"><Icon name="info" className="mt-0.5 size-4 shrink-0"/><span>{n}</span></li>)}</ul>}
      <Talk said={study.talk.filter(s => s.about === d.id)} className="border-t border-border pt-2"/>
      {changing && <Working>The setup agent is changing it…</Working>}
      {asking && !changing && <div className="border-t border-border pt-3"><Ask label={"What should be different about " + d.name + "?"} hint="For example: it should also check the changelog."
        disabled={locked} send={t => { setAsking(false); write(t); }} cancel={() => setAsking(false)}/></div>}
    </CardContent>
    <CardFooter className="flex-wrap gap-2 bg-transparent">
      <Button size="sm" variant="outline" aria-describedby={id} onClick={open}>Read or edit</Button>
      {!asking && <Button size="sm" variant="ghost" aria-describedby={id} disabled={locked} onClick={() => setAsking(true)}>Ask for a change</Button>}
    </CardFooter>
  </Card></li>;
}

export function Review({ joined, study, busy, error, act, call, clear, away, onDone }:{
  joined:Joined; study:Study; away:string; onDone:() => void } & Pick<ReturnType<typeof useStudy>, "busy" | "error" | "act" | "call" | "clear">) {
  const [reading, setReading] = useState(""), [sending, setSending] = useState(false);
  const chosen = study.drafts.filter(d => d.selected).length, working = !!study.running, opened = study.drafts.find(d => d.id === reading);
  const own = study.drafts.filter(d => d.from === "sessions"), had = study.drafts.filter(d => d.from !== "sessions"), general = study.talk.filter(s => !s.about);
  const past = pastText(study.past);
  const cards = (list:Draft[]) => <ul className="flex flex-col gap-3">{list.map(d => <AgentCard key={d.id} draft={d} study={study} locked={working} open={() => setReading(d.id)}
    write={text => void act("write", { text, about:d.id })}
    select={on => void act("edit", { id:d.id, changes:{ selected:on } }, s => ({ ...s, drafts:s.drafts.map(x => x.id === d.id ? { ...x, selected:on } : x) }))}/>)}</ul>;
  const restart = <AlertDialog>
    <AlertDialogTrigger asChild><Button size="lg" variant="ghost" disabled={working || !!busy}>Start over</Button></AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader><AlertDialogTitle>Start over?</AlertDialogTitle>
        <AlertDialogDescription>You go back to the first page. When you start the setup agent again, it writes new agents in place of these.</AlertDialogDescription></AlertDialogHeader>
      <AlertDialogFooter><AlertDialogCancel>Keep these</AlertDialogCancel><AlertDialogAction onClick={() => void act("back", { to:"start" })}>Start over</AlertDialogAction></AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;

  if (!study.drafts.length) return <>
    <Heading title="Nothing to bring yet"><p className="[overflow-wrap:anywhere]">{study.reason || "The setup agent found nothing that is worth an agent."}</p>{past && <p>{past}</p>}</Heading>
    {error && <Trouble>{error}</Trouble>}
    <div className="flex flex-wrap gap-2"><Button size="lg" onClick={onDone}>{away}</Button>
      <Button size="lg" variant="outline" disabled={!!busy} onClick={() => void act("back", { to:"start" })}>Tell it what to look for</Button></div>
  </>;
  return <>
    <Heading title={own.length ? "Agents from your work" : "Your agents"}>
      <p>Choose which ones {joined.project.name} gets. Read them, change them, or ask the setup agent to. Nothing has left this Mac.</p>
      {past && <p>{past}</p>}
    </Heading>
    {study.problem && !error && <Trouble>{study.problem.text}</Trouble>}
    {error && <Trouble>{error} <Button variant="outline" size="xs" onClick={clear}>Dismiss</Button></Trouble>}
    {own.length > 0 ? cards(own) : study.reason && <p className="text-muted-foreground [overflow-wrap:anywhere]">{study.reason}</p>}
    {had.length > 0 && <section className="flex flex-col gap-3" aria-label="Agents and skills you already have">
      {own.length > 0 && <h3 className="font-medium">You already have these</h3>}{cards(had)}</section>}
    <section className="flex flex-col gap-3 border-t border-border pt-5" aria-label="Write to the setup agent">
      <Talk said={general}/>
      {study.running && !study.running.about ? <Working>The setup agent is changing them…</Working>
        : <Ask label="Write to the setup agent about all of them" hint="For example: make one agent of the two release ones." disabled={working} send={text => void act("write", { text })}/>}
    </section>
    <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-2 border-t border-border bg-background px-1 py-3">
      <Button size="lg" disabled={!chosen || working || !!busy} onClick={() => setSending(true)}>Bring these agents to the factory</Button>
      {working ? <Button size="lg" variant="outline" disabled={busy === "stop"} onClick={() => void act("stop")}><Icon name="stop"/> Stop the change</Button> : restart}
      <span className="text-muted-foreground" role="status">{chosen} of {study.drafts.length} selected</span>
    </div>
    {opened && <AgentSheet key={opened.id} draft={opened} locked={working} close={() => setReading("")}
      save={async changes => { const s = await act("edit", { id:opened.id, changes }); return !!s; }} error={error}/>}
    {sending && <SendDialog joined={joined} call={call} act={act} close={() => setSending(false)}/>}
  </>;
}
