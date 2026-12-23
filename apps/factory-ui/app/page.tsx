"use client";

import { Alert, Drawer, Select, Stack, TextInput, Textarea, Loader, Paper, Badge, Divider } from "@mantine/core";
import { Button, Confirm, Dialog, LoxomiMark, Picker, overlayActive } from "./ui";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SquarePen, Folder, Menu, X, RefreshCw, Settings2, FolderPlus, PanelRight, PanelLeft, Settings as Gear } from "lucide-react";
import { useAction, usePoll, type Act } from "../lib/client";
import { setChatScope } from "../lib/chat-memory";
import { savedChat, useChatChoice, useWorkspaceChoice } from "../lib/remember";
import type { Directory, Project, Worker } from "../lib/protocol";
import Conversation from "./conversation";
import Navigation from "./navigation";
import Settings from "./settings";
import Tasks from "./tasks/tasks";
import Monitors from "./monitors";
import Approvals from "./approvals";
import RemoteAccess from "./remote-access";
import { SidebarDirectory, viewAfter, type View } from "./sidebar-queue";
import MemberApp, { SignIn, type SessionInfo } from "./member";
import HostFooter from "./host-stats";

function WorkerForm({ worker, act, busy, close, error, project }: {
  worker?:Worker; act:Act; busy:boolean; close:()=>void; error:string; project:string;
}) {
  const [mode, setMode] = useState<string>(worker?.mode ?? "on-demand");
  return <Dialog title={worker ? "Configure " + worker.name : "Create agent"} close={close}>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      const fields = Object.fromEntries(new FormData(event.currentTarget));
      const profile = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ""));
      const saved = await act({ op:worker ? "configure" : "create", profile:{
        ...profile, ...(mode === "interval" ? {intervalMinutes:Number(fields.intervalMinutes)} : {}),
      } });
      if (saved) close();
    }}>
      <TextInput label="Name" name="name" required maxLength={40} readOnly={!!worker} defaultValue={worker?.name}
        pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*" placeholder="Lowercase letters, numbers and hyphens"/>
      {worker?.access !== "builtin" && <>
        <TextInput label="Description" defaultValue={worker?.description} name="description" maxLength={400} required/>
        <Textarea label="Instructions" description={worker ? "Leave blank to keep the current instructions." : undefined}
          name="instructions" rows={4} required={!worker} maxLength={32000} placeholder="Skill body without frontmatter or secrets"/>
      </>}
      {!worker && <Select label="Access" description="Fixed at creation" name="access" defaultValue="review" data={[
        {value:"review", label:"Review"}, {value:"coding", label:"Coding · project edits and local Git"},
      ]}/>}
      <Select label="Wake mode" name="mode" value={mode} onChange={value => { if (value) setMode(value); }} data={[
        {value:"on-demand", label:"On demand"}, {value:"webhook", label:"Webhook"},
        {value:"interval", label:"Scheduled"},
      ]}/>
      {mode === "interval" && <TextInput label="Minutes between checks" description="Scheduled checks use subscription quota."
        type="number" name="intervalMinutes" min={1} max={525600} defaultValue={worker?.intervalMinutes ?? 60} required/>}
      {error && <Alert>{error}</Alert>}
      <div className="dialogActions">
        <Button onClick={close}>Cancel</Button>
        <Button type="submit" kind="primary" disabled={busy}>{worker ? "Save changes" : "Create agent"}</Button>
      </div>
    </form>
    {worker && <Monitors project={project} agent={worker.name}/>}
  </Dialog>;
}

