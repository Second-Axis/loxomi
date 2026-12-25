"use client";

import { Icon } from "@/components/icons";
import { useId, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button, Confirm, Dialog } from "./ui";
import BringAgents from "./bring/bring-agents";
import { BringEntry, useJoined } from "./bring/entry";
import { AccountRow, CopyButton, SubscriptionRow } from "./accounts";
import { roleLabel, SelectField, type SectionProps } from "./resources-view";
import { inviteMessage, type NoInvite } from "../lib/team/invite";
import { displayName, memberName, normalizeMember, notUsed, pageOnLoopback, type Capacity, type Member } from "../lib/settings";

const capacityText: Record<Exclude<Capacity, "pooled">, string> = {
  personal: "Personal · each person's jobs use only their own sign-ins. Team jobs are off.",
  team: "Team · team jobs run on the requester's own connected accounts, then on accounts shared with the team.",
};
// "pooled" is no longer offered. A stored value behaves exactly like Personal at the host.
const POOLED_NOTE = "Same as Personal: members' work does not run, and owner work uses only the owner's accounts.";

// The code is returned once to the admin who asked and kept only in this dialog's state.
type Issued = { enrollmentToken?: string; invite?: string } & Partial<NoInvite>;

const SETUP = "https://github.com/Second-Axis/loxomi/blob/main/docs/REMOTE-HOSTING.md";
const Steps = ({ at = "", children }: { at?: string; children: string }) => <a className="underline underline-offset-3" href={SETUP + at} target="_blank" rel="noreferrer">{children}</a>;
/** Remote access is on the same page, below the tabs. The dialog gives the focus back to its opener first. */
function showRemoteAccess() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const section = document.getElementById("remote-access");
    section?.scrollIntoView?.({ block: "start" });
    section?.querySelector<HTMLElement>("[role=switch]")?.focus({ preventScroll: true });
  }));
}

function PlainCode({ token }: { token: string }) {
  return <div className="codeRow rounded-md bg-muted/50 p-4"><code aria-label="Enrollment code">{token}</code><CopyButton value={token} size="lg"/></div>;
}

/** The person can't join in LM.app yet (task 1572): first what is missing, then what the code is good for today. */
function Missing({ who, token, why, done, site, hosted, again }: { who: string; token: string; why: NoInvite; done: () => void; site?: string; hosted?: boolean; again?: () => void }) {
  const [shown, setShown] = useState(false);
  const { inviteProblem: problem, elsewhere } = why, name = <strong>{who}</strong>, page = why.page ?? site, here = hosted ? "the Mac that runs this project" : "this Mac";
  const then = <li>In Teammates, choose <strong>New sign-in code</strong> for them. LM then gives you the message to send.</li>;
  return <>
    <div data-missing="" className="stack">
      {problem === "remote_off" ? <>
        <p>{name} can&apos;t join from their own Mac yet. {elsewhere ? "Remote access is on, but it isn't on for this project." : "Remote access is off."}</p>
        <ol className="list-decimal pl-5">
          <li>{elsewhere ? "At the bottom of Settings in this project, turn Remote access off and on again."
            : <>Turn on Remote access at the bottom of Settings. The first time, it needs an https address of your own and a Google sign-in: <Steps>how to set it up</Steps>.</>}</li>
          {then}
        </ol>
        <div><Button kind="primary" onClick={() => { done(); showRemoteAccess(); }}>Go to Remote access</Button></div>
      </> : problem === "not_set_up" ? <>
        <p>{name} can&apos;t join in LM on their own Mac yet. Remote access has no Google sign-in for LM.app.</p>
        <ol className="list-decimal pl-5">
          <li>Set it up on the Mac that runs this project: <Steps at="#joining-from-lmapp">Joining from LM.app</Steps> has the steps.</li>
          {then}
        </ol>
      </> : <>
        <p>{name} can&apos;t join from their own Mac. That takes a Google account, and this is only a name.</p>
        <ol className="list-decimal pl-5">
          <li>Add them again with their Google email address.</li>
          <li>Remove {who} from the list.</li>
        </ol>
        {again && <div><Button kind="primary" onClick={again}>Add their email address</Button></div>}
      </>}
    </div>
    {problem === "not_set_up" ? <>
      <p>Until then they can join in a browser. At {page ? <strong className="break-words">{page}</strong> : "your team's page"} they sign in with Google, then enter this code once. Send it to them privately.</p>
      <PlainCode token={token}/>
    </> : shown ? <>
      <p>This code works only on {here}. There they choose <strong>Sign in as a member</strong> at the bottom of Settings and enter it once.</p>
      <PlainCode token={token}/>
    </> : <div><Button kind="subtle" onClick={() => setShown(true)}>Show a code for {here}</Button></div>}
    {(problem === "not_set_up" || shown) && <p className="text-xs text-muted-foreground">The code is shown only now, only to you. If it&apos;s lost, choose New sign-in code. That replaces an unused earlier one.</p>}
  </>;
}

