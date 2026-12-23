// The one slash-command registry.
//
// chat and attach used to carry separate hardcoded tables, and `helpText`
// only knew the chat half — so `/help` in attach mode printed a list that
// omitted the commands you actually attach to use. Both REPLs now describe
// themselves from this file, which is also what a bare `/` renders.

import { modelChoices } from "./models";
import type { HintRow } from "./lineEditor";
import * as ui from "./ui";

export type Mode = "chat" | "attach";

export interface CommandSpec {
  name: string;
  /** Free-text argument hint, e.g. "<query>". Selecting such a command fills
   *  the line so you can type the argument. Mutually exclusive with variants. */
  args?: string;
  summary: string;
  modes: Mode[];
  /** Menu grouping; commands with the same group are listed together. */
  group: string;
  /**
   * Fixed alternatives, each shown as its own runnable row.
   *
   * `/invite [viewer]` read as a single option named "invite viewer", and
   * because it took an argument you couldn't just press Enter to invite
   * anyone. Listing `/invite` and `/invite viewer` separately makes both the
   * choice and the default visible.
   */
  variants?: Array<{ arg: string; summary: string }>;
}

const BOTH: Mode[] = ["chat", "attach"];

export const COMMANDS: CommandSpec[] = [
  { name: "help", summary: "show this list", modes: BOTH, group: "session" },
  { name: "image", args: "[path] [caption]", summary: "attach an image or open the macOS file picker", modes: BOTH, group: "session" },
  { name: "new", summary: "start a fresh session (same as /clear)", modes: ["chat"], group: "session" },
  // A getter: the list grows when this host's engines report their own models (modelCatalog.ts).
  { name: "model", summary: "choose a model for this conversation", get variants() { return modelChoices(); }, modes: BOTH, group: "session" },
  { name: "agents", summary: "show agents in this workspace", modes: BOTH, group: "session" },
  { name: "sessions", summary: "list recent sessions", modes: ["chat"], group: "session" },
  { name: "memory", args: "<query>", summary: "search your memory", modes: ["chat"], group: "session" },
  {
    name: "effort",
    summary: "show effort or set it with /effort [@agent] [high|xhigh|max|ultra]",
    variants: [
      { arg: "high", summary: "High, Claude and Codex" },
      { arg: "xhigh", summary: "XHigh, Claude and Codex (default)" },
      { arg: "max", summary: "Max, Claude and Codex" },
      { arg: "ultra", summary: "Ultra Code: Claude ultracode (xhigh + orchestration), Codex ultra" },
      { arg: "default", summary: "use the Factory default" },
    ],
    modes: BOTH,
    group: "session",
  },
  { name: "clear", summary: "start a fresh session, clearing the screen", modes: BOTH, group: "session" },
  { name: "exit", summary: "leave (the session is saved)", modes: BOTH, group: "session" },

  {
    name: "serve",
    summary: "open this session to others on your network",
    variants: [{ arg: "local", summary: "keep it to this machine only" }],
    modes: ["chat"],
    group: "multiplayer",
  },
  { name: "who", summary: "who is in this session", modes: ["attach"], group: "multiplayer" },
  {
    name: "invite",
    summary: "create an invitation (viewer on subscription hosts)",
    variants: [{ arg: "viewer", summary: "add someone read-only" }],
    modes: BOTH,
    group: "multiplayer",
  },
  { name: "steer", args: "<text>", summary: "nudge the agent at its next tool boundary", modes: ["attach"], group: "multiplayer" },

  { name: "approvals", summary: "what is waiting on you", modes: BOTH, group: "approvals" },
  { name: "approve", args: "[id]", summary: "approve a pending request", modes: BOTH, group: "approvals" },
  { name: "deny", args: "[id]", summary: "deny a pending request", modes: BOTH, group: "approvals" },
  { name: "contracts", summary: "list the contracts bound in this workspace", modes: ["chat"], group: "approvals" },

  { name: "branch", args: "<task>", summary: "fork a parallel stream with its own worktree", modes: ["attach"], group: "parallel work" },
  { name: "streams", summary: "list parallel streams", modes: ["attach"], group: "parallel work" },
  { name: "switch", args: "<id>", summary: "talk to a different stream", modes: ["attach"], group: "parallel work" },
  { name: "main", summary: "back to the main conversation", modes: ["attach"], group: "parallel work" },
  { name: "merge", args: "[id]", summary: "merge a stream back into the workspace", modes: ["attach"], group: "parallel work" },
];

