"use client";

import type { ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Icon } from "@/components/icons";

export function Heading({ title, children }:{ title:string; children?:ReactNode }) {
  return <header className="flex flex-col gap-1.5">
    <h2 className="text-lg font-semibold [overflow-wrap:anywhere]">{title}</h2>
    {children && <div className="flex max-w-[65ch] flex-col gap-1 text-muted-foreground">{children}</div>}
  </header>;
}
export const Trouble = ({ children }:{ children:ReactNode }) =>
  <Alert variant="destructive"><Icon name="warning"/><AlertDescription className="[overflow-wrap:anywhere]">{children}</AlertDescription></Alert>;
export const Working = ({ children }:{ children:ReactNode }) =>
  <p role="status" className="flex items-center gap-2 text-muted-foreground"><Icon name="loading" className="size-4 shrink-0 animate-spin motion-reduce:animate-none"/><span>{children}</span></p>;
