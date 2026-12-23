// Minimal SSE parser over a byte stream. Handles multi-line data:, event:
// lines, and events split across arbitrary chunk boundaries — the exact
// weeds real provider streams live in (TESTING.md layer 6: "we record the
// weeds"). Pure over any ReadableStream so tests feed it synthetic bytes.

/** Injectable fetch — providers accept any fetch-shaped function so tests
 *  (and proxied deployments) swap the wire without touching the adapter. */
export type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SseEvent {
  event?: string;
  data: string;
}

export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncIterable<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      // An event terminates at a blank line.
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const evt = parseBlock(raw);
        if (evt) yield evt;
      }
    }
    const tail = parseBlock(buf);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function parseBlock(raw: string): SseEvent | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  return { ...(event !== undefined ? { event } : {}), data: data.join("\n") };
}

/** Test helper: a ReadableStream that emits the given chunks as bytes. */
export function bytesFrom(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]!));
      else controller.close();
    },
  });
}
