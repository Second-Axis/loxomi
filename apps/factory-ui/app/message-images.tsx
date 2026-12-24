"use client";

import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { rpc, type Act } from "../lib/client";
import type { ImageMeta } from "../lib/protocol";

// The images of a sent message (task 532). The transcript lists them by id; each picture is read once, through the
// chat's own access, and kept for this page. One the host no longer has says so instead of showing a broken image.

type Picture = { url: string } | { gone: true };
const HELD = 60;   // pictures kept in memory; the oldest go first and are read again when shown
const held = new Map<string, Picture>();
function hold(key: string, picture: Picture) {
  held.delete(key);
  held.set(key, picture);
  for (const oldest of held.keys()) { if (held.size <= HELD) break; held.delete(oldest); }
  return picture;
}
async function read(scope: Act["scope"], id: string): Promise<Picture> {
  try {
    const r = await rpc<{ mediaType?: string; data?: string }>({ ...scope, op: "detail", image: id });
    return r?.data && r.mediaType ? { url: "data:" + r.mediaType + ";base64," + r.data } : { gone: true };
  } catch (e) {
    if ([404, 410].includes((e as { status?: number }).status ?? 0)) return { gone: true };
    throw e;
  }
}

function MessageImage({ image, scope, label }: { image: ImageMeta; scope: Act["scope"]; label: string }) {
  const key = image.id ? JSON.stringify([scope?.project, scope?.session, image.id]) : "";
  const [picture, setPicture] = useState<Picture | "failed" | undefined>(() => key ? held.get(key) : { gone: true });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key || !image.id || held.has(key)) return;
    let shown = true;
    read(scope, image.id).then(p => { hold(key, p); if (shown) setPicture(p); }, () => { if (shown) setPicture("failed"); });
    return () => { shown = false; };
    // scope is a new object on every render; key says when it is another chat's.
  }, [key, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  if (picture === "failed") return <Button variant="outline" size="sm" onClick={() => { setPicture(undefined); setAttempt(n => n + 1); }}>
    <Icon name="retry"/> Load image</Button>;
  if (picture && "url" in picture)
    // eslint-disable-next-line @next/next/no-img-element -- local data: bytes the host returned, never a remote address
    return <img src={picture.url} alt={label} className="block max-h-80 max-w-full rounded-xl border border-border object-contain"/>;
  if (picture) return <span className="flex items-center gap-2 rounded-xl border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
    <Icon name="imageMissing" className="size-4"/> Image not saved</span>;
  return <span role="img" aria-label={label + ", loading"} className="block size-32 animate-pulse rounded-xl bg-muted motion-reduce:animate-none"/>;
}

export function MessageImages({ images, scope, className }: { images?: ImageMeta[]; scope: Act["scope"]; className?: string }) {
  if (!images?.length) return null;
  return <ul className={cn("m-0 flex list-none flex-wrap gap-2 p-0", className)} aria-label="Attached images">
    {images.map((image, i) => <li key={image.id ?? i} className="max-w-full">
      <MessageImage image={image} scope={scope} label={images.length === 1 ? "Attached image" : "Attached image " + (i + 1) + " of " + images.length}/>
    </li>)}
  </ul>;
}
