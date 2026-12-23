"use client";

import { Tabs } from "@mantine/core";
import { Boxes, KeyRound, LoaderCircle, UserRound, Users, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useEffect, useRef, useState } from "react";
import { rpc, usePoll } from "../lib/client";
import * as transport from "../lib/client";

// Namespace read so a hosted transport without the flag still builds and counts as local.
export const hosted = (transport as { hosted?: unknown }).hosted === true;
import type { FactoryRef, TeamState } from "../lib/settings";
import Accounts from "./accounts";
import Models from "./models";
import ResourcesView, { Blocked, SelectField } from "./resources-view";
import Teammates from "./teammates";
import TeamJob from "./team-job";
import HostedSession from "./hosted-session";

export type Notice = { error: boolean; text: string };
// The loading line's text is its accessible label; the icon is decoration (18px from globals.css svg.lucide).
const spinner = <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none"/>;
export type Mutate = <T = unknown>(key: string, params: Record<string, unknown>, done: string | ((r: T) => string),
  options?: { quiet?: boolean }) => Promise<T | undefined>;
export const tabs = ["accounts", "models", "teammates", "resources"] as const;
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

function FactorySettings({ project, factory, tab, setTab, jobs }: {
  project: string; factory: string; tab: Tab; setTab: (t: Tab) => void; jobs?: boolean;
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
  const common = { view: data, factory, pending, mutate, refresh, hosted };
  // Stored API keys get a tab only when there are some; there's nothing to add.
  const keys = data.credentials.length > 0;
  const shown = tab === "resources" && !keys ? "accounts" : tab;
  return <>
    {/* Dismiss sits in the grid, not absolutely: .notice (globals.css) sets this alert's padding. */}
    {notice && <Alert className="notice grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2" role={notice.error ? "alert" : "status"}
      variant={notice.error ? "destructive" : "default"}>
      <AlertDescription className="text-foreground">{notice.text}</AlertDescription>
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={dismiss}><X aria-hidden="true"/></Button>
    </Alert>}
    {jobs && <TeamJob {...common}/>}
    <Tabs value={shown} onChange={value => { if (value) setTab(value as Tab); }} keepMounted={false} className="settingsTabs">
      <Tabs.List aria-label="Settings sections">
        <Tabs.Tab value="accounts" leftSection={<UserRound/>}>Accounts</Tabs.Tab>
        <Tabs.Tab value="models" leftSection={<Boxes/>}>Models</Tabs.Tab>
        <Tabs.Tab value="teammates" leftSection={<Users/>}>Teammates</Tabs.Tab>
        {keys && <Tabs.Tab value="resources" leftSection={<KeyRound/>}>API keys</Tabs.Tab>}
      </Tabs.List>
      <Tabs.Panel value="accounts"><Accounts {...common} project={project}/></Tabs.Panel>
      <Tabs.Panel value="models"><Models view={data}/></Tabs.Panel>
      <Tabs.Panel value="teammates"><Teammates {...common}/></Tabs.Panel>
      {keys && <Tabs.Panel value="resources"><ResourcesView {...common}/></Tabs.Panel>}
    </Tabs>
  </>;
}

export default function Settings({ project, workspace, initial = "accounts", jobs }: {
  project: string; workspace: string; initial?: Tab; jobs?: boolean;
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
      <FactorySettings key={factory.id} project={project} factory={factory.id} tab={tab} setTab={setTab} jobs={jobs}/>
    </>;
  }
  return <div className="resources"><HostedSession/>{body}</div>;
}
