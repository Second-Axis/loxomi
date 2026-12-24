"use client";

import { Icon } from "@/components/icons";
import { useEffect, useId, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { rpc } from "../lib/client";
import { duration, signinCode, signinLabel, usageSignin, type UsageSignin, type UsageSigninFailure } from "../lib/settings";

// Sign in with Claude (task 38; it began as #2442's usage sign-in dialog): a named Claude sign-in that LM keeps and
// refreshes on the host's Mac, so agents there and on its SSH machines can use it. `again` signs an existing one in
// again under its id (the host refuses another account). Nothing reaches the host before "Start sign-in". While it waits, the dialog asks for progress every 2 s, only while
// it's open and the tab is visible. A code pasted here goes to the host once and is cleared from the field as it's sent:
// it is never kept in state, shown again or logged. Closing the dialog while it waits cancels the sign-in on the host.
// Task 33: the sign-in link is Claude's page that ends with a code to paste (url), which works from any browser. Only when
// this page is served from the host's own machine (local) and the host sent the same login's loopback page (localUrl) is
// that the link instead: Claude then returns to the host directly and nothing is pasted. "Get a code instead" stays.

export const SIGNIN_POLL_MS = 2000;
export const SIGNIN_TTL_MS = 10 * 60_000;
const failures: Record<UsageSigninFailure, string> = {
  did_not_start: "The sign-in didn't start.",
  login_failed: "The sign-in didn't finish.",
  not_signed_in: "Claude didn't report a completed sign-in.",
  expired: "The sign-in expired after 10 minutes.",
  invalid_code: "That code isn't from this sign-in. Try again and paste the code Claude shows at the end.",
  conflict: "That's a different Claude account. Sign in as the same account, or add the other one as a new sign-in.",
  duplicate: "That Claude account is already connected in this project.",
};
export const endedText = (s: UsageSignin) => s.state === "cancelled" ? "Sign-in cancelled. Nothing was added."
  : s.error ? failures[s.error] : failures.login_failed;
const LABEL_HELP = "Name this sign-in (up to 60 characters).";
const CODE_HELP = "Paste the code exactly as Claude shows it: no spaces, up to 2,048 characters.";
const BAD_URL = "The host sent a sign-in link that isn't on claude.ai, claude.com or anthropic.com, so it isn't shown. Cancel and try again.";
const STILL_WAITING = " Still waiting. You can cancel and start again.";

// What a teammate confirms before their sign-in starts (task 453). The host refuses a start without it.
export const NOTICE = [
  "Your Claude login is stored on the owner's Mac, encrypted.",
  "It's used for your own messages.",
  "You can remove it at any time in Settings, under Accounts. That deletes it from the owner's Mac.",
];

// Whole names: packages/remote/test/hosted-ops.test.ts reads which operations the browser page can send.
const STEPS = { start: { op: "usage-signin-start" }, status: { op: "usage-signin-status" }, code: { op: "usage-signin-code" }, cancel: { op: "usage-signin-cancel" } };
type Step = keyof typeof STEPS;

type Phase =
  | { at: "notice" } | { at: "form" } | { at: "starting" }
  | { at: "waiting"; signin: UsageSignin; since: number }
  // failed or cancelled; text when the host no longer knows the sign-in
  | { at: "ended"; signin: UsageSignin; text?: string }
  // This host can't run usage sign-ins: start answered 404, or start or code answered 409 unsupported (#2442 r27:
  // no Agent SDK, or an older Claude Code). The host's sentence, verbatim.
  | { at: "unavailable"; text: string };
type Failure = Error & { status?: number; code?: string };
const unsupported = (f: Failure) => f.status === 409 && f.code === "unsupported";
// Only a failure that leaves the sign-in waiting on the host says so: no answer, a 5xx or a 429 (#2442 r27).
const transient = (f: Failure) => f.status === undefined || f.status >= 500 || f.status === 429;

const tabVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
function useTabVisible() {
  const [visible, setVisible] = useState(tabVisible);
  useEffect(() => {
    const on = () => setVisible(tabVisible());
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

export function UsageSigninDialog({ project, factory, close, done, unavailable, restoreFocus, local = false, teammate = false, study, again: redo }: {
  project: string; close: () => void;
  // The project's host does the sign-in. study: LM on this Mac does it, for "Bring your agents" (app/bring/start.tsx).
  factory?: string; study?: (step: Step, params: Record<string, unknown>) => Promise<unknown>;
  // Sign in again: the Claude sign-in this replaces. Its name is kept, so there is no name field.
  again?: { id: string; label: string };
  // This page is served from the host's own machine (not hosted, on a loopback origin): a loopback return can reach it.
  local?: boolean;
  // A teammate signing in with their own Claude (task 453): the notice comes first, also when they sign in again.
  teammate?: boolean;
  // signed_in: the caller closes the dialog and moves focus to the new row.
  done: (signin: UsageSignin) => void;
  // This host can't run usage sign-ins (a 404, or 409 unsupported): the caller stops offering Add in this view.
  unavailable: () => void;
  // Where focus goes when the dialog closes without a new row.
  restoreFocus: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ at: teammate ? "notice" : "form" });
  const [label, setLabel] = useState(redo?.label ?? "");
  const [labelError, setLabelError] = useState("");
  const [codeError, setCodeError] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const visible = useTabVisible();
  // active: the id of the sign-in this dialog is waiting on. Replies for anything else are dropped.
  const active = useRef<string | null>(null);
  const closed = useRef(false);
  const succeeded = useRef(false);
  const polled = useRef(0);
  const nameField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const again = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const ids = useId();
  const ask = (step: Step, params: Record<string, unknown>) => study ? study(step, params) : rpc<unknown>({ ...STEPS[step], ...params, project, factory });
  const call = async (...a: Parameters<typeof ask>) => {
    const next = usageSignin(await ask(...a));
    if (!next) throw new Error("The host returned an unexpected result.");
    return next;
  };
  const cancelOnHost = (id: string) => void ask("cancel", { id }).catch(() => {});
  // An error while waiting: the host's sentence, plus "Still waiting" only when the sign-in really still waits.
  const waitingError = (f: Failure) => setError(f.message + (transient(f) ? STILL_WAITING : ""));

  // One reply, for the sign-in this dialog waits on. A final state ends the wait, so later replies are dropped.
  const apply = (next: UsageSignin) => {
    if (closed.current || active.current !== next.id) return;
    if (next.state === "waiting") {
      setPhase(p => ({ at: "waiting", signin: next, since: p.at === "waiting" ? p.since : Date.now() }));
      return;
    }
    active.current = null;
    if (next.state === "signed_in") { succeeded.current = true; closed.current = true; done(next); return; }
    setError(""); setPhase({ at: "ended", signin: next });
  };

  // One progress read for the sign-in this dialog waits on.
  async function readStatus(id: string) {
    polled.current = Date.now(); setNow(polled.current);
    try { apply(await call("status", { id })); }
    catch (e) {
      if (closed.current || active.current !== id) return;
      const f = e as Failure;
      // The host no longer knows this sign-in (it restarted, or the id is gone): the wait is over.
      if (f.status === 404) {
        active.current = null;
        setPhase(p => p.at === "waiting" ? { at: "ended", signin: { ...p.signin, state: "failed" }, text: f.message } : p);
      } else waitingError(f);
    }
  }

  // This host can't run usage sign-ins: the host's sentence and Close, and the caller hides Add.
  function cannotRun(f: Failure) {
    setError(""); setPhase({ at: "unavailable", text: f.message }); unavailable();
  }

  const waiting = phase.at === "waiting" ? phase.signin.id : null;
  useEffect(() => {
    if (!waiting || !visible) return;
    let busy = false;
    const tick = async () => {
      if (busy || active.current !== waiting) return;
      busy = true;
      try { await readStatus(waiting); } finally { busy = false; }
    };
    // Back from a hidden tab: ask at once rather than after another 2 s.
    if (Date.now() - polled.current >= SIGNIN_POLL_MS) void tick();
    const timer = setInterval(tick, SIGNIN_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, visible]);

  // Leaving while a sign-in waits cancels it on the host, so it can't finish later or hold the one sign-in slot.
  // Mounting marks the dialog open again: React's StrictMode (next dev, which LM runs) mounts, unmounts and remounts
  // once, and a dialog left marked closed would cancel every sign-in the moment it started.
  useEffect(() => {
    closed.current = false;
    return () => {
      const id = active.current;
      active.current = null; closed.current = true;
      if (id) cancelOnHost(id);
    };
  }, []);

  // Focus follows the step: the sign-in link (or Cancel without one), Try again, or Close.
  const step = phase.at === "waiting" ? (phase.signin.url ? "link" : "cancel") : phase.at;
  useEffect(() => {
    if (step === "link") link.current?.focus();
    else if (step === "cancel") cancelButton.current?.focus();
    else if (step === "ended") again.current?.focus();
    else if (step === "unavailable") closeButton.current?.focus();
  }, [step, waiting]);

  async function start() {
    const name = signinLabel(label);
    if (!name) { setLabelError(LABEL_HELP); nameField.current?.focus(); return; }
    setLabelError(""); setError(""); setPhase({ at: "starting" });
    try {
      const raw = await ask("start", { label: name, ...(redo ? { replace: redo.id } : {}), ...(teammate ? { accept: true } : {}) });
      const next = usageSignin(raw);
      if (!next) throw new Error("The host returned an unexpected result.");
      // Closed while starting: don't leave a sign-in waiting on the host.
      if (closed.current) { if (next.state === "waiting") cancelOnHost(next.id); return; }
      active.current = next.state === "waiting" ? next.id : null;
      polled.current = Date.now();
      if (next.state === "waiting") { setNow(Date.now()); setPhase({ at: "waiting", signin: next, since: Date.now() }); }
      else { active.current = next.id; apply(next); }
    } catch (e) {
      if (closed.current) return;
      const f = e as Failure;
      if (f.status === 404 || unsupported(f)) { cannotRun(f); return; }
      setPhase({ at: "form" });
      if (f.status === 400 && f.code === "invalid" && !redo) { setLabelError(f.message); nameField.current?.focus(); }
      else setError(f.message);
    }
  }

  async function submitCode() {
    const id = active.current, field = codeField.current;
    if (!id || !field || sending) return;
    const code = signinCode(field.value);
    if (!code) { setCodeError(CODE_HELP); field.focus(); return; }
    // Out of the page before it goes anywhere: the field is empty from here on, whatever the host answers.
    field.value = "";
    setCodeError(""); setError(""); setSending(true);
    try { apply(await call("code", { id, code })); }
    catch (e) {
      if (closed.current || active.current !== id) return;
      const f = e as Failure;
      if (unsupported(f)) {
        // The sign-in can't continue here: stop waiting (the poll ends) and free the host's one sign-in slot.
        active.current = null; cancelOnHost(id); cannotRun(f);
      } else if (f.status === 400 && f.code === "invalid") { setCodeError(f.message); field.focus(); }
      else if (f.status === 409 && f.code === "conflict") {
        // Not waiting for a code any more: say the host's sentence, then show whatever state the host reports now.
        setError(f.message); void readStatus(id);
      } else waitingError(f);
    } finally { setSending(false); }
  }

  async function cancel() {
    const id = active.current;
    if (!id) return;
    setCancelling(true); setError("");
    try { apply(await call("cancel", { id })); }
    catch (e) { if (!closed.current && active.current === id) waitingError(e as Failure); }
    finally { setCancelling(false); }
  }

  // The notice is confirmed: on to the name, or straight to the sign-in when it already has one.
  function confirmNotice() {
    if (redo) { void start(); return; }
    setPhase({ at: "form" });
    requestAnimationFrame(() => nameField.current?.focus());
  }

  function tryAgain() {
    setPhase({ at: "form" }); setError(""); setCodeError("");
    requestAnimationFrame(() => (nameField.current ?? startButton.current)?.focus());
  }

  function dismiss() {
    const id = active.current;
    active.current = null; closed.current = true;
    if (id) cancelOnHost(id);
    close();
  }

  const left = phase.at === "waiting" ? Math.max(0, phase.since + SIGNIN_TTL_MS - now) : 0;
  // The link Claude returns to the host from (this machine only), else the page that shows a code.
  const loopback = phase.at === "waiting" && local && phase.signin.url ? phase.signin.localUrl : undefined;
  const primary = phase.at === "waiting" ? loopback ?? phase.signin.url : undefined;
  // While a sign-in starts or waits, a click or focus outside the dialog never closes it: closing cancels the sign-in,
  // and coming back from Claude's tab with a code and missing the field mustn't lose it (#2442 r19). Escape, the close
  // button and "Cancel sign-in" still close and cancel. The form and ended steps keep the usual dismissal.
  const keepOpen = (event: Event) => { if (phase.at === "starting" || phase.at === "waiting") event.preventDefault(); };
  return <Dialog open onOpenChange={open => { if (!open) dismiss(); }}>
    <DialogContent className="sm:max-w-md" data-usage-signin-dialog="" onPointerDownOutside={keepOpen} onInteractOutside={keepOpen}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (!succeeded.current) restoreFocus();
      }}>
      <DialogHeader>
        <DialogTitle>{redo ? "Sign in to " + redo.label + " again" : "Sign in with Claude"}</DialogTitle>
        <DialogDescription>{teammate ? redo ? "Sign in as the same Claude account. Your messages use it again as soon as you finish."
          : "Use your own Claude account for the messages you send here."
          : study ? "Use your own Claude account for this. LM keeps the sign-in on this Mac and never sends it to the team."
          : redo ? "Sign in as the same Claude account. Agents use it again as soon as you finish."
          : "Sign in once per Claude account. Agents on the Mac and on your SSH machines use it."}</DialogDescription>
      </DialogHeader>

      {phase.at === "notice" && <div className="grid gap-4" data-notice="">
        <ul className="grid list-disc gap-2 pl-4 text-sm">{NOTICE.map(line => <li key={line}>{line}</li>)}</ul>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={dismiss}>Cancel</Button>
          <Button type="button" onClick={confirmNotice}>I understand, continue</Button>
        </DialogFooter>
      </div>}

      {(phase.at === "form" || phase.at === "starting") && <form className="grid gap-4" noValidate onSubmit={event => {
        event.preventDefault();
        if (phase.at === "form") void start();
      }}>
        {!redo && <div className="grid gap-1.5">
          <Label htmlFor={ids + "-name"}>Name</Label>
          <Input ref={nameField} id={ids + "-name"} maxLength={60} autoComplete="off" value={label}
            aria-invalid={labelError ? true : undefined} aria-describedby={ids + (labelError ? "-name-error" : "-name-hint")}
            readOnly={phase.at === "starting"} onChange={e => { setLabel(e.target.value); setLabelError(""); }}/>
          {labelError ? <p id={ids + "-name-error"} className="flex items-start gap-1 text-xs text-destructive" data-field-error="">
            <Icon name="invalid" className="mt-px size-3.5 shrink-0"/>{labelError}</p>
            : <p id={ids + "-name-hint"} className="text-xs text-muted-foreground">For example, Personal Max. {teammate
              ? "The owner and teammates see this name, so leave out your email." : "Only you see it."}</p>}
        </div>}
        {error && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={dismiss}>Cancel</Button>
          <Button ref={startButton} type="submit" aria-disabled={phase.at === "starting" || undefined}
            className="aria-disabled:opacity-50">
            {phase.at === "starting" && <Icon name="loading" className="animate-spin motion-reduce:animate-none"/>}
            {phase.at === "starting" ? "Starting…" : "Start sign-in"}</Button>
        </DialogFooter>
      </form>}

      {phase.at === "waiting" && <div className="grid gap-4 text-sm">
        <div className="grid gap-1.5">
          <p>1. Sign in on Claude's page.</p>
          {primary ? <div><Button asChild size="sm">
            <a ref={link} href={primary} target="_blank" rel="noopener noreferrer" data-returns={loopback ? "here" : "code"}>
              <Icon name="browser"/>Open Claude sign-in</a>
          </Button></div>
            : phase.signin.badUrl ? <Alert role="alert" variant="destructive" data-bad-url=""><Icon name="warning"/><AlertDescription>{BAD_URL}</AlertDescription></Alert>
            : <p className="text-muted-foreground">Waiting for the sign-in link…</p>}
          {loopback && <p className="text-xs text-muted-foreground">When you finish, the sign-in completes here on its own.</p>}
        </div>
        <form className="grid gap-1.5" noValidate onSubmit={event => { event.preventDefault(); void submitCode(); }}>
          {loopback ? <p>2. Signing in on another device, or Claude shows a code? <a href={phase.signin.url} target="_blank"
            rel="noopener noreferrer" className="underline underline-offset-2" data-returns="code">Get a code instead</a>, then paste it here.</p>
            : <p>2. Claude shows a code when you finish. Paste it here.</p>}
          <Label htmlFor={ids + "-code"}>Paste code</Label>
          <div className="flex gap-2">
            <Input ref={codeField} id={ids + "-code"} name="code" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              aria-invalid={codeError ? true : undefined} aria-describedby={codeError ? ids + "-code-error" : undefined}
              onChange={() => { if (codeError) setCodeError(""); }}/>
            <Button type="submit" variant="outline" aria-disabled={sending || undefined} className="aria-disabled:opacity-50">
              {sending ? "Submitting…" : "Submit"}</Button>
          </div>
          {codeError && <p id={ids + "-code-error"} className="flex items-start gap-1 text-xs text-destructive" data-field-error="">
            <Icon name="invalid" className="mt-px size-3.5 shrink-0"/>{codeError}</p>}
        </form>
        <p role="status" className="flex items-center gap-2 text-muted-foreground">
          <Icon name="loading" className="animate-spin motion-reduce:animate-none"/>
          Waiting for you to finish signing in.{left > 0 ? " Expires in " + duration(left) + "." : ""}</p>
        {error && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{error}</AlertDescription></Alert>}
        <DialogFooter>
          <Button ref={cancelButton} type="button" variant="outline" aria-disabled={cancelling || undefined} className="aria-disabled:opacity-50"
            onClick={() => { if (!cancelling) void cancel(); }}>{cancelling ? "Cancelling…" : "Cancel sign-in"}</Button>
        </DialogFooter>
      </div>}

      {phase.at === "ended" && <div className="grid gap-4">
        <Alert role="alert" variant={phase.signin.state === "failed" ? "destructive" : "default"} data-ended={phase.signin.state}>
          <Icon name={phase.signin.state === "failed" ? "failed" : "cancelled"}/><AlertDescription>{phase.text ?? endedText(phase.signin)}</AlertDescription>
        </Alert>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={dismiss}>Close</Button>
          <Button ref={again} type="button" onClick={tryAgain}>Try again</Button>
        </DialogFooter>
      </div>}

      {phase.at === "unavailable" && <div className="grid gap-4">
        <Alert role="alert" variant="destructive" data-unavailable=""><Icon name="problem"/><AlertDescription>{phase.text}</AlertDescription></Alert>
        <DialogFooter><Button ref={closeButton} type="button" variant="outline" onClick={dismiss}>Close</Button></DialogFooter>
      </div>}
    </DialogContent>
  </Dialog>;
}
