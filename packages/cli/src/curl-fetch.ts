// curl-backed FetchLike for environments where the runtime's own fetch cannot
// traverse the local TLS-intercepting proxy (curl reads the system trust
// store + proxy env that some runtimes ignore). Streams the body, so SSE
// works. Selected via SECONDAXIS_FETCH=curl (SAH_FETCH accepted).

import type { FetchLike } from "@secondaxis/providers";

export const curlFetch: FetchLike = async (url: string | URL | Request, init: RequestInit = {}) => {
  const method = init.method ?? "GET";
  const args = ["-sS", "-N", "-i", "--max-time", "600", "-X", method, String(url)];
  const headers = (init.headers ?? {}) as Record<string, string>;
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  const hasBody = init.body !== undefined && init.body !== null;
  if (hasBody) args.push("--data-binary", "@-");

  const proc = Bun.spawn(["curl", ...args], {
    stdin: hasBody ? new Response(String(init.body)).body! : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  // Parse response-header block(s) off the front of the stream. Proxy CONNECT
  // preambles ("200 Connection established") and 1xx blocks are skipped.
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let head = "";
  let status = 0;
  let bodyStart: Uint8Array | null = null;
  const responseHeaders = new Headers();

  while (status === 0) {
    const { done, value } = await reader.read();
    if (done) break;
    head += decoder.decode(value, { stream: true });
    let idx: number;
    while (status === 0 && (idx = head.indexOf("\r\n\r\n")) !== -1) {
      const block = head.slice(0, idx);
      head = head.slice(idx + 4);
      const lines = block.split("\r\n");
      const statusLine = lines[0] ?? "";
      const m = statusLine.match(/^HTTP\/[\d.]+\s+(\d+)/);
      const code = m ? Number(m[1]) : 0;
      if (code >= 200 && !/connection established/i.test(statusLine)) {
        status = code;
        for (const line of lines.slice(1)) {
          const c = line.indexOf(":");
          if (c > 0) responseHeaders.append(line.slice(0, c).trim(), line.slice(c + 1).trim());
        }
        bodyStart = encoder.encode(head);
      }
    }
  }
  if (status === 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`curl-fetch: no HTTP response (${err.trim() || "unknown error"})`);
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (bodyStart && bodyStart.length > 0) controller.enqueue(bodyStart);
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
      } finally {
        controller.close();
      }
    },
    cancel() {
      proc.kill();
    },
  });

  return new Response(stream, { status, headers: responseHeaders });
};
