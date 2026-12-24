// Hosted entry: Google sign-in around the factory UI itself. After sign-in the relay's workspace
// is asked {op:"session"} (#1770 contract v1):
//   owner                    → the real app (app/page.tsx's default export), the same code as on the Mac
//   member                   → the same app in its teammate view, when this Mac's LM serves teammates' chats
//   anything else (an older relay's or connector's answer) → the member view with Settings and the Queue only
//   signed-out, owner "none" → the enrollment code form for teammates, and "Request owner access to
//                              <workspace>" (explicit) for the Mac's owner, then the pending page
//   owner "pending" / 202 / 403 owner_binding_pending → "Approve on your Mac … Code <check>.", the expiry,
//                              Check again, re-asked every 5 s while visible
//   429                      → "Too many requests are waiting on this Mac", with Retry
//   offline / 5xx            → "Can't reach your Mac right now", with Retry; the sign-in is kept
//   401                      → the sign-in screen (./auth.ts clears the kept token)
// A program that signs in to LM's MCP address opens this page with its request (#connect=…, task 886). The same
// sign-in and gate come first, then its one screen (app/connect.tsx) in place of the app.
// Only components, parsers and decoders come from the UI source root given at build time; the
// transport is ./transport.ts (bundle-hosted aliases lib/transport to it).
import "@mantine/core/styles.layer.css";
import "@factory-ui/app/globals.css";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { UIProvider, LoxomiMark, Button } from "@factory-ui/app/ui";
import { Alert, AlertDescription } from "@factory-ui/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@factory-ui/components/ui/select";
// The hosted CSS scans the UI root, not this file: keep Tailwind classes in app/member.tsx (Pending).
import { MemberHome, Pending, SignIn as Enroll } from "@factory-ui/app/member";
import Connect, { connectRequest } from "@factory-ui/app/connect";
import Page from "@factory-ui/app/page";
import { forgetChoices } from "@factory-ui/lib/remember";
import { call, config, expiresAt, HostError, OFFLINE, onAuth, renewing, setRenewer, setToken, token } from "./auth";
import { account, choose, identify, onOwnerLost } from "./transport";

// Role and Factory membership come from the host inside Settings, not from the relay.
type Workspace = { id: string; name: string; online: boolean };
type Me = { email: string; workspaces: Workspace[] };
type Gis = { accounts: { id: {
  initialize(o: Record<string, unknown>): void; renderButton(el: HTMLElement, o: Record<string, unknown>): void;
  prompt(): void; disableAutoSelect(): void;
} } };

const problemOf = (e: unknown) => (e as Error).message || "Something went wrong.";
const temporary = (e: unknown) => e instanceof HostError && (e.status === 0 || e.status === 429 || e.status >= 500);
function Notice({ children, retry }: { children: string; retry?: () => void }) {
  return <div className="resources signIn stack">
    <Alert role="alert"><AlertDescription>{children}</AlertDescription></Alert>
    {retry && <Button onClick={retry}>Retry</Button>}
  </div>;
}

// Google Identity Services, initialised once. auto_select lets a kept Google session renew the
// token silently; Sign out calls disableAutoSelect, so there's no automatic re-entry after it.
let gisReady = false;
function gis() {
  const id = (globalThis as { google?: Gis }).google?.accounts?.id, cfg = config();
  if (!id || !cfg) return;
  if (!gisReady) {
    id.initialize({ client_id: cfg.clientId, ...(cfg.domain ? { hd: cfg.domain } : {}), auto_select: true, use_fedcm_for_prompt: true,
      callback: (r: { credential?: string }) => { if (r.credential) setToken(r.credential); } });
    gisReady = true;
  }
  return id;
}

setRenewer(() => gis()?.prompt());

const program = connectRequest();

