// "Bring your agents" (task 981): what the study on this computer and the team's factory answer, for the screens in
// app/bring and for the owner's task (app/tasks/brought.tsx). Pure, so the page and its tests agree on the words.

export type SkillFile = { path:string; text:string };
export type Skill = { id:string; description:string; text:string; files:SkillFile[] };
export type Check = { every:string; check:string };
/** What leaves the computer for one agent, and nothing else (packages/core/src/factory/contribution.ts). */
export type BroughtAgent = { id:string; name:string; does:string; jobs:string; instructions:string; skills:Skill[]; schedule:Check[] };
export type Draft = BroughtAgent & { selected:boolean; from:"sessions" | "agent" | "skill" | "instructions"; basedOn:string; notes:string[] };
export type Engine = "claude" | "codex";
export type EngineState = { id:Engine; name:string; state:"ready" | "signed-out" | "missing"; account?:string; signin?:string };
export type Said = { who:"you" | "setup"; text:string; about?:string; at:number };
export type Problem = { text:string; fix:"sign-in" | "update" | "limit" | "retry" | "stopped" };
/** signin: the person's own Claude account in LM on this computer. Without it, the program's own sign-in. */
export type Study = {
  step:"start" | "studying" | "review" | "sent"; checkout:string; engine:Engine; signin?:string; instructions:string;
  running?:{ kind:"study" | "revise"; at:number; phase:"collect" | "read" | "write"; read:number; sessions:number; about?:string };
  problem?:Problem; drafts:Draft[]; reason:string; past?:{ sessions:number; from:string | null; to:string | null };
  talk:Said[]; sent?:{ id:string; at:number; agents:{ id:string; name:string }[] };
};
export type Choices = { engines:EngineState[]; folders:string[] };
export type Preview = { contribution:{ version:1; agents:BroughtAgent[] }; bytes:number; scripts:{ agent:string; files:string[] }[] };

export type OutcomeState = "merging" | "waiting" | "in_team" | "merged" | "left_out" | "refused" | "withdrawn";
export type Outcome = { id:string; name:string; state:OutcomeState; agent?:{ id:string; name:string }; why?:string; changed?:string };
export type Contribution = { id:number; sentAt:number; state:OutcomeState; agents:Outcome[] };

export const plural = (n:number, one:string, many = one + "s") => n + " " + (n === 1 ? one : many);
const units = { m:"minute", h:"hour", d:"day" } as const;
export const every = (value:string) => {
  const m = /^(\d+)([mhd])$/.exec(value);
  if (!m) return value;
  const unit = units[m[2] as "m" | "h" | "d"];
  return "Every " + (m[1] === "1" ? unit : m[1] + " " + unit + "s");
};
/** A file that can be run, as the factory judges it (contribution.ts isScript). */
export const isScript = (f:SkillFile) => f.text.startsWith("#!") || !/\.(?:md|markdown|txt|json|jsonc|csv|tsv|ya?ml|toml|html?|css|svg)$/i.test(f.path);
export const size = (bytes:number) => bytes < 1000 ? bytes + " characters" : Math.round(bytes / 1000) + ",000 characters";

export const engineName = (id:Engine) => id === "claude" ? "Claude Code" : "Codex";
/** How to get a program ready, for someone who may have used it only in an app. Claude has a button of its own beside it. */
export const getReady = (e:Pick<EngineState, "id" | "state">) => e.state === "missing" ? engineName(e.id) + " isn't installed on this Mac."
  : e.id === "claude" ? "Claude Code: sign in here." : "Codex: open Terminal, type “codex login”, and follow what it says.";
/** One choice under "Runs on your own": a program on its own sign-in, or on one of the person's Claude accounts in LM. */
export const choiceOf = (e:Pick<EngineState, "id" | "signin">) => e.id + (e.signin ? ":" + e.signin : "");
/** A sign-in that LM can renew under the same name. A setup token can't be. */
export const canRenew = (signin:string | undefined) => !!signin && /^signin-[0-9a-f]{16}$/.test(signin);

const day = (at:string | null) => {
  const d = at ? new Date(at) : null;
  return d && !isNaN(+d) ? d.toLocaleDateString("en-US", { month:"short", day:"numeric", year:"numeric" }) : "";
};
export const pastText = (p:Study["past"]) => {
  if (!p?.sessions) return "";
  const from = day(p.from), to = day(p.to);
  return "From " + plural(p.sessions, "session") + (from && to ? from === to ? " on " + to : ", " + from + " to " + to : "") + ".";
};
export const ago = (at:number, now:number) => {
  const minutes = Math.floor((now - at) / 60_000);
  return minutes < 1 ? "less than a minute" : minutes < 60 ? plural(minutes, "minute") : plural(Math.floor(minutes / 60), "hour");
};
/** Where a brought agent stands, in one sentence. */
export function outcomeText(o:Outcome, owner:string):string {
  const other = o.agent && o.agent.name.toLowerCase() !== o.name.toLowerCase() ? o.agent.name : "";
  switch (o.state) {
    case "merging": return "Being merged. The team's setup agent compares it with the agents that are there.";
    case "waiting": return "Waiting for " + owner + "'s yes" + (other ? ", as part of " + other : "") + ".";
    case "in_team": return "In the team" + (other ? " as " + other : "") + ".";
    case "merged": return "Merged into " + (o.agent?.name ?? "an agent that was there") + ".";
    case "left_out": return "Left out." + (o.agent ? " " + o.agent.name + " does this already." : "");
    case "refused": return owner + " said no. Nothing of it was kept.";
    case "withdrawn": return "You took it back.";
  }
}
export const undecided = (c:Contribution | undefined) => c?.state === "merging" || c?.state === "waiting";

