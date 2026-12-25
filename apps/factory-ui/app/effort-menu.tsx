"use client";

// One effort selector for both engines: High, XHigh, Max, Ultra Code. XHigh is the agents'
// default. The same menu serves an agent (GET /agents, PATCH /agents/:name/effort) and a supported plain chat
// (GET/POST /session/:id/effort, #1134); which one is decided by the host's `scope`, never by the UI.
// Built on shadcn DropdownMenu with a RadioGroup (Radix menuitemradio + aria-checked). No Mantine.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Act } from "../lib/client";
import type { Detail, Worker } from "../lib/protocol";
import {
  choices, currentLabel, defaultChoice, effortView, labels, lastTurnText, notAnAgent,
  type Choice, type EffortView,
} from "../lib/effort";

// The effort the host reports for this conversation: the agent's (directory) or the plain session's (detail),
// normalized by the bridge. Absent when the host reported neither.
export const EffortSource = createContext<{ view?: EffortView }>({});

// Which effort a conversation shows. An agent's stream uses the directory's view, even when it is missing
// (unsupported). Without a worker, only a plain-session view the host returned on detail is used; a failed
// directory lookup or a refused/failed session read leaves nothing, so the menu is disabled. Never inferred.
export function effortFor(worker: Worker | undefined, detail: Detail | undefined): EffortView | undefined {
  if (worker) return worker.effort ?? effortView(undefined);
  return detail?.effort;
}

export type Save =
  | { state: "idle" }
  | { state: "saving"; value: Choice }
  | { state: "saved"; value: Choice }
  | { state: "failed"; value: Choice; message: string };

export type MenuItem = { value: Choice; label: string; checked: boolean; disabled: boolean; hint?: string; saving: boolean };
export type MenuModel = {
  trigger: string; disabled: boolean; reason?: string; items: MenuItem[]; status?: string; detail?: string; lastTurn?: string;
};

// "(default)" marks the agents' Factory default only. A plain chat has no default level.
const marked = (value: Choice, defaultValue: Choice | null) => labels[value] + (value === defaultValue ? " (default)" : "");

// Everything the menu shows, from the host's view and the save in flight. Never claims a level the host hasn't confirmed.
export function effortMenuModel(view: EffortView, save: Save, locked = false): MenuModel {
  if (view.support === "none") return {
    trigger: "Reasoning effort", disabled: true, reason: view.reason,
    items: choices.map(value => ({ value, label: marked(value, view.scope === "agent" ? defaultChoice : null),
      checked: false, disabled: true, saving: false })),
  };
  // A legacy plain chat sends an earlier level (named in detail); it is never shown as unset.
  const current = currentLabel(view) ?? (view.scope === "session" && view.source === "legacy" ? "earlier setting" : undefined);
  const items = view.options.map(o => ({
    value: o.value,
    label: marked(o.value, view.defaultValue),
    checked: o.value === view.value,
    disabled: locked || !o.offered || save.state === "saving",
    hint: o.offered ? o.subtitle : o.reason,
    saving: save.state === "saving" && save.value === o.value,
  }));
  const status = save.state === "saving" ? "Saving " + labels[save.value] + "…"
    : save.state === "saved" ? "Saved: " + labels[save.value] + ". Applies from the next turn."
    : save.state === "failed" ? save.message
    : undefined;
  return {
    trigger: "Reasoning effort" + (current ? ": " + current : "") + (save.state === "saving" ? ", saving " + labels[save.value] : ""),
    disabled: locked, items, status,
    // An unset plain chat shows nothing: no level, no copy.
    detail: view.legacy ?? (view.value || view.scope === "session" ? undefined
      : "The host reported a level this control doesn't offer. Pick one to replace it."),
    lastTurn: lastTurnText(view.lastTurn),
  };
}

