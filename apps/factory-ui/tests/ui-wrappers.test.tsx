// #1266 (M1): app/ui.tsx's Button, Picker, Dialog and Confirm are shadcn parts (components/ui) with
// the same exported API. There is no DOM here: Radix portals render nothing under renderToStaticMarkup,
// so the portals are inlined and a part's Root can be forced open per case. Keyboard paths, focus
// return and live overlay detection need a DOM and are not covered. Synthetic fixtures only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "bun:test";
import type { ComponentType, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

async function test(name: string, check: () => void | Promise<void>) {
  await check();
  console.log("PASS", name);
}

const radix = await import("radix-ui");
const opened = new Set<string>();
const Inline = ({ children }: { children?: ReactNode }) => <>{children}</>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const forceable = (part: string, Root: ComponentType<any>) => (props: object) =>
  <Root {...props} {...(opened.has(part) ? { open: true } : {})}/>;
mock.module("radix-ui", () => ({
  ...radix,
  DropdownMenu: { ...radix.DropdownMenu, Root: forceable("menu", radix.DropdownMenu.Root), Portal: Inline },
  Dialog: { ...radix.Dialog, Portal: Inline },
  AlertDialog: { ...radix.AlertDialog, Root: forceable("alert", radix.AlertDialog.Root), Portal: Inline },
  Tooltip: { ...radix.Tooltip, Root: forceable("tooltip", radix.Tooltip.Root), Portal: Inline },
}));
const { Button, Picker, Dialog, Confirm, overlayActive, pickerSelect, confirmHandlers, dialogGuards } = await import("../app/ui");

function render(node: ReactNode, ...open: string[]) {
  opened.clear();
  for (const part of open) opened.add(part);
  try { return renderToStaticMarkup(<>{node}</>); } finally { opened.clear(); }
}
const tags = (html: string, tag = "button") => html.match(new RegExp(`<${tag}\\b[^>]*>`, "g")) ?? [];
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
const classes = (tag: string) => (attr(tag, "class") ?? "").split(/\s+/);
const slot = (html: string, name: string, tag = "div") => tags(html, tag).filter(t => attr(t, "data-slot") === name);
const disabled = /\sdisabled(=""|[\s>])/;
const source = readFileSync(join(import.meta.dir, "../app/ui.tsx"), "utf8");
const choices = [
  { value: "all", label: "All" },
  { value: "compact", label: "Compact", description: "Group tool calls and show decisions" },
];

await test("Button kinds map to shadcn variants and sizes; className and every prop pass through", () => {
  const kinds = { icon: ["ghost", "icon"], primary: ["default", "lg"], subtle: ["ghost", "lg"], default: ["outline", "lg"] } as const;
  for (const [kind, [variant, size]] of Object.entries(kinds)) {
    const [tag] = tags(render(<Button kind={kind as keyof typeof kinds} className="send" aria-label="Send message"
      aria-controls="details" aria-current="page" onClick={() => {}}>x</Button>));
    assert.equal(attr(tag!, "data-slot"), "button", kind);
    assert.equal(attr(tag!, "data-variant"), variant, kind);
    assert.equal(attr(tag!, "data-size"), size, kind);
    assert.equal(attr(tag!, "type"), "button", kind + ": type defaults to button");
    assert.ok(classes(tag!).includes("send") && classes(tag!).includes("cursor-pointer"), kind + ": call-site class kept");
    assert.equal(attr(tag!, "data-app"), "", kind + ": app markup inside, so the board reset stays off it");
    for (const [name, value] of [["aria-label", "Send message"], ["aria-controls", "details"], ["aria-current", "page"]])
      assert.equal(attr(tag!, name!), value, kind + " " + name);
    assert.doesNotMatch(tag!, disabled);
  }
  const [plain] = tags(render(<Button>Save</Button>));
  assert.equal(attr(plain!, "data-variant"), "outline", "kind defaults to default → outline");
  assert.equal(attr(tags(render(<Button type="submit" kind="primary">Save</Button>))[0]!, "type"), "submit");
  assert.match(tags(render(<Button disabled>Save</Button>))[0]!, disabled);
  // Children sit directly in the button: no Mantine label span any more.
  assert.match(render(<Button><svg className="lucide"/> Retry</Button>), /<\/svg> Retry<\/button>$/);
  const [icon] = tags(render(<Button kind="icon" aria-label="Close sidebar" aria-controls="navigation" aria-expanded="true">x</Button>));
  for (const name of ["text-muted-foreground", "max-[760px]:min-h-9.5", "max-[760px]:min-w-9.5",
    "aria-[controls=navigation]:aria-expanded:bg-transparent", "aria-[controls=navigation]:aria-expanded:hover:bg-muted"])
    assert.ok(classes(icon!).includes(name), "icon button: " + name);
  assert.ok(!classes(plain!).includes("text-muted-foreground"), "text buttons keep ink");
});

await test("Button title is a shadcn Tooltip: closed trigger at rest, the title in its content when open", () => {
  const rest = render(<Button kind="icon" title="Send (Enter)" aria-label="Send message">x</Button>);
  const [trigger] = tags(rest);
  assert.equal(attr(trigger!, "data-slot"), "tooltip-trigger");
  assert.equal(attr(trigger!, "data-state"), "closed");
  assert.equal(attr(trigger!, "data-variant"), "ghost");
  assert.equal(attr(trigger!, "data-app"), "");
  assert.doesNotMatch(rest, /\stitle=|role="tooltip"|Send \(Enter\)/, "no native title, nothing shown at rest");
  const shown = render(<Button kind="icon" title="Send (Enter)" aria-label="Send message">x</Button>, "tooltip");
  const [content] = slot(shown, "tooltip-content");
  assert.ok(content, "tooltip content renders when open");
  assert.equal(attr(content!, "role"), "tooltip");
  assert.match(shown, /data-slot="tooltip-content"[^>]*>Send \(Enter\)/);
  assert.equal(attr(tags(shown)[0]!, "aria-describedby"), attr(content!, "id"), "the trigger is described by the tooltip");
  assert.doesNotMatch(render(<Button>Save</Button>), /tooltip/, "no title, no tooltip");
});

await test("Picker trigger keeps the .picker button: aria-label, current label, chevron, menu popup, closed at rest", () => {
  const html = render(<Picker label="Workspace" value="compact" onChange={() => {}} className="branch"
    icon={<svg className="lucide folder"/>} options={choices}/>);
  const [trigger] = tags(html);
  for (const name of ["picker", "branch"]) assert.ok(classes(trigger!).includes(name), name);
  assert.equal(attr(trigger!, "aria-label"), "Workspace");
  assert.equal(attr(trigger!, "aria-haspopup"), "menu");
  assert.equal(attr(trigger!, "aria-expanded"), "false");
  assert.equal(attr(trigger!, "data-state"), "closed");
  assert.equal(attr(trigger!, "type"), "button");
  assert.equal(attr(trigger!, "data-app"), "");
  assert.match(html, /<svg class="lucide folder"><\/svg><span>Compact<\/span><svg[^>]*class="[^"]*\bchevron\b/);
  assert.doesNotMatch(html, /role="menu"/, "closed at rest");
  assert.match(render(<Picker label="Model" value="" placeholder="Choose" onChange={() => {}} options={choices}/>), /<span>Choose<\/span>/);
  assert.match(render(<Picker label="Model" value="gone" onChange={() => {}} options={choices}/>), /<span>gone<\/span>/);
  assert.match(tags(render(<Picker label="Model" value="all" disabled onChange={() => {}} options={choices}/>))[0]!, disabled);
});

