"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icons";
import { hosted, rpc, usePoll } from "../../lib/client";
import type { Study } from "../../lib/bring";
import type { Joined } from "../../lib/team/types";

/** The team that this project belongs to, when this Mac joined it. Undefined for a project of one's own and on the hosted page. */
export function useJoined(project:string):Joined | undefined {
  const [team, setTeam] = useState<Joined>();
  useEffect(() => {
    if (hosted) return;
    let over = false;
    setTeam(undefined);
    rpc<{ id:string; team?:Joined }[]>({ op:"projects" }).then(rows => { if (!over && Array.isArray(rows)) setTeam(rows.find(p => p.id === project)?.team); }, () => {});
    return () => { over = true; };
  }, [project]);
  return team;
}

const now = (s:Study | undefined) => !s ? "" : s.running?.kind === "study" ? "The setup agent is looking at your work now."
  : s.step === "review" && s.drafts.length ? "Agents from your work are ready for you to look at."
  : s.step === "sent" ? "You sent agents to the team. See what became of them." : "";

/** In Settings › Teammates of a project that this person joined. */
export function BringEntry({ joined, open }:{ joined:Joined; open:() => void }) {
  const { data } = usePoll<Study>({ op:"study-look", project:joined.project.id }, 15_000), news = now(data);
  return <section aria-labelledby="bring-heading" className="resourceSection">
    <div className="resourceHeading"><h2 id="bring-heading"><Icon name="agents"/> Your agents</h2>
      <Button size="lg" variant={news ? "default" : "outline"} onClick={open}>{news ? "Open" : "Bring your agents"}</Button></div>
    <p>{news || "A setup agent on this Mac looks at your past work in this project and proposes agents for the team. You choose what is sent."}</p>
  </section>;
}