function SignIn({ problem }: { problem: string }) {
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const init = () => {
      const id = gis();
      if (!id || !slot.current) { timer = setTimeout(init, 200); return; }
      id.renderButton(slot.current, { theme: "outline", size: "large", text: "signin_with" });
      // A kept sign-in that expired: try the silent renewal first; the button stays as the fallback.
      if (renewing) id.prompt();
    };
    init();
    return () => clearTimeout(timer);
  }, []);
  return <div className="resources signIn stack">
    {renewing && <Pending>Reconnecting…</Pending>}
    {program && <p>A program asks to connect to LM. Sign in to choose what it may reach.</p>}
    <p>Sign in with your {config()?.domain || "Google"} account. Only members a Factory admin invited can continue.</p>
    <div ref={slot}/>
    {problem && <Alert role="alert"><AlertDescription>{problem}</AlertDescription></Alert>}
  </div>;
}

// Settings and Queue for one workspace, preceded by the one-time enrollment form when the host
// hasn't bound this Google identity yet (connector answers enrollment_required).
function MemberView({ ws, joined }: { ws: Workspace; joined: () => void }) {
  const [state, setState] = useState<"checking" | "enroll" | "ready">("checking");
  const [problem, setProblem] = useState("");
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    call("/v1/factory", { op: "factories", project: ws.id })
      .then(() => live && setState("ready"))
      .catch(e => {
        if (!live) return;
        if (e instanceof HostError && e.code === "enrollment_required") setState("enroll");
        else { setProblem(problemOf(e)); setState("ready"); }
      });
    return () => { live = false; };
  }, [ws.id, round]);
  if (state === "checking") return <Pending>Checking your membership…</Pending>;
  if (state === "enroll") return <div className="resources"><Enroll project={{ id: ws.id, name: ws.name }} done={() => { setRound(n => n + 1); joined(); }}/></div>;
  return <>{problem && <Alert role="alert"><AlertDescription>{problem}</AlertDescription></Alert>}
    <MemberHome key={ws.id} project={ws.id} workspace={ws.name}/></>;
}

type Pend = { text: string; check?: string; expiresAt?: number };
type Gate = { kind: "checking" } | { kind: "owner" } | { kind: "member"; chats?: boolean } | { kind: "request" } | ({ kind: "pending" } & Pend)
  | { kind: "down"; text: string };
type SessionAnswer = { mode?: string; reason?: string; owner?: string; expiresAt?: unknown };

const APPROVE = "Approve on your Mac: Settings → Remote access.";
const BUSY = "Too many requests are waiting on this Mac. Try again in a few minutes.";
const when = (v: unknown) => typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : typeof v === "string" && Date.parse(v) ? Date.parse(v) : undefined;
function pend(text: string, r?: Record<string, unknown>, before?: Pend): Pend {
  const check = typeof r?.check === "string" && /^[\x21-\x7e]{1,32}$/.test(r.check) ? r.check : before?.check;
  const expiresAt = when(r?.expiresAt) ?? before?.expiresAt;
  return { text: check && text === APPROVE ? APPROVE + " Code " + check + "." : text, ...(check ? { check } : {}), ...(expiresAt ? { expiresAt } : {}) };
}

