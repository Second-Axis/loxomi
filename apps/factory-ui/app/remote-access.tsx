"use client";

// Settings → Remote access (#1937, contract #1770 v1.3). LOCAL and owner-only: mounted from page.tsx's
// owner Settings view, never from settings.tsx (member.tsx and the hosted bundle import that). The owner
// turns the connector on, approves the one sign-in the website asked for (email, workspace and code
// shown first) and can revoke it. Every value comes from the bridge's remote-* ops; nothing is cached.
import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { hosted, rpc } from "../lib/client";
import type { ConnectorStatus, OwnerState, PendingRequest } from "../lib/remote-local";
import { Confirm } from "./ui";

export const pollMs = 5000;
const spinner = <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none"/>;
export const changedText = "The request changed or expired. Check the email and workspace, and approve again.";

function clip(value: string, limit: number) {
  const plain = value.replace(/\s+/g, " ").trim().replace(/\.+$/, "");
  return plain.length > limit ? plain.slice(0, limit - 1) + "…" : plain;
}
// One plain sentence per connector state. The host's own detail sentence wins when it sends one
// (e.g. off with "This LM doesn't run the connector yet. Restart LM once to turn it on.").
export function connectorLine(c: ConnectorStatus) {
  const detail = clip(c.detail ?? "", 200);
  if (c.state === "error") return "Remote access hit a problem: " + (detail || "no details") + ".";
  if (detail) return detail + ".";
  if (!c.enabled && (c.state === "off" || c.state === "unknown")) return "Remote access is off.";
  switch (c.state) {
    case "off": return "Remote access is off.";
    case "starting": return "Connecting to the website…";
    case "connected": return "Connected. Sign in on the website with Google, then approve the request here.";
    case "cooldown": return "Can't stay connected right now. It retries in a few minutes.";
    case "replaced": return "Another connector is connected for this Mac.";
    case "restarting": return "Reconnecting to the website…";
    case "locked": return "Another Loxomi on this Mac is handling remote access.";
    // Live state lives in LM's supervisor; until it reports one, the file's enabled flag is all there is.
    case "unknown": return "Remote access is on. Status isn't available on this LM yet.";
    default: return "Remote access state: " + clip(c.state, 40) + ".";
  }
}
// Epoch seconds, epoch milliseconds or an ISO string.
export function instant(value: string | number) {
  return typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
}
export function age(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return minutes === 1 ? "1 minute" : minutes + " minutes";
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? "1 hour" : hours + " hours";
}
export const minutesLeft = (ms: number) => Math.max(1, Math.ceil(ms / 60000));
export const until = (ms: number) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(ms);

// The section polls only while the page is visible.
function useVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}
const message = (e: unknown) => (e as Error)?.message || "Something went wrong.";
type Problem = { text: string; retry: () => void };
type Focus = "bound" | "empty" | "changed" | "switch" | null;

type Props = { project: string; workspace: string; interval?: number };
// Local only. In a hosted build nothing renders, polls or calls the remote-* ops (the relay refuses them too).
export default function RemoteAccess(props: Props) {
  return hosted ? null : <RemoteAccessSection {...props}/>;
}

