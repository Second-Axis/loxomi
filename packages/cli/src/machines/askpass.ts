// LM's SSH_ASKPASS helper (task 120). ssh runs it with one question as its argument and reads the
// answer from its stdout; a non-zero exit refuses. It keeps nothing: no file, no log, no argv.
//
//   LM_ASKPASS_SOCK=<link socket>   ask the machine's link (link.ts POST /askpass), which asks the
//                                   owner through a "prompt" event and returns the answer.
//   LM_ASKPASS_HOSTKEY=<host>       fetch mode (hostKeys.ts): accept only the host-key question about
//                                   exactly <host>, answering with the fingerprint ssh showed. Used
//                                   only with a throwaway known_hosts file; LM then decides.
// Kept free of other LM imports so it starts fast.
import { parsePrompt, hostKeyAnswer } from "./prompts";

const question = process.argv[2] ?? "";
const kind = process.env.SSH_ASKPASS_PROMPT ?? "";

async function main(): Promise<number> {
  // "none": a notice such as "Confirm user presence for key …", nothing to answer.
  if (kind === "none") return 0;
  // "confirm": an agent key-use confirmation. LM never confirms those on the owner's behalf.
  if (kind === "confirm") return 1;
  const fetchHost = process.env.LM_ASKPASS_HOSTKEY;
  if (fetchHost) {
    const p = parsePrompt(question, "");
    const answer = p.host === fetchHost ? hostKeyAnswer(p) : undefined;
    if (!answer) return 1;
    process.stdout.write(answer + "\n");
    return 0;
  }
  const sock = process.env.LM_ASKPASS_SOCK;
  if (!sock) return 1;
  try {
    const res = await fetch("http://link/askpass", {
      unix: sock, method: "POST", body: JSON.stringify({ prompt: question }),
      headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(11 * 60_000),
    } as RequestInit);
    if (!res.ok) return 1;
    const body = await res.json() as { answer?: unknown };
    if (typeof body.answer !== "string") return 1;
    process.stdout.write(body.answer + "\n");
    return 0;
  } catch { return 1; }
}

process.exit(await main());
