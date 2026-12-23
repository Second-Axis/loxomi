import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import { agentName, AgentStore, content, modes, wakeSettings, workerAccess, type Profile, type WorkerAccess } from "./agentStore";
import type { Principal, ToolDef } from "@secondaxis/core";

export const managerSkill = readFileSync(join(import.meta.dir, "../skills/manage-agents/SKILL.md"), "utf8");
const fields = {
  name: { type: "string", description: "A stable lowercase agent name." },
  description: { type: "string", description: "One sentence describing the recurring responsibility." },
  instructions: { type: "string", description: "Body of the worker's SKILL.md. Omit frontmatter and secrets." },
  mode: { type: "string", enum: modes },
  intervalMinutes: { type: "integer", minimum: 1, maximum: 525600 },
};
const actionFields = {
  create_agent: { ...fields, access: { type: "string", enum: ["review", "coding"] } },
  configure_agent: { ...fields, paused: { type: "boolean" } },
};
export function managementTools(
  run: (action: string, raw: unknown) => unknown, defaultAccess: WorkerAccess = "review",
): ToolDef[] {
  return Object.entries(actionFields).map(([name, properties]) => ({
    spec: {
      name,
      description:
        name === "create_agent"
          ? `Create a persistent agent and skill. Default ${defaultAccess} access and on-demand wake. Coding includes project edits and local Git under owner policy. Use review for inspection.`
          : "Update a worker skill or wake mode, or set paused. Access is immutable.",
      inputSchema: {
        type: "object",
        properties,
        required: name === "create_agent" ? ["name", "description", "instructions"] : ["name"],
        additionalProperties: false,
      },
    },
    capability: () => null,
    grounded: false,
    intentExempt: true,
    run: async (raw, ctx) => {
      if (ctx.author.kind !== "user") return "denied: management requires an owner turn";
      return JSON.stringify(run(name, raw));
    },
  }));
}
export function change(
  action: string,
  raw: unknown,
  prior: Profile | undefined,
  store: AgentStore,
  now: number,
  session: () => string,
  defaultAccess: WorkerAccess = "review",
): Profile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid agent definition");
  const p = raw as Record<string, unknown>;
  if (action !== "create_agent" && action !== "configure_agent") throw new Error("Unknown action");
  if (Object.keys(p).some((k) => !Object.hasOwn(actionFields[action], k)))
    throw new Error("Unknown field in agent definition");
  const name = agentName(p.name);
  if (action === "create_agent" && (prior || name === "orchestrator"))
    throw new Error("That agent name is already in use or reserved");
  if (action === "configure_agent" && !prior) throw new Error("Unknown agent");
  if (prior?.access === "builtin" && (p.instructions !== undefined || p.description !== undefined))
    throw new Error("Existing playbooks are read in place. Change only the wake settings.");
  const description = p.description !== undefined ? content(p.description, 400) : prior?.description;
  if (!description || /[\r\n]/.test(description)) throw new Error("Provide a one-line description");
  if (p.paused !== undefined && typeof p.paused !== "boolean") throw new Error("Expected a boolean paused flag");
  const access = prior?.access ?? workerAccess(p.access === undefined ? defaultAccess : p.access);
  const wake =
    !prior || p.mode !== undefined || p.intervalMinutes !== undefined
      ? wakeSettings({ ...p, mode: p.mode ?? prior?.mode }, now)
      : { mode: prior.mode, intervalMinutes: prior.intervalMinutes, next: prior.next };
  const instructions = p.instructions !== undefined ? content(p.instructions, 32000) : undefined;
  if (!prior && !instructions) throw new Error("Provide skill instructions");
  const profile: Profile = {
    name,
    description,
    access: access as Profile["access"],
    ...wake,
    paused: p.paused ?? prior?.paused ?? false,
    session: prior?.session ?? session(),
  };
  if (instructions || (prior && p.description !== undefined)) {
    const body = instructions ?? readFileSync(store.skill(name), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
    store.writeSkill(profile, body, !prior);
  }
  if (profile.mode === "webhook") store.ensureKey(name);
  store.save(profile);
  return profile;
}

export async function signedEvent(req: Request, key: string) {
  const signature = req.headers.get("x-hub-signature-256") ?? "";
  const delivery = req.headers.get("x-github-delivery") ?? req.headers.get("x-loxomi-delivery") ?? "";
  if (!/^sha256=[0-9a-f]{64}$/.test(signature) || !/^[\w.-]{1,160}$/.test(delivery))
    return new Response(null, { status: 401 });
  const reader = req.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 65536) {
      await reader.cancel();
      return new Response(null, { status: 413 });
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks);
  const digest = createHmac("sha256", key).update(bytes).digest();
  if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), "hex"))) return new Response(null, { status: 401 });
  const text = bytes.toString("utf8");
  try {
    JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  return { delivery, text };
}
