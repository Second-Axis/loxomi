"use client";

import { Icon } from "@/components/icons";
import { cn } from "cn";
import { createContext, useContext, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { parts, taskName, type Target } from "../lib/links";
import { overlayActive } from "../lib/overlays";
import type { BoardPlace } from "../lib/message-board";
import type { View } from "./sidebar-queue";

/** What an agent waiting on a card is opened with: its worker id gives what a click does, or undefined when it has no chat here. */
export type ChatWith = (worker:string) => ((from:HTMLElement) => void) | undefined;

/** What was open: the view, and what was open in it. back names the place that Back leads to from here. */
export type Place = Here & { project:string; view:View; chat?:string; back?:string; link?:Clicked };
/** The clicked link: the nth of its kind in its item (a post or a comment) or on the page, and how far down the window it was. */
type Clicked = { to:string; nth:number; top:number; item?:string };
/** The part of a place that only the component showing it knows. parts: what was open in a ticket, so the link in it is there again. */
export type Here = { stream?:string; task?:{ factory?:string; id:number; parts?:string[] }; board?:BoardPlace };
export const HereContext = createContext<Here>({});

/** The page's own view of its chats. chat: the name in the sidebar, or undefined when this person has no such chat. */
export type Places = {
  chat:(id:string) => { name:string; agent:string } | undefined;
  /** The chat of an agent known by its worker id, such as a post's author. */
  chatOf:(agent:string) => string | undefined;
  /** What people call an agent, by its worker id. Undefined for one that isn't here, or from an older host. */
  nameOf:(agent:string) => string | undefined;
  open:(to:Target, from:HTMLElement, here:Here) => void;
  /** Opens Settings › Accounts. */
  accounts?:() => void;
};
export const PlacesContext = createContext<Places | null>(null);
/** Names of retired agents, by id, from the Queue: their finished tasks still show who did them. */
export const NamesContext = createContext<Record<string, string> | undefined>(undefined);
/** The name to show for an agent known by its worker id. The id itself where nobody here knows a name. */
export function useAgentName() {
  const places = useContext(PlacesContext), left = useContext(NamesContext);
  return (agent:string) => places?.nameOf(agent) ?? (left && Object.hasOwn(left, agent) ? left[agent]! : agent);
}

const key = (t:Target) => t.kind + "/" + t.id;
export const chatGone = "This chat is gone, or you can\u2019t open it.";

/** A link an agent put in its text. It shows the page's own name for the target; `children`, the agent's words, show only
 *  where there is no such chat, and then a click says so. It has no address, so it can only ever move this view. */
export function PlaceLink({ to, children, className }:{ to:Target; children?:ReactNode; className?:string }) {
  const places = useContext(PlacesContext), here = useContext(HereContext);
  const [missed, setMissed] = useState(false);
  const name = !places ? undefined : to.kind === "task" ? taskName(to.id) : places.chat(to.id)?.name;
  const click = (el:HTMLElement) => { if (name === undefined) setMissed(true); else places!.open(to, el, here); };
  return <><a role="link" tabIndex={0} data-lm={key(to)} title={name === undefined ? undefined : to.kind === "chat" ? "Open chat" : "Open task"}
    className={cn("cursor-pointer rounded-sm font-medium underline outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)}
    onClick={e => click(e.currentTarget)}
    onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); click(e.currentTarget); } }}>{name ?? children}</a>
    {missed && name === undefined && <span role="status" className="text-muted-foreground"> ({chatGone})</span>}</>;
}

/** Text shown as written, with its links. still: names only, for text inside something that is itself a button. */
export function LinkedText({ text, still = false }:{ text:string; still?:boolean }) {
  const places = useContext(PlacesContext);
  return <>{parts(text).map((p, i) => typeof p === "string" ? p
    : still ? (p.target.kind === "task" ? taskName(p.target.id) : places?.chat(p.target.id)?.name ?? p.words)
      : <PlaceLink key={i} to={p.target}>{p.words}</PlaceLink>)}</>;
}