const str = (v:unknown, max = 120_000) => typeof v === "string" ? v.slice(0, max) : "";
const obj = (v:unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
const list = <T>(v:unknown, read:(item:unknown) => T | null):T[] => (Array.isArray(v) ? v : []).map(read).filter((x):x is T => x !== null);
const states:readonly string[] = ["merging", "waiting", "in_team", "merged", "left_out", "refused", "withdrawn"];
const named = (v:unknown) => { const r = obj(v), id = str(r.id, 200); return id ? { id, name:str(r.name, 200) || id } : null; };

/** The team's answer about what was sent. An older factory answers something else: null. */
export function readContributions(v:unknown):Contribution[] | null {
  const r = obj(v);
  if (!Array.isArray(r.contributions)) return null;
  return list(r.contributions, readContribution);
}
export function readContribution(v:unknown):Contribution | null {
  const c = obj(v);
  if (typeof c.id !== "number" || !states.includes(c.state as string)) return null;
  return { id:c.id, sentAt:typeof c.sentAt === "number" ? c.sentAt : 0, state:c.state as OutcomeState, agents:list(c.agents, item => {
    const a = obj(item), who = named(item), agent = named(a.agent);
    if (!who || !states.includes(a.state as string)) return null;
    return { ...who, state:a.state as OutcomeState, ...(agent ? { agent } : {}), ...(str(a.why) ? { why:str(a.why, 2000) } : {}), ...(str(a.changed) ? { changed:str(a.changed, 2000) } : {}) };
  }) };
}

// ---------------------------------------------------------------- the owner's card (packages/core/src/factory/contributions.ts MergePart)

export type BroughtPart = {
  brought:{ id:string; name:string }[]; action:"add" | "change" | "leave"; agent:{ id:string; name:string } | null;
  does:string; jobs:string; watches:boolean; summary:string; instructions:string | null; before:string | null;
  skills:Skill[]; dropped:string[]; removed:string[]; checks:Check[] | null; why:string; changed:string | null; rewritten:boolean;
};
export type BroughtCard = { from:string; state:OutcomeState; parts:BroughtPart[] };
const names = (v:unknown) => list(v, x => typeof x === "string" ? x.slice(0, 200) : null);
const check = (v:unknown) => { const c = obj(v); return str(c.check) ? { every:str(c.every, 10), check:str(c.check, 2000) } : null; };
export function readBroughtCard(v:unknown):BroughtCard | null {
  const r = obj(v);
  if (!states.includes(r.state as string) || !Array.isArray(r.parts)) return null;
  return { from:str(r.from, 200), state:r.state as OutcomeState, parts:list(r.parts, item => {
    const p = obj(item), action = p.action;
    if (action !== "add" && action !== "change" && action !== "leave") return null;
    return { brought:list(p.brought, named), action, agent:named(p.agent), does:str(p.does), jobs:str(p.jobs), watches:p.watches === true, summary:str(p.summary),
      instructions:typeof p.instructions === "string" ? str(p.instructions) : null,
      // The bridge has turned it into the text already when this runs on the page.
      before:typeof p.before === "string" ? str(p.before) : typeof obj(p.before).instructions === "string" ? str(obj(p.before).instructions) : null,
      skills:list(p.skills, s => { const k = obj(s), id = str(k.id, 200); return id ? { id, description:str(k.description), text:str(k.text),
        files:list(k.files, f => { const x = obj(f); return str(x.path, 400) ? { path:str(x.path, 400), text:str(x.text) } : null; }) } : null; }),
      dropped:names(p.dropped), removed:names(p.removed), checks:Array.isArray(p.checks) ? list(p.checks, check) : null,
      why:str(p.why), changed:str(p.changed) || null, rewritten:p.rewritten === true };
  }) };
}

export type DiffLine = { kind:"same" | "out" | "in"; text:string };
/** What changes between two texts, line by line. Texts too long to compare come as all out and all in. */
export function lineDiff(before:string, after:string):DiffLine[] {
  const a = before.split("\n"), b = after.split("\n"), all = (kind:DiffLine["kind"], lines:string[]) => lines.map(text => ({ kind, text }));
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end), middle:DiffLine[] = [];
  if (x.length * y.length > 4_000_000) middle.push(...all("out", x), ...all("in", y));
  else {
    const w = y.length + 1, best = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
      best[i * w + j] = x[i] === y[j] ? best[(i + 1) * w + j + 1]! + 1 : Math.max(best[(i + 1) * w + j]!, best[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { middle.push({ kind:"same", text:x[i]! }); i++; j++; }
      else if (j >= y.length || (i < x.length && best[(i + 1) * w + j]! >= best[i * w + j + 1]!)) middle.push({ kind:"out", text:x[i++]! });
      else middle.push({ kind:"in", text:y[j++]! });
    }
  }
  return [...all("same", a.slice(0, start)), ...middle, ...all("same", a.slice(a.length - end))];
}
