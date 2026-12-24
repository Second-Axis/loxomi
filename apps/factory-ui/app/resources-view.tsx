"use client";

import { useId } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button, Confirm } from "./ui";
import type { Mutate } from "./settings";
import { credentialState, displayName, keyKinds, type Credential, type Team } from "../lib/settings";

// hosted: running behind the remote relay. People sign in with Google, then bind once with an enrollment code.
export type SectionProps = { view: Team; factory: string; pending: string | null; mutate: Mutate; refresh: () => void; hosted?: boolean };

export function Blocked({ title, children, retry, alert }: { title: string; children: React.ReactNode; retry?: () => void; alert?: boolean }) {
  return <section className="resourceBlocked" aria-labelledby="settings-blocked" role={alert ? "alert" : undefined}>
    <h2 id="settings-blocked"><Icon name={alert ? "connectionProblem" : "noAccess"}/>{title}</h2>
    <p>{children}</p>
    {retry && <Button onClick={retry}><Icon name="retry"/> Retry</Button>}
  </section>;
}

export const roleLabel = { owner: "Owner", admin: "Admin", user: "Member" } as const;

export type Choice = { value: string; label: string };
// Settings forms' shadcn Select with a visible label. The trigger shows the current option's label, in server
// markup too, or the placeholder when the value is empty. Radix reports only a changed value; an empty one is
// ignored. `error` is a line under the field (a polite live region) that the trigger points to while it's set.
export function SelectField({ label, value, options, onChange, disabled, description, placeholder, error = "" }: {
  label: string; value: string; options: Choice[]; onChange: (value: string) => void;
  disabled?: boolean; description?: string; placeholder?: string; error?: string;
}) {
  const id = useId(), hint = id + "-description", problem = id + "-error";
  const describedBy = [description ? hint : "", error ? problem : ""].filter(Boolean).join(" ") || undefined;
  return <div className="grid gap-1.5">
    <Label htmlFor={id}>{label}</Label>
    <Select value={value} disabled={disabled} onValueChange={next => { if (next && next !== value) onChange(next); }}>
      <SelectTrigger id={id} className="w-full bg-background" aria-invalid={error ? true : undefined} aria-describedby={describedBy}>
        <SelectValue placeholder={placeholder}>{options.find(o => o.value === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent position="popper">
        {options.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
    {description && <p id={hint} className="text-xs text-muted-foreground">{description}</p>}
    <p id={problem} aria-live="polite" className="text-xs text-destructive empty:hidden">{error}</p>
  </div>;
}
const kindLabel = (c: Credential) => keyKinds[c.kind] ?? c.provider + " · " + c.kind;

function CredentialRow({ view, entry, pending, mutate }: Omit<SectionProps, "factory" | "refresh"> & { entry: Credential }) {
  const own = entry.contributor === view.viewer.principal;
  const verb = own ? "Withdraw" : "Revoke";
  return <li className="resourceRow" aria-busy={pending === entry.id}>
    <div className="resourceMain">
      <strong>{entry.label}</strong>
      <small>{kindLabel(entry)} · Stored by {displayName(entry.contributor, view.viewer)}</small>
    </div>
    <div className="resourceState">
      <Badge variant={entry.usable && entry.enabled ? "secondary" : "outline"}>{credentialState(entry)}</Badge>
      {pending === entry.id && <small role="status">Saving…</small>}
    </div>
    {entry.canManage ? <div className="resourceActions">
      <Confirm disabled={pending !== null} title={verb + " " + entry.label + "?"} action={verb + " key"}
        description={"The key is destroyed on the host. This can't be undone. "
          + (own ? "" : "Its contributor will see it as revoked.")}
        onConfirm={() => void mutate(entry.id, { op: "credential-remove", id: entry.id, confirm: entry.id },
          (own ? "Withdrew " : "Revoked ") + entry.label + ". The key was destroyed on the host.")}><Icon name="remove"/> {verb}</Confirm>
    </div> : <small className="resourceActions">Only its contributor or a Factory admin can change this.</small>}
  </li>;
}

// Stored API keys from before accounts. Read-only: no add path, and jobs don't use them.
// Renders nothing when there are none, so Settings never shows an empty panel.
export default function ResourcesView({ view, pending, mutate }: SectionProps) {
  if (!view.credentials.length) return null;
  const active = view.credentials.filter(c => c.status === "active");
  const past = view.credentials.filter(c => c.status !== "active");
  return <div className="settingsPanel">
    {active.length > 0 && <section aria-labelledby="keys-heading" className="resourceSection">
      <h2 id="keys-heading"><Icon name="keys"/> Existing API keys (not used)</h2>
      <p>These keys were stored before Factory jobs moved to connected accounts. Jobs don't use them, and new keys can't be added.
        {view.viewer.role === "user" ? " You can withdraw keys you stored." : " As an admin you can revoke any of them."}</p>
      <ul className="resourceList" aria-label="Existing API keys">
        {active.map(entry => <CredentialRow key={entry.id} view={view} entry={entry} pending={pending} mutate={mutate}/>)}
      </ul>
    </section>}
    {past.length > 0 && <section aria-labelledby="history-heading" className="resourceSection">
      <h2 id="history-heading"><Icon name="history"/> History</h2>
      <ul className="resourceList" aria-label="Withdrawn and revoked keys">
        {past.map(entry => <li key={entry.id} className="resourceRow resourcePast">
          <div className="resourceMain"><strong>{entry.label}</strong>
            <small>{kindLabel(entry)} · Stored by {displayName(entry.contributor, view.viewer)}</small></div>
          <div className="resourceState"><Badge variant="outline">{credentialState(entry)}</Badge></div>
        </li>)}
      </ul>
    </section>}
  </div>;
}
