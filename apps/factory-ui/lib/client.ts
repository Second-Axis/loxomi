import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isInternal, presentList, type Entry, type Frame, type Present } from "./protocol";
import { publishLedger } from "./pending";
import { appendFeed, feedFor, subscribeFeed, type Feed } from "./chat-memory";
import { request, type Params } from "./transport";

// The hosted bundle swaps ./transport for the relay transport, which exports hosted = true.
export { account, hosted } from "./transport";

export type { Params };
export type Result = {
  accepted?: boolean; resolved?: string; answered?: boolean;
  sessionId?: string; agentId?: string; streamId?: string; message?: string; choice?: string;
  mergeOutput?: string; mergeOk?: boolean; interrupted?: boolean; queued?: boolean;
  position?: number; steered?: boolean; started?: boolean; requestKey?: string;
};

export async function rpc<T = Result>(params: Params, signal?: AbortSignal): Promise<T> {
  return (await request(params, signal)).json();
}

// memory: where a chat keeps its last snapshot, so returning to it shows that at once while the
// first poll refreshes it. Data is only ever returned for the params it was fetched with.
export type Memory<T> = { get(): T | undefined; set(value: T): void };
export function usePoll<T>(params: Params, interval: number, memory?: Memory<T>) {
  const key = JSON.stringify(params);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ key: string; data?: T }>(() => ({ key, data: memory?.get() }));
  const [error, setError] = useState("");
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const remember = useRef(memory);
  remember.current = memory;
  useEffect(() => {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    // A hidden tab stops polling: the next read waits until the tab is visible again, then runs at
    // once and the interval resumes from there. One-shot reads (interval 0) and SSR are unaffected.
    const doc = interval && typeof document !== "undefined" ? document : undefined;
    let parked = false, running = false;
    async function update() {
      running = true;
      try {
        const value = await rpc<T>(JSON.parse(key), ctrl.signal);
        if (!ctrl.signal.aborted) { setState({ key, data: value }); remember.current?.set(value); setError(""); }
      } catch (e) {
        if (!ctrl.signal.aborted) setError((e as Error).message);
      }
      running = false;
      if (!ctrl.signal.aborted && interval) {
        if (doc?.hidden) parked = true;
        else timer = setTimeout(update, interval);
      }
    }
    const visibility = () => {
      if (ctrl.signal.aborted) return;
      if (doc!.hidden) { if (!running) { clearTimeout(timer); parked = true; } }
      else if (parked) { parked = false; void update(); }
    };
    doc?.addEventListener("visibilitychange", visibility);
    void update();
    return () => { ctrl.abort(); clearTimeout(timer); doc?.removeEventListener("visibilitychange", visibility); };
  }, [key, interval, revision]);
  const data = state.key === key ? state.data : memory?.get();
  return { data, error, refresh };
}

// The single gate between the event stream and the client store. Live frames and
// history replay both pass here, so the timeline, activity, status and any later
// derived view never see host-marked internal inputs. The resume cursor still
// advances past them (the caller records every in-session id).
export function admit(frame: Frame | { type:"ping" }, session: string, seen: Set<string>): Entry | undefined {
  if (frame.type !== "event") return;
  const e = frame.event;
  if (e.sessionId !== session || seen.has(e.id)) return;
  seen.add(e.id);
  if (isInternal(e)) return;
  // Keep only the marker for the activity line, never a thinking body.
  return e.kind === "message.thinking" ? { ...e, payload:null } : e;
}

type Fetcher = (params: Params, signal: AbortSignal) => Promise<Pick<Response, "body">>;

