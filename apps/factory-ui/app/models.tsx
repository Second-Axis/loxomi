"use client";

import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import type { Team } from "../lib/settings";

const providerName = (p: string) => p === "codex" ? "OpenAI · Codex" : p === "claude" ? "Anthropic · Claude" : p;

// Every model the host reports, available or not. Sources explain where access comes from.
export default function Models({ view }: { view: Team }) {
  const labels = new Map(view.subscriptions.map(s => [s.id, s.label] as const));
  const source = (s: string) => s === "configured" ? "host configuration" : labels.get(s) ?? "a removed subscription";
  const providers = [...new Set(view.models.map(m => m.provider))];
  return <div className="settingsPanel">
    <section aria-labelledby="models-heading" className="resourceSection">
      <h2 id="models-heading"><Icon name="models"/> Models <small>{view.models.filter(m => m.available).length} available</small></h2>
      <p>All models this Factory's host knows about. Availability depends on connected accounts and host configuration.</p>
      {!view.models.length && <p className="resourceEmpty" role="status">The host reported no models. Connect an account under Accounts, then refresh.</p>}
      {providers.map(p => <div key={p} className="resourceSection">
        <h3>{providerName(p)}</h3>
        <ul className="resourceList" aria-label={providerName(p) + " models"}>
          {view.models.filter(m => m.provider === p).map(m => <li key={m.provider + m.id} className="resourceRow">
            <div className="resourceMain"><strong><code>{m.id}</code></strong>
              <small>{m.sources.length ? "Via " + m.sources.map(source).join(", ") : "No current source"}</small></div>
            <div className="resourceState">
              {m.default && <Badge variant="outline">Default</Badge>}
              <Badge variant={m.available ? "secondary" : "outline"}>{m.available ? "Available" : "Unavailable"}</Badge>
            </div>
          </li>)}
        </ul>
      </div>)}
    </section>
  </div>;
}
