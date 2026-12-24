// Health probes of a running deployment through its public address: is it up, is it the page
// that was built for this address, and does it refuse what it must refuse. Reads only; the
// bearer it sends is a dummy.
export interface Probe { name: string; ok: boolean; got: string; want: string }

export async function probeRemote(o: { page: string; relay?: string; timeoutMs?: number; transport?: typeof fetch }): Promise<Probe[]> {
  const page = o.page, relay = o.relay ?? page, send = o.transport ?? fetch;
  const get = async (url: string, init: RequestInit = {}) => {
    try { return await send(url, { redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000), ...init }); }
    catch (e) { return (e as Error).name === "TimeoutError" ? "no answer" : String((e as { code?: string }).code ?? (e as Error).message).slice(0, 120); }
  };
  const status = async (name: string, want: number, url: string, init?: RequestInit): Promise<Probe> => {
    const r = await get(url, init);
    if (typeof r !== "string") await r.body?.cancel().catch(() => {});
    return { name, want: String(want), got: typeof r === "string" ? r : String(r.status), ok: typeof r !== "string" && r.status === want };
  };
  const cors = async (): Promise<Probe> => {
    const r = await get(relay + "/v1/factory", { method: "OPTIONS", headers: { origin: page, "access-control-request-method": "POST" } });
    const got = typeof r === "string" ? r : r.headers.get("access-control-allow-origin") ?? "none";
    return { name: "cors_origin", want: page, got, ok: got === page };
  };
  const config = async (): Promise<Probe> => {
    const r = await get(page + "/config.js");
    const text = typeof r === "string" ? "" : await r.text().catch(() => "");
    const ok = typeof r !== "string" && r.status === 200 && text.includes(JSON.stringify({ relayUrl: relay }).slice(1, -1));
    return { name: "page_config", want: relay, ok, got: ok ? relay : typeof r === "string" ? r : r.status === 200 ? "another address" : String(r.status) };
  };
  return Promise.all([
    status("healthz", 200, relay + "/healthz"),
    status("page", 200, page + "/"),
    config(),
    status("unauth_session", 401, relay + "/v1/session", { headers: { origin: page } }),
    status("foreign_origin", 403, relay + "/v1/session", { headers: { origin: "https://foreign.example" } }),
    cors(),
    status("unauth_factory", 401, relay + "/v1/factory", { method: "POST", headers: { origin: page, "content-type": "application/json" }, body: '{"op":"session"}' }),
    status("bad_connector", 401, relay + "/v1/connect", { headers: { "x-connector-id": "probe", authorization: "Bearer " + "x".repeat(40) } }),
  ]);
}
