// What the owner sends a new person: one text that LM.app understands (task 993). It holds the address of the team's page,
// the workspace, the one-time code and whom the code is for, so nobody types an address and a wrong Google account is
// noticed before the code is used up. The one-time code inside is the only secret, and it works once.
// The hosted page takes the same text: codeIn() finds the one-time code in it. No Node modules here: pages use this too.

export type Invite = { page: string; workspace: string; code: string; email: string };

const PREFIX = "lm1_";
const CODE = /^[\x21-\x7e]{8,512}$/, WORKSPACE = /^[A-Za-z0-9_-]{1,160}$/, EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

/** https only. A relay on this Mac (local mode, tests) is the one exception. */
export function pageOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300) return;
  try {
    const url = new URL(value);
    if (url.origin !== value.replace(/\/$/, "") || url.username || url.password) return;
    return url.protocol === "https:" || (url.protocol === "http:" && /^127(?:\.\d{1,3}){3}$/.test(url.hostname)) ? url.origin : undefined;
  } catch { return; }
}

function valid(i: Record<keyof Invite, unknown>): Invite | undefined {
  const page = pageOrigin(i.page);
  return page && typeof i.workspace === "string" && WORKSPACE.test(i.workspace) && typeof i.code === "string" && CODE.test(i.code)
    && typeof i.email === "string" && EMAIL.test(i.email) ? { page, workspace: i.workspace, code: i.code, email: i.email.toLowerCase() } : undefined;
}

/** undefined: this code can't be used in LM.app, such as one for a username without an email. */
export function encodeInvite(invite: Invite): string | undefined {
  const i = valid(invite);
  if (!i) return;
  const bytes = new TextEncoder().encode(JSON.stringify([i.page, i.workspace, i.code, i.email]));
  return PREFIX + btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const FOUR = /^\["(?:[^"\\]|\\.)*"(?:,"(?:[^"\\]|\\.)*"){3}\]/;
/** Reads the code out of whatever was pasted: broken over lines by a mail, or with the message around it. Text right after
 *  the code decodes to bytes behind its closing bracket, which are cut off. */
export function decodeInvite(text: string): Invite | undefined {
  if (text.length > 20_000) return;
  for (const found of text.replace(/[\s\u200b\u00ad]+/g, "").matchAll(/lm1_([A-Za-z0-9_-]+)/g)) {
    try {
      const body = found[1]!.replaceAll("-", "+").replaceAll("_", "/"), raw = atob(body.length % 4 === 1 ? body.slice(0, -1) : body);
      const json = FOUR.exec(new TextDecoder().decode(Uint8Array.from(raw, c => c.charCodeAt(0))))?.[0];
      if (!json) continue;
      const [page, workspace, code, email] = JSON.parse(json) as string[];
      const invite = valid({ page, workspace, code, email });
      if (invite) return invite;
    } catch { /* cut off, or not a code */ }
  }
}

/** The one-time code for the hosted page's form, which takes either text. */
export const codeIn = (text: string) => decodeInvite(text)?.code ?? text.trim();

/** Where a new person gets LM.app. */
export const DOWNLOAD = "https://github.com/Second-Axis/loxomi/releases/latest";
/** What the owner sends, as one message. LM.app takes all of it, or only the code. */
export const inviteMessage = (project: string, email: string, invite: string) => `Join ${project} in LM:

1. Get LM for Mac: ${DOWNLOAD}
2. Open LM and choose "Join a Team".
3. Paste this message there and sign in with Google as ${email}.

Your code (it works once, so keep it to yourself):
${invite}`;

/** Why a code can't be used in LM.app: Remote access is off, it has no Google sign-in for LM.app, or the person has no email here. */
export type InviteProblem = "remote_off" | "not_set_up" | "no_email";
/** elsewhere: Remote access is on, but only for other projects. page: the team's page, which takes the code as it is. */
export type NoInvite = { inviteProblem: InviteProblem; elsewhere?: true; page?: string };
/** The host's own code, without the team's address. LM gives it alone while there is an InviteProblem. */
export const bareCode = (text: string) => !text.includes("lm1_") && /(?:^|[^A-Za-z0-9_-])sau_[A-Za-z0-9_-]/.test(text);