function Inspector({ worker:w, session, configure, act, disabled }: {
  worker?:Worker; session:string; configure:()=>void; act:Act; disabled:boolean;
}) {
  return <div className="inspect">
    <h2>{w ? "Agent details" : "Session details"}</h2>
    {w && <><div className="name">{w.name}</div><p>{w.description}</p></>}
    <Divider my="md"/>
    <dl>
      <dt>{w ? "Agent ID" : "Session ID"}</dt><dd><code>{session}</code></dd>
      {w && <><dt>Wake mode</dt><dd>{w.mode === "interval" ? "Every " + w.intervalMinutes + " min" : w.mode}</dd>
        <dt>Access</dt><dd><Badge variant="light" tt="none">{w.access}</Badge></dd>
        {w.defaultAccess && <><dt>New agents</dt><dd>{w.defaultAccess}</dd></>}
        {Object.entries(w.permissions ?? {}).map(([name, value]) =>
          <div className="pair" key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
        <dt>Queued</dt><dd>{w.queued}</dd><dt>Interrupted</dt><dd>{w.interrupted}</dd>
        <dt>Failed</dt><dd>{w.failed}</dd></>}
    </dl>
    <p>Host policy and approval rules apply to every request.</p>
    {w && <Stack gap="xs">
      <Button disabled={disabled} onClick={configure}><Settings2/> Configure agent</Button>
      <Confirm title={(w.paused ? "Resume " : "Pause ") + w.name + "?"}
        description={w.paused ? "The agent will be able to run again in this project." : "You can resume this agent from the details panel."}
        action={w.paused ? "Resume agent" : "Pause agent"} disabled={disabled}
        onConfirm={() => void act({op:"configure", profile:{name:w.name, paused:!w.paused}})}>
        {w.paused ? "Resume" : "Pause"} agent
      </Confirm>
    </Stack>}
  </div>;
}

function useNarrow(width:number) {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${width}px)`);
    const sync = () => setNarrow(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, [width]);
  return narrow;
}

// Owner path only. Switching marks this browser as a member browser with no owner fallback.
function MemberSwitch({ project, done }: { project:Project; done:()=>void }) {
  const [open, setOpen] = useState(false);
  return <div className="resources memberSwitch">
    <p>Teammates sign in here with their own enrollment code. After that this browser never uses owner access.
      To return to owner access, clear this site's cookies.</p>
    <Button onClick={() => setOpen(true)}>Sign in as a member</Button>
    {open && <Dialog title="Member sign-in" close={() => setOpen(false)}><SignIn project={project} done={done}/></Dialog>}
  </div>;
}

function Workspace({ project, projects, select, refreshSession }: {
  project:Project; projects:Project[]; select:(id:string)=>void; refreshSession:()=>void;
}) {
  const [selected, setSelected] = useChatChoice(project.id);
  const [menu, setMenu] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [details, setDetails] = useState(false);
  const [view, setView] = useState<View>("chat");
  const mobile = useNarrow(760);
  const overlay = useNarrow(1100);
  const menuButton = useRef<HTMLButtonElement>(null);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const navClose = useRef<HTMLButtonElement>(null);
  const detailsClose = useRef<HTMLButtonElement>(null);
  const toggleSidebar = () => {
    setCollapsed(!collapsed);
    requestAnimationFrame(() => (collapsed ? navClose : menuButton).current?.focus());
  };
  const [dialog, setDialog] = useState<"project" | "create" | Worker>();
  const { data, error, refresh } = usePoll<Directory>({ op:"directory", project:project.id }, 4500);
  const action = useAction({ project:project.id }, refresh);
  const disabled = !!error || !data || action.busy;
  const workers = data?.workers ?? [];
  const sessions = data?.sessions ?? [];
  const start = savedChat(project.id, sessions) ?? workers.find(w => w.name === "orchestrator")?.agentId ?? sessions[0]?.sessionId;
  const current = sessions.find(s => s.sessionId === (selected || start));
  const worker = workers.find(w => w.agentId === current?.sessionId);
  const navOpen = mobile && menu;
  const panelOpen = !!(details && current && view === "chat");
  const modalPanel = panelOpen && overlay;
  useEffect(() => {
    if (!mobile) setMenu(false);
    if (navOpen) navClose.current?.focus();
    else if (panelOpen) detailsClose.current?.focus();
  }, [mobile, navOpen, panelOpen]);
  const closeDrawer = useCallback(() => {
    const trigger = navOpen ? menuButton : detailsButton;
    setMenu(false);
    setDetails(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }, [navOpen]);
  useEffect(() => {
    if (dialog || !(navOpen || panelOpen)) return;
    // A click on drawer text can move focus to the document body.
    const onEscape = (event:KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || overlayActive()) return;
      event.preventDefault();
      closeDrawer();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [dialog, navOpen, panelOpen, closeDrawer]);
  const open = (id:string) => {
    if (navOpen) closeDrawer();
    setSelected(id);
    setDetails(false);
    setView(viewAfter.select());
    action.dismiss();
  };
  const openSettings = () => {
    if (navOpen) closeDrawer();
    setDetails(false);
    setView(viewAfter.open("settings"));
  };
  const openTasks = () => {
    if (navOpen) closeDrawer();
    setDetails(false);
    setView(viewAfter.open("tasks"));
  };
  const close = () => { setDialog(undefined); action.dismiss(); };
  const create = async () => {
    const res = await action.act({ op:"new" });
    if (res?.sessionId) open(res.sessionId);
  };
  const short = current?.sessionId.slice(-8);
  const notice = !dialog && action.feedback && <Alert className="notice" withCloseButton
    closeButtonLabel="Dismiss" onClose={action.dismiss} role={action.feedback.error ? "alert" : "status"}>
    {action.feedback.text}
  </Alert>;
  const header = (controls?:ReactNode, status?:ReactNode) => <>
    <header className="bar">
      {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
        title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
        onClick={mobile ? () => setMenu(true) : toggleSidebar}>{mobile ? <Menu/> : <PanelLeft/>}</Button>}
      <div className="identity">
        <h1 title={worker?.name ?? current?.sessionId}>
          {worker?.name ?? (short ? "Session " + short : project.name)}
        </h1>
        {current && <div className="subtitle">
          {(mobile || collapsed) && <span className="workspaceName" title={project.name}>{project.name}</span>}
          {status}
        </div>}
      </div>
      {controls}
      {current && <Button ref={detailsButton} kind="icon" className="detailsButton" aria-label={worker ? "Agent details" : "Session details"}
        title={worker ? "Agent details" : "Session details"} aria-expanded={panelOpen}
        onClick={() => setDetails(!details)}><PanelRight/></Button>}
    </header>
    {error && current && <Alert className="notice error">{error} Reconnecting… <Button onClick={refresh}>Retry</Button></Alert>}
    {!navOpen && !modalPanel && notice}
    {worker?.name === "orchestrator" && <Approvals project={project.id}/>}
  </>;
  const sidebar = <aside id="navigation" aria-label="Workspace navigation" hidden={!mobile && collapsed} className="rail">
      <div className="brand"><LoxomiMark size={32}/>Loxomi
        <Button ref={navClose} kind="icon" aria-label="Close navigation" title="Close navigation"
          aria-controls="navigation" aria-expanded="true" onClick={mobile ? closeDrawer : toggleSidebar}>
          {mobile ? <X/> : <PanelLeft/>}
        </Button>
      </div>
      <div className="project">
        <Picker label="Workspace" value={project.id} onChange={select} icon={<Folder/>}
          options={projects.map(p => ({value:p.id, label:p.name}))}/>
        <Button aria-label="Add project" title="Add project" kind="icon" onClick={() => setDialog("project")}><FolderPlus/></Button>
      </div>
      <Button className="newSession" kind="subtle" disabled={disabled} onClick={create}><SquarePen/> New session</Button>
      {navOpen && notice}
      <SidebarDirectory view={view} openTasks={openTasks}>
      <Navigation data={data} open={open} current={view === "chat" ? current?.sessionId : undefined} disabled={disabled} offline={!!error}
        createAgent={() => { action.dismiss(); setDialog("create"); }}/>
      </SidebarDirectory>
      <Button className="newSession settingsLink" kind="subtle" aria-current={view === "settings" ? "page" : undefined}
        onClick={openSettings}><Gear/> Settings</Button>
      <HostFooter project={project.id} offline={!!error}/>
    </aside>;
  const inspector = details && current && <aside className="panel" aria-label="Details">
      <Button ref={detailsClose} aria-label="Close details" kind="icon" onClick={closeDrawer}><X/></Button>
      {modalPanel && notice}
      <Inspector worker={worker} session={current.sessionId} act={action.act} disabled={disabled}
        configure={() => { action.dismiss(); setDialog(worker); }}/>
    </aside>;
  return <div className="shell">
    {mobile ? <Drawer opened={navOpen} onClose={closeDrawer} closeOnEscape={false} trapFocus={!dialog}
      aria-label="Workspace navigation">{sidebar}</Drawer> : sidebar}
    <main inert={navOpen || modalPanel}>
      {view === "settings" ? <>
        <header className="bar">
          {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
            title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
            onClick={mobile ? () => setMenu(true) : toggleSidebar}>{mobile ? <Menu/> : <PanelLeft/>}</Button>}
          <div className="identity"><h1>Settings</h1><div className="subtitle">{project.name}</div></div>
          <Button kind="icon" aria-label="Close settings" title="Close settings" onClick={() => setView(viewAfter.close())}><X/></Button>
        </header>
        <div className="scroll"><Settings key={project.id} project={project.id} workspace={project.name}/>
          <RemoteAccess key={"remote-" + project.id} project={project.id} workspace={project.name}/>
          <MemberSwitch project={project} done={refreshSession}/></div>
      </> : view === "tasks" ? <>
        <header className="bar">
          {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
            title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
            onClick={mobile ? () => setMenu(true) : toggleSidebar}>{mobile ? <Menu/> : <PanelLeft/>}</Button>}
          <div className="identity"><h1>Queue</h1><div className="subtitle">{project.name}</div></div>
          <Button kind="icon" aria-label="Close queue" title="Close queue" onClick={() => setView(viewAfter.close())}><X/></Button>
        </header>
        <div className="scroll"><Tasks key={project.id} project={project.id}/></div>
      </> : <>
      {!current && header()}
      {current ? <Conversation header={header} key={current.sessionId} project={project.id} session={current} worker={worker}
        offline={!!error} refresh={refresh}/> : <div className="empty workspaceEmpty">{!error && !data ? <Loader size="sm"/> : <LoxomiMark/>}
        <h2>{error ? "Host offline" : !data ? "Loading workspace…" : selected ? "Session unavailable" : "Start a new session"}</h2>
        {error && <>
          <p role="alert">{error}</p>
          <div className="actions">
            <Button kind="primary" onClick={refresh}><RefreshCw/> Retry</Button>
            <Button onClick={() => setDialog("project")}>Project setup</Button>
          </div>
        </>}
        {selected && data && <Button onClick={() => open("")}>Return to workspace</Button>}
        {data && !sessions.length && !error && <>
          <p>Ask a question or give Loxomi a task in {project.name}.</p>
          <Button kind="primary" onClick={create} disabled={disabled}><SquarePen/> New session</Button>
        </>}</div>}
      </>}
    </main>
    {overlay ? <Drawer opened={modalPanel} position="right" onClose={closeDrawer} closeOnEscape={false}
      aria-label="Details" trapFocus={!dialog}>{inspector}</Drawer> : inspector}
    {dialog === "project" ? <Dialog title="Add a local project" close={close}>
      <Stack gap="md">
        <p>Run <code>lm agents start</code> in the project’s folder, then reload this page. The project is added to the list.</p>
        <Paper bg="gray.0" p="md">If you started this app without <code>lm web start</code>, add the project to <code>FACTORY_PROJECTS</code> in the app’s <code>.env.local</code> instead and restart the app.</Paper>
      </Stack>
    </Dialog> : dialog && <WorkerForm worker={dialog === "create" ? undefined : dialog} close={close}
      busy={disabled} act={action.act} error={action.feedback?.error ? action.feedback.text : ""} project={project.id}/>}
  </div>;
}

export default function Page() {
  const { data, error, refresh } = usePoll<Project[]>({ op:"projects" }, 0);
  const session = usePoll<SessionInfo>({ op:"session" }, 0);
  const [id, select] = useWorkspaceChoice(session.data);
  const project = data?.find(p => p.id === id) ?? data?.[0];
  if (!project || !data) return <div className="empty workspaceEmpty">{!error && !data ? <Loader size="sm"/> : <LoxomiMark/>}<h1>Loxomi Software Factory</h1>
    <p>{error || (data ? "Add a local workspace to FACTORY_PROJECTS." : "Loading projects…")}</p>
    {(data || error) && <Button onClick={refresh}>Reload projects</Button>}</div>;
  if (!session.data) return <div className="empty workspaceEmpty">{session.error ? <LoxomiMark/> : <Loader size="sm"/>}
    <p>{session.error || "Checking sign-in…"}</p>{session.error && <Button onClick={session.refresh}>Retry</Button>}</div>;
  // Chat memory (cached events, details, unsent drafts) belongs to one identity and project.
  // A different one, including signing out, forgets it before anything renders.
  const who = session.data;
  setChatScope(who.mode + "|" + (who.mode === "member" ? who.principal : "") + "|" + project.id);
  // The server decides the mode from its own session store. Member browsers never get owner surfaces.
  if (session.data.mode !== "owner") return <MemberApp session={session.data} projects={data} refresh={session.refresh}/>;
  return <Workspace key={project.id} project={project} projects={data} select={select} refreshSession={session.refresh}/>;
}
