"use client";

import { Tabs } from "@mantine/core";
import { Icon } from "@/components/icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useEffect, useRef, useState } from "react";
import { rpc, usePoll } from "../lib/client";
import * as transport from "../lib/client";

// Namespace read so a hosted transport without the flag still builds and counts as local.
export const hosted = (transport as { hosted?: unknown }).hosted === true;
import type { FactoryRef, TeamState } from "../lib/settings";
import Accounts from "./accounts";
import AgentSettings from "./agent-settings";
import ConnectionsTab from "./connections";
import MyMcps from "./member-mcps";
import Models from "./models";
import { AllMonitors } from "./monitors";
import ResourcesView, { Blocked, SelectField } from "./resources-view";
import Teammates from "./teammates";
import TeamJob from "./team-job";
import HostedSession from "./hosted-session";

export type Notice = { error: boolean; text: string };
// The loading line's text is its accessible label; the icon is decoration (18px from globals.css svg.lucide).
const spinner = <Icon name="loading" className="animate-spin motion-reduce:animate-none"/>;
export type Mutate = <T = unknown>(key: string, params: Record<string, unknown>, done: string | ((r: T) => string),
  options?: { quiet?: boolean }) => Promise<T | undefined>;
export const tabs = ["accounts", "models", "agents", "mcp", "connections", "teammates", "monitors", "resources"] as const;
export type Tab = typeof tabs[number];

// One change at a time per Factory. Results that arrive after leaving the Factory are dropped.
export function useMutate(project: string, factory: string, refresh: () => void) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const mutate: Mutate = async (key, params, done, options) => {
    if (busy.current) { if (options?.quiet) throw new Error("Another change is still saving."); return; }
    busy.current = true;
    setPending(key); setNotice(null);
    try {
      const result = await rpc<never>({ ...params, project, factory });
      if (!mounted.current) return;
      const text = typeof done === "function" ? done(result) : done;
      if (text) setNotice({ error: false, text });
      return result;
    } catch (e) {
      if (!mounted.current) return;
      const text = (e as Error).message + " Check the current state before retrying.";
      if (options?.quiet) throw new Error(text);
      setNotice({ error: true, text });
    } finally {
      busy.current = false;
      if (mounted.current) { setPending(null); refresh(); }
    }
  };
  return { mutate, notice, pending, dismiss: () => setNotice(null) };
}

type Discovery = { status: "ok"; factories: FactoryRef[] } | { status: "unsupported"; message: string };

