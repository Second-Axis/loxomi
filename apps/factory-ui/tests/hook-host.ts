// A minimal hook host for nonvisual tests (no DOM). It runs real components' hooks through React's
// dispatcher, keeps each named component's state between renders, and expands only those components.
// Everything else stays an element and renders as usual with renderToStaticMarkup. Effects run after
// each render; a state change re-renders the tree from the root on the next tick.
// Not modelled: batching, concurrent rendering, layout. Refs to DOM nodes stay null unless a fakeDom() is passed.
import * as React from "react";

type Slot = { value?: unknown; set?: (v: unknown) => void; current?: unknown; deps?: unknown[]; cleanup?: () => void };
type Ref = { current: unknown };
const isRef = (r: unknown): r is Ref => !!r && typeof r === "object" && "current" in r;

/** A stand-in document for focus checks. Passed to mount(), every element with an object ref gets a node while it
 *  is rendered, attached before effects run (React commits before passive effects). A node whose element leaves is
 *  detached and its ref set to null; focus on a detached node falls to body, as in a browser. */
export type FakeNode = { name: string; ownerDocument: FakeDocument; isConnected: boolean; focus(): void };
export type FakeDocument = { body: FakeNode; readonly activeElement: FakeNode };
export function fakeDom() {
  let focused: FakeNode | null = null;
  const document = { get activeElement() { return focused?.isConnected ? focused : document.body; } } as FakeDocument;
  const node = (name: string): FakeNode => {
    const n: FakeNode = { name, ownerDocument: document, isConnected: true, focus() { if (n.isConnected) focused = n; } };
    return n;
  };
  document.body = node("body");
  return { document, node, blur: () => { focused = null; } };
}
export type FakeDom = ReturnType<typeof fakeDom>;
type Component = (props: Record<string, unknown>) => unknown;
export type El = { type: unknown; key: string | null; props: Record<string, unknown> };

const internals = (React as unknown as Record<string, { H: unknown }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((v, k) => Object.is(v, b[k]));

export const isEl = (n: unknown): n is El => !!n && typeof n === "object" && "type" in n && "props" in n;
export const all = (n: unknown, hit: (e: El) => boolean, acc: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach(c => all(c, hit, acc));
  else if (isEl(n)) { if (hit(n)) acc.push(n); all(n.props.children, hit, acc); }
  return acc;
};
export const text = (n: unknown): string => typeof n === "string" || typeof n === "number" ? String(n)
  : Array.isArray(n) ? n.map(text).join("") : isEl(n) ? text(n.props.children) : "";
const nameOf = (t: unknown) => typeof t === "function" ? (t as { name: string }).name : "";

class Instance {
  slots: Slot[] = [];
  out: unknown;
  alive = true;
  private i = 0;
  private queue: (() => void)[] = [];
  private readonly dispatcher;
  private readonly nodes = new Map<Ref, FakeNode>();
  constructor(readonly type: Component, id: string, dirty: () => void, private readonly dom?: FakeDom) {
    const self = this;
    this.dispatcher = {
      useState(init: unknown) {
        const k = self.i++;
        if (!self.slots[k]) {
          const s: Slot = { value: typeof init === "function" ? (init as () => unknown)() : init };
          s.set = v => {
            const next = typeof v === "function" ? (v as (p: unknown) => unknown)(s.value) : v;
            if (self.alive && !Object.is(next, s.value)) { s.value = next; dirty(); }
          };
          self.slots[k] = s;
        }
        return [self.slots[k].value, self.slots[k].set];
      },
      useRef(init: unknown) { const k = self.i++; return self.slots[k] ??= { current: init }; },
      useMemo(fn: () => unknown, deps?: unknown[]) {
        const k = self.i++;
        if (!self.slots[k] || !same(self.slots[k].deps, deps)) self.slots[k] = { value: fn(), deps };
        return self.slots[k].value;
      },
      useCallback(fn: unknown, deps?: unknown[]) { return self.dispatcher.useMemo(() => fn, deps); },
      useEffect(create: () => void | (() => void), deps?: unknown[]) {
        const k = self.i++, prev = self.slots[k];
        if (prev && same(prev.deps, deps)) return;
        const s: Slot = { deps, cleanup: prev?.cleanup };
        self.slots[k] = s;
        self.queue.push(() => { s.cleanup?.(); const c = create(); s.cleanup = typeof c === "function" ? c : undefined; });
      },
      useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) { self.dispatcher.useEffect(create, deps); },
      useContext(ctx: { _currentValue: unknown }) { return ctx._currentValue; },
      useId() { const k = self.i++; return (self.slots[k] ??= { value: "h" + id.replace(/[^a-zA-Z0-9]/g, "") + "-" + k }).value; },
    };
  }
  render(props: Record<string, unknown>) {
    const prev = internals.H;
    internals.H = this.dispatcher;
    this.i = 0;
    try { this.out = this.type(props); } finally { internals.H = prev; }
    if (this.dom) this.commit(this.dom);
    const effects = this.queue;
    this.queue = [];
    effects.forEach(f => f());
  }
  // Refs on this render's elements get nodes; refs whose element is gone lose theirs.
  private commit(dom: FakeDom) {
    const live = new Set<Ref>();
    for (const e of all(this.out, e => isRef(e.props.ref))) {
      const ref = e.props.ref as Ref;
      live.add(ref);
      if (!this.nodes.has(ref)) {
        const n = dom.node(String(e.props["aria-label"] ?? (typeof e.type === "string" ? e.type : nameOf(e.type))));
        ref.current = n; this.nodes.set(ref, n);
      }
    }
    for (const [ref, n] of this.nodes) if (!live.has(ref)) this.detach(ref, n);
  }
  private detach(ref: Ref, n: FakeNode) { n.isConnected = false; if (ref.current === n) ref.current = null; this.nodes.delete(ref); }
  unmount() { this.alive = false; this.slots.forEach(s => s?.cleanup?.()); this.nodes.forEach((n, ref) => this.detach(ref, n)); }
}

