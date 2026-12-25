"use client";

import { Alert, Drawer, Select, Stack, TextInput, Textarea, Loader, Paper, Badge, Divider } from "@mantine/core";
import { Button, Confirm, Dialog, LoxomiMark, Picker, overlayActive } from "./ui";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Icon } from "@/components/icons";
import { about, chatName, jobLine, ownChat } from "../lib/activity";
import { account, rpc, useAction, usePoll, type Act } from "../lib/client";
import { setChatScope } from "../lib/chat-memory";
import { savedChat, useChatChoice, useWorkspaceChoice } from "../lib/remember";
import type { Directory, Project, Worker } from "../lib/protocol";
import { byMouse, leave, placeOf, PlacesContext, settle, type ChatWith, type Here, type Place, type Places } from "./chat-links";
import Conversation from "./conversation";
import Navigation from "./navigation";
import Settings, { type Tab } from "./settings";
import Tasks from "./tasks/tasks";
import MessageBoard, { useBoardFactories } from "./message-board/message-board";
import { useNeedsYou } from "./tasks/use-queue";
import Monitors from "./monitors";
import Approvals from "./approvals";
import OwnerAsks from "./owner-asks";
import RemoteAccess from "./remote-access";
import { SidebarDirectory, viewAfter, type View } from "./sidebar-queue";
import MemberApp, { SignedOut, SignIn, type SessionInfo } from "./member";
import HostFooter from "./host-stats";
import { LeaveTeam, projectChoices, TeamFooter, TeamGate, TeamLine, useLeaving } from "./team";

