// Every LM project on this machine: each registered host (<root>/servers/<id>.json)
// with what it is doing now. Read-only: GET requests with each host's own owner
// token, short timeouts, nothing is started or changed. Tokens never leave here.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { workspaceId } from "../agentStore";
import { summarizeSwarm } from "../swarmSummary";
import type { ProjectStatus, ProjectView } from "./contract";

export interface Registration { id: string; base: string; token: string; root?: string }

/** Registrations that are private files and point at loopback. */
export function registrations(root: string): Registration[] {
  const dir = join(root, "servers");
  if (!existsSync(dir)) return [];
  const out: Registration[] = [];
  for (const file of readdirSync(dir)) {
    const m = /^([0-9a-f]{64})\.json$/.exec(file);
    if (!m) continue;
    try {
      const path = join(dir, file);
      const st = statSync(path);
      if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) continue;
      const d = JSON.parse(readFileSync(path, "utf8")) as { base?: unknown; token?: unknown; root?: unknown };
      if (typeof d.base === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(d.base) && typeof d.token === "string")
        out.push({ id: m[1]!, base: d.base, token: d.token, ...(typeof d.root === "string" && workspaceId(d.root) === m[1] ? { root: d.root } : {}) });
    } catch { /* unreadable registration: skipped */ }
  }
  return out;
}

/** Names and paths LM knows: the web app's project list, plus paths a caller adds. */
export function knownPaths(root: string, extra: string[] = []): Map<string, { name: string; path: string }> {
  const known = new Map<string, { name: string; path: string }>();
  try {
    const listed = JSON.parse(readFileSync(join(root, "web", "projects.json"), "utf8")) as Record<string, unknown>;
    for (const [name, path] of Object.entries(listed)) if (typeof path === "string") known.set(workspaceId(path), { name, path });
  } catch { /* no web list */ }
  for (const path of extra) if (!known.has(workspaceId(path))) known.set(workspaceId(path), { name: basename(path) || path, path });
  return known;
}

type Get = (url: string, token: string, signal: AbortSignal) => Promise<unknown>;
const get: Get = async (url, token, signal) => {
  const r = await fetch(url, { headers: { authorization: "Bearer " + token }, signal, redirect: "error" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
};

export async function projectStatus(reg: Registration, timeoutMs = 3000, fetchJson: Get = get): Promise<ProjectStatus> {
  const signal = AbortSignal.timeout(timeoutMs);
  const [rows, pending] = await Promise.all([
    fetchJson(reg.base + "/agents", reg.token, signal),
    fetchJson(reg.base + "/approvals/pending", reg.token, signal).catch(() => null),
  ]);
  if (!Array.isArray(rows)) throw new Error("unexpected /agents answer");
  const swarm = summarizeSwarm(rows);
  const approvals = Array.isArray((pending as { approvals?: unknown[] } | null)?.approvals) ? (pending as { approvals: unknown[] }).approvals.length : 0;
  let openTasks: number | null = null;
  try {
    const f = await fetchJson(reg.base + "/factories", reg.token, signal) as { factories?: { id?: unknown }[] };
    const factory = f.factories?.[0]?.id;
    if (typeof factory === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(factory)) {
      const t = await fetchJson(reg.base + "/factories/" + factory + "/tasks", reg.token, signal) as { tasks?: unknown[] };
      if (Array.isArray(t.tasks)) openTasks = t.tasks.length;
    }
  } catch { /* no queue */ }
  return {
    agents: swarm.agents, working: swarm.working, waitingApproval: swarm.waitingApproval, waitingAnswer: swarm.waitingAnswer,
    idle: swarm.idle, approvals, needsYou: approvals + swarm.waitingAnswer, openTasks,
  };
}

/** Every project on this machine, online first, then by name. */
export async function localProjects(root: string, machine: string, extraPaths: string[] = [], fetchJson?: Get): Promise<ProjectView[]> {
  const known = knownPaths(root, extraPaths);
  const views = await Promise.all(registrations(root).map(async (reg): Promise<ProjectView> => {
    const where = known.get(reg.id) ?? (reg.root ? { name: basename(reg.root) || reg.root, path: reg.root } : undefined);
    const base = { id: reg.id, machine, name: where?.name ?? "Project " + reg.id.slice(0, 8), ...(where ? { path: where.path } : {}) };
    try {
      return { ...base, online: true, status: await projectStatus(reg, 3000, fetchJson) };
    } catch (e) {
      return { ...base, online: false, detail: "The LM host for this project is not answering (" + (e instanceof Error ? e.message : "error") + ")." };
    }
  }));
  return views.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}
