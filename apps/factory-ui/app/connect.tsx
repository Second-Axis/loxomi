"use client";

import { Icon } from "@/components/icons";
import { useEffect, useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { rpc } from "../lib/client";

// A program that runs elsewhere asks to connect to LM's MCP address (task 886). The relay opens this page with the
// program's sign-in request in the address (`#connect=…`). After Google sign-in this is the one screen: which program,
// which project, which agent. The relay checked the request again and says who vouches for the program's name and
// where the answer goes. The person's yes goes to their own LM, and `to` leads back to the program.

type Place = { id: string; name: string };
type Agent = { id: string; name: string; preselected: boolean };
type Choices = {
  client: { name: string; /** The site that vouches for the name. */ site: string | null; /** Where the answer goes; null: a program on this computer. */ to: string | null };
  cancel: string; project: string; agents: Agent[];
};
type Machines = { machines: { projects: (Place & { online: boolean })[] | null }[] };

/** The sign-in request in this page's address, or null. */
export function connectRequest(hash = globalThis.location?.hash ?? ""): string | null {
  const m = /^#connect=([A-Za-z0-9_-]{1,16384})$/.exec(hash);
  if (!m) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(m[1]!.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0))); }
  catch { return null; }
}

const problemOf = (e: unknown) => {
  const { status, code, message } = e as { status?: number; code?: string; message: string };
  // An LM, connector or relay from before this refuses the operation without a code.
  if ((status === 403 || status === 404) && !code) return "LM on that computer is older than this page and can't connect programs yet. Update LM there, then try again.";
  return message || "Something went wrong.";
};

function Choice({ label, value, options, onChange }: { label: string; value: string; options: Place[]; onChange: (id: string) => void }) {
  const id = useId();
  return <div className="grid gap-1.5">
    <Label htmlFor={id}>{label}</Label>
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} className="w-full bg-background"><SelectValue/></SelectTrigger>
      <SelectContent>{options.map(o => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

/** project: the workspace whose LM answers. others: more workspaces of this person; choosing one goes through `choose`. owner: every project on that computer can be chosen. */
export default function Connect({ request, project, others = [], owner, choose, go = url => globalThis.location.replace(url) }: {
  request: string; project: Place; others?: Place[]; owner: boolean; choose?: (id: string) => void; go?: (url: string) => void;
}) {
  const [places, setPlaces] = useState<Place[]>([project, ...others]);
  const [place, setPlace] = useState(project.id);
  const [choices, setChoices] = useState<Choices | null>(null);
  const [agent, setAgent] = useState("");
  const [problem, setProblem] = useState("");
  const [round, setRound] = useState(0);
  const [step, setStep] = useState<"ask" | "busy" | "done">("ask");
  const where = { project: project.id, request, ...(place === project.id ? {} : { target: { machine: "local", project: place } }) };

  useEffect(() => {
    if (!owner) return;
    let live = true;
    // Without the list, the project of this page still can be chosen.
    rpc<Machines>({ op: "machines", project: project.id, machine: "local" }).then(r => {
      const more = (r.machines[0]?.projects ?? []).filter(p => p.online).map(({ id, name }) => ({ id, name }));
      if (live) setPlaces(known => [...known, ...more.filter(p => !known.some(k => k.id === p.id))]);
    }).catch(() => {});
    return () => { live = false; };
  }, [owner, project.id]);

  useEffect(() => {
    let live = true;
    setChoices(c => c && { ...c, agents: [] }); setAgent(""); setProblem("");
    rpc<Choices>({ op: "connect-choices", ...where }).then(c => {
      if (!live) return;
      setChoices(c);
      setAgent((c.agents.find(a => a.preselected) ?? c.agents[0])?.id ?? "");
      if (!c.agents.length) setProblem("This project has no agent yet that can take messages.");
    }).catch(e => { if (live) setProblem(problemOf(e)); });
    return () => { live = false; };
  }, [place, round]);

  const connect = async () => {
    setStep("busy"); setProblem("");
    try { const { to } = await rpc<{ to: string }>({ op: "connect-approve", ...where, agent }); setStep("done"); go(to); }
    catch (e) { setProblem(problemOf(e)); setStep("ask"); }
  };
  const client = choices?.client;
  if (step === "done") return <p role="status" className="p-5">Connected. You can go back to {client!.name} and close this page.</p>;
  return <div className="p-5"><Card className="mx-auto max-w-md" aria-busy={!choices && !problem}>
    <CardHeader>
      <CardTitle><h2>{client ? "Connect " + client.name + " to LM?" : "Connect a program to LM"}</h2></CardTitle>
      <CardDescription>It can give your agent work and read the answers, as you, in the project below. It stays connected until you remove it in LM&apos;s Settings.</CardDescription>
    </CardHeader>
    <CardContent className="grid gap-4">
      {client && (client.site
        ? <p>{client.site} confirms the name {client.name}. {client.to ? "You go back to " + client.to + " after this." : "It runs on the computer you are using now."}</p>
        : <Alert role="note"><Icon name="warning"/><AlertDescription>Nobody confirmed the name {client.name}.{" "}
          {client.to ? "The connection goes to " + client.to + "." : "The program runs on the computer you are using now."} Connect only if you just started this yourself.</AlertDescription></Alert>)}
      {places.length > 1 ? <Choice label="Project" value={place} options={places} onChange={id => others.some(o => o.id === id) && choose ? choose(id) : setPlace(id)}/>
        : <p>Project: <strong>{choices?.project ?? project.name}</strong></p>}
      {choices?.agents.length ? <Choice label="Main agent" value={agent} options={choices.agents} onChange={setAgent}/>
        : !problem && <Skeleton role="status" aria-label="Loading your agents" className="h-14"/>}
      {problem && <Alert role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{problem}</AlertDescription></Alert>}
    </CardContent>
    <CardFooter className="justify-end gap-2">
      {choices && <Button variant="outline" disabled={step === "busy"} onClick={() => go(choices.cancel)}>Cancel</Button>}
      {!agent && problem ? <Button variant="outline" onClick={() => setRound(n => n + 1)}>Try again</Button>
        : <Button disabled={!agent || step === "busy"} onClick={() => void connect()}>{step === "busy" ? "Connecting…" : "Connect"}</Button>}
    </CardFooter>
  </Card></div>;
}
