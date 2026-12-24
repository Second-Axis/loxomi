// A short name for a shell command, such as "bun test", for notes that other agents and people read.
// It is put together from the words below only. So no argument, path, address or token can get into it,
// however the command is quoted.
const words = (list: string) => new Set(list.split(" "));
const PROGRAMS = words("ansible aws awk az brew bun bunx cargo cat clang claude cmake codesign codex cp curl deno diff docker " +
  "dotnet du esbuild eslint ffmpeg find gcc gcloud gh git go gradle grep gunzip gzip helm hdiutil java jest jq kubectl lm loxomi ls make " +
  "mongosh mvn mypy mysql next ninja node npm npx perl php pip pip3 playwright pnpm podman prettier psql pytest python python3 rake rg rm rsync " +
  "ruby ruff rustc scp sed shasum sleep sqlite3 ssh swift swiftc tail tar terraform tee tsc tsx turbo unzip uv vite vitest wait wget xcodebuild " +
  "xcodegen xcrun yarn zip");
/** The next words of a command that say what it does. */
const ACTIONS = words("add apply archive audit bench build bundle check checkout ci clean clone commit compose create deploy dev diff down " +
  "exec export fetch fmt format generate init install lint log logs merge plan prune publish pull push rebase restore run serve start status " +
  "stop submodule sync test tests typecheck up update upgrade view vet wait watch");
/** They only prepare a command. The next part of the line is the command. */
const SETUP = words("[ [[ alias cd declare done echo esac exit export false fi for local mkdir popd printf pushd pwd read return set shopt " +
  "source test touch trap true ulimit umask unset . :");
/** They run the command that follows them on the same line. */
const WRAPPERS = words("! { bash caffeinate command do elif else env exec gtimeout if nice nohup sh stdbuf sudo then time timeout until while zsh");
const ANY = "a command";

export function shellCommandName(command: unknown): string {
  if (Array.isArray(command)) command = command.join(" ");
  if (typeof command !== "string") return ANY;
  // Codex reports `/bin/zsh -lc '<command>'`.
  const line = (/^\s*\S*\b(?:ba|z)?sh\s+-\w*c\s+(['"])([\s\S]*)\1\s*$/.exec(command)?.[2] ?? command).slice(0, 10_000)
    .replace(/<<[\s\S]*/, "").replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "_").replace(/\\\n/g, " ").replace(/(^|\s)#.*/g, "$1");
  const names: string[] = [];
  for (const part of line.split(/&&|\|\||[;\n()]/)) {
    const [first, ...rest] = part.split("|")[0]!.trim().split(/\s+/);
    const all = [first ?? "", ...rest];
    let i = 0;
    while (i < all.length && (WRAPPERS.has(base(all[i]!)) || /^-|^\w+=|^\d+(?:\.\d+)?[smhd]?$/.test(all[i]!))) i++;
    const program = base(all[i] ?? "");
    if (!program || SETUP.has(program)) continue;
    const name = PROGRAMS.has(program) ? [program, ...all.slice(i + 1, i + 3).filter((w, at, next) => ACTIONS.has(w) && (at === 0 || ACTIONS.has(next[0]!)))].join(" ") : ANY;
    if (!names.includes(name)) names.push(name);
  }
  return names.length ? names.slice(0, 3).join(", then ") + (names.length > 3 ? ", then more" : "") : ANY;
}
const base = (word: string) => word.split("/").at(-1)!;
