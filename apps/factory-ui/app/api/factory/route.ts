import WebSocket from "ws";
import { bridge } from "../../../lib/bridge";
import type { Socket } from "../../../lib/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return bridge(request, (url, authorization) => {
    const socket = new WebSocket(url, {
      headers: { authorization }, followRedirects: false,
      handshakeTimeout: 8000, perMessageDeflate: false,
    });
    const adapter: Socket = {
      onmessage: null, onerror: null, onclose: null,
      close: () => socket.close(),
    };
    socket.on("message", data => adapter.onmessage?.({ data }));
    socket.on("error", () => adapter.onerror?.());
    socket.on("close", () => adapter.onclose?.());
    return adapter;
  });
}