await test("Picker open: label, one item per option, aria-current and Check on the selected one, clamped muted descriptions, widths and placement", () => {
  const html = render(<Picker label="Activity view" value="compact" side="top" align="end" onChange={() => {}} options={choices}/>, "menu");
  const [content] = slot(html, "dropdown-menu-content");
  assert.ok(content, "menu content renders when open");
  assert.equal(attr(content!, "role"), "menu");
  assert.equal(attr(content!, "aria-label"), "Activity view");
  assert.equal(attr(content!, "data-state"), "open");
  assert.equal(attr(content!, "data-side"), "top");
  assert.equal(attr(content!, "data-align"), "end");
  assert.ok(classes(content!).includes("menuSurface") && classes(content!).includes("w-72") && !classes(content!).includes("w-56"),
    "288px with descriptions");
  assert.match(html, /data-slot="dropdown-menu-label" class="[^"]*\bmenuLabel\b[^"]*">Activity view</);
  const items = [...html.matchAll(/<div role="menuitem"([^>]*)>(.*?)<\/div>/g)];
  assert.deepEqual(items.map(m => m[2]!.replace(/<[^>]+>/g, "")), ["All", "CompactGroup tool calls and show decisions"]);
  assert.deepEqual(items.map(m => attr(m[1]!, "aria-current")), ["false", "true"]);
  assert.deepEqual(items.map(m => /lucide-check/.test(m[2]!)), [false, true], "Check only on the selected item");
  assert.ok(items.every(m => / class="[^"]*\bmenuItem\b/.test(m[1]!)));
  const description = items[1]![2]!.match(/<span class="([^"]*)">Group tool calls/)?.[1]?.split(" ") ?? [];
  assert.ok(description.includes("line-clamp-3") && description.includes("text-muted-foreground") && description.includes("text-xs"));
  const narrow = render(<Picker label="Workspace" value="a" onChange={() => {}} options={[{ value: "a", label: "Factory" }]}/>, "menu");
  const [plain] = slot(narrow, "dropdown-menu-content");
  assert.ok(classes(plain!).includes("w-56") && !classes(plain!).includes("w-72"), "224px without descriptions");
  assert.equal(attr(plain!, "data-side"), "bottom");
  assert.equal(attr(plain!, "data-align"), "start");
});

