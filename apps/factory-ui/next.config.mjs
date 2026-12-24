// FACTORY_PORT matches lib/bridge.ts localAddress: a copy served off 3410 keeps its dev socket allowed.
const port = /^[1-9]\d{0,4}$/.test(process.env.FACTORY_PORT ?? "") && Number(process.env.FACTORY_PORT) <= 65535
  ? process.env.FACTORY_PORT : "3410";
const policy = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'" + (process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ""),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'" + (process.env.NODE_ENV === 'development' ? " ws://127.0.0.1:" + port : ""),
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"
].join("; ");

export default {
  poweredByHeader: false,
  compress: false,
  serverExternalPackages: ["ws"],
  devIndicators: false,
  turbopack: { root: process.cwd() },
  outputFileTracingRoot: process.cwd(),
  // The one next/image (the logo) is served as the file itself, so no build needs sharp, and
  // sharp's libvips (LGPL-3.0) never enters a traced server. /_next/image answers 404.
  images: { unoptimized: true },
  outputFileTracingExcludes: { "*": ["node_modules/sharp/**", "node_modules/@img/**"] },
  // The desktop app (apps/desktop) bundles a self-contained server; every other build is unchanged.
  // Its server runs from inside the signed LM.app, so Next keeps its page cache in memory instead of
  // writing route-cache files into .next/server, which would break the bundle's signature.
  ...(process.env.FACTORY_STANDALONE === "1" ? { output: "standalone", experimental: { isrFlushToDisk: false } } : {}),
  // The page answers on 127.0.0.1 only: a browser keeps its sign-in per address. The # part survives the redirect.
  async redirects() {
    return [{ source: "/:path*", has: [{ type: "host", value: "localhost" }], destination: "http://127.0.0.1:" + port + "/:path*", permanent: false }];
  },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "Content-Security-Policy", value: policy },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Content-Type-Options", value: "nosniff" }
    ] }];
  }
};
