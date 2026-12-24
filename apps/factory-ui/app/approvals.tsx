"use client";

import { Icon } from "@/components/icons";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useEffect, useRef, useState } from "react";
import { rpc, usePoll } from "../lib/client";
import { useAgentName } from "./chat-links";
import { actionText, settledCode, settledText, type ApprovalList, type PendingApproval } from "../lib/approvals";

export type Resolution = "approved" | "denied";
// Per-row state: deciding, or the outcome of the last decision on that row.
export type RowState = { kind:"pending"; resolution:Resolution } | { kind:"done"; resolution:Resolution }
  | { kind:"settled"; code:string } | { kind:"error"; text:string };
// Rows kept on screen regardless of polling: while deciding, and until the first refresh
// after a settled decision (`until` = data version when it settled).
export type Kept = Record<string, { row:PendingApproval; until?:number }>;

// Server rows in their previous on-screen order, plus kept rows the server no longer lists.
// New server rows go at the end, so a refresh never reshuffles what someone is reading.
export function mergeRows(previous:PendingApproval[], server:PendingApproval[], kept:Kept, version:number) {
  const live = new Map(server.map(a => [a.id, a]));
  const keep = (id:string) => { const k = kept[id]; return !!k && (k.until === undefined || version <= k.until); };
  const out:PendingApproval[] = [];
  for (const a of previous) {
    if (live.has(a.id)) out.push(live.get(a.id)!);
    else if (keep(a.id)) out.push(kept[a.id]!.row);
  }
  for (const a of server) if (!out.some(o => o.id === a.id)) out.push(a);
  return out;
}

const verb = (r:Resolution) => (r === "approved" ? "Approved" : "Denied");

// Host-redacted summary only, collapsed by default: closed content isn't rendered at all.
export function ApprovalDetails({ details, defaultOpen = false }:{ details:string; defaultOpen?:boolean }) {
  return <Collapsible defaultOpen={defaultOpen}>
    <CollapsibleTrigger asChild>
      <Button variant="ghost" size="xs" className="group/details -ml-2 text-muted-foreground">
        <Icon name="open" className="transition-transform group-data-[state=open]/details:rotate-90"/>Technical details
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <pre className="mt-1 rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{details}</pre>
    </CollapsibleContent>
  </Collapsible>;
}

// A native CLI action's host-redacted preview: the full command and its directory, or the file and
// the change. Shown open, because it is what the owner approves.
export function ApprovalPreview({ preview, label }:{ preview:string; label:string }) {
  return <pre aria-label={label} tabIndex={0}
    className="max-h-60 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{preview}</pre>;
}

