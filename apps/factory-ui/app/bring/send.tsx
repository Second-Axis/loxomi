"use client";

import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/icons";
import { rpc } from "../../lib/client";
import { plural, readContribution, size, type Preview, type Study } from "../../lib/bring";
import type { Joined } from "../../lib/team/types";
import { Checks, Fold, Part, SkillText, Text } from "./agent-text";
import { Trouble, Working } from "./parts";
import type { useStudy } from "./use-study";

const KEPT = " Your agents are kept on this Mac.";
/** Why the team can't be reached or doesn't take agents, and what becomes of them. An LM from before this refuses the request by its name. */
export function teamTrouble(e:unknown, owner:string) {
  const { message, status, code } = e as Error & { status?:number; code?:string };
  if (code === "owner_offline") return (owner ? owner + "'s" : "The owner's") + " Mac is off or not connected, or LM isn't running there. Try again when it is back." + KEPT;
  if (code === "offline") return "The team can't be reached. Check this Mac's internet connection, then try again." + KEPT;
  if (!code && [403, 404, 405, 501].includes(status ?? 0)) return "The team can't take agents yet. " + (owner ? owner + " has" : "Its owner has") + " to update LM first." + KEPT;
  return message;
}

/** What leaves this computer, word for word, before it does. */
export function SendDialog({ joined, call, act, close }:{ joined:Joined; close:() => void } & Pick<ReturnType<typeof useStudy>, "call" | "act">) {
  const [preview, setPreview] = useState<Preview>(), [error, setError] = useState(""), [sending, setSending] = useState(false);
  const busy = useRef(false), owner = joined.owner.name || "the owner";
  useEffect(() => {
    let over = false;
    call<Preview>("preview").then(p => { if (!over) setPreview(p); }, e => { if (!over) setError((e as Error).message); });
    return () => { over = true; };
  }, [call]);
  const send = async () => {
    if (!preview || busy.current) return;
    busy.current = true;
    setSending(true); setError("");
    try {
      const r = await rpc<{ contribution?:unknown }>({ op:"bring-agents", project:joined.project.id, factory:joined.factory.id, action:"send", contribution:preview.contribution });
      const c = readContribution(r.contribution);
      if (!c) throw new Error("The team gave an answer that LM can't read. Look in a minute whether your agents arrived.");
      await act("sent", { id:String(c.id) }) satisfies Study | undefined;
      close();
    } catch (e) { setError(teamTrouble(e, joined.owner.name)); setSending(false); busy.current = false; }
  };
  const agents = preview?.contribution.agents ?? [], scripts = preview?.scripts ?? [];
  return <Dialog open onOpenChange={o => { if (!o && !sending) close(); }}>
    <DialogContent className="taskBoard flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-2xl">
      <DialogHeader className="gap-1 border-b border-border px-5 py-4 pr-12"><DialogTitle>This leaves your Mac</DialogTitle>
        <DialogDescription>{preview ? plural(agents.length, "agent") + ", " + size(preview.bytes) + ". " : ""}It goes to LM on {owner === "the owner" ? "the owner's" : owner + "'s"} Mac for {joined.project.name}, and nowhere else.</DialogDescription></DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {!preview && !error && <Working>Getting them ready…</Working>}
        {agents.length > 0 && <ul className="flex flex-col gap-2" aria-label="Agents that are sent">{agents.map(a => {
          const files = scripts.find(s => s.agent === a.name)?.files.length ?? 0;
          return <li key={a.id}><Fold title={<>{a.name}{files > 0 && <Badge variant="outline">{plural(files, "script")}</Badge>}</>}>
            <Part label="What it does"><p className="[overflow-wrap:anywhere]">{a.does}</p></Part>
            <Part label="When it gets a job"><p className="[overflow-wrap:anywhere]">{a.jobs}</p></Part>
            <Part label="Its instructions"><Text>{a.instructions}</Text></Part>
            {a.schedule.length > 0 && <Part label="Checks it makes on its own"><Checks checks={a.schedule}/></Part>}
            {a.skills.length > 0 && <Part label="Skills">{a.skills.map(s => <SkillText key={s.id} skill={s}/>)}</Part>}
          </Fold></li>;
        })}</ul>}
        {preview && <div className="flex flex-col gap-1 text-muted-foreground">
          <p>Your past sessions stay here, and so does what each agent is based on. Passwords, keys, email addresses and private paths were taken out.</p>
          <p>Next, the team's setup agent compares them with the agents that are there. It may merge or rewrite them. They start only when {owner} says yes.</p></div>}
      </div>
      <footer className="flex flex-col gap-3 border-t border-border px-5 py-3">
        {error && <Trouble>{error}</Trouble>}
        <div className="flex flex-wrap justify-end gap-2"><Button size="lg" variant="ghost" disabled={sending} onClick={close}>Cancel</Button>
          <Button size="lg" disabled={!preview || sending} onClick={() => void send()}><Icon name="send"/> {sending ? "Sending…" : error && preview ? "Try again" : "Bring these agents to the factory"}</Button></div>
      </footer>
    </DialogContent>
  </Dialog>;
}