await test("Picker selection fires onChange only for a different value", () => {
  const calls: string[] = [];
  pickerSelect("compact", "compact", value => calls.push(value));
  assert.deepEqual(calls, [], "same value: no onChange");
  pickerSelect("compact", "all", value => calls.push(value));
  assert.deepEqual(calls, ["all"]);
  assert.match(source, /onSelect=\{\(\) => pickerSelect\(value, option\.value, onChange\)\}/, "items select through it");
});

await test("Dialog is a shadcn Dialog, always open: title, a Close button, app content kept clear of the board reset", () => {
  const html = render(<Dialog title="Add a local project" close={() => {}}><form><input name="path"/></form></Dialog>);
  const [content] = slot(html, "dialog-content");
  assert.ok(content, "open without a trigger");
  assert.equal(attr(content!, "role"), "dialog");
  assert.equal(attr(content!, "data-state"), "open");
  assert.equal(attr(content!, "data-app"), "");
  assert.ok(classes(content!).includes("modal") && classes(content!).includes("sm:max-w-120"), ".modal hooks and the 480px width");
  assert.equal(slot(html, "dialog-overlay").length, 1);
  assert.match(html, /<h2 [^>]*data-slot="dialog-title"[^>]*>Add a local project<\/h2>/);
  assert.match(html, /<div class="min-w-0"><form><input name="path"\/><\/form><\/div>/, "children in one block, as in the Mantine body");
  const [closer] = slot(html, "dialog-close", "button");
  assert.ok(closer, "close button");
  assert.match(html, /data-slot="dialog-close"[^>]*>(?:(?!<\/button>).)*<span class="sr-only">Close<\/span><\/button>/, "named Close");
  assert.match(source, /<UIDialog open onOpenChange=\{open => \{ if \(!open\) close\(\); \}\}>/, "dismissal calls close");
  assert.ok(source.includes(`  useEffect(() => {
    const opener = document.activeElement;
    return () => { if (opener instanceof HTMLElement) requestAnimationFrame(() => opener.focus()); };
  }, []);`), "focus-return effect kept exactly");
});

await test("Dialog guards: Mantine portals aren't outside, and Escape in an open Mantine Select stays with the Select", () => {
  const element = (...matches: string[]) => ({ closest: (selector: string) => matches.includes(selector) ? {} : null });
  let prevented = 0;
  const outside = (target: unknown) => ({ detail: { originalEvent: { target: target as EventTarget } }, preventDefault() { prevented++; } });
  dialogGuards.onInteractOutside(outside(element("[data-portal]")));
  assert.equal(prevented, 1, "a click in a Select's options keeps the dialog");
  dialogGuards.onInteractOutside(outside(element()));
  dialogGuards.onInteractOutside(outside(null));
  assert.equal(prevented, 1, "anything else outside dismisses");
  const escape = (target: unknown) => ({ target: target as EventTarget, preventDefault() { prevented++; } });
  dialogGuards.onEscapeKeyDown(escape(element('[data-mantine-stop-propagation="true"]')));
  assert.equal(prevented, 2, "an open Select takes Escape first");
  dialogGuards.onEscapeKeyDown(escape(element()));
  assert.equal(prevented, 2, "otherwise Escape closes the dialog");
  assert.match(source, /onInteractOutside=\{dialogGuards\.onInteractOutside\} onEscapeKeyDown=\{dialogGuards\.onEscapeKeyDown\}/);
});

