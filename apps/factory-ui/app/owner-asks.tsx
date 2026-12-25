"use client";

import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { rpc, usePoll } from "../lib/client";
import { asksFor, type Ask, type AskList } from "../lib/asks";
import { withoutLinks } from "../lib/links";
import { LinkedText, useAgentName } from "./chat-links";
import { ApprovalPreview } from "./approvals";

// Questions agents have open for whoever is here: the owner, or a teammate about their own jobs (tasks 394 and 874). The same control answers one on its Queue card,
// in the task, and in their Orchestrator's and the worker's chat. It sends the id of the question on screen,
// so an answer can never land on another one. The host takes the first answer and closes it everywhere.

export const ASK_INTERVAL = 5000;
/** How long a confirmation stays once its question has gone. */
export const ANSWERED_MS = 5000;

// The host can't know whether a tool call can be undone. Its card says who started the work, if that wasn't the owner.
export const askFacts = (a:Ask) => [...(a.approval ? [] : [a.kind === "question" ? "Your answer doesn't approve anything" : a.canUndo ? "Can be undone" : "Can't be undone"]), ...(a.startedBy ? ["Started by " + a.startedBy] : [])].join(" · ");

// ownWords: false where the place has its own reply field for them.
export function OwnerAnswer({ project, factory, ask:a, ownWords = true, onDone }:{
  project:string; factory:string; ask:Ask; ownWords?:boolean; onDone:(message?:string) => void;
}) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [words, setWords] = useState<string | null>(null);
  const busy = useRef(false), alive = useRef(true), named = useAgentName();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const send = async (reply:{ answer:string } | { text:string }) => {
    if (busy.current) return; // no double send
    busy.current = true;
    const said = "answer" in reply ? reply.answer : "text";
    setSending(said);
    setError("");
    try {
      await rpc({ op:"task-answer", project, factory, id:a.task, ask:a.id, ...reply });
      onDone(("answer" in reply ? "You answered “" + reply.answer + "”." : "Your answer is sent.") + " " + named(a.worker) + " continues with it.");
    } catch (e) {
      if (!alive.current) return;
      const { code, message } = e as Error & { code?:string };
      setError(message);
      setSending(null);
      busy.current = false;
      // Answered elsewhere or taken back: the next read shows what became of it.
      if (code === "ask_closed") onDone(message);
    }
  };
  const id = "ask-words-" + a.id, facts = askFacts(a);
  return <div className="grid gap-1.5 text-sm" aria-busy={sending !== null || undefined}>
    {a.approval ? <>
      <p className="font-medium [overflow-wrap:anywhere]">{named(a.worker)} waits for your approval to run this once:</p>
      <ApprovalPreview preview={a.action} label={"What " + named(a.worker) + " will run"}/>
    </> : /* A step is shown exactly as written: that is what a yes approves. */
      <p className="font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">{a.kind === "question" ? <LinkedText text={a.action}/> : a.action}</p>}
    {a.changes && <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{a.changes}</p>}
    {a.again && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{a.again}</p>}
    {facts && <p className="text-xs text-muted-foreground">{facts}</p>}
    <div className="flex flex-wrap gap-2 pt-1">
      {a.answers.map((label, i) => <Button key={label} size="sm" variant={i === 0 && a.kind === "step" ? "default" : "outline"} disabled={sending !== null}
        aria-label={label + ": " + (a.approval ? a.approval.tool + " for " + named(a.worker) : a.kind === "question" ? withoutLinks(a.action) : a.action)} onClick={() => void send({ answer:label })}>{sending === label ? "Sending…" : label}</Button>)}
      {ownWords && !a.approval && words === null && <Button size="sm" variant="ghost" disabled={sending !== null} onClick={() => setWords("")}>Write an answer</Button>}
    </div>
    {words !== null && <form className="grid gap-2 pt-1" onSubmit={e => { e.preventDefault(); if (words.trim()) void send({ text:words }); }}>
      <Label htmlFor={id}>Your answer</Label>
      <Textarea id={id} autoFocus value={words} rows={2} maxLength={20000} className="max-h-60" onChange={e => setWords(e.target.value)}/>
      <Button type="submit" size="sm" className="justify-self-end" disabled={sending !== null || !words.trim()}>{sending === "text" ? "Sending…" : "Send answer"}</Button>
    </form>}
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
  </div>;
}

/** The questions one chat shows, on screen only while there is one or an answer was just given. */
export function OwnerAsksView({ project, factory, asks, message, onDone }:{
  project:string; factory:string; asks:Ask[]; message:string; onDone:(ask:Ask, message?:string) => void;
}) {
  const named = useAgentName();
  if (!asks.length && !message) return null;
  return <section aria-labelledby={asks.length ? "owner-asks-heading" : undefined} className="approvals mx-4 mt-3 shrink-0">
    <Card size="sm">
      {asks.length > 0 && <CardHeader>
        <div className="flex items-center gap-2">
          <Icon name="needsYou" className="size-4"/>
          <h2 id="owner-asks-heading" className="text-sm font-medium">Needs your answer</h2>
          <Badge variant="secondary" aria-label={asks.length + " open"}>{asks.length}</Badge>
        </div>
      </CardHeader>}
      <CardContent className="grid gap-2">
        <div role="status" aria-live="polite">{message && <p className="text-xs">{message}</p>}</div>
        {asks.length > 0 && <ul aria-labelledby="owner-asks-heading" className="max-h-[min(40vh,28rem)] overflow-y-auto">
          {asks.map(a => <li key={a.id} className="grid gap-1.5 border-t border-border py-3 first:border-t-0 first:pt-0 last:pb-0">
            <p className="text-xs text-muted-foreground"><span className="font-medium text-foreground">{named(a.worker)}</span> · task #{a.task}</p>
            <OwnerAnswer project={project} factory={factory} ask={a} onDone={m => onDone(a, m)}/>
          </li>)}
        </ul>}
      </CardContent>
    </Card>
  </section>;
}

// The host gives each person only the questions that were put to them, and takes an answer from nobody else.
// coordinator: this is the reader's own Orchestrator chat, which shows them all.
export default function OwnerAsks({ project, factory, agent, coordinator }:{
  project:string; factory:string; agent:string; coordinator:boolean;
}) {
  const { data, refresh } = usePoll<AskList>({ op:"task-asks", project, factory }, ASK_INTERVAL);
  const [message, setMessage] = useState("");
  // Answered here: hidden at once, whatever the last read still says.
  const [gone, setGone] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), ANSWERED_MS);
    return () => clearTimeout(timer);
  }, [message]);
  const asks = asksFor(data, agent, coordinator).filter(a => !gone.includes(a.id));
  return <OwnerAsksView project={project} factory={factory} asks={asks} message={message}
    onDone={(a, m) => { setGone(ids => [...ids, a.id]); setMessage(m ?? ""); refresh(); }}/>;
}
