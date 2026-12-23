// #1886 r20/r36: the hosted owner's "This browser" row (app/hosted-session.tsx) never renders in the
// local app: lib/transport has no account there. Settings mounts it once, at the top of its content,
// so it shows in every Settings state in the hosted app (proven on the built bundle by
// packages/remote/test/hosted-signout.test.ts). Static render only; synthetic fixtures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { account, hosted } from "../lib/client";
import HostedSession from "../app/hosted-session";
import Settings from "../app/settings";
import { UIProvider } from "../app/ui";

function test(name: string, check: () => void) {
  check();
  console.log("PASS", name);
}
const app = (file: string) => readFileSync(join(import.meta.dir, "..", "app", file), "utf8");

test("locally there's no hosted account, so the row renders nothing", () => {
  assert.equal(hosted, false);
  assert.equal(account, null);
  assert.equal(renderToStaticMarkup(<HostedSession/>), "");
});

test("local Settings is unchanged: no This browser row, no Sign out", () => {
  const html = renderToStaticMarkup(<UIProvider><Settings project="p1" workspace="Fixture workspace"/></UIProvider>);
  assert.match(html, /Loading Factory/);
  assert.doesNotMatch(html, /This browser|Signed in as|Sign out/);
});

test("Settings mounts it once, first in its content, so it shows loaded, Blocked or offline", () => {
  const src = app("settings.tsx");
  assert.equal(src.match(/from "\.\/hosted-session"/g)?.length, 1);
  assert.equal(src.match(/<HostedSession\/>/g)?.length, 1);
  assert.match(src, /return <div className="resources"><HostedSession\/>\{body\}<\/div>;/);
});

test("the row is shadcn: components/ui Button only, no Mantine", () => {
  const src = app("hosted-session.tsx");
  assert.match(src, /from "@\/components\/ui\/button"/);
  assert.doesNotMatch(src, /@mantine\//);
  assert.match(src, /onClick=\{account\.signOut\}/);
});
