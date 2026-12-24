// Redaction shared by relay, connector and logs. A key that looks like a
// credential is hidden whatever its value; any live secret string the caller
// knows about is replaced wherever it appears.

const SECRET_KEY = /^(?:token|id_token|password|api[_-]?key|authorization|secret|access[_-]?token|refresh[_-]?token|ownerToken|connectorSecret)$/i;

/** Task 884: a person's new key for a program outside LM is in the lines they paste, and they see it once. Only the answer to
 *  this operation keeps it, and only a key of that form. */
export const NEW_KEY_OP = "connection-add";
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/g, NEW_KEY = /^Bearer lmk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/;

export function redactText(text: string, secrets: readonly string[], op?: unknown): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("[redacted]");
  // Bearer values and JWT-shaped strings never leave in clear text.
  out = out.replace(BEARER, found => op === NEW_KEY_OP && NEW_KEY.test(found) ? found : "Bearer [redacted]");
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[jwt]");
  return out;
}

export function redactJson(value: unknown, secrets: readonly string[]): string {
  const line = JSON.stringify(value, (key, v) => (SECRET_KEY.test(key) ? "[hidden]" : v));
  return redactText(line ?? "null", secrets);
}

export type Log = (event: string, detail?: Record<string, unknown>) => void;

/** A logger that can't print a credential: everything goes through redactJson. */
export function makeLog(secrets: () => readonly string[], sink: (line: string) => void = l => console.log(l)): Log {
  return (event, detail = {}) => sink(redactJson({ ts: new Date().toISOString(), event, ...detail }, secrets()));
}