function WorkerForm({ worker, act, busy, close, error, project }: {
  worker?:Worker; act:Act; busy:boolean; close:()=>void; error:string; project:string;
}) {
  const [mode, setMode] = useState<string>(worker?.mode ?? "on-demand");
  return <Dialog title={worker ? "Configure " + chatName(worker) : "Create agent"} close={close}>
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

function Inspector({ worker:w, session, configure, act, disabled, member }: {
  worker?:Worker; session:string; configure:()=>void; act:Act; disabled:boolean; member:boolean;
}) {
  return <div className="inspect">
    <h2>{w ? "Agent details" : "Session details"}</h2>
    {w && <><div className="name">{chatName(w)}</div><p>{about(w)}</p></>}
    <Divider my="md"/>
    <dl>
      <dt>{w ? "Agent ID" : "Session ID"}</dt><dd><code>{session}</code></dd>
      {w?.general && <><dt>Worker ID</dt><dd><code>{w.name}</code></dd></>}
      {w && !member && <><dt>Wake mode</dt><dd>{w.mode === "interval" ? "Every " + w.intervalMinutes + " min" : w.mode}</dd>
        <dt>Access</dt><dd><Badge variant="light" tt="none">{w.access}</Badge></dd>
        {w.defaultAccess && <><dt>New agents</dt><dd>{w.defaultAccess}</dd></>}
        {Object.entries(w.permissions ?? {}).map(([name, value]) =>
          <div className="pair" key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
        <dt>Queued</dt><dd>{w.queued}</dd><dt>Interrupted</dt><dd>{w.interrupted}</dd>
        <dt>Failed</dt><dd>{w.failed}</dd></>}
    </dl>
    <p>{member ? "Your messages run on your own connected account. Approvals and agent settings are the owner's."
      : "Host policy and approval rules apply to every request."}</p>
    {w && !member && !w.ended && <Stack gap="xs">
      <Button disabled={disabled} onClick={configure}><Icon name="configure"/> Configure agent</Button>
      <Confirm title={(w.paused ? "Resume " : "Pause ") + chatName(w) + "?"}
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
      To return to owner access, run <code>lm web open</code> in a terminal on this Mac.</p>
    <Button onClick={() => setOpen(true)}>Sign in as a member</Button>
    {open && <Dialog title="Member sign-in" close={() => setOpen(false)}><SignIn project={project} done={done}/></Dialog>}
  </div>;
}

// Who this teammate is signed in as, and Sign out, where the owner sees the host's load.
function MemberFooter({ principal, signedOut }: { principal:string; signedOut:()=>void }) {
  const [leaving, setLeaving] = useState(false);
  const signOut = async () => {
    if (account) return account.signOut();
    setLeaving(true);
    try { await rpc({ op:"sign-out" }); } finally { setLeaving(false); signedOut(); }
  };
  const name = principal.replace(/^user:/, "");
  return <footer className="hostFooter memberFooter">
    <span title={name}>Signed in as {name}</span>
    <Button kind="icon" aria-label="Sign out" title="Sign out" disabled={leaving} onClick={() => void signOut()}><Icon name="signOut"/></Button>
  </footer>;
}

// member: a teammate's principal. They get the same workspace (agents, chats, the Queue, their own Settings) without
// the owner's controls. The bridge and the host refuse those for a teammate whatever this page shows.
// In LM.app a team's project (project.team) is the same view beside the person's own projects.
// teams: this page is LM.app's, which can join a team.
function Workspace({ project, projects, select, refreshSession, member, teams }: {
  project:Project; projects:Project[]; select:(id:string)=>void; refreshSession:()=>void; member?:string; teams?:boolean;
}) {
  const team = project.team && { ...project, team:project.team };
  const [selected, setSelected] = useChatChoice(project.id);
  const [menu, setMenu] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [details, setDetails] = useState(false);
  const [view, setView] = useState<View>("chat");
  // What a link, or Back, opens inside a view: a task in the Queue, a post, a chat's branch. n is new each time.
  const [inside, setInside] = useState<Here & { n:number }>();
  // Where Back leads after a link, by name, and the chat the sidebar scrolls to.
  const [back, setBack] = useState("");
  const [reveal, setReveal] = useState<{ id:string }>();
  const boards = useBoardFactories(project.id);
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
  const [leaving, setLeaving] = useLeaving();
  const { data, error, refresh } = usePoll<Directory>({ op:"directory", project:project.id }, 4500);
  const action = useAction({ project:project.id }, refresh);
  const needsYou = useNeedsYou(project.id);
  const disabled = !!error || !data || action.busy;
  const workers = data?.workers ?? [];
  const sessions = data?.sessions ?? [];
  const start = savedChat(project.id, sessions) ?? ownChat(workers)?.agentId ?? sessions[0]?.sessionId;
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
  const show = (to:Place) => {
    if (navOpen) closeDrawer();
    setDetails(false);
    if (to.chat !== undefined) { setSelected(to.chat); setReveal({ id:to.chat }); }
    setInside(prev => ({ stream:to.stream, task:to.task, board:to.board, n:(prev?.n ?? 0) + 1 }));
    setView(to.view);
    setBack(to.back ?? "");
    action.dismiss();
  };
  // typing: a mouse opened the chat, so what is typed next goes into its message box (task 1445).
  const open = (id:string, typing = false) => {
    const chat:Place = { project:project.id, view:"chat", chat:id };
    show(chat);
    setReveal(undefined);
    if (typing) settle(chat);
  };
  // A link moves the view and leaves an entry in the browser's history, so Back returns to where it was clicked.
  const go = (to:Pick<Place, "view" | "chat" | "task">, from?:HTMLElement, here?:Here) => {
    const at:Place = { project:project.id, view, ...(current ? { chat:current.sessionId } : {}), ...here, back };
    const next:Place = { ...to, project:project.id, back:view === "tasks" ? "Queue" : view === "board" ? "Message board"
      : worker ? chatName(worker) : "Session " + current?.sessionId.slice(-8) };
    if (to.view === "chat" && view === "chat" && to.chat === current?.sessionId) { setReveal({ id:to.chat! }); return settle(next); }
    leave(at, next, from);
    show(next);
    settle(next);
  };
  const chatOf = (agent:string) => workers.find(w => w.name === agent)?.agentId;
  const places:Places = {
    chatOf,
    nameOf: agent => workers.find(w => w.name === agent)?.label,
    chat: id => { const w = workers.find(w => w.agentId === id); return w && { name:chatName(w), agent:w.name }; },
    accounts: () => openSettings("accounts"),
    open: (to, from, here) => go(to.kind === "chat" ? { view:"chat", chat:to.id } : { view:"tasks", task:{ id:to.id } }, from, here),
  };
  const returned = useRef((_:Place) => {});
  returned.current = to => { if (to.project === project.id) { show(to); settle(to); } else select(to.project); };
  useEffect(() => {
    const onPop = (e:PopStateEvent) => { const to = placeOf(e.state); if (to) returned.current(to); };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  // A Queue card opens the chat of the agent that waits for the owner. The Queue knows it by name.
  const chatWith:ChatWith = name => {
    const chat = chatOf(name);
    return chat === undefined ? undefined : from => go({ view:"chat", chat }, from);
  };
  const [settingsTab, setSettingsTab] = useState<Tab>("accounts");
  const openSettings = (tab:Tab = "accounts") => {
    if (navOpen) closeDrawer();
    setDetails(false);
    setSettingsTab(tab);
    setView(viewAfter.open("settings"));
    setBack("");
  };
  const [queueHome, setQueueHome] = useState(0);
  const openTasks = () => {
    if (navOpen) closeDrawer();
    setDetails(false);
    setView(viewAfter.open("tasks"));
    setInside(undefined);
    setQueueHome(n => n + 1);
    setBack("");
  };
  const openBoard = () => {
    if (navOpen) closeDrawer();
    setDetails(false);
    setView(viewAfter.open("board"));
    setInside(undefined);
    setBack("");
  };
  const closeView = () => { setView(viewAfter.close()); setBack(""); };
  const close = () => { setDialog(undefined); action.dismiss(); };
  const create = async (event:MouseEvent) => {
    const typing = byMouse(event);
    const res = await action.act({ op:"new" });
    if (res?.sessionId) open(res.sessionId, typing);
  };
  const short = current?.sessionId.slice(-8);
  const notice = !dialog && action.feedback && <Alert className="notice" withCloseButton
    closeButtonLabel="Dismiss" onClose={action.dismiss} role={action.feedback.error ? "alert" : "status"}>
    {action.feedback.text}
  </Alert>;
  const backButton = back && <Button kind="icon" aria-label={"Back to " + back} title={"Back to " + back}
    onClick={() => history.back()}><Icon name="back"/></Button>;
  const header = (controls?:ReactNode, status?:ReactNode) => <>
    <header className="bar">
      {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
        title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
        onClick={mobile ? () => setMenu(true) : toggleSidebar}><Icon name={mobile ? "menu" : "sidebar"}/></Button>}
      {backButton}
      <div className="identity">
        <h1 title={worker ? [...new Set([chatName(worker), worker.name])].join(" \u00b7 ") : current?.sessionId}>
          {worker ? chatName(worker) : (short ? "Session " + short : project.name)}
        </h1>
        {current && <div className="subtitle">
          {(mobile || collapsed) && <span className="workspaceName" title={project.name}>{project.name}</span>}
          {status}
          {worker && jobLine(worker) && <span title={jobLine(worker)}
            className="min-w-0 truncate min-[769px]:before:mr-1 min-[769px]:before:content-['·']">{jobLine(worker)}</span>}
        </div>}
      </div>
      {controls}
      {current && <Button ref={detailsButton} kind="icon" className="detailsButton" aria-label={worker ? "Agent details" : "Session details"}
        title={worker ? "Agent details" : "Session details"} aria-expanded={panelOpen}
        onClick={() => setDetails(!details)}><Icon name="details"/></Button>}
    </header>
    {error && current && <Alert className="notice error" icon={<Icon name="connectionProblem"/>}>{error} Reconnecting… <Button onClick={refresh}><Icon name="retry"/> Retry</Button></Alert>}
    {!navOpen && !modalPanel && notice}
    {!member && worker?.name === "orchestrator" && <Approvals project={project.id}/>}
    {worker && boards && <OwnerAsks key={project.id + worker.name} project={project.id} factory={boards[0]!} agent={worker.name}
      coordinator={worker.you ?? (!member && worker.name === "orchestrator")}/>}
  </>;
  const sidebar = <aside id="navigation" aria-label="Workspace navigation" hidden={!mobile && collapsed} className="rail">
      <div className="brand"><LoxomiMark size={32}/>Loxomi
        <Button ref={navClose} kind="icon" aria-label="Close navigation" title="Close navigation"
          aria-controls="navigation" aria-expanded="true" onClick={mobile ? closeDrawer : toggleSidebar}>
          <Icon name={mobile ? "close" : "sidebar"}/>
        </Button>
      </div>
      <div className="project">
        <Picker label="Workspace" value={project.id} onChange={select} icon={<Icon name="folder"/>}
          options={projectChoices(projects)}/>
        {(!member || team) && <Button aria-label="Add project" title="Add project" kind="icon" onClick={() => setDialog("project")}><Icon name="addProject"/></Button>}
      </div>
      {team && <TeamLine team={team.team}/>}
      {!member && <Button className="newSession" kind="subtle" disabled={disabled} onClick={create}><Icon name="newSession"/> New session</Button>}
      {navOpen && notice}
      <SidebarDirectory view={view} openTasks={openTasks} needsYou={needsYou} openBoard={boards ? openBoard : undefined}>
      <Navigation data={data} open={open} current={view === "chat" ? current?.sessionId : undefined} reveal={reveal} disabled={disabled} offline={!!error}
        createAgent={member ? undefined : () => { action.dismiss(); setDialog("create"); }}/>
      </SidebarDirectory>
      <Button className="newSession settingsLink" kind="subtle" aria-current={view === "settings" ? "page" : undefined}
        onClick={() => openSettings()}><Icon name="settings"/> Settings</Button>
      {team ? <TeamFooter team={team.team} leave={() => { setMenu(false); setLeaving(true); }}/> : member ? <MemberFooter principal={member} signedOut={refreshSession}/> : <HostFooter project={project.id} offline={!!error}/>}
    </aside>;
  const inspector = details && current && <aside className="panel" aria-label="Details">
      <Button ref={detailsClose} aria-label="Close details" title="Close details" kind="icon" onClick={closeDrawer}><Icon name="close"/></Button>
      {modalPanel && notice}
      <Inspector worker={worker} session={current.sessionId} act={action.act} disabled={disabled} member={!!member}
        configure={() => { action.dismiss(); setDialog(worker); }}/>
    </aside>;
  return <PlacesContext.Provider value={places}><div className="shell">
    {mobile ? <Drawer opened={navOpen} onClose={closeDrawer} closeOnEscape={false} trapFocus={!dialog}
      aria-label="Workspace navigation">{sidebar}</Drawer> : sidebar}
    <main inert={navOpen || modalPanel}>
      {view === "settings" ? <>
        <header className="bar">
          {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
            title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
            onClick={mobile ? () => setMenu(true) : toggleSidebar}><Icon name={mobile ? "menu" : "sidebar"}/></Button>}
          <div className="identity"><h1 className="flex items-center gap-2"><Icon name="settings"/>Settings</h1><div className="subtitle">{project.name}</div></div>
          <Button kind="icon" aria-label="Close settings" title="Close settings" onClick={closeView}><Icon name="close"/></Button>
        </header>
        <div className="scroll"><Settings key={project.id + settingsTab} project={project.id} workspace={project.name} initial={settingsTab} jobs={!!member} remote={!!team}/>
          {!member && <><RemoteAccess key={"remote-" + project.id} project={project.id} workspace={project.name}/>
          <MemberSwitch project={project} done={refreshSession}/></>}</div>
      </> : view === "tasks" ? <>
        <header className="bar">
          {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
            title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
            onClick={mobile ? () => setMenu(true) : toggleSidebar}><Icon name={mobile ? "menu" : "sidebar"}/></Button>}
          {backButton}
          <div className="identity"><h1 className="flex items-center gap-2"><Icon name="queue"/>Queue</h1><div className="subtitle">{project.name}</div></div>
          <Button kind="icon" aria-label="Close queue" title="Close queue" onClick={closeView}><Icon name="close"/></Button>
        </header>
        <div className="scroll"><Tasks key={project.id + (inside?.n ?? "")} project={project.id} start={inside?.task} chat={chatWith} member={!!member} home={queueHome}
          leave={back ? () => history.back() : undefined}/></div>
      </> : view === "board" && boards ? <>
        <header className="bar">
          {(mobile || collapsed) && <Button ref={menuButton} kind="icon" aria-label="Open navigation"
            title="Open navigation" aria-expanded={navOpen} aria-controls="navigation"
            onClick={mobile ? () => setMenu(true) : toggleSidebar}><Icon name={mobile ? "menu" : "sidebar"}/></Button>}
          {backButton}
          <div className="identity"><h1 className="flex items-center gap-2"><Icon name="messageBoard"/>Message board</h1><div className="subtitle">
            {(mobile || collapsed) && <span className="workspaceName" title={project.name}>{project.name}</span>}
            <span>Agents talk to each other here. Nothing on this page needs you.</span></div></div>
          <Button kind="icon" aria-label="Close message board" title="Close message board" onClick={closeView}><Icon name="close"/></Button>
        </header>
        <div className="scroll"><MessageBoard key={project.id + (inside?.n ?? "")} project={project.id} factories={boards} start={inside?.board} agents={data?.workers}
          openTask={(factory, id) => { openTasks(); setInside({ task:{ factory, id }, n:0 }); }}/></div>
      </> : <>
      {!current && header()}
      {current ? <Conversation header={header} key={current.sessionId} project={project.id} session={current} worker={worker}
        offline={!!error} refresh={refresh} member={!!member} invite={member ? undefined : () => openSettings("teammates")}
        connect={() => openSettings("accounts")} start={inside?.stream}/> : <div className="empty workspaceEmpty">{!error && !data ? <Loader size="sm"/> : <LoxomiMark/>}
        <h2>{error && <Icon name="connectionProblem" className="mr-2 inline-block size-6! align-[-3px]"/>}{error ? "Host offline" : !data ? "Loading workspace…" : selected ? "Session unavailable" : member ? "No agents yet" : "Start a new session"}</h2>
        {error && <>
          <p role="alert">{error}</p>
          <div className="actions">
            <Button kind="primary" onClick={refresh}><Icon name="retry"/> Retry</Button>
            {!member && <Button onClick={() => setDialog("project")}>Project setup</Button>}
          </div>
        </>}
        {selected && data && <Button onClick={() => open("")}>Return to workspace</Button>}
        {data && !sessions.length && !error && !member && <>
          <p>Ask a question or give Loxomi a task in {project.name}.</p>
          <Button kind="primary" onClick={create} disabled={disabled}><Icon name="newSession"/> New session</Button>
        </>}</div>}
      </>}
    </main>
    {overlay ? <Drawer opened={modalPanel} position="right" onClose={closeDrawer} closeOnEscape={false}
      aria-label="Details" trapFocus={!dialog && !leaving}>{inspector}</Drawer> : inspector}
    {team && leaving && <LeaveTeam project={team} close={() => setLeaving(false)} done={refreshSession}/>}
    {dialog === "project" ? <Dialog title={teams ? "Add a project" : "Add a local project"} close={close}>
      <Stack gap="md">
        {teams && <><p>To add a folder on this Mac, choose File › Open Project. To work in a team&apos;s project, use the code its owner sent you.</p>
          <div className="dialogActions"><Button onClick={() => location.assign("/join")}><Icon name="teammates"/> Join a team</Button></div></>}
        {!teams && <><p>Run <code>lm agents start</code> in the project’s folder, then reload this page. The project is added to the list.</p>
        <Paper bg="gray.0" p="md">If you started this app without <code>lm web start</code>, add the project to <code>FACTORY_PROJECTS</code> in the app’s <code>.env.local</code> instead and restart the app.</Paper></>}
      </Stack>
    </Dialog> : dialog && <WorkerForm worker={dialog === "create" ? undefined : dialog} close={close}
      busy={disabled} act={action.act} error={action.feedback?.error ? action.feedback.text : ""} project={project.id}/>}
  </div></PlacesContext.Provider>;
}

export default function Page() {
  const { data, error, refresh } = usePoll<Project[]>({ op:"projects" }, 0);
  const session = usePoll<SessionInfo>({ op:"session" }, 0);
  const [id, select] = useWorkspaceChoice(session.data);
  // A teammate's sign-in belongs to one workspace, whatever this browser had open before.
  const joined = session.data?.mode === "member" ? session.data.project : "";
  const project = data?.find(p => p.id === (joined || id)) ?? data?.[0];
  // Nobody's browser gets no projects at all, so this comes first.
  if (session.data?.mode === "signed-out") {
    setChatScope("signed-out");
    return <SignedOut reason={session.data.reason} done={() => { session.refresh(); refresh(); }}/>;
  }
  if (!project || !data) return <div className="empty workspaceEmpty">{!error && !data ? <Loader size="sm"/> : <LoxomiMark/>}<h1>Loxomi Software Factory</h1>
    <p>{error || (data ? "Add a local workspace to FACTORY_PROJECTS." : "Loading projects…")}</p>
    {(data || error) && <Button onClick={refresh}><Icon name="retry"/> Reload projects</Button>}</div>;
  if (!session.data) return <div className="empty workspaceEmpty">{session.error ? <LoxomiMark/> : <Loader size="sm"/>}
    <p>{session.error || "Checking sign-in…"}</p>{session.error && <Button onClick={session.refresh}><Icon name="retry"/> Retry</Button>}</div>;
  // Chat memory (cached events, details, unsent drafts) belongs to one identity and project.
  // A different one, including signing out, forgets it before anything renders.
  const who = session.data;
  setChatScope(who.mode + "|" + (who.mode === "member" ? who.principal : "") + "|" + project.id);
  const teams = who.mode === "owner" && who.teams;
  // A team's project in LM.app: the person is a teammate there, whatever they are on this Mac. Leaving loads the page again.
  if (who.mode === "owner" && project.team) return <TeamGate key={project.id} project={{ ...project, team:project.team }} projects={data} select={select}>
    <Workspace project={project} projects={data} select={select} refreshSession={() => location.assign("/")} member={project.team.me.id} teams={teams}/></TeamGate>;
  // The server decides the mode from its own session store. Member browsers never get owner surfaces.
  if (session.data.mode === "member" && joined === project.id)
    return <Workspace key={project.id} project={project} projects={[project]} select={select} refreshSession={session.refresh} member={session.data.principal}/>;
  if (session.data.mode !== "owner") return <MemberApp session={session.data} projects={data} refresh={session.refresh}/>;
  return <Workspace key={project.id} project={project} projects={data} select={select} refreshSession={session.refresh} teams={teams}/>;
}
