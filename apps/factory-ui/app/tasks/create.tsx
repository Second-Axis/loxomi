"use client";

import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { urgencies, type QueueWorker, type TaskSummary } from "../../lib/tasks";
import { newKey, useChange } from "./use-queue";

// Radix Select can't hold "", so Unassigned uses a sentinel that never reaches the host.
export const NONE = "__unassigned";

// The current assignee stays selectable even if the host no longer lists that worker.
// Members must pick a listed worker, so they get no Unassigned choice.
export const assigneeOptions = (workers:QueueWorker[], current?:string | null, required = false) => [
  ...(required ? [] : [{ value:NONE, label:"Unassigned" }]), ...workers.map(w => ({ value:w.id, label:w.name })),
  ...(current && !workers.some(w => w.id === current) ? [{ value:current, label:current }] : []),
];
export const urgencyOptions = urgencies.map(u => ({ value:u, label:u[0]!.toUpperCase() + u.slice(1) }));

// One request is one task. A follow-up links to its parent so the context stays visible.
export default function CreateTask({ project, factory, workers, parent, member = false, close, created }:{
  project:string; factory:string; workers:QueueWorker[]; parent?:number; member?:boolean;
  close:() => void; created:(id:number) => void;
}) {
  // An unchanged draft keeps its key, so a retry or double submit can't queue twice.
  // Any edit makes it a new request with a new key.
  const [key, setKey] = useState(newKey);
  const [assignee, setAssignee] = useState(member ? "" : NONE);
  const [urgency, setUrgency] = useState("normal");
  const { change, notice, pending } = useChange(project, factory, () => {});
  const ids = { request:useId(), title:useId(), assignee:useId(), urgency:useId() };
  return <Dialog open onOpenChange={o => { if (!o) close(); }}>
    <DialogContent className="taskBoard max-h-[calc(100dvh-2rem)] overflow-y-auto text-sm sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>{parent === undefined ? "New task" : "Follow-up to #" + parent}</DialogTitle>
        <DialogDescription>Describe the outcome you want. The request is kept verbatim.</DialogDescription>
      </DialogHeader>
      <form className="flex flex-col gap-4" onChange={() => setKey(newKey())} onSubmit={async event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const title = String(form.get("title") ?? "").trim();
        const task = await change<TaskSummary>({
          op:"task-create", requestKey:key, request:String(form.get("request") ?? ""),
          ...(title ? { title } : {}), assignee:assignee && assignee !== NONE ? assignee : null, urgency,
          ...(parent === undefined || member ? {} : { parent }),
        });
        if (task) created(task.id);
      }}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.request}>Request</Label>
          <Textarea id={ids.request} name="request" required rows={5} maxLength={20000} className="max-h-72" autoFocus/>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={ids.title}>Title</Label>
          <Input id={ids.title} name="title" maxLength={300}/>
          <p className="text-xs text-muted-foreground">Optional. Without one, the host derives it from the request.</p>
        </div>
        <div className="grid gap-4 min-[480px]:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.assignee}>Assign to</Label>
            <Select value={assignee || undefined} required={member} onValueChange={value => { setAssignee(value); setKey(newKey()); }}>
              <SelectTrigger id={ids.assignee} className="w-full"><SelectValue placeholder="Choose a worker"/></SelectTrigger>
              <SelectContent>{assigneeOptions(workers, null, member).map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={ids.urgency}>Urgency</Label>
            <Select value={urgency} onValueChange={value => { setUrgency(value); setKey(newKey()); }}>
              <SelectTrigger id={ids.urgency} className="w-full"><SelectValue/></SelectTrigger>
              <SelectContent>{urgencyOptions.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        {notice?.error && <Alert><Icon name="warning"/><AlertDescription>{notice.text} Your draft is kept; submitting again won&apos;t create a duplicate.</AlertDescription></Alert>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>Cancel</Button>
          <Button type="submit" disabled={pending || (member && !assignee)}>{pending ? "Queuing…" : "Queue task"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
