// The fleet scheduler (DESIGN.md §10.2): one scheduler owns all agent
// execution — interactive turns and thousand-agent fan-outs alike.
// Concurrency classes bound what runs at once; budgets are hierarchical and
// divisible; interactive work preempts fleet work at slot granularity;
// aborting a spawn cancels its whole lineage tree.

export type ConcurrencyClass = "model" | "workspace" | "pure";
export type Lane = "interactive" | "fleet";

export interface Budget {
  maxTokens?: number;
  maxDepth: number;
}

export class BudgetExceededError extends Error {
  constructor(what: string) {
    super(`budget exceeded: ${what}`);
  }
}

export class DepthExceededError extends Error {
  constructor(depth: number) {
    super(`spawn depth ${depth} exceeds maxDepth`);
  }
}

/**
 * Hierarchical token budget: children carve from the parent's remaining pool,
 * so the sum of a lineage's spend can never exceed the root's cap.
 */
export class BudgetTracker {
  readonly maxTokens: number | undefined;
  readonly maxDepth: number;
  readonly depth: number;
  private spent = 0;
  private reservedForChildren = 0;
  private parent: BudgetTracker | undefined;

  constructor(budget: Budget, parent?: BudgetTracker) {
    this.maxDepth = budget.maxDepth;
    this.parent = parent;
    this.depth = parent ? parent.depth + 1 : 0;
    if (parent && this.depth > parent.maxDepth) throw new DepthExceededError(this.depth);
    if (budget.maxTokens !== undefined && parent?.maxTokens !== undefined) {
      // A child can never hold more than the parent has left.
      const avail = parent.remaining();
      this.maxTokens = Math.min(budget.maxTokens, avail);
      parent.reserve(this.maxTokens);
    } else if (budget.maxTokens !== undefined) {
      this.maxTokens = budget.maxTokens;
    } else if (parent?.maxTokens !== undefined) {
      // Unspecified child budget: share the parent's pool directly.
      this.maxTokens = undefined;
      this.parent = parent;
    } else {
      this.maxTokens = undefined;
    }
  }

  remaining(): number {
    if (this.maxTokens !== undefined) {
      return Math.max(0, this.maxTokens - this.spent - this.reservedForChildren);
    }
    if (this.parent) return this.parent.remaining();
    return Number.POSITIVE_INFINITY;
  }

  spend(tokens: number): void {
    if (tokens < 0) throw new Error("budget: negative spend");
    if (this.maxTokens !== undefined) {
      if (this.spent + tokens > this.maxTokens - this.reservedForChildren) {
        throw new BudgetExceededError(`${tokens} tokens requested, ${this.remaining()} remaining`);
      }
      this.spent += tokens;
    } else if (this.parent) {
      this.parent.spend(tokens); // shared-pool child spends against the parent
    }
  }

  totalSpent(): number {
    return this.spent;
  }

  /** Called by children carving a dedicated sub-budget. */
  private reserve(tokens: number): void {
    if (this.maxTokens !== undefined && this.spent + this.reservedForChildren + tokens > this.maxTokens) {
      throw new BudgetExceededError(`reserve ${tokens} over cap`);
    }
    this.reservedForChildren += tokens;
  }
}

// ---------------------------------------------------------------------------

export interface SpawnCtx {
  signal: AbortSignal;
  budget: BudgetTracker;
  /** Spawn a child under this task's lineage/budget. */
  spawn<T>(opts: ChildSpawnOpts<T>): SpawnHandle<T>;
}

export interface ChildSpawnOpts<T> {
  label?: string;
  cls: ConcurrencyClass;
  budget?: Budget;
  run: (ctx: SpawnCtx) => Promise<T>;
}

export interface SpawnOpts<T> extends ChildSpawnOpts<T> {
  lane: Lane;
}

export type SpawnState = "queued" | "running" | "done" | "failed" | "aborted";

export interface SpawnHandle<T> {
  id: number;
  label: string;
  lane: Lane;
  cls: ConcurrencyClass;
  state: () => SpawnState;
  result: Promise<T>;
  abort: () => void; // cancels this spawn and its entire lineage
}

interface Task {
  id: number;
  label: string;
  lane: Lane;
  cls: ConcurrencyClass;
  state: SpawnState;
  controller: AbortController;
  budget: BudgetTracker;
  children: Task[];
  run: (ctx: SpawnCtx) => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  started?: () => void;
}

export interface SchedulerOpts {
  slots: Partial<Record<ConcurrencyClass, number>>;
  defaultBudget?: Budget;
}

