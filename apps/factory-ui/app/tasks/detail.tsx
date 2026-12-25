"use client";

import { useContext, useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Icon, type IconName } from "@/components/icons";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { connectText, localTimes } from "../../lib/activity";
import { rpc, usePoll } from "../../lib/client";
import {
  TITLE_MAX, TITLE_MIN, canRename, cleanTitle, decodeDetail, effectiveCaps, handledMessage, holdOf, links, offersRetry, resolveStatuses,
  retryable, selfStarted, statusLabel, titleProblem, who,
  type Activity, type Caps, type Exchange, type Gone, type Message, type QueueWorker, type State, type TaskDetail, type TaskSummary,
} from "../../lib/tasks";
import {
  adoptTask, editDraft, fieldNames, newDraft, renameAvailable, renameTask, sendReply, updateTask, type AdoptOutcome, type Draft,
  type Patch, type RenameOutcome,
} from "./actions";
import { OwnerAnswer } from "../owner-asks";
import { Brought } from "./brought";
import { assigneeOptions, NONE, urgencyOptions } from "./create";
import { HereContext, LinkedText, PlacesContext, useAgentName } from "../chat-links";
import { useChange, when, type Notice } from "./use-queue";

// Links named by the activity's own fields (#595 "linked"). A member's hidden parent is null
// and says nothing; ids are never read out of text.
function linkedText(a:Activity) {
  const parts = [
    ...(typeof a.parent === "number" ? ["part of #" + a.parent] : []),
    ...(a.related?.length ? ["related to " + a.related.map(n => "#" + n).join(", ")] : []),
  ];
  if (parts.length) return "updated links: " + parts.join("; ");
  return a.task === undefined ? "updated links" : "linked #" + a.task;
}

export function describe(a:Activity, name = (id:string) => id) {
  const ref = a.task === undefined ? "" : " #" + a.task;
  switch (a.kind) {
    case "created": return "created the task";
    case "status": return "changed status" + (a.from ? " from " + statusLabel(a.from) : "") + (a.to ? " to " + statusLabel(a.to) : "");
    case "assigned": return a.to ? "assigned it to " + name(a.to) : "unassigned it";
    case "urgency": return "set urgency" + (a.to ? " to " + a.to : "");
    case "tags": return "changed tags";
    case "note": return "added an update";
    case "message": return "sent a message";
    case "steer": return "steered the work";
    case "result": return "posted the result";
    case "delegated": return "delegated" + ref + (a.to ? " to " + name(a.to) : "");
    case "linked": return linkedText(a);
    case "retitled": return a.to ? "renamed it" + (a.from ? " from \u201c" + a.from + "\u201d" : "") + " to \u201c" + a.to + "\u201d" : "renamed it";
    case "owner_ask": if (a.approval) return a.state === "answered" ? "answered the approval" : a.state === "closed" ? "closed the approval" : "asked for approval";
      return a.state === "answered" ? "answered the question" : a.state === "withdrawn" ? "took the question back"
      : a.state === "closed" ? "closed the task with the question open" : "asked " + (a.asked ?? "the owner");
    case "owner_text": return "wrote to the owner";
    case "needs_owner": return a.to === "false" ? "cleared the owner flag" : "flagged it for the owner";
    default: return a.kind.replaceAll("_", " ");
  }
}

/** Who wrote something: an agent by the name people know it by. */
function useAuthor() {
  const named = useAgentName();
  return (p:Parameters<typeof who>[0]) => p.kind === "agent" && !p.name ? named(p.id) || who(p) : who(p);
}

/** The iPhone's picture for a kind of entry (BoardView.swift, ActivityRow). It has none for the others. */
const entryIcon:Record<string, IconName | undefined> = { status:"status", message:"message", note:"note", result:"result", created:"created" };

