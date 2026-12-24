// A team's project that this Mac joined (task 993). The factory runs on its owner's Mac; this Mac reaches it through the
// owner's relay. Everything here may be shown on the page: no address of a request, no token.

/** project.id is the id in LM.app's project list, and what every op takes as `project`. */
export type Joined = {
  /** remotes: the project's Git remotes as checkout.ts writes them, such as github.com/acme/atlas. */
  project: { id: string; name: string; remotes: string[] };
  factory: { id: string; name: string };
  owner: { name: string };
  /** id: the teammate's member id on the owner's host, such as user:kabir@acme.com. */
  me: { id: string; name: string };
  /** The teammate's own checkout of the project, once they chose one. */
  folder?: string;
};

/** Why the team's project can't be used now, as the code of a refused request and as the state of the project. */
export const teamTroubles = ["signin_needed", "team_ended", "owner_offline", "offline", "app_too_old"] as const;
export type TeamTrouble = typeof teamTroubles[number];
export type TeamNow = { state: "ok" } | { state: TeamTrouble; message: string };

/** One sign-in, from the code to the project. Kept by the web app's server, so a page that reloads finds it again. */
export type JoinStep = {
  id: string;
  /** waiting: the person is at Google. joining: the owner's Mac is being asked. */
  state: "waiting" | "joining" | "joined" | "failed";
  /** Google's page, while waiting. */
  url?: string;
  /** Who the code is for, and the address of the team's page. */
  email: string; address: string;
  joined?: Joined;
  /** retry: the Google sign-in is still good, so "Try again" asks the owner's Mac once more. */
  error?: { code: string; message: string; retry?: true };
};

/** Asked for by the owner's host: which LM.app can use it. Raised when an older app would show or do something wrong. */
export const TEAM_PROTOCOL = 1;
