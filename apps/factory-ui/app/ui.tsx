"use client";

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import Image from "next/image";
import {
  createTheme, Drawer, MantineProvider, Menu, Modal, Select, Tooltip, type MantineColorsTuple,
} from "@mantine/core";
import { Icon } from "@/components/icons";
import { cn } from "cn";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button as UIButton } from "@/components/ui/button";
import { Dialog as UIDialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip as UITooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

const neutral: MantineColorsTuple = [
  "#fafafa", "#f5f5f5", "#ebebeb", "#dedede", "#ababab",
  "#767676", "#626262", "#454545", "#303030", "#202020",
];

const theme = createTheme({
  primaryColor:"neutral", primaryShade:8, colors:{neutral, gray:neutral},
  defaultRadius:"md", respectReducedMotion:true, cursorType:"pointer",
  fontFamily:'-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  headings:{fontFamily:"inherit", fontWeight:"600"},
  components:{
    Menu: Menu.extend({defaultProps:{
      radius:"lg", shadow:"md", offset:6, loop:true, returnFocus:true, zIndex:350,
      classNames:{dropdown:"menuSurface", item:"menuItem", label:"menuLabel"},
    }}),
    Select: Select.extend({defaultProps:{
      allowDeselect:false, checkIconPosition:"right", withAlignedLabels:true,
      comboboxProps:{zIndex:350, shadow:"md", radius:"lg"},
      classNames:{dropdown:"menuSurface", option:"menuItem"},
    }}),
    Modal: Modal.extend({defaultProps:{
      centered:true, radius:"lg", padding:"lg", size:480, zIndex:300,
      closeButtonProps:{"aria-label":"Close"}, overlayProps:{backgroundOpacity:.22, blur:2},
      classNames:{content:"modal", title:"modalTitle"},
    }}),
    Drawer: Drawer.extend({defaultProps:{
      padding:0, withCloseButton:false, size:"min(320px, 94vw)", zIndex:200,
      overlayProps:{backgroundOpacity:.2}, classNames:{body:"drawerBody"},
    }}),
    Tooltip: Tooltip.extend({defaultProps:{openDelay:400, radius:"sm", zIndex:400, color:"neutral.8"}}),
  },
});

export function UIProvider({ children }:{ children:ReactNode }) {
  return <MantineProvider theme={theme} forceColorScheme="light">{children}</MantineProvider>;
}

export function LoxomiMark({ size = 48 }: { size?:number }) {
  return <Image src="/loxomi-l-black.png" alt="" width={size} height={size} loading="eager" draggable={false}/>;
}

// The wrappers below are shadcn parts (components/ui) that host app markup: call-site icons,
// labels and Mantine fields that globals.css styles. `data-app` keeps the board's scoped shadcn
// reset (app/tasks/board.css) off that markup, so app icon sizes and Mantine inputs stay as they are.

type ButtonProps = ComponentProps<"button"> & { kind?:"icon" | "primary" | "subtle" | "default" };

const variants = { icon:"ghost", primary:"default", subtle:"ghost", default:"outline" } as const;
// Icon buttons keep what globals.css gave Mantine's ActionIcon: muted ink, 38px touch targets on
// narrow screens, and the sidebar toggle (aria-controls=navigation) doesn't look pressed while open.
const iconButton = "text-muted-foreground max-[760px]:min-h-9.5 max-[760px]:min-w-9.5 "
  + "aria-[controls=navigation]:aria-expanded:bg-transparent aria-[controls=navigation]:aria-expanded:hover:bg-muted";

export function Button({ title, type="button", kind="default", className, ...props }:ButtonProps) {
  // Text buttons use the 36px size so they line up with .picker and the Mantine inputs beside them.
  const control = <UIButton data-app="" type={type} variant={variants[kind]} size={kind === "icon" ? "icon" : "lg"}
    className={cn("cursor-pointer", kind === "icon" && iconButton, className)} {...props}/>;
  if (!title) return control;
  return <TooltipProvider delayDuration={400}>
    <UITooltip>
      <TooltipTrigger asChild>{control}</TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </UITooltip>
  </TooltipProvider>;
}

// trigger: what the closed picker shows while this option is selected, in place of its icon and label.
type Choice = { value:string; label:string; description?:string; trigger?:ReactNode };

// Choosing the current value again changes nothing.
export function pickerSelect(current:string, next:string, onChange:(value:string)=>void) {
  if (next !== current) onChange(next);
}

export function Picker({ label, value, options, onChange, icon, className="", disabled, placeholder, side="bottom", align="start" }: {
  label:string; value:string; options:Choice[]; onChange:(value:string)=>void;
  icon?:ReactNode; className?:string; disabled?:boolean; placeholder?:string;
  side?:"top" | "bottom"; align?:"start" | "end";
}) {
  const selected = options.find(option => option.value === value);
  // Non-modal like the Mantine menu it replaces: no scroll lock, and an outside click acts at once.
  // menuSurface/menuItem/menuLabel keep it matching the Mantine Selects still on the same screens.
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild disabled={disabled}>
      <button data-app="" type="button" className={"picker cursor-pointer " + className} aria-label={label} disabled={disabled}>
        {selected?.trigger ?? <>{icon}<span>{selected?.label || value || placeholder}</span></>}<Icon name="choose" className="chevron"/>
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side={side} align={align} sideOffset={6} loop aria-label={label}
      className={cn("menuSurface", options.some(option => option.description) ? "w-72" : "w-56")}>
      <DropdownMenuLabel className="menuLabel">{label}</DropdownMenuLabel>
      {options.map(option => <DropdownMenuItem key={option.value} className="menuItem"
        aria-current={option.value === value} onSelect={() => pickerSelect(value, option.value, onChange)}>
        <span className="min-w-0 flex-1">
          {option.label}
          {option.description && <span className="mt-0.5 line-clamp-3 block text-xs text-muted-foreground">{option.description}</span>}
        </span>
        {option.value === value && <Icon name="confirm"/>}
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

type Outside = { detail:{ originalEvent:{ target:EventTarget | null } }; preventDefault():void };
const within = (target:EventTarget | null, selector:string) =>
  typeof (target as Element | null)?.closest === "function" && (target as Element).closest(selector) !== null;

// Mantine fields inside a dialog (a Select's options) portal out of it until they migrate.
// Using them isn't an outside click, and Escape in an open Select closes the Select first,
// the convention Mantine's own Modal followed (data-mantine-stop-propagation).
export const dialogGuards = {
  onInteractOutside(event:Outside) {
    if (within(event.detail.originalEvent.target, "[data-portal]")) event.preventDefault();
  },
  onEscapeKeyDown(event:{ target:EventTarget | null; preventDefault():void }) {
    if (within(event.target, '[data-mantine-stop-propagation="true"]')) event.preventDefault();
  },
};

export function Dialog({ title, close, children }:{ title:string; close:()=>void; children:ReactNode }) {
  // The host mounts dialogs on demand. Return focus even when a save unmounts the entire dialog.
  useEffect(() => {
    const opener = document.activeElement;
    return () => { if (opener instanceof HTMLElement) requestAnimationFrame(() => opener.focus()); };
  }, []);
  return <UIDialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent data-app="" className="modal max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-120" aria-describedby={undefined}
      onInteractOutside={dialogGuards.onInteractOutside} onEscapeKeyDown={dialogGuards.onEscapeKeyDown}>
      <DialogHeader className="pr-6"><DialogTitle>{title}</DialogTitle></DialogHeader>
      <div className="min-w-0">{children}</div>
    </DialogContent>
  </UIDialog>;
}

// Cancel only closes. The action closes, then confirms.
export function confirmHandlers(setOpened:(opened:boolean)=>void, onConfirm:()=>void) {
  return { cancel: () => setOpened(false), confirm: () => { setOpened(false); onConfirm(); } };
}

export function Confirm({ title, description, action, onConfirm, disabled, children }:{
  title:string; description:string; action:string; onConfirm:()=>void; disabled:boolean; children:ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  const { cancel, confirm } = confirmHandlers(setOpened, onConfirm);
  // AlertDialog focuses Cancel first.
  return <AlertDialog open={opened} onOpenChange={setOpened}>
    <AlertDialogTrigger asChild><Button disabled={disabled}>{children}</Button></AlertDialogTrigger>
    <AlertDialogContent className="modal">
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel size="lg" className="cursor-pointer" onClick={cancel}>Cancel</AlertDialogCancel>
        <AlertDialogAction size="lg" className="cursor-pointer" disabled={disabled} onClick={confirm}>{action}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

// Open shadcn overlays by their content part. Tooltips aren't listed: Radix dismisses a tooltip
// on Escape itself, and a hover tooltip must not hold the workspace's own Escape.
const radixOverlays = ["dialog", "alert-dialog", "sheet", "dropdown-menu", "popover", "select"]
  .map(part => `[data-slot="${part}-content"][data-state="open"]`);
// The Mantine-era selectors also match the wrappers' Radix content, which stays mounted with
// data-state="closed" during its exit animation. Closing content no longer owns Escape.
const overlays = ['.modal', '.menuSurface', '[role="menu"]', '[role="listbox"]']
  .map(selector => selector + ':not([data-state="closed"])').concat(radixOverlays).join(", ");

// A menu or dialog owns Escape before the workspace or the running turn. Radix overlays also mark
// the Escape they handle (preventDefault), which page.tsx and conversation.tsx check first.
export function overlayActive() {
  return !!document.querySelector(overlays);
}