// Correspondence reads "sender → recipients · time"; other entries keep "actor did something".
// Agents read by name, as everywhere else. An older host names only the workers in its list.
export function ActivityEntry({ a, workers = [] }:{ a:Activity; workers?:QueueWorker[] }) {
  const named = useAgentName(), author = useAuthor();
  const name = (id:string) => { const known = named(id); return known !== id ? known : workers.find(w => w.id === id)?.name ?? id; };
  const icon = entryIcon[a.kind] && <Icon name={entryIcon[a.kind]!} className="mr-1.5 inline-block size-3.5 align-[-2px] text-muted-foreground"/>;
  const to = a.recipient ? [a.recipient.name || name(a.recipient.id)] : a.addressees?.map(name);
  return <li className="flex flex-col gap-0.5 border-l-2 border-border pl-3">
    {to ? <span>{icon}<strong>{author(a.actor)}</strong> → <strong>{to.join(", ")}</strong>{a.at && " · "}
      {a.at && <time dateTime={a.at} className="text-xs text-muted-foreground">{when(a.at)}</time>}</span>
      : <span>{icon}<strong>{author(a.actor)}</strong> {describe(a, named)}{a.at && " · "}
        {a.at && <time dateTime={a.at} className="text-xs text-muted-foreground">{when(a.at)}</time>}</span>}
    {a.text && <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]"><LinkedText text={a.text}/></p>}
    {a.kind === "owner_ask" && a.state === "withdrawn" && a.answer && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">Do this instead: <LinkedText text={a.answer}/></p>}
  </li>;
}

// Back keeps the board as it was. On narrow screens it is the way out of the full-screen
// detail; on wide screens it appears only after following a link to another task.
// about: what the job is, in the words of whoever gave it.
export function DetailHeader({ title, depth, back, close, about }:{
  title:ReactNode; depth:number; back:() => void; close:() => void; about?:string | undefined;
}) {
  return <header className="flex flex-col gap-2 border-b border-border px-5 pt-4 pb-3">
    <div className="flex items-center gap-2">
      {depth > 1
        ? <Button variant="ghost" size="sm" onClick={back}><Icon name="back"/> Back</Button>
        : <Button variant="ghost" size="sm" className="min-[769px]:hidden" onClick={close}><Icon name="back"/> Back to Queue</Button>}
      <Button variant="ghost" size="icon-sm" className="ml-auto max-[768px]:hidden" aria-label="Close task" title="Close task" onClick={close}><Icon name="close"/></Button>
    </div>
    <SheetTitle className="text-xl leading-snug font-semibold break-words [overflow-wrap:anywhere]">{title}</SheetTitle>
    {about && <SheetDescription className="[overflow-wrap:anywhere]"><LinkedText text={about}/></SheetDescription>}
  </header>;
}

// Inline rename (#595). Enter saves, Escape cancels, and focus goes back to Rename either way.
// The revision is the one on screen when the editor opened, so a change made meanwhile is a
// conflict. Every error stays under the field; a conflict keeps the typed text and moves the
// editor to the re-read revision, so saving again is one keypress. If the connection refuses
// the field (an older hosted connector), the field says so, keeps the text and sends nothing
// more; once closed, Rename stays hidden for the rest of the page session.
type Editing = { text:string; revision:number };
export function RenameTitle({ task:t, save, initial = null, initialError = "" }:{
  task:TaskSummary; save:(revision:number, title:string) => Promise<RenameOutcome>;
  initial?:Editing | null; initialError?:string;
}) {
  const [editing, setEditing] = useState<Editing | null>(initial);
  const [error, setError] = useState(initialError);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState("");
  // The connection refused the field: the editor keeps the text and sends nothing more.
  const [off, setOff] = useState(false);
  const busy = useRef(false);
  const alive = useRef(true);
  const refocus = useRef(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    renameButton.current?.focus();
  }, [editing]);
  const close = () => { refocus.current = true; setEditing(null); setError(""); };
  const open = () => { setSaved(""); setError(""); setEditing({ text:t.title, revision:t.revision }); };
  const submit = async () => {
    if (!editing || busy.current || off || !renameAvailable()) return;
    const problem = titleProblem(editing.text);
    if (problem) { setError(problem); field.current?.focus(); return; }
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      const r = await save(editing.revision, editing.text);
      if (!alive.current) return;
      if (r.kind === "saved" || r.kind === "unchanged") { setSaved(r.kind === "saved" ? "Renamed." : ""); close(); }
      else if (r.kind === "conflict") {
        setEditing(e => e && { ...e, revision:r.task?.revision ?? e.revision });
        setError(r.message);
        field.current?.focus();
      } else if (r.kind === "unsupported") { setOff(true); setError(r.message); field.current?.focus(); }
      else if (r.kind !== "gone") { setError(r.message); field.current?.focus(); }
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  };
  if (!editing && !renameAvailable()) return null;
  if (!editing) return <div className="flex flex-wrap items-center gap-2">
    <Button ref={renameButton} variant="ghost" size="xs" data-rename-open onClick={open}><Icon name="rename"/> Rename</Button>
    {saved && <span role="status" className="text-xs text-muted-foreground">{saved}</span>}
  </div>;
  const count = cleanTitle(editing.text).length;
  return <form data-rename className="flex flex-col gap-1.5" aria-busy={saving || undefined}
    onSubmit={e => { e.preventDefault(); void submit(); }}>
    <Label htmlFor={id + "title"}>Title</Label>
    <Input ref={field} id={id + "title"} autoFocus value={editing.text} autoComplete="off"
      aria-invalid={!!error || undefined} aria-describedby={id + "hint" + (error ? " " + id + "error" : "")}
      onChange={e => { const text = e.target.value; setEditing(cur => cur && { ...cur, text }); }}
      onKeyDown={e => {
        if (e.nativeEvent?.isComposing) return;
        if (e.key === "Enter") { e.preventDefault(); void submit(); }
        else if (e.key === "Escape") { e.preventDefault(); close(); }
      }}/>
    <p id={id + "hint"} className="text-xs text-muted-foreground tabular-nums">{TITLE_MIN}–{TITLE_MAX} characters · {count} used</p>
    {error && <p id={id + "error"} role="alert" className="text-xs text-destructive">{error}</p>}
    <div className="flex gap-2">
      <Button type="submit" size="sm" disabled={saving || off}>{saving ? "Saving…" : "Save title"}</Button>
      <Button type="button" variant="ghost" size="sm" onClick={close}>Cancel</Button>
    </div>
  </form>;
}

