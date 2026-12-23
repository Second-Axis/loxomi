import { outcomeTitle } from "./dispatch";
import type { ToolDef } from "../agent/tools";
import { fields, nonempty, type AgentDefinition } from "./definition";
import type { FactoryRuntime } from "./runtime";
import { STATUSES, URGENCIES, type Change } from "./queue";

const operations = ["list", "inspect", "create", "attach", "release"] as const;
export type WorktreeRequest = {
  agent: string;
  sessionId: string;
  operation: (typeof operations)[number];
  task?: number;
};
// The host selects the repo, base, allowed roots and lease owner. Model input
// cannot supply a filesystem path, ref, shell command or force flag.
export type WorktreeService = (request: WorktreeRequest) => Promise<unknown>;

const string = { type: "string" };
const integer = { type: "integer", minimum: 0 };
function choose<T extends string>(input: unknown, options: readonly T[]): T {
  if (!options.includes(input as T)) throw new Error("Invalid choice");
  return input as T;
}
function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Expected a nonnegative integer");
  return value;
}

export function factoryTools(
  runtime: FactoryRuntime,
  agent: AgentDefinition,
  check: (session: string) => void,
  worktrees?: WorktreeService,
): ToolDef[] {
  const tools: ToolDef[] = [];
  const { id } = agent;
  function expose(
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    run: (args: Record<string, unknown>, sessionId: string) => unknown,
    readOnly = false,
  ) {
    tools.push({
      spec: {
        name,
        description,
        inputSchema: { type: "object", properties, required, additionalProperties: false },
      },
      grounded: false,
      capability: () => null,
      intentExempt: readOnly,
      async run(input, ctx) {
        check(ctx.sessionId);
        ctx.signal?.throwIfAborted();
        const args = fields(input, [...Object.keys(properties), "_intent"]);
        const result = await run(args, ctx.sessionId);
        return typeof result === "string" ? result : JSON.stringify(result ?? null);
      },
    });
  }
  expose(
    "factory_directory",
    "List peers, responsibilities and reporting relationships.",
    {},
    [],
    () => runtime.directory(),
    true,
  );
  const execution = runtime.execution(id);
  if (execution !== "watch")
    expose(
      "factory_spawn",
      "Create a standing agent with a stable lowercase id, name and personal instructions. Jobs get workers from the host, so use this only for a " +
        "responsibility that lasts. Without a role it gets your workers' role. An agent that checks something on a schedule needs " +
        "monitors: each has a reason of up to 500 characters and every (\"1m\", \"6h\", \"1d\"; 1 minute to 30 days) or at (ISO time). " +
        "Its first check runs right away. The agent and its monitors take effect on the running host, with no restart. Assign other work separately.",
      { id: string, name: string, instructions: string, role: { type: "string", enum: runtime.spawnRoles() },
        monitors: { type: "array", maxItems: 10, items: { type: "object", additionalProperties: false, required: ["reason"],
          properties: { reason: string, every: string, at: string } } } },
      ["id", "name", "instructions"],
      (a) => {
        const role = a.role === undefined ? undefined : nonempty(a.role, "role");
        if (role && runtime.definition.roles.get(role)?.execution === "watch" && !(Array.isArray(a.monitors) && a.monitors.length))
          throw new Error("An agent that watches something needs monitors: what to check and how often");
        return runtime.spawn(id, nonempty(a.id, "id"), nonempty(a.name, "name"), nonempty(a.instructions, "instructions"), role);
      },
    );
  if (execution === "staff" || agent.reportsTo === null)
    expose(
      "factory_retire",
      "End a standing agent that is no longer useful, with the reason. Its scheduled checks stop and its history stays. Its open work must be closed or reassigned first.",
      { id: string, reason: string },
      ["id", "reason"],
      (a) => runtime.retire(id, nonempty(a.id, "id"), nonempty(a.reason, "reason")),
    );
  if (agent.reportsTo !== null && execution !== "hands-on")
    expose(
      "factory_report",
      "Report a problem you found to your coordinator, who decides and delegates the fix. key names the problem in a few lowercase words joined by " +
        "hyphens. Use the same key each time you see the same problem: it updates one task instead of adding another. title is the outcome needed, " +
        "in 4–8 words and at most 60 characters. text holds the evidence: what you saw, when, how often, what is normal, and how to check it again. " +
        "Leave out secrets and personal data. If the coordinator dismissed the problem, the reply gives the reason.",
      { key: string, title: string, text: string, urgency: { type: "string", enum: URGENCIES } },
      ["key", "title", "text"],
      (a) => {
        const { change, ...found } = runtime.report(id, { key: nonempty(a.key, "key"), title: outcomeTitle(nonempty(a.title, "title"))!,
          text: nonempty(a.text, "text"), ...(a.urgency === undefined ? {} : { urgency: nonempty(a.urgency, "urgency") }) });
        return { ...found, notify: change ? runtime.notify(id, change) : [] };
      },
    );
  if (agent.files.size)
    expose(
      "factory_file",
      "Read an assigned reference by its listed filename.",
      { name: string },
      ["name"],
      (a) => {
        const file = agent.files.get(nonempty(a.name, "name"));
        if (!file) throw new Error("Unknown reference file");
        return file;
      },
      true,
    );
  expose(
    "factory_skill",
    "Read an assigned procedure by name.",
    { name: string },
    ["name"],
    (a) => {
      const skill = agent.skills.get(nonempty(a.name, "name"));
      if (!skill) throw new Error("Skill is not assigned");
      return skill.body;
    },
    true,
  );
  expose(
    "factory_inbox",
    "Read open work and up to 50 incoming events. Pass the previous cursor as after for the next page.",
    { after: integer },
    [],
    (a) => {
      const after = a.after === undefined ? 0 : number(a.after);
      const page = runtime.inbox(id, after);
      if (!after) return page;
      return {
        ...page,
        open: page.open.map(({id, issuer, worker, state}) => ({id, issuer, worker, state})),
        ...(page.events.length ? {} : { next: "No new events. Finish your turn when waiting. Replies arrive automatically." }),
      };
    },
    true,
  );
  const kinds = ["message", "assign"] as const;
  if (runtime.availableWorkers) expose(
    "factory_dispatch",
    "Assign a batch of independent outcomes in one call. Give each independent outcome its own job, even with more jobs than workers. " +
    "For candidates use names from the name field of list_agents, best first. If a standing agent covers the area of a job, put it first, " +
    "even if it is busy. The job goes to it if it is free. Otherwise the host gives the job and that agent's rules to a free general worker, or " +
    "adds one, so work never queues behind a busy agent and you never create workers first. Leave candidates empty if nobody covers the area. " +
    "Set wait only if the job cannot be done by anyone else, for example because it continues on a branch that worker still has open: it then waits for its candidates. " +
    "Beyond the host's limit, jobs wait in line for the next free worker, so never join separate outcomes in one job. " +
    "Each job starts in a clean conversation, even with a worker you used before, so put everything it needs in the job. " +
    "Session IDs and agentId values are invalid here. Supply a model preference if useful. List the most urgent or longest jobs first. " +
    "The host matches free workers across the whole batch. New workers use the Factory default model. " +
    "Leave out spawnLimit unless the owner asked for a certain number of new workers. " +
    "Reuse the same request on retry. Wait for dependencies before dispatching dependent work.",
    { request: string, spawnLimit: integer, jobs: {
      type: "array", minItems: 1, maxItems: 200, items: {
        type: "object", additionalProperties: false,
        properties: { title: string, outcome: string, history: string, coordination: string, verify: string,
          candidates: { type: "array", items: string }, wait: { type: "boolean" }, model: string, parent: integer },
        required: ["title","outcome","history","coordination","verify","candidates"],
      },
    } },
    ["jobs","request"],
    a => runtime.dispatch(id, nonempty(a.request,"request"), a.jobs, a.spawnLimit),
  );
  expose(
    "factory_send",
    "Send a peer message or queue an assignment. Use a unique request key and reuse it for a retry. " +
      "Pass task to attach a message to an existing task; the recipient gets the task id and revision. " +
      "Without task, a message goes to the task you and the recipient share when that is unambiguous. Otherwise, or with direct: true, it opens a private conversation task with the recipient. The recipient gets only the task notice. " +
      "Give an assignment a title: the outcome in 4–8 words, at most 60 characters. The board shows it.",
    { to: string, kind: { type: "string", enum: kinds }, text: string, title: string, request: string, task: integer, direct: { type: "boolean" } },
    ["to", "kind", "text", "request"],
    (a) =>
      runtime.send(
        id,
        nonempty(a.to, "to"),
        choose(a.kind, kinds),
        nonempty(a.text, "text"),
        nonempty(a.request, "request"),
        a.task === undefined ? undefined : number(a.task),
        a.direct === true,
        a.kind === "assign" ? outcomeTitle(a.title, nonempty(a.text, "text")) : undefined,
      ),
  );
  // Shared queue. Every worker has the same rights; routing is a prompt matter.
  const me = { kind: "agent" as const, id };
  const changed = (change: Change) => ({
    task: change.task, revision: change.revision, replay: change.replay,
    notify: change.replay ? [] : runtime.notify(id, change),
  });
  const optionalRequest = (v: unknown) => (v === undefined ? undefined : nonempty(v, "request"));
  const tags = { type: "array", items: string, maxItems: 20 };
  expose(
    "factory_tasks",
    "List the shared Factory task queue. Defaults to open tasks, most urgent first. Filter by assignee (\"none\" for unassigned), status, tag or mine. " +
      "The list is capped by limit (default 50, max 500); for an exact per-worker count use list_agents tasks.counts. " +
      "status \"closed\" pages done and cancelled tasks, newest first: it returns {tasks, next} (limit 1–100, default 50); pass next as before for the following page.",
    { scope: { type: "string", enum: ["open", "all"] }, assignee: string, status: { type: "string", enum: [...STATUSES, "closed"] },
      tag: string, mine: { type: "boolean" }, limit: integer, before: string },
    [],
    (a) => {
      const filter = {
        ...(a.assignee !== undefined ? { assignee: a.assignee === "none" ? null : nonempty(a.assignee, "assignee") } : {}),
        ...(a.tag !== undefined ? { tag: nonempty(a.tag, "tag") } : {}),
        ...(a.mine === true ? { involving: id } : {}),
      };
      if (a.status === "closed")
        return runtime.queue.closed({ ...filter, ...(a.limit !== undefined ? { limit: number(a.limit) } : {}),
          ...(a.before !== undefined ? { before: nonempty(a.before, "before") } : {}) });
      return runtime.queue.list({
        ...filter,
        ...(a.scope !== undefined ? { scope: choose(a.scope, ["open", "all"] as const) } : {}),
        ...(a.status !== undefined ? { status: choose(a.status, STATUSES) } : {}),
        limit: a.limit === undefined ? 50 : number(a.limit),
      });
    },
    true,
  );
  expose(
    "factory_task",
    "Read the original request, status, links, result and activity. On follow-up, set since to the last revision you read " +
      "and changesOnly to true for current status and all newer activity, including new messages and results. " +
      "With since alone, only the activity is filtered. Omit both to recover full context.",
    { task: integer, since: integer, changesOnly: { type: "boolean" } },
    ["task"],
    (a) => {
      const task = number(a.task);
      if (a.since === undefined && !a.changesOnly) return runtime.queue.detail(task);
      const since = number(a.since);
      if (a.changesOnly === true) {
        const current = runtime.queue.get(task);
        if (!since || since > current.revision) throw new Error("Use a revision already read for this task, or omit since and changesOnly for a full read");
        return { version: 1, task: current, since, activity: runtime.queue.since(task, since) };
      }
      // Legacy callers still expect the original request and latest result.
      return { ...runtime.queue.detail(task, 0), activity: runtime.queue.since(task, since) };
    },
    true,
  );
  expose(
    "factory_task_create",
    "Create a task in the shared queue, optionally assigned to any worker, or as a linked child of parent when splitting work. Reuse request for a retry. " +
      "Title the outcome in 4–8 words, at most 60 characters. The board shows it. Put the actual request and acceptance criteria in text. " +
      "Set parent when splitting an existing Queue task. Ordinary chat has no parent.",
    { text: string, title: string, assignee: string, urgency: { type: "string", enum: URGENCIES }, tags,
      parent: integer, related: { type: "array", items: integer }, request: string },
    ["text", "title", "request"],
    (a) => changed(runtime.queue.create(me, {
      text: a.text, title: outcomeTitle(a.title, nonempty(a.text, "text")), assignee: a.assignee, urgency: a.urgency, tags: a.tags,
      parent: a.parent, related: a.related, source: "agent", request: nonempty(a.request, "request"),
    })),
  );
  expose(
    "factory_task_update",
    "Update any task: claim it (assignee = your id), reassign, set status, urgency, tags, record a progress note or the result. " +
      "needsOwner is for the coordinator only, when the work cannot go on without the owner's own sign-in, payment or permission. " +
      "Send status=done and result together when finished. A result alone leaves the status unchanged. " +
      "Pass revision to refuse a stale write. Progress notes do not wake anyone. " +
      "title (5–60 characters) renames the task's outcome; only its requester, its assignee or a coordinator may, and the request text never changes. " +
      "Coordinators link tasks: parent (0 clears it) and related (the full set, up to 20). Links wake no one. " +
      "With status=blocked, name the tasks you wait for in waitingFor, so the host can tell when two tasks wait for each other.",
    { task: integer, revision: integer, status: { type: "string", enum: STATUSES }, assignee: string,
      urgency: { type: "string", enum: URGENCIES }, tags, needsOwner: { type: "boolean" }, result: string, note: string, request: string,
      title: string, parent: integer, related: { type: "array", items: integer, maxItems: 20 },
      waitingFor: { type: "array", items: integer, maxItems: 20 } },
    ["task"],
    (a) => {
      if (a.needsOwner === true && runtime.unattended)
        throw Error("No owner is available during this run. Ask your coordinator, or decide yourself within what you may do. " +
          "If the task cannot be finished, record what is missing and close it.");
      // The owner hears from one agent, which first settles what it can.
      if (a.needsOwner === true && agent.reportsTo !== null)
        throw Error("Only the coordinator can hold a task for the owner. Decide yourself within what you may do and record the decision, " +
          "or mark the task blocked with the exact question for your coordinator.");
      return changed(runtime.queue.update(me, number(a.task), {
        ...(a.revision !== undefined ? { revision: number(a.revision) } : {}),
        ...(a.title !== undefined ? { title: outcomeTitle(a.title) } : {}),
        ...(a.parent !== undefined ? { parent: number(a.parent) === 0 ? null : number(a.parent) } : {}),
        ...(a.related !== undefined ? { related: a.related } : {}),
        ...(a.waitingFor !== undefined ? { waitingFor: a.waitingFor } : {}),
        status: a.status, assignee: a.assignee === "none" ? null : a.assignee, urgency: a.urgency, tags: a.tags,
        needsOwner: a.needsOwner, result: a.result, note: a.note, request: optionalRequest(a.request),
      }));
    },
  );
  expose(
    "factory_task_message",
    "Attach a clarification or peer message to a task. It wakes the named workers (default: the assignee, or the requester when the assignee writes).",
    { task: integer, text: string, to: { type: "array", items: string }, request: string },
    ["task", "text", "request"],
    (a) => changed(runtime.queue.message(me, number(a.task), { text: a.text, to: a.to, request: nonempty(a.request, "request") })),
  );
  const states = ["accepted", "blocked", "completed", "cancelled"] as const;
  expose(
    "factory_update",
    "Workers accept, block or complete an assignment. Completing it records the result and notifies the issuer in one call. Issuers may cancel.",
    { task: integer, state: { type: "string", enum: states }, text: string },
    ["task", "state", "text"],
    (a) => runtime.update(id, number(a.task), choose(a.state, states), nonempty(a.text, "text")),
  );
  if (agent.editsReports || execution === "staff") {
    expose(
      "factory_prompt",
      "Read the current personal instructions and revision of an agent you may edit.",
      { target: string },
      ["target"],
      (a) => runtime.prompt(nonempty(a.target, "target"), id),
      true,
    );
    expose(
      "factory_revise",
      "Replace the personal instructions of an agent you may edit, at the expected revision.",
      { target: string, revision: integer, instructions: string, reason: string },
      ["target", "revision", "instructions", "reason"],
      (a) =>
        runtime.revise(
          id,
          nonempty(a.target, "target"),
          number(a.revision),
          nonempty(a.instructions, "instructions"),
          nonempty(a.reason, "reason"),
        ),
    );
  }
  if (worktrees)
    expose(
      "factory_worktree",
      "Manage a task checkout through the host. Pass a task id for all operations except list.",
      { operation: { type: "string", enum: operations }, task: integer },
      ["operation"],
      (a, sessionId) => {
        const operation = choose(a.operation, operations);
        if (operation === "list") return worktrees({ agent: id, sessionId, operation });
        const task = number(a.task);
        runtime.checkWorktree(id, task, operation);
        return worktrees({ agent: id, sessionId, operation, task });
      },
    );
  return tools;
}
