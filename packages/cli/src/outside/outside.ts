// Agents outside LM give it work over MCP (task 884). This joins the connections, their line of messages and the tools,
// and asks the host for everything about agents, people and the Queue. docs/mcp-server.md has it in plain words.
import { withoutLinks } from "@secondaxis/core";
import type { MCP_TOOLS } from "../../../remote/src/mcpTools";
import { hideSecrets } from "../approvalRelay";
import { Connections, type AgentChoice, type Connection } from "./connections";
import { OutsideRoutes, type RoutesOptions } from "./http";
import { RequestError, Requests, type Outgoing, type Progress, type Reading, type RequestView, type SendInput } from "./requests";
import type { Call } from "./mcp";

export type OutsideHost = {
  workspace: string;
  /** The project's name for people. */
  project: string;
  isPerson(person: string): boolean;
  personName(person: string): string;
  agentsFor(person: string): AgentChoice[];
  deliver(message: Outgoing): "sent" | "later" | { problem: string };
  pending(agent: string, key: string): boolean;
  progress(via: string): Progress;
  /** The project's work as this person may see it, one row per person. */
  work(person: string): unknown;
};
export type OutsideOptions = Pick<RoutesOptions, "agentCalls" | "place"> & { now?: () => number };

/** A wait keeps a request open, so a client gets only a few at a time. More of them are answered at once. */
const MOST_WAITS = 8;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

/** Text that leaves LM: no secrets, no email addresses, no login name in a path, and no links that only LM opens. */
export function clean(text: string, home = process.env.HOME): string {
  const out = hideSecrets(withoutLinks(text)).replace(EMAIL, "[email address]");
  return (home && home.length > 1 ? out.replaceAll(home, "~") : out).replace(/(?<![\w.~-])\/(?:Users|home)\/[^/\s"'`)]+/g, "~");
}
const cleanAll = (value: unknown): unknown =>
  typeof value === "string" ? clean(value)
  : Array.isArray(value) ? value.map(cleanAll)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanAll(v)]))
  : value;

export class Outside {
  readonly connections: Connections;
  readonly requests: Requests;
  readonly routes: OutsideRoutes;
  private readonly waits = new Map<string, number>();

  constructor(path: string, private readonly host: OutsideHost, o: OutsideOptions = {}) {
    const now = o.now ? { now: o.now } : {};
    this.connections = new Connections(path, { workspace: host.workspace, isPerson: host.isPerson, agentsFor: host.agentsFor, ...now });
    this.requests = new Requests(this.connections, { deliver: host.deliver, pending: host.pending, progress: host.progress, clean, ...now });
    this.routes = new OutsideRoutes(this.connections, {
      call: (connection) => this.call(connection),
      project: host.project,
      ...(o.place ? { place: o.place } : {}),
      ...(o.agentCalls ? { agentCalls: o.agentCalls } : {}),
    });
  }
  close() { this.requests.close(); this.connections.close(); }

  personName(person: string) { return this.host.personName(person); }
  /** "Aakash, through Second Axis" */
  sender(connection: Connection) { return this.host.personName(connection.person) + ", through " + connection.name; }
  /** The same for work that a request led to. A removed connection keeps its name here. */
  source(person: string, via: string) {
    const name = this.connections.nameOf(via.split(":")[0]!);
    return this.host.personName(person) + (name ? ", through " + name : "");
  }

  call(connection: Connection): Call {
    return async (tool, input, signal) => {
      switch (tool as (typeof MCP_TOOLS)[number]["name"]) {
        case "send_message": return this.send(connection, input as SendInput);
        case "read_replies": return this.read(connection, input as { request?: string; after?: number; wait_seconds?: number }, signal);
        case "list_work": return this.list(connection);
        default: throw new RequestError("There is no tool " + tool + ".");
      }
    };
  }

  private send(connection: Connection, input: SendInput) {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) throw new RequestError("The text is empty.");
    if (text.length > 20_000) throw new RequestError("The text is longer than 20,000 characters. Shorten it, or send it in parts with reply_to.");
    const agent = this.agent(connection, input.agent);
    const sent = this.requests.send(connection, { ...input, text }, agent);
    const { ahead, ...answer } = sent;
    return {
      ...answer,
      note: sent.repeated ? "LM already had this message. Nothing was ordered twice."
        : sent.state === "in_line" ? "LM has it. " + (ahead === 1 ? "1 message is" : ahead + " messages are") + " before it in line."
        : "LM has it. Use read_replies with this id for the answer.",
    };
  }

  private async read(connection: Connection, input: { request?: string; after?: number; wait_seconds?: number }, signal?: AbortSignal) {
    const { wait_seconds: seconds = 0, ...what } = input;
    const waiting = this.waits.get(connection.id) ?? 0;
    if (!(seconds > 0) || waiting >= MOST_WAITS) return this.shown(connection, this.requests.read(connection.id, what));
    this.waits.set(connection.id, waiting + 1);
    try { return this.shown(connection, await this.requests.wait(connection.id, what, Math.min(seconds, 25) * 1000, signal)); }
    finally { this.waits.set(connection.id, this.waits.get(connection.id)! - 1); }
  }
  private shown(connection: Connection, reading: Reading) {
    const names = new Map(this.connections.agentsFor(connection.person).map((a) => [a.id, a.name]));
    const { more, ...rest } = reading;
    return {
      ...rest,
      requests: reading.requests.map((r) => ({ ...r, agent: names.get(r.agent) ?? r.agent, ...(note(r) ? { note: note(r) } : {}) })),
      ...(more ? { more: "There are more messages. Read them with after: " + reading.next + "." } : {}),
    };
  }

  private list(connection: Connection) {
    const agents = this.connections.agentsFor(connection.person);
    const main = this.agent(connection, undefined);
    return {
      person: this.host.personName(connection.person), project: this.host.project,
      main_agent: agents.find((a) => a.id === main)?.name ?? main,
      agents: agents.map((a) => ({ id: a.id, name: a.name })),
      work: cleanAll(this.host.work(connection.person)),
    };
  }

  /** Who gets a message: the agent it names, else the connection's, else the person's own Orchestrator. */
  private agent(connection: Connection, asked: string | undefined): string {
    const choices = this.connections.agentsFor(connection.person);
    if (asked !== undefined) {
      const wanted = asked.trim().replace(/^@/, "").toLowerCase();
      const found = choices.filter((c) => c.id.toLowerCase() === wanted || c.name.toLowerCase() === wanted);
      if (found.length !== 1) throw new RequestError("There is no agent " + asked + " here. The agents are: " + choices.map((c) => c.name).join(", ") + ".");
      return found[0]!.id;
    }
    const own = choices.find((c) => c.id === connection.agent) ?? choices.find((c) => c.preselected) ?? choices[0];
    if (!own) throw new RequestError("LM has no agent that can take messages now. Try again later.");
    return own.id;
  }
}

const note = (r: RequestView) =>
  r.state === "question" ? "LM asks you this. Answer with send_message and reply_to: " + r.id + "."
  : r.state === "waiting_for_person" ? "Only " + r.waiting_for!.person + " can answer this, in LM. LM goes on by itself after that."
  : undefined;
