"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Icon } from "@/components/icons";
import { Switch } from "@/components/ui/switch";
import { agentsWorking, dreamsText, parseMaxAgents, type AgentSettingsReply, type Dreaming } from "../lib/agent-settings";
import { rpc } from "../lib/client";

// A refusal of the op itself: a page server, connector or relay that doesn't offer it yet.
const UNAVAILABLE = new Set([400, 403, 404, 405, 501]);

/** Whether idle agents look for ways to work better (task 704). It saves at once, like every switch in Settings. */
function DreamingSwitch({ project, value, onSaved }: { project: string; value: Dreaming; onSaved: (reply: AgentSettingsReply) => void }) {
  const id = useId(), about = id + "-about";
  const [saving, setSaving] = useState<boolean>();
  const [error, setError] = useState("");
  const line = dreamsText(value);
  return <div className="mt-4 grid max-w-md gap-2 border-t border-border pt-4">
    <div className="flex items-center gap-2">
      <Switch id={id} aria-describedby={about} checked={saving ?? value.on} disabled={saving !== undefined} onCheckedChange={async on => {
        setSaving(on); setError("");
        try { onSaved(await rpc<AgentSettingsReply>({ op: "agent-settings", project, dreaming: on })); }
        catch (e) { setError((e as Error).message); }
        setSaving(undefined);
      }}/>
      <Label htmlFor={id}>Dreaming</Label>
    </div>
    <p id={about} className="text-xs text-muted-foreground">About once a day, each idle agent looks back at its last jobs and may propose a better way to work on
      the message board. This uses your accounts&apos; limits.</p>
    {line && <p role="status" className="text-xs text-muted-foreground">{line}</p>}
    {error && <Alert variant="destructive" role="alert"><AlertDescription className="text-foreground">Not saved. {error}</AlertDescription></Alert>}
  </div>;
}

// What the owner decides about this project's agents (task 702). Only the owner gets this tab.
export default function AgentSettings({ project }: { project: string }) {
  const id = useId(), hint = id + "-hint", problem = id + "-problem";
  const [data, setData] = useState<AgentSettingsReply>();
  const [error, setError] = useState("");
  // Undefined until the owner types: the field shows the host's value.
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState("");
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const reply = await rpc<AgentSettingsReply>({ op: "agent-settings", project }, signal);
      if (!signal?.aborted) { setData(reply); setError(""); }
    } catch (e) {
      if (signal?.aborted) return;
      if (UNAVAILABLE.has((e as { status?: number }).status ?? 0)) setData({ status: "unsupported" });
      else setError((e as Error).message);
    }
  }, [project]);
  useEffect(() => { const ctrl = new AbortController(); void load(ctrl.signal); return () => ctrl.abort(); }, [load]);

  let body;
  if (data?.status === "unsupported") body = <p role="note">This can&apos;t be changed here yet. Update LM on the project&apos;s computer, or change it on that computer.</p>;
  else if (!data) body = error
    ? <Alert><Icon name="connectionProblem"/><AlertDescription className="flex flex-wrap items-center gap-2">Couldn&apos;t load this setting. {error}
      <Button variant="outline" size="xs" onClick={() => void load()}><Icon name="retry"/> Retry</Button></AlertDescription></Alert>
    : <p role="status">Loading…</p>;
  else {
    const text = draft ?? String(data.maxAgents), value = parseMaxAgents(text), wrong = value === undefined;
    body = <form className="grid max-w-md gap-2" noValidate onSubmit={async event => {
      event.preventDefault();
      if (value === undefined || saving) return;
      setSaving(true); setSaved(""); setError("");
      try {
        const reply = await rpc<AgentSettingsReply>({ op: "agent-settings", project, maxAgents: value });
        setData(reply);
        setDraft(undefined);
        setSaved("Saved. It counts from the next job that starts.");
      } catch (e) { setError((e as Error).message); }
      setSaving(false);
    }}>
      <Label htmlFor={id}>Maximum agents</Label>
      <p id={hint} className="text-xs text-muted-foreground">The most agents that work at the same time in this project. Fewer work when the
        computer is short of memory or CPU: jobs then wait in the Queue and start by themselves. The coordinator isn&apos;t counted.</p>
      <div className="flex items-center gap-2">
        <Input id={id} className="w-28 tabular-nums" type="number" inputMode="numeric" min={1} step={1} value={text} disabled={data.fixed}
          aria-invalid={wrong || undefined} aria-describedby={hint + (wrong ? " " + problem : "")}
          onChange={e => { setDraft(e.target.value); setSaved(""); setError(""); }}/>
        <Button type="submit" size="sm" disabled={data.fixed || saving || wrong || value === data.maxAgents}>{saving ? "Saving…" : "Save"}</Button>
      </div>
      {wrong && <p id={problem} role="alert" className="text-xs text-destructive">Enter a whole number from 1 up.</p>}
      {data.fixed && <p role="note" className="text-xs text-muted-foreground">Fixed at {data.maxAgents} by --parallel-workers, which this host was started with.</p>}
      {error && <Alert variant="destructive" role="alert"><AlertDescription className="text-foreground">Not saved. {error}</AlertDescription></Alert>}
      {saved && <p role="status" className="text-xs text-muted-foreground">{saved}</p>}
    </form>;
  }
  return <div className="settingsPanel">
    <section aria-labelledby={id + "-heading"} className="resourceSection">
      <h2 id={id + "-heading"}><Icon name="agents"/> Agents {data?.status === "ok" && <small>{agentsWorking(data.working)}</small>}</h2>
      {body}
      {data?.status === "ok" && data.dreaming && <DreamingSwitch project={project} value={data.dreaming} onSaved={setData}/>}
    </section>
  </div>;
}
