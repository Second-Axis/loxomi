// What a finished job leaves open (task 1202). Agents name it at the end of a result, where nobody has to act on it. So LM
// asks once at closing, and shows the points again in the agent's next look (Dreaming), because each job starts in a clean
// conversation. The words below are the ones agents use in their reports, in English. Without them nobody is asked.

/** Headings under which reports name such points. "Not tested" says how far the proof goes, and "not touched" that the job
 *  stayed in its limits, so neither is one of them. */
const HEADING = /^(?:(?:not|nothing) (?:done|changed|fixed)|(?:still |also )?open(?: points?| questions?)?|left(?: (?:behind|open|over|alone|undone))|seen\b[^:.]{0,40}|noted|noticed|good to know|known (?:limits?|issues?|problems?)|(?:for )?later|follow[- ]?ups?|next(?: steps?)?|for you to decide|to decide|(?:(?:side |other )?findings?|found)\b[^:.]{0,40}|remaining|unresolved)(?:\s*[,/(][^:]{0,60})?$/i;
const SAID = /\b(?:(?:may|might|could) deserve|did(?:n't| not) (?:look into|fix)|left (?:it |them |this |that )?alone|(?:for |in )?a later version|out of scope|not part of this (?:job|task)|has the same (?:fault|bug|problem)|for the same reason\b.*\bnot changed)\b/i;
/** It says already what becomes of it: nothing, or a task or post holds it. */
const SETTLED = /^(?:(?:none|nothing|n\/a)\b|no(?: (?:open|known|further|other)\b.*)?\W*$|-+$)|\b(?:nobody|no one|no-one) (?:needs?|has) to act|\bno (?:action|follow-up) (?:is )?needed|\b(?:now|in|as|to|by|see|with) (?:#|tasks? |posts? )\d+|\((?:now )?(?:#|tasks? |posts? )?\d+\)$/i;
const MOST = 5, LONGEST = 220;

const bare = (line: string) => line.replace(/^[\s#>*•-]+|^\s*\d+[.)]\s+/g, "").replace(/\*\*/g, "").trim();

export function openPoints(result: string): string[] {
  const out: string[] = [], add = (text: string) => {
    const point = bare(text).replace(/\s+/g, " ");
    if (point.length < 20 || point.startsWith("|") || SETTLED.test(point)) return;
    const short = point.length > LONGEST ? point.slice(0, LONGEST - 1).trimEnd() + "…" : point;
    if (!out.some((o) => o.includes(short) || short.includes(o))) out.push(short);
  };
  let under = false, gap = false;
  for (const line of result.split("\n")) {
    const text = bare(line);
    if (!text) { gap = under; continue; }
    const colon = text.indexOf(":"), head = (colon > 0 ? text.slice(0, colon) : text).replace(/\.$/, "").trim();
    if (HEADING.test(head) && (colon > 0 || text.length < 60)) {
      under = true;
      gap = false;
      if (colon > 0) add(text.slice(colon + 1));
      continue;
    }
    const item = /^\s*(?:[-*•]|\d+[.)])\s/.test(line);
    // A list goes on after an empty line. Any other text there starts something new.
    if (gap && !item || !item && /^[A-Z][A-Z /]{3,}(?::|$)/.test(text) || !item && /^\s*(?:#|\*\*)/.test(line)) under = false;
    gap = false;
    if (under) add(text);
    else for (const sentence of text.split(/(?<=[.!?])\s+(?=[A-Z"“])/)) if (SAID.test(sentence)) add(sentence);
  }
  return out.slice(0, MOST);
}

/** What LM answers, once, to whoever closes a job whose result names open points. The job stays closed. */
export const CLOSING_NOTE = "Your result leaves these points open. The job stays closed, and LM asks this once. " +
  "Does each still hold, what is the next step, and who takes it? If a point can cost someone else time, give it a task or a post on the message board. " +
  "Or add a note here: nobody needs to act as long as … “Later” needs a task that holds it.";

/** Words that say nothing about what a task is about. */
const COMMON = new Set("the and for with from that this its not are was can all any one two now when who what how into onto over again more than out off per own each every new use make made stay let get has have".split(" "));
const words = (title: string) => new Set((title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2 && !COMMON.has(w))
  .map((w) => w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, "") : w));
/** Whether two titles seem to name the same outcome: half the words of the shorter one, and at least two. */
export function alike(a: string, b: string) {
  const [x, y] = [words(a), words(b)], same = [...x].filter((w) => y.has(w)).length;
  return same >= 2 && same * 2 >= Math.min(x.size, y.size);
}
