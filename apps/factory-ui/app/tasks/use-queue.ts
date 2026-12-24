import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../../lib/client";
import { boardCards, closedHistory, decodeBoard, type Board, type TaskSummary } from "../../lib/tasks";

export type Notice = { error:boolean; text:string };
export type Change = <T = unknown>(params:Record<string, unknown>, done?:(r:T) => string) => Promise<T | undefined>;

// One idempotency key per draft. Reuse it for retries, replace it after success.
export function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return "ui_" + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

// One change at a time per Factory. A result that arrives after leaving the
// Factory or closing the view is dropped, so it can't land in another Factory.
export function useChange(project:string, factory:string, refresh:() => void) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const change:Change = async (params, done) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setNotice(null);
    try {
      const result = await rpc<never>({ ...params, project, factory });
      if (!mounted.current) return;
      const text = done?.(result);
      if (text) setNotice({ error:false, text });
      return result;
    } catch (e) {
      if (mounted.current) setNotice({ error:true, text:(e as Error).message });
    } finally {
      busy.current = false;
      if (mounted.current) { setPending(false); refresh(); }
    }
  };
  return { change, notice, pending, dismiss:() => setNotice(null) };
}

export function when(iso:string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { dateStyle:"medium", timeStyle:"short" });
}

// Closed history (#595). On a feed host (the open list carries titleSource) the host pages
// it: scope=closed, 50 a page, newest first, with an opaque cursor. The first page is polled;
// older pages load only when asked, one at a time, and every page is joined by id, so a task
// that moves between pages appears once. On an older host, or after any 400 on scope=closed
// (a rolled-back host, or a relay that doesn't forward it yet), this view switches once to
// today's scope=all list, paged on the client. That switch shows no error and isn't retried.
// feed undefined: the open list hasn't answered yet, so nothing is fetched (no wasted scope=all).
export type Call = (params:Record<string, unknown>, signal?:AbortSignal) => Promise<unknown>;
export type Closed = {
  // paged: the host pages history. board: the latest answer (null while loading this mode).
  paged:boolean; board:Board | null; tasks:TaskSummary[]; error:string; refresh:() => void;
  // Host paging only: the cursor ran out, an older page is loading, or it failed.
  end:boolean; older:() => void; loadingOlder:boolean; olderError:string;
};
type Pages = { mode:"closed" | "all"; board:Board; items:TaskSummary[]; firstNext:string | null; olderNext?:string | null };
const status = (e:unknown) => (e as { status?:unknown } | null)?.status;

export function useClosed(project:string, factory:string, feed:boolean | undefined, interval:number, call:Call = rpc):Closed {
  const [fallback, setFallback] = useState(false);
  const mode = feed === undefined ? null : feed && !fallback ? "closed" : "all";
  const [pages, setPages] = useState<Pages | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState("");
  const latest = useRef({ mode, pages });
  latest.current = { mode, pages };
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => {
    if (!mode) return;
    const scope = mode;
    const ctrl = new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const board = decodeBoard(await call({ op:"tasks", project, factory, scope }, ctrl.signal));
        if (ctrl.signal.aborted) return;
        setPages(prev => {
          if (scope === "all" || board.access !== "ready") return { mode:scope, board, items:board.access === "ready" ? board.tasks : [], firstNext:null };
          const kept = prev?.mode === "closed" ? prev : undefined;
          // Fresh first-page copies win; everything older stays, in the order it arrived.
          return { mode:scope, board, items:closedHistory([board.tasks, kept?.items ?? []]), firstNext:board.next ?? null,
            ...(kept && kept.olderNext !== undefined ? { olderNext:kept.olderNext } : {}) };
        });
        setError("");
      } catch (e) {
        if (ctrl.signal.aborted) return;
        if (scope === "closed" && status(e) === 400) { setFallback(true); return; }
        setError((e as Error).message);
      }
      if (!ctrl.signal.aborted && interval) timer = setTimeout(update, interval);
    }
    void update();
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [project, factory, mode, interval, revision, call]);

  const current = mode && pages?.mode === mode ? pages : null;
  const next = current ? (current.olderNext === undefined ? current.firstNext : current.olderNext) : null;
  const older = useCallback(() => {
    const { mode:asked, pages:p } = latest.current;
    const before = p && p.mode === "closed" ? (p.olderNext === undefined ? p.firstNext : p.olderNext) : null;
    if (asked !== "closed" || !before || busy.current) return;
    busy.current = true;
    setLoadingOlder(true);
    setOlderError("");
    call({ op:"tasks", project, factory, scope:"closed", before }).then(value => {
      if (!alive.current || latest.current.mode !== "closed") return;
      const page = decodeBoard(value);
      if (page.access !== "ready") { setOlderError(page.message); return; }
      setPages(prev => prev?.mode !== "closed" ? prev
        : { ...prev, items:closedHistory([prev.items, page.tasks]), olderNext:page.next ?? null });
    }, e => {
      if (!alive.current || latest.current.mode !== "closed") return;
      if (status(e) === 400) { setFallback(true); return; }
      setOlderError((e as Error).message);
    }).finally(() => { busy.current = false; if (alive.current) setLoadingOlder(false); });
  }, [project, factory, call]);

  return { paged:mode === "closed", board:current?.board ?? null, tasks:current?.items ?? [], error, refresh,
    end:mode !== "closed" || !next, older, loadingOlder, olderError };
}

// How many tasks need the owner across a project's Factories: the cards in the Queue's "Needs
// you" group. The sidebar shows it. A failed read keeps the last count. A hidden tab reads nothing
// and reads at once when it is visible again. The Factories are looked up until one is found.
// An empty project reads nothing: a teammate's sidebar has no count, because nothing there waits on them.
export function useNeedsYou(project:string, interval = 10000, call:Call = rpc) {
  const [state, setState] = useState({ project, count:0 });
  useEffect(() => {
    if (!project) return;
    const ctrl = new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    let factories:string[] = [], parked = false;
    async function update() {
      if (document.hidden) { parked = true; return; }
      try {
        if (!factories.length) {
          const found = await call({ op:"factories", project }, ctrl.signal) as { factories?:{ id:string }[] } | null;
          factories = (found?.factories ?? []).map(f => f.id);
        }
        const boards = await Promise.all(factories.map(async factory =>
          decodeBoard(await call({ op:"tasks", project, factory, scope:"open" }, ctrl.signal))));
        const count = boards.reduce((n, b) => n + (b.access === "ready" ? boardCards(b.tasks).needs.length : 0), 0);
        if (!ctrl.signal.aborted) setState({ project, count });
      } catch { /* the sidebar already says when the host is offline */ }
      if (!ctrl.signal.aborted) timer = setTimeout(update, interval);
    }
    const visible = () => { if (parked && !document.hidden) { parked = false; void update(); } };
    document.addEventListener("visibilitychange", visible);
    void update();
    return () => { ctrl.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, [project, interval, call]);
  return state.project === project ? state.count : 0;
}