function Field({ label, children }:{ label:string; children:(id:string) => ReactNode }) {
  const id = useId();
  return <div className="flex min-w-0 flex-col gap-1.5"><Label htmlFor={id}>{label}</Label>{children(id)}</div>;
}

function Choice({ id, value, options, disabled, change, placeholder }:{
  id:string; value:string | undefined; options:{ value:string; label:string; icon?:IconName }[]; disabled:boolean;
  change:(value:string) => void; placeholder?:string;
}) {
  return <Select value={value} disabled={disabled} onValueChange={change}>
    <SelectTrigger id={id} className="w-full"><SelectValue placeholder={placeholder}/></SelectTrigger>
    <SelectContent>{options.map(o => <SelectItem key={o.value} value={o.value}>{o.icon && <Icon name={o.icon}/>}{o.label}</SelectItem>)}</SelectContent>
  </Select>;
}

// Every control here exists only when the host's caps for this task allow it.
export function TaskControls({ task:t, caps, workers, pending, update, followUp }:{
  task:TaskSummary; caps:Caps; workers:QueueWorker[]; pending:boolean;
  update:(patch:Patch) => void; followUp?:() => void;
}) {
  const statusOptions = resolveStatuses.map(s => ({ value:s as string, label:statusLabel(s), icon:statusIcon(s) }));
  const fields = caps.canResolve || caps.canReassign || caps.canEdit;
  const canRetry = caps.canRetry && retryable(t.status);
  const canCancel = caps.canCancel && t.status !== "cancelled" && t.status !== "done";
  const actions = caps.canResolve || canRetry || caps.canShare || canCancel || !!followUp;
  if (!fields && !actions) return null;
  return <div className="flex flex-col gap-3">
    {fields && <div className="grid gap-3 min-[480px]:grid-cols-2">
      {caps.canResolve && <Field label="Status">{id => <Choice id={id} disabled={pending} placeholder={statusLabel(t.status)}
        value={resolveStatuses.includes(t.status as never) ? t.status : undefined} options={statusOptions}
        change={value => { if (value !== t.status) update({ status:value }); }}/>}</Field>}
      {caps.canReassign && <Field label="Assignee">{id => <Choice id={id} disabled={pending} value={t.assignee ?? NONE}
        options={assigneeOptions(workers, t.assignee)}
        change={value => { const next = value === NONE ? null : value; if (next !== t.assignee) update({ assignee:next }); }}/>}</Field>}
      {caps.canEdit && <Field label="Urgency">{id => <Choice id={id} disabled={pending} value={t.urgency} options={urgencyOptions}
        change={value => { if (value !== t.urgency) update({ urgency:value }); }}/>}</Field>}
    </div>}
    {actions && <div className="flex flex-wrap gap-2">
      {canRetry && <Button variant="outline" size="sm" disabled={pending} onClick={() => update({ status:"queued" })}><Icon name="retry"/> Retry task</Button>}
      {caps.canResolve && !t.ownerAsk && <Button variant="outline" size="sm" disabled={pending} onClick={() => update({ needsOwner:!t.needsOwner })}>
        {t.needsOwner ? "Clear owner flag" : "Flag for owner"}</Button>}
      {caps.canShare && <Button variant="outline" size="sm" disabled={pending}
        onClick={() => update({ visibility:t.visibility === "team" ? "private" : "team" })}>
        {t.visibility === "team" ? "Stop replies by others" : "Let others reply"}</Button>}
      {followUp && <Button variant="outline" size="sm" onClick={followUp}>Add follow-up task</Button>}
      {canCancel && <AlertDialog>
        <AlertDialogTrigger asChild><Button variant="destructive" size="sm" disabled={pending}>Cancel task</Button></AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel task #{t.id}?</AlertDialogTitle>
            <AlertDialogDescription>The task moves to History as cancelled. Workers stop treating it as open work.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep task</AlertDialogCancel>
            <AlertDialogAction onClick={() => update({ status:"cancelled" })}>Cancel task</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
    </div>}
  </div>;
}

type LinkItem = Pick<TaskSummary, "id" | "title" | "status" | "assignee">;
function LinkList({ label, items, open }:{ label:string; items:LinkItem[]; open:(id:number) => void }) {
  const named = useAgentName();
  if (!items.length) return null;
  return <div className="flex flex-col gap-1">
    <h4 className="text-xs font-medium text-muted-foreground">{label}</h4>
    <ul className="flex flex-col gap-1">{items.map(t => <li key={t.id}>
      <button type="button" onClick={() => open(t.id)}
        className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="text-xs text-muted-foreground tabular-nums">#{t.id}</span>
        <span className="line-clamp-1 min-w-0 flex-1 break-words [overflow-wrap:anywhere]" title={t.title}>{t.title || "Task #" + t.id}</span>
        <span className="text-xs text-muted-foreground">
          {[t.status && statusLabel(t.status), t.status && (t.assignee ? named(t.assignee) : "Unassigned")].filter(Boolean).join(" · ") || "Not loaded"}
        </span>
      </button>
    </li>)}</ul>
  </div>;
}

// Adopting held work (#801). revision: the task revision the owner acted on.
export type Adoption = { kind:"pending"; revision:number } | { kind:"done" | "error"; revision:number; text:string };
export function adoptedText(o:Extract<AdoptOutcome, { kind:"adopted" | "handled" }>, name = (id:string) => id) {
  const now = o.task ? " Now: " + statusLabel(o.task.status) + " · " + (o.task.assignee ? name(o.task.assignee) : "Unassigned") + "." : "";
  return (o.kind === "adopted" ? "Adopted. It runs once for you." : handledMessage + ".") + now;
}

// The owner's one action on held work, beside the message that explains it. The outcome line takes focus once
// the decision lands.
export function AdoptAction({ held, revision, adoption, busy, adopt, statusRef }:{
  held:boolean; revision:number; adoption:Adoption | null; busy:boolean; adopt:() => void; statusRef?:Ref<HTMLParagraphElement>;
}) {
  // Until a newer revision arrives, the decided version isn't offered again.
  const show = held && !(adoption?.kind === "done" && adoption.revision === revision);
  const pending = adoption?.kind === "pending";
  return <>
    {adoption?.kind === "done" && <p ref={statusRef} tabIndex={-1} role="status"
      className="rounded-lg bg-muted px-3 py-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">{adoption.text}</p>}
    {show && <div className="flex flex-col items-start gap-1.5" aria-busy={pending || undefined}>
      <Button size="sm" disabled={pending || busy} aria-describedby="task-adopt-note" onClick={adopt}>{pending ? "Adopting…" : "Adopt"}</Button>
      <p id="task-adopt-note" className="text-xs text-muted-foreground">Runs this once, billed to you.</p>
    </div>}
    {show && adoption?.kind === "error" && <Alert><Icon name="warning"/><AlertDescription className="flex flex-wrap items-center gap-2">
      Couldn&apos;t adopt this task. {adoption.text}
      <Button variant="outline" size="xs" disabled={busy} onClick={adopt}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>}
  </>;
}

/** One picture per status, as on the iPhone (TaskStatus.symbol). */
const statusIcons:Record<string, IconName | undefined> = { queued:"statusQueued", in_progress:"statusInProgress", blocked:"statusBlocked",
  in_review:"statusInReview", done:"statusDone", paused:"statusPaused", cancelled:"statusCancelled" };
export const statusIcon = (status:string) => statusIcons[status] ?? "statusOther";

/** One picture per state, the same in the ticket, on the card and on the iPhone. */
export const stateIcon:Record<State, IconName> = { working:"inProgress", waiting:"waiting", you:"needsYou", done:"statusDone", cancelled:"statusCancelled" };

const By = ({ name, at }:{ name:string; at:string }) => <p className="text-xs text-muted-foreground">
  <span className="font-medium text-foreground">{name}</span>{at && <> · <time dateTime={at}>{when(at)}</time></>}</p>;

// The owner's last words here and what became of them.
export function replyLine({ state, to }:Exchange) {
  const name = to?.name ?? "the agent";
  return state === "sent" ? "Sent to " + name + "." : state === "read" ? (to?.name ?? "The agent") + " has read your reply." : "";
}
function YourWords({ reply }:{ reply:Exchange }) {
  const line = replyLine(reply);
  return <div className="flex flex-col gap-2">
    <div className="flex flex-col gap-1 self-end rounded-lg bg-muted px-3 py-2">
      <By name="You" at={reply.at}/>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{reply.text}</p>
    </div>
    <p role="status" className="self-end text-xs text-muted-foreground empty:hidden">{line}</p>
    {reply.answer && <div className="flex flex-col gap-1">
      <By name={reply.answer.by.name} at={reply.answer.at}/>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]"><LinkedText text={reply.answer.text}/></p>
    </div>}
  </div>;
}

