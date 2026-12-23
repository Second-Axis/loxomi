// #1266 (M1, for #772): no new Mantine. Every UI part is shadcn/ui (components/ui). Files that
// imported @mantine/ when the migration started are allowlisted until their screen moves; any other
// file under app/, lib/ or components/ that imports @mantine/ fails. An allowlisted file that no
// longer imports it only prints a note, so parallel migrations never conflict here: delete its line
// in a later change.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const allowlist = new Set([
  "app/composer.tsx",
  "app/conversation.tsx",
  "app/layout.tsx",
  "app/navigation.tsx",
  "app/page.tsx",
  "app/settings.tsx",
  "app/sidebar-queue.tsx",
  "app/timeline.tsx", // only Paper since #1675 (d638197) removed Accordion, Collapse and UnstyledButton
  "app/ui.tsx", // UIProvider's MantineProvider and theme stay until the provider removal (M8)
]);

// import … from, export … from, side-effect import, import(), require() and CSS @import.
const mantineImport = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|@import\s+(?:url\(\s*)?)["']@mantine\//;
const scanned = /\.(?:[cm]?[jt]sx?|css)$/;

export function check(files: Map<string, string>, allowed: Set<string>) {
  const importing = [...files].filter(([, text]) => mantineImport.test(text)).map(([path]) => path);
  return {
    violations: importing.filter(path => !allowed.has(path)).sort(),
    stale: [...allowed].filter(path => !importing.includes(path)).sort(),
  };
}

function tree(root: string) {
  const files = new Map<string, string>();
  for (const dir of ["app", "lib", "components"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !scanned.test(entry.name)) continue;
      const full = join(entry.parentPath, entry.name);
      files.set(relative(root, full).split(sep).join("/"), readFileSync(full, "utf8"));
    }
  }
  return files;
}

{
  // Mutation proof on synthetic files: every import form is caught outside the allowlist,
  // a mention that isn't an import is not, and a migrated allowlisted file is only a note.
  const forms = [
    'import { Button } from "@mantine/core";',
    "import {\n  Menu,\n  Modal,\n} from '@mantine/core';",
    'export { Popover } from "@mantine/core";',
    'import "@mantine/core/styles.layer.css";',
    'const { Select } = await import("@mantine/core");',
    'const hooks = require("@mantine/hooks");',
    '@import "@mantine/core/styles.css";',
    "@import url('@mantine/dates/styles.css');",
  ];
  for (const text of forms) {
    const result = check(new Map([["app/fresh.tsx", text], ["app/ui.tsx", 'import { createTheme } from "@mantine/core";']]), new Set(["app/ui.tsx"]));
    assert.deepEqual(result, { violations: ["app/fresh.tsx"], stale: [] }, text);
  }
  const quiet = check(new Map([["lib/notes.ts", "// Mantine's Select (@mantine/core) is migrated in M2."], ["app/ui.tsx", ""]]), new Set(["app/ui.tsx"]));
  assert.deepEqual(quiet, { violations: [], stale: ["app/ui.tsx"] }, "a mention isn't an import; a migrated file is only stale");
  console.log("PASS no-Mantine guard catches every import form outside the allowlist and only notes migrated files");
}

{
  const { violations, stale } = check(tree(join(import.meta.dir, "..")), allowlist);
  for (const path of stale) console.log(`NOTE ${path} no longer imports @mantine/; remove it from the allowlist in tests/no-mantine.test.ts`);
  assert.deepEqual(violations, [], "New Mantine usage. Use shadcn/ui from components/ui instead: " + violations.join(", "));
  console.log(`PASS no new Mantine: ${allowlist.size - stale.length} allowlisted files still import it, no other file under app/, lib/ or components/ does`);
}