/** A button for each chat a text links to, for a card whose text can't hold links. except: the agent that has a button already. */
export function LinkedChats({ text, except }:{ text:string; except?:string }) {
  const places = useContext(PlacesContext), here = useContext(HereContext);
  const ids = new Set(parts(text).flatMap(p => typeof p !== "string" && p.target.kind === "chat" ? [p.target.id] : []));
  return <>{[...ids].map(id => {
    const chat = places?.chat(id);
    return chat && chat.agent !== except && <Button key={id} variant="outline" size="sm" className="max-w-full" data-lm={"chat/" + id}
      aria-label={"Open chat with " + chat.name} onClick={e => places!.open({ kind:"chat", id }, e.currentTarget, here)}>
      <Icon name="openChat"/> <span className="truncate">{chat.name}</span></Button>;
  })}</>;
}

// Moving between places. Each one is an entry in the browser's history, so its Back works too.

const same = ({ to, item }:{ to:string; item?:string | undefined }) =>
  [...(item ? document.querySelector('[data-item="' + item + '"]') : document)?.querySelectorAll<HTMLElement>('[data-lm="' + to + '"]') ?? []];
/** Leaves `from` for `to`. link: the link or button that was clicked, found again by its data-lm when the person comes back. */
export function leave(from:Place, to:Place, link?:HTMLElement) {
  const mark = link?.dataset.lm;
  const item = link?.closest<HTMLElement>("[data-item]")?.dataset.item;
  const at = mark ? { ...from, link:{ to:mark, nth:same({ to:mark, item }).indexOf(link!), top:link!.getBoundingClientRect().top, ...(item ? { item } : {}) } } : from;
  // What is in the state already belongs to Next.js, which reloads the page on an entry without it.
  history.replaceState({ ...history.state, lm:at }, "");
  history.pushState({ ...history.state, lm:to }, "");
}
export const placeOf = (state:unknown) => (state as { lm?:Place } | null)?.lm;

const scroller = (el:Element):Element | null => {
  for (let up = el.parentElement; up; up = up.parentElement) if (/auto|scroll/.test(getComputedStyle(up).overflowY)) return up;
  return null;
};
/** Whether a mouse or a trackpad made this click, so the cursor may go to the message field. A key or a screen reader clicks
 *  with detail 0 and keeps its place in the list. On a touch screen the field would bring up the keyboard. */
export const byMouse = (e:{ detail:number; nativeEvent:Event }) => e.detail > 0
  && (e.nativeEvent as PointerEvent).pointerType !== "touch" && matchMedia("(pointer: fine)").matches;

let stop = () => {};
const leaves = /^(Tab|Enter|Escape|Arrow|Page|Home|End)/;
const field = "input, textarea, select, [contenteditable]";
/** After a move: focus goes to the clicked link when coming back, else to the message field. What is needed may still be
 *  loading, so this looks for up to 5 s and holds the place while the chat lays itself out. A key or a click ends it.
 *  On the way to the message field, letters don't end it: they are meant for the field. An open dialog or menu keeps the
 *  cursor, and so does another field. */
export function settle(place:Place) {
  stop();
  const { link } = place;
  if (!link && place.view !== "chat") return;
  const find = () => link ? same(link)[link.nth]
    : document.querySelector<HTMLElement>("main .dock textarea:not(:disabled)");
  const started = Date.now();
  let found = 0;
  const timer = setInterval(() => {
    const el = find();
    if (el && !found) {
      const at = document.activeElement;
      if (!link && overlayActive()) return;
      if (!link && at !== el && at?.matches(field)) return stop();
      found = Date.now();
      el.focus({ preventScroll:true });
      // A new field starts with the cursor before its draft. What is typed goes on after it.
      if (el instanceof HTMLTextAreaElement && !el.selectionEnd) el.setSelectionRange(el.value.length, el.value.length);
    }
    if (el && link) {
      const box = el.getBoundingClientRect();
      // As far down the window as it was, unless the window is smaller now.
      if (link.top > 60 && link.top + box.height < innerHeight - 60) scroller(el)?.scrollBy(0, box.top - link.top);
      else if (box.top < 60 || box.bottom > innerHeight - 60) el.scrollIntoView({ block:"center" });
    }
    if (found ? !link || Date.now() - found > 800 : Date.now() - started > 5000) stop();
  }, 50);
  const events = ["keydown", "pointerdown", "wheel"];
  const end = (e:Event) => { if (link || e.type === "pointerdown" || leaves.test((e as KeyboardEvent).key ?? "")) stop(); };
  events.forEach(e => addEventListener(e, end, { capture:true, passive:true }));
  stop = () => { clearInterval(timer); events.forEach(e => removeEventListener(e, end, { capture:true })); stop = () => {}; };
}
