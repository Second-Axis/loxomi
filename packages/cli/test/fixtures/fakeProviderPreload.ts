// Preloaded into a real LM host, and into every Bun process it starts (BUN_OPTIONS), so that a test can run the real
// program against its fake OAuth server. Nothing reaches the internet. The key store is a directory of the test's, or,
// for refresh-keychain-run.ts, a temporary keychain: then the process ends at once unless its default keychain is that
// one, and macOS may show no prompt: whatever would need one fails.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { FAKE_CLIENT_ID, fileKeys } from "../fakeClaudeOAuth";

const o = JSON.parse(process.env.LM_TEST_PROVIDER!) as { provider: string; keys?: string; keychain?: string;
  /** How the separate refresh process fails (claudeRefreshStop.test.ts). */
  child?: "does not start" | "ends early" | "hangs" | "has no key" };
const isChild = !!process.argv[1]?.endsWith("refreshChild.ts");

if (o.keychain) {
  const security = dlopen("/System/Library/Frameworks/Security.framework/Security", {
    SecKeychainSetUserInteractionAllowed: { args: [FFIType.u8], returns: FFIType.i32 },
    SecKeychainGetUserInteractionAllowed: { args: [FFIType.ptr], returns: FFIType.i32 },
    SecKeychainCopyDefault: { args: [FFIType.ptr], returns: FFIType.i32 },
    SecKeychainGetPath: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
  const ref = new BigUint64Array(1), length = new Uint32Array([1024]), path = new Uint8Array(1024), prompts = new Uint8Array([1]);
  const ok = security.SecKeychainSetUserInteractionAllowed(0) === 0 && security.SecKeychainGetUserInteractionAllowed(ptr(prompts)) === 0 && !prompts[0] &&
    security.SecKeychainCopyDefault(ptr(ref)) === 0 && security.SecKeychainGetPath(ref[0]!, ptr(length), ptr(path)) === 0 &&
    new TextDecoder().decode(path.subarray(0, length[0])) === o.keychain;
  if (!ok) { console.error("not the temporary keychain"); process.exit(99); }
} else (Bun as { secrets: unknown }).secrets = isChild && o.child === "has no key" ? { get: async () => null } : fileKeys(o.keys!);

const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return real(input, init);
  if (url.pathname === "/v1/oauth/token")
    return real(o.provider + url.pathname, { ...init, body: JSON.stringify({ ...JSON.parse(String(init!.body)), client_id: FAKE_CLIENT_ID }) });
  if (url.pathname === "/api/oauth/usage") return real(o.provider + url.pathname, init);
  throw new Error("blocked in tests: " + url.host);
}, { preconnect: real.preconnect });

if (o.child && isChild) {
  if (o.child === "ends early") process.exit(7);
  if (o.child === "hangs") { setInterval(() => {}, 1_000); await new Promise(() => {}); }
} else if (o.child) {
  const spawn = Bun.spawn, later = globalThis.setTimeout;
  (Bun as { spawn: unknown }).spawn = (cmd: string[], options: object) => {
    if (!Array.isArray(cmd) || !cmd.some((c) => c.endsWith("refreshChild.ts"))) return spawn(cmd, options);
    if (o.child === "does not start") throw Object.assign(new Error("no such program"), { code: "ENOENT" });
    return spawn(cmd, o.child === "has no key" ? { ...options, stdin: new Uint8Array(32) } : options);
  };
  // The host gives the other process 70 s (CHILD_SEND_MS). A test need not wait that long for one that hangs. The others
  // end by themselves, and on a busy Mac that takes longer than a short limit.
  globalThis.setTimeout = Object.assign((fn: () => void, ms?: number, ...a: unknown[]) => later(fn, ms === 70_000 && o.child === "hangs" ? 700 : ms, ...a), later) as typeof setTimeout;
}
