// The first thing that runs in each LM program of a person's copy (person.ts): the hosts that LM.app starts and the scripted
// project. LM's keys go into files instead of the owner's Keychain, and there is no internet, as the person was told.
// Each program writes its number down, so that the end of the run finds it.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Put in by person.ts, which bundles this file for each run. */
declare const PERSON_FOLDER: string;
appendFileSync(join(PERSON_FOLDER, "pids.log"), process.pid + " " + Date.now() + "\n");

const keys = join(PERSON_FOLDER, "keys"), file = (o: { service: string; name: string }) => join(keys, encodeURIComponent(o.service + " " + o.name));
mkdirSync(keys, { recursive: true, mode: 0o700 });
(Bun as { secrets: unknown }).secrets = {
  async get(o: { service: string; name: string }) { try { return readFileSync(file(o), "utf8"); } catch { return null; } },
  async set(o: { service: string; name: string; value: string }) { writeFileSync(file(o), o.value, { mode: 0o600 }); },
  async delete(o: { service: string; name: string }) { rmSync(file(o), { force: true }); return true; },
};

const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  // A socket file is on this Mac, whatever name the address has.
  if (!(init as { unix?: string } | undefined)?.unix && !["127.0.0.1", "localhost", "[::1]"].includes(hostname)) // Bun's own words when nothing answers.
    throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
  return real(input, init);
}, { preconnect: real.preconnect }) as typeof fetch;
