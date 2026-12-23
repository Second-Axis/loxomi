// The connector child reports relay socket closes to LM (#1770 W-C, #2687), so LM never shows
// "connected" while the connector is reconnecting. Only the RELAY socket counts: the owner path
// also opens WebSockets to lm's own events route (one per watched chat), and those close every
// time the website stops watching a chat. Reporting them made LM's 90 s watchdog restart a
// healthy connector (#2687).

const sameUrl = (a: string | URL, b: string) => {
  try { return new URL(String(a)).href === new URL(b).href; } catch { return false; }
};

/**
 * Replaces target.WebSocket with a subclass that writes today's line, {"ts","event":"relay.closed","code"},
 * when a socket to relayUrl closes. The URL must be equal (as parsed URLs), never just a prefix. Sockets to
 * any other URL are left alone; an empty or invalid relayUrl reports nothing. Returns a function that
 * restores the original class.
 */
export function reportRelayCloses(relayUrl: string, write: (line: string) => void = (line) => console.log(line),
  target: { WebSocket: typeof WebSocket } = globalThis): () => void {
  const Base = target.WebSocket;
  class ReportedSocket extends Base {
    constructor(url: string | URL, options?: string | string[]) {
      super(url, options);
      if (sameUrl(url, relayUrl))
        this.addEventListener("close", (ev) => write(JSON.stringify({ ts: new Date().toISOString(), event: "relay.closed", code: (ev as CloseEvent).code })));
    }
  }
  target.WebSocket = ReportedSocket as typeof WebSocket;
  return () => { target.WebSocket = Base; };
}
