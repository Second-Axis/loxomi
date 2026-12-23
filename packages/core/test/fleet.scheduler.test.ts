// TESTING.md layer 5: scheduler — budget algebra, fairness, lineage abort,
// and the thousand-agent shape with bounded concurrency. All fake agents,
// zero network, zero model.
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  BudgetExceededError,
  BudgetTracker,
  DepthExceededError,
  Scheduler,
} from "../src/fleet/scheduler";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("budget algebra", () => {
  test("children carve from the parent; lineage spend never exceeds the root cap (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 10_000 }),
        fc.array(fc.integer({ min: 1, max: 5_000 }), { minLength: 1, maxLength: 8 }),
        (rootCap, childCaps) => {
          const root = new BudgetTracker({ maxTokens: rootCap, maxDepth: 3 });
          let totalSpent = 0;
          for (const cap of childCaps) {
            const child = new BudgetTracker({ maxTokens: cap, maxDepth: 3 }, root);
            // Spend the child's entire effective allowance.
            const allowance = child.remaining();
            try {
              child.spend(allowance);
              totalSpent += allowance;
            } catch (e) {
              expect(e).toBeInstanceOf(BudgetExceededError);
            }
          }
          expect(totalSpent).toBeLessThanOrEqual(rootCap);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("exhaustion is a clean error, not silence", () => {
    const b = new BudgetTracker({ maxTokens: 100, maxDepth: 2 });
    b.spend(90);
    expect(() => b.spend(20)).toThrow(BudgetExceededError);
    b.spend(10); // exactly to the cap is fine
    expect(() => b.spend(1)).toThrow(BudgetExceededError);
  });

  test("a child without its own cap spends against the parent pool", () => {
    const root = new BudgetTracker({ maxTokens: 100, maxDepth: 3 });
    const child = new BudgetTracker({ maxDepth: 3 }, root);
    child.spend(60);
    expect(root.remaining()).toBe(40);
    expect(() => child.spend(50)).toThrow(BudgetExceededError);
  });

  test("depth caps kill runaway recursion", () => {
    const root = new BudgetTracker({ maxTokens: 100, maxDepth: 2 });
    const c1 = new BudgetTracker({ maxDepth: 2 }, root);
    const c2 = new BudgetTracker({ maxDepth: 2 }, c1);
    expect(() => new BudgetTracker({ maxDepth: 2 }, c2)).toThrow(DepthExceededError);
  });
});

describe("scheduler", () => {
  test("a 1,000-agent fleet completes with in-flight never exceeding the slot cap", async () => {
    const scheduler = new Scheduler({ slots: { pure: 32 } });
    const handles = Array.from({ length: 1000 }, (_, i) =>
      scheduler.spawn({
        lane: "fleet",
        cls: "pure",
        label: `agent-${i}`,
        run: async () => {
          await tick();
          return i;
        },
      }),
    );
    const results = await Promise.all(handles.map((h) => h.result));
    expect(results.length).toBe(1000);
    expect(new Set(results).size).toBe(1000);
    expect(scheduler.peakInFlight.pure).toBeLessThanOrEqual(32);
    expect(scheduler.peakInFlight.pure).toBeGreaterThan(1); // it actually parallelized
  });

  test("fairness: an interactive turn enqueued behind a fleet starts at the next free slot", async () => {
    const scheduler = new Scheduler({ slots: { model: 2 } });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    // Fill both slots, then queue a deep fleet backlog.
    for (let i = 0; i < 2; i++) {
      scheduler.spawn({
        lane: "fleet",
        cls: "model",
        label: `busy-${i}`,
        run: async () => {
          await gate;
          order.push(`busy-${i}`);
        },
      });
    }
    for (let i = 0; i < 50; i++) {
      scheduler.spawn({
        lane: "fleet",
        cls: "model",
        label: `fleet-${i}`,
        run: async () => {
          order.push(`fleet-${i}`);
        },
      });
    }
    const human = scheduler.spawn({
      lane: "interactive",
      cls: "model",
      label: "human-turn",
      run: async () => {
        order.push("human-turn");
      },
    });
    release();
    await human.result;
    // The human ran before every fleet task despite 50 of them queued first.
    const humanIdx = order.indexOf("human-turn");
    const firstFleetIdx = order.findIndex((l) => l.startsWith("fleet-"));
    expect(humanIdx).toBeGreaterThanOrEqual(0);
    if (firstFleetIdx !== -1) expect(humanIdx).toBeLessThan(firstFleetIdx);
  });

  test("aborting a spawn cancels its entire lineage tree, including queued descendants", async () => {
    const scheduler = new Scheduler({ slots: { pure: 2 } });
    const completed: string[] = [];
    let childHandles: Array<{ state: () => string }> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const parent = scheduler.spawn({
      lane: "fleet",
      cls: "pure",
      label: "parent",
      run: async (ctx) => {
        childHandles = Array.from({ length: 10 }, (_, i) =>
          ctx.spawn({
            cls: "pure",
            label: `child-${i}`,
            run: async (cctx) => {
              await gate;
              if (cctx.signal.aborted) throw new Error("aborted");
              completed.push(`child-${i}`);
            },
          }),
        );
        await gate;
        if (ctx.signal.aborted) throw new Error("aborted");
        completed.push("parent");
      },
    });

    await tick(); // let children enqueue
    parent.abort();
    release();
    await tick();
    await tick();

    expect(completed).toEqual([]); // nothing in the lineage completed
    for (const h of childHandles) {
      expect(["aborted"]).toContain(h.state());
    }
    await expect(parent.result).rejects.toThrow();
  });

  test("budget exhaustion inside a fleet is terminal for that task, not the fleet", async () => {
    const scheduler = new Scheduler({ slots: { pure: 8 } });
    const parentBudget = { maxTokens: 100, maxDepth: 3 };
    const outcomes: string[] = [];

    const parent = scheduler.spawn({
      lane: "fleet",
      cls: "pure",
      label: "parent",
      budget: parentBudget,
      run: async (ctx) => {
        const kids = [40, 40, 40].map((cap, i) =>
          ctx.spawn({
            cls: "pure",
            label: `kid-${i}`,
            budget: { maxTokens: cap, maxDepth: 3 },
            run: async (kctx) => {
              kctx.budget.spend(kctx.budget.remaining()); // burn the allowance
              return kctx.budget.totalSpent();
            },
          }),
        );
        const spent: number[] = [];
        for (const k of kids) {
          try {
            spent.push(await k.result);
            outcomes.push("ok");
          } catch {
            outcomes.push("budget-dead");
          }
        }
        return spent.reduce((a, b) => a + b, 0);
      },
    });

    const total = await parent.result;
    // Three kids asked for 40 each from a 100 pool: total spend ≤ 100 always.
    expect(total).toBeLessThanOrEqual(100);
    expect(outcomes.length).toBe(3);
  });

  test("classes are independent: workspace saturation never blocks pure agents", async () => {
    const scheduler = new Scheduler({ slots: { workspace: 1, pure: 4 } });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    scheduler.spawn({ lane: "fleet", cls: "workspace", label: "hog", run: async () => gate });
    scheduler.spawn({ lane: "fleet", cls: "workspace", label: "starved", run: async () => {} });
    const pureDone = scheduler.spawn({ lane: "fleet", cls: "pure", label: "free", run: async () => "ran" });
    expect(await pureDone.result).toBe("ran");
    expect(scheduler.running("workspace")).toBe(1);
    expect(scheduler.queueDepth("workspace")).toBe(1);
    release();
  });

  test("failures reject the handle without poisoning the scheduler", async () => {
    const scheduler = new Scheduler({ slots: { pure: 2 } });
    const bad = scheduler.spawn({
      lane: "fleet",
      cls: "pure",
      label: "bad",
      run: async () => {
        throw new Error("boom");
      },
    });
    await expect(bad.result).rejects.toThrow("boom");
    const good = scheduler.spawn({ lane: "fleet", cls: "pure", label: "good", run: async () => 7 });
    expect(await good.result).toBe(7);
  });
});