/** again: back to the form, where there is one. */
function EnrollmentCode({ who, email, name, code, done, hosted, again }: { who: string; email: string; /** The project's, as people know it. */ name: string; code: Issued; done: () => void; hosted?: boolean; again?: () => void }) {
  const { enrollmentToken: token, invite, inviteProblem } = code;
  const site = hosted && !pageOnLoopback() ? globalThis.location?.origin : undefined;
  return <div className="stack">
    {!token ? <p role="status">{who} was already enrolled, so their role was updated. No new code was issued.</p> : invite ? <>
      <p>Send this message to <strong>{who}</strong> yourself, and only to them. It says where to get LM for Mac and has their code. LM doesn&apos;t send it.</p>
      <div className="max-h-[40dvh] overflow-y-auto rounded-md bg-muted/50 p-4 text-sm break-words whitespace-pre-wrap" tabIndex={0} role="region" aria-label={"Message for " + who}>{inviteMessage(name, email, invite)}</div>
      <CopyButton value={inviteMessage(name, email, invite)} size="lg"/>
      <p className="text-xs text-muted-foreground">The code works once and is shown only now, only to you. If it&apos;s lost, choose New sign-in code. That replaces an unused earlier one.</p>
    </> : inviteProblem ? <Missing who={who} token={token} why={{ ...code, inviteProblem }} done={done} site={site} hosted={hosted} again={again}/> : <>
      <p>Give this enrollment code to <strong>{who}</strong> privately. It's shown only now, only to you.
        {site ? <> They sign in with Google at <strong>{site}</strong>, then enter this code once.</>
          : " They sign in with it in this app."} Loxomi doesn't send it. If it's lost or stops working, issue a new code from Teammates.
        A new code replaces any unused earlier one.</p>
      <PlainCode token={token}/>
    </>}
    <div className="dialogActions"><Button kind={inviteProblem ? undefined : "primary"} onClick={done}>Done</Button></div>
  </div>;
}

