"use client";

import { Icon } from "@/components/icons";
import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePoll } from "../lib/client";
import type { AgentChoice, Connection, Connections, Way } from "../lib/connections";
import { ago } from "../lib/settings";
import { CopyButton } from "./accounts";
import { Blocked, SelectField, type SectionProps } from "./resources-view";
import { Button, Confirm, Dialog } from "./ui";

// Agents outside LM that can give this person's Orchestrator work over MCP (task 884). Each person sees their own.

/** What to paste into each client. A key is in it only right after it was made. */
function Paste({ ways }: { ways: Way[] }) {
  return <Tabs defaultValue={ways[0].client}>
    <TabsList aria-label="Client">{ways.map(w => <TabsTrigger key={w.client} value={w.client}>{w.client}</TabsTrigger>)}</TabsList>
    {ways.map(w => <TabsContent key={w.client} value={w.client} className="grid gap-2">
      <p className="text-sm">{w.client === "Other clients" ? "Add this to the client's MCP settings:" : "Run this in your terminal:"}</p>
      <pre tabIndex={0} aria-label={"For " + w.client} className="max-h-60 overflow-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{w.paste}</pre>
      {w.note && <p className="text-xs text-muted-foreground">{w.note}</p>}
      <div><CopyButton value={w.paste} size="lg"/></div>
    </TabsContent>)}
  </Tabs>;
}

function HowTo({ connection, fresh, close }: { connection: Connection; fresh?: boolean; close: () => void }) {
  return <Dialog title={fresh ? connection.name + " is ready to connect" : "Connect " + connection.name} close={close}>
    <div className="stack">
      {connection.via === "key" && <Alert><Icon name="keys"/><AlertDescription className="text-foreground">
        The key is in these lines and is shown only now. Whoever has it can give LM work as you.</AlertDescription></Alert>}
      <Paste ways={connection.ways!}/>
      <div className="dialogActions"><Button kind="primary" onClick={close}>Done</Button></div>
    </div>
  </Dialog>;
}

function AddConnection({ data, close, added, mutate }: {
  data: Extract<Connections, { status: "ok" }>; close: () => void; added: (c: Connection) => void; mutate: SectionProps["mutate"];
}) {
  const id = useId();
  const [agent, setAgent] = useState((data.agents.find(a => a.preselected) ?? data.agents[0])?.id ?? "");
  const [via, setVia] = useState(data.local ? "local" : "key");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  return <Dialog title="Add a connection" close={close}>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
      setProblem(""); setBusy(true);
      try {
        const made = await mutate<Connection>("connection", { op: "connection-add", name, via, agent }, "", { quiet: true });
        if (made) added(made);
      } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
    }}>
      <div className="grid gap-1.5">
        <Label htmlFor={id}>Name</Label>
        <p id={id + "-hint"} className="text-xs text-muted-foreground">The agent you connect, such as Claude Code. Its messages show this name.</p>
        <Input id={id} name="name" required maxLength={60} placeholder="Claude Code" className="bg-background" autoComplete="off" aria-describedby={id + "-hint"}/>
      </div>
      <SelectField label="Main agent" value={agent} onChange={setAgent} options={data.agents.map(a => ({ value: a.id, label: a.name }))}
        description="Its messages go to this agent. You can change that later without connecting again."/>
      {data.local && <SelectField label="How it connects" value={via} onChange={setVia} description={via === "local"
          ? "The client starts LM's own program. There is no key to keep safe."
          : data.anywhere ? "The client gets an address and a key. It works from anywhere." : "The client gets an address and a key. It works only on this computer, because remote access is off."}
        options={[{ value: "local", label: "On this computer" }, { value: "key", label: "With an address and a key" }]}/>}
      {problem && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{problem}</AlertDescription></Alert>}
      <div className="dialogActions"><Button onClick={close}>Cancel</Button>
        <Button type="submit" kind="primary" disabled={busy || !agent}>{busy ? "Adding…" : "Add connection"}</Button></div>
    </form>
  </Dialog>;
}

