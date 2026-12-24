"use client";

import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatBytes } from "./composer-files";

// Attached files as plain-text chips: a file icon, the name (truncated, the full name in its title)
// and a human size. Names are text only: never a link, never HTML, never the contents (#1611).
// shadcn/ui only: Badge for a read-only chip, Button for Remove, the project's tokens otherwise.

export type Chip = { name: string; size: number };

// Read-only: a sent message's files (timeline) or a pending entry's. `error` marks the file a host
// error named (by its index).
export function AttachmentChips({ files, error, className }: { files?: Chip[]; error?: number; className?: string }) {
  if (!files?.length) return null;
  return <ul className={cn("m-0 flex list-none flex-wrap gap-1.5 p-0", className)} aria-label="Attached files">
    {files.map((file, i) => <li key={i} className="max-w-full">
      <Badge variant={i === error ? "destructive" : "outline"} className="h-auto max-w-full justify-start py-1 font-normal">
        <Icon name={i === error ? "warning" : "file"} plain/>
        <span className="min-w-0 truncate" title={file.name}>{file.name}</span>
        <span className="shrink-0 text-muted-foreground"><span className="sr-only">, </span>{formatBytes(file.size)}</span>
      </Badge>
    </li>)}
  </ul>;
}

// The composer's files, each removable, with why it can't be sent (over a limit, unreadable, a host
// that takes images only) on its own chip. Remove carries data-remove, so focus can move on.
export function FileChips({ items, remove, disabled }: {
  items: { id: string; name: string; size: number; error?: string }[]; remove: (id: string) => void; disabled: boolean;
}) {
  if (!items.length) return null;
  return <ul className="m-0 mb-2 flex list-none flex-wrap gap-1.5 p-0" aria-label="Attached files">
    {items.map(item => {
      const problem = item.error ? "chipError_" + item.id : undefined;
      return <li key={item.id}
        className={cn("flex max-w-full min-w-0 flex-wrap items-center gap-1.5 rounded-md border bg-muted/40 py-1 pr-1 pl-2 text-xs text-foreground",
          item.error ? "border-destructive" : "border-border")}>
        <Icon name={item.error ? "warning" : "file"} className="size-3.5 shrink-0 text-muted-foreground"/>
        <span className="max-w-56 min-w-0 truncate" title={item.name}>{item.name}</span>
        <span className="shrink-0 text-muted-foreground"><span className="sr-only">, </span>{formatBytes(item.size)}</span>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={"Remove " + item.name} title={"Remove " + item.name}
          aria-describedby={problem} data-remove={item.id} disabled={disabled} onClick={() => remove(item.id)}><Icon name="close"/></Button>
        {item.error && <span id={problem} className="basis-full text-destructive">{item.error}</span>}
      </li>;
    })}
  </ul>;
}