function AddTeammate({ name, close, mutate, hosted }: Pick<SectionProps, "mutate" | "hosted"> & { name: string; close: () => void }) {
  const [code, setCode] = useState<{ who: string; code: Issued } | null>(null);
  const [problem, setProblem] = useState("");
  // The problem is about the name field (it gets aria-invalid and points to it), or a host error.
  const [invalid, setInvalid] = useState(false);
  const [role, setRole] = useState("user");
  const id = useId(), field = id + "-member", hint = id + "-hint", error = id + "-error";
  return <Dialog title={"Add a teammate to " + name} close={() => { setCode(null); close(); }}>
    {code ? <EnrollmentCode who={code.who} email={code.who} name={name} code={code.code} hosted={hosted} again={() => setCode(null)} done={() => { setCode(null); close(); }}/> : <form className="stack" onSubmit={async event => {
      event.preventDefault();
      setProblem(""); setInvalid(false);
      const who = normalizeMember(String(new FormData(event.currentTarget).get("member") ?? ""));
      if (!memberName.test(who)) {
        setInvalid(true);
        setProblem(hosted ? "Use their workspace email, such as name@example.com." : "Use a user name such as alex, or an email address.");
        return;
      }
      try {
        const r = await mutate<Issued>("member", { op: "member-set", member: who, role }, "Added " + who + ".", { quiet: true });
        setCode({ who, code: r ?? {} });
      } catch (e) { setProblem((e as Error).message); }
    }}>
      <div className="grid gap-1.5">
        <Label htmlFor={field}>{hosted ? "Workspace email" : "Name or email"}<span aria-hidden="true" className="-ml-1 text-destructive">*</span></Label>
        <p id={hint} className="text-xs text-muted-foreground">
          {hosted ? "The Google Workspace account they'll sign in with." : "Their Loxomi user name, such as alex, or their email."}</p>
        <Input id={field} name="member" required maxLength={254} className="bg-background"
          {...(hosted ? { type: "email", autoComplete: "off" } : {})}
          aria-invalid={invalid || undefined} aria-describedby={invalid ? hint + " " + error : hint}/>
      </div>
      <SelectField label="Role" value={role} onChange={setRole}
        options={[{ value: "user", label: "Member · connect own accounts, run team jobs" },
          { value: "admin", label: "Admin · also manage teammates" }]}/>
      <p className="text-xs text-muted-foreground">
        Their agents work in this project on {hosted ? "the Mac that runs it" : "this Mac"}. They can read and change every file in it, also files Git ignores, such as .env.
        Code they change runs on that Mac as soon as someone runs it. Their jobs can also read keys that other programs there keep in their environment.
        Add only people you would trust with this.</p>
      {problem && <Alert id={error} role="alert" variant="destructive"><Icon name="warning"/><AlertDescription>{problem}</AlertDescription></Alert>}
      <div className="dialogActions"><Button onClick={close}>Cancel</Button><Button type="submit" kind="primary">Add teammate</Button></div>
    </form>}
  </Dialog>;
}

function MemberRow({ m, view, project, pending, mutate, hosted }: Omit<SectionProps, "refresh" | "factory"> & { m: Member; project: string }) {
  const admin = view.viewer.role !== "user";
  const editable = admin && m.role !== "owner" && m.principal !== view.viewer.principal && m.status === "active";
  const name = displayName(m.principal, view.viewer);
  // Hosts with accounts list each person's accounts (teammates' read-only); older hosts list sign-ins.
  const accounts = view.accounts?.filter(a => a.holder === m.principal && !notUsed(a)) ?? null;
  const subs = view.subscriptions.filter(s => s.member === m.principal && s.status !== "revoked");
  const count = accounts ? accounts.length : subs.length, noun = accounts ? "account" : "subscription";
  const id = m.principal.replace(/^user:/, "");
  const [code, setCode] = useState<Issued | null>(null);
  return <li className="resourceRow memberRow">
    {code && <Dialog title={"New sign-in code for " + name} close={() => setCode(null)}>
      <EnrollmentCode who={name} email={id} name={project} code={code} hosted={hosted} done={() => setCode(null)}/></Dialog>}
    <div className="resourceMain"><strong>{name}</strong>
      <small>{roleLabel[m.role]}{m.status !== "active" ? " · removed" : ""} · {count ? count + " " + noun + (count > 1 ? "s" : "") : "No " + noun + "s"}</small></div>
    <div className="resourceState">
      {/* In the row the role is named by its aria-label, as before: a visible "Role" label per person would add clutter. */}
      {editable ? <Select value={m.role} disabled={pending !== null}
        onValueChange={role => { if (role && role !== m.role) void mutate(m.principal, { op: "member-set", member: id, role }, name + " is now " + roleLabel[role as "user"] + "."); }}>
        <SelectTrigger size="sm" className="w-30 bg-background" aria-label={"Role for " + name}><SelectValue>{roleLabel[m.role]}</SelectValue></SelectTrigger>
        <SelectContent position="popper">
          <SelectItem value="user">Member</SelectItem>
          <SelectItem value="admin">Admin</SelectItem>
        </SelectContent>
      </Select>
        : <Badge variant="secondary">{roleLabel[m.role]}</Badge>}
    </div>
    {accounts ? accounts.length > 0 && <ul className="resourceList nested" aria-label={(name === "You" ? "Your" : name + "'s") + " accounts"}>
      {accounts.map(a => <AccountRow key={a.id} item={a} view={view} pending={pending} mutate={mutate}/>)}</ul>
      : subs.length > 0 && <ul className="resourceList nested" aria-label={(name === "You" ? "Your" : name + "'s") + " subscriptions"}>
      {subs.map(s => <SubscriptionRow key={s.id} item={s} pending={pending} mutate={mutate}/>)}</ul>}
    {editable && <div className="resourceActions">
      <Confirm disabled={pending !== null} title={"Remove " + name + "?"} action="Remove teammate"
        description={"Their enrollment is revoked and their accounts stop running jobs in this Factory right away. Any Claude login they connected is deleted from this Mac."}
        onConfirm={() => void mutate(m.principal, { op: "member-remove", member: id, confirm: id }, "Removed " + name + ".")}>
        <Icon name="removeTeammate"/> Remove</Confirm>
      <Confirm disabled={pending !== null} title={"Issue a new sign-in code for " + name + "?"} action="Issue code"
        description={"Use this if " + name + " lost their code or needs to sign in again. Any unused earlier code stops working. Their current sign-ins are unchanged."}
        onConfirm={async () => {
          // Failures surface through the Settings notice. The dialog opens only on success.
          const r = await mutate<Issued>(m.principal, { op: "member-set", member: id, role: m.role, reissue: true },
            "Issued a new code for " + name + ".");
          if (r) setCode(r);
        }}>
        <Icon name="keys"/> New sign-in code</Confirm>
    </div>}
  </li>;
}

