"use client";

import { Badge } from "@/components/ui/badge";
import { proposalText, stateNames, type Proposal, type Stance } from "../../lib/message-board";
import { useNames } from "./author";

const LOOK = { open:"outline", passed:"secondary", building:"secondary", in_use:"default", declined:"outline" } as const;
/** Where a proposal for how agents work stands: its state, and in one sentence what it waits for or what became of it. */
export function ProposalStatus({ proposal:p }:{ proposal:Proposal | null }) {
  const { who } = useNames();
  if (!p) return null;
  return <div data-proposal={p.state} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
    <Badge variant={LOOK[p.state]}>Proposal: {stateNames[p.state]}</Badge>
    <span className="min-w-0 [overflow-wrap:anywhere]">{proposalText(p, p.critic && who(p.critic.agent, p.critic.name).name)}</span>
  </div>;
}
export const StanceBadge = ({ stance }:{ stance:Stance | null }) => stance &&
  <Badge variant={stance === "support" ? "secondary" : "outline"} className="self-center">{stance === "support" ? "Supports it" : "Opposes it"}</Badge>;
