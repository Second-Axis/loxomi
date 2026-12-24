"use client";

import { useEffect, useRef } from "react";
import type { Joined } from "../../lib/team/types";
import { Trouble, Working } from "./parts";
import { Review } from "./review";
import { Sent } from "./sent";
import { Start } from "./start";
import { Studying } from "./studying";
import { useStudy } from "./use-study";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icons";

/** "Bring your agents" (task 981), from the folder to the team's answer. The study runs on this computer, without this page.
 *  away: the button that leaves. onDone: where it goes. */
export default function BringAgents({ joined, onDone, away = "Go to " + joined.project.name }:{ joined:Joined; onDone:() => void; away?:string }) {
  const s = useStudy(joined.project.id), { study } = s, top = useRef<HTMLDivElement>(null), step = study?.step, shown = useRef(step);
  // A new step starts at its top, also for someone who listens to the page.
  useEffect(() => {
    if (shown.current && step !== shown.current) { top.current?.scrollIntoView?.({ block:"start" }); top.current?.focus({ preventScroll:true }); }
    shown.current = step;
  }, [step]);
  const common = { joined, away, onDone, busy:s.busy, error:s.error, act:s.act, call:s.call, clear:s.clear };
  return <div ref={top} tabIndex={-1} data-step={step} className="taskBoard mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 text-sm outline-none">
    {!study ? s.error ? <Trouble>{s.error} <Button size="xs" variant="outline" onClick={() => void s.look()}><Icon name="retry"/> Try again</Button></Trouble> : <Working>One moment…</Working>
      : step === "start" ? <Start {...common} study={study}/>
      : step === "studying" ? <Studying {...common} study={study} stop={() => void s.act("stop")}/>
      : step === "review" ? <Review {...common} study={study}/>
      : <Sent {...common} study={study}/>}
  </div>;
}
