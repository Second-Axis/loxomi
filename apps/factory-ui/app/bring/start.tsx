"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icons";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { canRenew, choiceOf, engineName, getReady, type Choices, type Study } from "../../lib/bring";
import type { Joined } from "../../lib/team/types";
import { UsageSigninDialog } from "../usage-signin-dialog";
import { Heading, Trouble, Working } from "./parts";
import type { useStudy } from "./use-study";

const OTHER = "other";
/** The folder's name first, then where it is: a path alone is hard to tell from another. */
const short = (path:string) => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
const folderName = (path:string) => path.split("/").filter(Boolean).at(-1) ?? path;

export function Start({ joined, study, busy, error, act, call, onDone }:{
  joined:Joined; study:Study; onDone:() => void } & Pick<ReturnType<typeof useStudy>, "busy" | "error" | "act" | "call">) {
  const [choices, setChoices] = useState<Choices>(), [lost, setLost] = useState(""), [again, setAgain] = useState(0);
  const [folder, setFolder] = useState(""), [path, setPath] = useState(""), [pick, setPick] = useState("");
  /** The sign-in dialog: for a new account, or to sign in to one again. */
  const [signin, setSignin] = useState<{ again?:{ id:string; label:string } }>();
  const wanted = useRef(choiceOf({ id:study.engine, ...(study.signin ? { signin:study.signin } : {}) })), signInButton = useRef<HTMLButtonElement>(null);
  const [instructions, setInstructions] = useState(study.instructions);
  const id = useId();
  useEffect(() => {
    let over = false;
    setLost("");
    call<Choices>("choices").then(c => {
      if (over) return;
      setChoices(c);
      const known = [study.checkout, joined.folder ?? ""].find(p => p && c.folders.includes(p));
      // A folder found on another look is chosen, unless the person wrote one meanwhile.
      setFolder(f => f && (f !== OTHER || path.trim()) ? f : known || c.folders[0] || OTHER);
      setPath(p => p || (known ? "" : study.checkout || joined.folder || ""));
      const ready = c.engines.filter(e => e.state === "ready").map(choiceOf), want = wanted.current;
      // Right after a sign-in it is the one that was signed in. Otherwise what the person chose stays.
      setPick(p => ready.includes(want) ? want : p && ready.includes(p) ? p : ready[0] ?? "");
    }, e => { if (!over) setLost((e as Error).message); });
    return () => { over = true; };
  }, [call, again]);
  const checkout = folder === OTHER ? path.trim() : folder, starting = busy === "start";
  const problem = study.problem, name = joined.project.name;
  const chosen = choices?.engines.find(e => choiceOf(e) === pick), engine = chosen?.id;
  const claude = choices?.engines.filter(e => e.id === "claude" && e.state !== "missing") ?? [];
  // What Claude refused in the last study, whatever this Mac still thinks of it.
  const refused = problem?.fix === "sign-in" && study.engine === "claude" ? claude.find(e => e.signin === study.signin) ?? claude[0] : undefined;
  const renew = claude.filter(e => canRenew(e.signin) && (e.state === "signed-out" || e === refused));
  const newAccount = claude.length > 0 && (!claude.some(e => e.state === "ready") || !!refused && !renew.includes(refused));

  return <>
    <Heading title={"Bring your agents to " + name}>
      <p>A setup agent on this Mac looks at your past work in {name}. It proposes agents for what you do well and often, and shows them to you. You decide which ones the team gets.</p>
    </Heading>
    {problem && !error && (problem.fix === "stopped" ? <Alert role="status"><Icon name="info"/><AlertDescription>{problem.text} Nothing was sent.</AlertDescription></Alert>
      : <Trouble>{problem.text}{problem.fix === "sign-in" && study.engine === "codex" && " " + getReady({ id:"codex", state:"signed-out" })}</Trouble>)}
    {lost ? <Trouble>{lost} <Button variant="outline" size="xs" onClick={() => setAgain(n => n + 1)}><Icon name="retry"/> Try again</Button></Trouble>
    : !choices ? <Working>Looking for the project's folder on this Mac…</Working>
    : <form className="flex flex-col gap-6" onSubmit={e => { e.preventDefault(); if (checkout && chosen && !busy) void act("start", { checkout, engine:chosen.id, ...(chosen.signin ? { signin:chosen.signin } : {}), instructions }); }}>
      <div className="flex min-w-0 flex-col gap-2">
        <Label htmlFor={choices.folders.length ? id + "folder" : id + "path"}>Your folder of the project</Label>
        {choices.folders.length > 0 && <Select value={folder} onValueChange={setFolder}>
          <SelectTrigger id={id + "folder"} className="w-full max-w-lg bg-background"><SelectValue/></SelectTrigger>
          <SelectContent position="popper">
            {choices.folders.map(p => <SelectItem key={p} value={p}><span className="min-w-0 truncate" title={p}>{folderName(p)} <span className="text-muted-foreground">{short(p)}</span></span></SelectItem>)}
            <SelectItem value={OTHER}>Another folder…</SelectItem>
          </SelectContent>
        </Select>}
        {folder === OTHER && <>
          <Input id={id + "path"} value={path} onChange={e => setPath(e.target.value)} className="max-w-lg bg-background" autoComplete="off" spellCheck={false}
            aria-label={choices.folders.length ? "Path of the folder" : undefined} aria-describedby={id + "pathHint"} placeholder={"~/work/" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}/>
          <p id={id + "pathHint"} className="text-xs text-muted-foreground">{choices.folders.length ? "" : "LM didn't find the project on this Mac. "}Write its path, such as ~/work/project. In Finder, hold Option while you right-click the folder to copy its path.</p>
        </>}
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <span id={id + "engine"} className="text-sm leading-none font-medium">Runs on your own</span>
        <ToggleGroup type="single" variant="outline" value={pick} onValueChange={v => { if (v) { wanted.current = v; setPick(v); } }} aria-labelledby={id + "engine"} className="flex-wrap">
          {choices.engines.map(e => <ToggleGroupItem key={choiceOf(e)} value={choiceOf(e)} disabled={e.state !== "ready"} className="h-auto min-w-44 flex-col data-[state=on]:border-foreground items-start gap-0.5 px-3 py-2 text-left">
            <span className="font-medium">{engineName(e.id)}</span>
            <span className="max-w-56 truncate text-xs text-muted-foreground">{e.state === "ready" ? e.account ?? "Signed in" : e.state === "missing" ? "Not installed" : e.account ? e.account + ", signed out" : "Not signed in"}</span>
          </ToggleGroupItem>)}
        </ToggleGroup>
        {!engine && <div className="flex flex-col gap-1 text-muted-foreground">
          <p>The setup agent needs Claude Code or Codex on this Mac, signed in to your own account.</p>
          <ul className="list-disc pl-5">{[...new Set(choices.engines.map(getReady))].map(line => <li key={line}>{line}</li>)}</ul>
        </div>}
        {(newAccount || renew.length > 0 || !engine) && <div className="flex flex-wrap gap-2">
          {renew.map((e, i) => <Button key={e.signin} ref={i ? undefined : signInButton} type="button" variant="outline" size="sm" className="h-auto min-h-8 max-w-full whitespace-normal [overflow-wrap:anywhere]"
            onClick={() => setSignin({ again:{ id:e.signin!, label:e.account ?? "Claude" } })}><Icon name="claudeSignIn"/> Sign in to {e.account} again</Button>)}
          {newAccount && <Button ref={renew.length ? undefined : signInButton} type="button" variant="outline" size="sm" onClick={() => setSignin({})}><Icon name="claudeSignIn"/> Sign in with Claude</Button>}
          {!engine && <Button type="button" variant="ghost" size="sm" onClick={() => setAgain(n => n + 1)}><Icon name="retry"/> Check again</Button>}
        </div>}
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <Label htmlFor={id + "words"}>What should it focus on? <span className="font-normal text-muted-foreground">(optional)</span></Label>
        <Textarea id={id + "words"} value={instructions} rows={3} maxLength={2000} className="max-h-60 bg-background"
          placeholder="For example: my release work and the checks I do before it. Leave out my experiments." onChange={e => setInstructions(e.target.value)}/>
      </div>
      <p className="flex max-w-[65ch] items-start gap-2 text-muted-foreground"><Icon name="thisComputer" className="mt-0.5 size-4 shrink-0"/>
        <span>It reads your Claude Code and Codex sessions in this project, and the agents and skills you already have. They stay on this Mac.
          Only your own {engine ? engineName(engine) : "Claude Code or Codex"} account works with them, as it does every day.</span></p>
      {error && <Trouble>{error}</Trouble>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="lg" disabled={!checkout || !chosen || !!busy}>{starting ? "Starting…" : "Start"}</Button>
        <Button type="button" size="lg" variant="ghost" onClick={onDone}>Not now</Button>
      </div>
    </form>}
    {signin && <UsageSigninDialog project={joined.project.id} study={(step, params) => call("signin-" + step, params)} local {...signin} close={() => setSignin(undefined)} unavailable={() => {}}
      restoreFocus={() => signInButton.current?.focus()}
      done={s => { setSignin(undefined); if (s.account) wanted.current = choiceOf({ id:"claude", signin:s.account }); setAgain(n => n + 1); }}/>}
  </>;
}
