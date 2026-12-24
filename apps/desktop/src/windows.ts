// Window rules for pages the app shows, kept free of Electron imports so they can be unit-tested.

/** Same scheme, host and port. */
export function sameOrigin(url: string, base: string) {
  try {
    const a = new URL(url), b = new URL(base);
    return a.protocol === b.protocol && a.host === b.host;
  } catch { return false; }
}

/** Links the LM web app opens that leave its own origin go to the default browser, and only these. */
export function externalLink(url: string) {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:") ? u.toString() : undefined;
  } catch { return undefined; }
}

/** The project a window shows, from its address (?project=<id>, kept in step by the web app). */
export function addressProject(url: string) {
  try { return new URL(url).searchParams.get("project") ?? undefined; } catch { return undefined; }
}

export function projectUrl(base: string, id: string) {
  const u = new URL(base);
  u.pathname = "/";
  u.search = "";
  u.searchParams.set("project", id);
  return u.toString();
}

/** The page for a team's code. Its window becomes the project's when the person is in. */
export const JOIN = "join", JOIN_TITLE = "Join a Team";
export const joinUrl = (base: string) => new URL("/" + JOIN, base).toString();
export const isJoin = (url: string) => { try { return new URL(url).pathname === "/" + JOIN; } catch { return false; } };
/** leave: the project opens with the question whether to leave its team. */
export function teamUrl(base: string, id: string, leave = false) {
  const u = new URL(projectUrl(base, id));
  if (leave) u.searchParams.set("leave", "1");
  return u.toString();
}

/** The address a window loads: the page trades the one-time code after the # for its own key, or keeps the one it has
 *  (apps/factory-ui/lib/transport.ts). */
export function signedInUrl(url: string, code: string) {
  const u = new URL(url);
  u.hash = "open=" + code;
  return u.toString();
}

/** A window's title: the project, then the machine when it isn't this Mac. */
export function windowTitle(project: string, machine?: string) {
  return machine ? `${project} — ${machine}` : project;
}
