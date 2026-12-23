import type { Host } from "./projects";
import { fileList, type Frame } from "./protocol";

export const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
export type Socket = {
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
};
export type Connect = (url: string, authorization: string) => Socket;

export function events(host: Host, session: string, after: string, signal: AbortSignal, connect: Connect) {
  const url = host.base.replace("http:", "ws:") + "/session/" + session + "/events" +
    (after ? "?after=" + encodeURIComponent(after) : "");
  const ws = connect(url, "Bearer " + host.token);
  const encoder = new TextEncoder();
  let finish: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let done = false;
      const send = (frame: Frame | { type: "ping" }) => {
        if (done) return;
        if ((controller.desiredSize ?? 0) <= 0) { finish(); return; }
        const line = JSON.stringify(frame, (key, value) =>
          /^(?:token|password|api[_-]?key|authorization|secret|access[_-]?token|ownerToken)$/i.test(key) ? "[hidden]" : value
        ).replaceAll(host.token, "[redacted]");
        controller.enqueue(encoder.encode(line + "\n"));
      };
      const pulse = setInterval(() => send({ type: "ping" }), 15000);
      finish = () => {
        if (done) return;
        done = true;
        clearInterval(pulse);
        signal.removeEventListener("abort", finish);
        try { controller.close(); } catch { /* cancelled */ }
        ws.close();
      };
      ws.onerror = ws.onclose = finish;
      ws.onmessage = ({ data }) => {
        try {
          const frame: Frame = JSON.parse(String(data));
          if (frame.type === "event" && frame.event.sessionId === session) {
            const { id, ts, kind, streamId, author, payload } = frame.event;
            const internal: unknown = (frame.event as { internal?: unknown }).internal;
            // #648: the caller's own send identity on message.user and message.dropped, so a pending
            // entry settles by key. Only a well-formed key passes.
            const requestKey: unknown = (frame.event as { requestKey?: unknown }).requestKey;
            // #1607: a message.user's attached files, metadata only (name, media type, size).
            const files = kind === "message.user" ? fileList((frame.event as { files?: unknown }).files) : undefined;
            send({ type: "event", event: {
              id, ts, kind, streamId, sessionId: session, author: { kind: author.kind, id: author.id },
              payload: kind === "message.thinking" ? null : payload,
              ...(internal === true ? { internal: true as const } : {}),
              ...(typeof requestKey === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(requestKey) ? { requestKey } : {}),
              ...(files ? { files } : {}),
            } });
          } else if (frame.type === "live" || frame.type === "shutdown") {
            send({ type: frame.type });
            if (frame.type === "shutdown") finish();
          }
        } catch { finish(); }
      };
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    },
    cancel() { finish(); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }));
  return new Response(body, { headers: { ...privateHeaders, "Content-Type": "application/x-ndjson", "X-Accel-Buffering": "no" } });
}