// One live connection for a chat. It resumes from the feed's cursor, so a chat seen before replays
// only what it missed, and writes into that chat's own feed. A closed connection never writes again.
// present: who has the chat open, each time that changes (task 317); undefined once the connection is gone.
export function connectLedger({ project, session, feed, status, present, fetcher = request, flushDelay = 60 }: {
  project: string; session: string; feed: Feed; status: (s: string) => void; present?: (now: Present[] | undefined) => void;
  fetcher?: Fetcher; flushDelay?: number;
}) {
  let closed = false, delay = 1000;
  let timer: ReturnType<typeof setTimeout>;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout>;
  let ctrl: AbortController;
  let batch: Entry[] = [];
  function flush() {
    flushTimer = undefined;
    if (!batch.length || closed) return;
    const rows = batch;
    batch = [];
    appendFeed(feed, rows);
    // Same tick as the store update: a pending entry and its real message never show together.
    publishLedger(session, rows);
  }
  async function connect() {
    ctrl = new AbortController();
    const reset = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), 45000); };
    reset();
    try {
      const res = await fetcher({ op:"events", project, session, after:feed.after }, ctrl.signal);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let partial = "";
      while (!closed) {
        const { value, done } = await reader.read();
        if (done || closed) break;
        reset();
        const lines = (partial + value).split("\n");
        partial = lines.pop()!;
        for (const line of lines) {
          if (!line || closed) continue;
          const frame: Frame | { type:"ping" } = JSON.parse(line);
          if (frame.type === "live") { flush(); status("Live"); delay = 1000; }
          if (frame.type === "presence") present?.(presentList(frame.present));
          const fresh = frame.type === "event" && frame.event.sessionId === session && !feed.seen.has(frame.event.id);
          const e = admit(frame, session, feed.seen);
          if (fresh) feed.after = frame.event.id;
          if (!e) continue;
          batch.push(e);
          flushTimer ??= setTimeout(flush, flushDelay);
        }
      }
    } catch { /* reconnect below using the last complete ledger event */ }
    finally {
      clearTimeout(idle);
      ctrl.abort();
      if (!closed) {
        flush();
        status("Reconnecting");
        present?.(undefined);
        timer = setTimeout(connect, delay);
        delay = Math.min(15000, delay * 2);
      }
    }
  }
  void connect();
  return () => {
    closed = true; ctrl.abort(); clearTimeout(timer); clearTimeout(idle); clearTimeout(flushTimer);
    // Anything admitted but not yet flushed is kept, so the cursor and the cached entries agree.
    if (batch.length) { appendFeed(feed, batch); batch = []; }
  };
}

// A chat's events. A chat seen before shows its cached events at once and catches up from its
// cursor in the background. Entries always come from the feed of the chat being asked for, so
// another chat's events can never render here, even for a moment.
export function useLedger(project: string, session: string) {
  const chat = project + "\u0000" + session;
  const feed = useMemo(() => feedFor(chat), [chat]);
  const entries = useSyncExternalStore(useCallback((fn: () => void) => subscribeFeed(feed, fn), [feed]),
    () => feed.entries, () => feed.entries);
  const initial = () => ({ chat, value: feed.entries.length ? "Connecting" : "Loading history" });
  const [state, setState] = useState(initial);
  const status = state.chat === chat ? state.value : initial().value;
  const [here, setHere] = useState<{ chat: string; now?: Present[] }>({ chat });
  useEffect(() => {
    setState(initial());
    return connectLedger({ project, session, feed, status: value => setState({ chat, value }), present: now => setHere({ chat, now }) });
  }, [feed]);
  return { status, entries, present: here.chat === chat ? here.now : undefined };
}

// queue: an ordinary chat send from the pending queue. It runs beside other actions without
// locking the composer, and failures are thrown to the entry instead of the shared notice.
export type ActOptions = { queue?: boolean };
export type Act = ((params: Params, options?: ActOptions) => Promise<Result | undefined>) & { scope?: Params };

type Feedback = { error:boolean; text:string };

export function actionFeedback(op:unknown, r:Result, args?:unknown): Feedback | null {
  if (r.mergeOk === false) {
    return { error:true, text:r.message || "Merge needs attention. " + (r.mergeOutput ?? "") };
  }
  // Show only information the user needs. Successful actions update their own controls.
  // Ordinary sends show their pending entry in the chat; there's no queued notice or position.
  return null;
}

export function useAction(scope: Params, refresh: () => void) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const act: Act = async (params, options) => {
    if (options?.queue) {
      const r = await rpc({ ...scope, ...params });
      if (mounted.current) refresh();
      return r;
    }
    const key = params.op === "stop" ? "interrupt" : "action";
    if (!mounted.current || active.current.has(key)) return;
    active.current.add(key);
    setBusy(true);
    setFeedback(null);
    try {
      const r = await rpc({ ...scope, ...params });
      if (!mounted.current) return;
      const notice = actionFeedback(params.op, r, params.args);
      if (notice) setFeedback(notice);
      refresh();
      return r;
    } catch (e) {
      if (mounted.current) setFeedback({ error:true, text:(e as Error).message + " Check the session before retrying." });
    } finally {
      active.current.delete(key);
      if (mounted.current) setBusy(active.current.size > 0);
    }
  };
  act.scope = scope;
  return { act, busy, feedback, dismiss: () => setFeedback(null) };
}
