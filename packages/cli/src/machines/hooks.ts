// Hooks every machine link runs after each (re)connect and then every everyMs.
// Owners of a hook add one entry here (task 38: Claude access delivery). @provisional
import { Accounts } from "../accounts";
import { claudeAccessHook } from "../claudeSignin/remote";
import type { LinkHook } from "./contract";

export function linkHooks(): LinkHook[] {
  return [
    // Task 38: each LM-held Claude sign-in's current access token, never its refresh token, to
    // ~/.loxomi/claude-access on the machine. The store is read fresh on every run.
    claudeAccessHook({ signins: () => new Accounts().signins.store! }),
  ];
}
