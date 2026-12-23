import { expect, test } from "bun:test";
import fc from "fast-check";
import { summarizeSwarm } from "../src/swarmSummary";

// Contract (owner task 1, backend owns src/swarmSummary.ts): summarizeSwarm(rows) is a named, pure
// export over readonly agent rows with an optional activity (optional state string) and optional
// queuedMessages / queuedNotices numbers. It returns exactly
// {agents, working, waitingApproval, waitingAnswer, idle, offline, unknown, queuedMessages, queuedNotices}.
// Every row counts once, the orchestrator included. working, waiting_approval, waiting_answer, idle and
// offline map to their bucket; everything else, a missing state included, is unknown. The two queue
// fields are summed independently: a missing value, any value other than a nonnegative safe integer,
// or a sum past Number.MAX_SAFE_INTEGER makes just that total null. Empty input is all zeros.

type Activity = { readonly state?: string; readonly tool?: string; readonly since?: string; readonly at?: string };
/** Shaped like the host's GET /agents owner rows (roles.ts ownerRows), with the extra fields the summary must ignore. */
type Row = {
  readonly name: string;
  readonly running?: boolean;
  readonly queued?: number;
  readonly activity?: Activity;
  readonly queuedMessages?: number;
  readonly queuedNotices?: number;
};
type Summary = {
  agents: number; working: number; waitingApproval: number; waitingAnswer: number;
  idle: number; offline: number; unknown: number; queuedMessages: number | null; queuedNotices: number | null;
};

const MAX = Number.MAX_SAFE_INTEGER;
const T = "2026-12-19T00:00:00.000Z";
const ZERO: Summary = {
  agents: 0, working: 0, waitingApproval: 0, waitingAnswer: 0, idle: 0, offline: 0, unknown: 0, queuedMessages: 0, queuedNotices: 0,
};
const KEYS = Object.keys(ZERO).sort();
const KNOWN = [
  ["working", "working"],
  ["waiting_approval", "waitingApproval"],
  ["waiting_answer", "waitingAnswer"],
  ["idle", "idle"],
  ["offline", "offline"],
] as const;

/** Runtime values outside the declared type, for the invalid-input cases. */
const raw = (v: unknown) => v as number;

let seq = 0;
/** One agent row. state undefined = no activity at all; queue keys are omitted unless given. */
function row(state: string | undefined, queues: { queuedMessages?: number; queuedNotices?: number } = { queuedMessages: 0, queuedNotices: 0 }, name = `w${++seq}`): Row {
  return {
    name, running: true, queued: 0,
    ...(state === undefined ? {} : { activity: { state, since: T, at: T } }),
    ...queues,
  };
}
const q = (queuedMessages: number, queuedNotices: number) => ({ queuedMessages, queuedNotices });

function deepFreeze<V>(v: V): V {
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
    Object.freeze(v);
  }
  return v;
}

/** Exactly the nine keys, integer counts, and a nonnegative safe integer or null for each queue total. */
function expectShape(s: unknown) {
  expect(s).not.toBeNull();
  expect(typeof s).toBe("object");
  expect(Object.keys(s as object).sort()).toEqual(KEYS);
  const r = s as Summary;
  for (const k of ["agents", "working", "waitingApproval", "waitingAnswer", "idle", "offline", "unknown"] as const) {
    expect(Number.isSafeInteger(r[k]) && r[k] >= 0).toBe(true);
  }
  for (const k of ["queuedMessages", "queuedNotices"] as const) {
    const v = r[k];
    expect(v === null || (Number.isSafeInteger(v) && v >= 0)).toBe(true);
  }
  expect(r.working + r.waitingApproval + r.waitingAnswer + r.idle + r.offline + r.unknown).toBe(r.agents);
}

// ---- exact keys, empty input, the contract example ----

test("empty input returns exactly the nine keys, all zero (queue totals 0, not null)", () => {
  const s = summarizeSwarm([]);
  expectShape(s);
  expect(s).toStrictEqual(ZERO);
});

test("contract example: one waiting_approval row with queuedMessages 2 and no queuedNotices", () => {
  const s = summarizeSwarm([row("waiting_approval", { queuedMessages: 2 })]);
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 1, waitingApproval: 1, queuedMessages: 2, queuedNotices: null });
});

