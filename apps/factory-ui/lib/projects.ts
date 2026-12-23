import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Project } from "./protocol";

export type Host = { base: string; token: string };

export class Failure extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

// Match cli/src/agentStore.workspaceId. Only the server supplies paths: FACTORY_PROJECTS, else the
// list `lm web start` keeps, read each time so a project added later appears without a restart.
// An entry is a local absolute path, or a project on an SSH machine, {machine, path} (task 120,
// packages/cli/src/machines/contract.ts RemoteProjectEntry): its id is sha256("lm-machine\n" +
// machine + "\n" + path), the same as contract.remoteProjectId, and its path stays on the server.
const machineEntries = new Map<string, { machine: string; path: string }>();
const MACHINE = /^(?!local$)[a-z0-9][a-z0-9-]{0,39}$/;
export const machineProjectId = (machine: string, path: string) =>
  createHash("sha256").update("lm-machine\n" + machine + "\n" + path).digest("hex");

export function projects(config = process.env.FACTORY_PROJECTS || listed()): Project[] {
  const data: unknown = config ? JSON.parse(config) : { "Loxomi Factory": resolve(process.cwd(), "../..") };
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  const ids = new Set<string>();
  return Object.entries(data).map(([name, entry]) => {
    if (!name.trim()) throw new Error();
    let project: Project;
    if (typeof entry === "string") {
      if (!isAbsolute(entry)) throw new Error();
      project = { id: createHash("sha256").update(resolve(entry)).digest("hex"), name };
    } else {
      const e = entry as { machine?: unknown; path?: unknown } | null;
      if (!e || typeof e !== "object" || typeof e.machine !== "string" || !MACHINE.test(e.machine)
        || typeof e.path !== "string" || !e.path.startsWith("/") || e.path.length > 4096) throw new Error();
      project = { id: machineProjectId(e.machine, e.path), name, machine: e.machine };
      machineEntries.set(project.id, { machine: e.machine, path: e.path });
    }
    if (ids.has(project.id)) throw new Error();
    ids.add(project.id);
    return project;
  });
}

function listed() {
  const file = process.env.LM_PROJECTS_FILE;
  return file ? readFileSync(file, "utf8") : undefined;
}

export function validateHost(data: Host): Host {
  const { base, token } = data;
  if (typeof base !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base)
    || Number(base.split(":")[2]) > 65535 || typeof token !== "string"
    || !/^[A-Za-z0-9._~-]{1,512}$/.test(token)) {
    throw new Failure(503, "Invalid local host registration.");
  }
  return { base, token };
}

// The machine's link answers POST /host {project: <remote workspace id>} with a loopback forward of that
// project's host and its owner token, which stays in this process's memory (packages/cli/src/machines/link.ts).
function linkHost(sock: string, workspace: string): Promise<{ status: number; body: unknown }> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: sock, path: "/host", method: "POST", headers: { "content-type": "application/json" }, timeout: 100_000 }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        let body: unknown = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
        done({ status: res.statusCode ?? 0, body });
      });
      res.on("error", fail);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", fail);
    req.end(JSON.stringify({ project: workspace }));
  });
}

async function machineConnection(project: Project & { machine: string }): Promise<Host> {
  const entry = machineEntries.get(project.id);
  if (!entry || entry.machine !== project.machine) throw new Failure(404, "Unknown project.");
  const workspace = createHash("sha256").update(entry.path).digest("hex");
  const sock = join(process.env.HOME || homedir(), ".loxomi", "machines", "run", entry.machine + ".sock");
  let answer: { status: number; body: unknown };
  try { answer = await linkHost(sock, workspace); }
  catch { throw new Failure(503, "This project is on a machine that isn't connected. Connect it in Machines, then try again.", "not_connected"); }
  const body = answer.body as { base?: unknown; token?: unknown; error?: { code?: unknown; message?: unknown } } | null;
  if (answer.status !== 200 || !body) {
    const message = typeof body?.error?.message === "string" ? body.error.message.slice(0, 300) : "The machine's connection didn't answer.";
    throw new Failure(503, message, typeof body?.error?.code === "string" ? body.error.code : undefined);
  }
  return validateHost(body as Host);
}

export async function connection(project: Project): Promise<Host> {
  if (project.machine) return machineConnection(project as Project & { machine: string });
  try {
    const file = await open(join(homedir(), ".loxomi", "servers", project.id + ".json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 1048576)
        throw new Error();
      return validateHost(JSON.parse(await file.readFile("utf8")));
    } finally { await file.close(); }
  } catch {
    throw new Failure(503, "No private lm registration. Check lm agents status in this project.");
  }
}
