// A minimal hook runtime for tests without a DOM. It runs one function component per mount:
// hooks keep their slots across renders, effects commit after each render, state and store
// changes re-render on a microtask, and unmount runs every cleanup. It covers only the hooks
// composer.tsx and lib/client.ts use. Call installReact() before importing the code under test.
import { mock } from "bun:test";
import * as React from "react";

type Slot = {
  value?: unknown; deps?: readonly unknown[]; run?: boolean;
  effect?: () => void | (() => void); cleanup?: void | (() => void);
  subscribe?: unknown; unsub?: () => void; set?: (next: unknown) => void;
};
type Inst = { slots: Slot[]; i: number; props: unknown; component: (p: never) => unknown; out: unknown; dead: boolean; queued: boolean; onRender?: (out: unknown) => void };

let current: Inst | null = null;
let ids = 0;
const same = (a?: readonly unknown[], b?: readonly unknown[]) =>
  !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
const slot = () => { const c = current!; return (c.slots[c.i++] ??= {}); };
function schedule(inst: Inst) {
  if (inst.dead || inst.queued) return;
  inst.queued = true;
  queueMicrotask(() => { inst.queued = false; if (!inst.dead) render(inst); });
}
function render(inst: Inst) {
  current = inst; inst.i = 0;
  try { inst.out = inst.component(inst.props as never); } finally { current = null; }
  for (const s of inst.slots) if (s.run) {
    s.run = false;
    if (typeof s.cleanup === "function") s.cleanup();
    s.cleanup = s.effect!();
  }
  inst.onRender?.(inst.out);
}

const hooks = {
  useState(init: unknown) {
    const s = slot(), inst = current!;
    if (!("value" in s)) s.value = typeof init === "function" ? (init as () => unknown)() : init;
    s.set ??= next => {
      const value = typeof next === "function" ? (next as (p: unknown) => unknown)(s.value) : next;
      if (!Object.is(value, s.value)) { s.value = value; schedule(inst); }
    };
    return [s.value, s.set];
  },
  useRef(init: unknown) { const s = slot(); if (!("value" in s)) s.value = { current: init }; return s.value; },
  useMemo(fn: () => unknown, deps: readonly unknown[]) {
    const s = slot(); if (!same(s.deps, deps)) { s.value = fn(); s.deps = deps; } return s.value;
  },
  useCallback(fn: unknown, deps: readonly unknown[]) {
    const s = slot(); if (!same(s.deps, deps)) { s.value = fn; s.deps = deps; } return s.value;
  },
  // No provider is ever mounted here, so a context has its default value.
  useContext(context: { _currentValue: unknown }) { return context._currentValue; },
  useId() { const s = slot(); if (!("value" in s)) s.value = ":t" + ++ids + ":"; return s.value; },
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
    const s = slot(); if (!deps || !same(s.deps, deps)) { s.effect = effect; s.deps = deps; s.run = true; }
  },
  useSyncExternalStore(subscribe: (fn: () => void) => () => void, get: () => unknown) {
    const s = slot(), inst = current!;
    if (s.subscribe !== subscribe) { s.unsub?.(); s.subscribe = subscribe; s.unsub = subscribe(() => schedule(inst)); }
    return get();
  },
};

export function installReact() {
  mock.module("react", () => ({ ...React, ...hooks, default: { ...React, ...hooks } }));
}

export function mount<P>(component: (props: P) => unknown, props: P, onRender?: (out: unknown) => void) {
  const inst: Inst = { slots: [], i: 0, props, component: component as (p: never) => unknown, out: undefined, dead: false, queued: false, onRender };
  render(inst);
  return {
    get out() { return inst.out; },
    update(next: P) { inst.props = next; render(inst); },
    unmount() {
      inst.dead = true;
      for (const s of inst.slots) { s.unsub?.(); if (typeof s.cleanup === "function") s.cleanup(); }
    },
  };
}

// Elements in a rendered tree (children components are not invoked), for reading props and
// calling handlers such as onChange or onKeyDown.
type El = { type: unknown; props: Record<string, unknown> };
export function find(node: unknown, match: (el: El) => boolean): El[] {
  const out: El[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    const el = n as El;
    if (el.props) { if (match(el)) out.push(el); walk(el.props.children); }
  };
  walk(node);
  return out;
}
export const settle = async (ms = 0) => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, ms)); };