/** workspace: the project's name. */
export default function Teammates({ project, workspace, view, factory, pending, mutate, hosted }: SectionProps & { project: string; workspace?: string }) {
  const name = workspace ?? factory;
  const [adding, setAdding] = useState(false);
  const joined = useJoined(project), [bringing, setBringing] = useState(false);
  const admin = view.viewer.role !== "user";
  const active = view.members.filter(m => m.status === "active");
  const pooled = view.capacity === "pooled";
  const shown = (pooled ? "personal" : view.capacity) as keyof typeof capacityText;
  if (joined && bringing) return <div className="settingsPanel"><BringAgents joined={joined} away="Back to Teammates" onDone={() => setBringing(false)}/></div>;
  return <div className="settingsPanel">
    {joined && <BringEntry joined={joined} open={() => setBringing(true)}/>}
    <section aria-labelledby="capacity-heading" className="resourceSection">
      <h2 id="capacity-heading"><Icon name="capacity"/> Capacity</h2>
      {/* Only an owner's explicit choice writes. A stored "pooled" shown as Personal is left as it is. */}
      {view.viewer.role === "owner" ? <SelectField label="How team jobs get capacity" value={shown} disabled={pending !== null}
        description={pooled ? POOLED_NOTE : undefined}
        options={(Object.keys(capacityText) as (keyof typeof capacityText)[]).map(c => ({ value: c, label: capacityText[c] }))}
        onChange={c => { void mutate("capacity", { op: "capacity", capacity: c, ...(view.revision === null ? {} : { revision: view.revision }) },
          "Capacity set to " + c + "."); }}/> : <p>{capacityText[shown]} {pooled ? POOLED_NOTE + " " : ""}Only the owner can change this.</p>}
    </section>
    <section aria-labelledby="team-heading" className="resourceSection">
      <div className="resourceHeading">
        <h2 id="team-heading"><Icon name="teammates"/> Teammates <small>{active.length}</small></h2>
        {admin && <Button kind="primary" disabled={pending !== null} onClick={() => setAdding(true)}><Icon name="addTeammate"/> Add teammate</Button>}
      </div>
      <p>Everyone in {factory}, with each person's accounts and usage. Unknown usage shows as unavailable.</p>
      <ul className="resourceList" aria-label="Teammates">
        {view.members.map(m => <MemberRow key={m.principal} m={m} view={view} project={name} pending={pending} mutate={mutate} hosted={hosted}/>)}
      </ul>
    </section>
    {adding && <AddTeammate name={name} mutate={mutate} hosted={hosted} close={() => setAdding(false)}/>}
  </div>;
}
