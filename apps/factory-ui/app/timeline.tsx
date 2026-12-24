"use client";

import { Paper } from "@mantine/core";
import { Button, LoxomiMark } from "./ui";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import {
  AssistantRuntimeProvider, ThreadPrimitive, MessagePrimitive, useExternalStoreRuntime, useMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import MessageMarkdown from "./message-markdown";
import { useAgentName } from "./chat-links";
import { AttachmentChips } from "./attachment-chips";
import { MessageImages } from "./message-images";
import { Icon } from "@/components/icons";
import {
  emptyTranscript, failureText, freshActivity, hiddenTurn, useActivityLine, useAnnounced, useNewFailures, type streamActivity,
} from "../lib/activity";
import { authorName, throughMcp, type AgentJob, type Entry, type Worker } from "../lib/protocol";
import type { Act } from "../lib/client";
import "./timeline.css";

// The transcript holds only the rows streamActivity keeps (#1675): messages and failed turns.
type ThreadRows = {
  byId:Map<string,Entry>; dates:Map<string,string>; target:string; self?:string; announce:(id:string) => boolean; you?:string; scope?:Act["scope"];
};
const Rows = createContext<ThreadRows>({ byId:new Map(), dates:new Map(), target:"Loxomi", announce:() => false });
const clock = new Intl.DateTimeFormat(undefined, { hour:"numeric", minute:"2-digit" });
const day = new Intl.DateTimeFormat(undefined, { weekday:"short", month:"short", day:"numeric", year:"numeric" });

function Time({ ts }:{ts:string}) {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return null;
  return <time dateTime={ts} title={date.toLocaleString()}>{clock.format(date)}</time>;
}
const print = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "";
function convert(e: Entry): ThreadMessageLike {
  return {
    id:e.id,
    role:e.kind === "message.user" ? "user" : "assistant",
    content:e.kind.startsWith("message.") ? print(e.payload) || "(empty)" : ["Turn failed", failureText(e)].filter(Boolean).join(": "),
    createdAt:new Date(e.ts),
  };
}

function CopyText({ text }: { text:string }) {
  const [state, setState] = useState("");
  return <Button kind="icon" className="copy" title={state || "Copy text"} aria-label={state || "Copy text"}
    data-feedback={state ? "" : undefined} onClick={async () => {
      try { await navigator.clipboard.writeText(text); setState("Copied"); }
      catch { setState("Select text to copy"); }
      setTimeout(() => setState(""), 1800);
    }}><Icon name={state === "Copied" ? "confirm" : "copy"}/></Button>;
}

type Activity = ReturnType<typeof streamActivity>;

// A failed turn: a short title and the error's own words as plain wrapped text. Nothing to expand.
// The shadcn Alert is role=alert; a failure that was already there when the chat went live drops it,
// so history never announces.
export function Failure({ row, announce }:{ row:Entry; announce:boolean }) {
  const message = failureText(row);
  // my-5 keeps it in the transcript's rhythm (articles have 22px block margins in globals.css).
  return <Alert variant="destructive" className="my-5" role={announce ? "alert" : undefined}>
    <Icon name="warning"/>
    <AlertTitle>Turn failed</AlertTitle>
    {message && <AlertDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message}</AlertDescription>}
  </Alert>;
}

function Row() {
  const id = useMessage(message => message.id);
  const { byId, dates, target, self, announce, you, scope } = useContext(Rows);
  const named = useAgentName();
  const row = byId.get(id);
  if (!row) return null;
  const user = row.kind === "message.user";
  const text = row.kind.startsWith("message.") ? print(row.payload) : "";
  const name = !user && (row.author.id === "main" || row.author.id === self) ? target
    : row.author.kind === "agent" && !row.author.name ? named(row.author.id) : authorName(row.author);
  // Task 317: another person's message sits on the left under their name, never as the viewer's own bubble. A host
  // from before `you` has one person in a chat, so every message there is the viewer's.
  // So does a message over MCP (task 884).
  const other = user && (throughMcp(row.author) || !!you && row.author.kind + ":" + row.author.id !== you);
  return <MessagePrimitive.Root className="entry">
    {dates.has(id) && <div className="day">{dates.get(id)}</div>}
    {user || row.kind === "message.agent" ? <article className={other ? "human other" : user ? "human" : "agent"}
      aria-label={other ? "Message from " + name : user ? "User message" : name} tabIndex={-1}>
      {(other || !user && name !== target) && <strong className="speaker">{name}</strong>}
      {user && <MessageImages images={row.images} scope={scope} className={other ? "mb-1.5" : "mb-1.5 justify-end"}/>}
      {user && <AttachmentChips files={row.files} className={other ? "mb-1.5" : "mb-1.5 justify-end"}/>}
      {user ? (text || !row.files?.length && !row.images?.length) && <Paper className="plain" radius="xl" bg="gray.1">{text}</Paper> : <MessageMarkdown text={text}/>}
      <footer className="messageMeta">
        <CopyText text={text}/>
        {!other && <span title={row.author.id}>{name}</span>}
        <Time ts={row.ts}/>
      </footer>
    </article> : <Failure row={row} announce={announce(id)}/>}
  </MessagePrimitive.Root>;
}

