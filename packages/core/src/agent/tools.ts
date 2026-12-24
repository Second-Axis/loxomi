// Core tools (DESIGN.md §7.1, §9): pi's minimal grounded set plus the memory
// tools that make memory part of the substrate. Every tool declares whether
// it is grounded (needs a workspace lease) and which capability it exercises.

import type { ToolSpec } from "./provider";
import type { Workspace } from "./workspace";
import type { MemoryStore } from "../memory/store";
import type { Viewer } from "../memory/namespace";
import { isRedacted } from "../memory/namespace";
import type { EventKind, MemoryType, Namespace, Principal } from "../types";

export interface ToolCtx {
  signal?: AbortSignal | undefined;
  /** Explicit outcome for raw output that can look like an error. Thrown
   *  errors and policy rejections always override this per-call value. */
  isError?: boolean;
  workspace: () => Promise<Workspace>;
  memory?: MemoryStore | undefined;
  viewer?: Viewer | undefined;
  /** Namespace new memories land in (the acting user's personal ns by default). */
  memoryNamespace?: Namespace | undefined;
  author: Principal;
  /** Someone other than the owner started the work of this turn. */
  othersWork?: boolean;
  sessionId: string;
  /** Host-generated ledger reference to the request that started this turn. */
  requestEventId?: string;
  subjects: readonly string[];
  /** Append a system-authored event to the session ledger — for tools whose
   *  effect IS a record (contract_sign). Absent outside a running loop. */
  emit?: ((kind: EventKind, payload: unknown) => void) | undefined;
  /** The authority the capability gate resolved for this call: whose power it
   *  runs under, and which grant allowed it ("self" for owner self-use).
   *  Tools that talk to external enforcement points (the gateway) forward
   *  these so the audit chain continues past the process boundary. */
  executedAs?: Principal | undefined;
  authorizedBy?: string | undefined;
}

export interface ToolDef {
  spec: ToolSpec;
  grounded: boolean;
  /** Capability the call exercises, derived from input; null = ungated. */
  capability: (input: unknown) => string | null;
  /** True → no `_intent` field is injected into this tool's schema. Cheap
   *  reads and conversational tools are exempt; anything that writes, runs,
   *  or reaches an integration states its why. */
  intentExempt?: boolean;
  /** The policy layer evaluates this call as another tool's call, e.g. the
   *  attachment tool's saveAs as a workspace `write` of that path, so every
   *  role, file rule and permission applies exactly as it would to that write.
   *  Approval prompts and the ledger still show the real call. */
  policyAs?: (input: unknown) => { tool: string; input: unknown } | undefined;
  run(input: unknown, ctx: ToolCtx): Promise<string>;
}

const str = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v.length === 0) throw new Error(`tool: '${field}' must be a non-empty string`);
  return v;
};

