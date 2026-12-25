"use client";

import { Icon } from "@/components/icons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { awaitingText, busyText, checkingText, expiredText, lost, uncertainText, type Pending, type Waits } from "../lib/pending";
import { connectText, localTimes } from "../lib/activity";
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

// Why a message waits for an account (task 1494), in the host's words, and what its sender can do. received: the message
// itself stands in the chat above, so it is only quoted here.
function Waiting({ item, told, sendNow, cancel, connect }: { item: Pending & { waits: Waits }; told: boolean;
  sendNow?: ((key: string) => void) | undefined; cancel?: ((key: string) => void) | undefined; connect?: (() => void) | undefined }) {
  const { text, times, since, ready, connect: account } = item.waits, at = clock(since);
  return <Alert role="status" className="mt-1.5">
    <Icon name="waiting"/>
    <AlertDescription className="[overflow-wrap:anywhere]">
      {item.received && item.text && <span className="block truncate text-foreground">“{item.text}”</span>}
      {!told && localTimes(text, times, Date.now())}
      {!ready && at && <span className="block">Waiting since {new Date(since).toDateString() === new Date().toDateString() ? at : new Date(since).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.</span>}
      {item.problem && <span className="block text-destructive" role="alert">{item.problem}</span>}
    </AlertDescription>
    <div className="col-start-2 mt-1.5 flex flex-wrap gap-1.5">
      {ready && sendNow && <Button size="sm" disabled={item.removing} onClick={() => sendNow(item.key)}>Send now</Button>}
      {!told && !ready && account && connect && <Button variant="outline" size="sm" onClick={connect}>{connectText(account)}</Button>}
      {cancel && <Button variant="ghost" size="sm" disabled={item.removing} onClick={() => cancel(item.key)}>Take back</Button>}
    </div>
  </Alert>;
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
export default function PendingList({ items, target, retry, resend, remove, cancel, sendNow, connect }: {
  items: Pending[]; target: string; retry: (key: string) => void; resend: (key: string) => void; remove: (key: string) => void;
  cancel?: (key: string) => void; sendNow?: (key: string) => void; connect?: (() => void) | undefined;
}) {
  if (!items.length) return null;
  // Several messages wait for the same reason, which is said once.
  const first = new Map(items.flatMap(i => i.waits && !i.waits.ready ? [[i.waits.text, i.key] as const] : []).reverse());
  return <ol className="pendingList" aria-label={"Messages for " + target}>
    {items.map(item => {
      const failed = item.state === "failed", dropped = item.state === "dropped", stuck = failed || dropped;
      const checking = item.state === "checking", steered = !stuck && !!item.steered;
      // #1631: after a reload, a send the host holds until its images come again: say so, Remove only.
      const awaiting = item.state === "waiting" && !!item.awaiting && lost(item), until = awaiting ? clock(item.expiresAt) : "";
      const waits = item.state === "waiting" && item.waits
        ? <Waiting item={{ ...item, waits: item.waits }} told={!item.waits.ready && first.get(item.waits.text) !== item.key} sendNow={sendNow} cancel={cancel} connect={connect}/> : null;
      if (item.received) return <li key={item.key}>{waits}</li>;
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
            {item.state === "waiting" && cancel && !item.steer && !waits && <Button variant="ghost" size="icon-xs" className="pendingRemove"
              aria-label="Remove message" title="Remove message" disabled={item.removing} onClick={() => cancel(item.key)}><Icon name="close"/></Button>}
          </>}
        </article>
        {/* Outside the faded bubble, so the note keeps the muted token's full contrast. */}
        {waits}
        {note && <p className="mt-1 text-right text-xs text-muted-foreground">{note}</p>}
      </li>;
    })}
  </ol>;
}
