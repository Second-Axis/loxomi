import { Badge } from "@/components/ui/badge";
import { sessionStatus } from "../lib/activity";
import type { Session } from "../lib/protocol";

// A row's status in the Sessions list (#2749, #2782). Every word of a running chat (Working, Needs
// approval, Needs your answer) is a badge, as the Agents rows badge their non-idle words; Offline and the
// event count stay small text, as before. shadcn's Badge: navigation.tsx
// is still Mantine (an M5 exception), but this part is new, so it is built on components/ui.
export default function SessionStatus({ session, offline }:{ session:Session; offline:boolean }) {
  const state = sessionStatus(session, offline);
  return !offline && session.running ? <Badge variant="secondary">{state}</Badge> : <small>{state}</small>;
}
