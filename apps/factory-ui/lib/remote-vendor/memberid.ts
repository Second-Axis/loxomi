// Member IDs: backend-lead's stable contract (task 134). Matching is exact,
// never case-folded or tag-stripped. Both forms are accepted for paths. Remote
// members are always the email form, built from the lowercased Google-verified email.

export const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const EMAIL = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const isEmailId = (s: string) => s.length <= 254 && EMAIL.test(s);
export const isMemberId = (s: string) => USERNAME.test(s) || isEmailId(s);

/** Strips a single "user:" prefix; "user:user:x" and anything outside both forms return null. */
export function plainId(raw: string): string | null {
  const id = raw.startsWith("user:") ? raw.slice(5) : raw;
  return isMemberId(id) ? id : null;
}

/** Host member key for a Google-verified email, or null if the email can't be a member ID. */
export function memberFor(verifiedEmail: string): string | null {
  const id = verifiedEmail.toLowerCase();
  return isEmailId(id) ? "user:" + id : null;
}
