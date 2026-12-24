"use client";

// LM.app opens this page for "Join a Team": the owner's code, Google in the browser, then the project.
import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { Joined } from "../../lib/team/types";
import { JoinProgress, Trouble, useJoin, type Join } from "../team";
import { LoxomiMark } from "../ui";
import { BringAgents } from "./bring";

const openProject = (joined: Joined) => location.assign("/?project=" + joined.project.id);

function CodeForm({ join }: { join: Join }) {
  const [text, setText] = useState("");
  const id = useId();
  return <form className="grid gap-4" onSubmit={event => { event.preventDefault(); if (text.trim()) void join.start({ op: "join-start", code: text }); }}>
    <h1 className="text-xl font-semibold text-balance">Join a team</h1>
    <p id={id + "-hint"} className="text-pretty text-muted-foreground">The owner of the project sends you a code. Paste it here. You can also paste the whole message.</p>
    <div className="grid gap-1.5">
      <Label htmlFor={id}>Code from the owner</Label>
      <Textarea id={id} value={text} onChange={event => setText(event.target.value)} required autoFocus rows={4} spellCheck={false} autoComplete="off" autoCapitalize="none"
        placeholder="lm1_…" className="max-h-48 bg-background font-mono text-sm break-all" aria-invalid={!!join.problem || undefined}
        aria-describedby={id + "-hint" + (join.problem ? " " + id + "-problem" : "")}
        onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }}/>
    </div>
    {join.problem && <Trouble id={id + "-problem"}>{join.problem}</Trouble>}
    <Button type="submit" size="lg" className="cursor-pointer justify-self-start" disabled={join.busy || !text.trim()}>{join.busy ? "Checking the code…" : "Continue"}</Button>
  </form>;
}

/** After the code. bring: the other way in, once LM can take the person's own agents along. */
export function Welcome({ joined, open = openProject, Bring = BringAgents }: { joined: Joined; open?: (joined: Joined) => void; Bring?: typeof BringAgents }) {
  const [bringing, setBringing] = useState(false);
  const { project, owner } = joined;
  if (bringing && Bring) return <Bring joined={joined} onDone={() => open(joined)}/>;
  return <>
    <h1 className="flex items-center gap-2 text-xl font-semibold text-balance"><Icon name="succeeded" className="size-5!"/> You&apos;re in, {joined.me.name}</h1>
    <p className="text-pretty text-muted-foreground"><strong className="font-medium text-foreground">{project.name}</strong> runs on {owner.name}&apos;s Mac. You have your own chat with the
      Orchestrator there, and you see the team&apos;s agents, Queue and message board. Your own projects stay on this Mac, and the team can&apos;t see them.</p>
    <div className="flex flex-wrap gap-2">
      <Button size="lg" className="cursor-pointer" onClick={() => open(joined)}>{Bring ? "Just join" : "Open " + project.name}</Button>
      {Bring && <Button size="lg" variant="outline" className="cursor-pointer" onClick={() => setBringing(true)}>Bring your agents</Button>}
    </div>
  </>;
}

export default function JoinTeam() {
  const join = useJoin(), { step } = join;
  // globals.css makes every main a flex column. Bringing agents has cards and long texts, so it gets more room.
  return <main data-slot="team-page" className="min-h-dvh items-center justify-center px-5 py-10">
    <div className="grid w-full max-w-md gap-4 has-[[data-step]]:max-w-3xl">
      <LoxomiMark size={40}/>
      {step?.state === "joined" ? <Welcome joined={step.joined!}/> : step ? <JoinProgress join={join} step={step}/> : <CodeForm join={join}/>}
    </div>
  </main>;
}
