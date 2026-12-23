"use client";

import { ArrowLeft, Loader2, Pencil, RefreshCw, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { rpc, usePoll } from "../../lib/client";
import {
  TITLE_MAX, TITLE_MIN, canRename, cleanTitle, decodeDetail, effectiveCaps, handledMessage, holdOf, links, resolveStatuses,
  retryable, statusLabel, titleProblem, who,
  type Activity, type Caps, type Gone, type QueueWorker, type TaskDetail, type TaskSummary,
} from "../../lib/tasks";
import {
  adoptTask, editDraft, fieldNames, newDraft, renameAvailable, renameTask, sendReply, updateTask, type AdoptOutcome, type Draft,
  type Patch, type RenameOutcome,
} from "./actions";
import { assigneeOptions, NONE, urgencyOptions } from "./create";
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

export function describe(a:Activity) {
  const ref = a.task === undefined ? "" : " #" + a.task;
  switch (a.kind) {
    case "created": return "created the task";
    case "status": return "changed status" + (a.from ? " from " + statusLabel(a.from) : "") + (a.to ? " to " + statusLabel(a.to) : "");
    case "assigned": return a.to ? "assigned it to " + a.to : "unassigned it";
    case "urgency": return "set urgency" + (a.to ? " to " + a.to : "");
    case "tags": return "changed tags";
    case "note": return "added an update";
    case "message": return "sent a message";
    case "steer": return "steered the work";
    case "result": return "posted the result";
    case "delegated": return "delegated" + ref + (a.to ? " to " + a.to : "");
    case "linked": return linkedText(a);
    case "retitled": return a.to ? "renamed it" + (a.from ? " from \u201c" + a.from + "\u201d" : "") + " to \u201c" + a.to + "\u201d" : "renamed it";
    case "needs_owner": return a.to === "false" ? "cleared the owner flag" : "flagged it for the owner";
    default: return a.kind.replaceAll("_", " ");
  }
}

// Correspondence reads "sender → recipients · time"; other entries keep "actor did something".
// Worker display names are used where the host listed the worker.
export function ActivityEntry({ a, workers = [] }:{ a:Activity; workers?:QueueWorker[] }) {
  const name = (id:string) => workers.find(w => w.id === id)?.name ?? id;
  const to = a.recipient ? [a.recipient.name || name(a.recipient.id)] : a.addressees?.map(name);
  return <li className="flex flex-col gap-0.5 border-l-2 border-border pl-3">
    {to ? <span><strong>{who(a.actor)}</strong> → <strong>{to.join(", ")}</strong>{a.at && " · "}
      {a.at && <time dateTime={a.at} className="text-xs text-muted-foreground">{when(a.at)}</time>}</span>
      : <span><strong>{who(a.actor)}</strong> {describe(a)}{a.at && " · "}
        {a.at && <time dateTime={a.at} className="text-xs text-muted-foreground">{when(a.at)}</time>}</span>}
    {a.text && <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{a.text}</p>}
  </li>;
}

// Back keeps the board as it was. On narrow screens it is the way out of the full-screen
// detail; on wide screens it appears only after following a link to another task.
export function DetailHeader({ title, depth, back, close, rename }:{
  title:ReactNode; depth:number; back:() => void; close:() => void; rename?:ReactNode;
}) {
  return <header className="flex flex-col gap-2 border-b border-border px-5 pt-4 pb-3">
    <div className="flex items-center gap-2">
      {depth > 1
        ? <Button variant="ghost" size="sm" onClick={back}><ArrowLeft/> Back</Button>
        : <Button variant="ghost" size="sm" className="min-[769px]:hidden" onClick={close}><ArrowLeft/> Back to board</Button>}
      <Button variant="ghost" size="icon-sm" className="ml-auto max-[768px]:hidden" aria-label="Close task" title="Close task" onClick={close}><X/></Button>
    </div>
    <SheetTitle className="text-xl leading-snug font-semibold break-words [overflow-wrap:anywhere]">{title}</SheetTitle>
    {rename}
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
    <Button ref={renameButton} variant="ghost" size="xs" data-rename-open onClick={open}><Pencil/> Rename</Button>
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
  id:string; value:string | undefined; options:{ value:string; label:string }[]; disabled:boolean;
  change:(value:string) => void; placeholder?:string;
}) {
  return <Select value={value} disabled={disabled} onValueChange={change}>
    <SelectTrigger id={id} className="w-full"><SelectValue placeholder={placeholder}/></SelectTrigger>
    <SelectContent>{options.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
  </Select>;
}

// Every control here exists only when the host's caps for this task allow it.
export function TaskControls({ task:t, caps, workers, pending, update, followUp }:{
  task:TaskSummary; caps:Caps; workers:QueueWorker[]; pending:boolean;
  update:(patch:Patch) => void; followUp?:() => void;
}) {
  const statusOptions = resolveStatuses.map(s => ({ value:s as string, label:statusLabel(s) }));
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
      {canRetry && <Button variant="outline" size="sm" disabled={pending} onClick={() => update({ status:"queued" })}>Retry task</Button>}
      {caps.canResolve && <Button variant="outline" size="sm" disabled={pending} onClick={() => update({ needsOwner:!t.needsOwner })}>
        {t.needsOwner ? "Clear owner flag" : "Flag for owner"}</Button>}
      {caps.canShare && <Button variant="outline" size="sm" disabled={pending}
        onClick={() => update({ visibility:t.visibility === "team" ? "private" : "team" })}>
        {t.visibility === "team" ? "Make private" : "Share with team"}</Button>}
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
  if (!items.length) return null;
  return <div className="flex flex-col gap-1">
    <h4 className="text-xs font-medium text-muted-foreground">{label}</h4>
    <ul className="flex flex-col gap-1">{items.map(t => <li key={t.id}>
      <button type="button" onClick={() => open(t.id)}
        className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="text-xs text-muted-foreground tabular-nums">#{t.id}</span>
        <span className="line-clamp-1 min-w-0 flex-1 break-words [overflow-wrap:anywhere]" title={t.title}>{t.title || "Task #" + t.id}</span>
        <span className="text-xs text-muted-foreground">
          {[t.status && statusLabel(t.status), t.status && (t.assignee ?? "Unassigned")].filter(Boolean).join(" · ") || "Not loaded"}
        </span>
      </button>
    </li>)}</ul>
  </div>;
}

function Section({ id, title, children }:{ id:string; title:string; children:ReactNode }) {
  return <section aria-labelledby={id} className="flex flex-col gap-2">
    <h3 id={id} className="text-sm font-semibold">{title}</h3>{children}
  </section>;
}

// Adopting held work (#801). revision: the task revision the owner acted on.
export type Adoption = { kind:"pending"; revision:number } | { kind:"done" | "error"; revision:number; text:string };
export function adoptedText(o:Extract<AdoptOutcome, { kind:"adopted" | "handled" }>) {
  const now = o.task ? " Now: " + statusLabel(o.task.status) + " · " + (o.task.assignee ?? "Unassigned") + "." : "";
  return (o.kind === "adopted" ? "Adopted. It runs once for you." : handledMessage + ".") + now;
}

// Why the task is held, in the host's words, and the owner's one action. Members see the
// reason only. The outcome line takes focus once the decision lands.
export function HoldPanel({ hold, revision, owner, adoption, busy, adopt, statusRef }:{
  hold:Activity | null; revision:number; owner:boolean; adoption:Adoption | null; busy:boolean; adopt:() => void;
  statusRef?:Ref<HTMLParagraphElement>;
}) {
  // Until a newer revision arrives, the decided version isn't offered again.
  const show = hold && !(adoption?.kind === "done" && adoption.revision === revision);
  const pending = adoption?.kind === "pending";
  return <>
    {adoption?.kind === "done" && <p ref={statusRef} tabIndex={-1} role="status"
      className="rounded-lg bg-muted px-3 py-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">{adoption.text}</p>}
    {show && <Section id="task-hold" title={owner ? "Needs you" : "Held for the owner"}>
      {hold.text && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{hold.text}</p>}
      {owner && <div className="flex flex-col items-start gap-1.5" aria-busy={pending || undefined}>
        <Button size="sm" disabled={pending || busy} aria-describedby="task-adopt-note" onClick={adopt}>{pending ? "Adopting…" : "Adopt"}</Button>
        <p id="task-adopt-note" className="text-xs text-muted-foreground">Runs this once, billed to you.</p>
      </div>}
      {owner && adoption?.kind === "error" && <Alert><AlertDescription className="flex flex-wrap items-center gap-2">
        Couldn&apos;t adopt this task. {adoption.text}
        <Button variant="outline" size="xs" disabled={busy} onClick={adopt}><RefreshCw/> Retry</Button></AlertDescription></Alert>}
    </Section>}
  </>;
}

// The detail's content, in order: outcome, original request, linked work, controls, discussion.
export function DetailBody({ detail, known, workers, caps, pending, notice, conflict, draft, open, update, reapply, dismiss,
  setDraft, reply, followUp, owner = false, adoption = null, adopt = () => {}, statusRef }:{
  detail:TaskDetail; known:TaskSummary[]; workers:QueueWorker[]; caps:Caps; pending:boolean; notice:Notice | null;
  conflict:Patch | null; draft:Draft; open:(id:number) => void; update:(patch:Patch) => void; reapply:() => void;
  dismiss:() => void; setDraft:(d:Draft) => void; reply:() => void; followUp?:() => void;
  owner?:boolean; adoption?:Adoption | null; adopt?:() => void; statusRef?:Ref<HTMLParagraphElement>;
}) {
  const t = detail.task;
  const related = links(t, known);
  return <div className="flex flex-col gap-6 px-5 py-4">
    {conflict && <Alert><AlertDescription>Someone else changed this task, so your change to {Object.keys(conflict).map(k => fieldNames[k] ?? k).join(", ")} wasn&apos;t applied.
      The latest version is shown.{" "}<Button variant="outline" size="xs" disabled={pending} onClick={reapply}>Apply again</Button></AlertDescription></Alert>}
    {notice && <Alert role={notice.error ? "alert" : "status"}><AlertDescription className="flex flex-wrap items-center gap-2">{notice.text}
      <Button variant="ghost" size="xs" onClick={dismiss}>Dismiss</Button></AlertDescription></Alert>}
    <HoldPanel hold={holdOf(detail)} revision={t.revision} owner={owner} adoption={adoption} busy={pending} adopt={adopt} statusRef={statusRef}/>

    <Section id="task-outcome" title="Outcome">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="outline">{statusLabel(t.status)}</Badge>
        <span>{t.assignee ?? "Unassigned"}</span>
        {t.urgency !== "normal" && <Badge variant={t.urgency === "urgent" ? "default" : "secondary"}>{t.urgency[0]!.toUpperCase() + t.urgency.slice(1)}</Badge>}
        {t.needsOwner && <Badge>Needs you</Badge>}
        {t.visibility && <span className="text-xs text-muted-foreground">{t.visibility === "team" ? "Shared with team" : t.visibility === "private" ? "Private" : t.visibility}</span>}
        <span className="text-xs text-muted-foreground tabular-nums">#{t.id}</span>
      </div>
      {detail.result && <div className="flex flex-col gap-1">
        <h4 className="text-xs font-medium text-muted-foreground">Result</h4>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.result.text}</p>
        <p className="text-xs text-muted-foreground">{who(detail.result.author)}{detail.result.at && " · " + when(detail.result.at)}</p>
      </div>}
    </Section>

    <Section id="task-request" title="Original request">
      {detail.request ? <figure className="flex flex-col gap-1.5">
        <blockquote data-request className="max-h-96 overflow-auto rounded-lg bg-muted p-3 whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.request.text}</blockquote>
        <figcaption className="text-xs text-muted-foreground">{who(detail.request.author)}{detail.request.at && " · " + when(detail.request.at)}</figcaption>
      </figure> : <p className="text-muted-foreground">The host didn&apos;t include the original request.</p>}
    </Section>

    {(related.parent || related.children.length > 0 || related.related.length > 0) && <Section id="task-links" title="Linked work">
      <LinkList label="Steps" items={related.children} open={open}/>
      <LinkList label="Part of" items={related.parent ? [related.parent] : []} open={open}/>
      <LinkList label="Related" items={related.related} open={open}/>
    </Section>}

    <TaskControls task={t} caps={caps} workers={workers} pending={pending} update={update} followUp={followUp}/>

    <Separator/>
    <Section id="task-discussion" title="Discussion">
      {detail.activity.length ? <ol className="flex flex-col gap-3">{detail.activity.map(a => <ActivityEntry key={a.id} a={a} workers={workers}/>)}</ol>
        : <p className="text-muted-foreground">No activity yet.</p>}
      {caps.canComment && <form className="flex flex-col gap-2" onSubmit={e => { e.preventDefault(); reply(); }}>
        <Label htmlFor="task-reply">Reply</Label>
        <Textarea id="task-reply" value={draft.text} maxLength={20000} rows={3} className="max-h-60"
          onChange={e => setDraft(editDraft(draft, e.target.value))}/>
        <p className="text-xs text-muted-foreground">Visible to everyone who can see this task.</p>
        <Button type="submit" size="sm" className="self-end" disabled={pending || !draft.text.trim()}>{pending ? "Sending…" : "Send reply"}</Button>
      </form>}
    </Section>
  </div>;
}

