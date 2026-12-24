"use client";

import { useState } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/icons";
import { rpc, usePoll } from "../../lib/client";
import { outcomeText, readContributions, undecided, type Contribution, type Outcome, type OutcomeState, type Study } from "../../lib/bring";
import type { Joined } from "../../lib/team/types";
import { Fold } from "./agent-text";
import { Heading, Trouble } from "./parts";
import { teamTrouble } from "./send";
import type { useStudy } from "./use-study";

export const STATE_MS = 10_000;
const icon:Record<OutcomeState, IconName> = { merging:"merge", waiting:"waiting", in_team:"succeeded", merged:"succeeded", left_out:"info", refused:"refused", withdrawn:"cancelled" };

export function Outcomes({ agents, owner }:{ agents:Outcome[]; owner:string }) {
  return <ul className="flex flex-col gap-3">{agents.map(a => <li key={a.id} className="flex items-start gap-2.5 [overflow-wrap:anywhere]">
    <Icon name={icon[a.state]} className="mt-0.5 size-4 shrink-0"/>
    <div className="flex min-w-0 flex-col gap-0.5"><h3 className="font-medium">{a.name}</h3><p>{outcomeText(a, owner)}</p>
      {a.changed && <p>The setup agent changed what it does: {a.changed}</p>}
      {a.why && <p className="text-muted-foreground">Why: {a.why}</p>}</div>
  </li>)}</ul>;
}

/** The newest news in one line, for all of them. */
export function summary(c:Contribution | undefined, owner:string) {
  if (!c || c.state === "merging") return "The team's setup agent merges them with the agents that are there. Then " + owner + " decides once about all of it.";
  if (c.state === "waiting") return owner + " has one yes or no to give. Nothing starts before that.";
  if (c.state === "refused") return owner + " said no. Nothing was added or changed.";
  if (c.state === "withdrawn") return "You took them back. The team kept nothing of them.";
  return c.agents.some(a => a.state === "in_team" || a.state === "merged") ? "Everyone in the team can give them jobs now." : "The team already had what these agents do.";
}

export function Sent({ joined, study, busy, act, away, onDone }:{
  joined:Joined; study:Study; away:string; onDone:() => void } & Pick<ReturnType<typeof useStudy>, "busy" | "act">) {
  const owner = joined.owner.name || "the owner", where = { project:joined.project.id, factory:joined.factory.id };
  const { data, error, refresh } = usePoll<unknown>({ op:"bring-agents", ...where, action:"state" }, STATE_MS);
  const [taking, setTaking] = useState(false), [problem, setProblem] = useState("");
  const all = data === undefined ? undefined : readContributions(data), sent = study.sent;
  const mine = all?.find(c => String(c.id) === sent?.id), earlier = all?.filter(c => c !== mine) ?? [];
  const Owner = owner[0]!.toUpperCase() + owner.slice(1);
  const back = async () => {
    setTaking(true); setProblem("");
    try { await rpc({ op:"bring-agents", ...where, action:"withdraw", id:mine!.id }); } catch (e) { setProblem(teamTrouble(e, joined.owner.name)); }
    setTaking(false); refresh();
  };
  return <>
    <Heading title={mine && !undecided(mine) ? "What became of your agents" : "Your agents are on their way"}><p>{summary(mine, Owner)}</p></Heading>
    {error && <Trouble>{error} {data !== undefined && "This is the last news."}</Trouble>}
    <Outcomes owner={Owner} agents={mine?.agents ?? (sent?.agents ?? []).map(a => ({ ...a, state:"merging" as const }))}/>
    {problem && <Trouble>{problem}</Trouble>}
    <div className="flex flex-wrap gap-2">
      <Button size="lg" onClick={onDone}>{away}</Button>
      <Button size="lg" variant="outline" disabled={!!busy} onClick={() => void act("back", { to:study.drafts.length ? "review" : "start" })}>Bring more agents</Button>
      {undecided(mine) && <AlertDialog>
        <AlertDialogTrigger asChild><Button size="lg" variant="ghost" disabled={taking}>{taking ? "Taking them back…" : "Take them back"}</Button></AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Take your agents back?</AlertDialogTitle>
            <AlertDialogDescription>The team forgets what you sent, and {owner} isn't asked any more. Your agents stay on this Mac, so you can send them again.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Leave them</AlertDialogCancel><AlertDialogAction onClick={() => void back()}>Take them back</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
    </div>
    {earlier.length > 0 && <div className="border-t border-border pt-3"><Fold title="Agents you brought before">
      {earlier.map(c => <section key={c.id} className="flex flex-col gap-2 py-1" aria-label={"Sent on " + new Date(c.sentAt).toLocaleDateString("en-US")}>
        <p className="text-xs text-muted-foreground">{new Date(c.sentAt).toLocaleDateString("en-US", { month:"long", day:"numeric", year:"numeric" })}</p>
        <Outcomes owner={Owner} agents={c.agents}/></section>)}
    </Fold></div>}
  </>;
}
