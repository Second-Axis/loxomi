import { useCallback, useState } from "react";
import { accountScope } from "./remember";

// Pinned agents and sessions, at the top of the sidebar: id → when it was pinned, or 0 once unpinned. Kept
// in localStorage, so pins outlive the tab. Ids only, never content, under the account's own hashed key. An
// id the directory no longer lists shows nothing.
export type Pins = Readonly<Record<string, number>>;

function read(key: string): Pins {
  if (!key) return {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return saved && typeof saved === "object" ? Object.fromEntries(Object.entries(saved).filter(([, at]) => Number.isFinite(at))) : {};
  } catch { return {}; }
}

export function usePins(): [Pins, (id: string, pinned: boolean) => void] {
  const key = accountScope() && accountScope() + "pins";
  const [pins, setPins] = useState(() => read(key));
  const pin = useCallback((id: string, pinned: boolean) => {
    const at = pinned ? Date.now() : 0;
    // Another tab's pins are read again first, so this one never drops them.
    setPins(old => ({ ...old, ...read(key), [id]: at }));
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify({ ...read(key), [id]: at })); } catch { /* not kept */ }
  }, [key]);
  return [pins, pin];
}