export function coreTools(opts: { subjects?: readonly string[] } = {}): ToolDef[] {
  const subjects = opts.subjects;
  return [
    {
      spec: {
        name: "read",
        description: "Read a file from the workspace.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      grounded: true,
      capability: () => "fs:workspace#read",
      intentExempt: true,
      run: async (input, ctx) => {
        const { path } = input as { path: string };
        const content = await (await ctx.workspace()).readFile(str(path, "path"));
        ctx.isError = false;
        return content;
      },
    },
    {
      spec: {
        name: "write",
        description: "Create or overwrite a file in the workspace.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
      grounded: true,
      capability: () => "fs:workspace#write",
      run: async (input, ctx) => {
        const { path, content } = input as { path: string; content: string };
        await (await ctx.workspace()).writeFile(str(path, "path"), content ?? "");
        return `wrote ${path}`;
      },
    },
    {
      spec: {
        name: "edit",
        description: "Surgically replace exact text in a file. oldText must be unique.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } },
          required: ["path", "oldText", "newText"],
        },
      },
      grounded: true,
      capability: () => "fs:workspace#write",
      run: async (input, ctx) => {
        const { path, oldText, newText } = input as { path: string; oldText: string; newText: string };
        await (await ctx.workspace()).editFile(str(path, "path"), str(oldText, "oldText"), newText ?? "");
        return `edited ${path}`;
      },
    },
    {
      spec: {
        name: "bash",
        description: "Run a shell command in the workspace.",
        inputSchema: {
          type: "object",
          properties: { command: { type: "string" }, timeoutMs: { type: "number" } },
          required: ["command"],
        },
      },
      grounded: true,
      capability: () => "bash:workspace",
      run: async (input, ctx) => {
        const { command, timeoutMs } = input as { command: string; timeoutMs?: number };
        const r = await (await ctx.workspace()).exec(str(command, "command"), {
          requester: ctx.author, ...(ctx.signal ? { signal: ctx.signal } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        const out = [r.stdout, r.stderr].filter((s) => s.length > 0).join("\n--- stderr ---\n");
        ctx.isError = r.code !== 0;
        return r.code === 0 ? out || "(no output)" : `exit ${r.code}\n${out}`;
      },
    },
    {
      spec: {
        name: "ls",
        description: "List directory entry names. Local owners can also give an absolute path under their home directory.",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      grounded: true,
      capability: () => "fs:workspace#read",
      intentExempt: true,
      run: async (input, ctx) => {
        const { path } = input as { path: string };
        const entries = await (await ctx.workspace()).ls(str(path, "path"), ctx.author);
        ctx.isError = false;
        return entries.join("\n");
      },
    },
    {
      spec: {
        name: "memory_search",
        description:
          "Search personal and org memory. Search unfiltered first; the result footer shows subject facets to drill down with.",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" }, subject: { type: "string" } },
          required: ["query"],
        },
      },
      grounded: false,
      capability: () => null,
      intentExempt: true,
      run: async (input, ctx) => {
        if (!ctx.memory || !ctx.viewer) return "memory is not configured for this session";
        const { query, subject } = input as { query: string; subject?: string };
        const { results, facets } = ctx.memory.search(str(query, "query"), ctx.viewer, {
          k: 5,
          ...(subject !== undefined ? { subject } : {}),
        });
        if (results.length === 0) return "no matching memories";
        const lines = results.map(({ memory }) => {
          if (isRedacted(memory)) {
            return `- [${memory.id}] (${memory.memoryType} · ${memory.subject}) [org memory, content private — ${memory.contentChars} chars, via ${memory.provenance.tool}]`;
          }
          return `- [${memory.id}] ${memory.content} (${memory.memoryType} · ${memory.subject})`;
        });
        const facetLine = Object.entries(facets)
          .sort((a, b) => b[1] - a[1])
          .map(([s, n]) => `${s} ${n}`)
          .join(" · ");
        return `${lines.join("\n")}\nBy subject: ${facetLine}`;
      },
    },
    {
      spec: {
        name: "memory_save",
        description:
          "Save a durable memory (fact, preference, decision, runbook, convention). Provenance is attached automatically." +
          (subjects ? ` Valid subjects: ${subjects.join(", ")}.` : ""),
        inputSchema: {
          type: "object",
          properties: {
            content: { type: "string" },
            memoryType: {
              type: "string",
              enum: ["identity", "preference", "decision", "fact", "context", "reference", "runbook", "convention"],
            },
            subject: subjects ? { type: "string", enum: [...subjects] } : { type: "string" },
          },
          required: ["content", "memoryType", "subject"],
        },
      },
      grounded: false,
      capability: () => null, // org writes route through policy at a higher layer
      intentExempt: true,
      run: async (input, ctx) => {
        if (!ctx.memory || !ctx.memoryNamespace) return "memory is not configured for this session";
        const { content, memoryType, subject } = input as {
          content: string;
          memoryType: string;
          subject: string;
        };
        const save = (subj: string) =>
          ctx.memory!.save({
            content: str(content, "content"),
            memoryType: memoryType as MemoryType,
            subject: subj,
            namespace: ctx.memoryNamespace!,
            provenance: {
              kind: "chat",
              tool: "memory_save",
              ref: ctx.sessionId,
              occurredAt: new Date().toISOString(),
            },
            author: ctx.author,
            sessionId: ctx.sessionId,
          });
        let result;
        let coerced = "";
        try {
          result = save(str(subject, "subject"));
        } catch (e) {
          // A wrong subject must not strand the save in a retry loop — the
          // memory matters more than its filing. Coerce and say so.
          if (String(e).includes("invalid subject")) {
            result = save("general");
            coerced = ` (subject "${subject}" is not valid, filed under "general")`;
          } else throw e;
        }
        if (result.status === "saved" || result.status === "chained") return `saved (${result.status})${coerced}`;
        if (result.status === "update_required") return `updated: superseded ${result.existing!.id}${coerced}`;
        return `${result.status}: existing memory ${result.existing!.id} — use supersede/link to update it`;
      },
    },
  ];
}
