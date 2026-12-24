"use client";

import { Icon } from "@/components/icons";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button as UIButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Button, LoxomiMark, Picker } from "./ui";
import Settings, { hosted as hostedDefault } from "./settings";
import Tasks from "./tasks/tasks";
import { rpc } from "../lib/client";
import type { Project } from "../lib/protocol";
import { codeIn } from "../lib/team/invite";

// teams: this page is LM.app's, which can join a team (task 993).
export type SessionInfo = { mode: "owner"; teams?: true } | { mode: "member"; principal: string; project: string } | { mode: "signed-out"; reason?: string };

// A live status line with a spinner: signing out here, the membership check in the hosted entry.
export function Pending({ children }: { children: ReactNode }) {
  return <p role="status" className="flex items-center gap-2 text-muted-foreground">
    <Icon name="loading" className="animate-spin motion-reduce:animate-none"/>{children}</p>;
}

// The enrollment code field. It stays uncontrolled: showing the code only switches the input's
// type, so the typed value stays. The toggle's name stays "Show password" and aria-pressed carries
// the state (only the icon changes). A pointer press keeps focus in the field; a keyboard press
// leaves focus on the toggle. It remounts with the keyed form, hidden again.
function CodeField() {
  const id = useId();
  const [shown, setShown] = useState(false);
  return <div className="grid gap-1.5">
    <Label htmlFor={id}>Enrollment code<span aria-hidden="true" className="text-destructive"> *</span></Label>
    <div className="relative">
      <Input id={id} name="code" type={shown ? "text" : "password"} required autoComplete="one-time-code" spellCheck={false}
        className="h-9 pr-10"/>
      <UIButton type="button" variant="ghost" size="icon-sm" aria-controls={id} aria-pressed={shown}
        aria-label="Show password" title="Show password" onMouseDown={event => event.preventDefault()}
        onClick={() => setShown(value => !value)}
        className="absolute top-1/2 right-1 -translate-y-1/2 cursor-pointer text-muted-foreground">
        {shown ? <Icon name="hide"/> : <Icon name="show"/>}
      </UIButton>
    </div>
  </div>;
}

// Exchanges an enrollment code on the server. The code isn't kept after submit.
// Hosted, this is the one-time bind after Google sign-in; the relay maps "sign-in" to its "enroll" op.
// The code lives only in an uncontrolled field: cleared on submit, reset per workspace, never stored.
const pairingErrors: Record<string, string> = {
  enrollment_invalid: "That code wasn't accepted. It may have been used or replaced by a newer one. Ask an admin for a new sign-in code.",
  enrollment_mismatch: "That code was issued to a different member. Check you're signed in to Google with the account the admin added.",
};
// project: absent in a browser that is nobody's yet. It isn't told which projects there are; the server finds the code's own.
type SignInProps = { project?: Pick<Project, "id" | "name">; reason?: string; hosted?: boolean };

// The sign-in form in one state: idle, submitting (busy) or refused (problem). SignIn owns the state.
export function SignInForm({ project, reason, hosted = hostedDefault, busy = false, problem = "", onSubmit }: SignInProps & {
  busy?: boolean; problem?: string; onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return <form key={project?.id} className="stack signIn" autoComplete="off" onSubmit={onSubmit}>
    <p>{reason ? reason + " " : ""}Use the enrollment code a Factory admin gave you{project && <> for <strong>{project.name}</strong></>}.
      {hosted ? " You enter it once, after Google sign-in. From then on your Google account acts only as you, never as the host owner."
        : " This browser then acts only as you, never as the host owner."}</p>
    <p><small>This is a Factory sign-in code from an admin. It isn't a ChatGPT device code, which you only ever enter on OpenAI's own page.</small></p>
    <CodeField/>
    {problem && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{problem}</AlertDescription></Alert>}
    <Button type="submit" kind="primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
  </form>;
}

export function SignIn({ project, done, reason, hosted = hostedDefault }: SignInProps & { done: () => void }) {
  const [problem, setProblem] = useState("");
  useEffect(() => setProblem(""), [project?.id]);
  const [busy, setBusy] = useState(false);
  return <SignInForm project={project} reason={reason} hosted={hosted} busy={busy} problem={problem} onSubmit={async event => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("code") as HTMLInputElement;
    // The owner's message has one code for LM.app and for this form.
    const code = codeIn(field.value);
    field.value = "";
    if (!code) return;
    setBusy(true); setProblem("");
    try { await rpc({ op: "sign-in", ...(project ? { project: project.id } : {}), enrollmentToken: code }); done(); }
    catch (e) {
      const { status, code: reason } = e as { status?: number; code?: string };
      setProblem((reason && pairingErrors[reason]) || (status === 429 ? "Too many attempts. Wait a minute, then try again." : (e as Error).message));
    }
    finally { setBusy(false); }
  }}/>;
}