// What a person reads first, and usually all they read: the state, whether they have to do something, what is going
// on and who says so. Then what they can do about it, and the reply, whose button names the agent that gets it.
export function TaskMessage({ message:m, assignee, shared, action, reply }:{
  message:Message; assignee:string | null; shared:boolean; action?:ReactNode;
  reply?:{ draft:Draft; setDraft:(d:Draft) => void; send:() => void; pending:boolean; answers:boolean; typing?:boolean } | undefined;
}) {
  // The agent answered by renewing its message, so the owner's words come before it.
  const answered = m.reply?.state === "answered" && !m.reply.answer;
  const to = m.replyTo?.name ?? assignee, id = useId(), accounts = useContext(PlacesContext)?.accounts;
  return <section aria-labelledby="task-message" className="flex flex-col gap-4">
    <div className={cn("flex flex-col items-start gap-2", !answered && "-mb-2")}>
      <Badge variant={m.state === "you" ? "default" : "secondary"}><Icon name={stateIcon[m.state]} plain/>{m.label}</Badge>
      <h3 id="task-message" className="text-base font-semibold [overflow-wrap:anywhere]">{m.headline}</h3>
    </div>
    {answered && <YourWords reply={m.reply!}/>}
    <div className="flex flex-col gap-1.5">
      <p data-message className="whitespace-pre-wrap [overflow-wrap:anywhere]"><LinkedText text={localTimes(m.text, m.times, Date.now())}/></p>
      <By name={m.by?.name ?? "LM"} at={m.at}/>
      {m.progress && <p className="text-xs text-muted-foreground">{m.progress}</p>}
    </div>
    {m.connect && accounts && <Button variant="outline" size="sm" className="self-start" onClick={accounts}>{connectText(m.connect)}</Button>}
    {action}
    {m.reply && !answered && <YourWords reply={m.reply}/>}
    {reply && <form className="flex flex-col gap-2" onSubmit={e => { e.preventDefault(); reply.send(); }}>
      <Label htmlFor={id}>Your reply</Label>
      <Textarea id={id} data-reply autoFocus={reply.typing} value={reply.draft.text} maxLength={20000} rows={2} className="max-h-60"
        aria-describedby={reply.answers || shared ? id + "hint" : undefined}
        onChange={e => reply.setDraft(editDraft(reply.draft, e.target.value))}/>
      {(reply.answers || shared) && <p id={id + "hint"} className="text-xs text-muted-foreground">{reply.answers
        ? "This answers the question above, in your own words." : "Everyone who can see this task can read it."}</p>}
      <Button type="submit" size="sm" className="self-end" disabled={reply.pending || !reply.draft.text.trim()}>
        {reply.pending ? "Sending…" : to ? "Reply to " + to : "Send reply"}</Button>
    </form>}
  </section>;
}

