"use client";

import { Paper, Textarea } from "@mantine/core";
import { Button, Picker } from "./ui";
import { Button as UIButton } from "@/components/ui/button";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "@/components/icons";
import { agentTextLimit, agentTextLimitText, type Attachment, type AttachmentCapability, type AutoStep, type FileAttachment, imagesNeedText, type ModelOption } from "../lib/protocol";
import { modelMenu } from "../lib/model-menu";
import type { Act } from "../lib/client";
import "./composer.css";
import { EffortMenu } from "./effort-menu";
import PendingList from "./pending-list";
import { chatKey, hostNote, onLedger, queueFor, type Ack, type Listed, type Pending } from "../lib/pending";
import { addedText, admit, announceAgain, dropHandlers, encodeAny, encodeFile, formatBytes, limitsFor, pasted, plan, sanitizeName, type Item } from "./composer-files";
import { FileChips } from "./attachment-chips";
import { clearDraftIf, draftFor, subscribeDraft, writeDraft, type DraftFile } from "../lib/chat-memory";

let attachments = 0;   // attachment ids stay unique across mounts, so a restored draft never collides

// Removable thumbnails of the raster images that go under `images`. Each has a stable id, and its
// object URL is revoked when it goes. Other files are chips (attachment-chips), never previewed.
export function Thumbnails({ items, remove, disabled }:{ items:Item[]; remove:(id:string)=>void; disabled:boolean }) {
  if (!items.length) return null;
  return <ul className="thumbs" aria-label="Attached images">{items.map(item => <li key={item.id} className="thumb">
    {/* eslint-disable-next-line @next/next/no-img-element -- local blob: preview, never optimised */}
    <img src={item.url} alt="" draggable={false}/>
    <span className="thumbName" title={item.file.name}>{item.file.name}</span>
    <UIButton type="button" variant="ghost" size="icon-xs" className="thumbRemove" aria-label={"Remove " + item.file.name}
      title={"Remove " + item.file.name} data-remove={item.id} disabled={disabled} onClick={() => remove(item.id)}><Icon name="removeImage"/></UIButton>
  </li>)}</ul>;
}

