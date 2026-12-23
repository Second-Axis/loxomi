import { expect, test } from "bun:test";
import { rankWorkers } from "../src/workerAvailability";

const idle = { paused: false, running: false, waitingApproval: 0 };

function workload(queued: number, inProgress: number) {
  return { available: true, counts: { queued, inProgress } };
}

function worker(name: string, queued = 0, inProgress = 0) {
  return {
    ...idle,
    name,
    runtimeJobs: { queued: 0 },
    tasks: workload(queued, inProgress),
  };
}

test("available workers rank by total tasks and retain input order on ties", () => {
  const rows = [
    worker("busy", 0, 6),
    worker("zulu", 3, 0),
    worker("light", 1, 1),
    worker("alpha", 0, 3),
    worker("empty"),
  ];

  expect(rankWorkers(rows).map(row => row.name)).toEqual([
    "empty", "light", "zulu", "alpha", "busy",
  ]);
});

test("each runtime blocker moves a worker to the end in original order", () => {
  const rows = [
    { ...worker("paused", 8), paused: true },
    { ...idle, name: "missing runtime queue", tasks: workload(0, 0) },
    worker("ready", 10),
    { ...worker("running", 3), running: true },
    { ...worker("waiting"), waitingApproval: 1 },
    { ...worker("queued"), runtimeJobs: { queued: 2 } },
    { ...worker("invalid queue"), runtimeJobs: { queued: -1 } },
    { ...idle, name: "no workload", runtimeJobs: { queued: 0 } },
  ];

  expect(rankWorkers(rows).map(row => [row.name, row.availableNow])).toEqual([
    ["ready", true],
    ["no workload", true],
    ["paused", false],
    ["missing runtime queue", false],
    ["running", false],
    ["waiting", false],
    ["queued", false],
    ["invalid queue", false],
  ]);
});

test("missing and unavailable workloads stay available behind all known totals", () => {
  const rows = [
    { ...worker("stale"), tasks: { available: false, counts: { queued: 0, inProgress: 0 } } },
    { ...idle, name: "missing tasks", runtimeJobs: { queued: 0 } },
    worker("known", 2, 1),
    { ...worker("missing counts"), tasks: { available: true } },
  ];

  expect(rankWorkers(rows).map(row => [row.name, row.availableNow])).toEqual([
    ["known", true],
    ["stale", true],
    ["missing tasks", true],
    ["missing counts", true],
  ]);
});

test("invalid counts and overflow keep their place among unknown workloads", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const rows = [
    { ...worker("unknown"), tasks: { available: false } },
    worker("overflow", max, 1),
    worker("negative queued", -1, 2),
    worker("negative in progress", 2, -1),
    worker("fractional queued", 0.5, 1),
    worker("fractional in progress", 1, 0.5),
    worker("fractional pair", 0.5, 0.5),
    worker("unsafe queued", max + 1, 0),
    worker("unsafe in progress", 0, max + 1),
    worker("largest safe total", max - 1, 1),
  ];

  const ranked = rankWorkers(rows);
  expect(ranked.map(row => row.name)).toEqual([
    "largest safe total", "unknown", "overflow", "negative queued",
    "negative in progress", "fractional queued", "fractional in progress",
    "fractional pair", "unsafe queued", "unsafe in progress",
  ]);
  expect(ranked.every(row => row.availableNow)).toBe(true);
});

test("ranking preserves duplicate and reserved names, extra fields and the original input", () => {
  const rows = [
    { ...worker("orchestrator", 4), id: 1, profile: { team: "ops" } },
    { ...worker("__proto__", 2), id: 2, profile: { team: "cli" } },
    { ...worker("orchestrator"), id: 3, profile: { team: "web" } },
  ] as const;
  const original = structuredClone(rows);

  const ranked = rankWorkers(rows);
  expect(rows).toStrictEqual(original);
  expect(ranked).toStrictEqual([
    { ...original[2], availableNow: true },
    { ...original[1], availableNow: true },
    { ...original[0], availableNow: true },
  ]);
});
