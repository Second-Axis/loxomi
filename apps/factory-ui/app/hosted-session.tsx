"use client";

import { Button } from "@/components/ui/button";
import { account, hosted } from "../lib/client";

// Hosted only (#1886): which Google account this browser is signed in with, and Sign out. It heads
// Settings in every state (loaded, Blocked, host offline), because signing out of a borrowed laptop
// matters most when the Mac can't be reached. Locally there's no account, so nothing renders.
export default function HostedSession() {
  if (!hosted || !account) return null;
  const email = account.email();
  return <section aria-label="This browser"
    className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3 text-sm text-card-foreground">
    <p className="m-0">{email ? <>Signed in as <span className="font-medium">{email}</span> on this browser.</> : "Signed in on this browser."}</p>
    <Button variant="outline" size="sm" onClick={account.signOut}>Sign out</Button>
  </section>;
}