/**
 * Skills marked `command: true` become slash commands too. They're registered
 * at startup rather than listed above because they're whatever the user has
 * installed, and they must show up in the menu and tab-completion like any
 * built-in.
 */
let skillCommands: CommandSpec[] = [];

export function registerSkillCommands(skills: { name: string; description: string; command: boolean }[]): void {
  skillCommands = skills
    .filter((s) => s.command)
    .map((s) => ({
      name: s.name,
      summary: s.description.length > 60 ? `${s.description.slice(0, 57)}…` : s.description,
      modes: ["chat"] as Mode[],
      group: "skills",
    }))
    // A skill must never shadow a built-in — /help has to stay /help.
    .filter((s) => !COMMANDS.some((c) => c.name === s.name));
}

/** True when this name is a user-invocable skill rather than a built-in. */
export function isSkillCommand(name: string): boolean {
  return skillCommands.some((c) => c.name === name);
}

export function commandsFor(mode: Mode): CommandSpec[] {
  return [...COMMANDS, ...skillCommands].filter((c) => c.modes.includes(mode));
}

/** Commands whose name starts with `prefix` — powers "did you mean". */
export function matching(mode: Mode, prefix: string): CommandSpec[] {
  const p = prefix.toLowerCase();
  return commandsFor(mode).filter((c) => c.name.startsWith(p));
}

const label = (c: CommandSpec) => `/${c.name}${c.args ? ` ${c.args}` : ""}`;

/** One selectable entry: a command, or one of its fixed variants. */
interface Entry {
  label: string;
  summary: string;
  group: string;
  /** The buffer this becomes when chosen. */
  value: string;
  /** Free-text argument still to type — chosen entries fill rather than run. */
  fills: boolean;
}

function entriesFor(mode: Mode, filter = ""): Entry[] {
  const out: Entry[] = [];
  for (const c of matching(mode, filter)) {
    out.push({
      label: label(c),
      summary: c.summary,
      group: c.group,
      value: c.args ? `/${c.name} ` : `/${c.name}`,
      fills: Boolean(c.args),
    });
    for (const v of c.variants ?? []) {
      out.push({
        label: `/${c.name} ${v.arg}`,
        summary: v.summary,
        group: c.group,
        value: `/${c.name} ${v.arg}`,
        fills: false,
      });
    }
  }
  return out;
}

/**
 * The menu. `filter` narrows to a prefix so a half-typed `/me` shows only
 * what it could still become.
 */
export function menu(mode: Mode, filter = ""): string {
  const shown = entriesFor(mode, filter);
  if (shown.length === 0) {
    return ui.errorLine(`no command starts with /${filter}`);
  }
  const width = Math.max(...shown.map((e) => e.label.length));
  const grouped = !filter && shown.some((e) => e.group !== shown[0]!.group);
  const lines: string[] = [];
  let group = "";
  for (const e of shown) {
    if (grouped && e.group !== group) {
      group = e.group;
      lines.push(`  ${ui.paint(group.toUpperCase(), ui.c.violet, ui.c.bold)}`);
    }
    lines.push(`  ${ui.paint(e.label.padEnd(width), ui.c.teal, ui.c.bold)}  ${ui.paint(e.summary, ui.c.gray)}`);
  }
  return lines.join("\n");
}

/**
 * Handle the discovery cases every REPL shares: a bare `/`, a prefix that
 * matches nothing, or an ambiguous prefix. Returns true when it printed
 * something and the caller should not try to execute the input.
 */
