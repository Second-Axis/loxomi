// ssh's questions, as SSH_ASKPASS receives them (task 120). ssh runs LM's askpass helper
// (askpass.ts) with the question as its only argument; the helper hands it to the machine's link,
// which turns it into a contract MachinePrompt for the owner and returns the answer. Nothing here
// ever sees or keeps a secret: answers pass through the link's memory only.
import type { MachinePrompt } from "./contract";

export type ParsedPrompt = Omit<MachinePrompt, "id" | "at" | "retry">;

const FINGERPRINT = /\b(SHA256:[A-Za-z0-9+/]{43}=?)/;

/** What kind of question ssh asked, and about which host or key. `fallbackHost` names the machine. */
export function parsePrompt(text: string, fallbackHost: string): ParsedPrompt {
  const clean = text.replace(/\r/g, "").trim();
  if (/continue connecting \(yes\/no/i.test(clean) || /authenticity of host/i.test(clean)) {
    const host = /authenticity of host '([^' ]+)/i.exec(clean)?.[1] ?? fallbackHost;
    const fp = FINGERPRINT.exec(clean)?.[1];
    const type = /\b([A-Z0-9-]+) key fingerprint is/i.exec(clean)?.[1]?.toUpperCase();
    return { kind: "host-key", host, text: clean, ...(type ? { keyType: type } : {}), ...(fp ? { fingerprint: fp } : {}) };
  }
  const passphrase = /^Enter passphrase for (?:key )?'?(.+?)'?\s*:\s*$/i.exec(clean);
  if (passphrase) return { kind: "passphrase", host: fallbackHost, text: clean, keyFile: passphrase[1]! };
  const password = /^(?:\(([^)]+)\)\s*)?(?:(\S+?)'s )?password:\s*$/i.exec(clean);
  if (password) return { kind: "password", host: password[1] ?? password[2] ?? fallbackHost, text: clean };
  return { kind: "code", host: fallbackHost, text: clean.slice(0, 500) };
}

/** The key a cached answer is filed under: the same question on a reconnect gets the same answer. */
export function promptKey(p: ParsedPrompt): string {
  return p.kind + "\u0000" + (p.kind === "passphrase" ? p.keyFile ?? "" : p.kind === "code" ? p.text : p.host);
}

/** The answer ssh expects for a trusted host key: the exact fingerprint, so a different key is refused. */
export function hostKeyAnswer(p: ParsedPrompt): string | undefined {
  return p.kind === "host-key" && p.fingerprint ? p.fingerprint : undefined;
}
