// Delivery of short-lived Claude access tokens to SSH machines (contract.ts,
// "delivery to SSH machines"), as a hook of task 23's machine link. Each run
// asks the broker for every sign-in's fresh access token (refreshing on this Mac
// when due, under the one lock) and rewrites $HOME/.loxomi/claude-access on the
// machine in one exec: one 0600 file per account, the 0700 directory, and files
// of accounts this Mac no longer has removed. A refresh token never goes out:
// RemoteAccessFile has no field for one, and deliveryFiles() builds files only
// from ClaudeAccess (account, access token, expiry).
import { CLAUDE_ACCESS_HOOK, CLAUDE_ACCESS_HOOK_EVERY_MS, ClaudeSigninError, REMOTE_ACCESS_DIR, SIGNIN_ACCOUNT, type RemoteAccessFile } from "./contract";
import type { ClaudeSignins } from "./store";
import type { LinkHook, RemoteExec } from "../machines/contract";

/** The remote side, POSIX sh only. stdin: one line per account, "<name> <json>". $@: nothing. */
export const DELIVER_SCRIPT = `umask 077
d="$HOME/${REMOTE_ACCESS_DIR}"
mkdir -p "$d" && chmod 700 "$d" || exit 3
keep=" "
while IFS= read -r line; do
  name=\${line%% *}
  json=\${line#* }
  case "$name" in signin-[0-9a-f]*) ;; *) exit 4 ;; esac
  printf '%s\\n' "$json" > "$d/.$name.$$" && mv -f "$d/.$name.$$" "$d/$name.json" || exit 5
  keep="$keep$name "
done
for f in "$d"/signin-*.json; do
  [ -e "$f" ] || continue
  n=\${f##*/}
  n=\${n%.json}
  case "$keep" in *" $n "*) ;; *) rm -f -- "$f" ;; esac
done
exit 0`;

/** The files for one delivery: a fresh token per usable sign-in, "resignin" for dead ones. Sign-ins whose
 *  refresh failed transiently and have no fresh token are left out of `files` but kept on the machine. */
export async function deliveryFiles(signins: ClaudeSignins, now = Date.now()): Promise<{ files: RemoteAccessFile[]; keep: string[] }> {
  const files: RemoteAccessFile[] = [];
  const keep: string[] = [];
  for (const v of signins.list()) {
    if (!SIGNIN_ACCOUNT.test(v.id)) continue;
    keep.push(v.id);
    if (v.state === "resignin") {
      files.push({ version: 1, account: v.id, label: v.label, state: "resignin", deliveredAt: now });
      continue;
    }
    try {
      const a = await signins.access(v.id);
      files.push({ version: 1, account: v.id, label: v.label, state: "ok", accessToken: a.accessToken, expiresAt: a.expiresAt, deliveredAt: now });
    } catch (e) {
      if (!(e instanceof ClaudeSigninError)) throw e;
      if (e.code === "resignin") files.push({ version: 1, account: v.id, label: v.label, state: "resignin", deliveredAt: now });
    }
  }
  return { files, keep };
}

/** One delivery over `exec`. Accounts in `keep` without a file this time keep their last copy. */
export async function deliver(signins: ClaudeSignins, exec: RemoteExec): Promise<{ delivered: number }> {
  const { files, keep } = await deliveryFiles(signins);
  const written = new Set(files.map((f) => f.account));
  // An account we keep but could not refresh: rewrite nothing, but don't let the cleanup delete it.
  const keepOnly = keep.filter((n) => !written.has(n));
  const lines = files.map((f) => f.account + " " + JSON.stringify(f));
  const script = keepOnly.length ? DELIVER_SCRIPT.replace('keep=" "', 'keep=" ' + keepOnly.join(" ") + ' "') : DELIVER_SCRIPT;
  const r = await exec(["sh", "-c", script], { stdin: lines.length ? lines.join("\n") + "\n" : "", timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error("claude-access delivery failed (exit " + r.code + ")");
  return { delivered: files.length };
}

/** The link hook (task 23): runs after each (re)connect and every `everyMs`. */
export function claudeAccessHook(o: { signins: () => ClaudeSignins; everyMs?: number }): LinkHook {
  return {
    name: CLAUDE_ACCESS_HOOK,
    everyMs: o.everyMs ?? CLAUDE_ACCESS_HOOK_EVERY_MS,
    async run({ exec }) { await deliver(o.signins(), exec); },
  };
}
