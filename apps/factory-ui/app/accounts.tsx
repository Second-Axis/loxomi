"use client";

import { Icon } from "@/components/icons";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import type { SectionProps } from "./resources-view";
import * as transport from "../lib/client";
import { rpc, usePoll } from "../lib/client";
import { useAgentName } from "./chat-links";
import { UsageSigninDialog } from "./usage-signin-dialog";
import {
  accountSource, accountUsage, ago, checkedText, checkingLoop, deleteText, displayName, duration, envBadge, keepReason, lastCheckText, notUsed, pageOnLoopback, personal, poolText,
  providerLabel, reasonLabel, remaining, resetLabel, runObserved, sourceLabel, timeMarker, unmeasured, unmeasuredWords, usageStatement, usageText,
  usageView, windowKey, windowLabels, windowSentence, type Account, type AccountUse, type CanAdd, type Login, type Subscription, type Team, type Unmeasured,
  type Window,
} from "../lib/settings";

const POLL_MS = 3000;
const ended: Record<Exclude<Login["status"], "pending">, string> = {
  completed: "Connected.",
  expired: "The code expired before sign-in finished. Start again for a new code.",
  cancelled: "Sign-in cancelled. Nothing was connected.",
  failed: "Sign-in didn't complete. Start again.",
  duplicate: "That ChatGPT account is already connected.",
};

// Copies exactly `value`. Used only for commands and sign-in codes, never for prose.
// Copies a command or a code. The value is never logged or shown anywhere else. The button's live region says
// "Copied", or "Couldn't copy" when the clipboard is unavailable or refuses; the text stays visible to select.
export function CopyButton({ value, children = "Copy", size = "xs" }: { value: string; children?: string; size?: "xs" | "lg" }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = () => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (typeof clipboard?.writeText !== "function") { setState("failed"); return; }
    clipboard.writeText(value).then(() => setState("copied"), () => setState("failed"));
  };
  return <Button type="button" variant="outline" size={size} onClick={copy}>
    <Icon name={state === "copied" ? "confirm" : state === "failed" ? "problem" : "copy"}/>
    <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : children}</span>
  </Button>;
}

