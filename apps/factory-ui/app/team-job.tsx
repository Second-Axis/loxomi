"use client";

import { Icon } from "@/components/icons";
import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "./ui";
import { SelectField, type SectionProps } from "./resources-view";

// Team jobs run on the requester's own connected accounts, then on accounts shared with the team. API keys aren't used.
export default function TeamJob({ view, factory, pending, mutate }: SectionProps) {
  // The first agent is the default on the first render only. The list comes from each team read: if the chosen
  // agent leaves it, the job is never retargeted. The field empties and says so, Run job waits for a listed
  // agent, and the same agent coming back restores the choice. The typed task stays either way.
  const [chosen, setChosen] = useState(view.agents[0]?.name ?? "");
  const listed = view.agents.some(a => a.name === chosen);
  const agent = listed ? chosen : "";
  const gone = chosen && !listed ? chosen + " is no longer available. Choose another agent." : "";
  const id = useId(), task = id + "-task", hint = id + "-hint";
  const [text, setText] = useState("");
  const [result, setResult] = useState("");
  const usable = !!view.sharedEngines?.length || (view.accounts
    ? view.accounts.some(a => a.mine && a.pool.eligible)
    : view.subscriptions.some(s => s.mine && s.status === "active" && s.enabled));
  const off = view.capacity !== "team";
  return <section aria-labelledby="job-heading" className="resourceSection teamJob">
    <h2 id="job-heading"><Icon name="teamJob"/> Run a team job</h2>
    {off ? <p role="note">Team jobs are off in {factory}. The owner can turn on team capacity.</p>
      : !view.agents.length ? <p role="note">No agents in {factory} accept team jobs yet. Ask an admin.</p>
      : <form className="stack" onSubmit={async event => {
        event.preventDefault();
        if (!agent) return;
        setResult("");
        const r = await mutate<{ accepted?: boolean; queued?: boolean; position?: number }>("job", { op: "job", agent, text: text.trim() },
          r => r.queued ? "Queued for " + agent + " · position " + (r.position ?? "pending") + "." : "Sent to " + agent + ".");
        if (r) { setText(""); setResult(r.queued ? "Queued" : "Started"); }
      }}>
        {!usable && <Alert role="alert"><Icon name="problem"/><AlertDescription className="text-foreground">None of your accounts can run team jobs right now. The job will fail until you connect one under Accounts.</AlertDescription></Alert>}
        <SelectField label="Agent" value={agent} onChange={setChosen} placeholder="Choose an agent" error={gone}
          options={view.agents.map(a => ({ value: a.name, label: a.name + (a.description ? " · " + a.description : "") }))}/>
        <div className="grid gap-1.5">
          <Label htmlFor={task}>Task<span aria-hidden="true" className="-ml-1 text-destructive">*</span></Label>
          <p id={hint} className="text-xs text-muted-foreground">Runs on your own connected accounts in this Factory, then on accounts shared with the team.</p>
          {/* Grows with its text from 3 to about 10 lines (field-sizing), then scrolls. */}
          <Textarea id={task} required rows={3} maxLength={32000} value={text} aria-describedby={hint}
            className="max-h-54 min-h-19 bg-background" onChange={e => setText(e.target.value)}/>
        </div>
        <div className="dialogActions">
          {result && <small role="status">{result}</small>}
          <Button type="submit" kind="primary" disabled={pending !== null || !text.trim() || !agent}>Run job</Button>
        </div>
      </form>}
  </section>;
}
