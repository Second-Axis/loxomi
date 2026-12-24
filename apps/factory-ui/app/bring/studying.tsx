"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icons";
import { Progress } from "@/components/ui/progress";
import { cn } from "cn";
import { ago, engineName, plural, type Study } from "../../lib/bring";
import { Heading, Trouble } from "./parts";

const phases = ["collect", "read", "write"] as const;
export function Studying({ study, busy, error, stop, away, onDone }:{ study:Study; away:string; busy:string; error:string; stop:() => void; onDone:() => void }) {
  const r = study.running, at = r ? phases.indexOf(r.phase) : 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(timer); }, []);
  const steps = [
    ["Finds your sessions, agents and skills", at > 0 && r?.sessions ? plural(r.sessions, "session") + " in this project." : ""],
    ["Reads them", at >= 1 && r?.sessions ? "Opened " + r.read + " of " + plural(r.sessions, "session") + "." + (at === 1 ? " It reads the ones that tell the most." : "") : ""],
    ["Writes the agents", ""],
  ] as const;
  return <>
    <Heading title="The setup agent is looking at your work">
      <p>It runs on your own {engineName(study.engine)} on this Mac. That takes some minutes, more with many sessions.
        You can leave this page or quit LM. It goes on, and you find it again in Settings › Teammates.</p>
    </Heading>
    <ol className="flex flex-col gap-3" aria-label="Steps">
      {steps.map(([title, more], i) => <li key={title} aria-current={i === at ? "step" : undefined} className={cn("flex items-start gap-2.5", i > at && "text-muted-foreground")}>
        <Icon name={i < at ? "succeeded" : i === at ? "loading" : "statusOther"} className={cn("mt-0.5 size-4 shrink-0", i === at && "animate-spin motion-reduce:animate-none")}/>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5"><span className="font-medium">{title}</span>
          {more && <span className="text-muted-foreground">{more}</span>}
          {i === 1 && i === at && !!r?.sessions && <Progress value={Math.min(100, Math.round(100 * r.read / r.sessions))} aria-label="Sessions opened" className="max-w-64"/>}</div>
      </li>)}
    </ol>
    {study.instructions && <p className="max-w-[65ch] text-muted-foreground [overflow-wrap:anywhere]">Your focus: {study.instructions}</p>}
    {error && <Trouble>{error}</Trouble>}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="lg" variant="outline" disabled={!!busy} onClick={stop}><Icon name="stop"/> {busy === "stop" ? "Stopping…" : "Stop"}</Button>
      <Button size="lg" variant="ghost" onClick={onDone}>{away}</Button>
      {r && <span className="text-xs text-muted-foreground" role="timer">Started {ago(r.at, now)} ago</span>}
    </div>
  </>;
}
