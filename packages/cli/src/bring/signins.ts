// The person's own Claude accounts in LM on this computer, for the study in "Bring your agents" (task 981): the ones from
// "Sign in with Claude" and setup tokens, by the names they have in Settings › Accounts. An account that somebody shares, and
// a teammate's sign-in on this Mac, are kept with their project and never here. No factory is needed: signing in, renewing
// and handing out a login all work on LM's own store in ~/.loxomi (claudeSignin/store.ts).
import { Accounts } from "../accounts";
import { ClaudeSigninError, isSigninAccountName } from "../claudeSignin/contract";
import { ClaudeLogins } from "../claudeSignin/login";
import { EngineError } from "./engine";

export type OwnSignin = { id: string; name: string; state: "ready" | "signed-out" };

/** Names only. Nothing is decrypted, so the Keychain isn't asked. */
export function ownSignins(accounts: Accounts): OwnSignin[] {
  return [...accounts.signins.store!.list().map((v): OwnSignin => ({ id: v.id, name: v.label, state: v.state === "resignin" ? "signed-out" : "ready" })),
    ...accounts.list().filter((a) => a.provider === "claude").map((a): OwnSignin => ({ id: a.name, name: a.name, state: "ready" }))];
}
export const signinGone = (name: string) => new EngineError(`Your Claude sign-in “${name}” has run out or was ended. Sign in again, then start here.`, "sign-in");

/** The login for one run, renewed first when it is due. It is for the program alone: never in an argument, a file or a message. */
export async function ownLogin(accounts: Accounts, id: string): Promise<string> {
  const own = ownSignins(accounts).find((o) => o.id === id);
  if (!own) throw new EngineError("The Claude sign-in you chose isn't on this Mac any more. Choose another one, or sign in.", "sign-in");
  if (!isSigninAccountName(id)) return accounts.token(id);
  try { return (await accounts.signins.store!.access(id)).accessToken; } catch (e) {
    if (e instanceof ClaudeSigninError && e.code === "resignin") throw signinGone(own.name);
    if (e instanceof ClaudeSigninError && e.code === "locked") throw new EngineError(`LM can't open your Claude sign-in “${own.name}”. Unlock your Mac's Keychain, then start again.`);
    throw new EngineError(`LM couldn't renew your Claude sign-in “${own.name}”. Check your connection, then start again.`);
  }
}

/** `lm bring sign-in`: one "Sign in with Claude" on this computer. LM.app's server gives one request a line and gets one
 *  answer a line. The code goes through this pipe only. The sign-in waits as long as the pipe is open, and nothing is kept
 *  of one that didn't finish. */
export async function signinCommand(accounts = new Accounts()): Promise<void> {
  const logins = new ClaudeLogins(accounts.signins.store!), text = (v: unknown) => typeof v === "string" ? v : "";
  let id = "";
  for await (const line of console) {
    let answer: object;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      const view = r.action === "start" ? await logins.start({ label: text(r.label), local: true, ...(r.replace === undefined ? {} : { replace: text(r.replace) }) })
        : r.action === "code" ? await logins.code(id, text(r.code), true) : r.action === "cancel" ? logins.cancel(id, true) : logins.progress(id, true);
      id = view.id;
      answer = { ok: view };
    } catch (e) { answer = e instanceof ClaudeSigninError ? { error: e.message, code: e.code } : { error: "LM couldn't do that. Try again.", code: "internal" }; }
    console.log(JSON.stringify(answer));
  }
  logins.cancelAll();
  // The browser still gets its last page.
  await Bun.sleep(1_000);
}