// attach: this chat's declared attachment capability (#1607). undefined while the chat's detail is
// still loading; null when the host declared none, so it takes images only and `files` never goes.
// member: a teammate's composer (task 317). Text only: no attachments, model, effort or steering, which are the owner's.
// connect: leads to Settings › Accounts, where a message waits because no account has room.
// agent: an agent's main chat. Interim (#1611 r24): there a file-only send needs text until the host
// declares attachments.fileOnly, since dcd052a's agent inbox refuses an empty task text.
export default function Composer({ target, act, busy, disabled, owner, canChat, reason, model, models, auto, stop, running, info, attach, agent, member = false, connect }: {
  info?:string; member?:boolean; connect?:(() => void) | undefined;
  target:string; act:Act; busy:boolean; disabled:boolean; owner:boolean; canChat:boolean; reason:string;
  model?:string|null; models?:ModelOption[]; auto?:AutoStep[]; stop:()=>void; running:boolean; attach?:AttachmentCapability|null; agent?:boolean;
}) {
  // This chat's unsent text and images live in the shared draft store, so they come back when the
  // user returns. Without a chat scope (tests, previews) the draft is private to this mount.
  const scope = act.scope ? chatKey(act.scope) : "";
  const local = useId();
  const chat = scope ? "draft:" + scope : "local:" + local;
  const saved = useSyncExternalStore(useCallback((fn:() => void) => subscribeDraft(chat, fn), [chat]),
    () => draftFor(chat), () => draftFor(chat));
  const draft = saved.text;
  const edit = (text:string) => { writeDraft(chat, { text }); };
  useEffect(() => () => { if (!scope) writeDraft(chat, { text:"", files:[] }); }, [chat]);
  const [warning, warn] = useState("");
  const [notice, setNotice] = useState("");
  const [announced, announce] = useState("");   // screen readers only: what the last pick, drop or paste attached
  const [encoding, setEncoding] = useState(false);
  const [over, setOver] = useState(false);
  // A file that couldn't be read when sent, by attachment id: it says so on its chip until removed.
  const [unread, setUnread] = useState<Record<string, string>>({});
  const picker = useRef<HTMLInputElement>(null);
  const dock = useRef<HTMLElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const limits = useMemo(() => limitsFor(attach), [attach]);
  const known = attach !== undefined;
  // How the draft goes out (composer-files plan): which files are images, which are files, and why
  // any of them can't go. Recomputed when the files or this chat's capability change.
  const planned = useMemo(() => plan(saved.files.map(f => f.file), limits, known), [saved.files, limits, known]);
  // Previews are per mount: each image that goes under `images` gets a blob: URL here, revoked when
  // it goes or on unmount. Every other file is a chip and never gets a URL.
  const urls = useRef(new Map<string, string>());
  const shown = useMemo(() => {
    const thumbs:Item[] = [], chips:{ id:string; name:string; size:number; error?:string }[] = [];
    saved.files.forEach((f, n) => {
      const p = planned.items[n], error = unread[f.id] ?? p?.error;
      if (p?.kind === "image" && !error) {
        let url = urls.current.get(f.id);
        if (!url) urls.current.set(f.id, url = URL.createObjectURL(f.file));
        thumbs.push({ ...f, url });
      } else chips.push({ id:f.id, name:sanitizeName(f.file.name), size:f.file.size, ...(error ? { error } : {}) });
    });
    return { thumbs, chips };
  }, [saved.files, planned, unread]);
  useEffect(() => {
    const keep = new Set(shown.thumbs.map(f => f.id));
    for (const [id, url] of urls.current) if (!keep.has(id)) { URL.revokeObjectURL(url); urls.current.delete(id); }
  }, [shown]);
  useEffect(() => () => { urls.current.forEach(url => URL.revokeObjectURL(url)); urls.current.clear(); }, []);
  const live = useRef<DraftFile[]>(saved.files);
  live.current = saved.files;
  const setFiles = (next:DraftFile[]) => { writeDraft(chat, { files:next.map(({ id, file }) => ({ id, file })) }); live.current = next; };
  const sendsFiles = planned.items.some(i => i.kind === "file");
  const needsText = !!agent && attach?.fileOnly !== true;
  // Task 532: images go without text where the host takes them so; an older host gets told why Send is off.
  const sendsImages = planned.items.some(i => i.kind === "image");
  const bare = sendsFiles ? !needsText : sendsImages && attach?.imageOnly === true;
  const textNote = draft.trim() ? "" : needsText && sendsFiles ? "Add a message to send files to an agent."
    : sendsImages && !sendsFiles && !bare && known ? imagesNeedText : "";
  const lock = disabled || busy || encoding;
  const canAttach = useRef(false);
  canAttach.current = canChat && !lock && !member;
  const steer = !member && draft.startsWith("/steer ");
  // #2794: an agent's main chat takes at most agentTextLimit characters of what goes out (after "/steer "). Over it,
  // Send stays off and the draft keeps every character (the textarea still allows 100,000, so a paste is never cut);
  // from 90% a count shows, as described text rather than a live region, so typing isn't read out.
  const outgoing = steer ? draft.length - 7 : draft.length;
  const tooLong = !!agent && outgoing > agentTextLimit;
  const count = agent && outgoing >= agentTextLimit * 0.9
    ? outgoing.toLocaleString("en-US") + " / " + agentTextLimit.toLocaleString("en-US") + " characters" : "";
  // The agent notes explain a disabled Send, so they outrank the transient "Attached" notice.
  const detail = warning || (tooLong ? agentTextLimitText : "") || textNote || notice || reason || info;
  // The field is described by the note and the count. Mantine's Input writes its own aria-describedby (from its
  // description and error) over a passed one, so it never reached the DOM; set on the element itself (#2794).
  const describedBy = [detail && "composeDetail", count && "composeCount"].filter(Boolean).join(" ");
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    if (describedBy) el.setAttribute("aria-describedby", describedBy);
    else el.removeAttribute("aria-describedby");
  }, [describedBy]);
  // Send queues behind a running turn, like Codex. Steering is only the explicit /steer.
  const action = steer ? "Steer" : "Send";
  // While a turn runs, the owner's round button is Stop until there is something to send: typed text or an
  // attachment turns it back into Send, and clearing them makes it Stop again. It stays one button in one place.
  const stopping = owner && running && !draft.trim() && !saved.files.length;
  const sendOff = !canChat || lock || tooLong || (!draft.trim() && !bare);
  // This conversation's outgoing messages, kept per session and stream across remounts.
  const queue = queueFor(scope || "unscoped:" + target);
  const pending = useSyncExternalStore(queue.subscribe, queue.snapshot, queue.snapshot);

  // Same rules for drops, the picker and paste: any file joins the draft, and one that can't be
  // sent says why on its own chip (composer-files plan).
  function add(chosen:File[]) {
    const { added, problems } = admit(live.current.map(i => i.file), chosen);
    const made = added.map(file => ({ id:"att_" + ++attachments, file }));
    if (made.length) setFiles([...live.current, ...made]);
    warn(problems.join(" "));
    setNotice("");
    announce(prev => announceAgain(prev, addedText(added)));
  }
  // After a removal, focus moves to the next attachment's Remove, or to the message field.
  const focusAfter = useRef<string | null | undefined>(undefined);
  function remove(id:string) {
    const order = [...shown.thumbs.map(t => t.id), ...shown.chips.map(c => c.id)];
    focusAfter.current = order[order.indexOf(id) + 1] ?? null;
    setFiles(live.current.filter(i => i.id !== id));
    setUnread(u => { if (!(id in u)) return u; const next = { ...u }; delete next[id]; return next; });
    setNotice(""); announce("");
  }
  useEffect(() => {
    const next = focusAfter.current;
    if (next === undefined) return;
    focusAfter.current = undefined;
    const button = next ? dock.current?.querySelector<HTMLElement>("[data-remove=\"" + next + "\"]") : null;
    (button ?? textarea.current)?.focus();
  }, [saved.files]);
  // Attachments and the draft belong to their chat and never follow the user elsewhere: a different
  // chat reads its own draft. Notices are about this chat only, so they reset on a switch.
  const shownFor = useRef(chat);
  useEffect(() => {
    if (shownFor.current === chat) return;
    shownFor.current = chat;
    warn(""); setNotice(""); announce("");
  }, [chat]);
  // Drops anywhere on the page land here while the composer is mounted. File drags are always
  // prevented so the browser never navigates away; files are only added when chat is possible.
  useEffect(() => {
    const h = dropHandlers({ accept:() => canAttach.current, add, over:setOver });
    const opts = { capture:true };
    window.addEventListener("dragenter", h.dragenter, opts);
    window.addEventListener("dragover", h.dragover, opts);
    window.addEventListener("dragleave", h.dragleave, opts);
    window.addEventListener("drop", h.drop, opts);
    window.addEventListener("keydown", h.escape, opts);
    return () => {
      window.removeEventListener("dragenter", h.dragenter, opts);
      window.removeEventListener("dragover", h.dragover, opts);
      window.removeEventListener("dragleave", h.dragleave, opts);
      window.removeEventListener("drop", h.drop, opts);
      window.removeEventListener("keydown", h.escape, opts);
      h.reset();
    };
  }, []);
  const actNow = useRef(act);
  actNow.current = act;
  // The queue sends one at a time with this conversation's act, and learns pickups from its stream.
  // After a switch the queue keeps sending with its own conversation's act, never the new one,
  // so messages left waiting in A still go to A while B is open.
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  useEffect(() => {
    const own = act, mine = scope;
    const send = (item:Pending) => (scopeNow.current === mine ? actNow.current : own)({ op:"send", text:item.text, requestKey:item.key,
      ...(item.images.length ? { images:item.images } : {}), ...(item.files?.length ? { files:item.files } : {}),
      ...(item.steer ? { steer:true } : {}) }, { queue:true }).then(r => {
      const ack = (r ?? {}) as Ack;
      // Where pickup isn't keyed the entry leaves on its ack, so say what the host did with it, as
      // before #745 ("Queued · position N"). Only in the chat it was sent from, while it is shown.
      const note = hostNote(ack, item.key);
      if (note && scopeNow.current === mine) setNotice(note);
      return ack;
    });
    queue.send = send;
    queue.now = key => (scopeNow.current === mine ? actNow.current : own)({ op:"send-now", requestKey:key }, { queue:true });
    queue.unsend = key => (scopeNow.current === mine ? actNow.current : own)({ op:"unsend", requestKey:key }, { queue:true });
    void queue.pump();
    const session = act.scope?.session, stream = String(act.scope?.stream ?? "main");
    // After a reload, entries come back only from the host's own listing (#648). A host without
    // the route, or after a host restart, lists nothing and the entries are honestly gone. The
    // listing exists only where pickup is keyed (#648), so restored entries settle by their key, and
    // its answer is also how this chat learns the host replays acks by key (#1261 rev 25).
    if (act.scope) queue.load(() => own({ op:"queued" }, { queue:true })
      .then(r => ((r as { inputs?: Listed[] } | undefined)?.inputs) ?? []), stream);
    const off = typeof session === "string" ? onLedger(session, events => queue.seen(events, stream)) : () => {};
    return off;
  }, [queue]);
  async function send() {
    const files = live.current;
    const out = plan(files.map(f => f.file), limits, known);
    // A message needs text, unless it carries files (#1607) or images (task 532): those go with text "".
    const alone = out.items.some(i => i.kind === "file") ? !needsText : out.items.length > 0 && attach?.imageOnly === true;
    if (lock || !canChat || tooLong || (!draft.trim() && !alone)) return;
    warn(""); setNotice(""); announce("");
    if (steer && files.length) { warn("Explicit steering accepts text only."); return; }
    if (steer && !draft.slice(7).trim()) { warn("Write the correction after /steer."); return; }
    if (!out.ok || files.some(f => unread[f.id])) { warn("Remove the attachments marked above, then send."); return; }
    // Send and an explicit /steer both show at once as a pending entry (with Send's images), and the
    // composer is free for the next one. A /steer goes with steer:true under its own key (#648): the
    // host stamps it when the running turn takes it, or drops it to its author if that turn stops
    // first, so the entry settles by the same key rules. With no turn running it queues as a send.
    // A failure stays on the entry with Retry and Remove. The entry goes to the conversation it was
    // written in. If the user switched while images were encoding, the new conversation's draft and
    // attachments are left alone. Images and files are read as their exact bytes, in order; a file
    // that can't be read stays in the draft with that said on its chip, and nothing is sent.
    const from = chat, into = queue, text = draft.trim() ? draft : "", token = saved.revision;
    setEncoding(true);
    try {
      if (steer) into.add(text.slice(7), [], undefined, true);
      else {
        const read = await Promise.allSettled(out.items.map(p => p.kind === "image" ? encodeFile(p.file) : encodeAny(p.file)));
        const failed = read.flatMap((r, n) => r.status === "rejected" ? [[files[n].id, (r.reason as Error).message] as const] : []);
        if (failed.length) {
          if (shownFor.current === from) { setUnread(u => ({ ...u, ...Object.fromEntries(failed) })); warn(failed.map(f => f[1]).join(" ")); }
          return;
        }
        const value = (n:number) => (read[n] as PromiseFulfilledResult<Attachment | FileAttachment>).value;
        const images = out.items.flatMap((p, n) => p.kind === "image" ? [value(n) as Attachment] : []);
        const sent = out.items.flatMap((p, n) => p.kind === "file" ? [value(n) as FileAttachment] : []);
        into.add(text, images, undefined, false, sent);
      }
      clearDraftIf(from, token);
    } catch (e) { if (shownFor.current === from) warn((e as Error).message); }
    finally { setEncoding(false); }
  }
  const attachLabel = limits.files ? "Attach files" : "Attach images";
  const hint = !known ? "" : limits.files
    ? "Any file type, up to " + limits.maxFiles + " files of " + formatBytes(limits.maxFileBytes) + " each, " + formatBytes(limits.maxTotalBytes) + " per message"
    : "This host accepts images only: PNG, JPEG, WebP or GIF, up to " + formatBytes(limits.images.maxBytes) + " each, " + limits.images.max + " at most";
  return <section className="dock" aria-label="Compose message" ref={dock}>
    <PendingList items={pending} target={target} retry={key => queue.retry(key)} resend={key => queue.resend(key)}
      remove={key => queue.remove(key)} cancel={key => void queue.cancel(key)}
      sendNow={key => void queue.sendNow(key)} connect={connect}/>
    {over && !member && <div className="dropOverlay" aria-hidden="true"><span><Icon name="dropFiles"/>{canChat && !lock
      ? limits.files ? "Drop files to attach" : "Drop images to attach"
      : limits.files ? "Files can't be attached right now" : "Images can't be attached right now"}</span>
      {canChat && !lock && hint && <small>{hint}</small>}</div>}
    <Paper className="composer" shadow="sm" radius={24}>
      <Thumbnails items={shown.thumbs} remove={remove} disabled={encoding}/>
      <FileChips items={shown.chips} remove={remove} disabled={encoding}/>
      <Textarea ref={textarea} autosize minRows={1} maxRows={7} variant="unstyled" value={draft} disabled={!canChat} readOnly={encoding} aria-label={"Message " + target} maxLength={100000}
        placeholder={"Message " + target + "…"}
        onPaste={e => {
          // Files on the clipboard attach; text pastes as usual unless it is only their names.
          const { files, suppress } = pasted(e.clipboardData);
          if (!files.length) return;
          if (suppress) e.preventDefault();
          if (canAttach.current) add(files);
          else warn(member ? "Teammates can send text messages here." : limits.files ? "Files can't be attached right now." : "Images can't be attached right now.");
        }}
        onChange={e => edit(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
        }}/>
      <div className="toolbar">
        {/* Any file: no accept filter (#1600). The input is never focusable; the Button opens it. */}
        <input ref={picker} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={e => {
          const chosen = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (chosen.length) add(chosen);
        }}/>
        {!member && <><UIButton type="button" variant="ghost" size="icon" title={attachLabel} aria-label={attachLabel}
          disabled={lock || !canChat} className="attach" onClick={() => picker.current?.click()}><Icon name="attach"/></UIButton>
        <div className="modelControls">
          <Picker label="Model" className="model" side="top" value={model ?? ""}
            disabled={lock || !owner || !model} placeholder="Model unavailable"
            onChange={choice => void act({op:"model", choice})}
            options={modelMenu(model, models, auto)}/>
          <EffortMenu disabled={lock || !owner} act={act}/>
        </div></>}
        <span className="space"/>
        {/* A send clears the draft, so the button turns into Stop under the pointer: the second click of a
            double-click (detail 2) is ignored there. A keyboard press has detail 0 and always stops. */}
        <Button kind="icon" className="send" data-action={stopping ? "stop" : "send"}
          disabled={stopping ? disabled : sendOff} aria-label={stopping ? "Stop" : action === "Steer" ? "Steer turn" : "Send message"}
          aria-keyshortcuts={stopping ? "Escape" : undefined} title={stopping ? "Stop (Esc)" : action + " (Enter)"}
          onClick={e => { if (!stopping) void send(); else if (e.detail < 2) stop(); }}>
          {stopping ? <Icon name="stop"/> : <Icon name="send"/>}</Button>
      </div>
    </Paper>
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announced}</span>
    {detail && <small className={warning ? "reason error" : "reason"} id="composeDetail"
      role={warning ? "alert" : "status"}>{detail}</small>}
    {count && <small className={tooLong ? "reason error" : "reason"} id="composeCount">{count}</small>}
  </section>;
}
