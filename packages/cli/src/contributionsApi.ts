import { BringError, QueueError, readContribution, type ContributionView, type Principal } from "@secondaxis/core";
import { holdsCredential } from "./bring/clean";
import type { QueueRole } from "./taskQueueApi";

// Where a teammate's computer sends the agents they bring (task 981, docs/factory-team.md). GET lists what became of
// them, POST sends some, DELETE takes back what the owner hasn't decided. Authority comes only from the signed-in
// person. What arrives is stored and answered at once: the setup agent compares it afterwards.

export type BringHost = {
  factory: string;
  bring(person: Extract<Principal, { kind: "user" }>, contribution: ReturnType<typeof readContribution>): ContributionView;
  withdraw(person: string, id: number): ContributionView;
  mine(person: string): ContributionView[];
};

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refuse = (status: number, code: string, error: string) => reply(status, { error, code });

export function contributionsApi(host: BringHost, role: (p: Principal, factory: string) => QueueRole | null) {
  return async (req: Request, principal: Principal, path: string): Promise<Response> => {
    const m = /^\/factories\/([^/]+)\/contributions(?:\/([1-9]\d{0,15}))?$/.exec(path);
    if (!m) return refuse(404, "not_found", "Not found");
    let factory = "";
    try { factory = decodeURIComponent(m[1]!); } catch { /* No Factory has this id. */ }
    // Somebody who was removed is nobody here.
    const level = principal.kind === "user" && factory === host.factory ? role(principal, factory) : null;
    if (principal.kind !== "user" || !level) return refuse(404, "factory_not_found", "Factory not found");
    if (level === "owner") return refuse(400, "owner", "This project is yours. Its setup agent already works from your own sessions here.");
    const id = m[2] === undefined ? undefined : Number(m[2]);
    try {
      if (req.method === "GET" && id === undefined) return reply(200, { version: 1, contributions: host.mine(principal.id) });
      if (req.method === "DELETE" && id !== undefined) return reply(200, { contribution: host.withdraw(principal.id, id) });
      if (req.method !== "POST" || id !== undefined) return refuse(405, "invalid", "Not available here");
      const body = await req.json().catch(() => null) as { contribution?: unknown } | null;
      if (!body || typeof body !== "object" || Object.keys(body).some((k) => k !== "contribution")) return refuse(400, "invalid", "Expected the agents to bring");
      return reply(202, { contribution: host.bring(principal, readContribution(body.contribution, holdsCredential)) });
    } catch (error) {
      if (error instanceof BringError) return refuse(400, "invalid", error.message);
      if (error instanceof QueueError) return refuse({ invalid: 400, task_not_found: 404, conflict: 409, forbidden: 403, ask_closed: 409 }[error.code], error.code, error.message);
      return refuse(500, "internal", "The project couldn't take the agents in. Try again.");
    }
  };
}
