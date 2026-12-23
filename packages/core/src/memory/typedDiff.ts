// Typed-value diff: the mechanism that catches "same sentence, new number"
// before cosine similarity gets a vote (DESIGN.md §8.2). A changed date or
// number leaves cosine similarity high, so naive dedup silently discards
// exactly the updates that matter most.

const PATTERNS: Record<string, RegExp> = {
  money: /(?:[$€£₹]\s?\d[\d,]*(?:\.\d+)?[kmb]?|\d[\d,]*(?:\.\d+)?\s?(?:usd|eur|gbp|inr|dollars?|euros?))/gi,
  percent: /\d+(?:\.\d+)?\s?(?:%|percent)/gi,
  isoDate: /\b\d{4}-\d{2}-\d{2}\b/g,
  slashDate: /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g,
  monthDate:
    /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{4})\b/gi,
  time: /\b\d{1,2}:\d{2}\s?(?:am|pm)?\b/gi,
  version: /\bv?\d+\.\d+(?:\.\d+)+\b/g,
  number: /\b\d[\d,]*(?:\.\d+)?\b/g,
};

export interface TypedValues {
  [category: string]: string[];
}

export function extractTypedValues(text: string): TypedValues {
  const out: TypedValues = {};
  let remaining = text;
  // Extract in specificity order; strip matches so `number` doesn't re-claim
  // the digits inside a date or money amount.
  for (const [name, re] of Object.entries(PATTERNS)) {
    const matches = remaining.match(re) ?? [];
    if (matches.length > 0) {
      out[name] = matches.map((m) => m.toLowerCase().replace(/[\s,]/g, ""));
      remaining = remaining.replace(re, " ");
    }
  }
  return out;
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 1 && !/^\d+$/.test(t)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * True when `next` is the same statement skeleton as `prev` with different
 * typed values (dates, numbers, money, percentages, versions) — i.e. an
 * update that must supersede, never dedup away.
 */
export function isTypedUpdate(prev: string, next: string, skeletonThreshold = 0.6): boolean {
  const pv = extractTypedValues(prev);
  const nv = extractTypedValues(next);
  const categories = new Set([...Object.keys(pv), ...Object.keys(nv)]);
  if (categories.size === 0) return false;

  let valuesDiffer = false;
  for (const c of categories) {
    const a = (pv[c] ?? []).slice().sort().join("|");
    const b = (nv[c] ?? []).slice().sort().join("|");
    if (a !== b) {
      valuesDiffer = true;
      break;
    }
  }
  if (!valuesDiffer) return false;

  // Same skeleton: high non-typed token overlap.
  return jaccard(tokenize(prev), tokenize(next)) >= skeletonThreshold;
}
