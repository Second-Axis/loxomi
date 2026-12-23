// Pattern-based policy: allow | ask | deny | route-to-owner over glob-ish
// patterns, last-match-wins (DESIGN.md §6.2 — opencode's proven language,
// plus the owner-routing decision).

import type { PolicyDecision } from "../types";

export type PolicyMap = Record<string, Record<string, PolicyDecision>>;

export function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]");
  return new RegExp(`^${escaped}$`);
}

/**
 * Decide for (toolOrCapability, input). Rules for the tool are evaluated in
 * declaration order; the LAST matching pattern wins. No rule → fallback.
 */
export function decide(
  policy: PolicyMap,
  tool: string,
  input: string,
  fallback: PolicyDecision = "ask",
): PolicyDecision {
  // Tool keys themselves may be patterns (e.g. "jira:*#write").
  let rules: Record<string, PolicyDecision> | undefined;
  for (const key of Object.keys(policy)) {
    if (key === tool || globToRegex(key).test(tool)) rules = policy[key];
  }
  if (!rules) return fallback;
  let decision: PolicyDecision | null = null;
  for (const [pattern, d] of Object.entries(rules)) {
    if (globToRegex(pattern).test(input)) decision = d;
  }
  return decision ?? fallback;
}

/**
 * Match bash commands against patterns on the PARSED command, so
 * `git commit -m "rm -rf"` never matches an `rm *` rule. Compound commands
 * (&&, ||, ;, |) must have EVERY segment allowed; any deny denies the whole.
 */
export function decideBash(
  rules: Record<string, PolicyDecision>,
  command: string,
  fallback: PolicyDecision | ((segment: string) => PolicyDecision) = "ask",
): PolicyDecision {
  const segments = splitCommand(command);
  const severity: Record<PolicyDecision, number> = {
    allow: 0,
    ask: 1,
    "route-to-owner": 2,
    deny: 3,
  };
  let worst: PolicyDecision = "allow";
  for (const seg of segments) {
    let decision: PolicyDecision | null = null;
    for (const [pattern, d] of Object.entries(rules)) {
      if (globToRegex(pattern).test(seg)) decision = d;
    }
    const effective = decision ?? (typeof fallback === "function" ? fallback(seg) : fallback);
    if (severity[effective] > severity[worst]) worst = effective;
  }
  return worst;
}

/**
 * Decide for a live tool invocation. Bash commands are judged per parsed
 * segment (worst decision wins); every other tool matches its input patterns
 * against the JSON-serialized input. Fallback "allow": a policy restricts
 * what it names, it does not close the world. Shared by the policy
 * middleware and the loop's approval gate so the two can never disagree.
 */
export function decideToolCall(
  policy: PolicyMap,
  tool: string,
  input: unknown,
  fallback: PolicyDecision | ((input: unknown) => PolicyDecision) = "allow",
): PolicyDecision {
  if (tool === "bash") {
    let rules: Record<string, PolicyDecision> | undefined;
    for (const key of Object.keys(policy)) {
      if (key === "bash" || globToRegex(key).test("bash")) rules = policy[key];
    }
    const command = String((input as { command?: unknown } | null)?.command ?? "");
    // Only unmatched segments need the developer's defaults. A native
    // exception on one segment must not make the other segments ask again.
    if (!rules) return typeof fallback === "function" ? fallback(input) : fallback;
    return decideBash(rules, command, typeof fallback === "function"
      ? (segment) => fallback({ command: segment })
      : fallback);
  }
  return decide(policy, tool, JSON.stringify(input ?? {}), typeof fallback === "function" ? fallback(input) : fallback);
}

/**
 * Merge policy layers, weaker first: later layers override earlier ones on
 * the same (tool, pattern) pair and append otherwise. Rule order inside a
 * tool's map is preserved (earlier layer's rules first), keeping
 * last-match-wins meaningful across layers.
 */
export function mergePolicy(...layers: Array<PolicyMap | undefined>): PolicyMap {
  const out: PolicyMap = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [tool, rules] of Object.entries(layer)) {
      out[tool] = { ...(out[tool] ?? {}), ...rules };
    }
  }
  return out;
}

/** Split a shell command into top-level segments, respecting quotes. */
export function splitCommand(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      cur += c;
      if (c === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (c === ";" || c === "|" || c === "\n" || c === "&") {
      segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim().length > 0) segments.push(cur.trim());
  return segments.filter((s) => s.length > 0);
}
