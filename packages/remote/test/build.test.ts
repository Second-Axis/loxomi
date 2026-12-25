// The hosted page, built with the script any deployment uses (build-web.mjs).
// The full-UI cases need a factory UI source root that includes Settings
// (frontend task 11). Put its path in packages/remote/.test-ui-root (git-ignored).
// The tree is only read. Without that file those cases are skipped, and the
// fail-closed case still runs against this checkout's apps/factory-ui.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./tmp";

const root = join(import.meta.dir, "..", "..", "..");
const script = join(root, "packages/remote/scripts/build-web.mjs");
const PUBLIC = { REMOTE_RELAY_URL: "https://relay.corp.example.com", REMOTE_GOOGLE_CLIENT_ID: "1234-test.apps.googleusercontent.com", REMOTE_WORKSPACE_DOMAIN: "corp.example.com" };
const NODE: string = Bun.which("node") ?? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find(p => existsSync(p))
  ?? (() => { throw new Error("node is required to test the page build"); })();
const uiFile = join(import.meta.dir, "..", ".test-ui-root");
const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : "";

function build(env: Record<string, string | undefined>) {
  const out = scratch("web-");
  // Some sandboxes give bun an empty env, so pass PATH and bun explicitly.
  const clean: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", REMOTE_WEB_OUT: out, BUN_BIN: process.execPath };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  const p = Bun.spawnSync([NODE, script], { env: clean, cwd: root });
  return { code: p.exitCode, out, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}
const read = (dir: string) => readdirSync(dir).filter(f => !f.endsWith(".png")).map(f => readFileSync(join(dir, f), "utf8")).join("\n");

setDefaultTimeout(60_000); // some cases build the page several times, and every build checks its page
describe("hosted build", () => {
  test("fails closed when the UI source root has no Settings (synthetic pre-task-11 fixture)", () => {
    const fake = scratch("ui-");
    mkdirSync(join(fake, "app"), { recursive: true });
    mkdirSync(join(fake, "lib"), { recursive: true });
    writeFileSync(join(fake, "app/ui.tsx"), "export const x = 1;\n");
    writeFileSync(join(fake, "app/globals.css"), "\n");
    writeFileSync(join(fake, "lib/client.ts"), "export const hosted = false;\n");
    const r = build({ ...PUBLIC, REMOTE_UI_ROOT: fake });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/settings\.tsx is missing/);
  });
  for (const k of Object.keys(PUBLIC)) {
    test(`fails without ${k}`, () => {
      const r = build({ ...PUBLIC, [k]: undefined, REMOTE_UI_ROOT: UI || "apps/factory-ui" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("required");
    });
  }
  test("fails on an http relay", () => { expect(build({ ...PUBLIC, REMOTE_RELAY_URL: "http://relay.corp.example.com" }).code).toBe(1); });

  test.skipIf(!UI)("bundles the factory UI's real Settings with the relay transport, and nothing loopback or secret", () => {
    const r = build({ ...PUBLIC, REMOTE_UI_ROOT: UI, SOME_API_TOKEN: "this-value-must-not-leak-123" });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(readdirSync(r.out).sort()).toEqual(["THIRD_PARTY_NOTICES.txt", "app.css", "app.js", "config.js", "index.html", "loxomi-l-black.png", "loxomi-l-white.png"]);
    const all = read(r.out);
    // Real components from the UI source root
    for (const s of ["Run a team job", "Teammates", "Resources", "No access to this Factory"]) expect(all).toContain(s);
    // MemberHome: the member Queue ships too (Settings | Queue switch, queue states from lib/tasks).
    for (const s of ["Member view", "Loading the queue", "No Factory you can open", "task-message", "task-update"]) expect(all).toContain(s);
    // The owner's full app ships (#1886): the real page and its chat timeline, with assistant-ui's
    // runtime intact (Bun 1.3 drops its `export *` chain under a catch-all resolver: React then throws
    // "q10 is not defined" as soon as a chat opens).
    for (const s of ["Add a local workspace to FACTORY_PROJECTS", "Load earlier messages", "registerModelContextProvider"]) expect(all).toContain(s);
    // Mac-only remote access never ships: app/remote-access is replaced by a null component and its
    // ops, copy and lib/remote-local are absent (hosting's release leak scan, #1770 r67).
    for (const s of ["remote-owner", "remote-connector", "Turn on remote access for this Mac", "remote-local"]) expect(all).not.toContain(s);
    // Relay transport in, loopback transport out
    expect(all).toContain("/v1/factory");
    expect(all).not.toMatch(/\/api\/factory|X-Factory|127\.0\.0\.1|lxf_member|ownerToken|\.loxomi|this-value-must-not-leak|sa[uh]_[A-Za-z0-9]{8}/);
    expect(readFileSync(join(r.out, "config.js"), "utf8")).toBe(`window.LOXOMI_REMOTE = Object.freeze(${JSON.stringify({ relayUrl: PUBLIC.REMOTE_RELAY_URL, clientId: PUBLIC.REMOTE_GOOGLE_CLIENT_ID, domain: PUBLIC.REMOTE_WORKSPACE_DOMAIN })});\n`);
    const html = readFileSync(join(r.out, "index.html"), "utf8");
    expect(html).toContain("connect-src https://relay.corp.example.com https://accounts.google.com/gsi/");
    expect(html).toContain("script-src 'self' https://accounts.google.com/gsi/client;");
  });
  // #584: the member Queue board ships with its compiled Tailwind CSS, never preflight.
  // Runs against .test-ui-root, or this checkout's factory UI when its deps are installed.
  const BOARD_UI = UI || (existsSync(join(root, "apps/factory-ui/node_modules/@tailwindcss/postcss/package.json")) ? join(root, "apps/factory-ui") : "");
  test.skipIf(!BOARD_UI)("hosted app.css carries the board's compiled Tailwind CSS: scoped board rules and utilities, no preflight", () => {
    const r = build({ ...PUBLIC, REMOTE_UI_ROOT: BOARD_UI });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const css = readFileSync(join(r.out, "app.css"), "utf8");
    // A rule only board.css has: the reset scoped to the board and shadcn parts.
    expect(css).toMatch(/:where\(\.taskBoard,\[data-slot\]\)/);
    // Utilities the board's components use, resolved to the board's --ui-* tokens.
    expect(css).toContain(".bg-card{background-color:var(--ui-card)}");
    expect(css).toMatch(/\.line-clamp-1[,{]/);
    expect(css).toContain(".min-\\[769px\\]\\:grid-cols-2{grid-template-columns:repeat(2,minmax(0,1fr))}");
    // #1160: member Settings → Accounts (app/accounts.tsx, @source in board.css): each row spans the group grid as a subgrid.
    expect(css).toContain(".grid-cols-subgrid{grid-template-columns:subgrid}");
    expect(css).toContain(".col-span-full{grid-column:1/-1}");
    // #1496 (M2): the rest of member Settings (@source in board.css) on shadcn parts: the Teammates row's
    // role Select and the team job's Task field, utilities only those files use.
    expect(css).toContain(".w-30{width:calc(var(--spacing) * 30)}");
    expect(css).toContain(".min-h-19{min-height:calc(var(--spacing) * 19)}");
    expect(css).toContain(".max-h-54{max-height:calc(var(--spacing) * 54)}");
    // #1886: the hosted owner's "This browser" row (app/hosted-session.tsx, @source in board.css):
    // utilities no other scanned file uses.
    expect(css).toContain(".mb-4{margin-bottom:calc(var(--spacing) * 4)}");
    expect(css).toContain(".px-4{padding-inline:calc(var(--spacing) * 4)}");
    // #693: the owner approvals view (app/approvals.tsx, @source in board.css) gets its utilities too.
    expect(css).toContain("details\\:rotate-90");
    // #1266: app/ui.tsx's shadcn wrappers (Button, Picker, Dialog, Confirm; @source in board.css) get
    // theirs, and shadcn overlays stack beside Mantine (a Picker or Dialog over the mobile Drawer).
    expect(css).toContain("max-\\[760px\\]\\:min-h-9\\.5");
    expect(css).toContain("sm\\:max-w-120");
    expect(css).toMatch(/\[data-slot=tooltip-content\]\{z-index:400\}/);
    // #1462: member sign-in and member home (app/member.tsx, @source in board.css) get theirs: room for
    // the code field's show/hide toggle, and member.tsx's Pending status line (hosted/main.tsx shows it
    // for the membership check; main.tsx itself isn't scanned). pr-10 and motion-reduce are member.tsx-only.
    expect(css).toContain(".pr-10{");
    expect(css).toContain("motion-reduce\\:animate-none");
    expect(css).toContain(".animate-spin{");
    expect(css).toMatch(/\.memberHome>\[data-slot=toggle-group\]\{/);
    // No Tailwind preflight: no global reset of every element, no html/:host base.
    expect(css).not.toMatch(/\*,:after,:before,::backdrop[^{]*\{[^}]*border:0 solid/);
    expect(css).not.toMatch(/::backdrop,::file-selector-button\{/);
    expect(css).not.toMatch(/(^|[{}])html,:host\{/);
    // The app's own --secondary (muted text) is never redefined by the board's tokens.
    expect(css.match(/--secondary:[^;}]*/g)).toEqual(["--secondary:#636363"]);
    expect(readFileSync(join(r.out, "app.js"), "utf8")).toContain("data-task-card");
    // Nothing for the CSP to block: no leftover @import and no remote font or image.
    expect(css).not.toContain("@import");
    expect(css).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
  });
  // Release audit #3: the repository commits no deployment's values. A build takes them from
  // REMOTE_PUBLIC_CONFIG or packages/remote/remote.local.json (git-ignored), in the connector's fields.
  const LOCAL = { version: 1, relayUrl: "wss://relay.corp.example.com/v1/connect", connectorId: "home",
    googleClientId: PUBLIC.REMOTE_GOOGLE_CLIENT_ID, workspaceDomain: PUBLIC.REMOTE_WORKSPACE_DOMAIN };
  const valuesFile = (value: unknown) => {
    const path = join(scratch("values-"), "remote.local.json");
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
    return path;
  };
  test("the committed remote.public.json is unconfigured and remote.local.json is git-ignored", () => {
    const committed = JSON.parse(readFileSync(join(root, "packages/remote/remote.public.json"), "utf8"));
    expect(committed).toEqual({ version: 1, relayUrl: "", connectorId: "", googleClientId: "", workspaceDomain: "" });
    expect(readFileSync(join(root, "packages/remote/.gitignore"), "utf8").split("\n")).toContain("remote.local.json");
  });
  test("a values file that is missing, not JSON, or has a non-wss relay fails before bundling", () => {
    const ui = UI || "apps/factory-ui";
    const missing = build({ REMOTE_PUBLIC_CONFIG: join(scratch("values-"), "nope.json"), REMOTE_UI_ROOT: ui });
    expect([missing.code, missing.stderr]).toEqual([1, expect.stringContaining("does not exist")]);
    const junk = build({ REMOTE_PUBLIC_CONFIG: valuesFile("{not json"), REMOTE_UI_ROOT: ui });
    expect([junk.code, junk.stderr]).toEqual([1, expect.stringContaining("is not valid JSON")]);
    const ws = build({ REMOTE_PUBLIC_CONFIG: valuesFile({ ...LOCAL, relayUrl: "https://relay.corp.example.com" }), REMOTE_UI_ROOT: ui });
    expect([ws.code, ws.stderr]).toEqual([1, expect.stringContaining("relayUrl must be a wss:// URL")]);
    const half = build({ REMOTE_PUBLIC_CONFIG: valuesFile({ ...LOCAL, googleClientId: "" }), REMOTE_UI_ROOT: ui });
    expect([half.code, half.stderr]).toEqual([1, expect.stringContaining("googleClientId and workspaceDomain (or ownerEmail, without a Google Workspace domain) are required")]);
    // Environment values still win over any file.
    const env = build({ ...PUBLIC, REMOTE_RELAY_URL: undefined, REMOTE_PUBLIC_CONFIG: valuesFile(LOCAL), REMOTE_UI_ROOT: ui });
    expect([env.code, env.stderr]).toEqual([1, expect.stringContaining("required")]);
  });
  test.skipIf(!BOARD_UI)("a values file gives the same config.js and index.html as the same values in the environment", () => {
    const fromEnv = build({ ...PUBLIC, REMOTE_UI_ROOT: BOARD_UI });
    const fromFile = build({ REMOTE_PUBLIC_CONFIG: valuesFile(LOCAL), REMOTE_UI_ROOT: BOARD_UI });
    expect([fromFile.code, fromFile.stderr]).toEqual([0, ""]);
    expect(fromFile.stdout).toContain("(values from ");
    for (const f of ["config.js", "index.html", "app.js"]) expect(readFileSync(join(fromFile.out, f))).toEqual(readFileSync(join(fromEnv.out, f)));
  });
  // Task 332: sign-in without a Google Workspace domain, and the page served by the relay itself.
  test("REMOTE_SIGN_IN is only \"invited\", and never together with a domain", () => {
    const ui = UI || "apps/factory-ui";
    const both = build({ ...PUBLIC, REMOTE_SIGN_IN: "invited", REMOTE_UI_ROOT: ui });
    expect([both.code, both.stderr]).toEqual([1, expect.stringContaining("not both")]);
    const other = build({ ...PUBLIC, REMOTE_SIGN_IN: "anyone", REMOTE_UI_ROOT: ui });
    expect([other.code, other.stderr]).toEqual([1, expect.stringContaining('REMOTE_SIGN_IN must be "invited"')]);
  });
  test.skipIf(!BOARD_UI)("without a domain, on the relay's own origin: config.js has none, connect-src is 'self', and app.js is the same bundle", () => {
    const { REMOTE_WORKSPACE_DOMAIN: _, ...rest } = PUBLIC;
    const invited = build({ ...rest, REMOTE_SIGN_IN: "invited", REMOTE_SAME_ORIGIN: "1", REMOTE_UI_ROOT: BOARD_UI });
    expect([invited.code, invited.stderr]).toEqual([0, ""]);
    expect(readFileSync(join(invited.out, "config.js"), "utf8")).toBe(`window.LOXOMI_REMOTE = Object.freeze(${JSON.stringify({ relayUrl: PUBLIC.REMOTE_RELAY_URL, clientId: PUBLIC.REMOTE_GOOGLE_CLIENT_ID, domain: "" })});\n`);
    expect(readFileSync(join(invited.out, "index.html"), "utf8")).toContain("connect-src 'self' https://accounts.google.com/gsi/;");
    const { workspaceDomain: __, ...values } = LOCAL;
    const file = build({ REMOTE_PUBLIC_CONFIG: valuesFile({ ...values, ownerEmail: "owner@example.com" }), REMOTE_UI_ROOT: BOARD_UI });
    expect([file.code, file.stderr]).toEqual([0, ""]);
    for (const f of ["config.js", "app.js"]) expect(readFileSync(join(file.out, f))).toEqual(readFileSync(join(invited.out, f)));
    // The owner's address is not in the public page.
    expect(read(file.out)).not.toContain("owner@example.com");
  });
  // Task 993: LM.app's own Google client. Google can't keep a desktop app's secret confidential; the web client's must never get here.
  const MAC = { REMOTE_GOOGLE_NATIVE_CLIENT_ID: "1234-mac.apps.googleusercontent.com", REMOTE_GOOGLE_NATIVE_CLIENT_SECRET: ["GOCSPX", "fixture", "0123456789abcdef"].join("-") }; // gitleaks:allow (fake test fixture)
  test("a wrong Mac client fails before bundling, and no message holds its secret", () => {
    const ui = UI || "apps/factory-ui", secret = MAC.REMOTE_GOOGLE_NATIVE_CLIENT_SECRET;
    const cases: [Record<string, string | undefined>, string][] = [
      [{ ...PUBLIC, ...MAC, REMOTE_GOOGLE_NATIVE_CLIENT_ID: PUBLIC.REMOTE_GOOGLE_CLIENT_ID }, "a Google client of its own"],
      [{ ...PUBLIC, ...MAC, REMOTE_GOOGLE_NATIVE_CLIENT_ID: undefined }, "needs its client ID"],
      [{ ...PUBLIC, ...MAC, REMOTE_GOOGLE_NATIVE_CLIENT_ID: "nope" }, "must be a Google OAuth client id"],
      [{ ...PUBLIC, ...MAC, REMOTE_GOOGLE_NATIVE_CLIENT_SECRET: secret + '")' }, "is malformed"],
      [{ ...MAC }, "go with REMOTE_GOOGLE_CLIENT_ID"],
      [{ REMOTE_PUBLIC_CONFIG: valuesFile({ ...LOCAL, nativeClientId: LOCAL.googleClientId, nativeClientSecret: secret }) }, "a Google client of its own"],
    ];
    for (const [env, want] of cases) {
      const r = build({ ...env, REMOTE_UI_ROOT: ui });
      expect([r.code, r.stderr]).toEqual([1, expect.stringContaining(want)]);
      expect(r.stdout + r.stderr).not.toContain(secret);
    }
  });
  test.skipIf(!BOARD_UI)("config.js names the Mac app's client, from the environment or the values file; every other file is the same as without it", () => {
    const secret = MAC.REMOTE_GOOGLE_NATIVE_CLIENT_SECRET, plain = build({ ...PUBLIC, REMOTE_UI_ROOT: BOARD_UI });
    const env = build({ ...PUBLIC, ...MAC, REMOTE_UI_ROOT: BOARD_UI });
    expect([env.code, env.stderr]).toEqual([0, ""]);
    expect(readFileSync(join(env.out, "config.js"), "utf8")).toBe(`window.LOXOMI_REMOTE = Object.freeze(${JSON.stringify({ relayUrl: PUBLIC.REMOTE_RELAY_URL, clientId: PUBLIC.REMOTE_GOOGLE_CLIENT_ID,
      domain: PUBLIC.REMOTE_WORKSPACE_DOMAIN, nativeClientId: MAC.REMOTE_GOOGLE_NATIVE_CLIENT_ID, nativeClientSecret: secret })});\n`);
    const file = build({ REMOTE_PUBLIC_CONFIG: valuesFile({ ...LOCAL, nativeClientId: MAC.REMOTE_GOOGLE_NATIVE_CLIENT_ID, nativeClientSecret: secret, pageUrl: "https://lm.example.test" }), REMOTE_UI_ROOT: BOARD_UI });
    expect([file.code, file.stderr]).toEqual([0, ""]);
    for (const f of readdirSync(plain.out)) {
      expect([f, readFileSync(join(file.out, f)).equals(readFileSync(join(env.out, f)))]).toEqual([f, true]);
      expect([f, readFileSync(join(env.out, f)).equals(readFileSync(join(plain.out, f)))]).toEqual([f, f !== "config.js"]);
    }
    expect(env.stdout + file.stdout).not.toContain(secret);
    const idOnly = build({ ...PUBLIC, REMOTE_GOOGLE_NATIVE_CLIENT_ID: MAC.REMOTE_GOOGLE_NATIVE_CLIENT_ID, REMOTE_UI_ROOT: BOARD_UI });
    expect([idOnly.code, readFileSync(join(idOnly.out, "config.js"), "utf8").includes("nativeClientSecret")]).toEqual([0, false]);
  });
  test.skipIf(!BOARD_UI)("the leak scan exempts that one field only: the same secret in app.js, or another secret in config.js, stops the build", () => {
    // A string that app.js really holds stands in for a secret that leaked into it.
    const inApp = build({ ...PUBLIC, ...MAC, REMOTE_GOOGLE_NATIVE_CLIENT_SECRET: "registerModelContextProvider", REMOTE_UI_ROOT: BOARD_UI });
    expect([inApp.code, inApp.stderr]).toEqual([1, expect.stringContaining("app.js contains the value of a secret-named build variable")]);
    const other = build({ ...PUBLIC, ...MAC, SOME_API_TOKEN: MAC.REMOTE_GOOGLE_NATIVE_CLIENT_ID, REMOTE_UI_ROOT: BOARD_UI });
    expect([other.code, other.stderr]).toEqual([1, expect.stringContaining("config.js contains the value of a secret-named build variable")]);
  });
  test.skipIf(!BOARD_UI)("no values anywhere: builds the not-configured page and says so", () => {
    const placeholder = valuesFile(readFileSync(join(root, "packages/remote/remote.public.json"), "utf8"));
    const r = build({ REMOTE_PUBLIC_CONFIG: placeholder, REMOTE_UI_ROOT: BOARD_UI });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("remote access is not configured");
    expect(r.stderr).toContain("packages/remote/remote.local.json");
    expect(r.stdout).toContain("unconfigured: fails closed");
    expect(readFileSync(join(r.out, "config.js"), "utf8")).not.toContain("LOXOMI_REMOTE");
    const html = readFileSync(join(r.out, "index.html"), "utf8");
    expect(html).not.toContain("accounts.google.com");
    expect(html).toContain("connect-src 'none'");
    expect(read(r.out)).toContain("This deployment is not configured.");
  });
  // Release audit #11: the hosted bundle ships its packages' license notices beside app.js (so in web.zip).
  test.skipIf(!BOARD_UI)("THIRD_PARTY_NOTICES.txt lists every bundled package with its license texts, and no build-machine paths", () => {
    const r = build({ ...PUBLIC, REMOTE_UI_ROOT: BOARD_UI });
    expect([r.code, r.stderr]).toEqual([0, ""]);
    const notices = readFileSync(join(r.out, "THIRD_PARTY_NOTICES.txt"), "utf8");
    const count = Number(/include code from the (\d+) open source packages/.exec(notices)?.[1]);
    expect(count).toBeGreaterThan(100);
    expect(notices.match(/^={78}$/gm)?.length).toBe(count);
    for (const pkg of ["react", "react-dom", "@mantine/core", "@assistant-ui/react", "lucide-react", "tailwindcss", "tw-animate-css", "shadcn"])
      expect(notices).toMatch(new RegExp("^" + pkg.replace(/[/.]/g, "\\$&") + " \\S+\nLicense: ", "m"));
    // lucide: its ISC license and Feather's MIT license, both in full.
    const lucide = notices.slice(notices.search(/^lucide-react /m)).split(/^={78}$/m)[0]!;
    expect(lucide).toContain("ISC License");
    expect(lucide).toContain("The MIT License (MIT) (for portions derived from Feather)");
    expect(lucide).toContain("Copyright (c) 2013-2023 Cole Bemis");
    // Each license family's text, not just its name.
    expect(notices).toContain("Permission is hereby granted, free of charge, to any person obtaining a copy");
    expect(notices).toContain("Permission to use, copy, modify, and/or distribute this software for any");
    expect(notices).toContain("Redistribution and use in source and binary forms, with or without");
    expect(notices).toContain("END OF TERMS AND CONDITIONS");
    expect(notices).not.toMatch(/\/Users\/|\/home\/|node_modules|\.loxomi|127\.0\.0\.1/);
  });
  test("unconfigured mode refuses any partial config", () => {
    for (const k of Object.keys(PUBLIC)) {
      const r = build({ REMOTE_UNCONFIGURED: "1", [k]: PUBLIC[k as keyof typeof PUBLIC], REMOTE_UI_ROOT: UI || "apps/factory-ui" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("to be unset");
    }
  });
  test.skipIf(!UI)("unconfigured mode: the same app bundle, no config, no Google script, no connections allowed", () => {
    // Each build() already writes to its own mkdtemp dir. One run saw ENOENT on the configured
    // app.js (#1886 r34): check that build's own result first, so a recurrence shows its stderr.
    const configured = build({ ...PUBLIC, REMOTE_UI_ROOT: UI });
    expect({ code: configured.code, stderr: configured.stderr, out: configured.out }).toEqual({ code: 0, stderr: "", out: configured.out });
    expect(existsSync(join(configured.out, "app.js"))).toBe(true);
    const r = build({ REMOTE_UNCONFIGURED: "1", REMOTE_UI_ROOT: UI });
    expect(r.out).not.toBe(configured.out);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("unconfigured: fails closed");
    expect(readFileSync(join(r.out, "app.js"))).toEqual(readFileSync(join(configured.out, "app.js")));
    expect(readFileSync(join(r.out, "config.js"), "utf8")).not.toContain("LOXOMI_REMOTE");
    const html = readFileSync(join(r.out, "index.html"), "utf8");
    expect(html).not.toContain("accounts.google.com");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("default-src 'none'");
    // The app renders this when no config is present.
    expect(read(r.out)).toContain("This deployment is not configured.");
  });
  test.skipIf(!UI)("leak scan trips when a secret-named variable's value reaches the output", () => {
    const r = build({ ...PUBLIC, REMOTE_UI_ROOT: UI, CONNECTOR_SECRET: PUBLIC.REMOTE_WORKSPACE_DOMAIN });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("secret-named");
  });
  // #1770 D / #1890: the ID token survives a reload of this tab (sessionStorage) and nothing else:
  // never localStorage, cookies or IndexedDB, and requests never send credentials.
  test("the hosted transport keeps the ID token in this tab's sessionStorage only, and omits credentials", () => {
    const files = ["auth.ts", "transport.ts", "client.ts", "main.tsx"].map(f => readFileSync(join(root, "packages/remote/hosted", f), "utf8"));
    const src = files.join("\n");
    expect(src).not.toMatch(/localStorage|document\.cookie|indexedDB|credentials:\s*"include"/);
    expect(files.filter(f => f.includes("sessionStorage")).length).toBe(1);
    expect(files[0]).toContain("sessionStorage");
    expect(files[0]).toContain('credentials: "omit"');
  });
  // #1886: the tab's saved workspace and chat (lib/remember.ts, in the hosted owner app too) are ids in
  // this tab's sessionStorage, under key names hashed from the account, and nowhere else.
  test("lib/remember keeps the tab's chosen ids in sessionStorage only, with no address in the key", () => {
    const src = readFileSync(join(root, "apps/factory-ui/lib/remember.ts"), "utf8");
    expect(src).toContain("sessionStorage");
    expect(src).not.toMatch(/localStorage|document\.cookie|indexedDB/);
    expect(src).toMatch(/PREFIX \+ hash\(/);
  });
  test("the bundle swaps only lib/transport and app/remote-access, and still refuses loopback modules", () => {
    const src = readFileSync(join(root, "packages/remote/scripts/bundle-hosted.ts"), "utf8");
    expect(src).toContain('join(hosted, "transport.ts")');
    expect(src).toContain('join(hosted, "remote-access-null.tsx")');
    expect(src).toContain("remote-local");
    // Narrow resolver filters only: a catch-all onResolve loses `export *` re-exports in Bun 1.3.
    expect(src).not.toMatch(/onResolve\(\{\s*filter:\s*\/\.\*\//);
    expect(src).not.toContain('join(hosted, "client.ts")');
    expect(src).toMatch(/lib\\\/\(\?:bridge\|projects\|session\|events\|remote-local\)/);
    expect(src).toContain("/api/factory");
  });
});