function More({ id, title, children }:{ id:string; title:string; children:ReactNode }) {
  return <AccordionItem value={id} data-part={id}>
    <AccordionTrigger>{title}</AccordionTrigger>
    <AccordionContent className="flex flex-col gap-3 pb-4">{children}</AccordionContent>
  </AccordionItem>;
}

// The message, then everything else under its own name, closed until somebody opens it. What is open stays open
// while the task refreshes. parts: the open ones. typing: the cursor starts in the reply field.
export function DetailBody({ detail, known, workers, caps, pending, notice, conflict, draft, open, update, reapply, dismiss,
  setDraft, reply, followUp, rename, owner = false, ask, adoption = null, adopt = () => {}, statusRef, parts = [], setParts = () => {}, typing = false }:{
  detail:TaskDetail; known:TaskSummary[]; workers:QueueWorker[]; caps:Caps; pending:boolean; notice:Notice | null;
  conflict:Patch | null; draft:Draft; open:(id:number) => void; update:(patch:Patch) => void; reapply:() => void;
  dismiss:() => void; setDraft:(d:Draft) => void; reply:() => void; followUp?:() => void; rename?:ReactNode;
  owner?:boolean; ask?:ReactNode; adoption?:Adoption | null; adopt?:() => void; statusRef?:Ref<HTMLParagraphElement>;
  parts?:string[]; setParts?:(open:string[]) => void; typing?:boolean;
}) {
  const t = detail.task, m = t.message, named = useAgentName(), author = useAuthor();
  const related = links(t, known), linked = related.children.length + related.related.length + (related.parent ? 1 : 0);
  // What the viewer can change is in the controls below, with its present value.
  const facts = [["Status", !caps.canResolve && <span className="inline-flex items-center gap-1.5"><Icon name={statusIcon(t.status)} className="size-4"/>{statusLabel(t.status)}</span>], ["Assignee", !caps.canReassign && (t.assignee ? named(t.assignee) : "Nobody")],
    ["Urgency", !caps.canEdit && t.urgency[0]!.toUpperCase() + t.urgency.slice(1)],
    ["Who can reply", t.visibility === "team" && "Everyone in this project"], ["Asked by", t.askedBy && t.askedBy[0]!.toUpperCase() + t.askedBy.slice(1)], ["Started by", selfStarted(t) && "An agent, by itself"], ["Number", "#" + t.id], ["Created", when(t.createdAt)]]
    .filter(([, value]) => value) as [string, ReactNode][];
  return <div className="flex flex-col gap-6 px-5 py-4">
    {conflict && <Alert><AlertDescription>Someone else changed this task, so your change to {Object.keys(conflict).map(k => fieldNames[k] ?? k).join(", ")} wasn&apos;t applied.
      The latest version is shown.{" "}<Button variant="outline" size="xs" disabled={pending} onClick={reapply}>Apply again</Button></AlertDescription></Alert>}
    {notice && <Alert role={notice.error ? "alert" : "status"}><AlertDescription className="flex flex-wrap items-center gap-2">{notice.text}
      <Button variant="ghost" size="xs" onClick={dismiss}>Dismiss</Button></AlertDescription></Alert>}

    <TaskMessage message={m} assignee={t.assignee && named(t.assignee)} shared={t.visibility === "team"}
      reply={caps.canComment ? { draft, setDraft, send:reply, pending, answers:!!t.ownerAsk && !t.ownerAsk.approval, typing } : undefined}
      action={<>
        {ask}
        {owner && <AdoptAction held={!!holdOf(detail)} revision={t.revision} adoption={adoption} busy={pending} adopt={adopt} statusRef={statusRef}/>}
        {offersRetry(t, caps) && <Button variant="outline" size="sm" className="self-start"
          disabled={pending} onClick={() => update({ status:"queued" })}><Icon name="retry"/> Retry</Button>}
      </>}/>
    {detail.brought && <Brought card={detail.brought}/>}

    <Accordion type="multiple" value={parts} onValueChange={setParts} className="border-t border-border">
      {detail.result && <More id="result" title="Full result">
        <By name={author(detail.result.author)} at={detail.result.at}/>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]"><LinkedText text={detail.result.text}/></p>
      </More>}
      <More id="order" title="Original order">
        {detail.request ? <>
          <By name={author(detail.request.author)} at={detail.request.at}/>
          <p data-request className="whitespace-pre-wrap [overflow-wrap:anywhere]"><LinkedText text={detail.request.text}/></p>
        </> : <p className="text-muted-foreground">The host didn&apos;t include the original order.</p>}
      </More>
      {linked > 0 && <More id="linked" title={"Linked work (" + linked + ")"}>
        <LinkList label="Parts" items={related.children} open={open}/>
        <LinkList label="Part of" items={related.parent ? [related.parent] : []} open={open}/>
        <LinkList label="Related" items={related.related} open={open}/>
      </More>}
      <More id="discussion" title={"Discussion and activity (" + detail.activity.length + ")"}>
        {detail.activity.length ? <ol className="flex flex-col gap-3">{detail.activity.map(a => <ActivityEntry key={a.id} a={a} workers={workers}/>)}</ol>
          : <p className="text-muted-foreground">No activity yet.</p>}
      </More>
      <More id="details" title="Details">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">{facts.map(([name, value]) => <div key={name} className="contents">
          <dt className="text-muted-foreground">{name}</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{value}</dd></div>)}</dl>
        {rename}
        <TaskControls task={t} caps={caps} workers={workers} pending={pending} update={update} followUp={followUp}/>
      </More>
    </Accordion>
  </div>;
}

