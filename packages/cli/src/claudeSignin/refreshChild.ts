// One refresh of one Claude sign-in, in a process of its own (store.ts, refreshApart):
//   bun refreshChild.ts <store directory> <sign-in id>     stdin: the record's key, 32 bytes
// The provider accepts a refresh token once. Whoever sent it has to live until the answer is stored, or the person has
// to sign in again. A host can be stopped, killed or crash at any moment, so it leaves this to a process outside its
// process group. This one takes the sign-in's lock, sends the token, stores the answer and ends.
// It never uses the Keychain: a locked one, or a prompt, would end every refresh on this Mac.
import { writeSync } from "node:fs";
import { ClaudeSigninError } from "./contract";
import { ClaudeSignins, KEY_REFUSED } from "./store";

// The Mac is shutting down, for example: finish first. The lock wait and the request both have time limits.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
const key = Buffer.from(await Bun.stdin.bytes()).toString("base64");
const refused = async (): Promise<never> => { throw new Error("only the host changes keys"); };
const signins = new ClaudeSignins(process.argv[2]!, {
  apart: false,
  keys: { get: async () => key, set: refused, delete: refused },
  // Tells the host that the token is used up from here on. If the host is gone already, this throws and nothing is sent.
  onSend: () => { writeSync(1, "1"); },
});
// Any other outcome is in the record, where the host reads it.
process.exit(await signins.refresh(process.argv[3]!).then(() => 0, (e) => e instanceof ClaudeSigninError ? e.code === "locked" ? KEY_REFUSED : 0 : 1));