export function handleDiscovery(mode: Mode, name: string): boolean {
  if (name === "") {
    console.log("");
    console.log(menu(mode));
    return true;
  }
  const hits = matching(mode, name);
  if (hits.length === 0) {
    console.log(ui.errorLine(`unknown command /${name}`));
    console.log(menu(mode));
    return true;
  }
  // An exact name always wins, even when it prefixes a longer command
  // (`/me` is ambiguous, but `/merge` is not "merge or merge-something").
  if (hits.some((c) => c.name === name)) return false;
  if (hits.length === 1) return false; // unique prefix — let the caller run it
  console.log("");
  console.log(menu(mode, name));
  return true;
}

/**
 * The live hint block for a half-typed line: the menu, filtered to what the
 * input could still become, as rows the editor can highlight and select.
 * Anything not starting with "/" hints nothing.
 */
export function hintFor(mode: Mode, buffer: string): HintRow[] {
  if (!buffer.startsWith("/")) return [];
  const typed = buffer.slice(1);
  const first = typed.split(/\s+/)[0] ?? "";
  const cmd = commandsFor(mode).find((c) => c.name === first);

  // Past the command name: only a command with fixed variants still has
  // anything to offer, filtered by what's been typed after it.
  if (/\s/.test(typed)) {
    if (!cmd?.variants) return [];
    const worker = first === "effort" ? typed.slice(first.length).trimStart().match(/^@[A-Za-z0-9_-]+\s+/)?.[0] : undefined;
    const rest = typed.slice(first.length).trimStart().slice(worker?.length ?? 0).toLowerCase();
    const hits = entriesFor(mode, first).filter(
      (e) => e.value.slice(first.length + 2).toLowerCase().startsWith(rest),
    );
    if (worker) {
      for (const hit of hits) hit.label = hit.value = ("/effort " + worker + hit.value.slice(8)).trimEnd();
    }
    return hits.length > 0 ? toRows(hits, false) : [];
  }

  if (first && matching(mode, first).length === 0) return [];
  const shown = entriesFor(mode, first);
  if (shown.length === 0) return [];
  return toRows(shown, !first);
}

function toRows(shown: Entry[], grouped: boolean): HintRow[] {
  const width = Math.max(...shown.map((e) => e.label.length));
  const showGroups = grouped && shown.some((e) => e.group !== shown[0]!.group);
  const rows: HintRow[] = [];
  let group = "";
  for (const e of shown) {
    if (showGroups && e.group !== group) {
      group = e.group;
      rows.push({ text: ui.paint(group.toUpperCase(), ui.c.violet, ui.c.bold) });
    }
    rows.push({
      text: `${ui.paint(e.label.padEnd(width), ui.c.teal, ui.c.bold)}  ${ui.paint(e.summary, ui.c.gray)}`,
      value: e.value,
      // Entries still expecting free text fill the line; the rest run on Enter.
      submit: !e.fills,
    });
  }
  return rows;
}

/** Tab completion: fill in a unique command, or the shared prefix of several. */
export function completeInput(mode: Mode, buffer: string): string | null {
  if (!buffer.startsWith("/") || /\s/.test(buffer)) return null;
  const typed = buffer.slice(1);
  const hits = matching(mode, typed);
  if (hits.length === 0) return null;
  if (hits.length === 1) return `/${hits[0]!.name}${hits[0]!.args ? " " : ""}`;
  // Several candidates — advance to their longest shared prefix.
  let shared = hits[0]!.name;
  for (const c of hits) {
    while (!c.name.startsWith(shared)) shared = shared.slice(0, -1);
  }
  return shared.length > typed.length ? `/${shared}` : null;
}

/** Resolve a possibly-abbreviated name to its full command name. */
export function resolve(mode: Mode, name: string): string {
  const hits = matching(mode, name);
  if (hits.some((c) => c.name === name)) return name;
  return hits.length === 1 ? hits[0]!.name : name;
}
