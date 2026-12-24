"use client";

import { Icon } from "@/components/icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { awaitingText, busyText, checkingText, expiredText, lost, uncertainText, type Pending } from "../lib/pending";
import { AttachmentChips } from "./attachment-chips";
import { base64Size } from "./composer-files";

// When the host cancels an awaiting send, in the viewer's local time; nothing if unreadable.
function clock(iso?: string) {
  const at = iso ? new Date(iso) : undefined;
  return at && !Number.isNaN(at.getTime()) ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
}
// What a reloaded entry lost: the bytes of its images, its files, or both.
function lostText(item: Pending, failed: boolean) {
  const images = !!item.placeholders || !!item.imagesUnknown;
  const what = images && item.listedFiles?.length ? "attachments" : images ? "images" : "files";
  return " Its " + what + " weren't kept after the reload" + (failed ? ", so it can't be retried." : ".");
}

// Messages sent but not yet picked up, in send order, below the live turn. They look like the
// user's own messages, only quieter. No visible queued, position or sending text (#745 rev 4):
// assistive tech gets aria-busy and a hidden "Waiting for <agent>". Failures are explicit:
// uncertain delivery says "Delivery uncertain" (never the host's text) and offers Retry (same key);
// a drop or a definite refusal keeps its own copy and offers Resend (new key); both offer Remove.
// An uncertain entry whose images are placeholders (bytes not kept after a reload) has no Retry.
// An entry the host acked into the running turn (steered) has nothing to remove: it shows a quiet
// "Sending to the running turn" and no actions until its own message.user (or drop) settles it.
// An uncertain outcome before the chat knows whether the host replays acks (checking) shows a quiet
// "Checking whether it was sent…" and no actions until the host's listing settles it. A 429 says
// the host is busy with images and offers the same-key Retry.
// Files show as chips (name and size, never contents): from the bytes this page still holds, or from
// the host's listing after a reload, where they can't be sent again. A host refusal that named a file
// marks that chip; a definite refusal of files (refused) offers Remove only.
// shadcn/ui only (Button, Alert, Badge); the bubble reuses the timeline's .human/.plain look.
export default function PendingList({ items, target, retry, resend, remove, cancel }: {
  items: Pending[]; target: string; retry: (key: string) => void; resend: (key: string) => void; remove: (key: string) => void;
  cancel?: (key: string) => void;
}) {
  if (!items.length) return null;
  return <ol className="pendingList" aria-label={"Messages for " + target}>
    {items.map(item => {
      const failed = item.state === "failed", dropped = item.state === "dropped", stuck = failed || dropped;
      const checking = item.state === "checking", steered = !stuck && !!item.steered;
      // #1631: after a reload, a send the host holds until its images come again: say so, Remove only.
      const awaiting = item.state === "waiting" && !!item.awaiting && lost(item), until = awaiting ? clock(item.expiresAt) : "";
      const note = checking ? checkingText : steered ? "Sending to the running turn" : "";
      return <li key={item.key} className={"entry pending" + (stuck || awaiting ? " failed" : "")} aria-busy={!stuck && !awaiting}>
        <article className="human" aria-label="User message">
          {(item.images.length > 0 || !!item.placeholders) && <ul className="pendingImages" aria-label="Attached images">
            {/* eslint-disable-next-line @next/next/no-img-element -- local data: preview of the outgoing bytes */}
            {item.images.map((image, i) => <li key={i}><img src={"data:" + image.mediaType + ";base64," + image.data} alt=""/></li>)}
            {Array.from({ length: item.placeholders ?? 0 }, (_, i) => <li key={"p" + i} className="pendingPlaceholder">
              <Icon name="image"/><span className="sr-only">Image attachment</span></li>)}
          </ul>}
          <AttachmentChips className="mb-1.5 justify-end" error={item.fileError}
            files={item.files?.length ? item.files.map(f => ({ name: f.name, size: base64Size(f.data) })) : item.listedFiles}/>
          {(item.text || !(item.files?.length || item.listedFiles?.length || item.images.length || item.placeholders || item.imagesUnknown)) && <div className="plain">{item.text}</div>}
          {awaiting ? <Alert className="pendingError">
            <AlertDescription>{awaitingText}{until && <span className="block text-muted-foreground">Cancelled automatically at {until}.</span>}</AlertDescription>
            {cancel && <div className="pendingActions">
              <Button variant="ghost" size="sm" aria-label="Remove message" disabled={item.removing} onClick={() => cancel(item.key)}><Icon name="close"/> Remove</Button>
            </div>}
          </Alert> : stuck ? <Alert variant="destructive" className="pendingError">
            <AlertDescription>{failed ? item.error === busyText ? busyText : uncertainText : item.error || "Couldn't send."}
              {lost(item) && item.error !== expiredText ? lostText(item, failed) : ""}</AlertDescription>
            <div className="pendingActions">
              {failed && !lost(item) && <Button variant="outline" size="sm" onClick={() => retry(item.key)}><Icon name="retry"/> Retry</Button>}
              {dropped && !lost(item) && !item.refused && <Button variant="outline" size="sm" onClick={() => resend(item.key)}><Icon name="resend"/> Resend</Button>}
              <Button variant="ghost" size="sm" onClick={() => remove(item.key)}><Icon name="close"/> Remove</Button>
            </div>
          </Alert> : !note && <>
            <span className="sr-only">Waiting for {target}</span>
            {/* The host can't take back a steer it is holding for the running turn (#648: not_queued). */}
            {item.state === "waiting" && cancel && !item.steer && <Button variant="ghost" size="icon-xs" className="pendingRemove"
              aria-label="Remove message" title="Remove message" disabled={item.removing} onClick={() => cancel(item.key)}><Icon name="close"/></Button>}
          </>}
        </article>
        {/* Outside the faded bubble, so the note keeps the muted token's full contrast. */}
        {note && <p className="mt-1 text-right text-xs text-muted-foreground">{note}</p>}
      </li>;
    })}
  </ol>;
}
