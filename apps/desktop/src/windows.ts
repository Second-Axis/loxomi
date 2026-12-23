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

/** A window's title: the project, then the machine when it isn't this Mac. */
export function windowTitle(project: string, machine?: string) {
  return machine ? `${project} — ${machine}` : project;
}