// owner: the host said this viewer is the Factory owner (board viewer.role) and it isn't a member sign-in.
// member, principal, role: who a member is, for Rename only (canRename). start: the parts that are open again after Back.
// typing: it was opened to reply, so the cursor starts in the reply field.
export default function Detail({ project, factory, id, known, workers, board, depth, origin, open, back, close, gone, followUp, refreshBoard,
  owner = false, member = false, principal, role, start = [], typing = false }:{
  project:string; factory:string; id:number; known:TaskSummary[]; workers:QueueWorker[]; board:{ canEdit:boolean };
  depth:number; origin:number; open:(id:number) => void; back:() => void; close:() => void; gone:(message:string) => void;
  followUp?:(parent:number) => void; refreshBoard:() => void; owner?:boolean; member?:boolean; principal?:string; role?:string;
  start?:string[] | undefined; typing?:boolean;
}) {
  const [parts, setParts] = useState(start);
  const { data, error, refresh } = usePoll<unknown>({ op:"task", project, factory, id }, 5000);
  const { change, notice, pending, dismiss } = useChange(project, factory, () => { refresh(); refreshBoard(); });
  const [draft, setDraft] = useState(newDraft);
  const [conflict, setConflict] = useState<Patch | null>(null);
  const missing = (data as Partial<Gone> | undefined)?.gone ? (data as Gone) : null;
  useEffect(() => { if (missing) gone(missing.message); }, [missing, gone]);
  const detail = data && !missing ? decodeDetail(data) : null;
  const t = detail?.task;
  const [adoption, setAdoption] = useState<Adoption | null>(null);
  const adopting = useRef(false);
  const alive = useRef(true);
  const statusRef = useRef<HTMLParagraphElement>(null), named = useAgentName();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (adoption?.kind === "done") statusRef.current?.focus(); }, [adoption]);
  // One adopt at a time, at the revision on screen. A 409 is reported, never retried.
  const adopt = async () => {
    if (!t || adopting.current || pending) return;
    adopting.current = true;
    const revision = t.revision;
    setAdoption({ kind:"pending", revision });
    try {
      const r = await adoptTask(params => rpc({ ...params, project, factory }), id, revision);
      if (!alive.current) return;
      if (r.kind === "gone") { gone(r.message); return; }
      setAdoption(r.kind === "failed" ? { kind:"error", revision, text:r.message } : { kind:"done", revision, text:adoptedText(r, named) });
      refresh();
      refreshBoard();
    } finally { adopting.current = false; }
  };
  // A rename re-reads on every outcome, so the title on screen is the host's.
  const rename = async (revision:number, title:string) => {
    const r = await renameTask(params => rpc({ ...params, project, factory }), id, revision, title, t?.title ?? "");
    if (!alive.current) return r;
    if (r.kind === "gone") gone(r.message);
    else if (r.kind !== "invalid" && r.kind !== "unchanged" && r.kind !== "unsupported") { refresh(); refreshBoard(); }
    return r;
  };
  // The editor stays mounted after a refusal so its message is read; it hides itself once closed.
  const renamable = !!t && canRename(t, { owner, member, principal, role });
  const update = async (patch:Patch) => {
    if (!t) return;
    setConflict(null);
    const r = await updateTask(change, id, t.revision, patch);
    if (r.kind === "gone") gone(r.message);
    else if (r.kind === "conflict") setConflict(r.patch);
  };
  return <Sheet open onOpenChange={o => { if (!o) close(); }}>
    <SheetContent side="right" showCloseButton={false} {...(t?.message.about ? {} : { "aria-describedby":undefined })}
      // Escape inside the rename field cancels the edit; it never closes the task.
      onEscapeKeyDown={e => { if ((e.target as Element | null)?.closest?.("[data-rename]")) e.preventDefault(); }}
      // Focus returns to the card (or History row) that opened the detail.
      onCloseAutoFocus={e => { e.preventDefault(); document.querySelector<HTMLElement>(`[data-task-card="${origin}"]`)?.focus(); }}
      className="taskBoard gap-0 p-0 text-sm data-[side=right]:w-full data-[side=right]:sm:max-w-none min-[769px]:data-[side=right]:w-[40rem] min-[769px]:data-[side=right]:max-w-[calc(100vw-3rem)]">
      <DetailHeader depth={depth} back={back} close={close} title={t ? t.title : "Task #" + id} about={t?.message.about}/>
      <ScrollArea className="min-h-0 flex-1">
        {!data && error && <Alert className="m-5"><Icon name="connectionProblem"/><AlertDescription>{error} <Button variant="outline" size="xs" onClick={refresh}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>}
        {!data && !error && <p role="status" className="flex items-center gap-2 px-5 py-4 text-muted-foreground"><Icon name="loading" className="size-4 animate-spin"/> Loading task…</p>}
        {!!data && !missing && !t && <Alert className="m-5"><Icon name="warning"/><AlertDescription>The host returned an unreadable task. <Button variant="outline" size="xs" onClick={refresh}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>}
        {t && detail && <HereContext.Provider value={{ task:{ factory, id, parts } }}>
          {error && <Alert className="mx-5 mt-4"><Icon name="connectionProblem"/><AlertDescription>Showing the last loaded version. {error} <Button variant="outline" size="xs" onClick={refresh}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>}
          <DetailBody detail={detail} known={known} workers={workers} caps={effectiveCaps(t, board)} pending={pending} notice={notice}
            conflict={conflict} draft={draft} open={open} update={patch => void update(patch)} reapply={() => { if (conflict) void update(conflict); }}
            dismiss={dismiss} setDraft={setDraft} reply={() => { void sendReply(change, id, draft, t.ownerAsk).then(next => setDraft(cur => (cur.key === draft.key ? next : cur))); }}
            followUp={followUp && (() => followUp(t.id))} owner={owner} adoption={adoption} adopt={() => void adopt()} statusRef={statusRef} parts={parts} setParts={setParts} typing={typing}
            rename={renamable ? <RenameTitle key={t.id} task={t} save={rename}/> : undefined}
            ask={t.ownerAsk && <OwnerAnswer key={t.ownerAsk.id} project={project} factory={factory} ask={t.ownerAsk} ownWords={false}
              onDone={() => { refresh(); refreshBoard(); }}/>}/>
        </HereContext.Provider>}
      </ScrollArea>
    </SheetContent>
  </Sheet>;
}