test("no extra keys leak from the rows (name, running, queued, activity, tool) or from the state strings", () => {
  const s = summarizeSwarm([
    { name: "a", running: false, queued: 13, activity: { state: "working", tool: "shell", since: T, at: T }, queuedMessages: 1, queuedNotices: 12 },
    row("toString"), row("__proto__"), row("constructor"),
  ]);
  expectShape(s);
  for (const k of ["name", "running", "queued", "activity", "tool", "state", "rows", "total"]) expect(s).not.toHaveProperty(k);
});

// ---- state buckets ----

test.each(KNOWN)("state %s counts in %s and nowhere else", (state, bucket) => {
  const s = summarizeSwarm([row(state, q(0, 0))]);
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 1, [bucket]: 1 });
});

const UNKNOWN_ACTIVITY: ReadonlyArray<readonly [string, Row]> = [
  ["no activity key", { name: "x", queuedMessages: 0, queuedNotices: 0 }],
  ["activity without state", { name: "x", activity: { since: T, at: T }, queuedMessages: 0, queuedNotices: 0 }],
  ["activity.state undefined", { name: "x", activity: { state: raw(undefined) as unknown as string }, queuedMessages: 0, queuedNotices: 0 }],
  ["empty string", row("", q(0, 0))],
  ["unrecognized 'busy'", row("busy", q(0, 0))],
  ["wrong case 'WORKING'", row("WORKING", q(0, 0))],
  ["padded ' idle '", row(" idle ", q(0, 0))],
  ["camelCase 'waitingApproval'", row("waitingApproval", q(0, 0))],
  ["hyphenated 'waiting-answer'", row("waiting-answer", q(0, 0))],
  ["literal 'unknown'", row("unknown", q(0, 0))],
  ["bucket name 'agents'", row("agents", q(0, 0))],
  ["prototype key 'toString'", row("toString", q(0, 0))],
  ["prototype key '__proto__'", row("__proto__", q(0, 0))],
  ["prototype key 'constructor'", row("constructor", q(0, 0))],
  ["prototype key 'hasOwnProperty'", row("hasOwnProperty", q(0, 0))],
  ["non-string null", { name: "x", activity: { state: raw(null) as unknown as string }, queuedMessages: 0, queuedNotices: 0 }],
  ["non-string number", { name: "x", activity: { state: raw(1) as unknown as string }, queuedMessages: 0, queuedNotices: 0 }],
];

test.each(UNKNOWN_ACTIVITY)("absent or unrecognized state (%s) counts once as unknown", (_label, r) => {
  const s = summarizeSwarm([r]);
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 1, unknown: 1 });
});

test("mixed states: every row counted exactly once, buckets add up to agents, duplicate names are not merged", () => {
  const rows: readonly Row[] = [
    row("working", q(1, 0)), row("working", q(0, 2)), row("working", q(0, 0)),
    row("waiting_approval", q(3, 1)), row("waiting_approval", q(0, 0)),
    row("waiting_answer", q(0, 4)),
    row("idle", q(0, 0)), row("idle", q(5, 0)), row("idle", q(0, 0)), row("idle", q(0, 0)),
    row("offline", q(0, 6)), row("offline", q(0, 0)),
    row(undefined, q(1, 1)), row("busy", q(0, 0)), row("", q(0, 0)),
    row("idle", q(0, 0), "same-name"), row("idle", q(0, 0), "same-name"),
  ];
  const s = summarizeSwarm(rows);
  expectShape(s);
  expect(s).toStrictEqual({
    agents: 17, working: 3, waitingApproval: 2, waitingAnswer: 1, idle: 6, offline: 2, unknown: 3,
    queuedMessages: 10, queuedNotices: 14,
  });
});

// ---- orchestrator ----

test("the orchestrator row counts once like any agent: its bucket and both queue fields are included", () => {
  const rows: readonly Row[] = [
    row("working", q(2, 1), "orchestrator"),
    row("idle", q(0, 3), "frontend-lead"),
    row("waiting_answer", q(1, 0), "backend-lead"),
  ];
  expect(summarizeSwarm(rows)).toStrictEqual({ ...ZERO, agents: 3, working: 1, idle: 1, waitingAnswer: 1, queuedMessages: 3, queuedNotices: 4 });
});

