"use client";

// Settings → Remote access (#1937, contract #1770 v1.3). LOCAL and owner-only: mounted from page.tsx's
// owner Settings view, never from settings.tsx (member.tsx and the hosted bundle import that). The owner
// turns the connector on, approves the one sign-in the website asked for (email, workspace and code
// shown first) and can revoke it. Every value comes from the bridge's remote-* ops; nothing is cached.
// "Run the relay on this Mac" (task 332) is `lm remote local start|stop` as a switch and a form.
import { Icon } from "@/components/icons";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { hosted, rpc } from "../lib/client";
import type { ConnectorStatus, LocalRelayForm, LocalRelayView, OwnerState, PendingRequest } from "../lib/remote-local";
import { Confirm } from "./ui";

export const pollMs = 5000;
const spinner = <Icon name="loading" className="size-4 animate-spin motion-reduce:animate-none"/>;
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
  const [relay, setRelay] = useState<LocalRelayView>();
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
      const [c, o, r] = await Promise.allSettled([
        rpc<ConnectorStatus>({ op: "remote-connector", project }, ctrl.signal),
        rpc<OwnerState>({ op: "remote-owner", project }, ctrl.signal),
        rpc<LocalRelayView>({ op: "remote-local", project }, ctrl.signal),
      ]);
      if (ctrl.signal.aborted) return;
      if (started === generation.current) {
        if (c.status === "fulfilled") setConnector(c.value);
        if (o.status === "fulfilled") setOwner(o.value);
        // The relay part shows only once its settings were read; a failure here also fails the two above.
        if (r.status === "fulfilled" && typeof r.value?.on === "boolean") setRelay(r.value);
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
  return <section id="remote-access" aria-labelledby={heading} className="mx-auto mt-6 flex w-full max-w-3xl flex-col gap-3 px-4 pb-6">
    <h2 id={heading} className="flex items-center gap-2 text-base font-semibold"><Icon name="remoteConnection"/>Remote access</h2>
    <div className="flex items-center gap-2">
      <Switch id={switchId} checked={checked} disabled={!connector || desired !== null} onCheckedChange={enabled => void toggle(enabled)}/>
      <Label htmlFor={switchId}>Turn on remote access for this Mac</Label>
      {desired !== null && <span role="status" className="flex items-center gap-1 text-sm text-muted-foreground">{spinner}
        {desired ? "Turning on…" : "Turning off…"}</span>}
    </div>
    <p ref={stateLine} tabIndex={-1} aria-live="polite" data-remote="state" className="text-sm outline-none">
      {connector ? connectorLine(connector) : loadError ? "Remote access status isn't available." : <span className="flex items-center gap-1">{spinner} Checking remote access…</span>}
    </p>
    {loadError && <Alert role="alert" variant="destructive" className="items-center gap-x-2 has-[>svg]:grid-cols-[auto_minmax(0,1fr)_auto]">
      <Icon name="connectionProblem"/><AlertDescription className="text-foreground">Remote access status couldn't be loaded. {loadError}</AlertDescription>
      <Button variant="outline" size="sm" onClick={refresh}><Icon name="retry"/>Retry</Button>
    </Alert>}
    {problem && <Alert role="alert" variant="destructive" className="items-center gap-x-2 has-[>svg]:grid-cols-[auto_minmax(0,1fr)_auto]">
      <Icon name="warning"/><AlertDescription className="text-foreground">{problem.text}</AlertDescription>
      <Button variant="outline" size="sm" disabled={busy || desired !== null} onClick={problem.retry}><Icon name="retry"/>Retry</Button>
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
    {relay && <RelayHere project={project} relay={relay} changed={next => { generation.current++; setProblem(null); setRelay(next); refresh(); }}/>}
  </section>;
}

const complete = (r: LocalRelayForm) => !!r.publicUrl && !!r.googleClientId && !!(r.workspaceDomain || r.ownerEmail);
const anywhere = (host: string) => host === "0.0.0.0" || host === "::";
export const forwardTo = (r: Pick<LocalRelayForm, "host" | "port">) =>
  "http://" + (anywhere(r.host) ? "127.0.0.1" : r.host.includes(":") ? "[" + r.host + "]" : r.host) + ":" + r.port;

// The relay and the website on this Mac, behind an https address the owner runs themselves. On with settings
// already saved starts at once; without them the form opens first.
function RelayHere({ project, relay, changed }: { project: string; relay: LocalRelayView; changed: (next: LocalRelayView) => void }) {
  const [draft, setDraft] = useState<LocalRelayForm | null>(null);
  const [saving, setSaving] = useState<"on" | "off" | null>(null);
  const [problem, setProblem] = useState("");
  const id = useId(), firstField = useRef<HTMLInputElement>(null);
  const editing = draft !== null;
  useEffect(() => { if (editing) firstField.current?.focus(); }, [editing]);

  async function save(settings: LocalRelayForm | null) {
    setSaving(settings ? "on" : "off"); setProblem("");
    try {
      const { publicUrl, host, port, googleClientId, workspaceDomain, ownerEmail } = settings ?? relay;
      changed(await rpc<LocalRelayView>({ op: "remote-local-set", project, enabled: !!settings,
        ...(settings ? { publicUrl, host, port, googleClientId, workspaceDomain, ownerEmail } : {}) }));
      setDraft(null);
    } catch (e) { setProblem(message(e)); }
    finally { setSaving(null); }
  }
  function toggle(on: boolean) {
    setProblem("");
    if (!on && !relay.on) setDraft(null);
    else if (!on) void save(null);
    else if (complete(relay)) void save(relay);
    else setDraft(relay);
  }
  const field = (name: "publicUrl" | "googleClientId" | "workspaceDomain" | "ownerEmail" | "host", label: string, hint: string,
    input: React.ComponentProps<typeof Input> = {}) => <div className="grid gap-1.5">
    <Label htmlFor={id + name}>{label}</Label>
    <Input id={id + name} name={name} value={draft![name]} autoComplete="off" spellCheck={false} maxLength={320} aria-describedby={id + name + "-hint"}
      onChange={e => setDraft(d => d && { ...d, [name]: e.target.value })} {...input}/>
    <p id={id + name + "-hint"} className="text-xs text-muted-foreground">{hint}</p>
  </div>;

  return <div role="group" aria-labelledby={id + "label"} data-remote="relay" className="mt-3 flex flex-col gap-3 border-t border-border pt-4">
    <div className="flex items-center gap-2">
      <Switch id={id + "switch"} aria-describedby={id + "about"} disabled={saving !== null}
        checked={saving ? saving === "on" : relay.on || editing} onCheckedChange={toggle}/>
      <Label id={id + "label"} htmlFor={id + "switch"}>Run the relay on this Mac</Label>
      {saving && <span role="status" className="flex items-center gap-1 text-sm text-muted-foreground">{spinner} {saving === "on" ? "Starting…" : "Stopping…"}</span>}
    </div>
    <p id={id + "about"} className="text-sm text-muted-foreground">
      The website and its relay run here, behind your own https address. Any reverse proxy or tunnel works. Switching this off goes back to the relay you used before.</p>
    {relay.on && !editing && <>
      <div data-remote="relay-details" className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
        <span className="text-muted-foreground">Address</span><span className="min-w-0 break-words"><a className="underline underline-offset-2" href={relay.publicUrl} target="_blank" rel="noreferrer">{relay.publicUrl}</a></span>
        <span className="text-muted-foreground">Forward it to</span><span className="min-w-0 break-words"><code className="font-mono">{forwardTo(relay)}</code></span>
        <span className="text-muted-foreground">Google origin</span><span className="min-w-0 break-words"><code className="font-mono">{relay.publicUrl}</code>, in your OAuth client's Authorized JavaScript origins</span>
        <span className="text-muted-foreground">Who can sign in</span><span className="min-w-0 break-words">{relay.workspaceDomain ? "Google accounts of " + relay.workspaceDomain : relay.ownerEmail + " and your teammates"}</span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" disabled={saving !== null} onClick={() => setDraft(relay)}>Change relay settings</Button>
        <p className="text-sm text-muted-foreground">To test the address, run <code className="font-mono">lm remote local status</code>.</p>
      </div>
    </>}
    {draft && <form aria-label="Relay settings" className="grid gap-4" onSubmit={e => { e.preventDefault(); void save(draft); }}>
      {field("publicUrl", "Public https address", "The address your reverse proxy or tunnel serves.", { ref: firstField, type: "url", required: true, placeholder: "https://lm.example.com" })}
      {field("googleClientId", "Google OAuth client ID", "A client of type Web application, with the address above as an authorized JavaScript origin.",
        { required: true, placeholder: "….apps.googleusercontent.com" })}
      {field("workspaceDomain", "Google Workspace domain (optional)", "Leave it empty to admit only you and your teammates, with any Google account.", { placeholder: "example.com" })}
      {!draft.workspaceDomain.trim() && field("ownerEmail", "Your Google account", "The account that may ask for owner access. You approve it on this screen.",
        { type: "email", required: true })}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={id + "port"}>Port</Label>
          <Input id={id + "port"} name="port" type="number" min={1} max={65535} required value={draft.port || ""} aria-describedby={id + "port-hint"}
            onChange={e => setDraft(d => d && { ...d, port: Number(e.target.value) })}/>
          <p id={id + "port-hint"} className="text-xs text-muted-foreground">Your reverse proxy or tunnel forwards here.</p>
        </div>
        {field("host", "Listen on", "127.0.0.1, unless the proxy runs on another machine.", { required: true })}
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving !== null}>{relay.on ? "Save and restart" : "Start relay"}</Button>
        <Button type="button" variant="outline" size="sm" disabled={saving !== null} onClick={() => { setDraft(null); setProblem(""); }}>Cancel</Button>
      </div>
    </form>}
    {problem && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription className="text-foreground">{problem}</AlertDescription></Alert>}
  </div>;
}