function Row({ connection: c, agents, pending, mutate, refresh, show }: Pick<SectionProps, "pending" | "mutate"> & {
  connection: Connection; agents: AgentChoice[]; refresh: () => void; show: () => void;
}) {
  // An agent that is gone: its messages go to the person's own Orchestrator until another one is chosen.
  const known = agents.some(a => a.id === c.agent);
  return <li className="resourceRow" aria-busy={pending === c.id}>
    <div className="resourceMain"><strong>{c.name}</strong>
      <small>{c.lastUsedAt === null ? "Not used yet" : "Last used " + ago(c.lastUsedAt)}</small></div>
    <div className="min-w-48"><SelectField label={"Main agent of " + c.name} disabled={pending !== null} value={known ? c.agent : ""} placeholder="Your Orchestrator"
      options={agents.map(a => ({ value: a.id, label: a.name }))}
      onChange={async agent => { await mutate(c.id, { op: "connection-change", id: c.id, agent }, c.name + " now writes to " + agents.find(a => a.id === agent)!.name + "."); refresh(); }}/></div>
    <div className="resourceActions">
      {c.ways && <Button onClick={show}>How to connect</Button>}
      <Confirm disabled={pending !== null} title={"Remove " + c.name + "?"} action="Remove connection"
        description="It can't send or read anything from then on. Work that LM has already started goes on."
        onConfirm={async () => { await mutate(c.id, { op: "connection-remove", id: c.id, confirm: c.id }, "Removed " + c.name + "."); refresh(); }}>
        <Icon name="remove"/> Remove</Confirm>
    </div>
  </li>;
}

export default function ConnectionsTab({ project, factory, pending, mutate }: SectionProps & { project: string }) {
  const { data, error, refresh } = usePoll<Connections>({ op: "connections", project, factory }, 15000);
  const [adding, setAdding] = useState(false);
  const [shown, setShown] = useState<{ connection: Connection; fresh?: boolean } | null>(null);
  if (error) return <Blocked title="Your connections couldn't be loaded" retry={refresh} alert>{error}</Blocked>;
  if (!data) return <p role="status">Loading your connections…</p>;
  if (data.status !== "ok") return <Blocked title="Connections aren't available here yet" retry={refresh}>LM on the host needs an update first.</Blocked>;
  return <div className="settingsPanel">
    <section aria-labelledby="connections-heading" className="resourceSection">
      <div className="resourceHeading">
        <h2 id="connections-heading"><Icon name="connections"/> Connections <small>{data.connections.length}</small></h2>
        <Button kind="primary" disabled={pending !== null} onClick={() => setAdding(true)}><Icon name="add"/> Add connection</Button>
      </div>
      <p>Connect an agent outside LM, such as Claude Code or Codex, and it can give LM work in this project. LM treats what it sends as your own request.
        A step that needs your permission still comes to you.</p>
      {data.connections.length ? <ul className="resourceList" aria-label="Connections">
        {data.connections.map(c => <Row key={c.id} connection={c} agents={data.agents} pending={pending} mutate={mutate} refresh={refresh} show={() => setShown({ connection: c })}/>)}
      </ul> : <p>Nothing is connected.</p>}
      {data.address && <div className="grid gap-1.5">
        <h3>From another computer</h3>
        <p>Give the agent only this address. It opens LM's page once, where you sign in and choose its main agent.</p>
        <div className="flex min-w-0 items-center gap-2"><code className="min-w-0 break-all">{data.address}</code><CopyButton value={data.address} size="lg"/></div>
      </div>}
    </section>
    {adding && <AddConnection data={data} mutate={mutate} close={() => setAdding(false)}
      added={c => { setAdding(false); refresh(); if (c.ways) setShown({ connection: c, fresh: true }); }}/>}
    {shown && <HowTo connection={shown.connection} fresh={shown.fresh} close={() => setShown(null)}/>}
  </div>;
}
