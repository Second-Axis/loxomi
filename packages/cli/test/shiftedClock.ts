/** One clock for the whole process that a run can move on: what LM reads as the time, and what it writes down. Programs that
 *  LM starts keep the real one. Import it before anything that keeps a time. */
let ahead = 0;
const Real = Date;
globalThis.Date = class extends Real {
  constructor(...a: unknown[]) { super(...(a.length ? a : [Real.now() + ahead]) as [number]); }
  static override now() { return Real.now() + ahead; }
} as DateConstructor;
export const clock = { get now() { return Date.now(); }, set now(to: number) { ahead += to - Date.now(); } };