export function ApprovalRow({ a, state, approveRef, decide }:{
  a:PendingApproval; state?:RowState; approveRef?:(el:HTMLButtonElement | null) => void; decide:(a:PendingApproval, r:Resolution) => void;
}) {
  const action = actionText(a), worker = useAgentName()(a.worker);
  const busy = state?.kind === "pending";
  const settled = state?.kind === "done" || state?.kind === "settled";
  return <li className="grid gap-1.5 border-t border-border py-3 first:border-t-0 first:pt-0 last:pb-0" aria-busy={busy || undefined}>
    <div className="flex flex-wrap items-baseline gap-2">
      <span className="font-medium text-foreground"><Icon name="approval" plain className="mr-1.5 inline-block size-4 align-[-3px]"/>{worker}</span>
      {a.task !== undefined && <span className="text-xs text-muted-foreground">#{a.task}</span>}
    </div>
    {a.reason && <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{a.reason}</p>}
    <p className="text-xs text-muted-foreground">Action: {action}</p>
    {a.preview ? <ApprovalPreview preview={a.preview} label={"What " + worker + " will run"}/>
      : a.details && <ApprovalDetails details={a.details}/>}
    {!settled && <div className="flex gap-2 pt-1">
      <Button size="sm" ref={approveRef} disabled={busy} aria-label={"Approve " + action + " for " + worker}
        onClick={() => decide(a, "approved")}>{busy && state.resolution === "approved" ? "Approving…" : "Approve"}</Button>
      <Button size="sm" variant="outline" disabled={busy} aria-label={"Deny " + action + " for " + worker}
        onClick={() => decide(a, "denied")}>{busy && state.resolution === "denied" ? "Denying…" : "Deny"}</Button>
    </div>}
    {state?.kind === "done" && <p className="text-xs text-muted-foreground" role="status"><Icon name={state.resolution === "approved" ? "succeeded" : "refused"} className="mr-1 inline-block size-3.5 align-[-2px]"/>{verb(state.resolution)} once.</p>}
    {state?.kind === "settled" && <p className="text-xs text-muted-foreground" role="status"><Icon name="info" className="mr-1 inline-block size-3.5 align-[-2px]"/>{settledText[state.code] ?? settledText.not_pending}.</p>}
    {state?.kind === "error" && <Alert variant="destructive"><AlertDescription>{state.text}</AlertDescription></Alert>}
  </li>;
}

// The Orchestrator's approvals: on screen only while there is something to
// decide, or a decision someone just made is still being confirmed. Nothing at all otherwise, no
// heading, card, wrapper or reserved space: while loading, with an empty list, or with an older host's
// unsupported answer. A failed load with nothing to show is the one exception, a compact Alert with
// Retry, because it may be hiding real approvals.
export function ApprovalsView({ list, rows, error, states, message, decide, retry, headingRef, approveRef }:{
  list?:ApprovalList; rows:PendingApproval[]; error:string; states:Record<string, RowState>; message:string;
  decide:(a:PendingApproval, r:Resolution) => void; retry:() => void;
  headingRef?:React.Ref<HTMLHeadingElement>; approveRef?:(id:string) => (el:HTMLButtonElement | null) => void;
}) {
  const waiting = rows.filter(a => !["done", "settled"].includes(states[a.id]?.kind ?? "")).length;
  const retryButton = <Button variant="outline" size="xs" onClick={retry}><Icon name="retry"/> Retry</Button>;
  const shown = rows.length > 0;
  if (!shown && !message) return error ? <Alert variant="destructive" className="approvals mx-4 mt-3 w-auto shrink-0">
    <Icon name="connectionProblem"/><AlertDescription>{list ? "Couldn't refresh approvals." : "Couldn't load approvals."} {error}</AlertDescription>
    <AlertAction>{retryButton}</AlertAction>
  </Alert> : null;
  // One tree for both cases, so the live region stays the same element when the last row leaves and
  // only the confirmation is left.
  return <section aria-labelledby={shown ? "approvals-heading" : undefined} className="approvals mx-4 mt-3 shrink-0">
    <Card size="sm">
      {shown && <CardHeader>
        <div className="flex items-center gap-2">
          <Icon name="approvalsWaiting" className="size-4"/>
          <h2 id="approvals-heading" ref={headingRef} tabIndex={-1} className="text-sm font-medium outline-none">Waiting on you</h2>
          {list?.status === "ok" && <Badge variant="secondary" aria-label={waiting + " pending"}>{waiting}</Badge>}
        </div>
      </CardHeader>}
      <CardContent className="grid gap-2">
        <div role="status" aria-live="polite">{message && <p className="text-xs">{message}</p>}</div>
        {shown && list && error && <Alert variant="destructive">
          <Icon name="connectionProblem"/><AlertDescription>Showing the last loaded list. {error}</AlertDescription><AlertAction>{retryButton}</AlertAction>
        </Alert>}
        {shown && <ul aria-labelledby="approvals-heading" className="max-h-[min(40vh,28rem)] overflow-y-auto">
          {rows.map(a => <ApprovalRow key={a.id} a={a} state={states[a.id]} approveRef={approveRef?.(a.id)} decide={decide}/>)}
        </ul>}
      </CardContent>
    </Card>
  </section>;
}

// How long a decision's confirmation stays once its row has gone.
export const CONFIRM_MS = 5000;

// Owner-only. Members never get it: the owner page mounts it, and the bridge refuses the ops.
export default function Approvals({ project, member = false }:{ project:string; member?:boolean }) {
  return member ? null : <OwnerApprovals key={project} project={project}/>;
}

function OwnerApprovals({ project }:{ project:string }) {
  const { data, error, refresh } = usePoll<ApprovalList>({ op:"approvals", project }, 5000);
  const [version, setVersion] = useState(0);
  const [kept, setKept] = useState<Kept>({});
  const versionNow = useRef(0);
  const previous = useRef<PendingApproval[]>([]);
  const [states, setStates] = useState<Record<string, RowState>>({});
  const [message, setMessage] = useState("");
  const inflight = useRef(new Set<string>()), named = useAgentName();
  const mounted = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const focusAfter = useRef<{ id:string; index:number } | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // The confirmation is read out when it's set; it then clears, so the panel doesn't outlive its rows.
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [message]);
  // Each new host answer is one version; kept rows outlive it only while deciding.
  useEffect(() => { if (data) setVersion(v => (versionNow.current = v + 1)); }, [data]);
  // Merged at render, so a new answer never flashes an empty list.
  const rows = data?.status === "ok" ? mergeRows(previous.current, data.approvals, kept, version) : [];
  useEffect(() => { previous.current = rows; });
  // When the row someone just decided leaves the list, focus the next row's Approve, else the heading.
  useEffect(() => {
    const f = focusAfter.current;
    if (!f || rows.some(a => a.id === f.id)) return;
    focusAfter.current = null;
    const next = rows[Math.min(f.index, rows.length - 1)];
    (next && buttons.current.get(next.id)) ? buttons.current.get(next.id)!.focus() : heading.current?.focus();
  }, [rows]);

  const decide = async (a:PendingApproval, resolution:Resolution) => {
    if (inflight.current.has(a.id)) return; // no double send
    inflight.current.add(a.id);
    focusAfter.current = { id:a.id, index:Math.max(0, rows.findIndex(r => r.id === a.id)) };
    setKept(k => ({ ...k, [a.id]:{ row:a } }));
    setStates(s => ({ ...s, [a.id]:{ kind:"pending", resolution } }));
    const label = actionText(a) + " for " + named(a.worker);
    try {
      await rpc({ op:"approval-decide", project, id:a.id, resolution });
      if (!mounted.current) return;
      setStates(s => ({ ...s, [a.id]:{ kind:"done", resolution } }));
      setMessage(verb(resolution) + " " + label + " once.");
      setKept(k => ({ ...k, [a.id]:{ row:a, until:versionNow.current } }));
    } catch (e) {
      if (!mounted.current) return;
      // Settled (already decided, no longer waiting) by the code, never by message text.
      const code = settledCode((e as { code?:string }).code);
      if (code) {
        setStates(s => ({ ...s, [a.id]:{ kind:"settled", code } }));
        setMessage(settledText[code] + ": " + label + ".");
        setKept(k => ({ ...k, [a.id]:{ row:a, until:versionNow.current } }));
      } else {
        // 403, 404, mismatch and other failures are errors, not settled: the row stays with the reason.
        focusAfter.current = null;
        setStates(s => ({ ...s, [a.id]:{ kind:"error", text:(e as Error).message } }));
        setKept(k => { const { [a.id]:_, ...rest } = k; return rest; });
      }
    } finally {
      inflight.current.delete(a.id);
      if (mounted.current) refresh();
    }
  };
  return <ApprovalsView list={data} rows={rows} error={error} states={states} message={message}
    decide={(a, r) => void decide(a, r)} retry={refresh} headingRef={heading}
    approveRef={id => el => { if (el) buttons.current.set(id, el); else buttons.current.delete(id); }}/>;
}
