// Remote clients (the iOS app, the hosted web UI) reach every machine and every
// project through this Mac's LM. One handler serves both paths:
//   - the relay connector's owner path (packages/remote connector, bound owner only), and
//   - the host's POST /factory route (owner bearer).
// Machine ops (machines, machine-connect, machine-setup, machine-disconnect) are
// answered here. Every other owner op runs through the console's own bridge
// (ownerBridge.ts), exactly as before, on the project named by `target`, or on
// `project` on this Mac when there is no target. Replies keep the bridge's shapes.
import { ownerDispatch, type OwnerDispatch } from "../../../remote/src/ownerBridge";
import { Machines } from "./api";
import { isMachineOp, LOCAL_MACHINE_ID, parseRemoteTarget, type MachineErrorCode, type MachineView } from "./contract";
import { codeOf } from "./store";

const STATUS: Partial<Record<MachineErrorCode, number>> = {
  invalid_request: 400, invalid_target: 400, invalid_name: 400, not_found: 404,
  not_connected: 409, setup_required: 409, busy: 409, duplicate: 409, prerequisite_missing: 409,
};
const error = (e: unknown) => {
  const code = codeOf(e);
  return Response.json({ error: e instanceof Error ? e.message : String(e), code }, { status: STATUS[code] ?? 503 });
};
const MACHINE_ID = /^(?:local|[a-z0-9][a-z0-9-]{0,39})$/;

export interface RemoteClientsOptions {
  machines?: Machines;
  /** Builds the owner dispatch for one host lookup. Tests pass a fake. */
  dispatch?: (lookup?: (workspace: string) => Promise<{ base: string; token: string }>) => OwnerDispatch;
}

/** The handler. `workspace` is the verified gateway project (relay) or this host's own project (direct). */
export function remoteClients(o: RemoteClientsOptions = {}) {
  const machines = o.machines ?? new Machines();
  const dispatch = o.dispatch ?? ((lookup) => ownerDispatch(lookup ? { lookup } : {}));
  const local = dispatch();

  async function machineOp(body: Record<string, unknown>): Promise<Response> {
    const id = body.machine;
    if (id !== undefined && (typeof id !== "string" || !MACHINE_ID.test(id)))
      return error(Object.assign(new Error("machine must be a machine id."), { code: "invalid_request" }));
    if (body.op === "machines")
      return Response.json({ machines: await machines.list(typeof id === "string" ? { machine: id } : {}) });
    if (typeof id !== "string") return error(Object.assign(new Error("machine is required."), { code: "invalid_request" }));
    const view = async () => (await machines.list({ machine: id, projects: false }))[0] as MachineView;
    if (id === LOCAL_MACHINE_ID) {
      if (body.op === "machine-disconnect") return error(Object.assign(new Error("This Mac is always connected."), { code: "invalid_request" }));
      return Response.json({ machine: await view() }, { status: body.op === "machines" ? 200 : 202 });
    }
    const record = machines.store.get(id);
    if (body.op === "machine-connect") {
      await machines.ensureLink(record, { pin: true });
      return Response.json({ machine: await view() }, { status: 202 });
    }
    if (body.op === "machine-setup") {
      if (body.confirm !== true) return error(Object.assign(new Error("Setup changes the machine. Send confirm: true."), { code: "invalid_request" }));
      await machines.ensureLink(record, { setup: true, pin: true });
      return Response.json({ machine: await view() }, { status: 202 });
    }
    // machine-disconnect
    const { stoppedRemote } = await machines.disconnect(id, { stopRemote: body.stopRemote === true });
    return Response.json({ machine: await view(), stoppedRemote });
  }

  return async function handle(body: Record<string, unknown>, workspace: string, signal: AbortSignal): Promise<Response> {
    try {
      if (isMachineOp(body.op)) return await machineOp(body);
      const target = parseRemoteTarget(body.target);
      const { target: _target, ...rest } = body;
      if (!target || (target.machine === LOCAL_MACHINE_ID && target.project === workspace)) return await local(rest, workspace, signal);
      if (target.machine === LOCAL_MACHINE_ID) return await local({ ...rest, project: target.project }, target.project, signal);
      const host = await machines.hostFor(target.machine, target.project);
      return await dispatch(async () => host)({ ...rest, project: target.project }, target.project, signal);
    } catch (e) {
      return error(e);
    }
  };
}

/** The host's POST /factory: the owner bearer is already checked. `project` defaults to this host's own. */
export function factoryRoute(ownWorkspace: string, handler = remoteClients()) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return Response.json({ error: "Use POST.", code: "invalid_request" }, { status: 405 });
    let body: Record<string, unknown>;
    try {
      body = await req.json() as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    } catch { return Response.json({ error: "Invalid JSON.", code: "invalid_request" }, { status: 400 }); }
    const project = body.project ?? ownWorkspace;
    if (typeof project !== "string" || !/^[0-9a-f]{64}$/.test(project)) return Response.json({ error: "Unknown project.", code: "invalid_request" }, { status: 400 });
    return handler({ ...body, project }, project, req.signal);
  };
}