export class Scheduler {
  private slots: Record<ConcurrencyClass, number>;
  private inFlight: Record<ConcurrencyClass, number> = { model: 0, workspace: 0, pure: 0 };
  private queues: Record<ConcurrencyClass, { interactive: Task[]; fleet: Task[] }> = {
    model: { interactive: [], fleet: [] },
    workspace: { interactive: [], fleet: [] },
    pure: { interactive: [], fleet: [] },
  };
  private nextId = 1;
  private defaultBudget: Budget;

  /** Peak concurrent tasks observed per class — the fairness/limit observability hook. */
  readonly peakInFlight: Record<ConcurrencyClass, number> = { model: 0, workspace: 0, pure: 0 };

  constructor(opts: SchedulerOpts) {
    this.slots = { model: 4, workspace: 4, pure: 64, ...opts.slots };
    this.defaultBudget = opts.defaultBudget ?? { maxDepth: 5 };
  }

  spawn<T>(opts: SpawnOpts<T>): SpawnHandle<T> {
    return this.enqueue(opts, undefined);
  }

  queueDepth(cls: ConcurrencyClass): number {
    const q = this.queues[cls];
    return q.interactive.length + q.fleet.length;
  }

  running(cls: ConcurrencyClass): number {
    return this.inFlight[cls];
  }

  private enqueue<T>(opts: SpawnOpts<T> | (ChildSpawnOpts<T> & { lane: Lane }), parent?: Task): SpawnHandle<T> {
    const budget = new BudgetTracker(opts.budget ?? (parent ? { maxDepth: parent.budget.maxDepth } : this.defaultBudget), parent?.budget);

    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const result = new Promise<T>((res, rej) => {
      resolve = res as (v: unknown) => void;
      reject = rej;
    });
    // Fleet errors are handled via handle.result by callers that care;
    // unobserved rejections must not crash the process.
    result.catch(() => {});

    const task: Task = {
      id: this.nextId++,
      label: opts.label ?? `task-${this.nextId}`,
      lane: opts.lane,
      cls: opts.cls,
      state: "queued",
      controller: new AbortController(),
      budget,
      children: [],
      run: opts.run as (ctx: SpawnCtx) => Promise<unknown>,
      resolve,
      reject,
    };
    if (parent) {
      parent.children.push(task);
      // Parent abort cascades to every descendant.
      if (parent.controller.signal.aborted) task.controller.abort();
      else parent.controller.signal.addEventListener("abort", () => task.controller.abort());
    }

    this.queues[task.cls][task.lane].push(task);
    queueMicrotask(() => this.pump(task.cls));

    return {
      id: task.id,
      label: task.label,
      lane: task.lane,
      cls: task.cls,
      state: () => task.state,
      result,
      abort: () => this.abortTask(task),
    };
  }

  private abortTask(task: Task): void {
    task.controller.abort(); // cascades via listeners
    const mark = (t: Task): void => {
      if (t.state === "queued") {
        const q = this.queues[t.cls][t.lane];
        const idx = q.indexOf(t);
        if (idx !== -1) q.splice(idx, 1);
        t.state = "aborted";
        t.reject(new Error(`aborted: ${t.label}`));
      } else if (t.state === "running") {
        t.state = "aborted"; // the run's signal handler is responsible for unwinding
      }
      for (const c of t.children) mark(c);
    };
    mark(task);
    this.pump(task.cls);
  }

  private pump(cls: ConcurrencyClass): void {
    while (this.inFlight[cls] < this.slots[cls]) {
      // Interactive lane always drains first — a human never queues behind a fleet.
      const q = this.queues[cls];
      const task = q.interactive.shift() ?? q.fleet.shift();
      if (!task) return;
      if (task.controller.signal.aborted) continue;
      this.start(task);
    }
  }

  private start(task: Task): void {
    task.state = "running";
    this.inFlight[task.cls]++;
    this.peakInFlight[task.cls] = Math.max(this.peakInFlight[task.cls], this.inFlight[task.cls]);

    const ctx: SpawnCtx = {
      signal: task.controller.signal,
      budget: task.budget,
      spawn: (childOpts) => this.enqueue({ ...childOpts, lane: task.lane }, task),
    };

    task
      .run(ctx)
      .then((v) => {
        if (task.state === "running") {
          task.state = "done";
          task.resolve(v);
        }
      })
      .catch((e) => {
        if (task.state === "running" || task.state === "aborted") {
          if (task.state !== "aborted") task.state = "failed";
          task.reject(e);
        }
      })
      .finally(() => {
        this.inFlight[task.cls]--;
        this.pump(task.cls);
      });
  }
}
