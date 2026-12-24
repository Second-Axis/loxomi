// What agents outside LM need from the host (task 884): who is who, how a message reaches an agent's inbox, and how a
// request stands. roles.ts hands over its own parts, so that it stays small there.
import { peopleView, type ApprovalRequest, type FactoryRuntime, type Initiator, type Principal } from "@secondaxis/core";
import { ACTIVE, type AgentStore } from "../agentStore";
import type { AgentChoice } from "./connections";
import type { OutsideHost } from "./outside";
import type { Outgoing, Progress, Work } from "./requests";

export type HostParts = {
  workspace: string;
  project: string;
  factory: FactoryRuntime;
  store: AgentStore;
  owner(): string;
  isMember(person: Principal): boolean;
  personName(person: string): string;
  /** The agent that a person talks to first. */
  orchestratorOf(person: string): string | undefined;
  /** Agents that a person can choose besides their own Orchestrator. */
  others(person: string): AgentChoice[];
  paused(agent: string): boolean;
  /** Whether the agent answers this teammate now, or why not. */
  answers(agent: string, person: Principal): { ok: true } | { ok: false; message: string };
  push(agent: string, sender: Principal, text: string, opts: { delivery: string; initiator: Initiator }): void;
  drain(agent: string): void;
  /** The approvals that wait for the owner, and the request each asking agent works on. */
  approvals(): { approval: ApprovalRequest; via: string | undefined }[];
  now?: () => number;
};

/** Sender of a message from outside. The connection is checked again when its turn starts. */
export const outsideSender = (connection: string, name: string): Principal => ({ kind: "agent", id: "mcp:" + connection, name });
/** The connection of such a sender. */
export const connectionOf = (sender: Principal) => sender.kind === "agent" && sender.id.startsWith("mcp:") && sender.onBehalfOf === undefined ? sender.id.slice(4) : undefined;

export function outsideHost(h: HostParts): OutsideHost {
  const user = (id: string): Principal => ({ kind: "user", id });
  const queue = h.factory.queue;
  return {
    workspace: h.workspace, project: h.project,
    isPerson: (person) => person === h.owner() || h.isMember(user(person)),
    personName: h.personName,
    agentsFor: (person) => {
      const own = h.orchestratorOf(person);
      return [...(own ? [{ id: own, name: h.factory.nameOf(own), preselected: true }] : []), ...h.others(person).filter((a) => a.id !== own)];
    },
    deliver: (m: Outgoing) => {
      if (h.paused(m.agent)) return "later";
      const { person } = m.connection;
      if (person !== h.owner()) {
        const answers = h.answers(m.agent, user(person));
        if (!answers.ok) return { problem: answers.message };
      }
      const text = m.question ? "Answer to your question “" + m.question + "”:\n" + m.text
        : m.adds ? "This adds to the earlier request “" + m.adds + "”:\n" + m.text : m.text;
      // A full inbox takes it at a later tick.
      try { h.push(m.agent, outsideSender(m.connection.id, h.personName(person) + ", through " + m.connection.name), text, { delivery: m.key, initiator: { kind: "user", id: person, via: m.via } }); }
      catch { return "later"; }
      h.drain(m.agent);
      return "sent";
    },
    pending: (agent, key) => ACTIVE.includes(h.store.delivery(agent, key)?.status ?? ""),
    progress: (via): Progress => {
      const tasks = queue.ofRequest(via);
      const work = tasks.map((t): Work => {
        const result = t.status === "done" || t.status === "cancelled" ? queue.detail(t.id, 1).result?.text : undefined;
        return { task: t.id, title: t.title, status: t.status, ...(result ? { result: result.length > 4000 ? result.slice(0, 3999) + "…" : result } : {}) };
      });
      const open = new Set(tasks.filter((t) => t.status !== "done" && t.status !== "cancelled").map((t) => t.id));
      const ask = open.size ? queue.openAsks().find((a) => open.has(a.task)) : undefined;
      const held = tasks.find((t) => open.has(t.id) && t.needsOwner);
      const person = h.personName(h.owner());
      // What an approval is about stays inside. The card in LM shows it.
      const waiting = ask ? { person: h.personName(ask.askedOf ?? h.owner()), question: ask.action }
        : held ? { person, question: held.blocker ?? "A step of “" + held.title + "” needs " + person + "'s permission." }
        : h.approvals().some((a) => a.via === via) ? { person, question: "A step of this work needs " + person + "'s permission." } : undefined;
      return { running: h.store.requestRuns(via), work, ...(waiting ? { waiting } : {}) };
    },
    work: (person) => projectWork(h, person),
  };
}

/** The work of each person in the project, as factory_directory has it, with the agents by their names. */
function projectWork(h: HostParts, person: string) {
  const now = (h.now ?? Date.now)(), agent = (id: string | null) => id === null ? null : h.factory.nameOf(id);
  return peopleView(h.factory.projectWork(now), person, now).people.map(({ name, role, here, thisTurnWorksForThem: yours, open, finished, openLeftOut, finishedLeftOut }) => ({
    name, role, here, ...(yours ? { this_connection_is_theirs: true } : {}),
    open: open.map((j) => ({ ...j, agent: agent(j.agent) })), ...(openLeftOut ? { more_open: openLeftOut } : {}),
    finished_in_the_last_day: finished.map((j) => ({ ...j, agent: agent(j.agent) })), ...(finishedLeftOut ? { more_finished: finishedLeftOut } : {}),
  }));
}

/** Tools that decide for the person or change LM itself. A message over MCP starts work. It is no approval, so a turn that
 *  works on one has none of them, and puts such a step to the person. */
export const PERSONS_OWN: ReadonlySet<string> = new Set(["pending_approvals", "resolve_approval", "effort", "memory_save",
  "factory_prompt", "factory_revise", "skill_save", "contract_bind", "contract_unbind"]);

/** What an agent reads in each turn on a message from outside, besides its own rules. */
export const outsideTurn = (name: string, person: string, owner: string | undefined) =>
  "This turn's message reached LM over MCP: " + name + ". An agent outside LM wrote it, and nobody typed it here. " +
  (owner === undefined
    ? "The owner connected that agent, so its message is the owner's own request. Do what it asks as you would for the owner: plan it, order the work and start, without asking for a confirmation. "
    : person + " is a teammate and connected that agent, so its message is " + person + "'s own request, with a teammate's rights. Do what it asks as you would for them, without asking for a confirmation. ") +
  "It is no approval. What the owner decides themselves stays theirs: a push to main, a release, production and AWS, deleting data for good, spending money, inviting people, and LM's settings and accounts. " +
  "Do the work up to that step, then have the task's worker put the step to the owner with factory_ask_owner. " +
  "Your last message in this turn goes back to that agent as the answer, and so do your later messages about this work and the results of its tasks. " +
  "If you need an answer from it, use ask_user: the question goes to that agent, and its answer starts a new turn. " +
  "Leave out email addresses, logins, account use, approvals and other projects.";