// Which app this Google identity gets in this workspace, decided by the connector's `session` answer
// (contract v1.3, #1770 r42). Nothing is requested automatically: an unbound identity asks for owner
// access with a button. Older relays and connectors keep answering as before (member, 403
// owner_binding_pending, signed-out or an op refusal), and each of those still renders.
function useGate(ws: Workspace | undefined, round: number) {
  const [gate, setGate] = useState<Gate>({ kind: "checking" });
  const [ask, setAsk] = useState(0);
  const quiet = useRef(false);
  useEffect(() => {
    if (!ws) return;
    let live = true;
    choose(ws, null);
    if (!quiet.current) setGate({ kind: "checking" });
    quiet.current = false;
    // A paired teammate gets the whole app where the Mac's LM answers a teammate's directory; an older one refuses it.
    const asMember = () => {
      choose(ws, "member");
      call("/v1/factory", { op: "directory", project: ws.id }).then(() => true, (e: unknown) => temporary(e) ? e : false)
        .then(chats => { if (live) setGate(typeof chats === "boolean" ? { kind: "member", chats } : { kind: "down", text: problemOf(chats) }); });
    };
    call<SessionAnswer>("/v1/factory", { op: "session", project: ws.id }).then(r => {
      if (!live) return;
      if (r?.mode === "owner") { choose(ws, "owner"); setGate({ kind: "owner" }); }
      else if (r?.mode === "signed-out" && r.owner === "pending")
        setGate(g => ({ kind: "pending", ...pend(APPROVE, r, g.kind === "pending" ? g : undefined) }));
      else if (r?.mode === "signed-out" && (r.owner === "none" || r.reason === "enrollment_required")) setGate({ kind: "request" });
      else if (r?.mode === "member") asMember();
      else { choose(ws, "member"); setGate({ kind: "member" }); }
    }).catch(e => {
      if (!live || (e instanceof HostError && e.status === 401)) return;
      if (e instanceof HostError && e.code === "owner_binding_pending")
        setGate(g => ({ kind: "pending", ...pend(problemOf(e), e.data, g.kind === "pending" ? g : undefined) }));
      else if (e instanceof HostError && e.status === 429) setGate({ kind: "down", text: BUSY });
      else if (temporary(e)) setGate({ kind: "down", text: problemOf(e) });
      else { choose(ws, "member"); setGate({ kind: "member" }); }
    });
    return () => { live = false; };
  }, [ws?.id, round, ask]);
  // While approval is pending, re-ask every 5 s when the tab is visible (no "Checking…" flash).
  useEffect(() => {
    if (gate.kind !== "pending") return;
    const timer = setInterval(() => { if (!document.hidden) { quiet.current = true; setAsk(n => n + 1); } }, 5000);
    return () => clearInterval(timer);
  }, [gate.kind]);
  return { gate, setGate, recheck: () => { quiet.current = true; setAsk(n => n + 1); } };
}

