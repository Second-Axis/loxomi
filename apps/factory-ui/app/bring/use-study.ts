"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../../lib/client";
import type { Study } from "../../lib/bring";

export const LOOK_MS = 2000;

// The study's state is a file on this computer. This reads it, follows it while the setup agent works, and changes it one
// step at a time.
export function useStudy(project:string) {
  const [study, setStudy] = useState<Study>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const alive = useRef(true), turn = useRef(0), queue = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const call = useCallback(<T,>(op:string, fields:Record<string, unknown> = {}) => rpc<T>({ op:"study-" + op, project, ...fields }), [project]);

  // An answer from before the last change never replaces what came after it.
  const look = useCallback(async () => {
    const at = turn.current;
    try {
      const s = await call<Study>("look");
      if (alive.current && at === turn.current) { setStudy(s); setError(""); }
    } catch (e) { if (alive.current && at === turn.current) setError((e as Error).message); }
  }, [call]);
  /** One change after the other. now: what the screen shows until the answer is there. */
  const act = useCallback((op:string, fields:Record<string, unknown> = {}, now?:(s:Study) => Study):Promise<Study | undefined> => {
    const at = ++turn.current;
    setBusy(op);
    setError("");
    if (now) setStudy(s => s && now(s));
    const work = queue.current.then(async () => {
      try {
        const s = await call<Study>(op, fields);
        if (alive.current && at === turn.current) setStudy(s);
        return s;
      } catch (e) {
        if (alive.current) setError((e as Error).message);
        // What the screen showed ahead of the answer isn't so.
        if (now) await call<Study>("look").then(s => { if (alive.current && at === turn.current) setStudy(s); }, () => {});
      } finally { if (alive.current && at === turn.current) setBusy(""); }
    });
    queue.current = work;
    return work;
  }, [call]);

  const follow = !study || !!study.running;
  useEffect(() => {
    if (!follow) return;
    let timer:ReturnType<typeof setTimeout>, over = false;
    const next = async () => {
      if (!document.hidden) await look();
      if (!over) timer = setTimeout(next, LOOK_MS);
    };
    void next();
    return () => { over = true; clearTimeout(timer); };
  }, [follow, look]);
  return { study, error, busy, act, call, look, clear:() => setError("") };
}
