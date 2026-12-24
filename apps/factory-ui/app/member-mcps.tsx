"use client";

import { Icon } from "@/components/icons";
import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { usePoll } from "../lib/client";
import type { MemberMcp, MemberMcps } from "../lib/settings";
import { Blocked, type SectionProps } from "./resources-view";
import { Button, Confirm, Dialog } from "./ui";

// A teammate's own MCP servers (task 317). Only they see this list. The token goes to the host once, from this form.
function Field({ label, name, hint, required, type = "text", placeholder, max }: {
  label: string; name: string; hint: string; required?: boolean; type?: string; placeholder?: string; max: number;
}) {
  const id = useId();
  return <div className="grid gap-1.5">
    <Label htmlFor={id}>{label}{required && <span aria-hidden="true" className="-ml-1 text-destructive">*</span>}</Label>
    <p id={id + "-hint"} className="text-xs text-muted-foreground">{hint}</p>
    <Input id={id} name={name} type={type} required={required} maxLength={max} placeholder={placeholder} className="bg-background"
      autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={id + "-hint"}/>
  </div>;
}

function AddServer({ close, added, mutate }: { close: () => void; added: () => void; mutate: SectionProps["mutate"] }) {
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  return <Dialog title="Add an MCP server" close={close}>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget), value = (name: string) => String(form.get(name) ?? "").trim();
      setProblem(""); setBusy(true);
      try {
        await mutate<MemberMcp>("mcp", { op: "mcp-add", name: value("name").toLowerCase(), url: value("url"),
          ...(value("token") ? { token: value("token"), ...(value("header") ? { header: value("header") } : {}) } : {}) },
          r => "Added " + r.name + " with " + r.tools + (r.tools === 1 ? " tool." : " tools."), { quiet: true });
        added(); close();
      } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
    }}>
      <Field label="Name" name="name" required max={24} placeholder="linear" hint="Short, such as linear or notion. Agents see it in the tool names."/>
      <Field label="Web address" name="url" type="url" required max={2048} placeholder="https://mcp.example.com/mcp"
        hint="The server's https address. A server that runs on your own computer can't be used."/>
      <Field label="Token" name="token" type="password" max={8192} hint="If the server needs one. Nobody else can see it, and it isn't shown again."/>
      <Field label="Header" name="header" max={64} placeholder="Authorization" hint="Only if the server wants its token in another header."/>
      {problem && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{problem}</AlertDescription></Alert>}
      <div className="dialogActions"><Button onClick={close}>Cancel</Button>
        <Button type="submit" kind="primary" disabled={busy}>{busy ? "Connecting…" : "Add server"}</Button></div>
    </form>
  </Dialog>;
}

export default function MyMcps({ project, factory, pending, mutate }: SectionProps & { project: string }) {
  const { data, error, refresh } = usePoll<MemberMcps>({ op: "mcp-list", project, factory }, 15000);
  const [adding, setAdding] = useState(false);
  if (error) return <Blocked title="Your MCP servers couldn't be loaded" retry={refresh} alert>{error}</Blocked>;
  if (!data) return <p role="status">Loading your MCP servers…</p>;
  if (data.status !== "ok") return <Blocked title="MCP servers aren't available here yet" retry={refresh}>
    The owner needs to update LM on the host first.</Blocked>;
  return <div className="settingsPanel">
    <section aria-labelledby="mcp-heading" className="resourceSection">
      <div className="resourceHeading">
        <h2 id="mcp-heading"><Icon name="mcpServers"/> Your MCP servers <small>{data.servers.length}</small></h2>
        <Button kind="primary" disabled={pending !== null} onClick={() => setAdding(true)}><Icon name="add"/> Add server</Button>
      </div>
      <p>Agents can use these only while they work on your messages. Nobody else can use them or see this list.
        What a tool returns is part of the chat, so everyone in this project can read it.</p>
      {data.servers.length ? <ul className="resourceList" aria-label="Your MCP servers">
        {data.servers.map(s => <li key={s.id} className="resourceRow" aria-busy={pending === s.id}>
          <div className="resourceMain"><strong>{s.name}</strong>
            <small>{s.host}{s.hasToken ? " · with a token" : ""}</small>
            {s.problem && <small role="status">Last try failed: {s.problem}</small>}</div>
          <div className="resourceState"><Badge variant={s.problem ? "outline" : "secondary"}>
            {s.problem ? "Not connected" : s.tools + (s.tools === 1 ? " tool" : " tools")}</Badge></div>
          <div className="resourceActions">
            <Confirm disabled={pending !== null} title={"Remove " + s.name + "?"} action="Remove server"
              description="Agents stop using it right away, and its address and token are deleted from the host."
              onConfirm={async () => { await mutate(s.id, { op: "mcp-remove", id: s.id, confirm: s.id }, "Removed " + s.name + "."); refresh(); }}>
              <Icon name="remove"/> Remove</Confirm>
          </div>
        </li>)}
      </ul> : <p>You haven&apos;t added any. The project&apos;s shared servers work for you already.</p>}
    </section>
    {adding && <AddServer mutate={mutate} added={refresh} close={() => setAdding(false)}/>}
  </div>;
}
