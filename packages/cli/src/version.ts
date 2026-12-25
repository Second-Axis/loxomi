// The installed version. LM.app and the npm package always share it. The launchers run this file by itself for
// `lm --version`: main.ts would load all of LM, and Bun would write a cache of it to the home folder.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const VERSION = ["--version", "-v"];
export const version = () => JSON.parse(readFileSync(join(import.meta.dir, "../../../apps/desktop/package.json"), "utf8")).version as string;

if (import.meta.main) console.log(version());