function FactorySettings({ project, workspace, factory, tab, setTab, jobs, remote }: {
  project: string; workspace: string; factory: string; tab: Tab; setTab: (t: Tab) => void; jobs?: boolean; remote?: boolean;
}) {
  // #1867: every Settings team read is passive (?passive=1): polls, checking re-reads and the re-read after a change
  // start no usage checks. Accounts sends the page's one explicit open itself (accounts.tsx useAccountsOpen). Hosted
  // relays refuse fields they don't know, so hosted Settings keeps its plain reads.
  const { data, error, refresh } = usePoll<TeamState>({ op: "team", project, factory, ...(hosted ? {} : { passive: true }) }, 15000);
  const { mutate, notice, pending, dismiss } = useMutate(project, factory, refresh);
  // Error: never shown as "no accounts" or as an older host. The bridge passes only safe messages.
  if (error) return <Blocked title="Settings couldn't be loaded" retry={refresh} alert>
    Settings for {factory} can't be viewed or changed right now. {error}</Blocked>;
  if (!data) return <p role="status" className="settingsLoading">{spinner} Loading {factory}…</p>;
  if (data.status === "unsupported") return <Blocked title="Team settings aren't available" retry={refresh}>
    {data.message} Update lm on the host, then retry.</Blocked>;
  if (data.status === "unauthorized") return <Blocked title="No access to this Factory">
    {data.message} Ask a Factory admin to add you. Nothing was changed.</Blocked>;
  const common = { view: data, factory, pending, mutate, refresh, hosted: hosted || remote };
  // Stored API keys get a tab only when there are some; there's nothing to add.
  const keys = data.credentials.length > 0;
  // A teammate adds their own MCP servers here. The owner's are set up on the host.
  const own = data.viewer.role !== "owner";
  const shown = (tab === "resources" && !keys) || (tab === "mcp" && !own) || ((tab === "agents" || tab === "monitors") && own) ? "accounts" : tab;
  return <>
    {/* Dismiss sits in the grid, not absolutely: .notice (globals.css) sets this alert's padding. */}
    {notice && <Alert className="notice grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 has-[>svg]:grid-cols-[auto_minmax(0,1fr)_auto]" role={notice.error ? "alert" : "status"}
      variant={notice.error ? "destructive" : "default"}>
      {notice.error && <Icon name="warning"/>}
      <AlertDescription className="text-foreground">{notice.text}</AlertDescription>
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" title="Dismiss" onClick={dismiss}><Icon name="close"/></Button>
    </Alert>}
    {jobs && <TeamJob {...common}/>}
    <Tabs value={shown} onChange={value => { if (value) setTab(value as Tab); }} keepMounted={false} className="settingsTabs">
      <Tabs.List aria-label="Settings sections">
        <Tabs.Tab value="accounts" leftSection={<Icon name="accounts"/>}>Accounts</Tabs.Tab>
        <Tabs.Tab value="models" leftSection={<Icon name="models"/>}>Models</Tabs.Tab>
        {!own && <Tabs.Tab value="agents" leftSection={<Icon name="agents"/>}>Agents</Tabs.Tab>}
        {own && <Tabs.Tab value="mcp" leftSection={<Icon name="mcpServers"/>}>MCP servers</Tabs.Tab>}
        <Tabs.Tab value="connections" leftSection={<Icon name="connections"/>}>Connections</Tabs.Tab>
        <Tabs.Tab value="teammates" leftSection={<Icon name="teammates"/>}>Teammates</Tabs.Tab>
        {!own && <Tabs.Tab value="monitors" leftSection={<Icon name="monitors"/>}>Monitors</Tabs.Tab>}
        {keys && <Tabs.Tab value="resources" leftSection={<Icon name="keys"/>}>API keys</Tabs.Tab>}
      </Tabs.List>
      <Tabs.Panel value="accounts"><Accounts {...common} project={project}/></Tabs.Panel>
      <Tabs.Panel value="models"><Models view={data}/></Tabs.Panel>
      {!own && <Tabs.Panel value="agents"><AgentSettings project={project}/></Tabs.Panel>}
      {own && <Tabs.Panel value="mcp"><MyMcps {...common} project={project}/></Tabs.Panel>}
      <Tabs.Panel value="connections"><ConnectionsTab {...common} project={project}/></Tabs.Panel>
      <Tabs.Panel value="teammates"><Teammates {...common} project={project} workspace={workspace}/></Tabs.Panel>
      {!own && <Tabs.Panel value="monitors"><AllMonitors project={project}/></Tabs.Panel>}
      {keys && <Tabs.Panel value="resources"><ResourcesView {...common}/></Tabs.Panel>}
    </Tabs>
  </>;
}

/** remote: a team's project in LM.app. The host is another Mac, reached through the team's relay. */
export default function Settings({ project, workspace, initial = "accounts", jobs, remote }: {
  project: string; workspace: string; initial?: Tab; jobs?: boolean; remote?: boolean;
}) {
  const { data, error, refresh } = usePoll<Discovery>({ op: "factories", project }, 0);
  const [chosen, setChosen] = useState("");
  const [tab, setTab] = useState<Tab>(initial);
  let body;
  if (error) body = <Blocked title="Factory host offline" retry={refresh}>
    Settings for {workspace} can't be loaded until the host is reachable. {error}</Blocked>;
  else if (!data) body = <p role="status" className="settingsLoading">{spinner} Loading Factory…</p>;
  else if (data.status === "unsupported") body = <Blocked title="Team settings aren't available" retry={refresh}>
    {data.message} Update lm on the host, then retry.</Blocked>;
  else if (!data.factories.length) body = <Blocked title="No Factory you can open" retry={refresh}>
    This host has no Factory where you're an active member. Ask a Factory admin to add you.</Blocked>;
  else {
    const factory = data.factories.find(f => f.id === chosen) ?? data.factories[0];
    body = <>
      {data.factories.length > 1 && <div className="factoryPicker"><SelectField label="Factory" value={factory.id}
        options={data.factories.map(f => ({ value: f.id, label: f.id }))} onChange={setChosen}/></div>}
      <FactorySettings key={factory.id} project={project} workspace={workspace} factory={factory.id} tab={tab} setTab={setTab} jobs={jobs} remote={remote}/>
    </>;
  }
  return <div className="resources"><HostedSession/>{body}</div>;
}