// The code lives only in this component while pending. It is never in team data,
// polling for team settings never carries it, and it's dropped on any final state.
export function DeviceLogin({ project, factory, close, done }: {
  project: string; factory: string; close: () => void; done: (label: string) => void;
}) {
  const [login, setLogin] = useState<Login | null>(null);
  const [label, setLabel] = useState("");
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const active = useRef<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Whatever opened the dialog gets focus back when it closes or unmounts.
  const [opener] = useState(() => typeof document === "undefined" ? null : document.activeElement);
  const field = useId();
  const call = (params: Record<string, unknown>) => rpc<Login>({ ...params, project, factory });

  useEffect(() => {
    if (login?.status !== "pending") return;
    const id = login.id;
    const timer = setInterval(async () => {
      setNow(Date.now());
      try {
        const next = await call({ op: "login-status", id });
        if (active.current !== id) return;
        if (next.status !== "pending") active.current = null;
        setLogin(next);
        if (next.status === "completed") done(label);
      } catch (e) { if (active.current === id) setError((e as Error).message); }
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [login?.id, login?.status]);
  // Leaving with a code on screen cancels it on the host so it can't be finished later.
  useEffect(() => () => { const id = active.current; active.current = null; if (id) void call({ op: "login-cancel", id }).catch(() => {}); }, []);

  async function start() {
    setError(""); setStarting(true);
    try {
      const next = await call({ op: "login-start", label });
      active.current = next.status === "pending" ? next.id : null;
      setLogin(next);
    } catch (e) { setError((e as Error).message); }
    finally { setStarting(false); }
  }
  async function cancel() {
    const id = active.current;
    active.current = null;
    if (!id) return close();
    try { setLogin(await call({ op: "login-cancel", id })); } catch (e) { setError((e as Error).message); }
  }
  const pending = login?.status === "pending";
  const left = login?.expiresAt ? login.expiresAt - now : null;
  return <Dialog open onOpenChange={open => { if (!open) { void cancel(); close(); } }}>
    <DialogContent className="sm:max-w-md" onCloseAutoFocus={event => {
      event.preventDefault();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    }}>
      <DialogHeader>
        <DialogTitle>Connect Codex</DialogTitle>
        <DialogDescription>Sign in with ChatGPT on OpenAI's own page. Loxomi never sees your password.</DialogDescription>
      </DialogHeader>
      <p className="text-sm text-muted-foreground">This subscription runs only <strong>your</strong> jobs in this Factory. Teammates' work runs on it only if you share
        it. They can see its plan and usage. The signed-in account is kept on this Factory's host machine, not in your browser.</p>
      {!pending && <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void start(); }}>
        <div className="grid gap-1.5">
          <Label htmlFor={field}>Label</Label>
          <Input id={field} required maxLength={40} value={label} aria-describedby={field + "-hint"}
            onChange={e => setLabel(e.target.value.trim().toLowerCase())} pattern="[a-z0-9][a-z0-9._\-]{0,39}"/>
          <p id={field + "-hint"} className="text-xs text-muted-foreground">For example alex-plus. Shown to teammates.</p>
        </div>
        {login && login.status !== "completed" && login.status !== "pending" && <Alert role="alert"><AlertDescription>{ended[login.status]}</AlertDescription></Alert>}
        {login?.status === "completed" && <Alert role="status"><AlertDescription>{ended.completed}</AlertDescription></Alert>}
        {error && <Alert role="alert" variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={close}>{login?.status === "completed" ? "Done" : "Cancel"}</Button>
          {login?.status !== "completed" && <Button type="submit" disabled={starting || !label}>
            {starting ? "Requesting…" : login ? "Get a new code" : "Get sign-in code"}</Button>}
        </div>
      </form>}
      {pending && <div className="grid gap-3 text-sm" aria-live="polite">
        {login.verificationUrl && login.userCode ? <>
          <p>1. Open <a className="inline-flex items-center gap-1 underline underline-offset-3" href={login.verificationUrl} target="_blank"
            rel="noopener noreferrer">{new URL(login.verificationUrl).host} <Icon name="newWindow"/></a></p>
          <p>2. Enter this code:</p>
          <div className="flex items-center gap-2"><code>{login.userCode}</code><CopyButton value={login.userCode}>Copy code</CopyButton></div>
        </> : <Alert role="alert" variant="destructive"><AlertDescription>The host didn't return a valid OpenAI sign-in link. Cancel and try again.</AlertDescription></Alert>}
        <p role="status" className="flex items-center gap-2 text-muted-foreground"><Icon name="loading" className="animate-spin motion-reduce:animate-none"/>
          Waiting for you to finish on OpenAI…{left !== null && left > 0 ? " Code expires in " + duration(left) + "." : ""}</p>
        {error && <Alert role="alert" variant="destructive"><AlertDescription>{error} Still waiting. You can cancel and start again.</AlertDescription></Alert>}
        <div className="flex justify-end"><Button type="button" variant="outline" onClick={() => void cancel()}>Cancel sign-in</Button></div>
      </div>}
    </DialogContent>
  </Dialog>;
}

// A button that asks first. Cancel has initial focus; focus returns to the button on close.
function ConfirmButton({ title, description, action, onConfirm, disabled, children }: {
  title: string; description: string; action: string; onConfirm: () => void; disabled: boolean; children: ReactNode;
}) {
  return <AlertDialog>
    <AlertDialogTrigger asChild><Button variant="outline" size="sm" disabled={disabled}>{children}</Button></AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader><AlertDialogTitle>{title}</AlertDialogTitle><AlertDialogDescription>{description}</AlertDialogDescription></AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={disabled} onClick={onConfirm}>{action}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

// Older hosts' sign-ins, and each teammate's sign-ins in Teammates.
export function SubscriptionRow({ item, pending, mutate, owner }: {
  item: Subscription; pending: string | null; mutate: SectionProps["mutate"]; owner?: string;
}) {
  const toggle = useId();
  return <li className="resourceRow" aria-busy={pending === item.id}>
    <div className="resourceMain">
      <strong>{item.label}</strong>
      <small>{item.provider === "codex" ? "ChatGPT" : item.provider} · {item.plan ? item.plan + " plan" : "Plan unavailable"}{owner ? " · " + owner : ""}</small>
      {item.windows.length ? item.windows.map(w => <small key={w.name}>{usageText(w)}</small>) : <small>Usage unavailable</small>}
    </div>
    <div className="resourceState">
      <Badge variant={item.status === "active" && item.enabled ? "secondary" : "outline"}>
        {item.status === "revoked" ? "Revoked" : item.status === "unavailable" ? "Unavailable" : item.enabled ? "Active" : "Paused"}</Badge>
      {pending === item.id && <small role="status">Saving…</small>}
    </div>
    {item.canManage && <div className="resourceActions">
      <div className="flex items-center gap-2">
        <Switch id={toggle} checked={item.enabled} disabled={pending !== null} aria-label={"Use " + item.label + " for jobs"}
          onCheckedChange={enabled => { void mutate(item.id, { op: "subscription-toggle", id: item.id, enabled },
            (enabled ? "Resumed " : "Paused ") + item.label + "."); }}/>
        <Label htmlFor={toggle}>Use for my jobs</Label>
      </div>
      {/* No success notice: "Saving…" while pending and the refreshed row are the feedback (#1274). */}
      <Button variant="outline" size="sm" disabled={pending !== null}
        onClick={() => void mutate(item.id, { op: "subscription-refresh", id: item.id }, "")}>
        <Icon name="retry"/> Refresh usage</Button>
      <ConfirmButton disabled={pending !== null} title={"Disconnect " + item.label + "?"} action="Disconnect"
        description="The sign-in is deleted from the host and no jobs will use it. Connect it again later with a new code."
        onConfirm={() => void mutate(item.id, { op: "subscription-remove", id: item.id, confirm: item.id }, "Disconnected " + item.label + ".")}>
        <Icon name="remove"/> Disconnect</ConfirmButton>
    </div>}
  </li>;
}

// The op that deletes this account. A teammate's Claude sign-in is one of their subscriptions, and on the hosted page any
// person's own sign-in is removed that way: account-remove works on the Mac only. The owner's Claude sign-ins have their own op.
const removeOp = (a: Account) => personal(a) && (isHeldSignin(a) || hostedTransport) ? "subscription-remove"
  : isUsageSignin(a) || isHeldSignin(a) ? "usage-signin-remove" : "account-remove";
// One account in Teammates (each person's accounts). Usage is per window and never summed; pool is about its holder's jobs.
export function AccountRow({ item, view, pending, mutate, now = Date.now() }: {
  item: Account; view: Team; pending: string | null; mutate: SectionProps["mutate"]; now?: number;
}) {
  const keep = keepReason(item);
  return <li className="resourceRow" aria-busy={pending === item.id}>
    <div className="resourceMain">
      <strong>{item.label}</strong>
      <small>{displayName(item.holder, view.viewer)} · {accountSource(item)}</small>
      {accountUsage(item, now).map((line, i) => <small key={i}>{line}</small>)}
      {item.source !== "env" && <small>{checkedText(item.checkedAt, now)}</small>}
      <small>{poolText(item)}{item.shared ? " · " + SHARED : ""}</small>
    </div>
    <div className="resourceState">
      <Badge variant={item.state === "connected" ? "secondary" : "outline"}>{item.state === "connected" ? "Connected" : "Unavailable"}</Badge>
      {item.state !== "connected" && item.reason && <small>{reasonLabel(item.reason)}</small>}
      {pending === item.id && <small role="status">Saving…</small>}
    </div>
    {(item.canRefresh || item.canDisconnect || keep) && <div className="resourceActions">
      {/* No success notice: "Saving…" while pending and the refreshed row are the feedback (#1274). */}
      {item.canRefresh && <Button variant="outline" size="sm" disabled={pending !== null}
        onClick={() => void mutate(item.id, { op: "account-refresh", id: item.id }, "")}>
        <Icon name="retry"/> Refresh</Button>}
      {item.canDisconnect && <ConfirmButton disabled={pending !== null} title={"Disconnect " + item.label + "?"} action="Disconnect"
        description={item.source === "claude-signin" ? deleteText(item)
          : "The sign-in is deleted from the host and your jobs stop using it. Connect it again later with a new code."}
        onConfirm={() => void mutate(item.id, { op: removeOp(item), id: item.id, confirm: item.id }, "Disconnected " + item.label + ".")}>
        <Icon name="remove"/> Disconnect</ConfirmButton>}
      {keep && <small>{keep}</small>}
    </div>}
  </li>;
}

// ---- Accounts tab (#1124): one card per provider, remaining capacity first. ----

// One grid per provider group. Fixed outer columns, so every track lines up across accounts and groups.
// Under 40rem: window name and "N% left" share a line and the track runs full width below.
const GROUP_GRID = "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 @min-[40rem]:grid-cols-[9rem_minmax(0,1fr)_4.5rem] @min-[40rem]:gap-x-4";
// A group's heading takes focus when a deleted row held it.
const GROUP_HEADING = "flex items-center gap-2 rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50";
const SPAN_USAGE = "col-span-full @min-[40rem]:col-span-2 @min-[40rem]:col-start-2";

// Remaining capacity, like a storage bar: fill = 100 − usedPercent, the same value as the number.
// A reached limit is said in words, never shown as a bar: with no measurement there is no track and no
// percentage; with one, the bar shows the measurement and the reset line says the limit was reached (#1294).
// A window with no number (#1867 r8) says the host's word where the bar would be, and keeps its reset on the reset line
// like every other window, so resets stay in one column: Limited, Near limit or OK only from the host, else Usage not reported.
const LIMIT = <span className="inline-flex items-center gap-1 font-medium text-destructive"><Icon name="limited" className="size-3.5 shrink-0"/>Limited</span>;
const unmeasuredTone: Record<Unmeasured, string> = { limited: "", warning: "font-medium text-foreground", ok: "text-foreground", missing: "text-muted-foreground" };
export function WindowRow({ window: w, label, now }: { window: Window; label: string; now: number }) {
  const left = remaining(w), reset = resetLabel(w.resetsAt, now);
  const marker = left === null ? null : timeMarker(w, now);
  const limitLine = left !== null && w.limitReached === true;
  return <div className="col-span-full grid grid-cols-subgrid items-center gap-y-1" data-window="">
    <div className="col-start-1 row-start-1 min-w-0">
      <div className="truncate text-sm">{label}</div>
      {(reset || limitLine) && <div className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground" data-reset="">
        {limitLine && LIMIT}{limitLine && reset && <span aria-hidden="true">·</span>}{reset}</div>}
    </div>
    <div className="col-span-2 col-start-1 row-start-2 grid gap-1 @min-[40rem]:col-span-1 @min-[40rem]:col-start-2 @min-[40rem]:row-start-1">
      {left === null ? <span className={"text-xs " + unmeasuredTone[unmeasured(w)]} data-unmeasured={unmeasured(w)} {...(unmeasured(w) === "limited" ? { "data-limit": "" } : {})}>
        {unmeasured(w) === "limited" ? LIMIT : unmeasuredWords[unmeasured(w)]}</span> : <>
        <div className="relative">
          <Progress value={left} role="meter" aria-label={label} getValueLabel={() => windowSentence(label, w, now)} className="h-1.5"/>
          {marker && <span aria-hidden="true" data-marker="" className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground/60"
            style={{ left: (marker.at * 100).toFixed(2) + "%" }}/>}
        </div>
        {marker && <span className="text-xs text-muted-foreground">{marker.caption}</span>}
      </>}
    </div>
    <div className="col-start-2 row-start-1 text-right text-sm tabular-nums @min-[40rem]:col-start-3">{left === null ? "" : left + "% left"}</div>
  </div>;
}

// Connected is a quiet dot. Problems get words, except a failed check, which the usage line already says.
function Status({ a }: { a: Account }) {
  if (a.state === "connected") return <span className="inline-flex shrink-0 items-center" title="Connected">
    <span aria-hidden="true" className="size-1.5 rounded-full bg-muted-foreground"/><span className="sr-only">Connected</span></span>;
  const words = a.reason ? reasonLabel(a.reason) : "Unavailable";
  return <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-destructive">
    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-destructive"/>
    <span className={a.reason === "probe_failed" ? "sr-only" : "truncate"}>{words}</span></span>;
}

// Everything that used to repeat on each card, one level down.
export function AccountDetails({ a, now }: { a: Account; now: number }) {
  const keep = a.canDelete ? "" : keepReason(a), run = runObserved(a);
  const rows: [string, string][] = [
    ["Source", accountSource(a)],
    ...(a.source === "env" ? [] : [[run ? "Last reported" : "Last checked", a.checkedAt !== null ? ago(a.checkedAt, now) : "Never"] as [string, string]]),
    ...(a.lastCheck ? [["Latest check", lastCheckText(a.lastCheck, now, isUsageSignin(a))] as [string, string]] : []),
    ["Jobs", poolText(a)],
    ...(keep ? [["Managed", keep] as [string, string]] : []),
    ...(a.env ? [["Found", envBadge(a)] as [string, string]] : []),
    ...(a.hint ? [["Next step", a.hint] as [string, string]] : []),
  ];
  return <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md bg-muted px-3 py-2 text-xs">
    {rows.map(([k, v]) => <Fragment key={k}><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></Fragment>)}
  </dl>;
}

// ---- Sharing with the team (task 455). The host sends canShare to an account's holder only, so nobody else gets the switch.
export const SHARED = "Shared with the team";
function ShareSwitch({ a, view, pending, mutate, onFailure, showUses }: {
  a: Account; view: Team; pending: string | null; mutate: SectionProps["mutate"]; onFailure: (text: string) => void; showUses: () => void;
}) {
  const id = useId(), on = a.shared === true;
  // Not disabled while a change is saved: the switch keeps focus, and a second press does nothing.
  const change = (shared: boolean) => {
    if (pending !== null) return;
    onFailure("");
    mutate(a.id, { op: "account-share", id: a.id, shared }, "", { quiet: true }).catch((e: Error) => onFailure(e.message));
  };
  return <div className="col-span-full flex items-start gap-2" data-share="">
    <Switch id={id} size="sm" className="mt-0.5" checked={on} disabled={!on && !a.canShare} aria-busy={pending === a.id || undefined}
      aria-describedby={id + "-text"} onCheckedChange={change}/>
    <div className="min-w-0 text-xs text-muted-foreground">
      <Label htmlFor={id} className="text-xs text-foreground">Share with the team<span className="sr-only">: {a.label}</span></Label>
      <p id={id + "-text"}>{on || a.canShare ? "Teammates' work uses up this account's limits." : a.shareRefusal === "organization"
        ? "An organization manages this ChatGPT plan, so the account can't be shared." : "Codex keeps this login in the Keychain, so it can't be shared."}
        {on && view.capacity !== "team" && (view.viewer.role === "owner" ? " Nobody can use it until you set Capacity to Team in Teammates."
          : " Nobody can use it until the owner sets Capacity to Team.")}</p>
      {on && <Button variant="link" size="xs" className="h-auto px-0" onClick={showUses}>Who used it<span className="sr-only">: {a.label}</span></Button>}
    </div>
  </div>;
}
// Who else ran turns on the account, and when. It stays readable after sharing is turned off.
function AccountUses({ a, view, project, now }: { a: Account; view: Team; project: string; now: number }) {
  const named = useAgentName();
  const { data, error } = usePoll<AccountUse[]>({ op: "account-uses", project, factory: view.factory, id: a.id }, 15000);
  const id = useId();
  if (!a.shared && !data?.length) return null;
  return <div className="mt-2 grid gap-1 rounded-md bg-muted px-3 py-2 text-xs" data-uses="">
    <h3 id={id} className="font-medium">Used by teammates</h3>
    {error ? <p role="alert" className="text-destructive">{error}</p> : !data ? <p role="status">Loading…</p>
      : !data.length ? <p className="text-muted-foreground">Nobody has used it yet.</p>
      : <ul aria-labelledby={id} className="grid max-h-60 gap-0.5 overflow-y-auto">
        {data.map((u, i) => <li key={i} className="flex justify-between gap-3">
          <span className="min-w-0 truncate">{displayName(u.person, view.viewer)} · {named(u.agent)}</span>
          <time dateTime={new Date(u.at).toISOString()} title={new Date(u.at).toLocaleString()} className="shrink-0 text-muted-foreground">{ago(u.at, now)}</time>
        </li>)}
      </ul>}
  </div>;
}

// #2442: a Claude sign-in the owner added on this Mac only to read plan usage.
export const isUsageSignin = (a: Account) => a.source === "usage-signin";
// Task 38: a Claude sign-in LM keeps on the Mac (Sign in with Claude). Agents use it. Sign in again keeps its id.
export const isHeldSignin = (a: Account) => a.source === "claude-signin";
// Task 343 (owner): every account can be deleted here, where the host says this viewer may (canDelete). It says so on the
// Mac only; the relay would refuse it, so hosted Settings never offers it.
// A teammate's own Claude sign-in is theirs to turn off or delete from anywhere (task 453).
const ownSignin = (a: Account) => isHeldSignin(a) && personal(a) && a.mine && a.canDisconnect;
const deletable = (a: Account) => ownSignin(a) || (a.canDelete === true && !hostedTransport);
// What the row's More menu offers: Details, Sign in again on a held sign-in where the viewer can sign in, Turn off or on
// for the viewer's own sign-in, and Delete.
export const moreItems = (a: Account, open: boolean, again = false) => [open ? "Hide details" : "Details",
  ...(isHeldSignin(a) && again ? ["Sign in again…"] : []), ...(ownSignin(a) ? [a.reason === "disabled" ? "Turn on" : "Turn off"] : []),
  ...(deletable(a) ? ["Delete…"] : [])];

// The row's More menu and its Delete confirmation. Nothing is sent before the person confirms. After a Delete the row is
// gone, so focus goes to its group's heading; Cancel, or a Delete the host refused, leaves focus on More.
function RowMenu({ a, open, setOpen, details, more, pending, mutate, focusGroup, again, onFailure }: {
  a: Account; open: boolean; setOpen: (open: boolean) => void; details: RefObject<HTMLDivElement | null>; more: RefObject<HTMLButtonElement | null>;
  pending: string | null; mutate: SectionProps["mutate"]; focusGroup: () => void; again?: () => void; onFailure: (text: string) => void;
}) {
  const next = useRef<"details" | "confirm" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const confirmed = useRef(false);
  const remove = () => {
    confirmed.current = true;
    onFailure("");
    mutate(a.id, { op: removeOp(a), id: a.id, confirm: a.id }, "Deleted " + a.label + ".", { quiet: true })
      // The dialog may still be closing: its focus then goes to More too, not to the group.
      .catch((e: Error) => { confirmed.current = false; onFailure(e.message); more.current?.focus(); });
  };
  const turn = (enabled: boolean) => {
    onFailure("");
    mutate(a.id, { op: "subscription-toggle", id: a.id, enabled }, "", { quiet: true }).catch((e: Error) => onFailure(e.message));
  };
  return <>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={more} variant="ghost" size="icon-sm" aria-label={"More for " + a.label} title="More"><Icon name="more"/></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-36" onCloseAutoFocus={event => {
        const to = next.current;
        next.current = null;
        if (!to) return;
        event.preventDefault();
        if (to === "details") requestAnimationFrame(() => details.current?.focus());
      }}>
        {moreItems(a, open, !!again).map(item => item === "Delete…"
          ? <DropdownMenuItem key={item} variant="destructive" disabled={pending !== null}
            onSelect={() => { next.current = "confirm"; setConfirm(true); }}><Icon name="remove"/> {item}</DropdownMenuItem>
          : item === "Sign in again…" ? <DropdownMenuItem key={item} disabled={pending !== null} onSelect={() => again?.()}>{item}</DropdownMenuItem>
          : item === "Turn off" || item === "Turn on" ? <DropdownMenuItem key={item} disabled={pending !== null}
            onSelect={() => turn(item === "Turn on")}>{item}</DropdownMenuItem>
          : <DropdownMenuItem key={item} onSelect={() => { if (!open) next.current = "details"; setOpen(!open); }}>{item}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
    {deletable(a) && <AlertDialog open={confirm} onOpenChange={setConfirm}>
      <AlertDialogContent onCloseAutoFocus={event => {
        event.preventDefault();
        if (confirmed.current) focusGroup(); else more.current?.focus();
        confirmed.current = false;
      }}>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">Delete {a.label}?</AlertDialogTitle>
          <AlertDialogDescription>{deleteText(a)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={pending !== null} onClick={remove}>Delete</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>}
  </>;
}

export function AccountItem({ a, view, pending, mutate, now, focusGroup, stalled = false, restart = () => {}, opened = null,
  focus = false, onFocused, signInAgain, project = "" }: {
  a: Account; view: Team; project?: string; pending: string | null; mutate: SectionProps["mutate"]; now: number; focusGroup: () => void;
  stalled?: boolean; restart?: () => void; opened?: number | null;
  // Task 38: opens Sign in with Claude for this held sign-in. Absent where the viewer can't sign in.
  signInAgain?: (a: Account) => void;
  // #2442: a usage sign-in that just finished takes focus once, when its row first shows.
  focus?: boolean; onFocused?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const self = useRef<HTMLLIElement>(null);
  const signin = isUsageSignin(a), held = isHeldSignin(a), shareable = a.mine && a.canShare !== undefined;
  // Only the holder signs in again: nobody else can start a teammate's sign-in (task 453).
  const again = held && a.mine && signInAgain ? () => signInAgain(a) : undefined;
  // A usage sign-in this Mac can't read (#2442 r27) never offers Refresh, whatever else the row says.
  const refreshable = a.canRefresh && !(signin && a.usage === "unsupported");
  useEffect(() => { if (focus && self.current) { self.current.focus(); onFocused?.(); } }, [focus]);
  const u = usageView(a, now, { busy: pending === a.id, stalled, opened });
  const busy = pending !== null || u.checking;
  const labels = windowLabels(u.windows);
  const holder = a.holder === view.viewer.principal ? "" : displayName(a.holder, view.viewer);
  const name = "account-" + a.id;
  // aria-disabled, not disabled: the button keeps focus while the check runs, and repeat clicks do nothing.
  // No success notice (#1274): "Checking…" while pending and the refreshed row, announced by its live region, are the feedback.
  // A refused or failed check is this row's error and is said here (#1283), e.g. the host's refresh_unsupported text when
  // Refresh was pressed on stale data. useMutate still re-reads the team, which can take Refresh away.
  const [failure, setFailure] = useState("");
  // Focus after a check: when Refresh had focus and the read after the check takes Refresh away, focus would fall
  // to the page, so it goes to More in the same row. Only when focus was actually lost: if the person has moved on,
  // focus stays where they put it. "armed" while the check runs, "settled" once it returns; the first fresh read
  // after that (a new view object) decides and clears it, whether Refresh is still there or not.
  const refocus = useRef<"armed" | "settled" | null>(null);
  const check = () => {
    if (busy) return;
    const button = refreshButton.current;
    refocus.current = button !== null && button.ownerDocument.activeElement === button ? "armed" : null;
    const settle = () => { if (refocus.current === "armed") refocus.current = "settled"; };
    setFailure(""); restart();
    mutate<Account>(a.id, { op: "account-refresh", id: a.id }, "", { quiet: true })
      .then(settle, (e: Error) => { setFailure(e.message); settle(); });
  };
  useEffect(() => {
    if (refocus.current !== "settled") return;
    refocus.current = null;
    const doc = more.current?.ownerDocument;
    if (!refreshable && doc && (doc.activeElement === null || doc.activeElement === doc.body)) more.current?.focus();
  }, [view]);
  // Inline Check now / Retry go away when data arrives, so focus moves to the row's lasting Refresh first.
  const inline = () => { refreshButton.current?.focus(); check(); };
  const action = u.action && <Button variant="link" size="xs" className="h-auto px-0" aria-disabled={busy || undefined} onClick={inline}>
    {u.action === "check" ? "Check now" : "Retry"}<span className="sr-only"> for {a.label}</span></Button>;
  return <Collapsible asChild open={open} onOpenChange={setOpen}>
    <li ref={self} aria-labelledby={name} aria-busy={u.checking || undefined} data-stale={u.stale || undefined}
      {...(signin ? { tabIndex: -1, "data-usage-signin": "" } : held ? { tabIndex: -1, "data-claude-signin": "" } : {})}
      className="col-span-full grid grid-cols-subgrid gap-y-2 py-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <div className="col-span-full flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span id={name} title={a.label} className="min-w-0 max-w-full truncate text-sm font-medium">{a.label}</span>
            {signin && <Badge variant="outline">Usage only</Badge>}
            <Status a={a}/>
            {again && a.reason === "sign_in_again" && <Button variant="link" size="xs" className="h-auto px-0" disabled={pending !== null}
              onClick={again}>Sign in again<span className="sr-only"> to {a.label}</span></Button>}
            <span aria-live="polite" className="text-xs text-muted-foreground empty:hidden">{u.note}</span>
            {u.windows.length > 0 && action}
          </div>
          {holder && <div className="truncate text-xs text-muted-foreground">{holder}{a.shared ? " · " + SHARED : ""}</div>}
          {(signin || held) && a.account && <div className="truncate text-xs text-muted-foreground" data-signed-in="">
            {[a.account.email, a.account.plan].filter(Boolean).join(" · ")}</div>}
          {u.statement && <p className="text-xs text-muted-foreground" data-statement="">{u.statement}</p>}
          {failure && <p role="alert" className="mt-1 flex items-start gap-1 text-xs text-destructive" data-failure="">
            <Icon name="warning" className="mt-px size-3.5 shrink-0"/><span>{failure}</span></p>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {refreshable ? <Button ref={refreshButton} variant="ghost" size="icon-sm" aria-label={"Check usage for " + a.label} title="Check usage"
            aria-disabled={busy || undefined} className="aria-disabled:opacity-50" onClick={check}><Icon name="retry"/></Button>
            : <span aria-hidden="true" className="size-7"/>}
          <RowMenu a={a} open={open} setOpen={setOpen} details={details} more={more} pending={pending} mutate={mutate}
            focusGroup={focusGroup} onFailure={setFailure} {...(again ? { again } : {})}/>
        </div>
      </div>
      {u.windows.map((w, i) => <WindowRow key={windowKey(w, i)} window={w} label={labels[i]} now={now}/>)}
      {!u.windows.length && <p className={SPAN_USAGE + " flex flex-wrap items-baseline gap-x-2 text-sm text-muted-foreground"}>
        <span aria-live="polite">{u.empty}</span>{action}</p>}
      {shareable && (a.shared || a.state === "connected") && <ShareSwitch a={a} view={view} pending={pending} mutate={mutate} onFailure={setFailure}
        showUses={() => { setOpen(true); requestAnimationFrame(() => details.current?.focus()); }}/>}
      <CollapsibleContent className="col-span-full">
        <div ref={details} tabIndex={-1} aria-label={"Details for " + a.label} className="outline-none"><AccountDetails a={a} now={now}/>
          {shareable && <AccountUses a={a} view={view} project={project} now={now}/>}</div>
      </CollapsibleContent>
    </li>
  </Collapsible>;
}

// Owner-only host steps. Prose is plain text; only a step's command can be copied.
// Without steps (older hosts), the hint is shown as written: no copy, never parsed.
export function ClaudeSteps({ add }: { add: NonNullable<CanAdd["claude"]> }) {
  if (!add.steps?.length) return <p className="text-sm">{add.hint}</p>;
  return <ol className="grid gap-3 text-sm">
    {add.steps.map((step, i) => <li key={i} className="grid gap-1.5">
      <p>{i + 1}. {step.text}</p>
      {step.command && <div className="flex min-w-0 items-center gap-2"><code className="min-w-0 flex-1">{step.command}</code><CopyButton value={step.command}/></div>}
    </li>)}
  </ol>;
}

// Task 38: the advanced way to add a Claude account, a setup token made on the host, for headless or CI use or a machine
// that can't reach this Mac. Sign in with Claude is the primary way; this stays for those cases.
export const SETUP_TOKEN_FOR = "For headless or CI use, or a machine that can't reach this Mac.";
function AddClaudeAccount({ add }: { add: NonNullable<CanAdd["claude"]> }) {
  return <Dialog>
    <DialogTrigger asChild><Button variant="ghost" size="sm" data-advanced="" title={"Advanced. " + SETUP_TOKEN_FOR}>
      Setup token (advanced)<span className="sr-only"> for Claude Code. {SETUP_TOKEN_FOR}</span></Button></DialogTrigger>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Add a setup token (advanced)</DialogTitle>
        <DialogDescription>{SETUP_TOKEN_FOR} Sign in with Claude is the usual way to add a Claude account. Setup tokens are
          added on the host machine and never entered in this browser.</DialogDescription>
      </DialogHeader>
      <ClaudeSteps add={add}/>
    </DialogContent>
  </Dialog>;
}

function ProviderGroup({ provider, rows, view, project, action, pending, mutate, now, stalled, restart, opened, signInAgain, focusId = null, onFocused }: {
  provider: string; rows: Account[]; view: Team; project: string; action: ReactNode; pending: string | null; mutate: SectionProps["mutate"];
  now: number; stalled: boolean; restart: () => void; opened: number | null; signInAgain?: (a: Account) => void;
  // Task 38: the Claude sign-in that just finished takes focus once, when its row first shows.
  focusId?: string | null; onFocused?: () => void;
}) {
  const header = useRef<HTMLHeadingElement>(null);
  const title = providerLabel(provider), id = "accounts-" + provider;
  // Once per group, and only when it applies: why Claude rows may have no figures.
  const runNote = provider === "claude" && rows.some(a => usageStatement(a) === "not_reported");
  const empty = view.sharedEngines?.includes(provider) ? "No " + title + " accounts of your own. Your messages run on one that is shared with the team."
    : provider === "claude" && view.canAdd.claudeSignin ? "No Claude Code accounts yet. Sign in with Claude to run your messages on your own plan."
    : provider === "claude" && !view.canAdd.claude ? "No Claude Code accounts you can see. The Factory owner adds them on the host."
    : provider === "codex" && view.canAdd.codex ? "No Codex accounts yet. Connect one to run your jobs on your ChatGPT plan."
    : "No " + title + " accounts yet.";
  return <section aria-labelledby={id}>
    <Card size="sm" className="gap-0 py-0">
      <CardHeader className="border-b pt-3">
        <CardTitle>
          <h2 ref={header} id={id} tabIndex={-1} className={GROUP_HEADING}>
            {title}<Badge variant="secondary" className="tabular-nums">{rows.length}<span className="sr-only">{rows.length === 1 ? " account" : " accounts"}</span></Badge>
          </h2>
        </CardTitle>
        {runNote && <CardDescription className="text-xs">Claude Code accounts don't report usage on request. Figures appear here if a run reports them.</CardDescription>}
        {action && <CardAction>{action}</CardAction>}
      </CardHeader>
      <CardContent>
        {rows.length ? <ul aria-label={title + " accounts"} className={GROUP_GRID + " divide-y"}>
          {rows.map(a => <AccountItem key={a.id} a={a} view={view} project={project} pending={pending} mutate={mutate} now={now} opened={opened}
            stalled={stalled} restart={restart} focusGroup={() => header.current?.focus()} {...(signInAgain ? { signInAgain } : {})}
            focus={a.id === focusId} {...(onFocused ? { onFocused } : {})}/>)}
        </ul> : <p role="status" className="py-3 text-sm text-muted-foreground">{empty}</p>}
      </CardContent>
    </Card>
  </section>;
}

// Owner-only rows agents never use: a name, where it was found and the host's next step. No meter. Task 343: the same
// More menu as an account row, with Details and Delete.
export function NotUsedRow({ item, now, pending, mutate, focusGroup }: {
  item: Account; now: number; pending: string | null; mutate: SectionProps["mutate"]; focusGroup: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState("");
  const more = useRef<HTMLButtonElement>(null), details = useRef<HTMLDivElement>(null);
  return <Collapsible asChild open={open} onOpenChange={setOpen}>
    <li aria-busy={pending === item.id || undefined} className="col-span-full flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
      <div className="min-w-0 flex-1">
        <div title={item.label} className="truncate text-sm font-medium">{item.label}</div>
        <div className="text-xs text-muted-foreground">{providerLabel(item.provider)} · {sourceLabel(item.source)}</div>
        {item.usage === "unsupported" && <div className="text-xs text-muted-foreground">Usage isn't reported for this sign-in</div>}
        {item.hint && <div className="text-xs text-muted-foreground">{item.hint}</div>}
        {failure && <p role="alert" className="mt-1 flex items-start gap-1 text-xs text-destructive" data-failure="">
          <Icon name="warning" className="mt-px size-3.5 shrink-0"/><span>{failure}</span></p>}
      </div>
      <Badge variant="outline">{envBadge(item)}</Badge>
      <RowMenu a={item} open={open} setOpen={setOpen} details={details} more={more} pending={pending} mutate={mutate}
        focusGroup={focusGroup} onFailure={setFailure}/>
      <CollapsibleContent className="basis-full">
        <div ref={details} tabIndex={-1} aria-label={"Details for " + item.label} className="outline-none"><AccountDetails a={item} now={now}/></div>
      </CollapsibleContent>
    </li>
  </Collapsible>;
}

// Task 171 (owner): Claude Code's own sign-in on this host (#1841, #1867 r20) isn't listed in Accounts. Sign in with
// Claude rows replace it. The host marks it not_used_by_agents and never routes jobs to it.
export const isSignIn = (a: Account) => a.source === "claude-code-login";

// #2442: Claude sign-ins the owner added on this Mac only to read plan usage. Owner only, on the Mac: its own card after
// the Claude Code accounts, apart from agent accounts. Task 38: new Claude sign-ins come from Sign in with Claude
// (agent accounts), so this card only lists the usage sign-ins added before, each with Refresh, Details and Delete.
function UsageSigninGroup({ rows, row }: { rows: Account[]; row: Omit<Parameters<typeof AccountItem>[0], "a" | "focusGroup"> }) {
  const header = useRef<HTMLHeadingElement>(null);
  const focusGroup = useGroupFocus(header);
  return <section aria-labelledby="accounts-usage-signins" data-usage-signins="">
    <Card size="sm" className="gap-0 py-0">
      <CardHeader className="border-b pt-3">
        <CardTitle>
          <h2 ref={header} id="accounts-usage-signins" tabIndex={-1} className={GROUP_HEADING}>
            Claude usage sign-ins<Badge variant="secondary" className="tabular-nums">{rows.length}<span className="sr-only">{rows.length === 1 ? " sign-in" : " sign-ins"}</span></Badge>
          </h2>
        </CardTitle>
        <CardDescription className="text-xs">Claude sign-ins you added on this Mac to see a plan's usage. Agents never use them. Only you can see them. To give agents a Claude account, use Sign in with Claude.</CardDescription>
      </CardHeader>
      <CardContent>
        <ul aria-labelledby="accounts-usage-signins" className={GROUP_GRID + " divide-y"}>
          {rows.map(a => <AccountItem key={a.id} a={a} {...row} focusGroup={focusGroup}/>)}
        </ul>
      </CardContent>
    </Card>
  </section>;
}

// Focus for a group that shows only while it has rows, and goes with its last one: the group, else the first group's
// heading. The dialog can finish closing before the row goes (the group has focus and passes it on) or after (it is gone).
function useGroupFocus(ref: RefObject<HTMLElement | null>) {
  const first = () => document.getElementById("accounts-claude")?.focus();
  useLayoutEffect(() => () => { if (ref.current && document.activeElement === ref.current) first(); }, [ref]);
  return () => { if (ref.current) ref.current.focus(); else first(); };
}

function NotUsedSection({ items, now, pending, mutate }: { items: Account[] } & Pick<Parameters<typeof NotUsedRow>[0], "now" | "pending" | "mutate">) {
  const trigger = useRef<HTMLButtonElement>(null);
  const focusGroup = useGroupFocus(trigger);
  return <Collapsible className="grid gap-2">
    <h2 className="text-sm">
      <CollapsibleTrigger asChild>
        <Button ref={trigger} id="accounts-unused" variant="ghost" size="sm" className="-ml-2 text-muted-foreground">Found on this host, not used by agents ({items.length})</Button>
      </CollapsibleTrigger>
    </h2>
    <CollapsibleContent>
      <Card size="sm" className="gap-0 py-0">
        <CardContent>
          <p className="pt-3 text-xs text-muted-foreground">Factory agents never use these. Only you can see them.</p>
          <ul aria-labelledby="accounts-unused" className={GROUP_GRID + " divide-y"}>{items.map(item =>
            <NotUsedRow key={item.id} item={item} now={now} pending={pending} mutate={mutate} focusGroup={focusGroup}/>)}</ul>
        </CardContent>
      </Card>
    </CollapsibleContent>
  </Collapsible>;
}

// Follows host-side checks while this tab is mounted: re-reads every 2s while any row says checking,
// never two reads at once, at most 15 times. Unmount (or a Factory change, which remounts) stops it.
function useCheckingLoop(view: Team, refresh: () => void) {
  const checking = rowsOf(view).some(a => a.checking);
  const [stalled, setStalled] = useState(false);
  const loop = useRef<ReturnType<typeof checkingLoop> | null>(null);
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const l = checkingLoop(() => latest.current());
    loop.current = l;
    return () => { l.stop(); loop.current = null; };
  }, []);
  // Every fresh read is a new view object: that's when the next re-read may be scheduled.
  useEffect(() => { setStalled(loop.current?.update(checking) ?? false); }, [view]);
  return { stalled, restart: () => { loop.current?.restart(); setStalled(false); } };
}

// #1867: opening Accounts asks the host for fresh usage, once per genuinely visible entry; everything else is passive.
// - An entry is this component's mount: Settings → Accounts shown (also on re-entry from another tab), a Factory
//   switch or a remount. Mounted while the browser tab is hidden, it waits until the tab is visible.
// - It sends {op:"team", open:true} (?open=1) once, with one in-flight guard per mount, so a visibility event or a
//   re-render during the open never makes a second one. Its reply is dropped; one passive re-read shows what it started.
// - The tab becoming visible again opens again only when this mount's last open is REOPEN_MS old.
// - A failed first open is tried again when a later read lands, three tries in all.
// - A connected account the viewer can check that appears while Accounts shows gets one open of its own, once per id
//   (frontend-lead #1867 r16: someone who just connected an account expects its usage). It shares the in-flight guard:
//   an open that goes out after the id appeared covers it, and an id that appears during an open gets one more open
//   once that one settles. The host's TTL and dedupe keep the other accounts from being re-read. It doesn't move the
//   entry's open time, so rows checked on entry keep saying "Checked …".
// Hosted relays refuse fields they don't know, so hosted Settings sends none of this.
export const REOPEN_MS = 5 * 60_000;
const hostedTransport = (transport as { hosted?: unknown }).hosted === true;
const tabVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
// Agent accounts and the owner's usage sign-ins (#2442), whose canRefresh is their live: a signed-in one gets its open.
// Claude Code's own sign-in isn't listed (task 171), so its checks never drive the loop.
const rowsOf = (view: Team) => [...(view.accounts ?? []).filter(a => !isSignIn(a)), ...(view.usageSignins ?? [])];
const checkable = (view: Team) => rowsOf(view).filter(a => a.state === "connected" && a.canRefresh && a.live !== false).map(a => a.id);
export function useAccountsOpen(project: string, factory: string, view: Team, refresh: () => void) {
  const [opened, setOpened] = useState<number | null>(null);
  // open: the one in-flight open; last/tries: the entry open; added: a new id is waiting for an open; known: ids seen.
  const state = useRef({ open: null as AbortController | null, last: null as number | null, tries: 0,
    added: false, known: null as Set<string> | null });
  const actions = useRef<{ open(): void; flush(): void } | null>(null);
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    if (hostedTransport) return;
    const s = state.current;
    // Every open covers every account the host has when it goes out, so it settles any waiting new id. Its re-read is a
    // fresh view, which sends the next waiting one (below); a failed one's waits for the next poll.
    const send = (entry: boolean) => {
      const ctrl = new AbortController(), at = Date.now();
      s.open = ctrl; s.added = false;
      if (entry) s.tries++;
      rpc({ op: "team", open: true, project, factory }, ctrl.signal).then(() => {
        if (s.open !== ctrl) return;
        s.open = null;
        if (entry) { s.last = at; s.tries = 0; setOpened(at); }
        latest.current();
      }, () => { if (s.open === ctrl) s.open = null; });
    };
    // The entry open (mount, visibility return after REOPEN_MS, a retry of a failed first open).
    const open = () => {
      if (s.open || !tabVisible()) return;
      if (s.last !== null ? Date.now() - s.last < REOPEN_MS : s.tries >= 3) return;
      send(true);
    };
    // A new id's open, when nothing is in flight and the tab is visible; otherwise it waits for those.
    const flush = () => { if (s.added && !s.open && tabVisible()) send(false); };
    const visible = () => { open(); flush(); };
    actions.current = { open, flush };
    open();
    const doc = typeof document === "undefined" ? null : document;
    doc?.addEventListener("visibilitychange", visible);
    return () => {
      doc?.removeEventListener("visibilitychange", visible);
      s.open?.abort();
      s.open = null; s.added = false;
      actions.current = null;
    };
  }, []);
  // Every fresh read: note checkable ids this mount hasn't seen, retry a first open that failed, then open for new ids.
  useEffect(() => {
    const s = state.current, act = actions.current;
    if (!act) return;
    const ids = checkable(view);
    if (!s.known) s.known = new Set(ids);
    else for (const id of ids) if (!s.known.has(id)) { s.known.add(id); s.added = true; }
    if (s.last === null) act.open();
    act.flush();
  }, [view]);
  return opened;
}

const providerOrder = ["claude", "codex"];
const guidance = <p className="text-xs text-muted-foreground">Each account runs its holder's jobs. Other people's work runs on it only while its holder shares it.</p>;

// opened: when this entry's open went out, for fresh vs last-known notes; null until it lands (and always when hosted).
// Passing it overrides the hook's value (server-rendered tests, which run no effects).
export default function Accounts({ view, factory, pending, mutate, refresh, project, now, opened: given }: SectionProps & {
  project: string; now?: number; opened?: number | null;
}) {
  const [connecting, setConnecting] = useState(false);
  const [added, setAdded] = useState("");
  const { stalled, restart } = useCheckingLoop(view, refresh);
  const live = useAccountsOpen(project, factory, view, refresh);
  const opened = given !== undefined ? given : live;
  const at = now ?? Date.now();
  const connect = view.canAdd.codex ? <Button variant="outline" size="sm" disabled={pending !== null}
    onClick={() => { setAdded(""); setConnecting(true); }}><Icon name="add"/> Connect<span className="sr-only"> a Codex account</span></Button> : null;
  const dialog = connecting && <DeviceLogin project={project} factory={factory} close={() => setConnecting(false)}
    done={label => { setAdded(label); refresh(); }}/>;
  // Task 38: the one Sign in with Claude. For the owner, where the host offers it (canAdd.usageSignin, presence only), and
  // for a teammate's own Claude (canAdd.claudeSignin, task 453), after a notice they confirm. A start that answers 404
  // hides it for the rest of this view. `again` signs a held sign-in in again under its id.
  const [claudeSignin, setClaudeSignin] = useState<null | { again?: { id: string; label: string } }>(null);
  const [signinGone, setSigninGone] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const signInButton = useRef<HTMLButtonElement>(null);
  const teammate = view.viewer.role !== "owner";
  const canSignIn = (teammate ? view.canAdd.claudeSignin : view.canAdd.usageSignin) === true && !signinGone;
  const signInAgain = canSignIn ? (a: Account) => { setAdded(""); setClaudeSignin({ again: { id: a.id, label: a.label } }); } : undefined;
  const claudeAction = canSignIn || view.canAdd.claude ? <div className="flex flex-wrap justify-end gap-2">
    {canSignIn && <Button ref={signInButton} size="sm" disabled={pending !== null} data-primary=""
      onClick={() => { setAdded(""); setClaudeSignin({}); }}><Icon name="claudeSignIn"/> Sign in with Claude</Button>}
    {view.canAdd.claude && <AddClaudeAccount add={view.canAdd.claude}/>}
  </div> : null;
  const signinDialog = claudeSignin && <UsageSigninDialog project={project} factory={factory} local={!teammate && !hostedTransport && pageOnLoopback()} teammate={teammate}
    {...(claudeSignin.again ? { again: claudeSignin.again } : {})}
    close={() => setClaudeSignin(null)} unavailable={() => setSigninGone(true)}
    restoreFocus={() => signInButton.current?.focus()}
    done={signin => { setClaudeSignin(null); setAdded(signin.label); setFocusId(signin.account ?? null); refresh(); }}/>;
  const done = added && <Alert role="status">
    <AlertDescription>Connected {added}.</AlertDescription>
    <AlertAction><Button variant="ghost" size="icon-xs" aria-label="Dismiss" title="Dismiss" onClick={() => setAdded("")}><Icon name="close"/></Button></AlertAction>
  </Alert>;

  // Unsupported: this host version doesn't report accounts. A reporting gap, not a sign-in problem.
  if (view.accounts === null) {
    const mine = view.subscriptions.filter(s => s.mine);
    return <div className="settingsPanel">
      <section aria-labelledby="accounts-heading" className="resourceSection">
        <div className="resourceHeading"><h2 id="accounts-heading"><Icon name="accounts"/> Accounts</h2>{connect}</div>
        <p role="note">Account reporting isn't available from this host version yet. Your existing sign-ins and jobs are unaffected.</p>
        {done}
        {mine.length > 0 && <ul className="resourceList" aria-label="Your Codex sign-ins">
          {mine.map(item => <SubscriptionRow key={item.id} item={item} pending={pending} mutate={mutate}/>)}
        </ul>}
      </section>
      {guidance}
      {dialog}
    </div>;
  }

  const listed = view.accounts.filter(a => !isSignIn(a));
  // #2442: owner only, on the Mac. Task 38: Sign in with Claude replaced Add here, so the group lists the usage sign-ins
  // added before and is hidden when there are none.
  const usage = view.viewer.role === "owner" && !hostedTransport ? view.usageSignins ?? [] : [];
  const usageGroup = usage.length > 0;
  const hidden = view.viewer.role === "owner" ? listed.filter(notUsed) : [];
  const accounts = listed.filter(a => !notUsed(a));
  const row = { view, pending, mutate, now: at, stalled, restart, opened };
  const providers = [...providerOrder, ...new Set(accounts.map(a => a.provider).filter(p => !providerOrder.includes(p)))];
  return <div className="settingsPanel @container">
    {done}
    {!listed.length && <p role="status" className="text-sm text-muted-foreground">No accounts are connected yet.</p>}
    {providers.map(p => <Fragment key={p}>
      <ProviderGroup provider={p} rows={accounts.filter(a => a.provider === p)} view={view} project={project}
        action={p === "claude" ? claudeAction : p === "codex" ? connect : null}
        pending={pending} mutate={mutate} now={at} stalled={stalled} restart={restart} opened={opened}
        {...(p === "claude" && signInAgain ? { signInAgain } : {})}
        {...(p === "claude" ? { focusId, onFocused: () => setFocusId(null) } : {})}/>
      {p === "claude" && usageGroup && <UsageSigninGroup rows={usage} row={row}/>}
    </Fragment>)}
    {hidden.length > 0 && <NotUsedSection items={hidden} now={at} pending={pending} mutate={mutate}/>}
    {guidance}
    {dialog}
    {signinDialog}
  </div>;
}
