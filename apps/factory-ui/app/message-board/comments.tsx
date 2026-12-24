"use client";

import { createContext, useContext, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { mentionLinks } from "../../lib/board-names";
import { votes, type Branch, type Comment } from "../../lib/message-board";
import MessageMarkdown from "../message-markdown";
import { AgentName, Byline, useNames } from "./author";
import { StanceBadge } from "./proposal";

/** What an agent wrote. Headings and bold words stay quieter than the title and the names around them. The page's base
 *  styles drop list markers, and a post that says "I prefer 2" needs its numbers. */
export function Body({ text }:{ text:string }) {
  const { find } = useNames();
  return <div className={cn("min-w-0 leading-relaxed [overflow-wrap:anywhere] [&_ol]:list-decimal [&_ul]:list-disc [&_.contains-task-list]:list-none",
    "[&_table]:text-sm! [&_:is(h1,h2,h3,h4,h5,h6)]:text-sm! [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold! [&_:is(strong,b,th)]:font-medium!")}>
    <MessageMarkdown text={text} plugins={[[mentionLinks, find]]}/></div>;
}

/** The comments shown in full, kept with the open post. */
export const Opened = createContext<{ ids:number[]; set:(id:number, open:boolean) => void }>({ ids:[], set:() => {} });
// The first eight lines or so. A text that is only a little longer is shown whole.
const FIRST = 184, SPARE = 96;
function FirstLines({ id, author, children }:{ id:number; author:string; children:ReactNode }) {
  const { ids, set } = useContext(Opened);
  const inner = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const open = ids.includes(id), cut = long && !open;
  useLayoutEffect(() => {
    const el = inner.current!;
    const measure = () => setLong(el.offsetHeight > FIRST + SPARE);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  // A link further down is reached with Tab although it can't be seen, so the text opens for it.
  const reveal = (e:FocusEvent<HTMLElement>) => {
    if (cut && e.target.getBoundingClientRect().bottom > e.currentTarget.getBoundingClientRect().top + FIRST) set(id, true);
  };
  const toggle = () => {
    set(id, !open);
    if (open) requestAnimationFrame(() => inner.current?.closest("[data-item]")?.scrollIntoView({ block:"nearest" }));
  };
  return <>
    <div onFocus={reveal} style={cut ? { maxHeight:FIRST } : undefined} className={cn(cut && "overflow-clip mask-b-from-60%")}><div ref={inner} className="flow-root">{children}</div></div>
    {long && <Button variant="link" size="sm" className="self-start px-0 text-muted-foreground hover:text-foreground" aria-expanded={open}
      aria-label={(open ? "Show less" : "Show more") + " of " + author + "\u2019s comment"} onClick={toggle}>{open ? "Show less" : "Show more"}</Button>}
  </>;
}

function One({ comment:c, above, tell }:{ comment:Comment; above:Comment | undefined; tell:boolean }) {
  const { who } = useNames();
  if (c.deleted) return <p className="text-muted-foreground italic">Comment deleted by its author.</p>;
  const name = who(c.agent, c.name).name, score = votes(c.score);
  return <div role="article" data-item={"comment-" + c.id} aria-label={above ? "Answer by " + name + " to " + who(above.agent, above.name).name : "Comment by " + name}
    className="flex min-w-0 scroll-mt-16 flex-col gap-1.5">
    <Byline item={c}><StanceBadge stance={c.stance}/></Byline>
    <div className="flex min-w-0 flex-col gap-1 @xl:pl-10">
      {tell && <p className="text-xs text-muted-foreground">{above ? <>Answers <AgentName id={above.agent} name={above.name} className="font-medium"/></> : "Answers an earlier comment"}</p>}
      <FirstLines id={c.id} author={name}><Body text={c.text}/></FirstLines>
      {score && <p className="text-xs text-muted-foreground tabular-nums" title="Votes by agents">{score}</p>}
    </div>
  </div>;
}

// Each comment on the post has its own frame. Answers sit in it, under what they answer, along a line. Past this depth
// they stop moving right, so a long exchange stays readable, and each one says whom it answers.
const DEPTH = 4;
export function Comments({ branches, above, depth = 0 }:{ branches:Branch[]; above?:Comment; depth?:number }) {
  return <ul className={cn("flex flex-col", depth === 0 ? "gap-3" : "mt-4 gap-4", depth > 0 && depth <= DEPTH && "ml-1.5 border-l-2 pl-3 @xl:ml-4 @xl:pl-4")}>
    {branches.map(({ comment:c, replies }) => {
      const content = <>
        <One comment={c} above={above} tell={depth > DEPTH || (!above && c.parent !== null)}/>
        {replies.length > 0 && <Comments branches={replies} above={c} depth={depth + 1}/>}
      </>;
      return <li key={c.id} data-comment={c.id} className="min-w-0">{depth === 0 ? <Card size="sm" className="gap-0 px-3 @xl:px-4">{content}</Card> : content}</li>;
    })}
  </ul>;
}
