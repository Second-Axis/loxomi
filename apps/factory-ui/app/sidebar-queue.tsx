"use client";

import { NavLink } from "@mantine/core";
import { ListChecks } from "lucide-react";
import type { ReactNode } from "react";

// The owner workspace shows one main view at a time.
export type View = "chat" | "settings" | "tasks";

// Opening Settings or the Queue replaces the view; closing it or selecting a
// session returns to the conversation.
export const viewAfter = {
  open: (target: Exclude<View, "chat">): View => target,
  close: (): View => "chat",
  select: (): View => "chat",
};

export function QueueTab({ view, open }: { view: View; open: () => void }) {
  const active = view === "tasks";
  return <NavLink component="button" className="navItem queueTab" active={active}
    aria-current={active ? "page" : undefined} onClick={open} leftSection={<ListChecks/>} label="Queue" noWrap/>;
}

// Queue sits below the workspace controls and directly above the agent and
// session directory, inside the same sidebar (and mobile drawer).
export function SidebarDirectory({ view, openTasks, children }: { view: View; openTasks: () => void; children: ReactNode }) {
  return <>
    <QueueTab view={view} open={openTasks}/>
    {children}
  </>;
}