// owner: the host said this viewer is the Factory owner (board viewer.role) and it isn't a member sign-in.
// member, principal, role: who a member is, for Rename only (canRename).
export default function Detail({ project, factory, id, known, workers, board, depth, origin, open, back, close, gone, followUp, refreshBoard,
  owner = false, member = false, principal, role }:{
  project:string; factory:string; id:number; known:TaskSummary[]; workers:QueueWorker[]; board:{ canEdit:boolean };
  depth:number; origin:number; open:(id:number) => void; back:() => void; close:() => void; gone:(message:string) => void;
  followUp?:(parent:number) => void; refreshBoard:() => void; owner?:boolean; member?:boolean; principal?:string; role?:string;
}) {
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
  const statusRef = useRef<HTMLParagraphElement>(null);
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
      setAdoption(r.kind === "failed" ? { kind:"error", revision, text:r.message } : { kind:"done", revision, text:adoptedText(r) });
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
    <SheetContent side="right" showCloseButton={false} aria-describedby={undefined}
      // Escape inside the rename field cancels the edit; it never closes the task.
      onEscapeKeyDown={e => { if ((e.target as Element | null)?.closest?.("[data-rename]")) e.preventDefault(); }}
      // Focus returns to the card (or History row) that opened the detail.
      onCloseAutoFocus={e => { e.preventDefault(); document.querySelector<HTMLElement>(`[data-task-card="${origin}"]`)?.focus(); }}
      className="taskBoard gap-0 p-0 text-sm data-[side=right]:w-full data-[side=right]:sm:max-w-none min-[769px]:data-[side=right]:w-[40rem] min-[769px]:data-[side=right]:max-w-[calc(100vw-3rem)]">
      <DetailHeader depth={depth} back={back} close={close} title={t ? t.title : "Task #" + id}
        rename={renamable && t ? <RenameTitle key={t.id} task={t} save={rename}/> : undefined}/>
      <ScrollArea className="min-h-0 flex-1">
        {!data && error && <Alert className="m-5"><AlertDescription>{error} <Button variant="outline" size="xs" onClick={refresh}><RefreshCw/> Retry</Button></AlertDescription></Alert>}
        {!data && !error && <p role="status" className="flex items-center gap-2 px-5 py-4 text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden/> Loading task…</p>}
        {!!data && !missing && !t && <Alert className="m-5"><AlertDescription>The host returned an unreadable task. <Button variant="outline" size="xs" onClick={refresh}>Retry</Button></AlertDescription></Alert>}
        {t && detail && <>
          {error && <Alert className="mx-5 mt-4"><AlertDescription>Showing the last loaded version. {error} <Button variant="outline" size="xs" onClick={refresh}><RefreshCw/> Retry</Button></AlertDescription></Alert>}
          <DetailBody detail={detail} known={known} workers={workers} caps={effectiveCaps(t, board)} pending={pending} notice={notice}
            conflict={conflict} draft={draft} open={open} update={patch => void update(patch)} reapply={() => { if (conflict) void update(conflict); }}
            dismiss={dismiss} setDraft={setDraft} reply={() => { void sendReply(change, id, draft).then(next => setDraft(cur => (cur.key === draft.key ? next : cur))); }}
            followUp={followUp && (() => followUp(t.id))} owner={owner} adoption={adoption} adopt={() => void adopt()} statusRef={statusRef}/>
        </>}
      </ScrollArea>
    </SheetContent>
  </Sheet>;
}
