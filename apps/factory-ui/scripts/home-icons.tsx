// LM.app's start page has no React. This writes the icons it uses from the one table (components/icons.tsx) to
// apps/desktop/src/home/icons.ts. Run it after a change to the table: bun scripts/home-icons.tsx
// tests/icons.test.tsx fails when the written file is out of date.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Icon, icons, type IconName } from "../components/icons";

export const homeIcons = ["add", "connectMachine", "copy", "disconnectMachine", "folder", "install", "machine", "remove", "rename", "retry",
  "settings", "stopsSetup", "teammates", "thisComputer", "warning"] as const satisfies readonly IconName[];
export const homeFile = join(import.meta.dir, "../../desktop/src/home/icons.ts");

export function homeSource() {
  const line = (name:IconName) => {
    // Masks need an id that is the same on every run.
    const inside = renderToStaticMarkup(<Icon name={name}/>).replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "")
      .replace(/_R_\w*?_(?=["')])/g, "lm-" + name);
    const { ios, tone } = icons[name] as { ios:string; tone?:string };
    return "  // iPhone: " + ios + "\n  " + name + ": { " + (tone ? 'tone: "' + tone + '", ' : "") + "shape: " + JSON.stringify(inside) + " },";
  };
  return `// Written by apps/factory-ui/scripts/home-icons.tsx from the icon table in apps/factory-ui/components/icons.tsx.
// Don't edit it: change the table and run the script. Lucide icons (ISC) and LM's own in the same style.
export const ICONS = {
${homeIcons.map(line).join("\n")}
} satisfies Record<string, { tone?: "attention" | "ok" | "bad"; shape: string }>;
export type IconName = keyof typeof ICONS;
`;
}

if (import.meta.main) writeFileSync(homeFile, homeSource());
