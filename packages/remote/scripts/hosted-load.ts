// Checks a built hosted app.js before it can ship (bundle-hosted.ts runs this after every build): every name it
// uses is defined, and the page starts when it is loaded once, as a browser would open it.
// Why: on December 24, 2026 a build reported success, and its app.js failed with "k20 is not defined" (task 1509).
// Bun before 1.4.1 can drop a declaration that is still used, when a plugin's onResolve returns undefined for a
// package with "sideEffects": false (https://github.com/oven-sh/bun/issues/40606). bundle-hosted.ts has such a
// plugin, and what is dropped depends on which file is parsed first, so on how busy the Mac is. The missing name
// can also be in code that runs only later, such as when a chat opens, so loading the page is not enough.
//   bun hosted-load.ts <uiRoot> <app.js> [<ms to wait for the sign-in screen, default 30000>]
// Fake DOM (happy-dom from the UI root), fake Google sign-in, no network. Exits 0 when no name is missing and the
// sign-in screen is there without an error. Otherwise it keeps the file, says where, and exits 1.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Keeps a broken app.js in packages/remote/.broken-pages (git-ignored), so that it can be examined. */
export function keepBroken(app: string): string {
  const sha256 = createHash("sha256").update(readFileSync(app)).digest("hex");
  const dir = resolve(import.meta.dir, "..", ".broken-pages"), kept = join(dir, "app-" + sha256.slice(0, 16) + ".js");
  mkdirSync(dir, { recursive: true });
  copyFileSync(app, kept);
  return `Bun ${Bun.version}, sha256 ${sha256}, kept in ${kept}`;
}

/** Names that app.js uses, never defines and never tests with `typeof`, and that no browser has. */
async function undefinedNames(ui: string, app: string): Promise<string[]> {
  const ts = (await import(Bun.resolveSync("typescript", ui))).default;
  const program = ts.createProgram([app], { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext });
  const checker = program.getTypeChecker(), used = new Set<string>(), tested = new Set<string>();
  const visit = (n: any) => {
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      // The name of a member, a label or an export, which isn't looked up as a variable.
      const label = ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
        || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name === n) || (ts.isBindingElement(p) && p.propertyName === n)
        || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p) || ts.isMetaProperty(p) || ts.isExportSpecifier(p);
      if (!label && !checker.resolveName(n.text, n, ts.SymbolFlags.Value, false)) (ts.isTypeOfExpression(p) ? tested : used).add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(program.getSourceFile(app));
  return [...used].filter(name => !tested.has(name) && !(name in globalThis));
}

if (import.meta.main) {
  const [ui, app, patience = "30000"] = process.argv.slice(2);
  if (!ui || !app) { console.error("usage: hosted-load.ts <uiRoot> <app.js>"); process.exit(1); }
  const { GlobalRegistrator } = await import(Bun.resolveSync("@happy-dom/global-registrator", resolve(ui)));
  GlobalRegistrator.register({ url: "https://app.example.test/" });

  const errors: string[] = [];
  const print = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  window.addEventListener("error", e => errors.push(String((e as ErrorEvent).message)));
  process.on("uncaughtException", e => errors.push(String(e)));
  process.on("unhandledRejection", e => errors.push(String(e)));

  let google = false;
  Object.assign(globalThis, {
    LOXOMI_REMOTE: Object.freeze({ relayUrl: "https://relay.example.test", clientId: "fixture-client", domain: "example.test" }),
    google: { accounts: { id: { initialize() { google = true; }, renderButton() {}, prompt() {}, disableAutoSelect() {} } } },
    fetch: async (url: unknown) => { throw new Error("unexpected request to " + String(url)); },
  });
  document.body.innerHTML = '<div id="root"></div>';
  // Mantine and Tailwind put <style> elements in the page. They are no text of the sign-in screen.
  const shown = () => {
    const root = document.getElementById("root")!.cloneNode(true) as HTMLElement;
    for (const style of root.querySelectorAll("style")) style.remove();
    return Boolean(root.textContent?.trim());
  };

  for (const name of await undefinedNames(resolve(ui), resolve(app))) errors.push(name + " is used and never defined");
  try { await import(resolve(app)); } catch (e) { errors.push(String(e)); }
  // A busy Mac may need long. A good page is there at once.
  for (const end = Date.now() + Number(patience); !errors.length && !(google && shown()) && Date.now() < end;) await Bun.sleep(20);
  await Bun.sleep(100); // an error right after the first screen counts too
  if (!errors.length && !shown()) errors.push("the page stayed blank");
  if (!errors.length && !google) errors.push("the page never asked for the Google sign-in");
  if (errors.length) {
    print("the built page is broken: " + [...new Set(errors)].slice(0, 5).map(e => e.slice(0, 300)).join(" | "));
    print(keepBroken(app));
  }
  process.exit(errors.length ? 1 : 0);
}