await test("Confirm: the app Button triggers a shadcn AlertDialog; disabled blocks it", () => {
  const confirm = (off: boolean, ...open: string[]) => render(<Confirm title="Remove Kabir?" description="They lose access to this Factory."
    action="Remove teammate" disabled={off} onConfirm={() => {}}><svg className="lucide"/> Remove</Confirm>, ...open);
  const rest = confirm(false);
  const [trigger] = tags(rest);
  assert.equal(attr(trigger!, "data-slot"), "alert-dialog-trigger");
  assert.equal(attr(trigger!, "aria-haspopup"), "dialog");
  assert.equal(attr(trigger!, "aria-expanded"), "false");
  assert.equal(attr(trigger!, "data-variant"), "outline");
  assert.equal(attr(trigger!, "data-app"), "");
  assert.doesNotMatch(trigger!, disabled);
  assert.match(rest, /<\/svg> Remove<\/button>$/);
  assert.doesNotMatch(rest, /alertdialog/, "closed at rest");
  assert.match(tags(confirm(true))[0]!, disabled, "disabled trigger can't open it");

  const open = confirm(false, "alert");
  const [content] = slot(open, "alert-dialog-content");
  assert.equal(attr(content!, "role"), "alertdialog");
  assert.ok(classes(content!).includes("modal"));
  assert.match(open, /data-slot="alert-dialog-title"[^>]*>Remove Kabir\?<\/h2>/);
  assert.match(open, /data-slot="alert-dialog-description"[^>]*>They lose access to this Factory\.<\/p>/);
  const footer = open.slice(open.indexOf('data-slot="alert-dialog-footer"'));
  const buttons = tags(footer);
  assert.deepEqual(buttons.map(b => attr(b, "data-slot")), ["alert-dialog-cancel", "alert-dialog-action"], "Cancel first, then the action");
  assert.deepEqual(buttons.map(b => attr(b, "data-variant")), ["outline", "default"]);
  assert.match(footer, />Cancel<\/button><button[^>]*>Remove teammate<\/button>/);
  assert.ok(buttons.every(b => !disabled.test(b)));
  const held = tags(confirm(true, "alert").slice(confirm(true, "alert").indexOf('data-slot="alert-dialog-footer"')));
  assert.deepEqual(held.map(b => disabled.test(b)), [false, true], "disabled holds the action, never Cancel");
});

await test("Confirm handlers: Cancel closes without confirming; the action closes, then confirms once", () => {
  const log: string[] = [];
  const { cancel, confirm } = confirmHandlers(open => log.push("open:" + open), () => log.push("confirm"));
  cancel();
  assert.deepEqual(log, ["open:false"]);
  confirm();
  assert.deepEqual(log, ["open:false", "open:false", "confirm"]);
  assert.match(source, /<AlertDialogCancel [^>]*onClick=\{cancel\}>Cancel<\/AlertDialogCancel>/);
  assert.match(source, /<AlertDialogAction [^>]*disabled=\{disabled\} onClick=\{confirm\}>\{action\}<\/AlertDialogAction>/);
});

