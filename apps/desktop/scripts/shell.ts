// The app's own programs and its first window, in <out>/dist. build.ts puts them into LM.app, and test/unit/person.test.ts
// into a small one of its own.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const desktop = resolve(import.meta.dir, "..");

export async function bundleShell(out: string) {
  mkdirSync(join(out, "dist", "home"), { recursive: true });
  const bundle = async (entry: string, file: string, target: "node" | "browser", format: "cjs" | "iife") => {
    const r = await Bun.build({ entrypoints: [join(desktop, entry)], target, format, external: ["electron"], minify: false,
      sourcemap: "none", define: { "process.env.NODE_ENV": '"production"' } });
    if (!r.success) throw new AggregateError(r.logs, "bundle failed: " + entry);
    writeFileSync(join(out, file), await r.outputs[0]!.text());
  };
  await bundle("src/main.ts", "dist/main.js", "node", "cjs");
  await bundle("src/preload.ts", "dist/preload.js", "node", "cjs");
  await bundle("src/home/home.ts", "dist/home/home.js", "browser", "iife");
  for (const f of ["index.html", "home.css"]) cpSync(join(desktop, "src", "home", f), join(out, "dist", "home", f));
  cpSync(join(desktop, "../factory-ui/public/loxomi-l-black.png"), join(out, "dist", "home", "mark.png"));
  cpSync(join(desktop, "assets", "icon.png"), join(out, "dist", "icon.png"));
}