type MemberView = "settings" | "queue";
type MemberHomeProps = { project: string; workspace: string };

// One workspace's member home showing the chosen view. MemberHome owns the choice.
// Selection follows focus, as the native radios before it did: an arrow key (roving focus) selects
// the item it moves to, and Tab lands on the checked one. One view is always selected: pressing the
// active item again (Radix reports "") changes nothing.
export function MemberHomeView({ project, workspace, view, onView }: MemberHomeProps & { view: MemberView; onView: (view: MemberView) => void }) {
  return <div className="memberHome">
    <ToggleGroup type="single" variant="outline" spacing={0} aria-label="Member view" value={view}
      onValueChange={next => { if (next === "settings" || next === "queue") onView(next); }}>
      <ToggleGroupItem value="settings" className="cursor-pointer" onFocus={() => onView("settings")}><Icon name="settings"/>Settings</ToggleGroupItem>
      <ToggleGroupItem value="queue" className="cursor-pointer" onFocus={() => onView("queue")}><Icon name="queue"/>Queue</ToggleGroupItem>
    </ToggleGroup>
    {view === "settings" ? <Settings key={project} project={project} workspace={workspace} jobs/>
      : <Tasks key={project} project={project} member/>}
  </div>;
}

// What a signed-in member sees for one workspace: Factory settings or the shared queue.
// Hosted, main.tsx renders this same component.
export function MemberHome({ project, workspace }: MemberHomeProps) {
  const [view, setView] = useState<MemberView>("settings");
  return <MemberHomeView project={project} workspace={workspace} view={view} onView={setView}/>;
}

// A browser without the owner's key and without a teammate's sign-in: how to open LM here, and a teammate's own way in.
export function SignedOut({ reason, done }: { reason?: string; done: () => void }) {
  return <div className="memberShell">
    <header className="bar"><LoxomiMark size={28}/><div className="identity"><h1>LM</h1><div className="subtitle">Not signed in</div></div></header>
    <main className="scroll"><div className="resources">
      <Alert><Icon name="ownerNeeded"/><AlertDescription>{reason}</AlertDescription></Alert>
      <h2>Teammates</h2>
      <SignIn done={done}/>
    </div></main>
  </div>;
}

export default function MemberApp({ session, projects, refresh }: { session: SessionInfo; projects: Project[]; refresh: () => void }) {
  const [id, setId] = useState(session.mode === "member" ? session.project : projects[0]?.id ?? "");
  const project = projects.find(p => p.id === id) ?? projects[0];
  const [leaving, setLeaving] = useState(false);
  const signOut = async () => { setLeaving(true); try { await rpc({ op: "sign-out" }); } finally { setLeaving(false); refresh(); } };
  const signedIn = session.mode === "member" && session.project === project?.id;
  return <div className="memberShell">
    <header className="bar">
      <LoxomiMark size={28}/>
      <div className="identity"><h1>{signedIn ? "Factory" : "Member sign-in"}</h1>
        <div className="subtitle">{session.mode === "member" ? "Signed in as " + session.principal.replace(/^user:/, "") : "Not signed in"}</div></div>
      {projects.length > 1 && <Picker label="Workspace" value={project?.id ?? ""} onChange={setId} icon={<Icon name="folder"/>}
        options={projects.map(p => ({ value: p.id, label: p.name }))}/>}
      {session.mode === "member" && <Button onClick={signOut} disabled={leaving}><Icon name="signOut"/> Sign out</Button>}
    </header>
    <main className="scroll">
      {!project ? <p>No workspaces are configured.</p>
        : signedIn ? <MemberHome key={project.id} project={project.id} workspace={project.name}/>
        : session.mode === "member" ? <div className="resources"><Alert role="alert"><Icon name="noAccess"/><AlertDescription>You're signed in for another workspace.
            Sign out, then sign in here with this workspace's enrollment code.</AlertDescription></Alert></div>
        : <div className="resources"><SignIn project={project} done={refresh} reason={session.mode === "signed-out" ? session.reason : undefined}/></div>}
      {leaving && <Pending>Signing out…</Pending>}
    </main>
  </div>;
}
