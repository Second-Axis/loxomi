"use client";

import { LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Separator } from "@/components/ui/separator";
import { rpc, usePoll } from "../lib/client";
import {
  absolute, outcomeText, relative, scheduleWords, stateText, type Monitor, type MonitorList,
} from "../lib/monitors";
import { Button, Confirm } from "./ui";

type Change = { op:"monitor-pause"; id:string; paused:boolean; revision:number } | { op:"monitor-remove"; id:string };
type Reply = { monitor?:unknown; removed?:string; stale?:true; gone?:true; message?:string };

// One monitor: what it checks, when, and how the last wake went. Controls only from caps.
export function MonitorRow({ m, now, pending, busy, error, change }:{
  m:Monitor; now:number; pending:boolean; busy:boolean; error?:string; change:(c:Change) => void;
}) {
  const toggle = m.state === "paused" ? m.caps.canResume : m.caps.canPause;
  return <li className="m-0 flex list-none flex-col gap-1 p-0">
    <p className="m-0 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{m.reason}</p>
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">{scheduleWords(m)}</span>
      <span className="text-muted-foreground" aria-hidden>·</span>
      <span className="font-medium">{stateText(m)}</span>
      <span className="text-muted-foreground" aria-hidden>·</span>
      <span className="text-muted-foreground">Next wake{" "}
        {m.nextWakeAt === null ? "—" : <time dateTime={new Date(m.nextWakeAt).toISOString()} title={absolute(m.nextWakeAt)}>{relative(m.nextWakeAt, now)}</time>}
      </span>
      <span className="text-muted-foreground" aria-hidden>·</span>
      <span className="text-muted-foreground [overflow-wrap:anywhere]" title={m.lastOutcome ? absolute(m.lastOutcome.at) : undefined}>
        {outcomeText(m.lastOutcome, now)}</span>
    </div>
    {(toggle || m.caps.canRemove) && <div className="flex flex-wrap items-center gap-2">
      {toggle && <Button kind="subtle" disabled={busy}
        onClick={() => change({ op:"monitor-pause", id:m.id, paused:m.state !== "paused", revision:m.revision })}>
        {pending ? "Saving…" : m.state === "paused" ? "Resume" : "Pause"}</Button>}
      {m.caps.canRemove && <Confirm title="Remove this monitor?" action="Remove monitor" disabled={busy}
        description={"The agent stops waking for: " + m.reason.slice(0, 200)}
        onConfirm={() => change({ op:"monitor-remove", id:m.id })}>Remove</Confirm>}
    </div>}
    {error && <p className="m-0 text-xs" role="alert">{error}</p>}
  </li>;
}

// The section's content for a loaded list, or the state that explains why there is none.
export function MonitorsView({ list, error, now, pending, errors, notice, change, retry }:{
  list?:MonitorList; error:string; now:number; pending:string | null; errors:Record<string, string>;
  notice:string; change:(c:Change) => void; retry:() => void;
}) {
  let body;
  if (!list && error) body = <div className="flex flex-wrap items-center gap-2" role="alert">
    <p className="m-0 text-sm text-muted-foreground">Couldn&apos;t load monitors. {error}</p>
    <Button kind="subtle" onClick={retry}><RefreshCw/> Retry</Button></div>;
  else if (!list) body = <p className="m-0 flex items-center gap-2 text-sm text-muted-foreground" role="status">
    <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none"/> Loading monitors…</p>;
  else if (list.status !== "ok") body = <p className="m-0 text-sm text-muted-foreground" role="status">{list.message}</p>;
  else if (!list.monitors.length) body = <p className="m-0 text-sm text-muted-foreground">No monitors. Agents can schedule their own recurring checks.</p>;
  else body = <ul className="m-0 flex list-none flex-col gap-4 p-0">
    {list.monitors.map(m => <MonitorRow key={m.id} m={m} now={now} pending={pending === m.id} busy={pending !== null}
      error={errors[m.id]} change={change}/>)}
  </ul>;
  return <section aria-labelledby="monitors-heading">
    <Separator className="my-4"/>
    <div className="flex flex-col gap-3">
      <h3 id="monitors-heading" className="m-0 text-sm font-semibold">Monitors</h3>
      {notice && <p className="m-0 text-xs" role="status">{notice}</p>}
      {list && error && <p className="m-0 text-xs text-muted-foreground" role="alert">Showing the last loaded monitors. {error}</p>}
      {body}
    </div>
  </section>;
}

// Quiet, owner-only section for the Configure dialog. Members never get it: the page that
// mounts it is the owner's, and the bridge refuses these ops for member sign-ins.
export default function Monitors({ project, agent, member = false }:{ project:string; agent:string; member?:boolean }) {
  return member ? null : <OwnerMonitors key={project + "/" + agent} project={project} agent={agent}/>;
}

function OwnerMonitors({ project, agent }:{ project:string; agent:string }) {
  const { data, error, refresh } = usePoll<MonitorList>({ op:"monitors", project, agent }, 15000);
  const [pending, setPending] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const busy = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // One change at a time; the row stays and says what happened when it fails.
  const change = async (c:Change) => {
    if (busy.current) return;
    busy.current = true;
    setPending(c.id); setNotice(""); setErrors(e => ({ ...e, [c.id]:"" }));
    try {
      const r = await rpc<Reply>({ ...c, project, agent });
      if (!mounted.current) return;
      if (r.stale) setErrors(e => ({ ...e, [c.id]:r.message ?? "Changed elsewhere." }));
      else if (r.gone) setNotice(r.message ?? "");
    } catch (e) {
      if (mounted.current) setErrors(x => ({ ...x, [c.id]:(e as Error).message }));
    } finally {
      busy.current = false;
      if (mounted.current) { setPending(null); refresh(); }
    }
  };
  return <MonitorsView list={data} error={error} now={Date.now()} pending={pending} errors={errors} notice={notice}
    change={c => void change(c)} retry={refresh}/>;
}