test("an orchestrator-only swarm, with and without activity", () => {
  expect(summarizeSwarm([row("waiting_approval", q(4, 5), "orchestrator")]))
    .toStrictEqual({ ...ZERO, agents: 1, waitingApproval: 1, queuedMessages: 4, queuedNotices: 5 });
  expect(summarizeSwarm([row(undefined, q(0, 0), "orchestrator")]))
    .toStrictEqual({ ...ZERO, agents: 1, unknown: 1 });
});

// ---- queue sums ----

test("queue fields sum independently; the host's combined `queued` total is ignored", () => {
  // Typed as full host rows: rows carrying the host's extra fields must be accepted as they are.
  const rows: readonly Row[] = [
    { name: "a", queued: 13, activity: { state: "idle" }, queuedMessages: 1, queuedNotices: 12 },
    { name: "b", queued: 999, activity: { state: "idle" }, queuedMessages: 0, queuedNotices: 7 },
    { name: "c", queued: 0, activity: { state: "idle" }, queuedMessages: 4, queuedNotices: 0 },
  ];
  const s = summarizeSwarm(rows);
  expect(s).toStrictEqual({ ...ZERO, agents: 3, idle: 3, queuedMessages: 5, queuedNotices: 19 });
});

const POSITIONS = ["first", "middle", "last"] as const;
function placed(at: (typeof POSITIONS)[number], odd: Row): Row[] {
  const a = row("working", q(3, 4)), b = row("idle", q(1, 0));
  return at === "first" ? [odd, a, b] : at === "middle" ? [a, odd, b] : [a, b, odd];
}

test.each(POSITIONS.map((p) => [p] as const))("a missing queuedMessages (%s row) nulls only queuedMessages; queuedNotices and counts are kept", (at) => {
  const s = summarizeSwarm(placed(at, row("offline", { queuedNotices: 5 })));
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 3, working: 1, idle: 1, offline: 1, queuedMessages: null, queuedNotices: 9 });
});

test.each(POSITIONS.map((p) => [p] as const))("a missing queuedNotices (%s row) nulls only queuedNotices; queuedMessages and counts are kept", (at) => {
  const s = summarizeSwarm(placed(at, row("offline", { queuedMessages: 5 })));
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 3, working: 1, idle: 1, offline: 1, queuedMessages: 9, queuedNotices: null });
});

test("a queue key present with value undefined counts as missing", () => {
  const odd = { name: "u", activity: { state: "idle" }, queuedMessages: raw(undefined), queuedNotices: 2 } as Row;
  expect(summarizeSwarm([row("working", q(1, 1)), odd])).toStrictEqual({ ...ZERO, agents: 2, working: 1, idle: 1, queuedMessages: null, queuedNotices: 3 });
});

test("both queue fields missing nulls both totals but keeps every count", () => {
  const s = summarizeSwarm([row("idle", {}), row("working", q(1, 1)), row(undefined, {})]);
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 3, idle: 1, working: 1, unknown: 1, queuedMessages: null, queuedNotices: null });
});

const INVALID: ReadonlyArray<readonly [string, unknown]> = [
  ["-1", -1],
  ["fraction 1.5", 1.5],
  ["NaN", NaN],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
  ["2^53 (MAX_SAFE_INTEGER + 1)", 2 ** 53],
  ["MAX_SAFE_INTEGER + 2", MAX + 2],
  ["1e21", 1e21],
  ["-MAX_SAFE_INTEGER", -MAX],
  ["numeric string '2'", "2"],
  ["null", null],
  ["boolean true", true],
  ["object {}", {}],
  ["boxed Number(3)", Object(3)],
];

test.each(INVALID)("invalid queuedMessages %s nulls only queuedMessages", (_label, bad) => {
  const s = summarizeSwarm([row("working", q(3, 4)), row("idle", { queuedMessages: raw(bad), queuedNotices: 5 }), row("offline", q(1, 0))]);
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 3, working: 1, idle: 1, offline: 1, queuedMessages: null, queuedNotices: 9 });
});

test.each(INVALID)("invalid queuedNotices %s nulls only queuedNotices", (_label, bad) => {
  const s = summarizeSwarm([row("working", q(3, 4)), row("idle", { queuedMessages: 5, queuedNotices: raw(bad) }), row("offline", q(0, 1))]);
  expectShape(s);
  expect(s).toStrictEqual({ ...ZERO, agents: 3, working: 1, idle: 1, offline: 1, queuedMessages: 8, queuedNotices: null });
});