// The running turn's one line (#1851): plain text in the transcript's flow after the turn's last row,
// replaced in place as the turn moves between the model and its tools. Never a list, a control or a
// payload. The visible text shimmers (timeline.css) and is hidden from screen readers; the polite status
// speaks each call it shows and the first "Thinking…" (useAnnounced). Nothing shows while a decision is
// open: Decisions (children) speaks for the turn then.
export function TurnActivity({ text }:{ text:string }) {
  const said = useAnnounced(text);
  return <p className="turnActivity my-3 min-w-0 text-sm text-muted-foreground" role="status" aria-live="polite" aria-atomic="true">
    <span className="turnActivityText block truncate" aria-hidden="true" title={text}>{text}</span>
    <span className="sr-only">{said}</span>
  </p>;
}

// The job an agent is on. Its Queue turns are private, so this is what its page shows of them: the title, then the
// agent's own progress notes and the last few things it did, in a few words each.
export function CurrentJob({ job }:{ job:AgentJob }) {
  return <section className="currentJob my-5 min-w-0 rounded-lg border border-border p-4 text-sm" aria-label="Current job">
    <p className="m-0 text-xs text-muted-foreground">Working on</p>
    <p className="m-0 mt-0.5 font-medium [overflow-wrap:anywhere]">{job.title}</p>
    {job.steps.length > 0 && <ol className="m-0 mt-3 list-none space-y-1.5 p-0 text-muted-foreground">
      {job.steps.map((step, i) => <li key={step.at + i} className="flex min-w-0 gap-3">
        <span className="shrink-0 tabular-nums"><Time ts={step.at}/></span>
        <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]" title={step.text}>{step.text}</span>
      </li>)}
    </ol>}
  </section>;
}

// direct: an agent's chat (#2281). Once loaded with nothing to show, it says so instead of a welcome.
// self: the id of the agent whose chat this is. Its messages carry it, and target is the name shown for it.
// agent: that agent's directory row on its main stream (#2320), whose activity describes a turn these
// events don't show (hiddenTurn), and whose job that turn works on. Nothing else in it is read.
// you: the viewer's own principal key, which tells their messages from another person's.
export default function Timeline({ activity, running, act, live, target, self, description, reason, direct = false, agent, you, children }: {
  children?:ReactNode;
  target:string; self?:string; description?:string; reason:string; direct?:boolean; agent?:Worker; you?:string;
  activity:Activity; running:boolean; act:Act; live:boolean;
}) {
  const [limit, setLimit] = useState(150);
  const { rows } = activity;
  const messages = useMemo(() => rows.slice(-limit), [rows, limit]);
  const byId = useMemo(() => new Map(messages.map(row => [row.id, row])), [messages]);
  const dates = useMemo(() => {
    const labels = new Map<string,string>();
    let previous = "";
    for (const row of messages) {
      const stamp = new Date(row.ts);
      if (!Number.isFinite(stamp.getTime())) continue;
      const label = day.format(stamp);
      if (label !== previous) labels.set(row.id, label);
      previous = label;
    }
    return labels;
  }, [messages]);
  const runtime = useExternalStoreRuntime({
    messages, convertMessage:convert, isRunning:running,
    onNew: async message => {
      const part = message.content[0];
      if (part?.type === "text" && live) await act({ op:"send", text:part.text });
    },
  });
  const announce = useNewFailures(rows, live);
  const job = live ? agent?.job : undefined;
  const empty = emptyTranscript(rows.length, live, running, !!children, direct);
  const turn = hiddenTurn(activity.turn, running, freshActivity(agent));
  const line = useActivityLine(turn.turn, turn.running, live, !!children);
  return <Rows.Provider value={{ byId, dates, target, self, announce, you, scope: act.scope }}><AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="timeline">
      <ThreadPrimitive.Viewport className="scroll">
        <div className="paper">
          {rows.length > limit && <Button className="older" onClick={() => setLimit(n => n + 150)}>Load earlier messages</Button>}
          {/* #1738: until this chat's history has loaded (live), it isn't known to be empty. A small status
              sits where messages will appear, without .threadEmpty, so the composer stays docked and
              nothing jumps when the rows arrive. Cached rows show at once and never get it. The welcome
              (and its centered layout in globals.css) is only for a chat that loaded and is empty. */}
          {empty === "loading" && <p className="m-0 flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground" role="status">
            <Icon name="loading" className="animate-spin motion-reduce:animate-none"/> Loading conversation…
          </p>}
          {empty === "welcome" && <div className="empty threadEmpty">
            <LoxomiMark/>
            <h2>{reason ? "Chat with " + target : "What are we working on?"}</h2>
            {description && <p>{description}</p>}
          </div>}
          {/* #2281: an agent's chat with no direct messages. One quiet line where messages will appear, without
              .threadEmpty, so the composer stays docked; a running turn's line shows below it. */}
          {empty === "direct" && !job && <p className="emptyDirect m-0 py-6 text-center text-sm text-muted-foreground">No direct messages yet</p>}
          <ThreadPrimitive.Messages components={{ UserMessage:Row, AssistantMessage:Row }}/>
          {job && <CurrentJob job={job}/>}
          {line && <TurnActivity text={line}/>}
          {children}
        </div>
      </ThreadPrimitive.Viewport>
      <ThreadPrimitive.ScrollToBottom asChild><Button className="latest"><Icon name="latest"/> Latest</Button></ThreadPrimitive.ScrollToBottom>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider></Rows.Provider>;
}