// The radio group and its status lines; rendered inside any DropdownMenuContent.
export function EffortChoices({ model, choose }: { model: MenuModel; choose: (value: Choice) => void }) {
  const checked = model.items.find(i => i.checked)?.value ?? "";
  return <>
    <DropdownMenuLabel>Reasoning effort · Claude Code and Codex</DropdownMenuLabel>
    {model.reason && <p className="px-1.5 py-1 text-xs text-muted-foreground" role="note">{model.reason}</p>}
    {model.detail && <p className="px-1.5 py-1 text-xs text-muted-foreground">{model.detail}</p>}
    {/* Saves run from each item's onSelect, so picking the checked item can pin a legacy or default level. */}
    <DropdownMenuRadioGroup value={checked}>
      {model.items.map(item =>
        <DropdownMenuRadioItem key={item.value} value={item.value} disabled={item.disabled} aria-busy={item.saving || undefined}
          // Keep the menu open so the save result is visible.
          onSelect={event => { event.preventDefault(); choose(item.value); }}>
          <span className="flex flex-col">
            <span>{item.label}</span>
            {item.saving && <small className="text-xs text-muted-foreground">Saving…</small>}
            {item.hint && <small className="text-xs text-muted-foreground">{item.hint}</small>}
          </span>
        </DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup>
    {(model.status || model.lastTurn) && <DropdownMenuSeparator/>}
    {model.status && <p className="px-1.5 py-1 text-xs text-muted-foreground" role="status" aria-live="polite">{model.status}</p>}
    {model.lastTurn && <p className="px-1.5 py-1 text-xs text-muted-foreground">{model.lastTurn}</p>}
  </>;
}

// The source a saved pick has: the agent's own choice, or this chat's.
const ownSource = (scope: "agent" | "session") => scope === "session" ? "session" : "agent";

// A pick writes unless it repeats the stored choice of the same scope. Re-picking the checked level on a
// legacy, default or host-started view pins it, which also retires the legacy note.
export function shouldWrite(view: EffortView, value: Choice) {
  return view.support === "choice" && !(value === view.value && view.source === ownSource(view.scope));
}

// One save: ask the host, then report only what it holds. A refusal keeps the old value selected.
export async function saveChoice(view: EffortView, value: Choice, act: Act): Promise<{ save: Save; reply?: EffortView }> {
  const before = view.support === "choice" ? view.value : null;
  // The route follows the scope the host gave this view. There is no fallback to the other one.
  const scope = view.support === "choice" ? view.scope : "agent";
  const result = await act({ op: scope === "session" ? "session-effort" : "effort-choice", value }) as { effort?: EffortView } | undefined;
  const reply = result?.effort;
  // A reply for another scope is never this save's confirmation, nor shown in its place.
  const after = reply?.support === "choice" && reply.scope === scope ? reply : undefined;
  // Saved means the host now stores this level as this scope's own choice.
  if (after?.support === "choice" && after.value === value && after.source === ownSource(scope)) return { save: { state: "saved", value }, reply: after };
  const kept = (after?.support === "choice" ? after.value : before) ?? null;
  return {
    save: { state: "failed", value, message: (kept === value
      ? labels[value] + " wasn't saved as " + (scope === "session" ? "this chat's" : "this agent's") + " level."
      : "Effort wasn't changed to " + labels[value] + "." + (kept ? " It stays " + labels[kept] + "." : ""))
      + (result ? "" : " The host's message is shown above the composer.") },
    ...(after ? { reply: after } : {}),
  };
}

export function EffortMenu({ disabled, act }: { disabled: boolean; act: Act }) {
  const { view: hostView } = useContext(EffortSource);
  const host: EffortView = hostView ?? { support: "none", reason: notAnAgent };
  const [save, setSave] = useState<Save>({ state: "idle" });
  // The host's reply to a save, shown until the directory catches up with it.
  const [reply, setReply] = useState<EffortView>();
  const latest = useRef(0);
  const hostKey = JSON.stringify(host);
  useEffect(() => { setReply(undefined); }, [hostKey]);
  const view = reply ?? host;
  const model = effortMenuModel(view, save, disabled);
  const choose = async (value: Choice) => {
    if (!shouldWrite(view, value)) return;
    const id = ++latest.current;
    setSave({ state: "saving", value });
    const outcome = await saveChoice(view, value, act);
    if (id !== latest.current) return;
    if (outcome.reply) setReply(outcome.reply);
    setSave(outcome.save);
  };
  // Non-modal like the Picker beside it: the menu stays open after a pick, and one click into the message box closes it and
  // puts the cursor there. A modal menu took that click and gave the keys to this button, where they picked again (task 1445).
  return <DropdownMenu modal={false} onOpenChange={open => { if (open && save.state !== "saving") setSave({ state: "idle" }); }}>
    <DropdownMenuTrigger asChild disabled={disabled}>
      <button type="button" className="picker effort" aria-label={model.trigger} title={model.reason}>
        <Icon name="effort"/><span>Effort</span><Icon name="choose" className="chevron"/>
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" side="top" className="w-72">
      <EffortChoices model={model} choose={choose}/>
    </DropdownMenuContent>
  </DropdownMenu>;
}
