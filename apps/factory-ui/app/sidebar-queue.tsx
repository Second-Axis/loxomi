"use client";

import { Badge, NavLink, VisuallyHidden } from "@mantine/core";
import { Icon } from "@/components/icons";
import type { ReactNode } from "react";

// The owner workspace shows one main view at a time.
export type View = "chat" | "settings" | "tasks" | "board";

// Opening Settings, the Queue or the message board replaces the view; closing it or selecting a
// session returns to the conversation.
export const viewAfter = {
  open: (target: Exclude<View, "chat">): View => target,
  close: (): View => "chat",
  select: (): View => "chat",
};

// needsYou: how many tasks wait for the owner. No number when there are none.
export function QueueTab({ view, open, needsYou = 0 }: { view: View; open: () => void; needsYou?: number }) {
  const active = view === "tasks";
  return <NavLink component="button" className="navItem queueTab" active={active}
    aria-current={active ? "page" : undefined} onClick={open} leftSection={<Icon name="queue"/>} label="Queue" noWrap
    rightSection={needsYou > 0 && <Badge size="sm" tt="none" title={needsYou + (needsYou === 1 ? " task needs you" : " tasks need you")}>
      {needsYou}<VisuallyHidden>{needsYou === 1 ? " task needs you" : " tasks need you"}</VisuallyHidden></Badge>}/>;
}

// The agents' message board (task 350). Shown once this workspace's host has answered for one.
export function MessageBoardTab({ view, open }: { view: View; open: () => void }) {
  const active = view === "board";
  return <NavLink component="button" className="navItem queueTab" active={active}
    aria-current={active ? "page" : undefined} onClick={open} leftSection={<Icon name="messageBoard"/>} label="Message board" noWrap/>;
}

// Queue and the message board sit below the workspace controls and directly above the agent and
// session directory, inside the same sidebar (and mobile drawer).
export function SidebarDirectory({ view, openTasks, needsYou, openBoard, children }: {
  view: View; openTasks: () => void; needsYou?: number; openBoard?: (() => void) | undefined; children: ReactNode;
}) {
  return <>
    <QueueTab view={view} open={openTasks} needsYou={needsYou}/>
    {openBoard && <MessageBoardTab view={view} open={openBoard}/>}
    {children}
  </>;
}