await test("overlayActive asks for open Radix content and the Mantine selectors, and reports the answer", () => {
  const asked: string[] = [];
  let found: object | null = null;
  const global = globalThis as { document?: unknown };
  global.document = { querySelector(selector: string) { asked.push(selector); return found; } };
  try {
    assert.equal(overlayActive(), false);
    found = {};
    assert.equal(overlayActive(), true);
  } finally {
    delete global.document;
  }
  const radixParts = ["dialog", "alert-dialog", "sheet", "dropdown-menu", "popover", "select"];
  const expected = [...[".modal", ".menuSurface", '[role="menu"]', '[role="listbox"]'].map(s => s + ':not([data-state="closed"])'),
    ...radixParts.map(part => `[data-slot="${part}-content"][data-state="open"]`)];
  assert.deepEqual(asked[0]!.split(/,\s*/).sort(), expected.sort());
  assert.doesNotMatch(asked[0]!, /tooltip/, "a hover tooltip doesn't hold the workspace's Escape");
  // The attribute pairs it asks for are what the open parts render, and closed parts render none.
  const open = render(<>
    <Picker label="View" value="all" onChange={() => {}} options={choices}/>
    <Dialog title="Start a branch" close={() => {}}>Body</Dialog>
    <Confirm title="Merge?" description="Merges it." action="Merge" disabled={false} onConfirm={() => {}}>Merge</Confirm>
  </>, "menu", "alert");
  for (const part of ["dropdown-menu", "dialog", "alert-dialog"])
    assert.equal(slot(open, part + "-content").filter(t => attr(t, "data-state") === "open").length, 1, part);
  const closed = render(<>
    <Picker label="View" value="all" onChange={() => {}} options={choices}/>
    <Confirm title="Merge?" description="Merges it." action="Merge" disabled={false} onConfirm={() => {}}>Merge</Confirm>
  </>);
  assert.doesNotMatch(closed, /-content"|role="menu"/);
});

await test("ui.tsx renders only shadcn parts; Mantine stays for UIProvider's theme", () => {
  const mantine = source.match(/import \{([^}]*)\} from "@mantine\/core"/)![1]!.split(",").map(s => s.trim()).filter(Boolean);
  assert.deepEqual(mantine.sort(), ["Drawer", "MantineProvider", "Menu", "Modal", "Select", "Tooltip", "createTheme", "type MantineColorsTuple"].sort());
  const wrappers = source.slice(source.indexOf("export function LoxomiMark"));
  assert.doesNotMatch(wrappers, /<(?:Menu|Modal|Tooltip|Select|Drawer|MantineProvider|ActionIcon|UnstyledButton|Group|Text)\b/);
  assert.doesNotMatch(wrappers, /\b(?:Menu|Modal|Tooltip|Select|Drawer)\.(?!extend)/);
  const parts = [...source.matchAll(/from "@\/components\/ui\/([a-z-]+)"/g)].map(m => m[1]).sort();
  assert.deepEqual(parts, ["alert-dialog", "button", "dialog", "dropdown-menu", "tooltip"]);
});

await test("board.css stacks shadcn overlays beside Mantine, keeps the reset off app markup and scans ui.tsx", () => {
  const css = readFileSync(join(import.meta.dir, "../app/tasks/board.css"), "utf8");
  assert.match(css, /@source "\.\.\/ui\.tsx";/);
  assert.match(css, /\[data-slot=dialog-overlay\][^{]*\[data-slot=alert-dialog-content\][^{]*\) \{ z-index: 300 \}/);
  assert.match(css, /\[data-slot=dropdown-menu-content\][^{]*\[data-slot=select-content\]\) \{ z-index: 350 \}/);
  assert.match(css, /\[data-slot=tooltip-content\] \{ z-index: 400 \}/);
  assert.match(css, /body > \[data-portal\] \{ pointer-events: auto \}/);
  assert.equal(css.match(/\[data-slot\]:not\(\[data-app\]\)\)/g)?.length, 11, "every descendant reset rule stops at data-app");
  assert.equal(css.match(/\[data-slot\]:not\(:where\(\[data-app\]\)\)\)/g)?.length, 2, "so do the heading and icon rollbacks");
});

// Task 171: "Open Claude sign-in" (a Button rendered as a link) showed ink on ink. globals.css set `a { color:inherit }`
// without a layer, which beat every Tailwind utility, text-primary-foreground included. The link default now sits in
// the base layer, under the utilities; Mantine's layer comes first, so it still overrides Mantine. A link that is a
// shadcn part loses the UA underline the way preflight would remove it.
await test("the link default is layered under Tailwind's utilities, and a shadcn link has no UA underline", () => {
  const globals = readFileSync(join(import.meta.dir, "../app/globals.css"), "utf8");
  const board = readFileSync(join(import.meta.dir, "../app/tasks/board.css"), "utf8");
  const unlayered = globals.replace(/@layer base \{[^{}]*\{[^{}]*\}\s*\}/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(unlayered, /(^|\})\s*a\s*\{/m, "no unlayered rule for every link");
  assert.match(globals, /@layer base \{ a \{ color:inherit; text-underline-offset:3px \} \}/);
  assert.match(board, /@layer theme, base, components, utilities;/, "base stays under utilities");
  assert.match(board, /@layer base \{[\s\S]*:where\(a\[data-slot\]\) \{ text-decoration: inherit \}[\s\S]*?\n\}/);
});
