"use client";

import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { every, isScript, type BroughtAgent, type Draft } from "../../lib/bring";
import { Fold } from "./agent-text";

type Fields = Omit<BroughtAgent, "id">;
const fieldsOf = ({ name, does, jobs, instructions, skills, schedule }:Draft):Fields => ({ name, does, jobs, instructions, skills, schedule });

/** All of one agent, to read and to change. Saving cleans the text again on this computer. */
export function AgentSheet({ draft, locked, error, save, close }:{
  draft:Draft; locked:boolean; error:string; save:(changes:Fields) => Promise<boolean>; close:() => void }) {
  const [f, setF] = useState(() => fieldsOf(draft)), [saving, setSaving] = useState(false), [leaving, setLeaving] = useState(false);
  const id = useId(), set = (changes:Partial<Fields>) => { setF(x => ({ ...x, ...changes })); setLeaving(false); };
  const changed = JSON.stringify(f) !== JSON.stringify(fieldsOf(draft)), off = locked || saving;
  const skill = (at:number, changes:object) => set({ skills:f.skills.map((s, i) => i === at ? { ...s, ...changes } : s) });
  const submit = async () => {
    setSaving(true);
    const ok = await save(f);
    if (ok) close(); else setSaving(false);
  };
  const text = (label:string, value:string, change:(v:string) => void, rows:number, mono = false) => {
    const at = id + label;
    return <div className="flex min-w-0 flex-col gap-1.5"><Label htmlFor={at}>{label}</Label>
      <Textarea id={at} value={value} rows={rows} disabled={off} spellCheck={!mono} className={"max-h-[60vh] bg-background " + (mono ? "font-mono text-xs leading-relaxed" : "")} onChange={e => change(e.target.value)}/></div>;
  };
  return <Sheet open onOpenChange={o => { if (!o) { if (changed && !saving) setLeaving(true); else close(); } }}>
    <SheetContent side="right" className="taskBoard gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-none min-[769px]:data-[side=right]:w-[44rem] min-[769px]:data-[side=right]:max-w-[calc(100vw-3rem)]">
      <header className="flex flex-col gap-1 border-b border-border px-5 py-4 pr-12"><SheetTitle className="[overflow-wrap:anywhere]">{draft.name}</SheetTitle>
        <SheetDescription>This is everything the team gets of this agent. Change what you like.</SheetDescription></header>
      <ScrollArea className="min-h-0 flex-1"><form id={id + "form"} className="flex flex-col gap-5 px-5 py-4" onSubmit={e => { e.preventDefault(); if (changed && !off) void submit(); }}>
        <div className="flex min-w-0 flex-col gap-1.5"><Label htmlFor={id + "name"}>Name</Label>
          <Input id={id + "name"} value={f.name} maxLength={60} disabled={off} className="max-w-sm bg-background" onChange={e => set({ name:e.target.value })}/></div>
        {text("What it does", f.does, does => set({ does }), 2)}
        {text("When it gets a job", f.jobs, jobs => set({ jobs }), 2)}
        {text("Its instructions", f.instructions, instructions => set({ instructions }), 14, true)}
        {f.schedule.length > 0 && <div className="flex flex-col gap-2"><h3 className="font-medium">Checks it makes on its own</h3>
          <p className="text-muted-foreground">They start only if the owner of the team says yes.</p>
          {f.schedule.map((c, i) => <div key={i} className="flex flex-wrap items-end gap-2">
            <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1.5"><Label htmlFor={id + "check" + i}>{every(c.every)}</Label>
              <Textarea id={id + "check" + i} value={c.check} rows={2} disabled={off} className="max-h-60 bg-background" onChange={e => set({ schedule:f.schedule.map((x, j) => j === i ? { ...x, check:e.target.value } : x) })}/></div>
            <Button type="button" size="sm" variant="ghost" disabled={off} onClick={() => set({ schedule:f.schedule.filter((_, j) => j !== i) })}><Icon name="remove"/> Remove</Button></div>)}
        </div>}
        {f.skills.length > 0 && <div className="flex flex-col gap-2"><h3 className="font-medium">Skills that come along</h3>
          {f.skills.map((s, i) => <Fold key={s.id} title={<>{s.id}{s.files.some(isScript) && <Badge variant="outline">Has scripts</Badge>}</>}>
            {text("When the agent uses " + s.id, s.description, description => skill(i, { description }), 2)}
            {text("The text of " + s.id, s.text, v => skill(i, { text:v }), 10, true)}
            {s.files.map((file, n) => <Fold key={file.path} title={<><span className="font-mono text-xs">{file.path}</span>{isScript(file) && <Badge variant="outline">Script, can be run</Badge>}</>}>
              {text("The file " + s.id + "/" + file.path, file.text, v => skill(i, { files:s.files.map((x, m) => m === n ? { ...x, text:v } : x) }), 10, true)}
              <Button type="button" size="sm" variant="ghost" className="self-start" disabled={off} onClick={() => skill(i, { files:s.files.filter((_, m) => m !== n) })}><Icon name="remove"/> Remove this file</Button>
            </Fold>)}
            <Button type="button" size="sm" variant="ghost" className="self-start" disabled={off} onClick={() => set({ skills:f.skills.filter((_, j) => j !== i) })}><Icon name="remove"/> Remove the skill {s.id}</Button>
          </Fold>)}
        </div>}
      </form></ScrollArea>
      <footer className="flex flex-col gap-2 border-t border-border px-5 py-3">
        {error && !saving && <Alert variant="destructive"><Icon name="warning"/><AlertDescription className="[overflow-wrap:anywhere]">{error}</AlertDescription></Alert>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" form={id + "form"} size="lg" disabled={!changed || off}>{saving ? "Saving…" : "Save"}</Button>
          <Button type="button" size="lg" variant="ghost" disabled={saving} onClick={close}>{changed ? "Discard changes" : "Close"}</Button>
          {leaving && changed && <span role="alert">You have changes that aren't saved.</span>}
          {locked && <span className="text-muted-foreground">You can change it when the setup agent is done.</span>}
        </div>
      </footer>
    </SheetContent>
  </Sheet>;
}
