// `secondaxis attach` — the terminal as a client of a running server.
//
// This is the multiplayer surface: two people in two terminals, one agent,
// one session. The payoff of the ledger design shows up here — the wire
// format IS the ledger event, so the same renderer that draws a local
// session draws a remote one, and a client that reconnects with a cursor
// gets exactly what it missed.

import type { ImageAttachment, LedgerEvent, Principal } from "@secondaxis/core";

export interface AttachedSession {
  base: string;
  token: string;
  sessionId: string;
  me: Principal;
  role: string;
}

async function api<T>(base: string, token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      /* raw body */
    }
    throw new Error(`${res.status}: ${message}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** Redeem a join link: POST /join/<token> with a display name. Against an
 *  identity-verifying server, pass the per-user identityToken — the server
 *  derives the principal from it and ignores the typed name. */
export async function redeemJoinLink(
  joinUrl: string,
  name: string,
  identityToken?: string,
): Promise<{
  base: string;
  token: string;
  sessionId: string;
  role: string;
  principal?: { kind: "user"; id: string; name?: string };
}> {
  const idx = joinUrl.indexOf("/join/");
  if (idx === -1) throw new Error("not a join link (expected .../join/<token>)");
  const base = joinUrl.slice(0, idx);
  const res = await fetch(joinUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, ...(identityToken !== undefined ? { identityToken } : {}) }),
  });
  const body = (await res.json()) as {
    token?: string;
    sessionId?: string;
    role?: string;
    principal?: { kind: "user"; id: string; name?: string };
    error?: string;
  };
  if (!res.ok || !body.token || !body.sessionId) {
    throw new Error(body.error ?? `join failed (${res.status})`);
  }
  return {
    base,
    token: body.token,
    sessionId: body.sessionId,
    role: body.role ?? "driver",
    ...(body.principal !== undefined ? { principal: body.principal } : {}),
  };
}

export interface RemoteSession {
  sessionId: string;
  role: string;
  members: number;
  events: number;
  running: boolean;
}

export const listSessions = (base: string, token: string) =>
  api<{ sessions: RemoteSession[] }>(base, token, "/sessions").then((r) => r.sessions);

export const createSession = (base: string, token: string) =>
  api<{ sessionId: string }>(base, token, "/session", { method: "POST", body: "{}" }).then((r) => r.sessionId);

export async function sessionModel(s: AttachedSession, stream: string, choice?: string) {
  const path = `/session/${s.sessionId}/model?stream=${encodeURIComponent(stream)}`;
  const result = await api<{ choice: string }>(s.base, s.token, path,
    choice === undefined ? {} : { method: "POST", body: JSON.stringify({ choice }) });
  return result.choice;
}

export interface SendAck {
  accepted?: boolean;
  steered?: boolean;
  queued?: boolean;
  /** Honest queue position when the agent is mid-turn on this stream. */
  position?: number;
  streamId?: string;
}

export const sendMessage = (s: AttachedSession, text: string, images: ImageAttachment[] = []) =>
  streamMessage(s, "main", text, images);

// ------------------------------------------------------- parallel streams

/** Fork a parallel stream (isolated worktree when the server has git). */
export const branch = (s: AttachedSession, task: string) =>
  api<{ streamId: string; workspaceDir?: string }>(s.base, s.token, `/session/${s.sessionId}/branch`, {
    method: "POST",
    body: JSON.stringify({ task }),
  });

export function streamMessage(s: AttachedSession, streamId: string, text: string, images: ImageAttachment[] = []) {
  const target = streamId === "main" ? "" : "/stream/" + streamId;
  return api<SendAck>(s.base, s.token, `/session/${s.sessionId}${target}/${images.length ? "images" : "message"}`, {
    method: "POST",
    body: JSON.stringify(images.length ? { text, images } : { text, steer: true }),
  });
}

/** Merge a stream back: git merge (server-side) + branch.merged on the main line. */
export const mergeStream = (s: AttachedSession, streamId: string) =>
  api<{ merged: boolean; mergeOk: boolean; mergeOutput: string; summary: string }>(
    s.base,
    s.token,
    `/session/${s.sessionId}/stream/${streamId}/merge`,
    { method: "POST", body: "{}" },
  );

export const effort = (s: AttachedSession, streamId: string, args: string) =>
  api<{ message: string }>(s.base, s.token, `/session/${s.sessionId}/effort`, {
    method: "POST", body: JSON.stringify({ streamId, args }),
  });

export const steer = (s: AttachedSession, text: string, streamId = "main") =>
  api<SendAck>(s.base, s.token, `/session/${s.sessionId}/steer?stream=${encodeURIComponent(streamId)}`,
    { method: "POST", body: JSON.stringify({ text }) });

export const interrupt = (s: AttachedSession, streamId = "main") =>
  api<{ interrupted: boolean }>(s.base, s.token, `/session/${s.sessionId}/stop?stream=${encodeURIComponent(streamId)}`,
    { method: "POST" });

export const invite = (s: AttachedSession, role: "driver" | "viewer" = "driver") =>
  api<{ token: string; joinPath: string; role: string }>(s.base, s.token, `/session/${s.sessionId}/invite`, {
    method: "POST",
    body: JSON.stringify({ role }),
  });

export interface StreamInfo {
  streamId: string;
  startedBy: string | null;
  task: string | null;
  running: boolean;
  queued: number;
}

export const sessionInfo = (s: AttachedSession) =>
  api<{
    sessionId: string;
    role: string;
    members: Array<{ principal: string; role: string }>;
    streams: StreamInfo[];
  }>(s.base, s.token, `/session/${s.sessionId}`);

export const pendingApprovals = (s: AttachedSession) =>
  api<{ approvals: Array<{ id: string; sessionId: string; capability: string; requester: string; tool: string; intent?: string }> }>(
    s.base,
    s.token,
    "/approvals/pending",
  ).then((r) => r.approvals.filter(a => a.sessionId === s.sessionId));

export const resolveApproval = (
  s: AttachedSession,
  id: string,
  resolution: "approved" | "denied",
  scope: "once" | "session" | "standing" = "once",
) =>
  api(s.base, s.token, `/approvals/${id}/resolve`, {
    method: "POST",
    body: JSON.stringify({ resolution, scope }),
  });

/**
 * Subscribe to the session's live event stream. Replays everything after
 * `after` (or the whole session) before signalling `onLive`, then streams.
 * Reconnects with the last seen cursor so a dropped link costs nothing.
 */
export function subscribe(
  s: AttachedSession,
  handlers: {
    onEvent: (evt: LedgerEvent) => void;
    onLive?: () => void;
    onReconnecting?: () => void;
    onShutdown?: () => void;
    onClose?: () => void;
  },
  opts: { after?: string; reconnect?: boolean } = {},
): { close: () => void } {
  let cursor = opts.after;
  let closed = false;
  let socket: WebSocket | null = null;

  const connect = () => {
    if (closed) return;
    const wsBase = s.base.replace(/^http/, "ws");
    const url = `${wsBase}/session/${s.sessionId}/events?token=${encodeURIComponent(s.token)}${cursor ? `&after=${cursor}` : ""}`;
    socket = new WebSocket(url);
    socket.onmessage = (msg) => {
      const data = JSON.parse(String(msg.data)) as { type: string; event?: LedgerEvent };
      if (data.type === "shutdown") {
        closed = true;
        socket?.close();
        handlers.onShutdown?.();
      } else if (data.type === "event" && data.event) {
        cursor = data.event.id;
        handlers.onEvent(data.event);
      } else if (data.type === "live") {
        handlers.onLive?.();
      }
    };
    socket.onclose = () => {
      if (closed) {
        handlers.onClose?.();
        return;
      }
      if (opts.reconnect !== false) {
        handlers.onReconnecting?.();
        setTimeout(connect, 1000);
      } else handlers.onClose?.();
    };
    socket.onerror = () => socket?.close();
  };
  connect();

  return {
    close: () => {
      closed = true;
      socket?.close();
    },
  };
}


export interface PendingQuestion {
  id: string;
  streamId?: string;
  question: string;
  of?: string;
  options?: string[];
}

/** Questions awaiting an answer, the ones addressed to you sorted first. */
export async function pendingQuestions(s: AttachedSession): Promise<PendingQuestion[]> {
  const res = await api<{ questions: PendingQuestion[] }>(
    s.base,
    s.token,
    `/questions/pending?session=${encodeURIComponent(s.sessionId)}`,
  );
  return res.questions;
}

export async function answerQuestion(s: AttachedSession, id: string, answer: string): Promise<void> {
  await api(s.base, s.token, `/questions/${id}/answer`, {
    method: "POST",
    body: JSON.stringify({ answer }),
  });
}
