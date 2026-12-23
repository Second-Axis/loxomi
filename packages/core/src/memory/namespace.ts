// Namespace reachability + redaction (DESIGN.md §8.1).
// Privacy is enforced HERE, inside retrieval — never only at a list view.

import type { MemoryRecord, Namespace, Principal } from "../types";

export interface Viewer {
  principal: Principal;
  org: string;
  namespaces: string[];
  /** Project scope of the current session, if any. */
  project?: string;
}

export function isOrgScoped(ns: Namespace): boolean {
  return ns.user === undefined;
}

/** Can this viewer's queries reach this record's namespace at all? */
export function canReach(viewer: Viewer, ns: Namespace): boolean {
  if (ns.org !== viewer.org) return false;
  if (ns.user !== undefined) {
    // Personal memory: only its owner reaches it. Ever.
    if (viewer.principal.kind !== "user" || ns.user !== viewer.principal.id) return false;
  } else if (ns.namespace !== undefined) {
    if (!viewer.namespaces.includes(ns.namespace)) return false;
  }
  if (ns.project !== undefined && viewer.project !== undefined && ns.project !== viewer.project) {
    return false;
  }
  return true;
}

export interface RedactedMemory {
  id: string;
  memoryType: MemoryRecord["memoryType"];
  subject: string;
  namespace: Namespace;
  contentChars: number;
  provenance: { kind: string; tool: string }; // label/ref/url stripped — they leak content
  redacted: true;
}

export type ViewableMemory = MemoryRecord | RedactedMemory;

/**
 * Under private org visibility, a teammate sees that another member's org
 * memory EXISTS (type, subject, size, source logo) but not its text.
 */
export function redactForViewer(
  record: MemoryRecord,
  viewer: Viewer,
  orgVisibility: "namespace" | "private",
): ViewableMemory {
  if (!isOrgScoped(record.namespace)) return record;
  if (orgVisibility === "namespace") return record;
  const authoredBySelf =
    record.author.kind === "user" &&
    viewer.principal.kind === "user" &&
    record.author.id === viewer.principal.id;
  if (authoredBySelf) return record;
  return {
    id: record.id,
    memoryType: record.memoryType,
    subject: record.subject,
    namespace: record.namespace,
    contentChars: record.content.length,
    provenance: { kind: record.provenance.kind, tool: record.provenance.tool },
    redacted: true,
  };
}

export function isRedacted(m: ViewableMemory): m is RedactedMemory {
  return (m as RedactedMemory).redacted === true;
}
