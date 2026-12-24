import { fields, nonempty, slug } from "./definition";
import { ownerText } from "./ownerMessage";

export interface Assignment {
  title: string;
  outcome: string;
  history: string;
  coordination: string;
  verify: string;
  candidates: string[];
  /** Only the candidates may do this job. It waits for them. */
  wait?: true;
  model?: string;
  parent?: number;
  /** What the job is, for the owner. */
  ownerText?: string;
}

/** The board shows titles, so an agent names the outcome in a few words. The
 *  instruction itself stays in the text. Without a title, a short first line serves as one. */
export const TITLE_LENGTH = 60;
export function outcomeTitle(title: unknown, text?: string): string | undefined {
  const given = title === undefined ? undefined : nonempty(title, "title").replace(/\s+/g, " ").trim();
  const shown = given ?? text?.split("\n").map(line => line.replace(/\s+/g, " ").trim()).find(line => line) ?? "";
  if (shown.length > TITLE_LENGTH)
    throw Error((given === undefined ? "Add a title" : "Shorten the title") + ": name the outcome in 4–8 words, at most " +
      TITLE_LENGTH + " characters. Put the details in the text.");
  return given;
}

/** resolve: the id a candidate means, which may be given by name. */
export function parseAssignments(value: unknown, resolve = (candidate: string) => candidate): Assignment[] {
  if (!Array.isArray(value) || !value.length || value.length > 200) throw Error("Expected 1–200 independent assignments");
  return value.map(raw => {
    const row = fields(raw, ["title", "outcome", "history", "coordination", "verify", "candidates", "wait", "model", "parent", "ownerText"]);
    if (!Array.isArray(row.candidates)) throw Error("Expected a list of eligible workers");
    if (row.wait !== undefined && typeof row.wait !== "boolean") throw Error("wait is true or false");
    if (row.wait && !row.candidates.length) throw Error("A job that waits names the worker it waits for in candidates");
    const title = outcomeTitle(nonempty(row.title, "title"))!;
    if (row.parent !== undefined && (typeof row.parent !== "number" || !Number.isSafeInteger(row.parent) || row.parent < 1))
      throw Error("Invalid parent task");
    return {
      title, outcome: nonempty(row.outcome, "outcome"), history: nonempty(row.history, "history"),
      coordination: nonempty(row.coordination, "coordination"), verify: nonempty(row.verify, "verify"),
      candidates: [...new Set(row.candidates.map(value => {
        const id = typeof value === "string" ? resolve(value) : value;
        try { return slug(id); }
        catch { throw Error("Invalid dispatch candidate. Use the name field from list_agents, or the label, for each worker."); }
      }))],
      ...(row.wait ? { wait: true as const } : {}),
      ...(row.model === undefined ? {} : { model: nonempty(row.model, "model") }),
      ...(row.parent === undefined ? {} : { parent: row.parent }),
      ...(row.ownerText === undefined ? {} : { ownerText: ownerText(row.ownerText) }),
    };
  });
}

/** Bipartite matching. A job goes to a worker it names, else to a free general worker unless it waits for its own.
 * With more jobs than workers, earlier jobs come first. A flexible job can move to leave a specialist free.
 * Results are indices into the original plan, even after reassignment. */
export function matchWorkers(jobs: Pick<Assignment, "candidates" | "model" | "wait">[], ready: Map<string, string>, general: string[] = []) {
  const free = (names: string[], model?: string) => names.filter(w => ready.has(w))
    .sort((a,b) => Number(ready.get(b) === model) - Number(ready.get(a) === model));
  const named = jobs.map(j => free(j.candidates, j.model));
  const any = jobs.map((j, i) => j.wait ? named[i]! : [...free(general.filter(w => !j.candidates.includes(w)), j.model), ...named[i]!]);
  const match = (turns: number[], rounds: string[][][]) => {
    const taken = new Map<string, number>();
    const workers = new Map<number, string>();
    function offer(choices: string[][], i: number, seen: Set<string>): boolean {
      // Move another job only when nobody else is free.
      for (const worker of [...choices[i]!.filter(w => !taken.has(w)), ...choices[i]!.filter(w => taken.has(w))]) {
        if (seen.has(worker)) continue;
        seen.add(worker);
        const prior = taken.get(worker);
        if (prior === undefined || offer(choices, prior, seen)) {
          taken.set(worker, i);
          workers.set(i, worker);
          return true;
        }
      }
      return false;
    }
    for (const choices of rounds) for (const i of turns) if (!workers.has(i)) offer(choices, i, new Set());
    return workers;
  };
  // First which jobs start now, then as many of those as possible with a worker they name.
  const start = match(jobs.map((_, i) => i), [any]);
  return match([...start.keys()].sort((a, b) => a - b), [named, any]);
}