/** Mounts `root`, expanding the components named in `names` with persistent hook state. */
export function mount(root: React.ReactElement, names: string[], dom?: FakeDom) {
  const instances = new Map<string, Instance>();
  let dirty = false, tree: unknown;
  const markDirty = () => { dirty = true; };
  const expand = (n: unknown, path: string, seen: Set<string>): unknown => {
    if (Array.isArray(n)) return n.map((c, i) => expand(c, path + "." + (isEl(c) && c.key != null ? "k" + c.key : i), seen));
    if (!isEl(n)) return n;
    const name = nameOf(n.type);
    if (names.includes(name)) {
      const id = path + "/" + name + (n.key != null ? "#" + n.key : "");
      seen.add(id);
      let inst = instances.get(id);
      if (!inst || inst.type !== n.type) { inst?.unmount(); inst = new Instance(n.type as Component, id, markDirty, dom); instances.set(id, inst); }
      inst.render(n.props);
      const out = expand(inst.out, id, seen);
      // The output takes the component's place in its list, so it keeps the component's key.
      return n.key != null && isEl(out) ? React.cloneElement(out as React.ReactElement, { key: n.key }) : out;
    }
    if (n.props.children === undefined) return n;
    const children = expand(n.props.children, path, seen);
    return React.cloneElement(n as React.ReactElement, undefined, ...(Array.isArray(children) ? children : [children]));
  };
  const pass = () => {
    const seen = new Set<string>();
    tree = expand(root, "", seen);
    for (const [id, inst] of instances) if (!seen.has(id)) { inst.unmount(); instances.delete(id); }
  };
  pass();
  const tick = async () => { await new Promise(r => setTimeout(r, 1)); if (dirty) { dirty = false; pass(); } };
  return {
    get tree() { return tree; },
    tick,
    settle: async (rounds = 25) => { for (let n = 0; n < rounds; n++) await tick(); },
    unmount: () => { for (const inst of instances.values()) inst.unmount(); instances.clear(); },
  };
}
export type Mounted = ReturnType<typeof mount>;

/** The innermost list item that shows `label`: one account row. */
export function row(tree: unknown, label: string) {
  const items = all(tree, e => e.type === "li" && text(e.props.children).includes(label));
  return items.sort((a, b) => text(a.props.children).length - text(b.props.children).length)[0];
}
/** A control in `scope` by its visible text or the start of its accessible name; returns its handler. */
export function control(scope: unknown, name: string) {
  const [hit] = all(scope, e => (typeof e.props.onClick === "function" || typeof e.props.onConfirm === "function")
    && (text(e.props.children).includes(name) || String(e.props["aria-label"] ?? "").startsWith(name)));
  if (!hit) return undefined;
  return () => ((hit.props.onConfirm ?? hit.props.onClick) as () => void)();
}
/** The fake node (see fakeDom) of the element in `scope` whose accessible name starts with `name`. */
export function nodeOf(scope: unknown, name: string) {
  const [hit] = all(scope, e => isRef(e.props.ref) && String(e.props["aria-label"] ?? "").startsWith(name));
  return hit ? (hit.props.ref as Ref).current as FakeNode | null : undefined;
}