// interval: tests only; the screen polls every 5 s.
function RemoteAccessSection({ project, workspace, interval = pollMs }: Props) {
  const visible = useVisible();
  const [connector, setConnector] = useState<ConnectorStatus>();
  const [owner, setOwner] = useState<OwnerState>();
  const [loadError, setLoadError] = useState("");
  const [round, setRound] = useState(0);
  const [desired, setDesired] = useState<boolean | null>(null);
  const [approving, setApproving] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [changed, setChanged] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // A mutation bumps the generation, so a poll that started before it can't put older state back.
  const generation = useRef(0);
  const mounted = useRef(true);
  const focus = useRef<Focus>(null);
  const stateLine = useRef<HTMLParagraphElement>(null);
  const boundLine = useRef<HTMLParagraphElement>(null);
  const changedLine = useRef<HTMLParagraphElement>(null);
  const switchId = useId(), heading = useId();
  const refresh = useCallback(() => setRound(n => n + 1), []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    if (!visible) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function tick() {
      const started = generation.current;
      const [c, o] = await Promise.allSettled([
        rpc<ConnectorStatus>({ op: "remote-connector", project }, ctrl.signal),
        rpc<OwnerState>({ op: "remote-owner", project }, ctrl.signal),
      ]);
      if (ctrl.signal.aborted) return;
      if (started === generation.current) {
        if (c.status === "fulfilled") setConnector(c.value);
        if (o.status === "fulfilled") setOwner(o.value);
        const failed = [c, o].find(r => r.status === "rejected") as PromiseRejectedResult | undefined;
        setLoadError(failed ? message(failed.reason) : "");
        setNow(Date.now());
      }
      timer = setTimeout(tick, interval);
    }
    void tick();
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [project, visible, round, interval]);

  // Focus moves once the target line is on screen.
  useLayoutEffect(() => {
    const target = focus.current === "bound" ? boundLine.current : focus.current === "empty" ? stateLine.current
      : focus.current === "changed" ? changedLine.current
      : focus.current === "switch" ? document.getElementById(switchId) : null;
    if (target) { focus.current = null; target.focus(); }
  });

  async function toggle(enabled: boolean) {
    generation.current++;
    setDesired(enabled); setProblem(null);
    const hadFocus = document.activeElement?.id === switchId;
    try {
      const next = await rpc<ConnectorStatus>({ op: "remote-connector-set", project, enabled });
      if (mounted.current) setConnector(next);
    } catch (e) {
      if (mounted.current) setProblem({ text: (enabled ? "Remote access couldn't be turned on. " : "Remote access couldn't be turned off. ") + message(e),
        retry: () => void toggle(enabled) });
    } finally {
      if (mounted.current) {
        // The Switch goes back to the server's value; focus stays on it.
        setDesired(null);
        if (hadFocus) focus.current = "switch";
        refresh();
      }
    }
  }
  async function approve(item: PendingRequest) {
    generation.current++;
    setApproving(item.handle); setProblem(null); setChanged(false);
    try {
      const result = await rpc<{ binding: OwnerState["binding"] }>({ op: "remote-owner-approve", project,
        handle: item.handle, email: item.email, workspace: item.workspace });
      if (!mounted.current) return;
      setOwner(o => ({ binding: result.binding, pending: (o?.pending ?? []).filter(p => p.handle !== item.handle) }));
      focus.current = "bound";
    } catch (e) {
      if (!mounted.current) return;
      const code = (e as { code?: string }).code;
      if (code === "pending_changed" || code === "pending_expired") { setChanged(true); focus.current = "changed"; }
      else setProblem({ text: code === "busy" ? "Another approval is in progress. Try again." : "The sign-in wasn't approved. " + message(e),
        retry: () => void approve(item) });
    } finally {
      if (mounted.current) { setApproving(null); refresh(); }
    }
  }
  async function revoke() {
    generation.current++;
    setRevoking(true); setProblem(null); setChanged(false);
    try {
      await rpc({ op: "remote-owner-revoke", project });
      if (!mounted.current) return;
      setOwner(o => ({ binding: null, pending: o?.pending ?? [] }));
      focus.current = "empty";
    } catch (e) {
      if (mounted.current) setProblem({ text: "Website access wasn't revoked. " + message(e), retry: () => void revoke() });
    } finally {
      if (mounted.current) { setRevoking(false); refresh(); }
    }
  }

  const binding = owner?.binding && instant(owner.binding.expiresAt) > now ? owner.binding : null;
  const pending = (owner?.pending ?? []).filter(item => instant(item.expiresAt) > now);
  const busy = approving !== null || revoking;
  const checked = desired ?? connector?.enabled ?? false;
  const place = (item: PendingRequest) => item.workspace === project ? workspace : item.workspace;
  return <section aria-labelledby={heading} className="mx-auto mt-6 flex w-full max-w-3xl flex-col gap-3 px-4 pb-6">
    <h2 id={heading} className="text-base font-semibold">Remote access</h2>
    <div className="flex items-center gap-2">
      <Switch id={switchId} checked={checked} disabled={!connector || desired !== null} onCheckedChange={enabled => void toggle(enabled)}/>
      <Label htmlFor={switchId}>Turn on remote access for this Mac</Label>
      {desired !== null && <span role="status" className="flex items-center gap-1 text-sm text-muted-foreground">{spinner}
        {desired ? "Turning on…" : "Turning off…"}</span>}
    </div>
    <p ref={stateLine} tabIndex={-1} aria-live="polite" data-remote="state" className="text-sm outline-none">
      {connector ? connectorLine(connector) : loadError ? "Remote access status isn't available." : <span className="flex items-center gap-1">{spinner} Checking remote access…</span>}
    </p>
    {loadError && <Alert role="alert" variant="destructive" className="grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2">
      <AlertDescription className="text-foreground">Remote access status couldn't be loaded. {loadError}</AlertDescription>
      <Button variant="outline" size="sm" onClick={refresh}>Retry</Button>
    </Alert>}
    {problem && <Alert role="alert" variant="destructive" className="grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2">
      <AlertDescription className="text-foreground">{problem.text}</AlertDescription>
      <Button variant="outline" size="sm" disabled={busy || desired !== null} onClick={problem.retry}>Retry</Button>
    </Alert>}
    {changed && <Alert role="status">
      <AlertDescription><p ref={changedLine} tabIndex={-1} className="outline-none">{changedText}</p></AlertDescription>
    </Alert>}
    {pending.length > 0 && <ul aria-label="Sign-in requests" className="flex flex-col gap-3">
      {pending.map((item, n) => <li key={item.handle}>
        <Card className="py-4"><CardContent className="flex flex-col gap-2 px-4">
          <p id={heading + "-request-" + n}><strong>{item.email}</strong> asked for owner access to <strong>{place(item)}</strong> {age(now - instant(item.at))} ago.</p>
          {item.check && <p>Code <code className="font-mono font-semibold">{item.check}</code>. It should match the code on the website.</p>}
          <div className="flex items-center gap-3">
            <Button size="sm" disabled={busy} aria-describedby={heading + "-request-" + n} onClick={() => void approve(item)}>
              {approving === item.handle && spinner}Approve</Button>
            <p className="text-sm text-muted-foreground">Not you? Ignore it. It expires in {minutesLeft(instant(item.expiresAt) - now)} min.</p>
          </div>
        </CardContent></Card>
      </li>)}
    </ul>}
    {binding && <div className="flex flex-wrap items-center gap-3">
      <p ref={boundLine} tabIndex={-1} data-remote="bound" className="outline-none"><strong>{binding.email}</strong> can use this Mac's chats from the website until {until(instant(binding.expiresAt))}.</p>
      <Confirm title="Revoke website access?" description="The website loses owner access immediately, including open chats."
        action="Revoke" disabled={busy} onConfirm={() => void revoke()}>Revoke</Confirm>
    </div>}
  </section>;
}
