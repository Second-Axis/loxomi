"use client";

// The sidebar footer (task 180): the host machine's live CPU and memory use while the host answers, and a
// small disconnected state when it doesn't, never stale numbers. Nothing extra shows while connected.
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { rpc } from "../lib/client";
import { cpuText, memoryText, type HostStats, type HostStatsReply } from "../lib/host-stats";

export const HOST_STATS_INTERVAL = 3000;
type State = { kind: "loading" } | { kind: "ok"; stats: HostStats } | { kind: "unsupported" } | { kind: "unreachable" };
// A refusal of the op itself: a host, bridge, connector or relay that doesn't offer it yet. Polling stops.
const UNAVAILABLE = new Set([400, 403, 404, 405, 501]);

/** Polls `host-stats` every few seconds while the page is visible and parks while it's hidden. */
export function useHostStats(project: string, interval = HOST_STATS_INTERVAL): State {
  const [state, setState] = useState<{ project: string; value: State }>({ project, value: { kind: "loading" } });
  useEffect(() => {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>, parked = false, running = false, stopped = false;
    const set = (value: State) => { if (!ctrl.signal.aborted) setState({ project, value }); };
    async function update() {
      running = true;
      try {
        const reply = await rpc<HostStatsReply>({ op: "host-stats", project }, ctrl.signal);
        if (reply?.status === "ok") set({ kind: "ok", stats: reply });
        else { stopped = true; set({ kind: "unsupported" }); }
      } catch (e) {
        const status = (e as { status?: unknown }).status;
        if (typeof status === "number" && UNAVAILABLE.has(status)) { stopped = true; set({ kind: "unsupported" }); }
        else set({ kind: "unreachable" });
      }
      running = false;
      if (ctrl.signal.aborted || stopped) return;
      if (document.hidden) parked = true;
      else timer = setTimeout(update, interval);
    }
    const visibility = () => {
      if (ctrl.signal.aborted || stopped) return;
      if (document.hidden) { if (!running) { clearTimeout(timer); parked = true; } }
      else if (parked) { parked = false; void update(); }
    };
    document.addEventListener("visibilitychange", visibility);
    void update();
    return () => { ctrl.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", visibility); };
  }, [project, interval]);
  return state.project === project ? state.value : { kind: "loading" };
}

function Meter({ label, value, percent, title }: { label: string; value: string; percent: number; title: string }) {
  return <div className="hostMeter" title={title}>
    <span><b>{label}</b> {value}</span>
    <span className="hostBar" aria-hidden="true"><span style={{ width: Math.min(100, Math.max(0, percent)) + "%" }}/></span>
  </div>;
}

const memoryTitle: Record<NonNullable<HostStats["memory"]>["method"], string> = {
  "app-wired-compressed": "Memory used: app memory, wired and compressed, as Activity Monitor counts it",
  "total-minus-available": "Memory used: total minus available",
  "total-minus-free": "Memory used: total minus free",
};

/** offline: the workspace's own poll can't reach the host either. */
export default function HostFooter({ project, offline }: { project: string; offline: boolean }) {
  const state = useHostStats(project);
  if (offline || state.kind === "unreachable") return <footer className="hostFooter">
    <span className="hostOffline" role="status"><Icon name="connectionProblem"/> Host disconnected</span>
  </footer>;
  const stats = state.kind === "ok" ? state.stats : undefined;
  return <footer className="hostFooter">
    {stats && (stats.cpu || stats.memory) && <div className="hostStats" role="group" aria-label="Host machine usage">
      {stats.cpu && <Meter label="CPU" value={cpuText(stats.cpu)} percent={stats.cpu.percent}
        title={"CPU in use across " + stats.cpu.cores + " cores"}/>}
      {stats.memory && <Meter label="RAM" value={memoryText(stats.memory)} percent={stats.memory.percent}
        title={memoryTitle[stats.memory.method] + " (" + Math.round(stats.memory.percent) + "%)"}/>}
    </div>}
  </footer>;
}