test("an invalid value stays null whatever follows it (no recovery from later valid rows)", () => {
  const s = summarizeSwarm([
    row("idle", { queuedMessages: -1, queuedNotices: 0 }),
    row("idle", { queuedMessages: 1, queuedNotices: 1.5 }),
    row("idle", q(1, 1)), row("idle", q(2, 2)),
  ]);
  expect(s).toStrictEqual({ ...ZERO, agents: 4, idle: 4, queuedMessages: null, queuedNotices: null });
});

test("zero is a valid queue value", () => {
  expect(summarizeSwarm([row("idle", q(0, 0)), row("idle", q(0, 0))])).toStrictEqual({ ...ZERO, agents: 2, idle: 2 });
});

// ---- safe limit and overflow ----

test("sums that land exactly on MAX_SAFE_INTEGER are kept", () => {
  expect(summarizeSwarm([row("idle", q(MAX, MAX))])).toStrictEqual({ ...ZERO, agents: 1, idle: 1, queuedMessages: MAX, queuedNotices: MAX });
  expect(summarizeSwarm([row("idle", q(MAX - 5, 0)), row("idle", q(5, MAX))]))
    .toStrictEqual({ ...ZERO, agents: 2, idle: 2, queuedMessages: MAX, queuedNotices: MAX });
  expect(summarizeSwarm([row("idle", q(2 ** 52, 0)), row("idle", q(2 ** 52 - 1, 0)), row("idle", q(0, 0))]))
    .toStrictEqual({ ...ZERO, agents: 3, idle: 3, queuedMessages: MAX, queuedNotices: 0 });
});

test("queuedMessages overflow nulls only queuedMessages", () => {
  for (const pair of [[MAX, 1], [1, MAX], [MAX, MAX], [2 ** 52, 2 ** 52]] as const) {
    const s = summarizeSwarm([row("working", q(pair[0], 2)), row("idle", q(pair[1], 3))]);
    expect(s).toStrictEqual({ ...ZERO, agents: 2, working: 1, idle: 1, queuedMessages: null, queuedNotices: 5 });
  }
});

test("queuedNotices overflow nulls only queuedNotices", () => {
  for (const pair of [[MAX, 1], [1, MAX], [MAX, MAX], [2 ** 52, 2 ** 52]] as const) {
    const s = summarizeSwarm([row("working", q(2, pair[0])), row("idle", q(3, pair[1]))]);
    expect(s).toStrictEqual({ ...ZERO, agents: 2, working: 1, idle: 1, queuedMessages: 5, queuedNotices: null });
  }
});

test("an overflowed total stays null when later rows add more or add zero", () => {
  const s = summarizeSwarm([row("idle", q(MAX, 0)), row("idle", q(1, 0)), row("idle", q(5, 0)), row("idle", q(0, 0))]);
  expect(s).toStrictEqual({ ...ZERO, agents: 4, idle: 4, queuedMessages: null, queuedNotices: 0 });
});

test("overflow in one queue and a missing value in the other are independent", () => {
  const s = summarizeSwarm([row("idle", { queuedMessages: MAX }), row("offline", { queuedMessages: 1, queuedNotices: 4 })]);
  expect(s).toStrictEqual({ ...ZERO, agents: 2, idle: 1, offline: 1, queuedMessages: null, queuedNotices: null });
  const t = summarizeSwarm([row("idle", { queuedMessages: 2, queuedNotices: MAX }), row("offline", { queuedMessages: 1, queuedNotices: 1 })]);
  expect(t).toStrictEqual({ ...ZERO, agents: 2, idle: 1, offline: 1, queuedMessages: 3, queuedNotices: null });
});

// ---- purity and readonly input ----

test("accepts deeply frozen input and leaves it unchanged", () => {
  const rows = deepFreeze([
    row("working", q(1, 2), "orchestrator"), row("waiting_answer", { queuedMessages: 3 }), row(undefined, q(MAX, 0)),
    row("busy", { queuedMessages: raw("2"), queuedNotices: 1 }),
  ]);
  const before = structuredClone(rows);
  const s = summarizeSwarm(rows);
  expect(s).toStrictEqual({ ...ZERO, agents: 4, working: 1, waitingAnswer: 1, unknown: 2, queuedMessages: null, queuedNotices: null });
  expect(rows).toStrictEqual(before);
  expect(Object.isFrozen(rows) && rows.every((r) => Object.isFrozen(r))).toBe(true);
});

