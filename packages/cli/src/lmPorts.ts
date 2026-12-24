// The ports of this computer where LM answers people (task 504). LM's sandbox closes them to agents' shells.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OwnerKeys } from "../../../apps/factory-ui/lib/owner-keys";
import { localRelaySettings } from "../../remote/src/connectorConfig";
import { Accounts } from "./accounts";
import { hostPort } from "./agentService";

/** `lm web`, and LM.app's own server, which takes the first free port from 3430 on (apps/desktop/src/webServer.ts). */
const PAGES = [3410, ...Array.from({ length: 20 }, (_, i) => 3430 + i)];

/** Closed whether or not anything listens there now, so a page or host that starts after the shell is closed to it too. */
export function lmPorts(root = new Accounts().root): number[] {
  const ports = new Set(PAGES);
  // A page on another port has the owner's keys for it.
  for (const port of new OwnerKeys(join(root, "web-keys")).ports()) ports.add(port);
  let hosts: string[] = [];
  try { hosts = readdirSync(join(root, "servers")); } catch { /* no host yet */ }
  for (const name of hosts) {
    const id = /^([0-9a-f]{64})\.json$/.exec(name)?.[1];
    if (!id) continue;
    // The port a project's host takes each time, and the one it has now when it was started with --port.
    ports.add(hostPort(id));
    try {
      const at = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec((JSON.parse(readFileSync(join(root, "servers", name), "utf8")) as { base?: string }).base ?? "")?.[1]);
      if (at) ports.add(at);
    } catch { /* being written */ }
  }
  try { const relay = localRelaySettings(join(root, "remote")); if (relay) ports.add(relay.port); } catch { /* not set up */ }
  return [...ports];
}
