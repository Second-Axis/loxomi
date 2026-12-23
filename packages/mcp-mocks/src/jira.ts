#!/usr/bin/env bun
// Mock Jira MCP server: one project (LOX), a handful of seeded issues,
// create/transition mutate in-memory state.

import { serveMcp, type MockTool } from "./framework";

type Status = "todo" | "in-progress" | "done";

interface Issue {
  key: string;
  summary: string;
  status: Status;
  assignee: string | null;
  description: string;
}

let nextIssue = 5;
const issues: Issue[] = [
  {
    key: "LOX-1",
    summary: "Approval routing drops when owner is offline",
    status: "in-progress",
    assignee: "aakash",
    description: "Approvals should park durably and resolve when the owner returns, on any device.",
  },
  {
    key: "LOX-2",
    summary: "Onboarding flow: invite link expiry unclear",
    status: "todo",
    assignee: "kabir",
    description: "Users don't realize invite links expire in 15 minutes. Surface it in the UI.",
  },
  {
    key: "LOX-3",
    summary: "Memory card exceeds budget on long sessions",
    status: "todo",
    assignee: null,
    description: "The identity card should cap at its token budget even with many pinned memories.",
  },
  {
    key: "LOX-4",
    summary: "Docked TUI flickers on resize",
    status: "done",
    assignee: "priya",
    description: "Repaint storms during terminal resize. Fixed by coalescing redraws.",
  },
];

const fmt = (i: Issue) => `${i.key} [${i.status}] ${i.summary} (assignee: ${i.assignee ?? "unassigned"})`;
const STATUSES: Status[] = ["todo", "in-progress", "done"];

const tools: MockTool[] = [
  {
    name: "list_issues",
    description: "List issues in the LOX project, optionally filtered by status.",
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: [...STATUSES] } },
    },
    run: (args) => {
      const status = args.status as Status | undefined;
      const rows = status ? issues.filter((i) => i.status === status) : issues;
      return rows.length > 0 ? rows.map(fmt).join("\n") : "no issues";
    },
  },
  {
    name: "get_issue",
    description: "Read one issue in full.",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
    run: (args) => {
      const issue = issues.find((i) => i.key === String(args.key ?? "").toUpperCase());
      if (!issue) throw new Error(`no such issue ${args.key}`);
      return `${fmt(issue)}\n\n${issue.description}`;
    },
  },
  {
    name: "create_issue",
    description: "Create a new issue in the LOX project.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        description: { type: "string" },
        assignee: { type: "string" },
      },
      required: ["summary"],
    },
    run: (args) => {
      const issue: Issue = {
        key: `LOX-${nextIssue++}`,
        summary: String(args.summary ?? ""),
        status: "todo",
        assignee: args.assignee ? String(args.assignee) : null,
        description: String(args.description ?? ""),
      };
      issues.push(issue);
      return `created ${fmt(issue)}`;
    },
  },
  {
    name: "transition_issue",
    description: "Move an issue to a new status.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        status: { type: "string", enum: [...STATUSES] },
      },
      required: ["key", "status"],
    },
    run: (args) => {
      const issue = issues.find((i) => i.key === String(args.key ?? "").toUpperCase());
      if (!issue) throw new Error(`no such issue ${args.key}`);
      const status = args.status as Status;
      if (!STATUSES.includes(status)) throw new Error(`status must be one of: ${STATUSES.join(", ")}`);
      issue.status = status;
      return `moved ${issue.key} to ${status}`;
    },
  },
];

await serveMcp({ name: "mock-jira", tools });