test("does not mutate unfrozen input either (no sort, no added keys, no defaults written back)", () => {
  const rows: Row[] = [row("idle", q(1, 1), "b"), row(undefined, {}, "a"), row("working", q(0, 2), "c")];
  const before = structuredClone(rows);
  const order = rows.map((r) => r.name);
  summarizeSwarm(rows);
  expect(rows).toStrictEqual(before);
  expect(rows.map((r) => r.name)).toEqual(order);
  expect(rows[1]).not.toHaveProperty("activity");
  expect(rows[1]).not.toHaveProperty("queuedMessages");
});

test("pure: same input gives equal results, calls share no state, each call returns its own object", () => {
  const a: readonly Row[] = [row("working", q(1, 1)), row("idle", q(2, 2))];
  const b: readonly Row[] = [row("offline", { queuedNotices: 9 })];
  const expectedA = { ...ZERO, agents: 2, working: 1, idle: 1, queuedMessages: 3, queuedNotices: 3 };
  const expectedB = { ...ZERO, agents: 1, offline: 1, queuedMessages: null, queuedNotices: 9 };
  const bFirst = summarizeSwarm(b);
  const a1 = summarizeSwarm(a);
  const b1 = summarizeSwarm(b);
  const a2 = summarizeSwarm(a);
  expect(a1).toStrictEqual(expectedA);
  expect(a2).toStrictEqual(expectedA);
  expect(b1).toStrictEqual(expectedB);
  expect(bFirst).toStrictEqual(expectedB);
  expect(a1).not.toBe(a2);
  expect(summarizeSwarm([])).toStrictEqual(ZERO);
  // an earlier result is not overwritten by later calls
  expect(a1).toStrictEqual(expectedA);
});

// ---- property check against an independent BigInt reference ----

const BUCKET = new Map<unknown, keyof Summary>(KNOWN.map(([s, b]) => [s, b]));
function reference(rows: readonly Row[]): Summary {
  const out: Summary = { ...ZERO };
  const total = (k: "queuedMessages" | "queuedNotices") => {
    let sum = 0n;
    for (const r of rows) {
      const v: unknown = r[k];
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return null;
      sum += BigInt(v);
    }
    return sum > BigInt(MAX) ? null : Number(sum);
  };
  for (const r of rows) {
    out.agents++;
    const b = BUCKET.get(r.activity?.state) ?? "unknown";
    (out[b] as number)++;
  }
  out.queuedMessages = total("queuedMessages");
  out.queuedNotices = total("queuedNotices");
  return out;
}

test("property: matches the reference for arbitrary rows and never touches frozen input", () => {
  const state = fc.constantFrom("working", "waiting_approval", "waiting_answer", "idle", "offline", "busy", "", "WORKING", "toString", "__proto__");
  const activity = fc.option(fc.record({ state: fc.option(state, { nil: undefined }) }, { requiredKeys: [] }), { nil: undefined });
  const queue = fc.oneof(
    { weight: 8, arbitrary: fc.nat({ max: 1000 }) },
    { weight: 1, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: fc.constantFrom(-1, 1.5, NaN, Infinity, 2 ** 53) },
    { weight: 1, arbitrary: fc.constantFrom(MAX, MAX - 1, 2 ** 52) },
  );
  const anyRow = fc.tuple(fc.constantFrom("orchestrator", "w1", "w2"), activity, queue, queue).map(([name, act, m, n]): Row => ({
    name,
    ...(act === undefined ? {} : { activity: act.state === undefined ? {} : { state: act.state } }),
    ...(m === undefined ? {} : { queuedMessages: m }),
    ...(n === undefined ? {} : { queuedNotices: n }),
  }));
  fc.assert(fc.property(fc.array(anyRow, { maxLength: 30 }), (rows) => {
    const frozen = deepFreeze(rows);
    const before = structuredClone(frozen);
    const s = summarizeSwarm(frozen);
    expectShape(s);
    expect(s).toStrictEqual(reference(frozen));
    expect(frozen).toStrictEqual(before);
  }), { numRuns: 500 });
});