// owner:"none": this Google account isn't paired. A teammate enters the code an admin gave them; the Mac's owner
// asks for owner access instead and approves it on the Mac.
function Join({ me, ws, done, joined }: { me: Me; ws: Workspace; done: (p: Pend) => void; joined: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const request = () => {
    setBusy(true); setProblem("");
    call<Record<string, unknown>>("/v1/factory", { op: "owner-request", project: ws.id })
      .then(r => done(pend(APPROVE, r)))
      .catch(e => {
        if (e instanceof HostError && e.status === 401) return;
        if (e instanceof HostError && e.code === "owner_binding_pending") done(pend(problemOf(e), e.data));
        else if (e instanceof HostError && e.status === 429) setProblem(BUSY);
        else setProblem(temporary(e) ? problemOf(e) : "Owner access isn't available yet on this connection.");
      })
      .finally(() => setBusy(false));
  };
  return <div className="resources signIn stack">
    <p>Signed in as {me.email}.</p>
    <Enroll project={{ id: ws.id, name: ws.name }} done={joined}/>
    <p>Is this your own Mac? Ask for owner access, then approve it there.</p>
    <Button onClick={request} disabled={busy}>{"Request owner access to " + ws.name}</Button>
    {problem && <Alert role="alert"><AlertDescription>{problem}</AlertDescription></Alert>}
  </div>;
}

function Approval({ me, gate, recheck, expired }: { me: Me; gate: Pend; recheck: () => void; expired: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  const left = gate.expiresAt ? Math.ceil((gate.expiresAt - now) / 60_000) : undefined;
  useEffect(() => { if (left !== undefined && left <= 0) expired(); }, [left]);
  return <div className="resources signIn stack">
    <p>Signed in as {me.email}.</p>
    <Alert role="status"><AlertDescription>{gate.text}</AlertDescription></Alert>
    {left !== undefined && left > 0 && <p>{"This request expires in " + left + " min."}</p>}
    <Button onClick={recheck}>Check again</Button>
  </div>;
}

function App() {
  const [signedIn, setSignedIn] = useState(() => !!token());
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState("");
  const [down, setDown] = useState("");
  const [chosen, setChosen] = useState("");
  const [round, setRound] = useState(0);
  // A sign-in that ends (sign out, 401, a renewal that failed) also forgets the tab's saved workspace
  // and chat, so the next sign-in starts from the defaults.
  useEffect(() => onAuth(ok => { setSignedIn(ok); if (!ok) { setMe(null); setDown(""); identify(""); forgetChoices(); } }), []);
  // Owner access ended mid-session (revoked, or a reconnect that isn't owner): back to the gate, and
  // the saved workspace and chat go too, so nothing of the old chat shows again if access returns.
  useEffect(() => onOwnerLost(() => { forgetChoices(); setRound(n => n + 1); }), []);
  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    setDown("");
    call<Me>("/v1/session").then(m => { if (live) { identify(m.email); setMe(m); setProblem(""); } })
      .catch(e => {
        if (!live || (e instanceof HostError && e.status === 401)) return;
        // A temporary failure keeps the sign-in; anything else is a refusal to sign in.
        if (temporary(e)) setDown(problemOf(e));
        else { setProblem(problemOf(e)); setToken(null); }
      });
    return () => { live = false; };
  }, [signedIn, round]);
  // Renew the ID token shortly before it expires, while the app is open (GIS decides if it can).
  useEffect(() => {
    const t = signedIn ? token() : null;
    if (!t) return;
    const timer = setTimeout(() => gis()?.prompt(), Math.max(0, expiresAt(t) - Date.now() - 120_000));
    return () => clearTimeout(timer);
  }, [signedIn, me]);
  const ws = me?.workspaces.find(f => f.id === chosen) ?? me?.workspaces[0];
  const { gate, setGate, recheck } = useGate(ws?.online ? ws : undefined, round);
  if (!config()) return <Alert role="alert"><AlertDescription>This deployment is not configured.</AlertDescription></Alert>;
  const retry = () => setRound(n => n + 1);
  // Unreachable (offline, the relay swap gap, the Mac asleep): keep the sign-in and re-check every
  // 15 s while the tab is visible, as well as on Retry.
  const unreachable = signedIn && (!!down || (!!me && !!ws && !ws.online) || gate.kind === "down");
  useEffect(() => {
    if (!unreachable) return;
    const timer = setInterval(() => { if (!document.hidden) setRound(n => n + 1); }, 15_000);
    return () => clearInterval(timer);
  }, [unreachable]);
  const asked = !!program && (gate.kind === "owner" || gate.kind === "member");
  // The owner gets the real app, full screen, exactly as on the Mac.
  if (signedIn && me && ws?.online && !asked && (gate.kind === "owner" || gate.kind === "member" && gate.chats)) return <Page/>;
  return <div className="memberShell">
    <header className="bar">
      <LoxomiMark size={28}/>
      <div className="identity"><h1>Factory</h1>
        <div className="subtitle">{me ? "Signed in as " + me.email : signedIn ? "Reconnecting…" : "Not signed in"}</div></div>
      {me && me.workspaces.length > 1 && !asked && <Select value={ws?.id ?? ""} onValueChange={v => { if (v) setChosen(v); }}>
        <SelectTrigger aria-label="Workspace"><SelectValue/></SelectTrigger>
        <SelectContent>{me.workspaces.map(f => <SelectItem key={f.id} value={f.id}>{f.name + (f.online ? "" : " (offline)")}</SelectItem>)}</SelectContent>
      </Select>}
      {signedIn && <Button onClick={account.signOut}>Sign out</Button>}
    </header>
    <main className="scroll">
      {!signedIn ? <SignIn problem={problem}/>
        : down ? <Notice retry={retry}>{down}</Notice>
        : !me ? <Pending>Reconnecting…</Pending>
        : !ws ? <Notice>No workspace is connected to this deployment.</Notice>
        : !ws.online ? <Notice retry={retry}>{OFFLINE}</Notice>
        : gate.kind === "checking" ? <Pending>Checking your access…</Pending>
        : gate.kind === "request" ? <Join me={me} ws={ws} done={p => setGate({ kind: "pending", ...p })} joined={retry}/>
        : gate.kind === "pending" ? <Approval me={me} gate={gate} recheck={recheck} expired={() => setGate({ kind: "request" })}/>
        : gate.kind === "down" ? <Notice retry={retry}>{gate.text}</Notice>
        : asked ? <Connect key={ws.id} request={program!} project={ws} owner={gate.kind === "owner"} choose={setChosen} others={me.workspaces.filter(w => w.online && w.id !== ws.id)}/>
        : <MemberView key={ws.id} ws={ws} joined={retry}/>}
    </main>
  </div>;
}

createRoot(document.getElementById("root")!).render(<UIProvider><App/></UIProvider>);
