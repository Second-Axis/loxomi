// Member adapter for the hosted bundle. The existing member path (relay → connector → host routes)
// answers host JSON. apps/factory-ui/lib/team/member.ts turns it into exactly what lib/bridge.ts gives
// the UI on its member path, so MemberHome's Settings and Queue get the shapes they expect. LM.app
// uses the same adapter for a team it joined. Owner requests never come here: ./transport.ts relays
// them unchanged.

import { memberAdapter } from "@factory-ui/lib/team/member";
import { call, config, HostError } from "./auth";

// The hosted-only helpers stay importable from here (main.tsx, tests), and rpc stays the member
// adapter's name for callers that pass it as a queue transport.
export { call, config, HostError, onAuth, setToken } from "./auth";

export const member = memberAdapter((params, signal) => call("/v1/factory", params, signal), (status, message, code) => new HostError(status, message, code),
  // LM.app signs in with a Google client of its own. Without one, a code can only be used on this page.
  workspace => config()?.nativeClientId ? { page: location.origin, workspace } : undefined);
export const rpc = member;
